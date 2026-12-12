// Shared helpers for crossapp tools (exports no `tools`, so the loader registers nothing from this file).
export const MRN_SYS = 'urn:hospital-desktop:mrn';
export const mrnOf = (p) => (p.identifier || []).find((i) => i.system === MRN_SYS)?.value || null;
export const entries = (b) => (b?.entry || []).map((e) => e.resource);
export const b64 = (s) => { try { return Buffer.from(s, 'base64').toString('utf8'); } catch { return ''; } };
// Expand "N931632-N931731" ranges and explicit lists into MRNs.
export function expandMrns({ mrns, mrn_range } = {}) {
  const out = new Set((mrns || []).map(String));
  if (mrn_range) {
    const m = String(mrn_range).match(/^([A-Z]*)(\d+)\s*-\s*[A-Z]*(\d+)$/i); if (!m) throw new Error('mrn_range must look like N931632-N931731');
    const w = m[2].length; for (let i = Number(m[2]); i <= Number(m[3]); i++) out.add(`${m[1]}${String(i).padStart(w, '0')}`);
  }
  if (!out.size) throw new Error('give mrns:[...] and/or mrn_range:"N931632-N931731"');
  return [...out];
}
// Resolve MRNs -> Patient resources with one bulk read. Returns {found:[{mrn,id,patient}], missing:[mrn]}.
export async function resolvePatients(h, args) {
  const wanted = expandMrns(args); const all = entries(await h.fhir('Patient?_count=2000'));
  const byMrn = new Map(all.map((p) => [mrnOf(p), p]));
  const found = []; const missing = [];
  for (const m of wanted) { const p = byMrn.get(m); if (p) found.push({ mrn: m, id: p.id, patient: p }); else missing.push(m); }
  return { found, missing };
}
export async function pmap(items, n, fn) {
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); } }));
  return out;
}
export const codeOf = (cc) => (cc?.coding || [])[0] || {};
export const isMain = (h) => !h.branch || h.branch === 'main';
