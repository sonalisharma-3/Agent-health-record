// Shared record access for clinical_* tools. Everything goes through h.fhir (platform FHIR API on the caller's branch/role).
// Provides: patient lookup by MRN, all laboratory observations (flagged against the lab's own reference range),
// medication administrations with the drug NAME resolved (MedicationAdministration -> MedicationRequest -> Medication),
// encounters, conditions and imaging studies. Times are kept as the record's own ISO strings; comparisons use epoch ms.
export const ms = (s) => (s ? Date.parse(s) : NaN);
// Times are shown as the human GUI shows them: UTC wall-clock 'YYYY-MM-DD HH:MM' (the record stores local offsets).
export const fmt = (s) => { if (!s) return null; const d = new Date(s); if (Number.isNaN(d.getTime())) return s; return d.toISOString().slice(0, 16).replace('T', ' '); };
export const H = 3600e3;
export async function patient(h, mrn) {
  if (!mrn) throw new Error('mrn is required');
  const b = await h.fhir(`Patient?identifier=${encodeURIComponent(mrn)}`);
  const p = b.entry?.[0]?.resource; if (!p) throw new Error(`no patient with MRN ${mrn}`);
  return p;
}
async function all(h, q) { const b = await h.fhir(q + (q.includes('_count') ? '' : '&_count=2000')); const rows = (b.entry || []).map((e) => e.resource); return { rows, total: b.total ?? rows.length, truncated: (b.total ?? 0) > rows.length }; }
export function flagOf(o) {
  const v = o.valueQuantity?.value; const rr = o.referenceRange?.[0]; if (v == null) return { flag: 'no numeric value', ref: null };
  if (!rr || (rr.low?.value == null && rr.high?.value == null)) return { flag: 'no reference range on record', ref: null };
  const ref = `${rr.low?.value ?? ''}-${rr.high?.value ?? ''} ${rr.high?.unit || rr.low?.unit || ''}`.trim();
  if (rr.low?.value != null && v < rr.low.value) return { flag: 'low', ref };
  if (rr.high?.value != null && v > rr.high.value) return { flag: 'high', ref };
  return { flag: 'normal', ref };
}
export function labRow(o) {
  const name = o.code?.coding?.[0]?.display || o.code?.text || '?'; const t = o.effectiveDateTime || o.issued; const f = flagOf(o);
  return { id: o.id, test: name, code: o.code?.coding?.[0]?.code, value: o.valueQuantity?.value ?? o.valueString ?? null, unit: o.valueQuantity?.unit || null, time: fmt(t), time_iso: t, issued: fmt(o.issued), flag: f.flag, reference_range: f.ref, ref_low: o.referenceRange?.[0]?.low?.value ?? null, ref_high: o.referenceRange?.[0]?.high?.value ?? null, encounter: o.encounter?.reference || null, source: `Observation/${o.id}` };
}
export async function labs(h, pid) {
  const r = await all(h, `Observation?patient=${pid}&category=laboratory`);
  const rows = r.rows.map(labRow).filter((x) => x.time_iso).sort((a, b) => ms(a.time_iso) - ms(b.time_iso));
  return { rows, truncated: r.truncated, total: r.total };
}
export const nameMatch = (name, pat) => { if (!pat) return true; const n = String(name || '').toLowerCase(); return (Array.isArray(pat) ? pat : [pat]).some((p) => n.includes(String(p).toLowerCase())); };
export async function medications(h, pid) {
  const [ma, mr] = await Promise.all([all(h, `MedicationAdministration?patient=${pid}`), all(h, `MedicationRequest?patient=${pid}`)]);
  const reqById = new Map(mr.rows.map((r) => [r.id, r]));
  const medIds = new Set(mr.rows.map((r) => r.medicationReference?.reference?.split('/')[1]).filter(Boolean));
  const meds = new Map();
  await Promise.all([...medIds].map(async (id) => { try { meds.set(id, await h.fhir(`Medication/${id}`)); } catch { /* unresolved */ } }));
  const medName = (m) => m?.identifier?.find((i) => /medication-name/.test(i.system))?.value || m?.code?.text || m?.code?.coding?.find((c) => c.display)?.display || null;
  const rows = ma.rows.map((a) => {
    const req = reqById.get(a.request?.reference?.split('/')[1]); const med = req ? meds.get(req.medicationReference?.reference?.split('/')[1]) : null;
    const name = a.medicationCodeableConcept?.text || medName(med) || req?.dosageInstruction?.[0]?.text || a.medicationCodeableConcept?.coding?.[0]?.display || a.medicationCodeableConcept?.coding?.[0]?.code || '?';
    const dose = a.dosage?.dose || req?.dosageInstruction?.[0]?.doseAndRate?.[0]?.doseQuantity || null;
    const route = a.dosage?.route?.coding?.[0]?.code || a.dosage?.route?.text || req?.dosageInstruction?.[0]?.route?.coding?.[0]?.code || null;
    const t = a.effectiveDateTime || a.effectivePeriod?.start;
    return { id: a.id, name, formulary_code: a.medicationCodeableConcept?.coding?.[0]?.code || null, route, dose_value: dose?.value ?? null, dose_unit: dose?.unit || null, dose_source: a.dosage?.dose ? 'administration' : dose ? 'order (administration carries no dose)' : 'none', time: fmt(t), time_iso: t, end_iso: a.effectivePeriod?.end || null, status: a.status, encounter: a.context?.reference || null, request: a.request?.reference || null, source: `MedicationAdministration/${a.id}`, name_source: a.medicationCodeableConcept?.text ? 'administration' : med ? 'Medication resource via MedicationRequest' : req ? 'MedicationRequest dosage text' : 'formulary code only (name not resolved)' };
  }).filter((x) => x.time_iso).sort((a, b) => ms(a.time_iso) - ms(b.time_iso));
  return { rows, truncated: ma.truncated || mr.truncated };
}
export async function encounters(h, pid) { const r = await all(h, `Encounter?patient=${pid}`); return r.rows.map((e) => ({ id: e.id, ref: `Encounter/${e.id}`, class: e.class?.code, start: e.period?.start, end: e.period?.end, status: e.status })).filter((e) => e.start).sort((a, b) => ms(a.start) - ms(b.start)); }
export async function conditions(h, pid) { const r = await all(h, `Condition?patient=${pid}`); return r.rows.map((c) => ({ id: c.id, code: c.code?.coding?.[0]?.code, system: c.code?.coding?.[0]?.system, display: c.code?.coding?.[0]?.display, encounter: c.encounter?.reference, source: `Condition/${c.id}` })); }
export async function imaging(h, pid) {
  const [st, dr] = await Promise.all([all(h, `ImagingStudy?patient=${pid}`), all(h, `DiagnosticReport?patient=${pid}`).catch(() => ({ rows: [] }))]);
  const reports = dr.rows.filter((r) => r.imagingStudy?.length);
  return st.rows.map((s) => { const acc = s.identifier?.find((i) => i.type?.coding?.some((c) => c.code === 'ACSN'))?.value || null; const rep = reports.filter((r) => (r.imagingStudy || []).some((x) => x.reference?.endsWith(s.id)));
    return { study_id: s.id, accession: acc, started: s.started, time: fmt(s.started), modality: s.modality?.map((m) => m.code).join(','), description: s.description, reported: rep.length > 0, reports: rep.map((r) => ({ id: r.id, status: r.status, issued: r.issued, findings: r.extension?.find((e) => /report-findings/.test(e.url))?.valueString || null, conclusion: r.conclusion || null })), viewer: `/pacs?study=${s.id}`, source: `ImagingStudy/${s.id}` }; }).filter((s) => s.started).sort((a, b) => ms(a.started) - ms(b.started));
}
export const closest = (rows, tIso, hours, pred = () => true) => { const t = ms(tIso); let best = null; for (const r of rows) { if (!pred(r)) continue; const d = Math.abs(ms(r.time_iso) - t); if (d <= hours * H && (!best || d < best.d)) best = { r, d }; } return best ? { ...best.r, hours_from_sample: +(best.d / H).toFixed(2) } : null; };
export const lastBefore = (rows, tIso, pred = () => true) => { const t = ms(tIso); let best = null; for (const r of rows) if (pred(r) && ms(r.time_iso) <= t && (!best || ms(r.time_iso) > ms(best.time_iso))) best = r; return best; };
export const ageAt = (p, tIso) => { const b = new Date(p.birthDate), t = new Date(tIso); let a = t.getUTCFullYear() - b.getUTCFullYear(); if (t.getUTCMonth() < b.getUTCMonth() || (t.getUTCMonth() === b.getUTCMonth() && t.getUTCDate() < b.getUTCDate())) a--; return a; };
