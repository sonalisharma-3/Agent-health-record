// Shared utilities for crossapp_* agent-native tools (exports tools = [] so loader ignores it).
import zlib from 'node:zlib';

export const tools = [];

/** Safety guard: refuse any mutating write on the live 'main' branch. */
export function assertSandboxWrite(h, action = 'write') {
  if (!h?.branch || h.branch === 'main') {
    throw new Error(`Safety guard refused ${action} on branch "${h?.branch || 'main'}". Switch to a sandbox/practice branch (?branch=sandbox-...) before writing.`);
  }
}

export function mrnOf(patient) {
  if (!patient) return null;
  const ids = patient.identifier || [];
  const mr = ids.find((i) => i.type?.coding?.some((c) => c.code === 'MR')) || ids[0];
  return mr?.value ?? null;
}

export function mrnNum(mrn) {
  const m = String(mrn || '').match(/(\d+)$/);
  return m ? Number(m[1]) : null;
}

export function normalizeCode(code) {
  return String(code || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export function formatIcd10(raw) {
  const c = normalizeCode(raw);
  if (!c) return '';
  if (c.length <= 3) return c;
  return `${c.slice(0, 3)}.${c.slice(3)}`;
}

export function formatIcd9(raw) {
  const c = normalizeCode(raw);
  if (!c) return '';
  if (c.startsWith('E')) return c.length > 4 ? `${c.slice(0, 4)}.${c.slice(4)}` : c;
  return c.length > 3 ? `${c.slice(0, 3)}.${c.slice(3)}` : c;
}

export function isIcd10System(sys) {
  return /icd-?10/i.test(String(sys || ''));
}

export function isIcd9System(sys) {
  return /icd-?9/i.test(String(sys || ''));
}

export function decodeBase64Utf8(b64) {
  if (!b64 || typeof b64 !== 'string') return '';
  try {
    return Buffer.from(b64, 'base64').toString('utf8');
  } catch {
    return '';
  }
}

export function encodeBase64Utf8(text) {
  return Buffer.from(String(text || ''), 'utf8').toString('base64');
}

export function extString(doc, url) {
  const e = (doc?.extension || []).find((x) => x.url === url);
  return e?.valueString ?? e?.valueCode ?? null;
}

export function extBool(doc, url) {
  const e = (doc?.extension || []).find((x) => x.url === url);
  return typeof e?.valueBoolean === 'boolean' ? e.valueBoolean : null;
}

/** Enumerate patients dynamically from FHIR, filtered by optional mrns list or mrn_from/mrn_to range. */
export async function listPatients(h, { mrns, mrn_from, mrn_to, role = 'administrator' } = {}) {
  const bundle = await h.fhir('Patient?_count=2000', { role });
  let list = (bundle.entry || []).map((e) => {
    const p = e.resource;
    const mrn = mrnOf(p);
    return { id: p.id, mrn, birthDate: p.birthDate || null, gender: p.gender || null, name: p.name?.[0]?.family || mrn || p.id, resource: p };
  });
  if (Array.isArray(mrns) && mrns.length) {
    const want = new Set(mrns.map((m) => String(m).trim().toUpperCase()));
    list = list.filter((p) => p.mrn && want.has(p.mrn.toUpperCase()));
  }
  if (mrn_from || mrn_to) {
    const lo = mrn_from ? mrnNum(mrn_from) : -Infinity;
    const hi = mrn_to ? mrnNum(mrn_to) : Infinity;
    list = list.filter((p) => {
      const n = mrnNum(p.mrn);
      return n !== null && n >= lo && n <= hi;
    });
  }
  list.sort((a, b) => String(a.mrn || '').localeCompare(String(b.mrn || '')));
  return { total_in_hospital: bundle.total ?? (bundle.entry || []).length, patients: list };
}

/** Resolve a single patient by MRN or FHIR patient_id. */
export async function resolvePatient(h, { mrn, patient_id, role = 'administrator' } = {}) {
  if (patient_id) {
    const id = String(patient_id).replace(/^Patient\//, '');
    const p = await h.fhir(`Patient/${encodeURIComponent(id)}`, { role });
    return { id: p.id, mrn: mrnOf(p), birthDate: p.birthDate || null, gender: p.gender || null, resource: p };
  }
  if (!mrn) throw new Error('Either mrn or patient_id is required.');
  const want = String(mrn).trim().toUpperCase();
  const b = await h.fhir(`Patient?identifier=${encodeURIComponent(want)}&_count=20`, { role });
  let hit = (b.entry || []).map((e) => e.resource).find((p) => (mrnOf(p) || '').toUpperCase() === want);
  if (!hit) {
    const all = await h.fhir('Patient?_count=2000', { role });
    hit = (all.entry || []).map((e) => e.resource).find((p) => (mrnOf(p) || '').toUpperCase() === want);
  }
  if (!hit) throw new Error(`Patient with MRN "${mrn}" not found on branch "${h.branch}".`);
  return { id: hit.id, mrn: mrnOf(hit), birthDate: hit.birthDate || null, gender: hit.gender || null, resource: hit };
}

/** Fetch a patient's Conditions joined with Encounters, preserving local calendar year (YYYY-MM-DD). */
export async function getPatientConditionsWithEncounters(h, patientId, { year = null, role = 'administrator' } = {}) {
  const [encB, condB] = await Promise.all([
    h.fhir(`Encounter?patient=${encodeURIComponent(patientId)}&_count=2000`, { role }),
    h.fhir(`Condition?patient=${encodeURIComponent(patientId)}&_count=2000`, { role }),
  ]);
  const encByRef = new Map();
  const encounters = (encB.entry || []).map((e) => {
    const r = e.resource;
    const start = r.period?.start || null;
    const end = r.period?.end || null;
    const startYear = start ? Number(String(start).slice(0, 4)) : null;
    const endYear = end ? Number(String(end).slice(0, 4)) : null;
    const info = {
      id: r.id,
      ref: `Encounter/${r.id}`,
      class: r.class?.code || null,
      status: r.status || null,
      start,
      end,
      startYear,
      endYear,
    };
    encByRef.set(info.ref, info);
    return info;
  });

  const conditions = (condB.entry || []).map((e) => {
    const c = e.resource;
    const encRef = c.encounter?.reference || null;
    const enc = encRef ? encByRef.get(encRef) || null : null;
    const recorded = c.recordedDate || c.onsetDateTime || enc?.start || null;
    const recYear = recorded ? Number(String(recorded).slice(0, 4)) : null;
    const codings = (c.code?.coding || []).map((k) => {
      const sys = k.system || '';
      const raw = String(k.code || '').trim();
      const icd10 = isIcd10System(sys);
      const icd9 = isIcd9System(sys);
      return {
        system: sys,
        version: icd10 ? 'ICD-10-CM' : icd9 ? 'ICD-9-CM' : 'other',
        raw_code: raw,
        normalized_code: normalizeCode(raw),
        formatted_code: icd10 ? formatIcd10(raw) : icd9 ? formatIcd9(raw) : raw,
        display: k.display || c.code?.text || '',
      };
    });
    return {
      id: c.id,
      ref: `Condition/${c.id}`,
      encounter_ref: encRef,
      encounter_class: enc?.class || null,
      encounter_start: enc?.start || null,
      encounter_end: enc?.end || null,
      recorded_date: recorded,
      year: enc?.startYear ?? recYear,
      clinical_status: c.clinicalStatus?.coding?.[0]?.code || null,
      codings,
      text: c.code?.text || codings[0]?.display || '',
    };
  });

  const filtered = year != null
    ? conditions.filter((c) => {
        const y = Number(year);
        if (c.encounter_ref && encByRef.has(c.encounter_ref)) {
          const enc = encByRef.get(c.encounter_ref);
          return enc.startYear === y || enc.endYear === y;
        }
        return c.year === y;
      })
    : conditions;

  return {
    encounters,
    encounters_in_year: year != null ? encounters.filter((e) => e.startYear === Number(year) || e.endYear === Number(year)) : encounters,
    total_conditions: condB.total ?? conditions.length,
    truncated: (condB.total ?? conditions.length) > (condB.entry || []).length,
    conditions: filtered,
  };
}

/** Bounded-concurrency async mapper for fast cohort sweeps. */
export async function mapWithConcurrency(items, concurrency, fn) {
  const out = new Array(items.length);
  let idx = 0;
  async function worker() {
    while (idx < items.length) {
      const i = idx;
      idx += 1;
      out[i] = await fn(items[i], i);
    }
  }
  const n = Math.max(1, Math.min(concurrency, items.length || 1));
  await Promise.all(Array.from({ length: n }, () => worker()));
  return out;
}

// ---------- Pure-Node PNG Encoder + Drawing Primitives (for calibrated imaging visual overlays) ----------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const tag = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([tag, data])), 0);
  return Buffer.concat([len, tag, data, crc]);
}

export function encodeRgbaPng(width, height, rgba) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0; // filter None
    rgba.copy ? rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride)
      : raw.set(rgba.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  }
  const idat = zlib.deflateSync(raw, { level: 6 });
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
}

export function drawPixel(rgba, w, h, x, y, r, g, b, a = 255) {
  const ix = Math.round(x);
  const iy = Math.round(y);
  if (ix < 0 || ix >= w || iy < 0 || iy >= h) return;
  const o = (iy * w + ix) * 4;
  if (a >= 255) {
    rgba[o] = r; rgba[o + 1] = g; rgba[o + 2] = b; rgba[o + 3] = 255;
  } else {
    const al = a / 255;
    rgba[o] = Math.round(rgba[o] * (1 - al) + r * al);
    rgba[o + 1] = Math.round(rgba[o + 1] * (1 - al) + g * al);
    rgba[o + 2] = Math.round(rgba[o + 2] * (1 - al) + b * al);
    rgba[o + 3] = 255;
  }
}

export function drawLine(rgba, w, h, x0, y0, x1, y1, r, g, b, thickness = 1) {
  const steps = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0), 1);
  const rad = Math.floor(thickness / 2);
  for (let i = 0; i <= steps; i += 1) {
    const x = x0 + ((x1 - x0) * i) / steps;
    const y = y0 + ((y1 - y0) * i) / steps;
    for (let dy = -rad; dy <= rad; dy += 1) {
      for (let dx = -rad; dx <= rad; dx += 1) {
        drawPixel(rgba, w, h, x + dx, y + dy, r, g, b, 255);
      }
    }
  }
}

export function drawCircle(rgba, w, h, cx, cy, radius, r, g, b) {
  const steps = Math.max(36, Math.round(2 * Math.PI * radius));
  for (let i = 0; i < steps; i += 1) {
    const a = (2 * Math.PI * i) / steps;
    drawPixel(rgba, w, h, cx + radius * Math.cos(a), cy + radius * Math.sin(a), r, g, b, 255);
  }
}
