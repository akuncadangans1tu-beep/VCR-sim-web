/* vcr.js — loader + JS API for the VCR-sim WASM engine.
 *
 * The engine is built as a wasm32-wasi executable (Zig). It needs only
 * eight wasi_snapshot_preview1 imports; this module provides a minimal
 * shim (proc_exit is a no-op so the instance stays alive after _start).
 *
 * Engine output: 720x480 frames, 3 bytes/pixel in BGR order.
 */

export const W = 720;
export const H = 480;
export const FPS = 30000 / 1001;

export class VCREngine {
  static async load(url = 'vcr_engine.wasm', onProgress) {
    const eng = new VCREngine();
    await eng.loadFromUrl(url, onProgress);
    return eng;
  }

  constructor() {
    this.E = null;        // wasm exports
    this.mem = null;      // WebAssembly.Memory
    this.handle = 0n;
    this._framePtr = 0;
    this._strBufs = new Map(); // scratch byte-length -> ptr (for string writes)
    this._yuvPlanes = null;    // {cap, Y, U, V} scratch for pushYUV
    this._audioIn = 0; this._audioOut = 0; this._audioCap = 0;
  }

  _wasiImports() {
    const self = this;
    const u8 = () => new Uint8Array(self.mem.buffer);
    return {
      environ_sizes_get(p0, p1) { const d = new DataView(self.mem.buffer); d.setUint32(p0, 0, true); d.setUint32(p1, 0, true); return 0; },
      environ_get() { return 0; },
      clock_time_get(id, prec, res) { new DataView(self.mem.buffer).setBigInt64(res, BigInt(Date.now()) * 1000000n, true); return 0; },
      fd_close() { return 0; },
      fd_seek(fd, off, whence, res) { new DataView(self.mem.buffer).setBigInt64(res, 0n, true); return 0; },
      fd_write(fd, iovs, n, res) {
        // swallow output (no console logging from engine in normal use)
        new DataView(self.mem.buffer).setUint32(res, 0, true); return 0;
      },
      proc_exit(code) { /* no-op: main() is a no-op; keep instance alive */ },
      random_get(p, n) {
        const u = u8();
        // cheap xorshift from a seed — only used for libc seeding
        let s = (Date.now() ^ 0x9e3779b9) >>> 0 || 1;
        for (let i = 0; i < n; i++) { s ^= s << 13; s ^= s >>> 17; s ^= s << 5; u[p + i] = s & 0xff; }
        return 0;
      },
    };
  }

  _afterInstantiate(instance) {
    this.E = instance.exports;
    this.mem = this.E.memory;
    this.E._start(); // runs libc ctors; trailing proc_exit is a no-op
  }

  async _instantiate(bytes) {
    const { instance } = await WebAssembly.instantiate(bytes, { wasi_snapshot_preview1: this._wasiImports() });
    this._afterInstantiate(instance);
  }

  /* Download + compile + instantiate from a URL. Compilation streams in
   * parallel with the download (instantiateStreaming); progress is reported
   * through onProgress. Falls back to plain download+instantiate where
   * streaming compile is unavailable (no TransformStream, server sends the
   * wrong MIME type, older browser). */
  async loadFromUrl(url, onProgress) {
    const t0 = performance.now();
    const report = (text) => { if (onProgress) { try { onProgress(text); } catch (e) { /* ignore */ } } };
    try {
      if (typeof TransformStream === 'undefined' || !WebAssembly.instantiateStreaming) {
        throw new Error('streaming compile unavailable');
      }
      report('downloading engine…');
      const resp = await fetch(url);
      if (!resp.ok) throw new Error('HTTP ' + resp.status + ' fetching ' + url);
      if (!resp.body || !resp.body.pipeThrough) throw new Error('response not streamable');
      const total = +(resp.headers.get('content-length') || 0);
      let loaded = 0;
      let lastReport = 0;
      const counting = new TransformStream({
        transform(chunk, ctrl) {
          loaded += chunk.byteLength;
          const now = performance.now();
          if (now - lastReport > 150) {
            lastReport = now;
            report(total > 0 && loaded <= total
              ? 'downloading engine… ' + (loaded / 1048576).toFixed(1) + ' / ' + (total / 1048576).toFixed(1) + ' MB'
              : 'downloading engine… ' + (loaded / 1048576).toFixed(1) + ' MB');
          }
          ctrl.enqueue(chunk);
        },
      });
      report('compiling engine as it downloads…');
      const streamed = new Response(resp.body.pipeThrough(counting), {
        headers: { 'Content-Type': 'application/wasm' },
      });
      const { instance } = await WebAssembly.instantiateStreaming(streamed, { wasi_snapshot_preview1: this._wasiImports() });
      this._afterInstantiate(instance);
    } catch (e) {
      report('downloading engine…');
      const resp = await fetch(url);
      if (!resp.ok) throw new Error('HTTP ' + resp.status + ' fetching ' + url);
      const bytes = await resp.arrayBuffer();
      const { instance } = await WebAssembly.instantiate(bytes, { wasi_snapshot_preview1: this._wasiImports() });
      this._afterInstantiate(instance);
    }
    this.loadMs = Math.round(performance.now() - t0);
  }

  /* ---------------------------------------------------------- helpers */
  _malloc(n) { return this.E.vcr_malloc(n); }
  _free(p) { if (p) this.E.vcr_free(p); }
  _u8() { return new Uint8Array(this.mem.buffer); }

  _writeStr(s) {
    const bytes = new TextEncoder().encode(s);
    const p = this._malloc(bytes.length + 1);
    this._u8().set(bytes, p);
    this._u8()[p + bytes.length] = 0;
    return p;
  }

  _readStrCall(fn, a1, cap = 256) {
    const p = this._malloc(cap);
    const n = fn(a1, p, cap);
    let s = '';
    if (n > 0) s = new TextDecoder().decode(this._u8().subarray(p, p + Math.min(n, cap - 1)));
    this._free(p);
    return s;
  }

  /* ------------------------------------------------------------- API */
  version() { return this.E.vcr_version(); }

  create() {
    this.handle = this.E.vcr_create();
    this._framePtr = this._malloc(W * H * 3);
    return this.handle;
  }

  destroy() {
    if (this.handle) this.E.vcr_destroy(this.handle);
    this.handle = 0n;
  }

  start(preset, gen = 1, seed = 1) {
    const p = this._writeStr(preset || 'clean');
    const rc = this.E.vcr_start(this.handle, p, gen | 0, BigInt(seed));
    this._free(p);
    return rc;
  }

  paramKeys() {
    const n = this.E.vcr_param_count();
    const keys = [];
    for (let i = 0; i < n; i++) keys.push(this._readStrCall((a, b, c) => this.E.vcr_param_key(a, b, c), i, 64));
    return keys;
  }

  presetNames() {
    const n = this.E.vcr_presets_count();
    const names = [];
    for (let i = 0; i < n; i++) names.push(this._readStrCall((a, b, c) => this.E.vcr_preset_name(a, b, c), i, 64));
    return names;
  }

  setParam(key, v) {
    const p = this._writeStr(key);
    const ok = this.E.vcr_set_param(this.handle, p, +v);
    this._free(p);
    return ok;
  }

  getParam(key) {
    const p = this._writeStr(key);
    const v = this.E.vcr_get_param(this.handle, p);
    this._free(p);
    return v;
  }

  setGen(g) { this.E.vcr_set_gen(this.handle, g | 0); }
  gen() { return this.E.vcr_gen(this.handle); }
  setMacrovision(on) { this.E.vcr_set_macrovision(on ? 1 : 0); }
  event(kind) { const p = this._writeStr(kind); this.E.vcr_event(this.handle, p); this._free(p); }
  fieldIndex() { return Number(this.E.vcr_field_index(this.handle)); }
  diag() { return this._readStrCall((a, b, c) => this.E.vcr_diag(a, b, c), this.handle, 512); }

  /* Render the next frame into the internal frame buffer.
   * Returns a fresh Uint8Array view over wasm memory (BGR, W*H*3).
   * The view is invalidated by the next engine call that grows memory,
   * so present it (or copy) before calling nextFrame() again. */
  nextFrame() {
    const n = this.E.vcr_next_frame(this.handle, this._framePtr);
    if (n < W * H * 3) return null;
    return new Uint8Array(this.mem.buffer, this._framePtr, W * H * 3);
  }

  /* Push one I420 frame (packed, tight chroma rows = ceil(cw/2)) with
   * presentation time pts in seconds. mode: 0 stretch, 1 fit, 2 fill. */
  pushYUV(Y, U, V, cw, ch, rot, mode, pts) {
    const needY = cw * ch, needC = Math.ceil(cw / 2) * Math.ceil(ch / 2);
    if (!this._yuvPlanes || this._yuvPlanes.capY < needY || this._yuvPlanes.capC < needC) {
      if (this._yuvPlanes) { this._free(this._yuvPlanes.Y); this._free(this._yuvPlanes.U); this._free(this._yuvPlanes.V); }
      const Yp = this._malloc(needY), Up = this._malloc(needC), Vp = this._malloc(needC);
      this._yuvPlanes = { capY: needY, capC: needC, Y: Yp, U: Up, V: Vp };
    }
    const P = this._yuvPlanes, u8 = this._u8();
    u8.set(Y.subarray(0, needY), P.Y);
    u8.set(U.subarray(0, needC), P.U);
    u8.set(V.subarray(0, needC), P.V);
    return this.E.vcr_push_yuv(this.handle, P.Y, P.U, P.V, cw, ch, rot | 0, mode | 0, +pts);
  }

  sourceEnd() { this.E.vcr_source_end(this.handle); }
  sourceClear() { this.E.vcr_source_clear(this.handle); }

  /* Run the VHS audio simulation over n mono samples at 48 kHz.
   * in/out are Float32Array; k0 = absolute sample position of in[0]. */
  audio(inF32, outF32, n, k0) {
    if (n > this._audioCap) {
      this._free(this._audioIn); this._free(this._audioOut);
      this._audioIn = this._malloc(n * 4); this._audioOut = this._malloc(n * 4);
      this._audioCap = n;
    }
    // copy via a DataView-safe path (wasm memory may have grown)
    new Float32Array(this.mem.buffer, this._audioIn, n).set(inF32.subarray(0, n));
    const m = this.E.vcr_audio(this.handle, this._audioIn, this._audioOut, n, BigInt(k0));
    if (m > 0) outF32.set(new Float32Array(this.mem.buffer, this._audioOut, m).subarray(0, Math.min(m, outF32.length)));
    return m;
  }
}
