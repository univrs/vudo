// WebGL2 backend behind host_gpu_* (RFC 0003 §14.3: lazy fallback when
// WebGPU is unavailable; load it with a dynamic import). Same contract,
// batching and shading as gpu-webgpu.js (shaders in gpu-shaders.js):
// validated host-owned copies in, pixels out, never a status. Clip z is
// remapped from the packet's [0, 1] to GL [-1, 1]. Instancing uses
// vertexAttribDivisor; WebGL2 has no base instance, so each batch re-points
// the instance attributes at its slice of the instance buffer.

import { decodeMesh, decodeTexture, decodeMaterial, decodePacket, buildBatches, frameUniforms, meshRadius, INSTANCE_FLOATS } from './gpu-common.js';
import { GLSL_MAIN_VS, GLSL_MAIN_FS, GLSL_SKY_VS, GLSL_SKY_FS } from './gpu-shaders.js';

/**
 * Creates the backend, or null if WebGL2 is not available.
 * @param {HTMLCanvasElement} canvas
 * @param {{onLost?: (reason: string) => void, preserveDrawingBuffer?: boolean}} [opts]
 */
export function createWebGL2Backend(canvas, opts = {}) {
  const gl = canvas.getContext('webgl2', { antialias: true, depth: true, alpha: false, preserveDrawingBuffer: !!opts.preserveDrawingBuffer });
  if (!gl) return null;
  return new WebGL2Backend(canvas, gl, opts);
}

/** @param {WebGL2RenderingContext} gl @param {number} type @param {string} src */
function shader(gl, type, src) {
  const s = /** @type {WebGLShader} */ (gl.createShader(type));
  gl.shaderSource(s, src);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(`WebGL2 shader: ${gl.getShaderInfoLog(s)}`);
  return s;
}

/** @param {WebGL2RenderingContext} gl @param {string} vs @param {string} fs @param {string[]} names */
function program(gl, vs, fs, names) {
  const prog = /** @type {WebGLProgram} */ (gl.createProgram());
  gl.attachShader(prog, shader(gl, gl.VERTEX_SHADER, vs));
  gl.attachShader(prog, shader(gl, gl.FRAGMENT_SHADER, fs));
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(`WebGL2 link: ${gl.getProgramInfoLog(prog)}`);
  /** @type {Record<string, WebGLUniformLocation|null>} */
  const u = {};
  for (const n of names) u[n] = gl.getUniformLocation(prog, n);
  return { prog, u };
}

class WebGL2Backend {
  /** @param {HTMLCanvasElement} canvas @param {WebGL2RenderingContext} gl @param {{onLost?: (reason: string) => void}} opts */
  constructor(canvas, gl, opts) {
    this.name = 'WebGL2';
    this.canvas = canvas;
    this.gl = gl;
    const dbg = gl.getExtension('WEBGL_debug_renderer_info');
    this.detail = String(dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER));
    this.clear = [0.06, 0.06, 0.05, 1];
    this.look = { background: 0, ambient: 0.14 };
    this.deferred = false;
    /** @type {import('./gpu-common.js').Packet|null} */
    this.pending = null;
    this.lost = false;
    canvas.addEventListener('webglcontextlost', (e) => {
      e.preventDefault();
      this.lost = true;
      opts.onLost?.('WebGL2 context lost');
    });
    this.main = program(gl, GLSL_MAIN_VS, GLSL_MAIN_FS, ['uViewProj', 'uEye', 'uAmbient', 'uCounts', 'uDirs', 'uPoints', 'uColor', 'uParams', 'uTex']);
    this.sky = program(gl, GLSL_SKY_VS, GLSL_SKY_FS, ['uInvViewRotProj', 'uAmbient', 'uClear']);
    this.skyVao = gl.createVertexArray();
    this.white = /** @type {WebGLTexture} */ (gl.createTexture());
    gl.bindTexture(gl.TEXTURE_2D, this.white);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([255, 255, 255, 255]));
    this.instBuf = /** @type {WebGLBuffer} */ (gl.createBuffer());
    /** @type {Map<number, {vao:WebGLVertexArrayObject, vbuf:WebGLBuffer, ibuf:WebGLBuffer, count:number, radius:number}>} */
    this.meshes = new Map();
    /** @type {Map<number, WebGLTexture>} */
    this.textures = new Map();
    /** @type {Map<number, {mat:ReturnType<typeof decodeMaterial>, tex:WebGLTexture, alphaMode:number}>} */
    this.materials = new Map();
    this.draws = 0;
    this.stats = { items: 0, batches: 0, drawCalls: 0, cpuMs: 0 };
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
    const gl = this.gl;
    const m = decodeMesh(desc);
    const vao = /** @type {WebGLVertexArrayObject} */ (gl.createVertexArray());
    gl.bindVertexArray(vao);
    const vbuf = /** @type {WebGLBuffer} */ (gl.createBuffer());
    gl.bindBuffer(gl.ARRAY_BUFFER, vbuf);
    gl.bufferData(gl.ARRAY_BUFFER, m.vertices, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 32, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 32, 12);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 2, gl.FLOAT, false, 32, 24);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.instBuf);
    for (let k = 0; k < 3; k++) {
      gl.enableVertexAttribArray(3 + k);
      gl.vertexAttribDivisor(3 + k, 1);
    }
    const ibuf = /** @type {WebGLBuffer} */ (gl.createBuffer());
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibuf);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, m.indices, gl.STATIC_DRAW);
    gl.bindVertexArray(null);
    this.meshes.set(handle, { vao, vbuf, ibuf, count: m.indexCount, radius: meshRadius(m.vertices) });
  }

  /** @param {number} handle @param {Uint8Array} desc */
  createTexture(handle, desc) {
    const gl = this.gl;
    const t = decodeTexture(desc);
    const tex = /** @type {WebGLTexture} */ (gl.createTexture());
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, t.srgb ? gl.SRGB8_ALPHA8 : gl.RGBA8, t.width, t.height, 0, gl.RGBA, gl.UNSIGNED_BYTE, t.pixels);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    this.textures.set(handle, tex);
  }

  /** @param {number} handle @param {Uint8Array} desc */
  createMaterial(handle, desc) {
    const mat = decodeMaterial(desc);
    const tex = (mat.texture && this.textures.get(mat.texture)) || this.white;
    this.materials.set(handle, { mat: { ...mat, texture: tex === this.white ? 0 : mat.texture }, tex, alphaMode: mat.alphaMode });
  }

  /** @param {number} handle */
  destroy(handle) {
    const gl = this.gl;
    const m = this.meshes.get(handle);
    if (m) {
      gl.deleteVertexArray(m.vao); gl.deleteBuffer(m.vbuf); gl.deleteBuffer(m.ibuf);
      this.meshes.delete(handle);
    }
    // A texture may still be bound by a material; drop our name only.
    this.textures.delete(handle);
    this.materials.delete(handle);
  }

  reset() {
    for (const h of [...this.meshes.keys()]) this.destroy(h);
    this.textures.clear();
    this.materials.clear();
    this.pending = null;
  }

  /** A validated RenderPacket: drawn now, or kept for present(). @param {Uint8Array} bytes */
  submit(bytes) {
    const p = decodePacket(bytes);
    if (this.deferred) this.pending = p;
    else this.draw(p, -1);
  }

  /** Draws the packet kept by deferred mode. @param {{highlight?: number}} [opts] */
  present(opts = {}) {
    if (this.pending) this.draw(this.pending, opts.highlight ?? -1);
    this.pending = null;
  }

  /** @param {import('./gpu-common.js').Packet} p @param {number} highlight */
  draw(p, highlight) {
    const gl = this.gl;
    if (this.lost || gl.isContextLost()) return;
    const t0 = performance.now();
    const fu = frameUniforms(p, { glDepth: true, ambient: this.look.ambient, background: this.look.background, clear: this.clear });
    const { batches, data } = buildBatches(p, (h) => this.meshes.get(h), (h) => this.materials.get(h), { highlight });
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.clearColor(this.clear[0], this.clear[1], this.clear[2], 1);
    gl.clearDepth(1);
    gl.depthMask(true);
    gl.disable(gl.BLEND);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    // Sky: no depth test or write.
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    gl.useProgram(this.sky.prog);
    gl.uniformMatrix4fv(this.sky.u.uInvViewRotProj, false, fu.subarray(16, 32));
    gl.uniform4fv(this.sky.u.uAmbient, fu.subarray(36, 40));
    gl.uniform4fv(this.sky.u.uClear, fu.subarray(44, 48));
    gl.bindVertexArray(this.skyVao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    // Items.
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LESS);
    gl.enable(gl.CULL_FACE);
    gl.cullFace(gl.BACK);
    gl.frontFace(gl.CCW);
    const u = this.main.u;
    gl.useProgram(this.main.prog);
    gl.uniformMatrix4fv(u.uViewProj, false, fu.subarray(0, 16));
    gl.uniform4fv(u.uEye, fu.subarray(32, 36));
    gl.uniform4fv(u.uAmbient, fu.subarray(36, 40));
    gl.uniform4fv(u.uCounts, fu.subarray(40, 44));
    gl.uniform4fv(u.uDirs, fu.subarray(48, 80));
    gl.uniform4fv(u.uPoints, fu.subarray(80, 208));
    gl.uniform1i(u.uTex, 0);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.instBuf);
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.STREAM_DRAW);
    const stride = INSTANCE_FLOATS * 4;
    let blending = false;
    for (const b of batches) {
      const mesh = /** @type {{vao:WebGLVertexArrayObject, count:number}} */ (this.meshes.get(b.mesh));
      const mat = /** @type {{mat:any, tex:WebGLTexture}} */ (this.materials.get(b.material));
      if (mesh.count === 0) continue;
      if (b.blend && !blending) {
        gl.enable(gl.BLEND);
        gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
        gl.depthMask(false);
        blending = true;
      }
      const m = mat.mat;
      gl.uniform4fv(u.uColor, m.color);
      gl.uniform4f(u.uParams, m.metallic, m.roughness, m.alphaMode, m.texture !== 0 ? 1 : 0);
      gl.bindTexture(gl.TEXTURE_2D, mat.tex);
      gl.bindVertexArray(mesh.vao);
      const off = b.first * stride;
      for (let k = 0; k < 3; k++) gl.vertexAttribPointer(3 + k, 4, gl.FLOAT, false, stride, off + 16 * k);
      gl.drawElementsInstanced(gl.TRIANGLES, mesh.count, gl.UNSIGNED_INT, 0, b.count);
    }
    gl.bindVertexArray(null);
    gl.depthMask(true);
    gl.disable(gl.BLEND);
    this.draws++;
    this.stats = { items: p.items.length, batches: batches.length, drawCalls: batches.length + 1, cpuMs: performance.now() - t0 };
  }
}
