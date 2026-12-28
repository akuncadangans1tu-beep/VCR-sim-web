/* renderers.js — frame presenters for the engine's 720x480 BGR output.
 *
 * Four backends, best available wins:
 *   WebGPU   (rgba8unorm texture, BGR->RGBA expand in JS scratch buffer)
 *   WebGL2   (RGB8 texture uploaded straight from wasm memory, swizzle in GLSL)
 *   WebGL    (same trick on WebGL1)
 *   CPU      (2d canvas, BGR->RGBA swap into ImageData)
 *
 * Each renderer: constructor(canvas), resize(cssW, cssH), present(bgrU8), dispose().
 */

import { W, H } from './vcr.js';

let _backendsCache = null;
export function detectBackends() {
  if (_backendsCache) return _backendsCache;
  const out = { webgpu: false, webgl2: false, webgl: false, cpu: true };
  try { out.webgpu = !!navigator.gpu; } catch (e) { /* ignore */ }
  try {
    const c = document.createElement('canvas');
    out.webgl2 = !!c.getContext('webgl2');
    if (!out.webgl2) out.webgl = !!(c.getContext('webgl') || c.getContext('experimental-webgl'));
  } catch (e) { /* ignore */ }
  _backendsCache = out;
  return out;
}

function backingSize(cssW, cssH) {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  return [Math.max(2, Math.round(cssW * dpr)), Math.max(2, Math.round(cssH * dpr))];
}

/* ------------------------------------------------------------------ CPU */
export class CpuRenderer {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.off = document.createElement('canvas');
    this.off.width = W; this.off.height = H;
    this.octx = this.off.getContext('2d');
    this.img = this.octx.createImageData(W, H);
  }
  resize(cssW, cssH) {
    const [w, h] = backingSize(cssW, cssH);
    this.canvas.width = w; this.canvas.height = h;
  }
  present(bgr) {
    const dst32 = new Uint32Array(this.img.data.buffer);
    const n = W * H;
    for (let i = 0, j = 0; i < n; i++, j += 3) {
      // little-endian RGBA32: bytes [R,G,B,A]
      dst32[i] = (255 << 24) | (bgr[j + 2] << 16) | (bgr[j + 1] << 8) | bgr[j];
    }
    this.octx.putImageData(this.img, 0, 0);
    this.ctx.imageSmoothingEnabled = true;
    this.ctx.drawImage(this.off, 0, 0, this.canvas.width, this.canvas.height);
  }
  dispose() {}
}

/* --------------------------------------------------------- WebGL / GL2 */
const GL_VS = `
attribute vec2 p;
varying vec2 uv;
void main(){ uv = p * 0.5 + 0.5; gl_Position = vec4(p, 0.0, 1.0); }`;
const GL_FS = `
precision mediump float;
varying vec2 uv;
uniform sampler2D t;
void main(){
  vec3 bgr = texture2D(t, vec2(uv.x, 1.0 - uv.y)).rgb;
  gl_FragColor = vec4(bgr.b, bgr.g, bgr.r, 1.0);
}`;

export class GlRenderer {
  constructor(canvas, version = 2) {
    this.canvas = canvas;
    this.version = version;
    const gl = version === 2 ? canvas.getContext('webgl2', { antialias: false })
                             : canvas.getContext('webgl', { antialias: false });
    if (!gl) throw new Error('WebGL' + version + ' unavailable');
    this.gl = gl;
    const sh = (type, src) => {
      const s = gl.createShader(type);
      gl.shaderSource(s, src); gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
      return s;
    };
    const prog = gl.createProgram();
    gl.attachShader(prog, sh(gl.VERTEX_SHADER, GL_VS));
    gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, GL_FS));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog));
    this.prog = prog;
    // fullscreen triangle
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(prog, 'p');
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    this.tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, W, H, 0, gl.RGB, gl.UNSIGNED_BYTE, null);
  }
  resize(cssW, cssH) {
    const [w, h] = backingSize(cssW, cssH);
    this.canvas.width = w; this.canvas.height = h;
    this.gl.viewport(0, 0, w, h);
  }
  present(bgr) {
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, this.tex);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, W, H, gl.RGB, gl.UNSIGNED_BYTE, bgr);
    gl.useProgram(this.prog);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }
  dispose() {
    const gl = this.gl;
    gl.deleteTexture(this.tex);
    gl.deleteProgram(this.prog);
    const ext = gl.getExtension('WEBGL_lose_context');
    if (ext) ext.loseContext();
  }
}

/* ---------------------------------------------------------------- WebGPU */
export class GpuRenderer {
  constructor(canvas) {
    this.canvas = canvas;
    this.ready = this._init();
    this.scratch = new Uint8Array(W * H * 4);
  }
  async _init() {
    if (!navigator.gpu) throw new Error('WebGPU unavailable');
    const adapter = await navigator.gpu.requestAdapter();
    if (this._abandoned) throw new Error('WebGPU init abandoned');
    if (!adapter) throw new Error('No WebGPU adapter');
    const device = await adapter.requestDevice();
    if (this._abandoned) { try { device.destroy(); } catch (e) { /* ignore */ } throw new Error('WebGPU init abandoned'); }
    this.device = device;
    device.lost.then(() => { this.dead = true; });
    this.ctx = this.canvas.getContext('webgpu');
    this.format = navigator.gpu.getPreferredCanvasFormat();
    this.ctx.configure({ device, format: this.format, alphaMode: 'opaque' });

    this.texture = device.createTexture({
      size: [W, H], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    this.sampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear' });
    this.uniformBind = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: {} },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
      ],
    });
    this.bindGroup = device.createBindGroup({
      layout: this.uniformBind,
      entries: [
        { binding: 0, resource: this.texture.createView() },
        { binding: 1, resource: this.sampler },
      ],
    });
    const module = device.createShaderModule({
      code: `
        struct VSOut { @builtin(position) pos: vec4<f32>, @location(0) uv: vec2<f32> };
        @vertex fn vs(@builtin(vertex_index) i: u32) -> VSOut {
          var p = array<vec2<f32>, 3>(vec2<f32>(-1.0, -1.0), vec2<f32>(3.0, -1.0), vec2<f32>(-1.0, 3.0));
          var o: VSOut;
          o.pos = vec4<f32>(p[i], 0.0, 1.0);
          o.uv = p[i] * 0.5 + 0.5;
          return o;
        }
        @group(0) @binding(0) var tex: texture_2d<f32>;
        @group(0) @binding(1) var samp: sampler;
        @fragment fn fs(inp: VSOut) -> @location(0) vec4<f32> {
          return textureSample(tex, samp, vec2<f32>(inp.uv.x, 1.0 - inp.uv.y));
        }`,
    });
    this.pipeline = device.createRenderPipeline({
      layout: device.createPipelineLayout({ bindGroupLayouts: [this.uniformBind] }),
      vertex: { module, entryPoint: 'vs' },
      fragment: { module, entryPoint: 'fs', targets: [{ format: this.format }] },
      primitive: { topology: 'triangle-list' },
    });
  }
  resize(cssW, cssH) {
    const [w, h] = backingSize(cssW, cssH);
    this.canvas.width = w; this.canvas.height = h;
  }
  present(bgr) {
    if (this.dead) throw new Error('WebGPU device lost');
    const s = this.scratch, n = W * H;
    for (let i = 0, j = 0, k = 0; i < n; i++, j += 3, k += 4) {
      s[k] = bgr[j + 2]; s[k + 1] = bgr[j + 1]; s[k + 2] = bgr[j]; s[k + 3] = 255;
    }
    const device = this.device;
    device.queue.writeTexture(
      { texture: this.texture }, s, { bytesPerRow: W * 4, rowsPerImage: H }, { width: W, height: H });
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginRenderPass({
      colorAttachments: [{
        view: this.ctx.getCurrentTexture().createView(),
        loadOp: 'clear', clearValue: { r: 0, g: 0, b: 0, a: 1 }, storeOp: 'store',
      }],
    });
    pass.setPipeline(this.pipeline);
    pass.setBindGroup(0, this.bindGroup);
    pass.draw(3);
    pass.end();
    device.queue.submit([encoder.finish()]);
  }
  dispose() {
    this._abandoned = true;
    try { this.texture.destroy(); } catch (e) { /* ignore */ }
    try { this.device.destroy(); } catch (e) { /* ignore */ }
  }
}
