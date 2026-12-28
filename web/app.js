/* app.js — VCR-sim web UI.
 *
 * The engine runs in a Web Worker (engine-worker.js) so the main thread
 * never blocks: capture, rendering and audio plumbing stay at full UI
 * rate even when the deck can only sustain a few fps on weak hardware.
 */

import { W, H, FPS } from './vcr.js';
import { CpuRenderer, GlRenderer, GpuRenderer, detectBackends } from './renderers.js';

const $ = (s) => document.querySelector(s);

/* ------------------------------------------------------------------ */
/* Tweak table (mirrors the Android app's panels)                      */
/* ------------------------------------------------------------------ */
const tw = (label, key, lo, hi) => ({ label, key, lo, hi });
const PANELS = [
  ['tape', [
    tw('snow', 'head_noise', 0, 0.12), tw('tracking', 'track', -0.7, 0.7),
    tw('head switch', 'hs_pos', 0, 45), tw('switch gap', 'hs_gap', 0, 900),
    tw('switch skew', 'hs_skew', 0, 150), tw('head wear', 'wear', 0, 1),
    tw('dropouts', 'drop_rate', 0, 12), tw('jitter', 'jitter', 0, 2),
    tw('chroma noise', 'chroma_noise', 0, 14), tw('colour bleed', 'cbleed', 0, 1),
    tw('sharpness', 'sharp', 0, 3), tw('tape speed (0 SP, 1 LP, 2 EP)', 'tape_speed', 0, 2),
    tw('deck heads (2 or 4)', 'heads', 2, 4),
  ]],
  ['vcr', [
    tw('comp threshold', 'doc', 0, 0.6), tw('comp reach', 'doc_max', 0, 40),
    tw('lost level', 'snow', 0, 260), tw('smear bend', 'sm_bend', 0, 3),
    tw('smear trail', 'sm_trail', 0, 3), tw('noise canceller', 'nr', 0, 14),
    tw('luma bandwidth', 'luma_mhz', 1, 3.4), tw('sync lock', 'afc', 0.01, 0.25),
    tw('colour killer', 'kill', 0, 12), tw('azimuth leak', 'adj', 0, 0.5),
    tw('head mismatch', 'hmatch', 0, 0.5), tw('dirty head', 'clog', 0, 1),
    tw('nonlinear emphasis', 'nlemph', 0, 1.5), tw('hq noise reducer', 'ynr', 0, 10),
    tw('auto tracking', 'autotrack', 0, 1),
  ]],
  ['deck options 2', [
    tw('smear snow', 'sm_snow', 0, 1), tw('smear size', 'sm_size', 0.3, 6),
    tw('chroma snow', 'csnow', 0, 1), tw('rf level', 'rf', 0.1, 1.5),
    tw('tbc', 'tbc', 0, 1), tw('crease white', 'cr_white', 0, 1),
    tw('crease snow', 'cr_snow', 0, 1), tw('crease size', 'cr_size', 0.3, 6),
    tw('contrast', 'v_con', 0, 2.5), tw('brightness', 'v_bri', -0.5, 0.5),
    tw('saturation', 'v_sat', 0, 3), tw('snow grain', 'sn_grain', 0, 1),
    tw('composite input (0 off, 1 on)', 'comp_in', 0, 1),
    tw('tv decoder (0 s-video, 1 notch, 2 comb)', 'tv_dec', 0, 2),
  ]],
  ['sound', [
    tw('damage rip', 'a_rip', 0, 1), tw('hiss', 'a_hiss', 0, 5),
    tw('wow & flutter', 'a_wow', 0, 8), tw('muffle', 'a_muffle', 0, 1),
    tw('saturation', 'a_drive', 0.3, 5),
  ]],
  ['advanced', [
    tw('grain', 'grain', 0, 0.5), tw('adj colour', 'adj_c', 0, 2),
    tw('azimuth', 'az', 0, 1), tw('track wander', 'track_wander', 0, 0.3),
    tw('track curve', 'track_curve', 0, 0.5), tw('drop len lo', 'drop_len_lo', 1, 500),
    tw('drop len hi', 'drop_len_hi', 1, 1000), tw('rec bandwidth', 'rec_mhz', 1, 5),
    tw('white clip', 'white_clip', 50, 255), tw('ripple', 'ripple', 0, 2),
    tw('hue jitter', 'hue_jit', 0, 0.3), tw('follow', 'follow', 0, 1.5),
    tw('chroma delay', 'cdelay', 0, 20), tw('apc', 'apc', 0, 0.5),
    tw('contrast (core)', 'contrast', 0.5, 2), tw('brightness (core)', 'bright', -0.5, 0.5),
    tw('knee', 'knee', 0.5, 1.2), tw('saturation (core)', 'sat', 0, 2.5),
    tw('warmth', 'warm', -0.05, 0.05), tw('highlight desat', 'hl_desat', 0, 1),
    tw('random smears', 'r_smear', 0, 1), tw('random creases', 'r_crease', 0, 1),
    tw('random dropouts', 'r_drop', 0, 1), tw('random mistracks', 'r_mistrack', 0, 1),
    tw('random roll', 'r_roll', 0, 1),
  ]],
];
for (let i = 0; i < 5; i++) {
  const k = 'pc' + (i + 1);
  PANELS.push(['crease ' + (i + 1), [
    tw('amount', k, 0, 1), tw('position (top to bottom)', k + '_y', 0, 1),
    tw('size', k + '_size', 0.3, 6), tw('white', k + '_white', 0, 1),
    tw('snow', k + '_snow', 0, 1), tw('movement speed', k + '_speed', 0, 1),
  ]]);
}

/* ------------------------------------------------------------------ */
/* Worker client                                                       */
/* ------------------------------------------------------------------ */
class EngineClient {
  constructor() {
    this.worker = new Worker(new URL('./engine-worker.js', import.meta.url), { type: 'module' });
    this.seq = 0;
    this.pending = new Map(); // id -> resolve
    this.onFrame = null;      // (Uint8Array) => void
    this.onDiag = null;
    this.onProgress = null;   // (text) => void
    this.worker.onmessage = (e) => {
      const m = e.data;
      if (m.type === 'frame' && m.diag && this.onDiag) this.onDiag(m.diag);
      if (m.type === 'progress') { if (this.onProgress) this.onProgress(m.text); return; }
      if (m.type === 'error') { console.error('engine worker:', m.message); return; }
      let res = this.pending.get(m.id);
      if (!res && m.id == null && this.pending.size) {
        // Defensive: a reply without an id resolves the oldest request, so
        // a protocol mismatch can never hang startup forever.
        const first = this.pending.keys().next().value;
        res = this.pending.get(first);
        this.pending.delete(first);
      } else if (res) {
        this.pending.delete(m.id);
      }
      if (res) res(m);
    };
    this.worker.onerror = (e) => console.error('engine worker:', e.message || e);
  }
  _request(msg) {
    msg.id = ++this.seq;
    return new Promise((resolve) => {
      this.pending.set(msg.id, resolve);
      this.worker.postMessage(msg);
    });
  }
  _fire(msg) { this.worker.postMessage(msg); }
  async init(payload) { return this._request(Object.assign({ type: 'init' }, payload)); }
  start(preset, gen, seed) { return this._request({ type: 'start', preset, gen, seed }); }
  getParams() { return this._request({ type: 'getParams' }); }
  diag() { return this._request({ type: 'diag' }); }
  setParam(key, v) { this._fire({ type: 'setParam', key, v }); }
  event(kind) { this._fire({ type: 'event', kind }); }
  setGen(gen) { this._fire({ type: 'setGen', gen }); }
  setMacrovision(on) { this._fire({ type: 'macrovision', on }); }
  sourceClear() { this._fire({ type: 'sourceClear' }); }
  pushYUV(Y, U, V, cw, ch, rot, mode, pts) {
    this._fire({ type: 'pushYUV', Y, U, V, cw, ch, rot, mode, pts });
  }
  nextFrame() { return this._request({ type: 'nextFrame' }); }
  audio(buf) {
    const p = this._request({ type: 'audio', buf });
    // transfer the buffer we just posted: re-post trick not needed —
    // _request already cloned it; instead hand the buffer over directly:
    return p;
  }
  audioBuffer(f32) {
    const id = ++this.seq;
    const p = new Promise((resolve) => this.pending.set(id, resolve));
    this.worker.postMessage({ type: 'audio', id, buf: f32.buffer }, [f32.buffer]);
    return p;
  }
}

/* ------------------------------------------------------------------ */
/* App state                                                           */
/* ------------------------------------------------------------------ */
const S = {
  client: null,
  ready: false,
  renderer: null,
  rendererKind: null,
  playing: true,
  preset: null,
  gen: 1,
  seed: (Math.random() * 1e9) | 0,
  tweaks: new Map(),
  sliders: new Map(),
  sourceMode: 'none',
  aspectMode: 1,
  audioOn: false,
  frameInFlight: false,
  queuedRefresh: false,
  nextDue: 0,
  lastPushedPts: -1,
  ptsOffset: 0,      // enginePts = loopBase + videoTime - ptsOffset
  loopBase: 0,
  lastVideoT: -1,
  videoEl: null,
  camStream: null,
  actx: null, worklet: null, mediaSrc: null, capture: null, audioQueue: [],
  audioInFlight: false,
  pendingFile: null,
  _posted: 0, _playStart: 0,
  fpsFrames: 0, fpsTimer: 0, diagTimer: 0,
};

function fmt(v) {
  if (Math.abs(v) >= 100) return v.toFixed(0);
  if (Math.abs(v) >= 10) return v.toFixed(1);
  return (+v.toPrecision(3)).toString();
}

/* ------------------------------------------------------------------ */
/* Renderer management                                                 */
/* ------------------------------------------------------------------ */
async function makeRenderer(kind) {
  const canvas = $('#screen');
  if (kind === 'webgpu') {
    const r = new GpuRenderer(canvas);
    r.ready.catch(() => {}); // swallow a late rejection if we time out below
    try {
      // Some old GPU drivers hang in requestAdapter()/requestDevice() for
      // tens of seconds — never let WebGPU block startup; fall back instead.
      await Promise.race([
        r.ready,
        new Promise((_, rej) => setTimeout(() => rej(new Error('WebGPU init timed out')), 2500)),
      ]);
    } catch (e) { r.dispose(); throw e; }
    return r;
  }
  if (kind === 'webgl2') return new GlRenderer(canvas, 2);
  if (kind === 'webgl') return new GlRenderer(canvas, 1);
  return new CpuRenderer(canvas);
}

async function setRenderer(kind) {
  const avail = detectBackends();
  const order = [kind, 'webgpu', 'webgl2', 'webgl', 'cpu'].filter((k, i, a) => a.indexOf(k) === i)
    .filter((k) => k === 'cpu' || avail[k]);
  let lastErr = null;
  for (const k of order) {
    try {
      const r = await makeRenderer(k);
      if (S.renderer) { try { S.renderer.dispose(); } catch (e) {} }
      S.renderer = r; S.rendererKind = k;
      fitCanvas();
      return true;
    } catch (e) { lastErr = e; }
  }
  console.error('renderer failed:', lastErr);
  return false;
}

function fitCanvas() {
  const box = $('#stageBox');
  const r = box.getBoundingClientRect();
  if (!S.renderer || r.width < 10 || r.height < 10) return;
  // Fit the 720x480 (3:2) picture into the stage box, centered with
  // letterbox bars — the preview always fits the available screen area.
  const ar = W / H;
  let w = r.width, h = w / ar;
  if (h > r.height) { h = r.height; w = h * ar; }
  w = Math.round(w); h = Math.round(h);
  const c = $('#screen');
  c.style.width = w + 'px';
  c.style.height = h + 'px';
  S.renderer.resize(w, h);
}

/* ------------------------------------------------------------------ */
/* Engine controls (via worker)                                        */
/* ------------------------------------------------------------------ */
async function restartEngine() {
  if (!S.client || !S.ready) return;
  // re-anchor source pts so the (restarted) engine clock lines up with video time
  if (S.sourceMode !== 'none' && S.videoEl) {
    S.ptsOffset = S.loopBase + (S.videoEl.currentTime || 0);
    S.lastPushedPts = -1;
    S.lastVideoT = S.videoEl.currentTime || 0;
  }
  S.client.sourceClear();
  await S.client.start(S.preset, S.gen, S.seed);
  for (const [k, v] of S.tweaks) S.client.setParam(k, v);
  const r = await S.client.getParams();
  if (r.type === 'params') refreshSliders(r.values);
}

function refreshSliders(values) {
  for (const [key, s] of S.sliders) {
    const v = values[key];
    if (v === undefined) continue;
    const p = Math.round(1000 * (v - s.tw.lo) / (s.tw.hi - s.tw.lo));
    s.input.value = Math.max(0, Math.min(1000, p));
    s.val.textContent = fmt(v);
  }
}

function buildPanels() {
  const host = $('#panels');
  for (const [name, tweaks] of PANELS) {
    const det = document.createElement('details');
    det.className = 'panel';
    if (name === 'tape') det.open = true;
    const sum = document.createElement('summary');
    sum.textContent = name;
    det.appendChild(sum);
    const body = document.createElement('div');
    body.className = 'panel-body';
    for (const t of tweaks) {
      const row = document.createElement('div');
      row.className = 'tweak';
      const lab = document.createElement('label');
      lab.textContent = t.label;
      const val = document.createElement('span');
      val.className = 'tval';
      row.append(lab, val);
      const input = document.createElement('input');
      input.type = 'range'; input.min = 0; input.max = 1000; input.step = 1;
      input.addEventListener('input', () => {
        const v = t.lo + (t.hi - t.lo) * (+input.value) / 1000;
        val.textContent = fmt(v);
        S.tweaks.set(t.key, v);
        if (S.client && S.ready) S.client.setParam(t.key, v);
        liveRefresh();
      });
      row.appendChild(input);
      body.appendChild(row);
      S.sliders.set(t.key, { input, val, tw: t });
    }
    det.appendChild(body);
    host.appendChild(det);
  }
}

/* ------------------------------------------------------------------ */
/* Video source: file / camera -> I420 -> worker                       */
/* ------------------------------------------------------------------ */
const capCanvas = document.createElement('canvas');
const capCtx = capCanvas.getContext('2d', { willReadFrequently: true });
let capW = 0, capH = 0, capY = null, capU = null, capV = null;

function clamp255(x) { return x < 0 ? 0 : x > 255 ? 255 : x; }

function captureVideoFrame(video) {
  const vw = video.videoWidth, vh = video.videoHeight;
  if (!vw || !vh || video.readyState < 2) return false;
  const scale = Math.min(1, 854 / vw);
  const w = Math.max(2, (Math.round(vw * scale) / 2) | 0) * 2;
  const h = Math.max(2, (Math.round(vh * scale) / 2) | 0) * 2;
  if (w !== capW || h !== capH) {
    capW = w; capH = h;
    capCanvas.width = w; capCanvas.height = h;
    capY = new Uint8Array(w * h);
    capU = new Uint8Array((w / 2) * (h / 2));
    capV = new Uint8Array((w / 2) * (h / 2));
  }
  capCtx.drawImage(video, 0, 0, w, h);
  const img = capCtx.getImageData(0, 0, w, h).data;
  const Y = capY, U = capU, V = capV;
  for (let y = 0, i = 0; y < h; y++) {
    for (let x = 0; x < w; x++, i += 4) {
      const r = img[i], g = img[i + 1], b = img[i + 2];
      Y[y * w + x] = clamp255(Math.round(16 + 0.2568 * r + 0.5041 * g + 0.0979 * b));
    }
  }
  for (let y = 0; y < h / 2; y++) {
    for (let x = 0; x < w / 2; x++) {
      let r = 0, g = 0, b = 0;
      const i00 = ((y * 2) * w + x * 2) * 4;
      for (let k = 0; k < 4; k++) {
        const i = i00 + ((k & 1) * 4) + ((k >> 1) * w * 4);
        r += img[i]; g += img[i + 1]; b += img[i + 2];
      }
      const p = y * (w / 2) + x;
      U[p] = clamp255(Math.round(128 - 0.1483 * (r / 4) - 0.2910 * (g / 4) + 0.4392 * (b / 4)));
      V[p] = clamp255(Math.round(128 + 0.3678 * (r / 4) - 0.3716 * (g / 4) - 0.0714 * (b / 4)));
    }
  }
  const t = video.currentTime || 0;
  // loop wrap: keep engine pts monotonic and drop stale frames
  if (S.lastVideoT >= 0 && t < S.lastVideoT - 1 && video.duration && isFinite(video.duration)) {
    S.loopBase += video.duration;
    S.client.sourceClear();
    S.lastPushedPts = -1;
  }
  S.lastVideoT = t;
  const pts = S.loopBase + t - S.ptsOffset;
  S.client.pushYUV(capY, capU, capV, w, h, 0, S.aspectMode, pts);
  S.lastPushedPts = pts;
  return true;
}

function maybeCapture() {
  if (S.sourceMode === 'none' || !S.videoEl || S.videoEl.readyState < 2) return;
  const t = S.loopBase + (S.videoEl.currentTime || 0) - S.ptsOffset;
  if (Math.abs(t - S.lastPushedPts) > 0.4 / FPS) captureVideoFrame(S.videoEl);
}

async function setSourceFile(file) {
  stopCamera();
  const video = getVideoEl();
  video.src = URL.createObjectURL(file);
  video.loop = true;
  S.sourceMode = 'file';
  S.loopBase = 0; S.ptsOffset = 0; S.lastVideoT = -1; S.lastPushedPts = -1;
  S.client.sourceClear();
  try { await video.play(); } catch (e) { /* user gesture may be needed */ }
  updateSourceLabel(file.name);
  liveRefresh();
}

async function setSourceCamera() {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
    stopCamera();
    S.camStream = stream;
    const video = getVideoEl();
    video.srcObject = stream;
    video.loop = false;
    S.sourceMode = 'camera';
    S.loopBase = 0; S.ptsOffset = 0; S.lastVideoT = -1; S.lastPushedPts = -1;
    S.client.sourceClear();
    await video.play();
    updateSourceLabel('camera');
    liveRefresh();
  } catch (e) {
    alert('Camera unavailable: ' + e.message);
  }
}

function stopCamera() {
  if (S.camStream) { S.camStream.getTracks().forEach((t) => t.stop()); S.camStream = null; }
}

function clearSource() {
  const video = getVideoEl();
  video.pause();
  video.removeAttribute('src'); video.srcObject = null;
  stopCamera();
  S.sourceMode = 'none';
  S.lastPushedPts = -1;
  if (S.client) S.client.sourceClear();
  updateSourceLabel('built-in test signal');
  liveRefresh();
}

function getVideoEl() {
  if (!S.videoEl) {
    const v = document.createElement('video');
    v.playsInline = true;
    v.preload = 'auto';
    // While paused, stepping/seeking the source must update the preview.
    v.addEventListener('seeked', () => liveRefresh());
    v.addEventListener('loadeddata', () => liveRefresh());
    S.videoEl = v;
  }
  return S.videoEl;
}

function updateSourceLabel(name) {
  $('#sourceName').textContent = name;
}

/* ------------------------------------------------------------------ */
/* Audio: 48 kHz chain. Capture (file video) -> worker -> worklet out  */
/* ------------------------------------------------------------------ */
const WORKLET_SRC = `
class VcrPlayer extends AudioWorkletProcessor {
  constructor() {
    super();
    this.queue = [];
    this.head = 0; this.off = 0;
    this.port.onmessage = (e) => {
      if (e.data === 'clear') { this.queue = []; this.head = 0; this.off = 0; }
      else if (e.data instanceof Float32Array) this.queue.push(e.data);
    };
  }
  process(inputs, outputs) {
    const out = outputs[0];
    const n = out[0].length;
    let filled = 0;
    while (filled < n && this.head < this.queue.length) {
      const chunk = this.queue[this.head];
      const take = Math.min(n - filled, chunk.length - this.off);
      out[0].set(chunk.subarray(this.off, this.off + take), filled);
      if (out.length > 1) out[1].set(chunk.subarray(this.off, this.off + take), filled);
      this.off += take; filled += take;
      if (this.off >= chunk.length) { this.head++; this.off = 0; }
    }
    for (let ch = 0; ch < out.length; ch++)
      for (let i = filled; i < n; i++) out[ch][i] = 0;
    if (this.head > 64) { this.queue.splice(0, this.head); this.head = 0; }
    return true;
  }
}
registerProcessor('vcr-player', VcrPlayer);`;

async function ensureAudioGraph() {
  if (!S.actx) {
    S.actx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: 48000 });
    const url = URL.createObjectURL(new Blob([WORKLET_SRC], { type: 'application/javascript' }));
    await S.actx.audioWorklet.addModule(url);
    S.worklet = new AudioWorkletNode(S.actx, 'vcr-player', { numberOfInputs: 0, numberOfOutputs: 1 });
    S.worklet.connect(S.actx.destination);
  }
  if (S.actx.state === 'suspended') await S.actx.resume();
}

function routeAudio() {
  const video = S.videoEl;
  if (S.audioOn && S.sourceMode === 'file' && video && !S.mediaSrc) {
    try {
      S.mediaSrc = S.actx.createMediaElementSource(video);
      S.capture = S.actx.createScriptProcessor(4096, 2, 2);
      const mute = S.actx.createGain(); mute.gain.value = 0;
      S.mediaSrc.connect(S.capture);
      S.capture.connect(mute); mute.connect(S.actx.destination);
      S.capture.onaudioprocess = (e) => {
        const a = e.inputBuffer.getChannelData(0), b = e.inputBuffer.numberOfChannels > 1 ? e.inputBuffer.getChannelData(1) : a;
        const mono = new Float32Array(a.length);
        for (let i = 0; i < a.length; i++) mono[i] = (a[i] + b[i]) * 0.5;
        S.audioQueue.push(mono);
        if (S.audioQueue.length > 64) S.audioQueue.splice(0, S.audioQueue.length - 64);
      };
    } catch (err) { S.mediaSrc = null; }
  }
}

const CHUNK = 4800; // 100 ms of 48 kHz audio per engine call
function bufferedSeconds() {
  if (!S.actx) return 0;
  const played = Math.max(0, (S.actx.currentTime - (S._playStart || 0)) * 48000);
  return Math.max(0, ((S._posted || 0) - played) / 48000);
}

function pumpAudio() {
  if (!S.audioOn || !S.actx || !S.worklet || !S.ready || S.audioInFlight) return;
  if (bufferedSeconds() >= 0.35) return;
  const inp = new Float32Array(CHUNK);
  let got = 0;
  while (got < CHUNK && S.audioQueue.length) {
    const head = S.audioQueue[0];
    const take = Math.min(CHUNK - got, head.length);
    inp.set(head.subarray(0, take), got);
    got += take;
    if (take >= head.length) S.audioQueue.shift(); else S.audioQueue[0] = head.subarray(take);
  }
  S.audioInFlight = true;
  S.client.audioBuffer(inp).then((m) => {
    S.audioInFlight = false;
    if (m && m.type === 'audio' && m.buf && m.buf.byteLength) {
      const out = new Float32Array(m.buf);
      S.worklet.port.postMessage(out);
      S._posted += out.length;
    }
  });
}

/* ------------------------------------------------------------------ */
/* Playback loop                                                       */
/* ------------------------------------------------------------------ */
const frameDur = 1 / FPS;

function fetchFrame() {
  if (S.frameInFlight || !S.ready || !S.renderer) return;
  S.frameInFlight = true;
  maybeCapture();
  S.client.nextFrame().then((m) => {
    S.frameInFlight = false;
    if (m && m.buf) {
      const frame = new Uint8Array(m.buf);
      try { S.renderer.present(frame); S.fpsFrames++; }
      catch (e) { setRenderer('webgl2'); }
    }
    if (S.queuedRefresh) { S.queuedRefresh = false; fetchFrame(); }
  });
}

/* Live preview: reflect the latest settings/source on screen immediately,
 * even while paused. If a frame is already being produced, queue one more
 * so the freshest state wins. While playing, the loop already keeps the
 * preview current, so this is a no-op. */
function liveRefresh() {
  if (!S.ready || S.playing) return;
  if (S.frameInFlight) { S.queuedRefresh = true; return; }
  fetchFrame();
}

function tick(ts) {
  requestAnimationFrame(tick);
  if (!S.ready || !S.renderer) return;
  const now = ts / 1000;
  if (!S.nextDue) S.nextDue = now;
  if (S.playing) {
    let guard = 0;
    while (S.nextDue <= now + 0.001 && !S.frameInFlight && guard++ < 4) {
      fetchFrame();
      S.nextDue += frameDur;
    }
    if (S.nextDue < now - 4 * frameDur) S.nextDue = now; // drop backlog, resync
  } else {
    S.nextDue = now;
  }
  pumpAudio();

  const dt = 1 / 60;
  S.fpsTimer += dt;
  S.diagTimer += dt;
  if (S.fpsTimer >= 0.5) {
    $('#fps').textContent = Math.round(S.fpsFrames / S.fpsTimer) + ' fps';
    S.fpsFrames = 0; S.fpsTimer = 0;
  }
  if (S.diagTimer >= 2) {
    S.diagTimer = 0;
    S.client.diag().then((m) => { if (m && m.text) $('#diag').textContent = m.text; });
  }
}

/* ------------------------------------------------------------------ */
/* Init                                                                */
/* ------------------------------------------------------------------ */
async function init() {
  const status = $('#status');
  try {
    if (!window.WebAssembly) throw new Error('WebAssembly is not supported in this browser.');
    if (!window.Worker) throw new Error('Web Workers are not supported in this browser.');
    const setPhase = (t) => { status.textContent = t; $('#loading').textContent = t; };
    setPhase('loading engine…');
    S.client = new EngineClient();
    S.client.onDiag = (t) => { $('#diag').textContent = t; };
    S.client.onProgress = setPhase;

    const ready = await S.client.init({ url: new URL('vcr_engine.wasm', location.href).href });
    if (ready.type !== 'ready') throw new Error('engine failed to start');

    // presets + generations
    const presets = ready.presets;
    const psel = $('#presetSel');
    for (const p of presets) {
      const o = document.createElement('option');
      o.value = p; o.textContent = p;
      psel.appendChild(o);
    }
    S.preset = presets[0] || 'clean';
    psel.value = S.preset;
    const gsel = $('#genSel');
    for (let g = 1; g <= 8; g++) {
      const o = document.createElement('option');
      o.value = g; o.textContent = g + (g === 1 ? ' generation' : ' generations');
      gsel.appendChild(o);
    }
    gsel.value = '1';
    $('#seedInput').value = S.seed;

    buildPanels();
    S.ready = true;
    await restartEngine();

    // Display backend is auto-selected (best available wins) — no UI for it.
    const avail = detectBackends();
    setPhase('initializing display…');
    await setRenderer(avail.webgpu ? 'webgpu' : avail.webgl2 ? 'webgl2' : avail.webgl ? 'webgl' : 'cpu');

    status.textContent = '';
    $('#loading').style.display = 'none';
    requestAnimationFrame(tick);
    if (S.pendingFile) {
      const f = S.pendingFile;
      S.pendingFile = null;
      await setSourceFile(f);
      routeAudio();
    }
    setTimeout(() => { status.textContent = 'engine ' + ready.version + ' · wasm ' + ready.loadMs + ' ms'; }, 50);
  } catch (e) {
    status.innerHTML = '<span class="err">Failed to load: ' + e.message + '</span>';
    $('#loading').textContent = e.message;
    console.error(e);
  }
}

function wireUI() {
  $('#playBtn').addEventListener('click', () => {
    S.playing = !S.playing;
    $('#playBtn').textContent = S.playing ? 'Pause' : 'Play';
    if (S.sourceMode !== 'none' && S.videoEl) {
      if (S.playing) S.videoEl.play(); else S.videoEl.pause();
    }
    S.nextDue = 0;
    liveRefresh();
  });
  $('#presetSel').addEventListener('change', (e) => { S.preset = e.target.value; restartEngine().then(() => liveRefresh()); });
  $('#genSel').addEventListener('change', (e) => { S.gen = +e.target.value; if (S.client && S.ready) S.client.setGen(S.gen); liveRefresh(); });
  $('#seedBtn').addEventListener('click', () => {
    S.seed = (Math.random() * 1e9) | 0;
    $('#seedInput').value = S.seed;
    restartEngine().then(() => liveRefresh());
  });
  $('#seedInput').addEventListener('change', (e) => {
    S.seed = (+e.target.value) || 1;
    restartEngine().then(() => liveRefresh());
  });
  $('#macroToggle').addEventListener('change', (e) => { if (S.client && S.ready) S.client.setMacrovision(e.target.checked); liveRefresh(); });
  $('#resetBtn').addEventListener('click', () => { S.tweaks.clear(); restartEngine().then(() => liveRefresh()); });

  for (const kind of ['mistrack', 'smear', 'crease', 'dropouts']) {
    const btn = document.querySelector('[data-event="' + kind + '"]');
    if (btn) btn.addEventListener('click', () => { if (S.client && S.ready) { S.client.event(kind); liveRefresh(); } });
  }

  $('#fileInput').addEventListener('change', async (e) => {
    const f = e.target.files[0];
    if (f && S.ready) { await setSourceFile(f); routeAudio(); }
    e.target.value = '';
  });

  // Drag & drop (and paste) a video file anywhere to load it as the source.
  const isVideoFile = (file) =>
    file && (file.type.startsWith('video/') || /\.(mp4|webm|mov|mkv|m4v|ogv|3gp)$/i.test(file.name));
  const loadDroppedFile = async (file) => {
    if (!isVideoFile(file)) return;
    if (!S.ready) { S.pendingFile = file; return; }
    await setSourceFile(file);
    routeAudio();
  };
  let dragDepth = 0;
  const hasFiles = (e) =>
    e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files');
  window.addEventListener('dragenter', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth++;
    document.body.classList.add('dropping');
  });
  window.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
  window.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) document.body.classList.remove('dropping');
  });
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    dragDepth = 0;
    document.body.classList.remove('dropping');
    const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    loadDroppedFile(file);
  });
  document.addEventListener('paste', (e) => {
    const file = e.clipboardData && e.clipboardData.files && e.clipboardData.files[0];
    if (file) loadDroppedFile(file);
  });
  $('#camBtn').addEventListener('click', () => { if (S.ready) setSourceCamera(); });
  $('#srcNoneBtn').addEventListener('click', clearSource);
  $('#aspectSel').addEventListener('change', (e) => { S.aspectMode = +e.target.value; S.lastPushedPts = -1; liveRefresh(); });

  $('#audioToggle').addEventListener('change', async (e) => {
    S.audioOn = e.target.checked;
    if (S.audioOn) {
      await ensureAudioGraph();
      routeAudio();
      S._posted = 0;
      S._playStart = S.actx.currentTime;
    } else if (S.worklet) {
      S.worklet.port.postMessage('clear');
      S.audioQueue = [];
    }
  });

  $('#fsBtn').addEventListener('click', () => {
    const el = $('#stage');
    if (document.fullscreenElement) document.exitFullscreen();
    else if (el.requestFullscreen) el.requestFullscreen();
  });

  $('#panelToggle').addEventListener('click', () => {
    document.body.classList.toggle('panel-hidden');
    setTimeout(fitCanvas, 60);
  });

  new ResizeObserver(() => fitCanvas()).observe($('#stageBox'));
  window.addEventListener('resize', fitCanvas);
}

document.addEventListener('DOMContentLoaded', () => { wireUI(); init(); });
