import { readFileSync } from 'node:fs';
const buf = readFileSync('dist/vcr_engine.wasm');
let mem = null;
const dv = () => new DataView(mem.buffer);
const wasi = {
  environ_sizes_get(p0, p1) { const d = dv(); d.setUint32(p0, 0, true); d.setUint32(p1, 0, true); return 0; },
  environ_get() { return 0; },
  clock_time_get(id, prec, res) { dv().setBigInt64(res, BigInt(Date.now()) * 1000000n, true); return 0; },
  fd_close() { return 0; },
  fd_seek(fd, off, whence, res) { dv().setBigInt64(res, 0n, true); return 0; },
  fd_write(fd, iovs, n, res) { dv().setUint32(res, 0, true); return 0; },
  proc_exit(code) { /* no-op: keep module alive */ },
  random_get(p, n) { const u = new Uint8Array(mem.buffer, p, n); for (let i = 0; i < n; i++) u[i] = (Math.random() * 256) | 0; return 0; },
};
const { instance } = await WebAssembly.instantiate(buf, { wasi_snapshot_preview1: wasi });
mem = instance.exports.memory;
const E = instance.exports;
E._start();
const enc = new TextEncoder(), dec = new TextDecoder();
const allocStr = (s) => { const p = E.vcr_malloc(enc.encode(s).length + 1); new Uint8Array(mem.buffer, p, s.length + 1).set(enc.encode(s)); return p; };
const readStr = (len) => { const p = E.vcr_malloc(len); const n = E.vcr_diag ? 0 : 0; return p; };
function getStr(fn, a1, cap = 256) { const p = E.vcr_malloc(cap); const n = fn(a1, p, cap); const s = dec.decode(new Uint8Array(mem.buffer, p, Math.max(0, n))); E.vcr_free(p); return s; }
console.log('version', E.vcr_version());
const pc = E.vcr_param_count(); const keys = [];
for (let i = 0; i < pc; i++) keys.push(getStr((a,b,c)=>E.vcr_param_key(a,b,c), i, 64));
console.log('params('+pc+'):', keys.join(','));
const nc = E.vcr_presets_count(); const names = [];
for (let i = 0; i < nc; i++) names.push(getStr((a,b,c)=>E.vcr_preset_name(a,b,c), i, 64));
console.log('presets('+nc+'):', names.join(','));
const h = E.vcr_create();
console.log('handle', h);
const presetP = allocStr(names[0] || '');
const rc = E.vcr_start(h, presetP, 0, 12345n);
console.log('start rc', rc);
E.vcr_free(presetP);
const W = 720, H = 480;
const outP = E.vcr_malloc(W * H * 3);
let sum = 0, nz = 0;
for (let f = 0; f < 5; f++) {
  const r = E.vcr_next_frame(h, outP);
  const px = new Uint8Array(mem.buffer, outP, W * H * 3);
  let s = 0; for (let i = 0; i < px.length; i += 997) s += px[i];
  sum += s; if (s > 0) nz++;
  console.log('frame', f, 'rc', r, 'sampleSum', s, 'field', E.vcr_field_index(h).toString());
}
// push a synthetic YUV frame and grab one more
const cw = 64, ch = 64;
const Y = E.vcr_malloc(cw * ch), U = E.vcr_malloc(cw * ch / 4), V = E.vcr_malloc(cw * ch / 4);
new Uint8Array(mem.buffer, Y, cw * ch).fill(200);
new Uint8Array(mem.buffer, U, cw * ch / 4).fill(128);
new Uint8Array(mem.buffer, V, cw * ch / 4).fill(128);
console.log('push_yuv rc', E.vcr_push_yuv(h, Y, U, V, cw, ch, 0, 0, 0, 0.0));
const r2 = E.vcr_next_frame(h, outP);
const px2 = new Uint8Array(mem.buffer, outP, W * H * 3);
let s2 = 0; for (let i = 0; i < px2.length; i += 997) s2 += px2[i];
console.log('after yuv frame rc', r2, 'sampleSum', s2);
const dp = E.vcr_malloc(512); const dn = E.vcr_diag(h, dp, 512);
console.log('diag:', dec.decode(new Uint8Array(mem.buffer, dp, Math.max(0, dn))));
E.vcr_destroy(h);
console.log('SMOKE OK', nz > 0 && s2 > 0 ? 'PASS' : 'CHECK');
