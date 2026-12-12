// Clinical agent tools: one patient-record model (labs, medication administrations, encounters, diagnoses) with times
// normalised to UTC "YYYY-MM-DD HH:MM" — the clock the human screens show — plus the raw FHIR timestamp for provenance.
// Everything is read through h.fhir (the platform's own API, on the caller's branch). Nothing is hard-coded per patient.
const pad = (n) => String(n).padStart(2, '0');
export const utc = (s) => { if (!s) return null; const d = new Date(s); if (isNaN(d)) return null; return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`; };
// Accept "YYYY-MM-DD HH:MM" (interpreted as UTC, as displayed) or any ISO string with offset.
export const ms = (s) => { if (s == null) return NaN; if (typeof s === 'number') return s; const t = String(s).trim(); if (/^\d{4}-\d\d-\d\d[ T]\d\d:\d\d(:\d\d)?$/.test(t)) return Date.parse(t.replace(' ', 'T') + 'Z'); if (/^\d{4}-\d\d-\d\d$/.test(t)) return Date.parse(t + 'T00:00:00Z'); return Date.parse(t); };
const H = 3600e3;
async function all(h, q) { const b = await h.fhir(q + (q.includes('?') ? '&' : '?') + '_count=10000'); return (b.entry || []).map((e) => e.resource); }
const cache = new Map();
export async function loadPatient(h, mrn, { fresh = false } = {}) {
  const key = `${h.branch}|${mrn}`; const c = cache.get(key); if (!fresh && c && Date.now() - c.t < 60e3) return c.v;
  const pb = await h.fhir(`Patient?identifier=${encodeURIComponent(mrn)}`); let pat = pb.entry?.[0]?.resource;
  if (!pat) { const nb = await h.fhir(`Patient?name=${encodeURIComponent(mrn)}`); pat = nb.entry?.[0]?.resource; }
  if (!pat) throw new Error(`No patient found for ${mrn}`);
  const pid = pat.id;
  const [obs, mas, mrs, encs, conds] = await Promise.all([all(h, `Observation?patient=${pid}`), all(h, `MedicationAdministration?patient=${pid}`), all(h, `MedicationRequest?patient=${pid}`), all(h, `Encounter?patient=${pid}`), all(h, `Condition?patient=${pid}`).catch(() => [])]);
  const reqName = new Map(mrs.map((r) => [r.id, { name: r.medicationCodeableConcept?.coding?.[0]?.display || r.medicationCodeableConcept?.coding?.[0]?.code || r.medicationCodeableConcept?.text, route: r.dosageInstruction?.[0]?.route?.coding?.[0]?.code || r.dosageInstruction?.[0]?.route?.text }]));
  const labs = obs.filter((o) => o.valueQuantity || o.valueString || o.valueCodeableConcept).map((o) => {
    const c = o.code?.coding?.[0] || {}; const rr = o.referenceRange?.[0]; const v = o.valueQuantity?.value ?? (o.valueString ?? o.valueCodeableConcept?.text ?? null);
    const lo = rr?.low?.value; const hi = rr?.high?.value; let flag = null;
    if (typeof v === 'number' && (lo != null || hi != null)) flag = lo != null && v < lo ? 'low' : hi != null && v > hi ? 'high' : 'normal';
    const interp = o.interpretation?.[0]?.coding?.[0]?.code;
    return { name: c.display || o.code?.text || c.code, code: c.code, value: typeof v === 'number' ? Math.round(v * 1e4) / 1e4 : v, unit: o.valueQuantity?.unit || null, ref_low: lo ?? null, ref_high: hi ?? null, flag: flag || (rr ? null : 'no reference range on record'), lab_interpretation: interp || null, collected: utc(o.effectiveDateTime), resulted: utc(o.issued || o.effectiveDateTime), t: ms(o.effectiveDateTime), tr: ms(o.issued || o.effectiveDateTime), fluid: /,\s*(Pleural|Ascites|Joint Fluid|CSF|Urine|Body Fluid|Other Body Fluid|Stool)\b/i.exec(c.display || '')?.[1] || null, category: o.category?.[0]?.coding?.[0]?.code, encounter: o.encounter?.reference?.split('/')[1] || null, source: `Observation/${o.id}`, raw_time: o.effectiveDateTime };
  }).sort((a, b) => a.t - b.t);
  const meds = mas.map((m) => {
    const c = m.medicationCodeableConcept?.coding?.[0] || {}; const req = reqName.get(m.request?.reference?.split('/')[1]);
    const icu = /icu/.test(m.meta?.profile?.[0] || ''); const start = m.effectiveDateTime || m.effectivePeriod?.start;
    const name = c.display || req?.name || c.code; const method = m.dosage?.method?.coding?.[0]?.code || null; const route = m.dosage?.route?.coding?.[0]?.code || req?.route || null;
    return { name, order_name: req?.name || null, code: c.code, dose: m.dosage?.dose?.value != null ? Math.round(m.dosage.dose.value * 1000) / 1000 : null, dose_unit: m.dosage?.dose?.unit || null, rate: m.dosage?.rateQuantity ? `${m.dosage.rateQuantity.value} ${m.dosage.rateQuantity.unit}` : null, method, route, setting: icu ? 'ICU charted administration (IV infusion/bolus record)' : 'ward MAR', category: m.category?.coding?.[0]?.code || null, status: m.status, time: utc(start), end: utc(m.effectivePeriod?.end), t: ms(start), encounter: m.context?.reference?.split('/')[1] || null, source: `MedicationAdministration/${m.id}`, raw_time: start };
  }).sort((a, b) => a.t - b.t);
  const encounters = encs.map((e) => ({ id: e.id, class: e.class?.code, class_display: e.class?.display, start: utc(e.period?.start), end: utc(e.period?.end), ts: ms(e.period?.start), te: ms(e.period?.end), source: `Encounter/${e.id}` })).sort((a, b) => a.ts - b.ts);
  const diagnoses = conds.map((c) => ({ code: c.code?.coding?.[0]?.code, display: c.code?.coding?.[0]?.display, system: (c.code?.coding?.[0]?.system || '').split('/').pop(), encounter: c.encounter?.reference?.split('/')[1] || null, source: `Condition/${c.id}` }));
  const v = { mrn, patient_id: pid, birthDate: pat.birthDate, gender: pat.gender, labs, meds, encounters, diagnoses };
  cache.set(key, { t: Date.now(), v }); return v;
}
const strip = ({ t, tr, ts, te, ...x }) => x;
export const rx = (p) => (p instanceof RegExp ? p : new RegExp(String(p).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '.*'), 'i'));
// Lab name match: exact (case-insensitive) first, then pattern; fluid labs ("…, Pleural") are excluded unless asked for.
export function matchLabs(P, name, { fluid = null } = {}) {
  const n = String(name).trim().toLowerCase(); const pool = P.labs.filter((l) => fluid ? (l.fluid || '').toLowerCase() === String(fluid).toLowerCase() : !l.fluid);
  const exact = pool.filter((l) => (l.name || '').toLowerCase() === n || (fluid && (l.name || '').toLowerCase() === `${n}, ${String(fluid).toLowerCase()}`)); if (exact.length) return exact;
  const ALIAS = { ldh: 'Lactate Dehydrogenase', 'total protein': 'Protein, Total|^Total Protein', inr: 'INR', bilirubin: 'Bilirubin, Total', 'ntprobnp': 'NTproBNP|NT-proBNP|proBNP', 'nt-probnp': 'NTproBNP|NT-proBNP|proBNP', bnp: 'BNP', acr: 'Albumin/Creatinine', 'urine albumin/creatinine': 'Albumin/Creatinine' };
  const re = ALIAS[n] ? new RegExp(ALIAS[n], 'i') : rx(name); return pool.filter((l) => re.test(l.name || ''));
}
export function matchMeds(P, name) { const re = rx(name); return P.meds.filter((m) => re.test(m.name || '') || re.test(m.order_name || '') || re.test(m.code || '')); }
const closest = (arr, t, key = 't', maxH = Infinity) => { let best = null; for (const x of arr) { const d = Math.abs(x[key] - t); if (d <= maxH * H && (!best || d < Math.abs(best[key] - t))) best = x; } return best; };
const lastBefore = (arr, t, key = 't') => arr.filter((x) => x[key] < t).at(-1) || null;
const firstAfter = (arr, t, key = 't') => arr.find((x) => x[key] > t) || null;
const r2 = (x, d = 2) => (x == null || isNaN(x) ? null : Math.round(x * 10 ** d) / 10 ** d);
const ageAt = (birth, t) => { const b = new Date(birth + 'T00:00:00Z'); const d = new Date(t); let a = d.getUTCFullYear() - b.getUTCFullYear(); if (d.getUTCMonth() < b.getUTCMonth() || (d.getUTCMonth() === b.getUTCMonth() && d.getUTCDate() < b.getUTCDate())) a--; return a; };
export function ckdEpi2021(scr, age, sex) { const f = sex === 'female'; const k = f ? 0.7 : 0.9; const a = f ? -0.241 : -0.302; return 142 * Math.min(scr / k, 1) ** a * Math.max(scr / k, 1) ** -1.2 * 0.9938 ** age * (f ? 1.012 : 1); }
const TIME_NOTE = 'Times are UTC "YYYY-MM-DD HH:MM" (the clock shown on the hospital screens); raw_time keeps the original FHIR timestamp with its offset.';

const NEPHRO = { 'vancomycin (IV)': /vancomycin/i, 'piperacillin-tazobactam': /piperacillin|zosyn|pip.?tazo/i, gentamicin: /gentamicin/i, tobramycin: /tobramycin/i, amikacin: /amikacin/i, ketorolac: /ketorolac|toradol/i, ibuprofen: /ibuprofen|motrin|advil/i, naproxen: /naproxen|aleve/i, lisinopril: /lisinopril/i, enalapril: /enalapril/i, captopril: /captopril/i, losartan: /losartan/i, valsartan: /valsartan/i, acyclovir: /acyclovir/i, 'amphotericin B': /amphotericin|ambisome/i, 'trimethoprim-sulfamethoxazole': /sulfameth|bactrim|trimethoprim|smx|tmp/i, tacrolimus: /tacrolimus|prograf/i, cyclosporine: /cyclosporin|neoral|sandimmune/i, 'colistin/polymyxin': /colistin|polymyxin|colistimethate/i };
const isIV = (m) => /icu/i.test(m.setting) || /\bIV\b|intraven|IVPB|drip|bolus|infus|push/i.test(`${m.route || ''} ${m.method || ''} ${m.category || ''} ${m.name || ''} ${m.order_name || ''}`);
const isOralVanc = (m) => /oral|\bPO\b|enema|\bPR\b|cap/i.test(`${m.route || ''} ${m.name || ''} ${m.order_name || ''} ${m.code || ''}`);
const given = (m) => !/not given|held|stopped|refused|cancel/i.test(`${m.status} ${m.method || ''}`);

const _rawTools = [
  {
    name: 'clinical_lab_lookup',
    description: 'Find lab results for a patient (by MRN) and return value, unit, the lab\'s own reference range and a computed flag (low/normal/high), with collected AND resulted times in UTC (as shown on screens) and the source Observation id. Modes: at=<time> (result whose resulted- or collected-time equals/is closest to it), after=<time> (first result after), before=<time> (last result before), or from/to window (all). Use fluid="Pleural"/"Ascites"/"Urine" for body-fluid tests; serum tests are the default. Batch: pass queries=[{mrn,lab,at|after|before}...] to answer many questions in one call.',
    inputSchema: { type: 'object', properties: { mrn: { type: 'string' }, lab: { type: 'string', description: 'e.g. "Potassium", "Platelet Count", "Lactate Dehydrogenase (LD)"' }, at: { type: 'string', description: 'UTC "YYYY-MM-DD HH:MM"' }, after: { type: 'string' }, before: { type: 'string' }, from: { type: 'string' }, to: { type: 'string' }, fluid: { type: 'string' }, queries: { type: 'array', items: { type: 'object' } } } },
    run: async (a, h) => {
      const one = async (q) => {
        const P = await loadPatient(h, q.mrn); const L = matchLabs(P, q.lab, { fluid: q.fluid });
        const names = [...new Set(L.map((l) => l.name))];
        if (!L.length) return { query: q, found: false, note: `no "${q.lab}" result on record for ${q.mrn}`, similar_lab_names: [...new Set(P.labs.map((l) => l.name))].filter((n) => rx(String(q.lab).split(/\s+/)[0]).test(n)).slice(0, 15) };
        let res;
        if (q.at) { const t = ms(q.at); const ex = L.filter((l) => Math.abs(l.tr - t) < 60e3 || Math.abs(l.t - t) < 60e3); res = ex.length ? ex : [closest(L, t, 'tr')]; if (!ex.length) res[0] = { ...res[0], warning: `no result exactly at ${q.at}; closest shown` }; }
        else if (q.after) { const t = ms(q.after); const f = L.filter((l) => l.t > t || l.tr > t); res = f.length ? [f.sort((x, y) => x.tr - y.tr)[0]] : []; if (!res.length) return { query: q, found: false, note: `no ${q.lab} after ${q.after}` }; }
        else if (q.before) { const t = ms(q.before); const f = L.filter((l) => l.t < t); res = f.length ? [f.at(-1)] : []; if (!res.length) return { query: q, found: false, note: `no ${q.lab} before ${q.before}` }; }
        else { const f = ms(q.from ?? -8.64e15), to = ms(q.to ?? 8.64e15); res = L.filter((l) => l.t >= f && l.t <= to); }
        return { query: q, found: true, matched_lab_names: names, results: res.map(strip) };
      };
      const qs = a.queries?.length ? a.queries : [a]; const out = []; for (const q of qs) { try { out.push(await one(q)); } catch (e) { out.push({ query: q, error: e.message }); } }
      return { time_note: TIME_NOTE, flag_rule: 'flag = low if value < ref_low, high if > ref_high, else normal (the lab\'s own reference range on the result)', answers: out };
    },
  },
  {
    name: 'clinical_first_lab_after_med',
    description: 'Event-anchored lab: given a medication administration (name + time as shown, UTC), confirm the administration exists on the MAR/ICU record and return the FIRST result of a lab after it (value, unit, resulted time, flag, source). Batch with queries=[{mrn,med,med_time,lab}].',
    inputSchema: { type: 'object', properties: { mrn: { type: 'string' }, med: { type: 'string' }, med_time: { type: 'string' }, lab: { type: 'string' }, queries: { type: 'array', items: { type: 'object' } } } },
    run: async (a, h) => {
      const qs = a.queries?.length ? a.queries : [a]; const out = [];
      for (const q of qs) { try {
        const P = await loadPatient(h, q.mrn); const t0 = ms(q.med_time); const M = matchMeds(P, q.med);
        const admin = closest(M, t0, 't', 24); const anchor = admin && Math.abs(admin.t - t0) < 60e3 ? admin.t : t0;
        const L = matchLabs(P, q.lab).filter((l) => l.t > anchor || l.tr > anchor).sort((x, y) => x.tr - y.tr);
        out.push({ query: q, administration: admin ? strip(admin) : null, administration_check: !admin ? `no "${q.med}" administration found near ${q.med_time}` : Math.abs(admin.t - t0) < 60e3 ? 'exact match on record' : `nearest administration is at ${admin.time} (not ${q.med_time})`, first_lab_after: L[0] ? strip(L[0]) : null, note: L[0] ? 'time to report = resulted (also shows collected)' : `no ${q.lab} after this administration` });
      } catch (e) { out.push({ query: q, error: e.message }); } }
      return { time_note: TIME_NOTE, answers: out };
    },
  },
  {
    name: 'clinical_med_administrations',
    description: 'Medication administration record (what was actually GIVEN, ward MAR + ICU charted infusions/boluses; not orders) for a patient, filtered by drug name pattern and UTC window, with dose, route/method, setting and source ids. Optional sum=true totals the dose (e.g. IV furosemide mg in 24 h before a film); iv_only=true keeps intravenous records only.',
    inputSchema: { type: 'object', properties: { mrn: { type: 'string' }, med: { type: 'string' }, from: { type: 'string' }, to: { type: 'string' }, iv_only: { type: 'boolean' }, sum: { type: 'boolean' } }, required: ['mrn'] },
    run: async (a, h) => {
      const P = await loadPatient(h, a.mrn); let M = a.med ? matchMeds(P, a.med) : P.meds; const f = ms(a.from ?? -8.64e15), to = ms(a.to ?? 8.64e15);
      M = M.filter((m) => m.t >= f && m.t <= to && given(m)); if (a.iv_only) M = M.filter(isIV);
      const units = [...new Set(M.map((m) => m.dose_unit))]; const total = a.sum ? M.reduce((s, m) => s + (m.dose || 0), 0) : undefined;
      return { time_note: TIME_NOTE, count: M.length, total_dose: a.sum ? { value: r2(total, 2), units, warning: units.length > 1 ? 'mixed units — check rows' : undefined, missing_dose_rows: M.filter((m) => m.dose == null).length } : undefined, administrations: M.map(strip) };
    },
  },
  {
    name: 'clinical_nephrotoxin_exposure',
    description: 'Nephrotoxic medications ADMINISTERED (MAR/ICU, not orders) in a window before an anchor time (default 72 h), using a standard list (vancomycin IV, pip-tazo, aminoglycosides, NSAIDs, ACEi/ARB, acyclovir, amphotericin B, TMP-SMX, calcineurin inhibitors, colistin/polymyxin). Returns each drug\'s first administration in the window and which came first. Oral vancomycin is excluded from "vancomycin (IV)" and listed separately.',
    inputSchema: { type: 'object', properties: { mrn: { type: 'string' }, anchor: { type: 'string', description: 'UTC time, e.g. creatinine peak' }, hours: { type: 'number', default: 72 } }, required: ['mrn', 'anchor'] },
    run: async (a, h) => {
      const P = await loadPatient(h, a.mrn); const t1 = ms(a.anchor); const t0 = t1 - (a.hours || 72) * H; const W = P.meds.filter((m) => m.t >= t0 && m.t <= t1 && given(m));
      const drugs = []; const excluded = [];
      for (const [label, re] of Object.entries(NEPHRO)) { let hits = W.filter((m) => re.test(`${m.name} ${m.order_name || ''} ${m.code || ''}`)); if (label.startsWith('vancomycin')) { excluded.push(...hits.filter((m) => isOralVanc(m) && !/icu/i.test(m.setting)).map((m) => ({ ...strip(m), why: 'oral/enteral vancomycin' }))); hits = hits.filter((m) => !(isOralVanc(m) && !/icu/i.test(m.setting))); } if (hits.length) drugs.push({ name: label, first_in_window: hits[0].time, administrations_in_window: hits.length, first_record: strip(hits[0]) }); }
      drugs.sort((x, y) => ms(x.first_in_window) - ms(y.first_in_window));
      return { time_note: TIME_NOTE, window: { from: utc(t0), to: utc(t1) }, drugs, first: drugs[0]?.name || null, excluded, caveat: 'Pattern match on drug names; review excluded list and first_record route before concluding.' };
    },
  },
  {
    name: 'clinical_fluid_analysis',
    description: 'For each patient: every pleural fluid sample -> Light\'s criteria (fluid/serum protein > 0.5, fluid/serum LDH > 0.6, fluid LDH > 2/3 of the serum LDH upper reference limit) using the CLOSEST serum total protein and serum LDH within 24 h; every ascitic fluid albumin -> SAAG with closest serum albumin within 24 h (>= 1.1 g/dL = portal hypertension). Missing inputs give "cannot-determine" with what is missing. All inputs are returned with source ids.',
    inputSchema: { type: 'object', properties: { mrns: { type: 'array', items: { type: 'string' } }, window_hours: { type: 'number', default: 24 } }, required: ['mrns'] },
    run: async (a, h) => {
      const W = a.window_hours || 24; const pleural = []; const ascites = [];
      for (const mrn of a.mrns) {
        const P = await loadPatient(h, mrn); const fl = (re, f) => P.labs.filter((l) => l.fluid === f && re.test(l.name) && typeof l.value === 'number');
        const sProt = P.labs.filter((l) => !l.fluid && /^(Total Protein|Protein, Total)$/i.test(l.name) && typeof l.value === 'number');
        const sLdh = P.labs.filter((l) => !l.fluid && /^Lactate Dehydrogenase/i.test(l.name) && typeof l.value === 'number');
        const sAlb = P.labs.filter((l) => !l.fluid && /^Albumin$/i.test(l.name) && typeof l.value === 'number');
        const pp = fl(/protein/i, 'Pleural'), pl = fl(/Lactate Dehydrogenase|\bLD\b/i, 'Pleural');
        const times = [...new Set([...pp, ...pl].map((l) => l.t))].sort((x, y) => x - y);
        for (const t of times) {
          const fp = pp.find((l) => l.t === t), fL = pl.find((l) => l.t === t); const sp = closest(sProt, t, 't', W), sl = closest(sLdh, t, 't', W);
          const missing = []; if (!fp) missing.push('pleural total protein'); if (!fL) missing.push('pleural LDH'); if (!sp) missing.push(`serum total protein within ${W} h`); if (!sl) missing.push(`serum LDH within ${W} h`); if (sl && sl.ref_high == null) missing.push('serum LDH upper reference limit');
          const pr = fp && sp ? fp.value / sp.value : null, lr = fL && sl ? fL.value / sl.value : null, ul = fL && sl?.ref_high != null ? fL.value / sl.ref_high : null;
          const crit = [pr != null ? pr > 0.5 : null, lr != null ? lr > 0.6 : null, ul != null ? ul > 2 / 3 : null];
          const result = crit.some((c) => c === true) ? 'exudate' : crit.every((c) => c === false) ? 'transudate' : 'cannot-determine';
          pleural.push({ mrn, sample_time: utc(t), result, protein_ratio: r2(pr), ldh_ratio: r2(lr), fluid_ldh_over_uln: r2(ul), fluid_ldh_gt_two_thirds_uln: crit[2], missing, note: result === 'exudate' && missing.length ? 'exudate by available criteria (one criterion met is sufficient); some inputs missing' : undefined, inputs: { pleural_protein: fp && strip(fp), pleural_ldh: fL && strip(fL), serum_protein: sp && strip(sp), serum_ldh: sl && strip(sl), serum_ldh_uln: sl?.ref_high ?? null } });
        }
        for (const fa of P.labs.filter((l) => l.fluid === 'Ascites' && /^Albumin/i.test(l.name))) {
          if (typeof fa.value !== 'number') { ascites.push({ mrn, sample_time: utc(fa.t), result: 'cannot-determine', ascites_albumin_raw: fa.value, missing: ['numeric ascites albumin (record holds a non-numeric value, e.g. below detection limit)'], inputs: { ascites_albumin: strip(fa) } }); continue; }
          const sa = closest(sAlb, fa.t, 't', W); const g = sa ? sa.value - fa.value : null;
          ascites.push({ mrn, sample_time: utc(fa.t), ascites_albumin: fa.value, serum_albumin: sa?.value ?? null, serum_albumin_time: sa?.collected ?? null, saag: r2(g), portal_hypertension: g == null ? 'cannot-determine' : g >= 1.1, result: g == null ? 'cannot-determine' : g >= 1.1 ? 'SAAG >= 1.1: portal hypertension' : 'SAAG < 1.1: not portal hypertensive', missing: sa ? [] : [`serum albumin within ${W} h`], inputs: { ascites_albumin: strip(fa), serum_albumin: sa && strip(sa) } });
        }
      }
      return { time_note: TIME_NOTE, pairing: `closest serum draw by collection time within ±${a.window_hours || 24} h`, pleural, ascites };
    },
  },
  {
    name: 'clinical_staging',
    description: 'Compute renal/hepatic staging from the live record with every input shown: kind="ckd" (CKD-EPI 2021 race-free eGFR from the creatinine closest to the most recent urine albumin/creatinine ratio within 2 days; G1-G5 + A1-A3), kind="aki" (KDIGO creatinine-only in an encounter: default the encounter where IV vancomycin was first given, or encounter_id/med; baseline = lowest Cr from 7 d before encounter start to 24 h after; peak, highest stage, first time that stage met), kind="child_pugh" (last bilirubin/albumin/INR of the most recent hospital encounter; ascites/encephalopathy from diagnosis codes).',
    inputSchema: { type: 'object', properties: { mrn: { type: 'string' }, kind: { type: 'string', enum: ['ckd', 'aki', 'child_pugh'] }, encounter_id: { type: 'string' }, med: { type: 'string', description: 'aki: anchor encounter = first IV administration of this drug (default vancomycin)' } }, required: ['mrn', 'kind'] },
    run: async (a, h) => {
      const P = await loadPatient(h, a.mrn); const cr = P.labs.filter((l) => !l.fluid && /^Creatinine$/i.test(l.name) && typeof l.value === 'number');
      if (a.kind === 'ckd') {
        const acr = P.labs.filter((l) => /Albumin\/Creatinine|Microalb.*Creat|Alb.*Creat.*Ratio/i.test(l.name) && typeof l.value === 'number'); const last = acr.at(-1);
        if (!last) return { result: 'cannot-determine', missing: ['urine albumin/creatinine ratio'] };
        const c = closest(cr, last.t, 't', 48); if (!c) return { result: 'cannot-determine', missing: ['serum creatinine within 2 days of ACR'], acr: strip(last) };
        const age = ageAt(P.birthDate, c.t); const egfr = ckdEpi2021(c.value, age, P.gender);
        const G = egfr >= 90 ? 'G1' : egfr >= 60 ? 'G2' : egfr >= 45 ? 'G3a' : egfr >= 30 ? 'G3b' : egfr >= 15 ? 'G4' : 'G5'; const A = last.value < 30 ? 'A1' : last.value <= 300 ? 'A2' : 'A3';
        return { time_note: TIME_NOTE, stage: `${G}${A}`, G, A, egfr: r2(egfr, 1), inputs: { creatinine: c.value, creatinine_time: c.collected, age_at_creatinine: age, sex: P.gender, birthDate: P.birthDate, acr: last.value, acr_unit: last.unit, acr_time: last.collected, acr_name: last.name }, sources: [c.source, last.source], formula: 'CKD-EPI 2021: 142*min(Scr/k,1)^a*max(Scr/k,1)^-1.200*0.9938^age*(1.012 if female); k=0.7F/0.9M, a=-0.241F/-0.302M' };
      }
      if (a.kind === 'aki') {
        let enc = a.encounter_id ? P.encounters.find((e) => e.id === a.encounter_id) : null; let anchorMed = null;
        if (!enc) { const M = matchMeds(P, a.med || 'vancomycin').filter((m) => isIV(m) && !(isOralVanc(m) && !/icu/i.test(m.setting)) && given(m)); anchorMed = M[0]; if (!anchorMed) return { result: 'cannot-determine', missing: [`IV ${a.med || 'vancomycin'} administration`] };
          enc = P.encounters.find((e) => e.id === anchorMed.encounter) || P.encounters.find((e) => anchorMed.t >= e.ts && anchorMed.t <= (e.te || Infinity)); }
        if (!enc) return { result: 'cannot-determine', missing: ['encounter'], anchor: anchorMed && strip(anchorMed) };
        const bl = cr.filter((l) => l.t >= enc.ts - 7 * 24 * H && l.t <= enc.ts + 24 * H); if (!bl.length) return { result: 'cannot-determine', missing: ['creatinine in baseline window'], encounter: strip(enc) };
        const base = bl.reduce((m, l) => (l.value < m.value ? l : m)); const during = cr.filter((l) => l.t >= enc.ts && l.t <= (enc.te || Infinity));
        const stageOf = (v) => (v >= 3 * base.value || v >= 4.0 ? 3 : v >= 2 * base.value ? 2 : v >= 1.5 * base.value || v - base.value >= 0.3 ? 1 : 0);
        const peak = during.reduce((m, l) => (!m || l.value > m.value ? l : m), null); const top = Math.max(0, ...during.map((l) => stageOf(l.value))); const firstMet = top ? during.find((l) => stageOf(l.value) === top) : null;
        return { time_note: TIME_NOTE, encounter: strip(enc), anchor_administration: anchorMed && strip(anchorMed), baseline: { value: base.value, time: base.collected, source: base.source, window: `${utc(enc.ts - 7 * 24 * H)} to ${utc(enc.ts + 24 * H)}` }, peak: peak && { value: peak.value, time: peak.collected, source: peak.source }, highest_stage: top, first_met_highest_stage: firstMet && { value: firstMet.value, time: firstMet.collected, resulted: firstMet.resulted, source: firstMet.source }, creatinine_series: during.map((l) => ({ v: l.value, t: l.collected, stage: stageOf(l.value) })), rule: 'KDIGO creatinine-only: 1 >=1.5x or +0.3; 2 >=2.0x; 3 >=3.0x or >=4.0 mg/dL' };
      }
      if (a.kind === 'child_pugh') {
        const hosp = P.encounters.filter((e) => /IMP|ACUTE|inpatient|EMER|OBSENC/i.test(`${e.class} ${e.class_display}`)); const enc = (hosp.length ? hosp : P.encounters).at(-1);
        const inEnc = (re) => P.labs.filter((l) => !l.fluid && re.test(l.name) && typeof l.value === 'number' && (l.encounter === enc.id || (l.t >= enc.ts && l.t <= (enc.te || Infinity)))).at(-1);
        const bili = inEnc(/^Bilirubin, Total$/i), alb = inEnc(/^Albumin$/i), inr = inEnc(/^INR/i);
        const codes = P.diagnoses.map((d) => d.code || ''); const asc = codes.filter((c) => /^R18/.test(c) || c === 'K7031' || c === 'K70.31' || c === '78959' || c === '789.59'); const enceph = codes.filter((c) => ['K7290', 'K72.90', 'K7682', 'K76.82', '5722', '572.2'].includes(c));
        const missing = []; if (!bili) missing.push('bilirubin'); if (!alb) missing.push('albumin'); if (!inr) missing.push('INR');
        const pb = bili ? (bili.value < 2 ? 1 : bili.value <= 3 ? 2 : 3) : null, pa = alb ? (alb.value > 3.5 ? 1 : alb.value >= 2.8 ? 2 : 3) : null, pi = inr ? (inr.value < 1.7 ? 1 : inr.value <= 2.3 ? 2 : 3) : null;
        const pAsc = asc.length ? 2 : 1, pEn = enceph.length ? 2 : 1; const total = missing.length ? null : pb + pa + pi + pAsc + pEn;
        return { time_note: TIME_NOTE, encounter: strip(enc), score: total, class: total == null ? 'cannot-determine' : total <= 6 ? 'A' : total <= 9 ? 'B' : 'C', missing, points: { bilirubin: pb, albumin: pa, inr: pi, ascites: pAsc, encephalopathy: pEn }, inputs: { bilirubin: bili && strip(bili), albumin: alb && strip(alb), inr: inr && strip(inr), ascites_codes: asc, encephalopathy_codes: enceph }, rule: 'bili <2/2-3/>3 mg/dL; albumin >3.5/2.8-3.5/<2.8 g/dL; INR <1.7/1.7-2.3/>2.3; A 5-6, B 7-9, C 10-15' };
      }
      throw new Error('kind must be ckd | aki | child_pugh');
    },
  },
  {
    name: 'clinical_timeline',
    description: 'One merged, time-ordered timeline for a patient (UTC): labs matching `labs` pattern, administrations matching `meds` pattern, imaging studies (ImagingStudy/DiagnosticReport), and encounters, within an optional window. Use it to see temporal relationships (e.g. films vs diuretics vs creatinine/NT-proBNP) instead of hopping between apps. Each row has its source id.',
    inputSchema: { type: 'object', properties: { mrn: { type: 'string' }, labs: { type: 'string', description: 'regex, e.g. "^Creatinine$|NTproBNP"' }, meds: { type: 'string', description: 'regex, e.g. "furosemide|lasix"' }, from: { type: 'string' }, to: { type: 'string' }, imaging: { type: 'boolean', default: true } }, required: ['mrn'] },
    run: async (a, h) => {
      const P = await loadPatient(h, a.mrn); const f = ms(a.from ?? -8.64e15), to = ms(a.to ?? 8.64e15); const rows = [];
      if (a.labs) { const re = new RegExp(a.labs, 'i'); for (const l of P.labs) if (re.test(l.name) && l.t >= f && l.t <= to) rows.push({ t: l.t, time: l.collected, kind: 'lab', what: `${l.name} ${l.value} ${l.unit || ''} [${l.flag || '-'}]`, source: l.source }); }
      if (a.meds) { const re = new RegExp(a.meds, 'i'); for (const m of P.meds) if ((re.test(m.name || '') || re.test(m.order_name || '')) && m.t >= f && m.t <= to) rows.push({ t: m.t, time: m.time, kind: 'med', what: `${m.name} ${m.dose ?? ''} ${m.dose_unit || ''} ${m.route || m.method || ''} (${m.setting})`, iv: isIV(m), source: m.source }); }
      if (a.imaging !== false) { try { for (const s of await all(h, `ImagingStudy?patient=${P.patient_id}`)) { const t = ms(s.started); if (t >= f && t <= to) rows.push({ t, time: utc(s.started), kind: 'imaging', what: `${s.description || s.modality?.[0]?.code || 'study'} accession ${s.identifier?.find((i) => /accession|ACSN/i.test(JSON.stringify(i)))?.value || s.identifier?.[0]?.value || ''}`, source: `ImagingStudy/${s.id}` }); } } catch (e) { rows.push({ kind: 'note', what: `imaging unavailable: ${e.message}` }); }
        try { for (const r of await all(h, `DiagnosticReport?patient=${P.patient_id}`)) { if (!/RAD|imaging|radiology/i.test(JSON.stringify(r.category || ''))) continue; const t = ms(r.effectiveDateTime || r.issued); if (t >= f && t <= to) rows.push({ t, time: utc(r.effectiveDateTime || r.issued), kind: 'imaging-report', what: `${r.code?.text || r.code?.coding?.[0]?.display || 'report'} status=${r.status}: ${(r.conclusion || '').slice(0, 300)}`, source: `DiagnosticReport/${r.id}` }); } } catch {} }
      for (const e of P.encounters) if (e.ts >= f && e.ts <= to) rows.push({ t: e.ts, time: e.start, kind: 'encounter', what: `${e.class_display || e.class} ${e.start} -> ${e.end}`, source: e.source });
      rows.sort((x, y) => x.t - y.t); return { time_note: TIME_NOTE, count: rows.length, rows: rows.map(({ t, ...r }) => r) };
    },
  },
];


const _KEEP_MAP = {"clinical_first_lab_after_med": "clinical_first_lab_after_med"};
export const tools = (_rawTools || [])
  .filter((t) => Object.prototype.hasOwnProperty.call(_KEEP_MAP, t.name))
  .map((t) => ({ ...t, name: _KEEP_MAP[t.name] }));
