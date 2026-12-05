// WebGL2 backend behind host_gpu_* (RFC 0003 §14.3: lazy fallback when
// WebGPU is unavailable; load it with a dynamic import). Same contract and
// same shading as gpu-webgpu.js: validated host-owned copies in, pixels out,
// never a status. Clip z is remapped from the packet's [0, 1] to GL [-1, 1].

import { decodeMesh, decodeTexture, decodeMaterial, decodePacket, sceneUniforms, itemUniforms } from './gpu-common.js';

const VS = `#version 300 es
layout(location = 0) in vec3 aPos;
layout(location = 1) in vec3 aNrm;
layout(location = 2) in vec2 aUv;
uniform mat4 uViewProj;
uniform mat4 uModel;
uniform mat3 uNormal;
out vec3 vPos;
out vec3 vNrm;
out vec2 vUv;
void main() {
  vec4 w = uModel * vec4(aPos, 1.0);
  vPos = w.xyz;
  vNrm = uNormal * aNrm;
  vUv = aUv;
  gl_Position = uViewProj * w;
}`;

const FS = `#version 300 es
precision highp float;
in vec3 vPos;
in vec3 vNrm;
in vec2 vUv;
uniform vec4 uLightDir;
uniform vec4 uLightColor;
uniform vec4 uEye;
uniform vec4 uAmbient;
uniform vec4 uColor;
uniform vec4 uParams;
uniform sampler2D uTex;
out vec4 outColor;
void main() {
  vec4 tex = texture(uTex, vUv);
  vec3 fnorm = normalize(cross(dFdx(vPos), dFdy(vPos)));
  vec4 base = uColor;
  if (uParams.w > 0.5) base *= tex;
  if (uParams.z > 0.5 && uParams.z < 1.5 && base.a < 0.5) discard;
  vec3 toEye = normalize(uEye.xyz - vPos);
  vec3 n = dot(vNrm, vNrm) > 1e-8 ? normalize(vNrm) : fnorm;
  if (dot(n, toEye) < 0.0) n = -n;
  vec3 l = uLightDir.xyz;
  float diff = max(dot(n, l), 0.0) * uLightDir.w;
  vec3 h = normalize(l + toEye);
  float rough = uParams.y;
  float shin = mix(96.0, 6.0, rough);
  float spec = pow(max(dot(n, h), 0.0), shin) * (1.0 - rough) * 0.6 * uLightDir.w;
  vec3 f0 = mix(vec3(0.04), base.rgb, uParams.x);
  vec3 lin = base.rgb * (uAmbient.rgb + diff * uLightColor.rgb) * (1.0 - uParams.x * 0.5)
           + spec * f0 * uLightColor.rgb * 4.0;
  outColor = vec4(pow(clamp(lin, 0.0, 1.0), vec3(1.0 / 2.2)), base.a);
}`;

/**
 * Creates the backend, or null if WebGL2 is not available.
 * @param {HTMLCanvasElement} canvas
 * @param {{onLost?: (reason: string) => void}} [opts]
 */
export function createWebGL2Backend(canvas, opts = {}) {
  const gl = canvas.getContext('webgl2', { antialias: true, depth: true, alpha: false, preserveDrawingBuffer: false });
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

class WebGL2Backend {
  /** @param {HTMLCanvasElement} canvas @param {WebGL2RenderingContext} gl @param {{onLost?: (reason: string) => void}} opts */
  constructor(canvas, gl, opts) {
    this.name = 'WebGL2';
    this.canvas = canvas;
    this.gl = gl;
    const dbg = gl.getExtension('WEBGL_debug_renderer_info');
    this.detail = String(dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER));
    this.clear = [0.06, 0.06, 0.05, 1];
    this.lost = false;
    canvas.addEventListener('webglcontextlost', (e) => {
      e.preventDefault();
      this.lost = true;
      opts.onLost?.('WebGL2 context lost');
    });
    const prog = /** @type {WebGLProgram} */ (gl.createProgram());
    gl.attachShader(prog, shader(gl, gl.VERTEX_SHADER, VS));
    gl.attachShader(prog, shader(gl, gl.FRAGMENT_SHADER, FS));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(`WebGL2 link: ${gl.getProgramInfoLog(prog)}`);
    this.prog = prog;
    /** @type {Record<string, WebGLUniformLocation|null>} */
    this.u = {};
    for (const n of ['uViewProj', 'uModel', 'uNormal', 'uLightDir', 'uLightColor', 'uEye', 'uAmbient', 'uColor', 'uParams', 'uTex']) this.u[n] = gl.getUniformLocation(prog, n);
    this.white = /** @type {WebGLTexture} */ (gl.createTexture());
    gl.bindTexture(gl.TEXTURE_2D, this.white);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([255, 255, 255, 255]));
    /** @type {Map<number, {vao:WebGLVertexArrayObject, vbuf:WebGLBuffer, ibuf:WebGLBuffer, count:number}>} */
    this.meshes = new Map();
    /** @type {Map<number, WebGLTexture>} */
    this.textures = new Map();
    /** @type {Map<number, {mat:ReturnType<typeof decodeMaterial>, tex:WebGLTexture}>} */
    this.materials = new Map();
    this.draws = 0;
  }

  /** @param {number[]} rgba */
  setClearColor(rgba) { this.clear = rgba; }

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
    const ibuf = /** @type {WebGLBuffer} */ (gl.createBuffer());
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibuf);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, m.indices, gl.STATIC_DRAW);
    gl.bindVertexArray(null);
    this.meshes.set(handle, { vao, vbuf, ibuf, count: m.indexCount });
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
    this.materials.set(handle, { mat: { ...mat, texture: tex === this.white ? 0 : mat.texture }, tex });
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
  }

  /** Draws one validated RenderPacket now. @param {Uint8Array} bytes */
  submit(bytes) {
    const gl = this.gl;
    if (this.lost || gl.isContextLost()) return;
    const p = decodePacket(bytes);
    const sc = sceneUniforms(p, { glDepth: true });
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.clearColor(this.clear[0], this.clear[1], this.clear[2], 1);
    gl.clearDepth(1);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LESS);
    gl.enable(gl.CULL_FACE);
    gl.cullFace(gl.BACK);
    gl.frontFace(gl.CCW);
    gl.depthMask(true);
    gl.disable(gl.BLEND);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.useProgram(this.prog);
    const u = this.u;
    gl.uniformMatrix4fv(u.uViewProj, false, sc.subarray(0, 16));
    gl.uniform4fv(u.uLightDir, sc.subarray(16, 20));
    gl.uniform4fv(u.uLightColor, sc.subarray(20, 24));
    gl.uniform4fv(u.uEye, sc.subarray(24, 28));
    gl.uniform4fv(u.uAmbient, sc.subarray(28, 32));
    gl.uniform1i(u.uTex, 0);
    gl.activeTexture(gl.TEXTURE0);
    const blended = [];
    for (const pass of [0, 1]) {
      const list = pass === 0 ? p.items : blended;
      if (pass === 1) {
        if (!blended.length) break;
        gl.enable(gl.BLEND);
        gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
        gl.depthMask(false);
      }
      for (const it of list) {
        const mesh = this.meshes.get(it.mesh);
        const mat = this.materials.get(it.material);
        if (!mesh || !mat || mesh.count === 0) continue;
        if (pass === 0 && mat.mat.alphaMode === 2) { blended.push(it); continue; }
        const iu = itemUniforms(it, mat.mat, mat.mat.texture !== 0);
        gl.uniformMatrix4fv(u.uModel, false, iu.subarray(0, 16));
        gl.uniformMatrix3fv(u.uNormal, false, [iu[16], iu[17], iu[18], iu[20], iu[21], iu[22], iu[24], iu[25], iu[26]]);
        gl.uniform4fv(u.uColor, iu.subarray(28, 32));
        gl.uniform4fv(u.uParams, iu.subarray(32, 36));
        gl.bindTexture(gl.TEXTURE_2D, mat.tex);
        gl.bindVertexArray(mesh.vao);
        gl.drawElements(gl.TRIANGLES, mesh.count, gl.UNSIGNED_INT, 0);
      }
    }
    gl.bindVertexArray(null);
    gl.depthMask(true);
    gl.disable(gl.BLEND);
    this.draws++;
  }
}
