/* engine-worker.js — runs the VCR engine off the main thread.
 *
 * Protocol (all messages are plain objects):
 *   in : {type:'init', bytes}               -> out {type:'ready', version, presets, paramKeys, loadMs}
 *   in : {type:'start', preset, gen, seed}  -> out {type:'started', gen}
 *   in : {type:'getParams'}                 -> out {type:'params', values:{key:number}}
 *   in : {type:'setParam', key, v}          (fire-and-forget)
 *   in : {type:'event', kind}               (fire-and-forget)
 *   in : {type:'setGen', gen}               (fire-and-forget)
 *   in : {type:'macrovision', on}           (fire-and-forget)
 *   in : {type:'pushYUV', Y,U,V,cw,ch,rot,mode,pts}  (buffers cloned, not transferred)
 *   in : {type:'sourceEnd'|'sourceClear'}
 *   in : {type:'nextFrame', id}             -> out {type:'frame', id, buf, diag?}  (buf transferred)
 *   in : {type:'audio', id, buf}            -> out {type:'audio', id, buf}          (buf transferred both ways)
 *   in : {type:'diag'}                      -> out {type:'diag', text}
 *   in : {type:'error', message}            (worker -> main, unsolicited)
 */

import { VCREngine } from './vcr.js';

let eng = null;
let audioK0 = 0;
let framesDone = 0;
let expEng = null;
let expAudioK0 = 0;

function reply(msg, transfer) {
  self.postMessage(msg, transfer || []);
}

self.onmessage = async (e) => {
  const m = e.data;
  try {
    switch (m.type) {
      case 'init': {
        const t0 = performance.now();
        eng = new VCREngine();
        const progress = (text) => reply({ type: 'progress', text });
        if (m.url) await eng.loadFromUrl(m.url, progress);
        else await eng._instantiate(m.bytes);
        eng.create();
        reply({
          type: 'ready', id: m.id,
          version: eng.version(),
          presets: eng.presetNames(),
          paramKeys: eng.paramKeys(),
          loadMs: eng.loadMs != null ? eng.loadMs : Math.round(performance.now() - t0),
        });
        break;
      }
      case 'start': {
        reply({ type: 'progress', text: 'starting deck…' });
        const rc = eng.start(m.preset, m.gen, m.seed);
        audioK0 = 0;
        framesDone = 0;
        reply({ type: 'started', id: m.id, rc, gen: eng.gen() });
        break;
      }
      case 'exportStart': {
        expEng = new VCREngine();
        if (m.url) await expEng.loadFromUrl(m.url);
        else await expEng._instantiate(m.bytes);
        expEng.create();
        expEng.start(m.preset, m.gen, m.seed);
        expEng.setMacrovision(!!m.macrovision);
        if (m.values) for (const k in m.values) expEng.setParam(k, m.values[k]);
        expAudioK0 = 0;
        reply({ type: 'exportStarted', id: m.id, frames: Math.max(1, Math.round((m.seconds || 10) * 30000 / 1001)) });
        break;
      }
      case 'exportFrame': {
        const frame = expEng.nextFrame();
        const buf = frame ? frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength) : null;
        reply({ type: 'exportFrame', id: m.id, buf }, buf ? [buf] : []);
        break;
      }
      case 'exportAudio': {
        const inp = new Float32Array(m.buf);
        const out = new Float32Array(inp.length);
        const n = expEng.audio(inp, out, inp.length, expAudioK0);
        expAudioK0 += inp.length;
        const buf = out.buffer.slice(0, Math.max(0, n) * 4);
        reply({ type: 'exportAudio', id: m.id, buf }, [buf]);
        break;
      }
      case 'exportEnd': {
        if (expEng) { try { expEng.destroy(); } catch (e) { /* ignore */ } expEng = null; }
        break;
      }
      case 'getParams': {
        const values = {};
        for (const k of eng.paramKeys()) values[k] = eng.getParam(k);
        reply({ type: 'params', id: m.id, values });
        break;
      }
      case 'setParam': eng.setParam(m.key, m.v); break;
      case 'event': eng.event(m.kind); break;
      case 'setGen': eng.setGen(m.gen); break;
      case 'macrovision': eng.setMacrovision(m.on); break;
      case 'pushYUV':
        eng.pushYUV(m.Y, m.U, m.V, m.cw, m.ch, m.rot, m.mode, m.pts);
        break;
      case 'sourceEnd': eng.sourceEnd(); break;
      case 'sourceClear': eng.sourceClear(); break;
      case 'nextFrame': {
        const frame = eng.nextFrame();
        framesDone++;
        let buf = null;
        if (frame) buf = frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength);
        const msg = { type: 'frame', id: m.id, buf };
        if (framesDone % 15 === 0) msg.diag = eng.diag();
        reply(msg, buf ? [buf] : []);
        break;
      }
      case 'audio': {
        const inp = new Float32Array(m.buf);
        const out = new Float32Array(inp.length);
        const n = eng.audio(inp, out, inp.length, audioK0);
        audioK0 += inp.length;
        const buf = out.buffer.slice(0, Math.max(0, n) * 4);
        reply({ type: 'audio', id: m.id, buf }, [buf]);
        break;
      }
      case 'diag':
        reply({ type: 'diag', id: m.id, text: eng.diag() });
        break;
      default:
        break;
    }
  } catch (err) {
    reply({ type: 'error', id: m && m.id, message: String((err && err.message) || err) });
  }
};
