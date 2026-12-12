// Shared core utilities for the imaging agent-native MCP tool layer.
// Zero hard-coded patient IDs/accessions; all data fetched via platform HTTP APIs on caller's branch.
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { parse as parseDicom, pixels as dicomPixels } from '../../../../packages/dicom/src/dicom.js';
import { decodeJpeg } from '../../../lib/jpeg.mjs';

export const tools = [];

// ---------- Safety & Branch Guards ----------
export function assertWritableBranch(h, action = 'write') {
  if (!h?.branch || h.branch === 'main') {
    throw new Error(`Safety guard: refusing to ${action} on branch "main". Use a sandbox branch (e.g. ?branch=sandbox-...).`);
  }
}

// ---------- Window Presets ----------
export const WINDOWS = {
  lung: { name: 'Lung', center: -600, width: 1500 },
  mediastinum: { name: 'Mediastinum', center: 40, width: 350 },
  soft_tissue: { name: 'Soft Tissue', center: 40, width: 400 },
  ctpa: { name: 'CTPA', center: 100, width: 700 },
  angio: { name: 'CTPA', center: 100, width: 700 },
  bone: { name: 'Bone', center: 300, width: 1500 },
  liver: { name: 'Liver', center: 60, width: 160 },
  brain: { name: 'Brain', center: 40, width: 80 },
};

export function resolveWindow(win, fallback = { center: 40, width: 400 }) {
  if (!win) return fallback;
  if (typeof win === 'string') {
    const key = win.trim().toLowerCase().replace(/[\s-]+/g, '_');
    if (key === 'auto') return null;
    if (WINDOWS[key]) return { center: WINDOWS[key].center, width: WINDOWS[key].width, name: WINDOWS[key].name };
    throw new Error(`Unknown window preset "${win}". Valid presets: ${Object.keys(WINDOWS).join(', ')}, auto, or {center, width}.`);
  }
  if (typeof win === 'object' && Number.isFinite(Number(win.center)) && Number.isFinite(Number(win.width)) && Number(win.width) > 0) {
    return { center: Number(win.center), width: Number(win.width), name: `W${Math.round(win.width)}/L${Math.round(win.center)}` };
  }
  return fallback;
}

// ---------- Platform HTTP Binary Helper ----------
export async function fetchBinary(h, reqPath, { role } = {}) {
  const r = role || h.role || 'radiologist';
  const u = new URL(reqPath, h.base);
  if (h.branch && h.branch !== 'main' && !u.searchParams.has('_branch')) u.searchParams.set('_branch', h.branch);
  const res = await fetch(u, {
    method: 'GET',
    headers: { 'X-Role': r, 'X-User-Id': `agent-native:${r}` },
  });
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(`GET ${reqPath} -> ${res.status}: ${txt.slice(0, 240)}`);
  }
  return new Uint8Array(await res.arrayBuffer());
}

// ---------- JPEG Decoder with Python PIL Fallback for 4:2:0 / Progressive ----------
export function decodeJpegAny(bytes) {
  try {
    return decodeJpeg(bytes);
  } catch {
    // Fallback to Python Pillow for subsampled (4:2:0) or progressive JPEGs
    const py = [
      'import sys, io, struct',
      'from PIL import Image',
      'data = sys.stdin.buffer.read()',
      'im = Image.open(io.BytesIO(data))',
      'if im.mode not in ("L", "RGB"): im = im.convert("RGB")',
      'ch = 1 if im.mode == "L" else 3',
      'sys.stdout.buffer.write(struct.pack("<III", im.width, im.height, ch))',
      'sys.stdout.buffer.write(im.tobytes())',
    ].join('\n');
    const out = execFileSync('python3', ['-c', py], { input: Buffer.from(bytes), maxBuffer: 64 * 1024 * 1024 });
    const width = out.readUInt32LE(0);
    const height = out.readUInt32LE(4);
    const channels = out.readUInt32LE(8);
    return { width, height, channels, data: new Uint8Array(out.buffer, out.byteOffset + 12, out.byteLength - 12) };
  }
}

/** Batch-decodes an array of JPEG tile buffers into RGB using a single Python PIL invocation when needed. */
export function decodeJpegBatchRgb(buffers) {
  // Try fast JS decoder on the first non-empty buffer
  const firstIdx = buffers.findIndex((b) => b && b.length > 0);
  if (firstIdx < 0) return buffers.map(() => null);
  try {
    const first = decodeJpeg(buffers[firstIdx]);
    const out = new Array(buffers.length).fill(null);
    for (let i = 0; i < buffers.length; i += 1) {
      if (!buffers[i] || !buffers[i].length) continue;
      const dec = i === firstIdx ? first : decodeJpeg(buffers[i]);
      if (dec.channels === 3) out[i] = dec;
      else {
        const rgb = new Uint8Array(dec.width * dec.height * 3);
        for (let p = 0; p < dec.width * dec.height; p += 1) {
          rgb[p * 3] = rgb[p * 3 + 1] = rgb[p * 3 + 2] = dec.data[p];
        }
        out[i] = { width: dec.width, height: dec.height, channels: 3, data: rgb };
      }
    }
    return out;
  } catch {
    // Batch via Python Pillow (handles 4:2:0 YCbCr SVS tiles seamlessly in one fast call)
    const parts = [Buffer.alloc(4)];
    parts[0].writeUInt32LE(buffers.length, 0);
    for (const b of buffers) {
      const len = Buffer.alloc(4);
      len.writeUInt32LE(b ? b.length : 0, 0);
      parts.push(len);
      if (b && b.length) parts.push(Buffer.from(b));
    }
    const payload = Buffer.concat(parts);
    const py = [
      'import sys, io, struct',
      'from PIL import Image',
      'buf = sys.stdin.buffer.read()',
      'off = 0',
      'n = struct.unpack_from("<I", buf, off)[0]; off += 4',
      'out = sys.stdout.buffer',
      'for _ in range(n):',
      '  l = struct.unpack_from("<I", buf, off)[0]; off += 4',
      '  if l == 0:',
      '    out.write(struct.pack("<II", 0, 0)); continue',
      '  im = Image.open(io.BytesIO(buf[off:off+l])).convert("RGB"); off += l',
      '  out.write(struct.pack("<II", im.width, im.height))',
      '  out.write(im.tobytes())',
    ].join('\n');
    const raw = execFileSync('python3', ['-c', py], { input: payload, maxBuffer: 128 * 1024 * 1024 });
    const out = [];
    let off = 0;
    for (let i = 0; i < buffers.length; i += 1) {
      const w = raw.readUInt32LE(off); off += 4;
      const h = raw.readUInt32LE(off); off += 4;
      if (!w || !h) { out.push(null); continue; }
      const size = w * h * 3;
      const data = new Uint8Array(raw.buffer, raw.byteOffset + off, size);
      off += size;
      out.push({ width: w, height: h, channels: 3, data });
    }
    return out;
  }
}

// ---------- DICOM Frame Decoder (Uncompressed + RLE + Encapsulated JPEG Baseline) ----------
export function decodeDicomInstance(bytes, { decodePixels = true } = {}) {
  const file = parseDicom(bytes);
  const rows = file.num('Rows');
  const columns = file.num('Columns');
  const samples = file.num('SamplesPerPixel') ?? 1;
  const photometric = file.str('PhotometricInterpretation') || (samples === 3 ? 'RGB' : 'MONOCHROME2');
  const slope = file.num('RescaleSlope') ?? 1;
  const intercept = file.num('RescaleIntercept') ?? 0;
  const ps = file.nums('PixelSpacing');
  const ips = file.nums('ImagerPixelSpacing');
  const spacing = ps.length === 2 ? ps : ips.length === 2 ? ips : null;
  const rowSpacing = spacing ? spacing[0] : null;
  const columnSpacing = spacing ? spacing[1] : null;
  const ipp = file.nums('ImagePositionPatient');
  const iop = file.nums('ImageOrientationPatient');
  const sliceLocation = file.num('SliceLocation');
  const sliceThickness = file.num('SliceThickness');
  const instanceNumber = file.num('InstanceNumber') ?? 0;
  const windowCenter = file.num('WindowCenter');
  const windowWidth = file.num('WindowWidth');
  const meta = {
    sopUid: file.str('SOPInstanceUID'),
    seriesUid: file.str('SeriesInstanceUID'),
    studyUid: file.str('StudyInstanceUID'),
    modality: file.str('Modality'),
    seriesDescription: file.str('SeriesDescription'),
    studyDescription: file.str('StudyDescription'),
    patientPosition: file.str('PatientPosition'),
    rows, columns, samples, photometric, slope, intercept,
    rowSpacing, columnSpacing,
    ipp: ipp.length === 3 ? ipp : null,
    iop: iop.length === 6 ? iop : null,
    z: ipp.length === 3 ? ipp[2] : null,
    sliceLocation: sliceLocation ?? (ipp.length === 3 ? ipp[2] : null),
    sliceThickness,
    instanceNumber,
    windowCenter, windowWidth,
    transferSyntax: file.transferSyntax,
    bitsStored: file.num('BitsStored') ?? file.num('BitsAllocated') ?? 8,
  };
  if (!decodePixels) return { meta, frame: null, file };

  const pd = file.get('PixelData');
  let frame = null;
  let actualSamples = samples;
  if (pd && pd.encapsulated && file.transferSyntax !== '1.2.840.10008.1.2.5') {
    const merged = pd.fragments.length === 1 ? pd.fragments[0] : concatBytes(pd.fragments);
    const dec = decodeJpegAny(merged);
    meta.rows = dec.height;
    meta.columns = dec.width;
    actualSamples = dec.channels;
    meta.samples = actualSamples;
    frame = dec.data;
  } else {
    const info = dicomPixels(file);
    frame = info.frame(0);
  }
  return { meta, frame, file };
}

function concatBytes(arrs) {
  const total = arrs.reduce((s, a) => s + a.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const a of arrs) { out.set(a, off); off += a.length; }
  return out;
}

/** Determine patient anatomical left/right for an axial column coordinate using DICOM LPS ImageOrientationPatient. */
export function patientSideOfColumn(x, midlineX, iop) {
  // DICOM LPS: +X = patient Left, -X = patient Right.
  // Row direction cosine is iop[0..2]; moving +dx in column moves by iop[0]*dx in patient X.
  const rowCosX = Array.isArray(iop) && iop.length >= 6 ? iop[0] : 1;
  const patientDeltaX = (x - midlineX) * rowCosX;
  return patientDeltaX >= 0 ? 'left' : 'right';
}

/** Label for image-left and image-right edges (radiological convention: R on left when rowCosX > 0). */
export function edgeLaterality(iop) {
  const rowCosX = Array.isArray(iop) && iop.length >= 6 ? iop[0] : 1;
  return rowCosX >= 0 ? { imageLeft: 'R', imageRight: 'L' } : { imageLeft: 'L', imageRight: 'R' };
}

// ---------- Cached Volume Loader ----------
const VOLUME_CACHE = new Map();
const MAX_CACHED_VOLUMES = 4;

export async function loadSeriesVolume(h, study, seriesUid = null, { concurrency = 16 } = {}) {
  const series = seriesUid
    ? (study.series || []).find((s) => s.uid === seriesUid)
    : (study.series || []).slice().sort((a, b) => (b.instances || 0) - (a.instances || 0))[0];
  if (!series) throw new Error(`Series ${seriesUid || '(default)'} not found on study ${study.id}`);
  const cacheKey = `${h.branch || 'main'}:${study.id}:${series.uid}`;
  if (VOLUME_CACHE.has(cacheKey)) {
    const hit = VOLUME_CACHE.get(cacheKey);
    VOLUME_CACHE.delete(cacheKey);
    VOLUME_CACHE.set(cacheKey, hit);
    return hit;
  }

  const instList = await h.api(`/dicom-web/studies/${encodeURIComponent(study.studyUid)}/series/${encodeURIComponent(series.uid)}/instances`, { role: 'radiologist' });
  const sopUids = (Array.isArray(instList) ? instList : []).map((it) => it?.['00080018']?.Value?.[0]).filter(Boolean);
  if (!sopUids.length) throw new Error(`No instances found in series ${series.uid} of study ${study.id}`);

  const slices = new Array(sopUids.length);
  let nextIdx = 0;
  async function worker() {
    while (nextIdx < sopUids.length) {
      const idx = nextIdx++;
      const sopUid = sopUids[idx];
      const wadoPath = `/dicom-web/wado?requestType=WADO&studyUID=${encodeURIComponent(study.studyUid)}&seriesUID=${encodeURIComponent(series.uid)}&objectUID=${encodeURIComponent(sopUid)}&contentType=application/dicom`;
      const raw = await fetchBinary(h, wadoPath, { role: 'radiologist' });
      const { meta, frame } = decodeDicomInstance(raw, { decodePixels: true });
      slices[idx] = { sopUid, meta, frame };
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, sopUids.length) }, () => worker()));

  // Sort identically to web/pacs/viewer3d.js:45 (IPP[2] ascending, fallback InstanceNumber)
  slices.sort((a, b) => {
    const za = a.meta.z; const zb = b.meta.z;
    if (za != null && zb != null && za !== zb) return za - zb;
    return (a.meta.instanceNumber || 0) - (b.meta.instanceNumber || 0);
  });

  const first = slices[0].meta;
  let zSpacing = first.sliceThickness || null;
  if (slices.length > 1) {
    const diffs = [];
    for (let i = 1; i < slices.length; i += 1) {
      const d = (slices[i].meta.sliceLocation ?? slices[i].meta.z ?? i) - (slices[i - 1].meta.sliceLocation ?? slices[i - 1].meta.z ?? (i - 1));
      if (Number.isFinite(d) && Math.abs(d) > 0.01) diffs.push(Math.abs(d));
    }
    if (diffs.length) {
      diffs.sort((a, b) => a - b);
      zSpacing = diffs[Math.floor(diffs.length / 2)];
    }
  }

  const vol = {
    studyId: study.id,
    studyUid: study.studyUid,
    seriesUid: series.uid,
    seriesNumber: series.number,
    seriesDescription: series.description || first.seriesDescription || '',
    modality: first.modality || series.modality || study.modality,
    rows: first.rows,
    columns: first.columns,
    rowSpacing: first.rowSpacing,
    columnSpacing: first.columnSpacing,
    zSpacing: zSpacing || 1.0,
    iop: first.iop,
    slices: slices.map((s, frameIndex) => ({
      frameIndex,
      viewerImageNumber: frameIndex + 1,
      sopUid: s.sopUid,
      instanceNumber: s.meta.instanceNumber,
      slicePositionMm: s.meta.sliceLocation != null ? Math.round(s.meta.sliceLocation * 100) / 100 : null,
      z: s.meta.z,
      meta: s.meta,
      frame: s.frame,
    })),
  };

  if (VOLUME_CACHE.size >= MAX_CACHED_VOLUMES) {
    VOLUME_CACHE.delete(VOLUME_CACHE.keys().next().value);
  }
  VOLUME_CACHE.set(cacheKey, vol);
  return vol;
}

/** Resolve a slice in a loaded volume by frame_index (0-based) or slice_position_mm (nearest match). */
export function resolveSlice(vol, { frame_index, viewer_image_number, slice_position_mm } = {}) {
  if (Number.isInteger(frame_index)) {
    const i = Math.max(0, Math.min(vol.slices.length - 1, frame_index));
    return { slice: vol.slices[i], deltaMm: 0 };
  }
  if (Number.isInteger(viewer_image_number)) {
    const i = Math.max(0, Math.min(vol.slices.length - 1, viewer_image_number - 1));
    return { slice: vol.slices[i], deltaMm: 0 };
  }
  if (Number.isFinite(Number(slice_position_mm))) {
    const target = Number(slice_position_mm);
    let best = vol.slices[0];
    let bestDist = Infinity;
    for (const s of vol.slices) {
      if (s.slicePositionMm == null) continue;
      const d = Math.abs(s.slicePositionMm - target);
      if (d < bestDist) { bestDist = d; best = s; }
    }
    return { slice: best, deltaMm: Number.isFinite(bestDist) ? Math.round(bestDist * 100) / 100 : null };
  }
  return { slice: vol.slices[Math.floor(vol.slices.length / 2)], deltaMm: null };
}

// ---------- Study Resolver via PACS Worklist API ----------
export async function fetchAllPacsStudies(h) {
  const wl = await h.api('/api/pacs/worklist?queue=all&all=1', { role: 'radiologist' });
  return wl.rows || [];
}

export async function resolveStudy(h, { study_id, accession, mrn, modality } = {}) {
  const rows = await fetchAllPacsStudies(h);
  let matches = rows;
  if (study_id) matches = matches.filter((r) => r.id === study_id || r.studyUid === study_id);
  if (accession) matches = matches.filter((r) => String(r.accession || '').toLowerCase() === String(accession).toLowerCase());
  if (mrn) matches = matches.filter((r) => String(r.patient?.mrn || '').toLowerCase() === String(mrn).toLowerCase());
  if (modality) {
    const m = String(modality).toUpperCase();
    matches = matches.filter((r) => r.modality === m || (m === 'XR' && ['DX', 'CR', 'XR'].includes(r.modality)));
  }
  if (!matches.length) {
    throw new Error(`No imaging study matched filter (${JSON.stringify({ study_id, accession, mrn, modality })}).`);
  }
  matches.sort((a, b) => String(b.started || '').localeCompare(String(a.started || '')));
  return matches[0];
}

// ---------- Windowing & Rescaling ----------
export function computeAutoWindow(frame, meta) {
  if (meta.samples === 3) return { center: 128, width: 255 };
  if (meta.modality === 'CT') return { center: 40, width: 400 };
  if (meta.windowCenter != null && meta.windowWidth > 0 && meta.windowWidth <= 4096) {
    return { center: meta.windowCenter, width: meta.windowWidth };
  }
  // Robust 1st-99th percentile on strided sample
  const vals = [];
  const step = Math.max(1, Math.floor(frame.length / 8000));
  for (let i = 0; i < frame.length; i += step) vals.push(frame[i] * meta.slope + meta.intercept);
  vals.sort((a, b) => a - b);
  const lo = vals[Math.floor(vals.length * 0.01)] ?? 0;
  const hi = vals[Math.floor(vals.length * 0.99)] ?? 255;
  return { center: (lo + hi) / 2, width: Math.max(1, hi - lo) };
}

export function frameToRgba(frame, meta, windowSpec = null) {
  const n = meta.rows * meta.columns;
  const out = new Uint8Array(n * 4);
  if (meta.samples === 3) {
    for (let i = 0; i < n; i += 1) {
      out[i * 4] = frame[i * 3];
      out[i * 4 + 1] = frame[i * 3 + 1];
      out[i * 4 + 2] = frame[i * 3 + 2];
      out[i * 4 + 3] = 255;
    }
    return out;
  }
  const win = windowSpec || computeAutoWindow(frame, meta);
  const w = Math.max(win.width, 1e-6);
  const low = win.center - w / 2;
  const inv = meta.photometric === 'MONOCHROME1';
  const slope = meta.slope ?? 1;
  const intercept = meta.intercept ?? 0;
  for (let i = 0; i < n; i += 1) {
    let g = ((frame[i] * slope + intercept - low) / w) * 255;
    if (g < 0) g = 0; else if (g > 255) g = 255;
    if (inv) g = 255 - g;
    const gi = g | 0;
    out[i * 4] = gi; out[i * 4 + 1] = gi; out[i * 4 + 2] = gi; out[i * 4 + 3] = 255;
  }
  return out;
}

// ---------- Pure-JS PNG Encoder ----------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const t = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([t, data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

export function encodePng(rgba, width, height) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0; // filter None
    const srcStart = y * stride;
    raw.set(rgba.subarray(srcStart, srcStart + stride), rowStart + 1);
  }
  const compressed = zlib.deflateSync(raw, { level: 6 });
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

// ---------- Built-in 5x7 Crisp Bitmap Font + Drawing Canvas ----------
const FONT5X7 = {
  ' ': [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00],
  '0': [0x0e, 0x11, 0x13, 0x15, 0x19, 0x11, 0x0e],
  '1': [0x04, 0x0c, 0x04, 0x04, 0x04, 0x04, 0x0e],
  '2': [0x0e, 0x11, 0x01, 0x02, 0x04, 0x08, 0x1f],
  '3': [0x1f, 0x02, 0x04, 0x02, 0x01, 0x11, 0x0e],
  '4': [0x02, 0x06, 0x0a, 0x12, 0x1f, 0x02, 0x02],
  '5': [0x1f, 0x10, 0x1e, 0x01, 0x01, 0x11, 0x0e],
  '6': [0x06, 0x08, 0x10, 0x1e, 0x11, 0x11, 0x0e],
  '7': [0x1f, 0x01, 0x02, 0x04, 0x08, 0x08, 0x08],
  '8': [0x0e, 0x11, 0x11, 0x0e, 0x11, 0x11, 0x0e],
  '9': [0x0e, 0x11, 0x11, 0x0f, 0x01, 0x02, 0x0c],
  'A': [0x0e, 0x11, 0x11, 0x1f, 0x11, 0x11, 0x11],
  'B': [0x1e, 0x11, 0x11, 0x1e, 0x11, 0x11, 0x1e],
  'C': [0x0e, 0x11, 0x10, 0x10, 0x10, 0x11, 0x0e],
  'D': [0x1c, 0x12, 0x11, 0x11, 0x11, 0x12, 0x1c],
  'E': [0x1f, 0x10, 0x10, 0x1e, 0x10, 0x10, 0x1f],
  'F': [0x1f, 0x10, 0x10, 0x1e, 0x10, 0x10, 0x10],
  'G': [0x0e, 0x11, 0x10, 0x17, 0x11, 0x11, 0x0f],
  'H': [0x11, 0x11, 0x11, 0x1f, 0x11, 0x11, 0x11],
  'I': [0x0e, 0x04, 0x04, 0x04, 0x04, 0x04, 0x0e],
  'J': [0x07, 0x02, 0x02, 0x02, 0x02, 0x12, 0x0c],
  'K': [0x11, 0x12, 0x14, 0x18, 0x14, 0x12, 0x11],
  'L': [0x10, 0x10, 0x10, 0x10, 0x10, 0x10, 0x1f],
  'M': [0x11, 0x1b, 0x15, 0x15, 0x11, 0x11, 0x11],
  'N': [0x11, 0x19, 0x15, 0x13, 0x11, 0x11, 0x11],
  'O': [0x0e, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0e],
  'P': [0x1e, 0x11, 0x11, 0x1e, 0x10, 0x10, 0x10],
  'Q': [0x0e, 0x11, 0x11, 0x11, 0x15, 0x12, 0x0d],
  'R': [0x1e, 0x11, 0x11, 0x1e, 0x14, 0x12, 0x11],
  'S': [0x0f, 0x10, 0x10, 0x0e, 0x01, 0x01, 0x1e],
  'T': [0x1f, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04],
  'U': [0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0e],
  'V': [0x11, 0x11, 0x11, 0x11, 0x11, 0x0a, 0x04],
  'W': [0x11, 0x11, 0x11, 0x15, 0x15, 0x1b, 0x11],
  'X': [0x11, 0x11, 0x0a, 0x04, 0x0a, 0x11, 0x11],
  'Y': [0x11, 0x11, 0x0a, 0x04, 0x04, 0x04, 0x04],
  'Z': [0x1f, 0x01, 0x02, 0x04, 0x08, 0x10, 0x1f],
  '.': [0x00, 0x00, 0x00, 0x00, 0x00, 0x0c, 0x0c],
  ',': [0x00, 0x00, 0x00, 0x00, 0x04, 0x04, 0x08],
  ':': [0x00, 0x0c, 0x0c, 0x00, 0x0c, 0x0c, 0x00],
  '-': [0x00, 0x00, 0x00, 0x1f, 0x00, 0x00, 0x00],
  '+': [0x00, 0x04, 0x04, 0x1f, 0x04, 0x04, 0x00],
  '/': [0x01, 0x02, 0x02, 0x04, 0x08, 0x08, 0x10],
  '(': [0x02, 0x04, 0x08, 0x08, 0x08, 0x04, 0x02],
  ')': [0x08, 0x04, 0x02, 0x02, 0x02, 0x04, 0x08],
  '=': [0x00, 0x00, 0x1f, 0x00, 0x1f, 0x00, 0x00],
  '#': [0x0a, 0x0a, 0x1f, 0x0a, 0x1f, 0x0a, 0x0a],
  '%': [0x19, 0x1a, 0x02, 0x04, 0x08, 0x0b, 0x13],
  '|': [0x04, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04],
  '_': [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x1f],
  '[': [0x0e, 0x08, 0x08, 0x08, 0x08, 0x08, 0x0e],
  ']': [0x0e, 0x02, 0x02, 0x02, 0x02, 0x02, 0x0e],
};

export class Canvas2D {
  constructor(width, height, bg = [12, 16, 24, 255]) {
    this.width = Math.max(1, Math.round(width));
    this.height = Math.max(1, Math.round(height));
    this.data = new Uint8Array(this.width * this.height * 4);
    for (let i = 0; i < this.width * this.height; i += 1) {
      this.data[i * 4] = bg[0]; this.data[i * 4 + 1] = bg[1];
      this.data[i * 4 + 2] = bg[2]; this.data[i * 4 + 3] = bg[3] ?? 255;
    }
  }

  setPixel(x, y, color) {
    const ix = x | 0; const iy = y | 0;
    if (ix < 0 || iy < 0 || ix >= this.width || iy >= this.height) return;
    const a = (color[3] ?? 255) / 255;
    const idx = (iy * this.width + ix) * 4;
    if (a >= 0.999) {
      this.data[idx] = color[0]; this.data[idx + 1] = color[1]; this.data[idx + 2] = color[2]; this.data[idx + 3] = 255;
    } else if (a > 0) {
      const inv = 1 - a;
      this.data[idx] = (color[0] * a + this.data[idx] * inv) | 0;
      this.data[idx + 1] = (color[1] * a + this.data[idx + 1] * inv) | 0;
      this.data[idx + 2] = (color[2] * a + this.data[idx + 2] * inv) | 0;
      this.data[idx + 3] = 255;
    }
  }

  fillRect(x, y, w, h, color) {
    const x0 = Math.max(0, Math.floor(x)); const y0 = Math.max(0, Math.floor(y));
    const x1 = Math.min(this.width, Math.ceil(x + w)); const y1 = Math.min(this.height, Math.ceil(y + h));
    for (let py = y0; py < y1; py += 1) for (let px = x0; px < x1; px += 1) this.setPixel(px, py, color);
  }

  drawRect(x, y, w, h, color, thickness = 1) {
    for (let t = 0; t < thickness; t += 1) {
      this.drawLine(x + t, y + t, x + w - 1 - t, y + t, color);
      this.drawLine(x + t, y + h - 1 - t, x + w - 1 - t, y + h - 1 - t, color);
      this.drawLine(x + t, y + t, x + t, y + h - 1 - t, color);
      this.drawLine(x + w - 1 - t, y + t, x + w - 1 - t, y + h - 1 - t, color);
    }
  }

  drawLine(x0, y0, x1, y1, color, thickness = 1) {
    let ix0 = Math.round(x0); let iy0 = Math.round(y0);
    const ix1 = Math.round(x1); const iy1 = Math.round(y1);
    const dx = Math.abs(ix1 - ix0); const dy = Math.abs(iy1 - iy0);
    const sx = ix0 < ix1 ? 1 : -1; const sy = iy0 < iy1 ? 1 : -1;
    let err = dx - dy;
    const r = Math.floor(thickness / 2);
    for (;;) {
      if (thickness <= 1) this.setPixel(ix0, iy0, color);
      else for (let oy = -r; oy <= r; oy += 1) for (let ox = -r; ox <= r; ox += 1) this.setPixel(ix0 + ox, iy0 + oy, color);
      if (ix0 === ix1 && iy0 === iy1) break;
      const e2 = 2 * err;
      if (e2 > -dy) { err -= dy; ix0 += sx; }
      if (e2 < dx) { err += dx; iy0 += sy; }
    }
  }

  drawCircle(cx, cy, radius, color, thickness = 1) {
    const steps = Math.max(24, Math.ceil(2 * Math.PI * radius));
    let px = cx + radius; let py = cy;
    for (let i = 1; i <= steps; i += 1) {
      const a = (2 * Math.PI * i) / steps;
      const nx = cx + Math.cos(a) * radius;
      const ny = cy + Math.sin(a) * radius;
      this.drawLine(px, py, nx, ny, color, thickness);
      px = nx; py = ny;
    }
  }

  drawPolygon(pts, color, thickness = 1) {
    if (!pts || pts.length < 2) return;
    for (let i = 0; i < pts.length; i += 1) {
      const a = pts[i]; const b = pts[(i + 1) % pts.length];
      this.drawLine(a[0], a[1], b[0], b[1], color, thickness);
    }
  }

  drawCrosshair(cx, cy, size = 10, gap = 3, color = [255, 80, 80, 255]) {
    this.drawLine(cx - size, cy, cx - gap, cy, color, 1);
    this.drawLine(cx + gap, cy, cx + size, cy, color, 1);
    this.drawLine(cx, cy - size, cx, cy - gap, color, 1);
    this.drawLine(cx, cy + gap, cx, cy + size, color, 1);
  }

  /** Blit a source RGBA image (srcW x srcH) into destination box (dstX, dstY, dstW, dstH) using bilinear sampling. */
  blitRgba(src, srcW, srcH, dstX, dstY, dstW, dstH, { srcRect = null } = {}) {
    const sx0 = srcRect ? srcRect.x : 0;
    const sy0 = srcRect ? srcRect.y : 0;
    const sw = srcRect ? srcRect.w : srcW;
    const sh = srcRect ? srcRect.h : srcH;
    const dw = Math.max(1, Math.round(dstW));
    const dh = Math.max(1, Math.round(dstH));
    for (let y = 0; y < dh; y += 1) {
      const fy = sy0 + ((y + 0.5) / dh) * sh - 0.5;
      const y0 = Math.max(0, Math.min(srcH - 1, Math.floor(fy)));
      const y1 = Math.max(0, Math.min(srcH - 1, y0 + 1));
      const wy = Math.max(0, Math.min(1, fy - y0));
      const outY = dstY + y;
      if (outY < 0 || outY >= this.height) continue;
      for (let x = 0; x < dw; x += 1) {
        const outX = dstX + x;
        if (outX < 0 || outX >= this.width) continue;
        const fx = sx0 + ((x + 0.5) / dw) * sw - 0.5;
        const x0 = Math.max(0, Math.min(srcW - 1, Math.floor(fx)));
        const x1 = Math.max(0, Math.min(srcW - 1, x0 + 1));
        const wx = Math.max(0, Math.min(1, fx - x0));
        const i00 = (y0 * srcW + x0) * 4;
        const i10 = (y0 * srcW + x1) * 4;
        const i01 = (y1 * srcW + x0) * 4;
        const i11 = (y1 * srcW + x1) * 4;
        const w00 = (1 - wx) * (1 - wy);
        const w10 = wx * (1 - wy);
        const w01 = (1 - wx) * wy;
        const w11 = wx * wy;
        const di = (outY * this.width + outX) * 4;
        this.data[di] = (src[i00] * w00 + src[i10] * w10 + src[i01] * w01 + src[i11] * w11) | 0;
        this.data[di + 1] = (src[i00 + 1] * w00 + src[i10 + 1] * w10 + src[i01 + 1] * w01 + src[i11 + 1] * w11) | 0;
        this.data[di + 2] = (src[i00 + 2] * w00 + src[i10 + 2] * w10 + src[i01 + 2] * w01 + src[i11 + 2] * w11) | 0;
        this.data[di + 3] = 255;
      }
    }
  }

  /** Blit a source RGB image (3 channels). */
  blitRgb(src, srcW, srcH, dstX, dstY, dstW, dstH) {
    const rgba = new Uint8Array(srcW * srcH * 4);
    for (let i = 0; i < srcW * srcH; i += 1) {
      rgba[i * 4] = src[i * 3]; rgba[i * 4 + 1] = src[i * 3 + 1]; rgba[i * 4 + 2] = src[i * 3 + 2]; rgba[i * 4 + 3] = 255;
    }
    this.blitRgba(rgba, srcW, srcH, dstX, dstY, dstW, dstH);
  }

  drawText(x, y, text, color = [245, 248, 255, 255], { bg = [0, 0, 0, 190], scale = 1, pad = 2 } = {}) {
    const str = String(text || '').toUpperCase();
    if (!str.length) return;
    const cw = 6 * scale;
    const ch = 7 * scale;
    if (bg) this.fillRect(x - pad, y - pad, str.length * cw + pad * 2 - scale, ch + pad * 2, bg);
    for (let ci = 0; ci < str.length; ci += 1) {
      const glyph = FONT5X7[str[ci]] || FONT5X7[' '];
      const gx = x + ci * cw;
      for (let row = 0; row < 7; row += 1) {
        const bits = glyph[row];
        for (let col = 0; col < 5; col += 1) {
          if ((bits >> (4 - col)) & 1) {
            if (scale === 1) this.setPixel(gx + col, y + row, color);
            else this.fillRect(gx + col * scale, y + row * scale, scale, scale, color);
          }
        }
      }
    }
  }

  /** Draw a clean 0.0-1.0 normalized (x, y) coordinate grid inside a rectangle. */
  drawNormalizedGrid(x0, y0, w, h, step = 0.1) {
    const gridCol = [0, 220, 255, 95];
    const majorCol = [0, 230, 255, 160];
    for (let f = step; f < 0.999; f += step) {
      const isMajor = Math.abs(f - 0.5) < 0.001;
      const c = isMajor ? majorCol : gridCol;
      const gx = Math.round(x0 + f * w);
      const gy = Math.round(y0 + f * h);
      for (let y = y0; y < y0 + h; y += 2) this.setPixel(gx, y, c);
      for (let x = x0; x < x0 + w; x += 2) this.setPixel(x, gy, c);
      const lbl = f.toFixed(1);
      this.drawText(gx - 8, y0 + 2, lbl, [160, 245, 255, 255], { bg: [0, 0, 0, 170], scale: 1, pad: 1 });
      this.drawText(x0 + 2, gy - 4, lbl, [160, 245, 255, 255], { bg: [0, 0, 0, 170], scale: 1, pad: 1 });
    }
  }

  toPng() {
    return encodePng(this.data, this.width, this.height);
  }
}

export function mcpResult(data, pngBuffers = []) {
  const content = [{ type: 'text', text: JSON.stringify(data, null, 2) }];
  for (const buf of pngBuffers) {
    if (buf && buf.length) {
      content.push({ type: 'image', data: Buffer.from(buf).toString('base64'), mimeType: 'image/png' });
    }
  }
  return { content };
}
