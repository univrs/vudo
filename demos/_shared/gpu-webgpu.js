// WebGPU backend behind host_gpu_* (RFC 0003 §14.3: preferred browser
// backend). Plain render pipelines only: no compute, no indirect draws.
// vudo-host.js calls it after validation with host-owned copies (see
// GpuBackend there); it never sees guest memory and never decides a status.
//
// Resources: MeshDesc -> vertex + index buffers (interleaved pos, normal,
// uv), TextureDesc -> rgba8unorm(-srgb) texture, MaterialDesc -> base colour
// + texture bind group. A submitted RenderPacket is batched by (mesh,
// material) and drawn with one instanced drawIndexed per batch
// (gpu-common.js buildBatches): sky first, then opaque/mask batches, then
// blend batches. Up to 4 directional and 16 point lights, log depth. The
// shaders live in gpu-shaders.js next to their WebGL2 twins.
//
// Immediate mode (default) draws inside submit(). Deferred mode
// (setDeferred(true)) keeps the decoded packet and draws on present(), so a
// page can first read the guest's InspectorFrame for the same tick and pass
// the selection highlight. Either way only validated packets are drawn.

import { decodeMesh, decodeTexture, decodeMaterial, decodePacket, buildBatches, frameUniforms, meshRadius, INSTANCE_FLOATS, FRAME_FLOATS } from './gpu-common.js';
import { WGSL_MAIN, WGSL_SKY } from './gpu-shaders.js';

const MAT_STRIDE = 256; // minUniformBufferOffsetAlignment upper bound
const MAT_BYTES = 32;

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
    this.look = { background: 0, ambient: 0.14 };
    this.deferred = false;
    /** @type {import('./gpu-common.js').Packet|null} */
    this.pending = null;
    /** @type {Map<number, {vbuf:any, ibuf:any, count:number, radius:number}>} */
    this.meshes = new Map();
    /** @type {Map<number, {tex:any}>} */
    this.textures = new Map();
    /** @type {Map<number, {mat:ReturnType<typeof decodeMaterial>, group:any, alphaMode:number}>} */
    this.materials = new Map();
    this.draws = 0;
    this.stats = { items: 0, batches: 0, drawCalls: 0, cpuMs: 0 };
    this.lost = false;
    device.lost.then((/** @type {any} */ i) => {
      this.lost = true;
      opts.onLost?.(i?.message || i?.reason || 'device lost');
    });
    device.addEventListener?.('uncapturederror', (/** @type {any} */ e) => console.error('WebGPU error', e.error?.message ?? e));

    const U = G.GPUBufferUsage, T = G.GPUTextureUsage, SS = G.GPUShaderStage;
    this.U = U;
    const main = device.createShaderModule({ code: WGSL_MAIN });
    const sky = device.createShaderModule({ code: WGSL_SKY });
    this.frameLayout = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: SS.VERTEX | SS.FRAGMENT, buffer: { type: 'uniform' } }] });
    this.matLayout = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: SS.FRAGMENT, buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: MAT_BYTES } }] });
    this.texLayout = device.createBindGroupLayout({ entries: [
      { binding: 0, visibility: SS.FRAGMENT, texture: { sampleType: 'float' } },
      { binding: 1, visibility: SS.FRAGMENT, sampler: { type: 'filtering' } },
    ] });
    const layout = device.createPipelineLayout({ bindGroupLayouts: [this.frameLayout, this.matLayout, this.texLayout] });
    const base = {
      layout,
      vertex: {
        module: main, entryPoint: 'vs',
        buffers: [
          { arrayStride: 32, attributes: [
            { shaderLocation: 0, offset: 0, format: 'float32x3' },
            { shaderLocation: 1, offset: 12, format: 'float32x3' },
            { shaderLocation: 2, offset: 24, format: 'float32x2' },
          ] },
          { arrayStride: INSTANCE_FLOATS * 4, stepMode: 'instance', attributes: [
            { shaderLocation: 3, offset: 0, format: 'float32x4' },
            { shaderLocation: 4, offset: 16, format: 'float32x4' },
            { shaderLocation: 5, offset: 32, format: 'float32x4' },
          ] },
        ],
      },
      primitive: { topology: 'triangle-list', cullMode: 'back', frontFace: 'ccw' },
    };
    this.opaque = device.createRenderPipeline({
      ...base,
      fragment: { module: main, entryPoint: 'fs', targets: [{ format: this.format }] },
      depthStencil: { format: 'depth24plus', depthWriteEnabled: true, depthCompare: 'less' },
    });
    this.blend = device.createRenderPipeline({
      ...base,
      fragment: { module: main, entryPoint: 'fs', targets: [{ format: this.format, blend: {
        color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' },
        alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
      } }] },
      depthStencil: { format: 'depth24plus', depthWriteEnabled: false, depthCompare: 'less' },
    });
    this.sky = device.createRenderPipeline({
      layout: device.createPipelineLayout({ bindGroupLayouts: [this.frameLayout] }),
      vertex: { module: sky, entryPoint: 'vs' },
      fragment: { module: sky, entryPoint: 'fs', targets: [{ format: this.format }] },
      primitive: { topology: 'triangle-list' },
      depthStencil: { format: 'depth24plus', depthWriteEnabled: false, depthCompare: 'always' },
    });
    this.sampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear', addressModeU: 'repeat', addressModeV: 'repeat' });
    this.white = device.createTexture({ size: [1, 1], format: 'rgba8unorm', usage: T.TEXTURE_BINDING | T.COPY_DST });
    device.queue.writeTexture({ texture: this.white }, new Uint8Array([255, 255, 255, 255]), { bytesPerRow: 4 }, [1, 1]);
    this.frameBuf = device.createBuffer({ size: FRAME_FLOATS * 4, usage: U.UNIFORM | U.COPY_DST });
    this.frameGroup = device.createBindGroup({ layout: this.frameLayout, entries: [{ binding: 0, resource: { buffer: this.frameBuf } }] });
    this.matCap = 0;
    this.instCap = 0;
    this.growMats(16);
    this.growInstances(256);
    /** @type {any} */
    this.depth = null;
  }

  /** @param {number} n batches */
  growMats(n) {
    if (n <= this.matCap) return;
    let cap = Math.max(16, this.matCap);
    while (cap < n) cap *= 2;
    this.matBuf?.destroy();
    this.matCap = cap;
    this.matBuf = this.device.createBuffer({ size: cap * MAT_STRIDE, usage: this.U.UNIFORM | this.U.COPY_DST });
    this.matGroup = this.device.createBindGroup({ layout: this.matLayout, entries: [{ binding: 0, resource: { buffer: this.matBuf, size: MAT_BYTES } }] });
    this.matStaging = new Float32Array((cap * MAT_STRIDE) / 4);
  }

  /** @param {number} n instances */
  growInstances(n) {
    if (n <= this.instCap) return;
    let cap = Math.max(256, this.instCap);
    while (cap < n) cap *= 2;
    this.instBuf?.destroy();
    this.instCap = cap;
    this.instBuf = this.device.createBuffer({ size: cap * INSTANCE_FLOATS * 4, usage: this.U.VERTEX | this.U.COPY_DST });
  }

  /** @param {number[]} rgba */
  setClearColor(rgba) { this.clear = rgba; }

  /** @param {{background?: 'space'|'clear', ambient?: number}} look */
  setLook(look) {
    if (look.background) this.look.background = look.background === 'space' ? 1 : 0;
    if (look.ambient !== undefined) this.look.ambient = look.ambient;
  }

  /** @param {boolean} on */
  setDeferred(on) { this.deferred = on; this.pending = null; }

  /** @param {number} handle @param {Uint8Array} desc */
  createMesh(handle, desc) {
    const m = decodeMesh(desc);
    const U = this.U;
    const vbuf = this.device.createBuffer({ size: Math.max(16, m.vertices.byteLength), usage: U.VERTEX | U.COPY_DST });
    this.device.queue.writeBuffer(vbuf, 0, m.vertices);
    const ibuf = this.device.createBuffer({ size: Math.max(16, Math.ceil(m.indices.byteLength / 4) * 4), usage: U.INDEX | U.COPY_DST });
    if (m.indices.byteLength) this.device.queue.writeBuffer(ibuf, 0, m.indices);
    this.meshes.set(handle, { vbuf, ibuf, count: m.indexCount, radius: meshRadius(m.vertices) });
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
    const group = this.device.createBindGroup({ layout: this.texLayout, entries: [
      { binding: 0, resource: tex.createView() },
      { binding: 1, resource: this.sampler },
    ] });
    this.materials.set(handle, { mat: { ...mat, texture: tex === this.white ? 0 : mat.texture }, group, alphaMode: mat.alphaMode });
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
    this.pending = null;
  }

  ensureDepth() {
    const w = this.canvas.width, h = this.canvas.height;
    if (!this.depth || this.depth.width !== w || this.depth.height !== h) {
      this.depth?.destroy();
      this.depth = this.device.createTexture({ size: [w, h], format: 'depth24plus', usage: /** @type {any} */ (globalThis).GPUTextureUsage.RENDER_ATTACHMENT });
    }
  }

  /** A validated RenderPacket: drawn now, or kept for present(). @param {Uint8Array} bytes */
  submit(bytes) {
    const p = decodePacket(bytes);
    if (this.deferred) this.pending = p;
    else this.draw(p, -1);
  }

  /** Draws the packet kept by deferred mode. @param {{highlight?: number}} [opts] item index to highlight */
  present(opts = {}) {
    if (this.pending) this.draw(this.pending, opts.highlight ?? -1);
    this.pending = null;
  }

  /** @param {import('./gpu-common.js').Packet} p @param {number} highlight */
  draw(p, highlight) {
    if (this.lost || this.canvas.width === 0 || this.canvas.height === 0) return;
    const t0 = performance.now();
    this.ensureDepth();
    const dev = this.device;
    dev.queue.writeBuffer(this.frameBuf, 0, frameUniforms(p, { ambient: this.look.ambient, background: this.look.background, clear: this.clear }));
    const { batches, data } = buildBatches(p, (h) => this.meshes.get(h), (h) => this.materials.get(h), { highlight });
    this.growMats(batches.length);
    this.growInstances(data.length / INSTANCE_FLOATS);
    batches.forEach((b, i) => {
      const m = /** @type {{mat:any}} */ (this.materials.get(b.material)).mat;
      this.matStaging.set([...m.color, m.metallic, m.roughness, m.alphaMode, m.texture !== 0 ? 1 : 0], (i * MAT_STRIDE) / 4);
    });
    if (batches.length) dev.queue.writeBuffer(this.matBuf, 0, this.matStaging, 0, (batches.length * MAT_STRIDE) / 4);
    if (data.length) dev.queue.writeBuffer(this.instBuf, 0, data);
    const enc = dev.createCommandEncoder();
    const [r, g, b] = this.clear;
    const pass = enc.beginRenderPass({
      colorAttachments: [{ view: this.ctx.getCurrentTexture().createView(), clearValue: { r, g, b, a: 1 }, loadOp: 'clear', storeOp: 'store' }],
      depthStencilAttachment: { view: this.depth.createView(), depthClearValue: 1, depthLoadOp: 'clear', depthStoreOp: 'store' },
    });
    pass.setBindGroup(0, this.frameGroup);
    pass.setPipeline(this.sky);
    pass.draw(3);
    pass.setVertexBuffer(1, this.instBuf);
    let pipe = null;
    batches.forEach((bt, i) => {
      const want = bt.blend ? this.blend : this.opaque;
      if (want !== pipe) { pass.setPipeline(want); pipe = want; }
      const mesh = /** @type {{vbuf:any, ibuf:any, count:number}} */ (this.meshes.get(bt.mesh));
      if (mesh.count === 0) return;
      pass.setBindGroup(1, this.matGroup, [i * MAT_STRIDE]);
      pass.setBindGroup(2, /** @type {{group:any}} */ (this.materials.get(bt.material)).group);
      pass.setVertexBuffer(0, mesh.vbuf);
      pass.setIndexBuffer(mesh.ibuf, 'uint32');
      pass.drawIndexed(mesh.count, bt.count, 0, 0, bt.first);
    });
    pass.end();
    dev.queue.submit([enc.finish()]);
    this.draws++;
    this.stats = { items: p.items.length, batches: batches.length, drawCalls: batches.length + 1, cpuMs: performance.now() - t0 };
  }
}
