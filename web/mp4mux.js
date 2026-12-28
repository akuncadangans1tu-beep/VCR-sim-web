/* mp4mux.js — minimal MP4 (ISO-BMFF) muxer for WebCodecs output.
 *
 * Video samples must be AVCC (length-prefixed) in decode order, each with
 * pts/dts expressed in the track timescale. Audio samples are AAC frames
 * in decode order with pts/dts likewise. Layout: ftyp | mdat | moov, with
 * absolute chunk offsets precomputed (fine for local file playback).
 * Pure JS, no dependencies, easily unit-testable with synthetic samples.
 */

function u8(n) { const b = new Uint8Array(1); b[0] = n & 0xff; return b; }
function u16(n) { const b = new Uint8Array(2); new DataView(b.buffer).setUint16(0, n & 0xffff); return b; }
function i16(n) { const b = new Uint8Array(2); new DataView(b.buffer).setInt16(0, n); return b; }
function u32(n) { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n >>> 0); return b; }
function ascii(s) {
  const b = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i) & 0x7f;
  return b;
}
function cat(parts) {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
function box(type, parts) {
  let size = 8;
  for (const p of parts) size += p.length;
  const out = new Uint8Array(size);
  new DataView(out.buffer).setUint32(0, size);
  out.set(ascii(type), 4);
  let o = 8;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
function fullBox(type, versionFlags, parts) {
  return box(type, [u32(versionFlags), ...parts]);
}

function deltasOf(samples) {
  return samples.map((s, i) => {
    if (i + 1 < samples.length) return Math.max(0, Math.round(samples[i + 1].dts - s.dts));
    if (i > 0) return Math.max(0, Math.round(s.dts - samples[i - 1].dts));
    return 0;
  });
}

function trackDuration(samples) {
  if (!samples.length) return 0;
  const d = deltasOf(samples);
  return Math.round(samples[samples.length - 1].dts + d[d.length - 1]);
}

function runLength(values) {
  const out = [];
  for (const v of values) {
    const last = out[out.length - 1];
    if (last && last[1] === v) last[0]++;
    else out.push([1, v]);
  }
  return out;
}

function sttsBox(samples) {
  const r = runLength(deltasOf(samples));
  const parts = [u32(r.length)];
  for (const [c, d] of r) parts.push(u32(c), u32(d));
  return fullBox('stts', 0, parts);
}

function cttsBox(samples) {
  const offs = samples.map((s) => Math.max(0, Math.round(s.pts - s.dts)));
  if (!offs.some((o) => o > 0)) return null;
  const r = runLength(offs);
  const parts = [u32(r.length)];
  for (const [c, o] of r) parts.push(u32(c), u32(o));
  return fullBox('ctts', 0, parts);
}

function stssBox(samples) {
  const idx = [];
  samples.forEach((s, i) => { if (s.isKey) idx.push(i + 1); });
  const parts = [u32(idx.length)];
  for (const i of idx) parts.push(u32(i));
  return fullBox('stss', 0, parts);
}

function stscBox() {
  // One entry: every chunk holds exactly one sample, description index 1.
  return fullBox('stsc', 0, [u32(1), u32(1), u32(1), u32(1)]);
}

function stszBox(samples) {
  const parts = [u32(0), u32(samples.length)];
  for (const s of samples) parts.push(u32(s.data.length));
  return fullBox('stsz', 0, parts);
}

function stcoBox(offsets) {
  const parts = [u32(offsets.length)];
  for (const o of offsets) parts.push(u32(o));
  return fullBox('stco', 0, parts);
}

function dinfBox() {
  return box('dinf', [fullBox('dref', 0, [u32(1), fullBox('url ', 1, [])])]);
}

function videoSampleEntry(meta) {
  const name = new Uint8Array(32);
  const label = 'vcr-sim';
  name[0] = label.length;
  name.set(ascii(label), 1);
  return box('avc1', [
    new Uint8Array(6), u16(1), // reserved, data_reference_index
    u16(0), u16(0), u32(0), u32(0), u32(0), // pre_defined / reserved
    u16(meta.width), u16(meta.height),
    u32(0x00480000), u32(0x00480000), // horiz/vert resolution (72 dpi)
    u32(0), // reserved
    u16(1), // frame_count
    name, // compressorname (32 bytes, Pascal string)
    u16(0x0018), i16(-1), // depth, pre_defined
    box('avcC', [meta.avcC]),
  ]);
}

function esdsBox(asc, bitrate, esId) {
  const decSpecific = cat([u8(0x05), u8(0x80), u8(0x80), u8(0x80), u8(asc.length), asc]);
  const decConfig = cat([
    u8(0x04), u8(0x80), u8(0x80), u8(0x80), u8(13 + decSpecific.length),
    u8(0x40), // objectTypeIndication: AAC
    u8(0x15), // streamType: audio, upstreamFlag=0, reserved=1
    u8(0), u8(0), u8(0), // bufferSizeDB
    u32(bitrate), u32(bitrate),
    decSpecific,
  ]);
  const slConfig = cat([u8(0x06), u8(0x80), u8(0x80), u8(0x80), u8(1), u8(0x02)]);
  const esBody = cat([u16(esId), u8(0x00), decConfig, slConfig]);
  const esDescr = cat([u8(0x03), u8(0x80), u8(0x80), u8(0x80), u8(esBody.length), esBody]);
  return fullBox('esds', 0, [esDescr]);
}

function audioSampleEntry(audio, trackId) {
  return box('mp4a', [
    new Uint8Array(6), u16(1), // reserved, data_reference_index
    u16(0), u16(0), u32(0), // version, revision, vendor
    u16(audio.channels), u16(16), i16(0), i16(0),
    u32(audio.sampleRate << 16),
    esdsBox(audio.asc, audio.bitrate || 96000, trackId),
  ]);
}

const IDENTITY_MATRIX = [
  u32(0x00010000), u32(0), u32(0),
  u32(0), u32(0x00010000), u32(0),
  u32(0), u32(0), u32(0x40000000),
];

function makeTrack(o) {
  const tkhd = fullBox('tkhd', 0x000007, [
    u32(0), u32(0), // creation_time, modification_time
    u32(o.trackId), u32(0), // track_id, reserved
    u32(o.movieDuration),
    new Uint8Array(8), // reserved
    i16(0), i16(o.trackId === 1 ? 0 : 1), // layer, alternate_group
    u16(o.volume), u16(0),
    ...IDENTITY_MATRIX,
    u32((o.width || 0) << 16), u32((o.height || 0) << 16),
  ]);
  const mdhd = fullBox('mdhd', 0, [
    u32(0), u32(0), u32(o.timescale), u32(o.duration),
    u16(0x55c4), u16(0), // language 'und', pre_defined
  ]);
  const hdlr = fullBox('hdlr', 0, [
    u32(0), ascii(o.handler), u32(0), u32(0), u32(0),
    ascii(o.name + '\0'),
  ]);
  const mdia = box('mdia', [mdhd, hdlr, box('minf', o.mediaParts)]);
  return box('trak', [tkhd, mdia]);
}

/* meta: {
 *   width, height, videoTimescale,
 *   videoSamples: [{data: Uint8Array (AVCC), isKey: bool, pts, dts}],
 *   avcC: Uint8Array (contents of the avcC box),
 *   audio: null | {sampleRate, channels, timescale, bitrate, asc: Uint8Array,
 *                  samples: [{data, pts, dts}]}
 * } */
export function muxMP4(meta) {
  const vs = meta.videoSamples || [];
  if (!vs.length) throw new Error('muxMP4: no video samples');
  if (!meta.avcC || !meta.avcC.length) throw new Error('muxMP4: missing avcC');
  const as = (meta.audio && meta.audio.samples) || [];

  const ftyp = box('ftyp', [
    ascii('isom'), u32(512),
    ascii('isom'), ascii('iso2'), ascii('avc1'), ascii('mp41'),
  ]);

  const vDataLen = vs.reduce((a, s) => a + s.data.length, 0);
  const aDataLen = as.reduce((a, s) => a + s.data.length, 0);
  if (8 + vDataLen + aDataLen >= 0xffffffff) throw new Error('muxMP4: file too large');

  // Absolute offsets of every sample inside mdat (ftyp | mdat-header | data).
  const dataStart = ftyp.length + 8;
  const vOffsets = [];
  let off = dataStart;
  for (const s of vs) { vOffsets.push(off); off += s.data.length; }
  const aOffsets = [];
  for (const s of as) { aOffsets.push(off); off += s.data.length; }

  const vDur = trackDuration(vs);
  const aDur = trackDuration(as);
  const hasAudio = !!(meta.audio && as.length);
  const vMovie = Math.round(vDur / meta.videoTimescale * 1000);
  const aMovie = hasAudio ? Math.round(aDur / meta.audio.timescale * 1000) : 0;
  const movieDur = Math.max(vMovie, aMovie);

  const mvhd = fullBox('mvhd', 0, [
    u32(0), u32(0), u32(1000), u32(movieDur),
    u32(0x00010000), u16(0x0100), u16(0),
    new Uint8Array(8),
    ...IDENTITY_MATRIX,
    new Uint8Array(24),
    u32(hasAudio ? 3 : 2),
  ]);

  // --- video track
  const vmhd = fullBox('vmhd', 0x000001, [u16(0), u16(0), u16(0), u16(0)]);
  const vStblParts = [
    fullBox('stsd', 0, [u32(1), videoSampleEntry(meta)]),
    sttsBox(vs),
  ];
  const ctts = cttsBox(vs);
  if (ctts) vStblParts.push(ctts);
  vStblParts.push(stssBox(vs), stscBox(), stszBox(vs), stcoBox(vOffsets));
  const videoTrak = makeTrack({
    trackId: 1, timescale: meta.videoTimescale, duration: vDur,
    handler: 'vide', name: 'VideoHandler',
    mediaParts: [vmhd, dinfBox(), box('stbl', vStblParts)],
    width: meta.width, height: meta.height, volume: 0, movieDuration: vMovie,
  });
  const tracks = [videoTrak];

  // --- audio track (optional)
  if (hasAudio) {
    const smhd = fullBox('smhd', 0, [i16(0), u16(0)]);
    const aStbl = box('stbl', [
      fullBox('stsd', 0, [u32(1), audioSampleEntry(meta.audio, 2)]),
      sttsBox(as),
      stscBox(),
      stszBox(as),
      stcoBox(aOffsets),
    ]);
    tracks.push(makeTrack({
      trackId: 2, timescale: meta.audio.timescale, duration: aDur,
      handler: 'soun', name: 'SoundHandler',
      mediaParts: [smhd, dinfBox(), aStbl],
      width: 0, height: 0, volume: 0x0100, movieDuration: aMovie,
    }));
  }

  const moov = box('moov', [mvhd, ...tracks]);

  const mdat = new Uint8Array(8 + vDataLen + aDataLen);
  new DataView(mdat.buffer).setUint32(0, mdat.length);
  mdat.set(ascii('mdat'), 4);
  let o = 8;
  for (const s of vs) { mdat.set(s.data, o); o += s.data.length; }
  for (const s of as) { mdat.set(s.data, o); o += s.data.length; }

  return cat([ftyp, mdat, moov]);
}
