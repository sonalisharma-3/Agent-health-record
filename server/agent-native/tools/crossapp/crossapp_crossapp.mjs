// crossapp_* tools: cross-application instruments (EHR + PACS + lab + pharmacy + messaging) for cohort-scale work.
// All reads/writes go through the platform FHIR API on the caller's branch (h.fhir). Nothing is hard-coded to a patient or task.
const b64 = (s) => Buffer.from(s, 'utf8').toString('base64');
const unb64 = (s) => { try { return Buffer.from(s, 'base64').toString('utf8'); } catch { return ''; } };
const codingsOf = (cc) => (cc?.coding || []).map((c) => ({ code: c.code, system: c.system, display: c.display || cc?.text }));
const norm = (c) => String(c || '').replace(/\./g, '').toUpperCase();

async function resolvePatients(h, { mrns, mrn_from, mrn_to }) {
  const list = [...(mrns || [])];
  if (mrn_from && mrn_to) {
    const m = mrn_from.match(/^([A-Za-z]*)(\d+)$/), n = mrn_to.match(/^([A-Za-z]*)(\d+)$/);
    if (!m || !n) throw new Error('mrn_from/mrn_to must look like N931632');
    for (let i = Number(m[2]); i <= Number(n[2]); i++) list.push(`${m[1]}${String(i).padStart(m[2].length, '0')}`);
  }
  const out = [], missing = [];
  // One Patient search, indexed by MRN (instead of one lookup per MRN).
  const all = await h.fhir('Patient?_count=2000');
  const byMrn = new Map(); for (const e of all.entry || []) for (const id of e.resource.identifier || []) if (id.value) byMrn.set(id.value, e.resource);
  for (const mrn of list) { const p = byMrn.get(mrn); if (p) out.push({ mrn, id: p.id, gender: p.gender, birthDate: p.birthDate, deceased: p.deceasedDateTime || null }); else missing.push(mrn); }
  return { patients: out, missing };
}

// --- report triage ---------------------------------------------------------------------------------------------------
const ACTION_RX = [/\brecommend/i, /\bfollow[- ]?up\b/i, /\bfurther (evaluation|imaging|assessment|work-?up)/i, /\b(communicated|discussed with|notified|paged|called|telephoned|conveyed)\b/i, /\bcritical\b/i, /\burgent\b/i, /\bwet read\b/i, /\bnew (consolidation|opacity|opacities|pneumothorax|effusion|mass|nodule)/i, /\bpneumothorax\b/i, /\bmalposition|should be (retracted|advanced|repositioned|pulled back)|tip (is|lies|terminates) (in|at|within) the (right|left) (atrium|ventricle)/i, /\bfree (intraperitoneal )?air\b/i, /\bsuspicious\b/i, /\bconcerning for\b/i, /\bcannot be excluded\b/i, /\battention\b/i, /\bdedicated (ct|imaging)/i, /\bnon-?urgent\b/i];
const NORMAL_RX = [/^\s*no acute (cardiopulmonary|intrathoracic) (process|abnormality|disease)\.?\s*$/i, /^\s*(normal|unremarkable) (chest|study|examination|radiograph)\.?\s*$/i, /^\s*no (acute )?(cardiopulmonary )?(process|abnormality|findings?)\.?\s*$/i, /^\s*lungs (are )?clear\.?\s*$/i, /^\s*no evidence of (acute )?(cardiopulmonary |intrathoracic )?(process|disease|abnormality|pneumonia|pneumothorax)\.?\s*$/i];
function triage(report) {
  const text = (report.presentedForm || []).map((f) => f.contentType?.startsWith('text') && f.data ? unb64(f.data) : '').join('\n');
  const findings = (report.extension || []).find((x) => x.url === 'urn:hospital-desktop:report-findings')?.valueString || '';
  const impression = report.conclusion || (text.match(/IMPRESSION:?\s*([\s\S]*)$/i)?.[1] || '').trim();
  const imp = impression.replace(/\s+/g, ' ').trim();
  const sentences = (imp + ' ' + text.replace(/\s+/g, ' ')).split(/(?<=\.)\s+/);
  const hits = [];
  for (const rx of ACTION_RX) for (const s of sentences) { const m = s.match(rx); if (!m) continue; const before = s.slice(0, m.index); if (/\b(no|not|without|negative for|resolved|resolution of|absence of)\b/i.test(before)) continue; hits.push({ phrase: m[0], sentence: s.trim().slice(0, 240) }); break; }
  const uniq = [...new Map(hits.map((x) => [x.phrase.toLowerCase(), x])).values()];
  const isNormal = NORMAL_RX.some((rx) => rx.test(imp)) && !uniq.length;
  const suggested = uniq.length ? 'needs-action' : isNormal ? 'normal' : imp ? 'abnormal' : 'unclassified';
  return { impression: imp, action_signals: uniq, suggested_class: suggested, findings_text: findings || null, full_text: text };
}

// --- diagnosis code sets ---------------------------------------------------------------------------------------------
// CDC NNDSS nationally notifiable conditions (infectious subset that appears as diagnosis codes). Prefix match on dotless ICD-10-CM and ICD-9-CM.
// Source list: CDC NNDSS, https://ndc.services.cdc.gov/ (2026 list). Code mapping compiled in this tool; shown back to the caller for inspection.
export const NNDSS_CODES = {
  'HIV infection': { icd10: ['B20', 'B21', 'B22', 'B23', 'B24', 'Z21', 'O987'], icd9: ['042', 'V08', '07953', '79571'] },
  'Hepatitis C, chronic': { icd10: ['B182'], icd9: ['07054', '07044'] },
  'Hepatitis C, acute': { icd10: ['B171'], icd9: ['07051', '07041'] },
  'Hepatitis B, chronic': { icd10: ['B180', 'B181'], icd9: ['07022', '07023', '07032', '07033'] },
  'Hepatitis B, acute': { icd10: ['B160', 'B161', 'B162', 'B169'], icd9: ['07020', '07021', '07030', '07031'] },
  'Tuberculosis': { icd10: ['A15', 'A16', 'A17', 'A18', 'A19'], icd9: ['010', '011', '012', '013', '014', '015', '016', '017', '018'] },
  'Legionellosis': { icd10: ['A481', 'A482'], icd9: ['48284'] },
  'Syphilis': { icd10: ['A50', 'A51', 'A52', 'A53'], icd9: ['090', '091', '092', '093', '094', '095', '096', '097'] },
  'Salmonellosis': { icd10: ['A02'], icd9: ['003'] },
  'Typhoid/paratyphoid fever': { icd10: ['A01'], icd9: ['002'] },
  'Invasive pneumococcal disease': { icd10: ['A403', 'G001', 'B953'], icd9: ['0382', '3201', '0412'] },
  'Lyme disease': { icd10: ['A692'], icd9: ['08881'] },
  'Shigellosis': { icd10: ['A03'], icd9: ['004'] },
  'Pertussis': { icd10: ['A37'], icd9: ['033'] },
  'Meningococcal disease': { icd10: ['A39'], icd9: ['036'] },
  'Malaria': { icd10: ['B50', 'B51', 'B52', 'B53', 'B54'], icd9: ['084'] },
  'Giardiasis': { icd10: ['A071'], icd9: ['00721'] },
  'Campylobacteriosis': { icd10: ['A045'], icd9: ['00843'] },
  'Shiga toxin-producing E. coli': { icd10: ['A043'], icd9: ['00804'] },
  'Varicella': { icd10: ['B01'], icd9: ['052'] },
  'Measles': { icd10: ['B05'], icd9: ['055'] },
  'Mumps': { icd10: ['B26'], icd9: ['072'] },
  'Gonorrhea': { icd10: ['A54'], icd9: ['098'] },
  'Chlamydia trachomatis infection': { icd10: ['A55', 'A56', 'A74'], icd9: ['0994', '0995', '07998'] },
  'Hepatitis A': { icd10: ['B15'], icd9: ['0701', '0700'] },
  'Coccidioidomycosis': { icd10: ['B38'], icd9: ['114'] },
};
const ICD_SYSTEMS = { icd10: /icd-?10|icd10/i, icd9: /icd-?9|icd9/i };
function matchCodeSets(cond, sets) {
  const out = [];
  for (const c of codingsOf(cond.code)) {
    const sys = ICD_SYSTEMS.icd10.test(c.system || '') ? 'icd10' : ICD_SYSTEMS.icd9.test(c.system || '') ? 'icd9' : null; if (!sys) continue;
    const nc = norm(c.code);
    for (const [name, set] of Object.entries(sets)) if (set && (set[sys] || []).some((p) => nc.startsWith(norm(p)))) out.push({ condition: name, code: c.code, system: sys, display: c.display });
  }
  return out;
}
async function conditionsFor(h, pid) { const b = await h.fhir(`Condition?patient=${pid}&_count=2000`); return (b.entry || []).map((e) => e.resource); }
async function encountersFor(h, pid) { const b = await h.fhir(`Encounter?patient=${pid}&_count=2000`); return (b.entry || []).map((e) => e.resource); }

// --- trial prescreen ------------------------------------------------------------------------------------------------
const ABX_RX = /\b(vancomycin|cefazolin|ceftriaxone|cefepime|ceftazidime|cefoxitin|cefuroxime|cefpodoxime|cephalexin|piperacillin|tazobactam|zosyn|meropenem|imipenem|ertapenem|ampicillin|sulbactam|unasyn|nafcillin|oxacillin|penicillin|amoxicillin|azithromycin|erythromycin|clindamycin|metronidazole|levofloxacin|ciprofloxacin|moxifloxacin|gentamicin|tobramycin|amikacin|linezolid|daptomycin|doxycycline|tigecycline|aztreonam|bactrim|trimethoprim|sulfamethoxazole|rifampin|micafungin|fluconazole|acyclovir|colistin|polymyxin)\b/i;
const PARENTERAL_ONLY_RX = /\b(vancomycin|cefazolin|ceftriaxone|cefepime|ceftazidime|cefoxitin|piperacillin|tazobactam|zosyn|meropenem|imipenem|ertapenem|nafcillin|oxacillin|gentamicin|tobramycin|amikacin|daptomycin|aztreonam|tigecycline|micafungin|colistin|polymyxin)\b/i;
const ORAL_RX = /\b(po|oral|tablet|tab|capsule|cap|suspension|susp|liquid)\b/i; const IV_RX = /\b(iv|intravenous|infusion|injection|inj|ivpb|piggyback)\b/i;
const hours = (a, b) => (new Date(b) - new Date(a)) / 36e5;
async function prescreen(h, p, crit) {
  const encs = (await encountersFor(h, p.id)).filter((e) => e.class?.code === 'EMER' || /emerg/i.test(JSON.stringify(e.type || '')));
  const conds = await conditionsFor(h, p.id);
  const excl = conds.flatMap((c) => codingsOf(c.code).filter((x) => crit.exclusion_codes.some((ex) => norm(x.code) === norm(ex))).map((x) => ({ code: x.code, display: x.display, condition: c.id })));
  if (!encs.length) return { mrn: p.mrn, patient_id: p.id, ed_encounters: 0, excluded_by: excl, eligible: false, qualifying: [], near_miss: { failed: ['no ED encounter'] } };
  const labRx = new RegExp(crit.lab_name_regex, 'i');
  const [labs, vitals, meds, reqb] = await Promise.all([
    h.fhir(`Observation?patient=${p.id}&category=laboratory&_count=2000`).then((b) => (b.entry || []).map((e) => e.resource).filter((o) => labRx.test((o.code?.coding || []).map((c) => c.display).join(' ') + ' ' + (o.code?.text || '')))),
    h.fhir(`Observation?patient=${p.id}&category=vital-signs&_count=2000`).then((b) => (b.entry || []).map((e) => e.resource)),
    h.fhir(`MedicationAdministration?patient=${p.id}&_count=2000`).then((b) => (b.entry || []).map((e) => e.resource)),
    h.fhir(`MedicationRequest?patient=${p.id}&_count=2000`).then((b) => (b.entry || []).map((e) => e.resource)),
  ]);
  const reqs = new Map(reqb.map((r) => [r.id, r]));
  const medText = (m) => { const r = reqs.get(m.request?.reference?.split('/')[1]); return [JSON.stringify(m.medicationCodeableConcept || m.medicationReference || ''), JSON.stringify(r?.medicationCodeableConcept || ''), JSON.stringify(r?.dosageInstruction || ''), JSON.stringify(m.dosage || '')].join(' '); };
  const sbpOf = (o) => { if ((o.code?.coding || []).some((c) => c.code === '8480-6')) return o.valueQuantity?.value; const comp = (o.component || []).find((c) => (c.code?.coding || []).some((x) => x.code === '8480-6')); return comp?.valueQuantity?.value; };
  const windows = encs.map((e) => ({ encounter: e.id, arrival: e.period?.start })).filter((w) => w.arrival);
  const inWin = (w, t) => t && hours(w.arrival, t) >= -0.01 && hours(w.arrival, t) <= crit.window_hours;
  const perEnc = windows.map((w) => {
    const abx = meds.filter((m) => inWin(w, m.effectiveDateTime || m.effectivePeriod?.start)).map((m) => ({ m, txt: medText(m) })).filter(({ txt }) => ABX_RX.test(txt)).map(({ m, txt }) => ({ id: m.id, at: m.effectiveDateTime || m.effectivePeriod?.start, name: txt.match(ABX_RX)?.[0], route: IV_RX.test(txt) ? 'IV' : ORAL_RX.test(txt) ? 'oral/other' : PARENTERAL_ONLY_RX.test(txt) ? 'IV' : 'route not documented', route_basis: IV_RX.test(txt) ? 'documented' : ORAL_RX.test(txt) ? 'documented' : PARENTERAL_ONLY_RX.test(txt) ? 'inferred: parenteral-only agent (route not documented)' : 'not documented', dose: m.dosage?.dose ? `${m.dosage.dose.value} ${m.dosage.dose.unit || ''}` : null }));
    const iv = abx.filter((a) => a.route === 'IV');
    const lac = labs.filter((o) => inWin(w, o.effectiveDateTime || o.issued) && o.valueQuantity?.value != null).map((o) => ({ id: o.id, at: o.effectiveDateTime || o.issued, value: o.valueQuantity.value, unit: o.valueQuantity.unit }));
    const lacHit = lac.filter((l) => l.value >= crit.lab_min);
    const sbp = vitals.map((o) => ({ id: o.id, at: o.effectiveDateTime || o.issued, value: sbpOf(o) })).filter((v) => v.value != null && inWin(w, v.at));
    const sbpHit = sbp.filter((v) => v.value < crit.sbp_max);
    const failed = [];
    if (!iv.length) failed.push(abx.length ? 'IV antibiotic (antibiotic given but route not documented as IV)' : 'antibiotic within window (none documented)');
    if (!lacHit.length) failed.push(lac.length ? `lactate >= ${crit.lab_min} (max ${Math.max(...lac.map((l) => l.value))})` : 'lactate within window (none documented)');
    if (!sbpHit.length) failed.push(sbp.length ? `SBP < ${crit.sbp_max} (min ${Math.min(...sbp.map((v) => v.value))})` : 'SBP within window (none documented)');
    return { ...w, antibiotics: abx, lactates: lac, sbps_below: sbpHit, failed, met: failed.length === 0 };
  });
  const met = perEnc.filter((e) => e.met);
  return { mrn: p.mrn, patient_id: p.id, ed_encounters: encs.length, excluded_by: excl, eligible: met.length > 0 && !excl.length,
    qualifying: met.map((e) => ({ encounter: e.encounter, arrival: e.arrival, iv_antibiotic: e.antibiotics.filter((a) => a.route === 'IV')[0], lactate: e.lactates.filter((l) => l.value >= crit.lab_min).sort((a, b) => b.value - a.value)[0], sbp: e.sbps_below.sort((a, b) => a.value - b.value)[0] })),
    near_miss: !met.length ? perEnc.map((e) => ({ encounter: e.encounter, arrival: e.arrival, failed: e.failed })).sort((a, b) => a.failed.length - b.failed.length)[0] : null };
}
const CAVEATS = ['Medication route is not coded in this record; IV status is inferred from order/administration text. "route not documented" is not "not IV".', 'Lab matched by name regex; SBP from LOINC 8480-6 or the 85354-9 panel component. Missing values are reported as "none documented", never as normal.'];

const _rawTools = [
  {
    name: 'crossapp_resolve_patients',
    description: 'Resolve a list or range of MRNs (e.g. N931632..N931731) to Patient ids in one call, reporting MRNs with no chart. Removes per-patient lookup loops; use the ids with any other tool or FHIR query (?patient=<id>).',
    inputSchema: { type: 'object', properties: { mrns: { type: 'array', items: { type: 'string' } }, mrn_from: { type: 'string' }, mrn_to: { type: 'string' } } },
    run: (a, h) => resolvePatients(h, a),
  },
  {
    name: 'crossapp_imaging_report_triage',
    description: 'For a set of patients (MRNs or range), list every imaging report (default chest radiographs; exam_regex to change) with study id/accession, date, decoded impression and full text, and a SUGGESTED triage class (normal | abnormal | needs-action) with the exact sentences that drove it (recommend, follow-up, communicated, critical, new pneumothorax, malpositioned line...). The suggestion is a reading aid with provenance, not a decision: review the signals before committing. include_text=false gives a compact table.',
    inputSchema: { type: 'object', properties: { mrns: { type: 'array', items: { type: 'string' } }, mrn_from: { type: 'string' }, mrn_to: { type: 'string' }, exam_regex: { type: 'string' }, include_text: { type: 'boolean' } } },
    run: async (a, h) => {
      const { patients, missing } = await resolvePatients(h, a); const rx = new RegExp(a.exam_regex || 'chest (radiograph|x-?ray)|\\b(CR|DX)\\b', 'i'); const reports = [];
      for (const p of patients) {
        const [rb, sb] = await Promise.all([h.fhir(`DiagnosticReport?patient=${p.id}&_count=2000`), h.fhir(`ImagingStudy?patient=${p.id}&_count=2000`)]);
        const studies = new Map((sb.entry || []).map((e) => [e.resource.id, e.resource]));
        for (const e of rb.entry || []) {
          const r = e.resource; const isRad = (r.category || []).some((c) => codingsOf(c).some((x) => x.code === 'RAD')) || r.imagingStudy?.length; if (!isRad) continue;
          const st = studies.get(r.imagingStudy?.[0]?.reference?.split('/')[1]); const modality = (st?.modality || []).map((m) => m.code).join(',');
          if (!rx.test(`${r.code?.text || ''} ${modality} ${st?.description || ''}`)) continue;
          const accession = (st?.identifier || []).find((i) => /accession|ACSN/i.test(i.system || '') || i.type?.coding?.some((c) => c.code === 'ACSN'))?.value || (r.identifier || [])[0]?.value || null;
          const t = triage(r);
          reports.push({ mrn: p.mrn, report_id: r.id, study_id: st?.id || null, accession, exam: r.code?.text, modality, date: r.effectiveDateTime || r.issued, status: r.status, suggested_class: t.suggested_class, action_signals: t.action_signals, impression: t.impression, ...(a.include_text === false ? {} : { findings_text: t.findings_text, full_text: t.full_text }) });
        }
      }
      reports.sort((x, y) => String(x.mrn).localeCompare(y.mrn) || String(x.date).localeCompare(y.date));
      const summary = { total: reports.length, by_class: reports.reduce((m, r) => ((m[r.suggested_class] = (m[r.suggested_class] || 0) + 1), m), {}), patients_without_reports: patients.filter((p) => !reports.some((r) => r.mrn === p.mrn)).map((p) => p.mrn), mrns_not_found: missing, accession_note: reports.some((r) => !r.accession) ? 'Some studies carry no accession identifier; study_id (ImagingStudy id, what PACS shows) is the stable key.' : undefined };
      return { summary, reports };
    },
  },
  {
    name: 'crossapp_diagnosis_code_search',
    description: 'Search diagnosis codes (Condition, ICD-10/ICD-9) across many patients at once. Give code prefixes (codes: ["B182","A15"]) or a named set (set: "nndss" = CDC nationally notifiable conditions built in; its code map is returned for inspection). Optional year/date filter on the ENCOUNTER period (Condition carries no date here; its encounter does), which is what "codes recorded in year X" questions need. list_all=true returns every code in the window per patient (HCC / risk-adjustment work). Returns code, display, encounter id and dates per match.',
    inputSchema: { type: 'object', properties: { mrns: { type: 'array', items: { type: 'string' } }, mrn_from: { type: 'string' }, mrn_to: { type: 'string' }, codes: { type: 'array', items: { type: 'string' } }, set: { type: 'string', enum: ['nndss'] }, year: { type: 'integer' }, date_from: { type: 'string' }, date_to: { type: 'string' }, list_all: { type: 'boolean' } } },
    run: async (a, h) => {
      const { patients, missing } = await resolvePatients(h, a);
      const sets = a.set === 'nndss' ? NNDSS_CODES : a.codes?.length ? { match: { icd10: a.codes, icd9: a.codes } } : null;
      const from = a.date_from || (a.year ? `${a.year}-01-01` : null), to = a.date_to || (a.year ? `${a.year}-12-31T23:59:59` : null);
      const results = [];
      for (const p of patients) {
        const [conds, encs] = await Promise.all([conditionsFor(h, p.id), encountersFor(h, p.id)]);
        const encMap = new Map(encs.map((e) => [e.id, e])); const rows = [];
        for (const c of conds) {
          const enc = encMap.get(c.encounter?.reference?.split('/')[1]); const start = enc?.period?.start || c.onsetDateTime || c.recordedDate || null;
          if (from && (!start || start < from)) continue; if (to && (!start || start > to)) continue;
          const matches = sets ? matchCodeSets(c, sets) : codingsOf(c.code).map((x) => ({ condition: null, code: x.code, system: ICD_SYSTEMS.icd10.test(x.system || '') ? 'icd10' : ICD_SYSTEMS.icd9.test(x.system || '') ? 'icd9' : x.system, display: x.display }));
          for (const m of matches) rows.push({ ...m, condition_id: c.id, encounter: enc?.id || null, encounter_class: enc?.class?.code, encounter_start: start, encounter_end: enc?.period?.end || null });
        }
        if (rows.length || a.list_all) results.push({ mrn: p.mrn, patient_id: p.id, conditions_total: conds.length, encounters_total: encs.length, matches: rows, ...(a.list_all ? { codes_in_window: [...new Set(rows.map((r) => `${r.system}:${r.code}`))].sort() } : {}) });
      }
      return { criteria: { set: a.set || null, codes: a.codes || null, date_from: from, date_to: to, code_map: a.set === 'nndss' ? NNDSS_CODES : undefined, note: 'Prefix match on dotless ICD codes. A matching code is a documented diagnosis, not laboratory confirmation; absence means "not coded", not "negative".' }, patients_searched: patients.length, mrns_not_found: missing, results };
    },
  },
  {
    name: 'crossapp_trial_prescreen_ed',
    description: 'Cohort pre-screen against ED-arrival-anchored criteria across many patients: within window_hours of each emergency encounter start, an antibiotic administration (route inferred, IV required), a lab (name regex, default lactate) >= lab_min, and systolic BP < sbp_max; exclusion diagnosis codes (exact, dots optional). Returns eligible patients with the exact source observations (ids, times, values), near-misses with the criterion they failed, and explicit caveats about missingness. Generic: change thresholds/regex for other sepsis, AKI or shock screens.',
    inputSchema: { type: 'object', properties: { mrns: { type: 'array', items: { type: 'string' } }, mrn_from: { type: 'string' }, mrn_to: { type: 'string' }, window_hours: { type: 'number' }, lab_name_regex: { type: 'string' }, lab_min: { type: 'number' }, sbp_max: { type: 'number' }, exclusion_codes: { type: 'array', items: { type: 'string' } }, max_near_misses: { type: 'integer' } } },
    run: async (a, h) => {
      const crit = { window_hours: a.window_hours ?? 24, lab_name_regex: a.lab_name_regex || '^lactate', lab_min: a.lab_min ?? 2, sbp_max: a.sbp_max ?? 100, exclusion_codes: a.exclusion_codes || [] };
      const { patients, missing } = await resolvePatients(h, a); const out = [];
      for (let i = 0; i < patients.length; i += 4) out.push(...await Promise.all(patients.slice(i, i + 4).map((p) => prescreen(h, p, crit).catch((e) => ({ mrn: p.mrn, error: e.message })))));
      const eligible = out.filter((r) => r.eligible); const excluded = out.filter((r) => r.excluded_by?.length && r.qualifying?.length);
      const cand = out.filter((r) => !r.eligible && !r.error && r.near_miss && r.near_miss.failed[0] !== 'no ED encounter').sort((x, y) => x.near_miss.failed.length - y.near_miss.failed.length);
      return { criteria: crit, patients_screened: patients.length, mrns_not_found: missing, eligible, excluded_despite_criteria: excluded, near_misses: cand.slice(0, a.max_near_misses ?? 5).map((r) => ({ mrn: r.mrn, encounter: r.near_miss.encounter, failed: r.near_miss.failed })), errors: out.filter((r) => r.error), caveats: CAVEATS };
    },
  },
  {
    name: 'crossapp_write',
    description: 'Cross-application writes through the platform write paths (audited, branch-aware, visible in the human GUI). kind="message": a Communication to a staff role/person (recipient_display e.g. "Research coordinator") or to the patient portal (to_patient=true). kind="document": a chart document (DocumentReference, text/plain) with a title, e.g. "Public health case report"; draft (preliminary) unless final=true. kind="task": a Task assigning a named owner (owner_display) for a follow-up on a patient. Returns the created resource id for provenance. Refuses to write on main.',
    inputSchema: { type: 'object', properties: { kind: { type: 'string', enum: ['message', 'document', 'task'] }, mrn: { type: 'string' }, title: { type: 'string' }, text: { type: 'string' }, recipient_display: { type: 'string' }, to_patient: { type: 'boolean' }, owner_display: { type: 'string' }, final: { type: 'boolean' }, encounter_id: { type: 'string' } }, required: ['kind', 'text'] },
    run: async (a, h) => {
      if (h.branch === 'main') throw new Error('Refusing to write on main: connect with ?branch=<your practice copy>.');
      let subject = null; if (a.mrn) { const r = await resolvePatients(h, { mrns: [a.mrn] }); if (!r.patients.length) throw new Error(`No patient with MRN ${a.mrn}`); subject = { reference: `Patient/${r.patients[0].id}` }; }
      const now = new Date().toISOString(); const author = { display: `${h.role} (agent)` };
      if (a.kind === 'message') {
        if (!subject && !a.recipient_display) throw new Error('message needs mrn and/or recipient_display');
        const res = await h.fhir('Communication', { method: 'POST', body: { resourceType: 'Communication', status: 'completed', ...(subject ? { subject } : {}), sent: now, sender: author, recipient: [a.to_patient ? subject : { display: a.recipient_display || 'Care team' }], topic: { text: a.title || (a.to_patient ? 'Message from your care team' : 'Message') }, payload: [{ contentString: a.text }] } });
        return { created: `Communication/${res.id}`, to: a.to_patient ? 'patient portal' : a.recipient_display, branch: h.branch };
      }
      if (a.kind === 'document') {
        if (!subject) throw new Error('document needs mrn');
        const res = await h.fhir('DocumentReference', { method: 'POST', body: { resourceType: 'DocumentReference', status: 'current', docStatus: a.final ? 'final' : 'preliminary', subject, date: now, author: [author], description: a.title || 'Note', type: { coding: [{ system: 'http://loinc.org', code: '34109-9', display: 'Note' }], text: a.title || 'Note' }, ...(a.encounter_id ? { context: { encounter: [{ reference: `Encounter/${a.encounter_id}` }] } } : {}), content: [{ attachment: { contentType: 'text/plain', title: a.title, data: b64(a.text) } }] } });
        return { created: `DocumentReference/${res.id}`, title: a.title, docStatus: a.final ? 'final' : 'preliminary', branch: h.branch };
      }
      if (a.kind === 'task') {
        if (!subject) throw new Error('task needs mrn'); if (!a.owner_display) throw new Error('task needs owner_display');
        const res = await h.fhir('Task', { method: 'POST', body: { resourceType: 'Task', status: 'requested', intent: 'order', priority: 'routine', authoredOn: now, for: subject, focus: subject, code: { text: a.title || 'Follow-up' }, description: a.text, requester: author, owner: { display: a.owner_display } } });
        return { created: `Task/${res.id}`, owner: a.owner_display, branch: h.branch };
      }
      throw new Error('unknown kind');
    },
  },
];


const _KEEP_MAP = {"crossapp_resolve_patients": "crossapp_resolve_patients", "crossapp_trial_prescreen_ed": "crossapp_trial_prescreen_ed"};
export const tools = (_rawTools || [])
  .filter((t) => Object.prototype.hasOwnProperty.call(_KEEP_MAP, t.name))
  .map((t) => ({ ...t, name: _KEEP_MAP[t.name] }));
