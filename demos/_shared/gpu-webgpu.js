// WebGPU backend behind host_gpu_* (RFC 0003 §14.3: preferred browser
// backend). Plain render pipelines only: no compute, no indirect draws.
// vudo-host.js calls it after validation with host-owned copies (see
// GpuBackend there); it never sees guest memory and never decides a status.
//
// Resources: MeshDesc -> vertex + index buffers (interleaved pos, normal,
// uv), TextureDesc -> rgba8unorm(-srgb) texture, MaterialDesc -> base colour
// + texture bind group. A submitted RenderPacket is drawn immediately:
// depth-tested (depth24plus, less), back faces culled, one directional
// light, opaque/mask items first and blend items after.

import { decodeMesh, decodeTexture, decodeMaterial, decodePacket, sceneUniforms, itemUniforms } from './gpu-common.js';

const SHADER = /* wgsl */ `
struct Scene { viewProj: mat4x4<f32>, lightDir: vec4<f32>, lightColor: vec4<f32>, eye: vec4<f32>, ambient: vec4<f32> };
struct Item { model: mat4x4<f32>, n0: vec4<f32>, n1: vec4<f32>, n2: vec4<f32>, color: vec4<f32>, params: vec4<f32> };
@group(0) @binding(0) var<uniform> scene: Scene;
@group(1) @binding(0) var<uniform> item: Item;
@group(2) @binding(0) var baseTex: texture_2d<f32>;
@group(2) @binding(1) var baseSamp: sampler;

struct VOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) wpos: vec3<f32>,
  @location(1) nrm: vec3<f32>,
  @location(2) uv: vec2<f32>,
};

@vertex fn vs(@location(0) p: vec3<f32>, @location(1) n: vec3<f32>, @location(2) uv: vec2<f32>) -> VOut {
  let w = item.model * vec4<f32>(p, 1.0);
  var o: VOut;
  o.pos = scene.viewProj * w;
  o.wpos = w.xyz;
  o.nrm = mat3x3<f32>(item.n0.xyz, item.n1.xyz, item.n2.xyz) * n;
  o.uv = uv;
  return o;
}

@fragment fn fs(i: VOut) -> @location(0) vec4<f32> {
  let tex = textureSample(baseTex, baseSamp, i.uv);
  let fnorm = normalize(cross(dpdx(i.wpos), dpdy(i.wpos)));
  var base = item.color;
  if (item.params.w > 0.5) { base = base * tex; }
  if (item.params.z > 0.5 && item.params.z < 1.5 && base.a < 0.5) { discard; }
  let toEye = normalize(scene.eye.xyz - i.wpos);
  var n = fnorm;
  if (dot(i.nrm, i.nrm) > 1e-8) { n = normalize(i.nrm); }
  if (dot(n, toEye) < 0.0) { n = -n; }
  let l = scene.lightDir.xyz;
  let diff = max(dot(n, l), 0.0) * scene.lightDir.w;
  let h = normalize(l + toEye);
  let rough = item.params.y;
  let shin = mix(96.0, 6.0, rough);
  let spec = pow(max(dot(n, h), 0.0), shin) * (1.0 - rough) * 0.6 * scene.lightDir.w;
  let f0 = mix(vec3<f32>(0.04), base.rgb, item.params.x);
  let lin = base.rgb * (scene.ambient.rgb + diff * scene.lightColor.rgb) * (1.0 - item.params.x * 0.5)
          + spec * f0 * scene.lightColor.rgb * 4.0;
  let srgb = pow(clamp(lin, vec3<f32>(0.0), vec3<f32>(1.0)), vec3<f32>(1.0 / 2.2));
  return vec4<f32>(srgb, base.a);
}
`;

const ITEM_STRIDE = 256; // minUniformBufferOffsetAlignment upper bound
const ITEM_BYTES = 144;

/**
 * Creates the backend, or returns null if WebGPU is not available here.
 * @param {HTMLCanvasElement} canvas
 * @param {{onLost?: (reason: string) => void}} [opts]
 */
export async function createWebGPUBackend(canvas, opts = {}) {
  const gpu = /** @type {any} */ (navigator).gpu;
  if (!gpu) return null;
  const adapter = await gpu.requestAdapter().catch(() => null);
  if (!adapter) return null;
  const device = await adapter.requestDevice().catch(() => null);
  if (!device) return null;
  const ctx = canvas.getContext('webgpu');
  if (!ctx) return null;
  return new WebGPUBackend(canvas, adapter, device, ctx, opts);
}

class WebGPUBackend {
  /** @param {HTMLCanvasElement} canvas @param {any} adapter @param {any} device @param {any} ctx @param {{onLost?: (reason: string) => void}} opts */
  constructor(canvas, adapter, device, ctx, opts) {
    const G = /** @type {any} */ (globalThis);
    this.name = 'WebGPU';
    // Keep the adapter alive: if it is collected, Dawn may lose the device
    // ("A valid external Instance reference no longer exists").
    this.adapter = adapter;
    this.canvas = canvas;
    this.device = device;
    this.ctx = ctx;
    const info = adapter.info ?? {};
    this.detail = [info.vendor, info.architecture, info.description].filter(Boolean).join(' ') || 'adapter';
    this.format = G.navigator.gpu.getPreferredCanvasFormat();
    ctx.configure({ device, format: this.format, alphaMode: 'opaque' });
    this.clear = [0.06, 0.06, 0.05, 1];
    /** @type {Map<number, {vbuf:any, ibuf:any, count:number}>} */
    this.meshes = new Map();
    /** @type {Map<number, {tex:any}>} */
    this.textures = new Map();
    /** @type {Map<number, {mat:ReturnType<typeof decodeMaterial>, group:any}>} */
    this.materials = new Map();
    this.draws = 0;
    this.lost = false;
    device.lost.then((/** @type {any} */ i) => {
      this.lost = true;
      opts.onLost?.(i?.message || i?.reason || 'device lost');
    });
    device.addEventListener?.('uncapturederror', (/** @type {any} */ e) => console.error('WebGPU error', e.error?.message ?? e));

    const U = G.GPUBufferUsage, T = G.GPUTextureUsage, SS = G.GPUShaderStage;
    this.U = U;
    const module = device.createShaderModule({ code: SHADER });
    this.sceneLayout = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: SS.VERTEX | SS.FRAGMENT, buffer: { type: 'uniform' } }] });
    this.itemLayout = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: SS.VERTEX | SS.FRAGMENT, buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: ITEM_BYTES } }] });
    this.matLayout = device.createBindGroupLayout({ entries: [
      { binding: 0, visibility: SS.FRAGMENT, texture: { sampleType: 'float' } },
      { binding: 1, visibility: SS.FRAGMENT, sampler: { type: 'filtering' } },
    ] });
    const layout = device.createPipelineLayout({ bindGroupLayouts: [this.sceneLayout, this.itemLayout, this.matLayout] });
    const base = {
      layout,
      vertex: {
        module, entryPoint: 'vs',
        buffers: [{ arrayStride: 32, attributes: [
          { shaderLocation: 0, offset: 0, format: 'float32x3' },
          { shaderLocation: 1, offset: 12, format: 'float32x3' },
          { shaderLocation: 2, offset: 24, format: 'float32x2' },
        ] }],
      },
      primitive: { topology: 'triangle-list', cullMode: 'back', frontFace: 'ccw' },
    };
    this.opaque = device.createRenderPipeline({
      ...base,
      fragment: { module, entryPoint: 'fs', targets: [{ format: this.format }] },
      depthStencil: { format: 'depth24plus', depthWriteEnabled: true, depthCompare: 'less' },
    });
    this.blend = device.createRenderPipeline({
      ...base,
      fragment: { module, entryPoint: 'fs', targets: [{ format: this.format, blend: {
        color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' },
        alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
      } }] },
      depthStencil: { format: 'depth24plus', depthWriteEnabled: false, depthCompare: 'less' },
    });
    this.sampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear', addressModeU: 'repeat', addressModeV: 'repeat' });
    this.white = device.createTexture({ size: [1, 1], format: 'rgba8unorm', usage: T.TEXTURE_BINDING | T.COPY_DST });
    device.queue.writeTexture({ texture: this.white }, new Uint8Array([255, 255, 255, 255]), { bytesPerRow: 4 }, [1, 1]);
    this.sceneBuf = device.createBuffer({ size: 128, usage: U.UNIFORM | U.COPY_DST });
    this.sceneGroup = device.createBindGroup({ layout: this.sceneLayout, entries: [{ binding: 0, resource: { buffer: this.sceneBuf } }] });
    this.itemCap = 0;
    this.growItems(16);
    /** @type {any} */
    this.depth = null;
  }

  /** @param {number} n */
  growItems(n) {
    if (n <= this.itemCap) return;
    let cap = Math.max(16, this.itemCap);
    while (cap < n) cap *= 2;
    this.itemBuf?.destroy();
    this.itemCap = cap;
    this.itemBuf = this.device.createBuffer({ size: cap * ITEM_STRIDE, usage: this.U.UNIFORM | this.U.COPY_DST });
    this.itemGroup = this.device.createBindGroup({ layout: this.itemLayout, entries: [{ binding: 0, resource: { buffer: this.itemBuf, size: ITEM_BYTES } }] });
    this.itemStaging = new Float32Array((cap * ITEM_STRIDE) / 4);
  }

  /** @param {number[]} rgba */
  setClearColor(rgba) { this.clear = rgba; }

  /** @param {number} handle @param {Uint8Array} desc */
  createMesh(handle, desc) {
    const m = decodeMesh(desc);
    const U = this.U;
    const vbuf = this.device.createBuffer({ size: Math.max(16, m.vertices.byteLength), usage: U.VERTEX | U.COPY_DST });
    this.device.queue.writeBuffer(vbuf, 0, m.vertices);
    const ibuf = this.device.createBuffer({ size: Math.max(16, Math.ceil(m.indices.byteLength / 4) * 4), usage: U.INDEX | U.COPY_DST });
    if (m.indices.byteLength) this.device.queue.writeBuffer(ibuf, 0, m.indices);
    this.meshes.set(handle, { vbuf, ibuf, count: m.indexCount });
  }

  /** @param {number} handle @param {Uint8Array} desc */
  createTexture(handle, desc) {
    const t = decodeTexture(desc);
    const T = /** @type {any} */ (globalThis).GPUTextureUsage;
    const tex = this.device.createTexture({ size: [t.width, t.height], format: t.srgb ? 'rgba8unorm-srgb' : 'rgba8unorm', usage: T.TEXTURE_BINDING | T.COPY_DST });
    this.device.queue.writeTexture({ texture: tex }, t.pixels, { bytesPerRow: t.width * 4 }, [t.width, t.height]);
    this.textures.set(handle, { tex });
  }

  /** @param {number} handle @param {Uint8Array} desc */
  createMaterial(handle, desc) {
    const mat = decodeMaterial(desc);
    // The host checked the texture handle is live; keep a reference to the
    // GPU texture so destroying the texture later does not break the material.
    const tex = mat.texture ? this.textures.get(mat.texture)?.tex ?? this.white : this.white;
    const group = this.device.createBindGroup({ layout: this.matLayout, entries: [
      { binding: 0, resource: tex.createView() },
      { binding: 1, resource: this.sampler },
    ] });
    this.materials.set(handle, { mat: { ...mat, texture: tex === this.white ? 0 : mat.texture }, group });
  }

  /** @param {number} handle */
  destroy(handle) {
    const m = this.meshes.get(handle);
    if (m) { m.vbuf.destroy(); m.ibuf.destroy(); this.meshes.delete(handle); }
    // Textures may still be bound by a material; the GC frees them.
    this.textures.delete(handle);
    this.materials.delete(handle);
  }

  reset() {
    for (const h of [...this.meshes.keys()]) this.destroy(h);
    this.textures.clear();
    this.materials.clear();
  }

  ensureDepth() {
    const w = this.canvas.width, h = this.canvas.height;
    if (!this.depth || this.depth.width !== w || this.depth.height !== h) {
      this.depth?.destroy();
      this.depth = this.device.createTexture({ size: [w, h], format: 'depth24plus', usage: /** @type {any} */ (globalThis).GPUTextureUsage.RENDER_ATTACHMENT });
    }
  }

  /** Draws one validated RenderPacket now. @param {Uint8Array} bytes */
  submit(bytes) {
    if (this.lost || this.canvas.width === 0 || this.canvas.height === 0) return;
    const p = decodePacket(bytes);
    this.ensureDepth();
    this.device.queue.writeBuffer(this.sceneBuf, 0, sceneUniforms(p));
    /** @type {{slot:number, mesh:any, mat:any}[]} */
    const opaque = [], blended = [];
    let slot = 0;
    this.growItems(p.items.length);
    for (const it of p.items) {
      const mesh = this.meshes.get(it.mesh);
      const mat = this.materials.get(it.material);
      if (!mesh || !mat || mesh.count === 0) continue;
      this.itemStaging.set(itemUniforms(it, mat.mat, mat.mat.texture !== 0), (slot * ITEM_STRIDE) / 4);
      (mat.mat.alphaMode === 2 ? blended : opaque).push({ slot, mesh, mat });
      slot++;
    }
    if (slot) this.device.queue.writeBuffer(this.itemBuf, 0, this.itemStaging, 0, (slot * ITEM_STRIDE) / 4);
    const enc = this.device.createCommandEncoder();
    const [r, g, b] = this.clear;
    const pass = enc.beginRenderPass({
      colorAttachments: [{ view: this.ctx.getCurrentTexture().createView(), clearValue: { r, g, b, a: 1 }, loadOp: 'clear', storeOp: 'store' }],
      depthStencilAttachment: { view: this.depth.createView(), depthClearValue: 1, depthLoadOp: 'clear', depthStoreOp: 'store' },
    });
    pass.setBindGroup(0, this.sceneGroup);
    for (const [pipe, list] of /** @type {const} */ ([[this.opaque, opaque], [this.blend, blended]])) {
      if (!list.length) continue;
      pass.setPipeline(pipe);
      for (const d of list) {
        pass.setBindGroup(1, this.itemGroup, [d.slot * ITEM_STRIDE]);
        pass.setBindGroup(2, d.mat.group);
        pass.setVertexBuffer(0, d.mesh.vbuf);
        pass.setIndexBuffer(d.mesh.ibuf, 'uint32');
        pass.drawIndexed(d.mesh.count);
      }
    }
    pass.end();
    this.device.queue.submit([enc.finish()]);
    this.draws++;
  }
}
