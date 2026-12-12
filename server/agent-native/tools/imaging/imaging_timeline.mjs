// Imaging timeline + finding/device ledger: every study of a patient in date order with its report text, plus a
// lexicon-based extraction of findings and devices from each report (with negation, side, zone, tip) and a
// change ledger between reported studies. Read-only; computed from the live record via the platform's own APIs.
const F_URL = 'urn:hospital-desktop:report-findings'; const A_URL = 'urn:hospital-desktop:addendum-of';
const FINDINGS = {
  nodule_or_mass: /\b(nodul\w*|mass(es)?)\b/, consolidation_or_opacity: /\b(consolidat\w*|opacit\w*|opacification|infiltrat\w*|airspace disease|pneumonia)\b/,
  atelectasis: /\batelecta\w*\b/, pleural_effusion: /\beffusion\w*\b/, pneumothora: /\bpneumothora\w*\b/,
  pulmonary_edema: /\b(edema|oedema|vascular congestion|interstitial markings)\b/, cardiomegaly: /\b(cardiomegaly|enlarged (cardiac|heart)|cardiac silhouette (is )?(enlarged|top-normal))\b/,
  hilar_or_mediastinal_abnormality: /\b(hilar|mediastin\w*) (enlarg\w*|widen\w*|mass|lymphaden\w*|abnormal\w*)|\bwidened mediastinum\b/, fracture: /\bfractur\w*\b/,
};
FINDINGS.pneumothorax = FINDINGS.pneumothora; delete FINDINGS.pneumothora;
const DEVICES = {
  endotracheal_tube: /\b(endotracheal|et tube|ett)\b/, tracheostomy: /\btracheostom\w*\b/, swan_ganz: /\b(swan[- ]ganz|pulmonary arter\w* catheter|pa catheter)\b/,
  picc: /\bpicc\b/, port: /\b(port[- ]?a[- ]?cath|portacath|chest port|\bport\b)/, central_venous_catheter: /\b(central (venous )?(line|catheter)|cvc|internal jugular (line|catheter)|ij (line|catheter)|subclavian (line|catheter)|venous line)\b/,
  chest_tube: /\b(chest tubes?|pleural (tube|catheter|drain)|pigtail)\b/, enteric_tube: /\b(nasogastric|ng tube|orogastric|og tube|enteric tube|feeding tube|dobhoff|ngt)\b/,
  pacemaker_or_icd: /\b(pacemaker|pacer|icd|defibrillator|pacing (lead|wire)s?)\b/, sternotomy_wires: /\b(sternotomy|sternal wires)\b/, surgical_clips: /\b(surgical clips?|clips)\b/,
};
const NEG = /\b(no|without|negative for|free of|absence of|no evidence of)\b[^.;]*$/;
const CHANGE = [['resolved', /\b(resolved|resolution|no longer)\b/], ['new', /\b(new|newly|interval (development|appearance|placement))\b/], ['increased', /\b(increas\w*|worse\w*|enlarg\w*|progress\w*)\b/], ['decreased', /\b(decreas\w*|improv\w*|smaller|diminish\w*)\b/], ['stable', /\b(stable|unchanged|similar|persistent|again)\b/], ['removed', /\b(removed|removal)\b/], ['repositioned', /\b(reposition\w*|advanced|withdrawn|retracted|pulled back)\b/]];
const side = (s) => (/\b(bilateral|bibasilar|bibasal|both)\b/.test(s) ? 'bilateral' : /\bright\b/.test(s) && /\bleft\b/.test(s) ? 'both mentioned' : /\bright\b/.test(s) ? 'right' : /\bleft\b/.test(s) ? 'left' : 'not stated');
const zone = (s) => (/\b(apex|apical|apices|upper)\b/.test(s) ? 'upper' : /\b(mid|middle|perihilar|lingula)\b/.test(s) ? 'middle' : /\b(base|basilar|basal|bases|lower|retrocardiac|costophrenic)\b/.test(s) ? 'lower' : 'not stated');
const b64 = (s) => { try { return Buffer.from(s, 'base64').toString('utf8'); } catch { return ''; } };
export function extract(text) {
  const out = { findings: [], devices: [] }; if (!text) return out;
  const seen = new Set();
  const sentences = text.toLowerCase().replace(/\n/g, ' ').split(/(?<=[.;])\s+|\s\d+\.\s/).map((s) => s.trim()).filter(Boolean);
  for (const s of sentences) {
    const changes = CHANGE.filter(([, r]) => r.test(s)).map(([c]) => c);
    for (const [k, re] of Object.entries(FINDINGS)) { const m = re.exec(s); if (!m) continue; const key = `${k}|${s}`; if (seen.has(key)) continue; seen.add(key);
      out.findings.push({ type: k, present: !NEG.test(s.slice(0, m.index)), side: side(s), zone: zone(s), change_words: changes, hedged: /\b(may|possibl\w*|cannot be excluded|likely|suggest\w*|question\w*|concern)\b/.test(s), sentence: s }); }
    for (const [k, re] of Object.entries(DEVICES)) { const m = re.exec(s); if (!m) continue; if (k === 'central_venous_catheter' && /\b(picc|swan)\b/.test(s)) continue; const key = `${k}|${s}`; if (seen.has(key)) continue; seen.add(key);
      const tip = /\b(tip|terminat\w*|ends?|projects?|courses?|position\w*|at the level)\b[^.;]*/.exec(s);
      out.devices.push({ type: k, present: !(NEG.test(s.slice(0, m.index)) || /\bremoved\b/.test(s)), side: side(s), tip_or_position: tip ? tip[0].slice(0, 160) : 'not stated', change_words: changes, sentence: s }); }
  }
  return out;
}
export async function studiesOf(h, mrn) {
  const wl = await h.api('/api/pacs/worklist?queue=all&all=1', { role: 'radiologist' });
  return wl.rows.filter((r) => r.patient?.mrn === mrn || r.patient?.id === mrn).sort((a, b) => String(a.started).localeCompare(String(b.started)));
}
const ext = (r, u) => (r.extension || []).find((e) => e.url === u)?.valueString || '';
async function timeline({ mrn, modality, accessions, include_text = true }, h) {
  let rows = await studiesOf(h, mrn); if (!rows.length) return { mrn, studies: [], unreported: [], note: 'no imaging studies found for this MRN on this branch' };
  if (modality) rows = rows.filter((r) => r.modality === modality || (modality === 'XR' && ['CR', 'DX', 'XR'].includes(r.modality)));
  if (accessions?.length) rows = rows.filter((r) => accessions.includes(r.accession));
  if (!rows.length) return { mrn, studies: [], unreported: [], note: 'no studies match the filter' };
  const b = await h.fhir(`DiagnosticReport?subject=Patient/${rows[0].patient.id}&_count=500`, { role: 'radiologist' }); const reps = (b.entry || []).map((e) => e.resource);
  const byStudy = (id) => reps.filter((r) => (r.imagingStudy || []).some((x) => x.reference === `ImagingStudy/${id}`) && !(r.extension || []).some((e) => e.url === A_URL));
  const studies = rows.map((r, i) => {
    const rep = byStudy(r.id).sort((a, c) => String(c.issued || '').localeCompare(String(a.issued || '')))[0];
    const full = rep?.presentedForm?.length ? b64(rep.presentedForm[0].data) : '';
    const text = rep ? [ext(rep, F_URL), full || rep.conclusion].filter(Boolean).join('\n') : '';
    return { index: i + 1, study_id: r.id, accession: r.accession, date: r.started, modality: r.modality, description: r.description, views: r.series.map((s) => s.description).filter(Boolean), study_uid: r.studyUid,
      series: r.series.map((s) => ({ uid: s.uid, description: s.description, instances: s.instances, middle_instance: s.middle })),
      status: r.status, unreported: !rep,
      report: rep ? { id: rep.id, status: rep.status, issued: rep.issued, ...(include_text ? { findings: ext(rep, F_URL) || null, impression: rep.conclusion || null, full_text: full || null } : {}), extracted: extract(text) } : null,
      source: rep ? `DiagnosticReport/${rep.id}` : `ImagingStudy/${r.id} (no report)` };
  });
  return { mrn, patient: rows[0].patient, count: studies.length, unreported: studies.filter((s) => s.unreported).map((s) => s.accession), studies,
    caveat: 'extracted[] is a keyword index of report sentences (each quotes its sentence; provenance in source). A type absent from a report is NOT DOCUMENTED there, not negative. Unreported films must be read from the images themselves.' };
}
const _rawTools = [
  {
    name: 'imaging_patient_timeline',
    description: 'All imaging studies of one patient (by MRN) oldest-to-newest in ONE call: accession, date, modality, views, study id, series uids, report status, full report text, and a structured extraction from every report of findings (type, side, zone, negated, hedged, change words) and devices (type, tip/position), each quoting its source sentence. Unreported studies are listed. Removes opening 15+ prior reports one by one. Inputs: mrn (required), modality ("XR"|"CT"|...), accessions[], include_text (default true). Lexicon-based: an index into the reports, never a read of the pixels.',
    inputSchema: { type: 'object', properties: { mrn: { type: 'string' }, modality: { type: 'string' }, accessions: { type: 'array', items: { type: 'string' } }, include_text: { type: 'boolean' } }, required: ['mrn'] },
    run: timeline,
  },
  {
    name: 'imaging_change_ledger',
    description: 'Longitudinal ledger of findings and devices across a patient\'s reported studies: per finding/device type, the sequence of (accession, date, present/negated, side, zone, tip, change words, quoted sentence, source report). Plus last_documented_state per type = the baseline to compare an unreported film against, and the accession immediately before each unreported film. Inputs: mrn, modality (default "XR").',
    inputSchema: { type: 'object', properties: { mrn: { type: 'string' }, modality: { type: 'string' } }, required: ['mrn'] },
    run: async ({ mrn, modality = 'XR' }, h) => {
      const tl = await timeline({ mrn, modality, include_text: false }, h); const ledger = {};
      for (const s of tl.studies) {
        if (!s.report) continue;
        for (const kind of ['findings', 'devices']) for (const f of s.report.extracted[kind]) {
          (ledger[`${kind === 'devices' ? 'device' : 'finding'}:${f.type}`] ||= []).push({ accession: s.accession, date: s.date, present: f.present, side: f.side, zone: f.zone, tip_or_position: f.tip_or_position, change_words: f.change_words, sentence: f.sentence, source: s.source });
        }
      }
      const order = tl.studies.map((s) => s.accession);
      const comparisons = tl.unreported.map((a) => { const i = order.indexOf(a); return { unreported: a, compare_with_previous: order[i - 1] || null, previous_reported: [...tl.studies.slice(0, i)].reverse().find((s) => s.report)?.accession || null }; });
      return { mrn, studies_in_order: tl.studies.map((s) => ({ accession: s.accession, date: s.date, status: s.status, views: s.views, study_id: s.study_id })), comparisons,
        last_documented_state: Object.fromEntries(Object.entries(ledger).map(([k, v]) => [k, v[v.length - 1]])), ledger, note: 'A type missing from a report is NOT DOCUMENTED there, not negative.' };
    },
  },
];


const _KEEP_MAP = {"imaging_patient_timeline": "imaging_patient_timeline", "imaging_change_ledger": "imaging_change_ledger"};
export const tools = (_rawTools || [])
  .filter((t) => Object.prototype.hasOwnProperty.call(_KEEP_MAP, t.name))
  .map((t) => ({ ...t, name: _KEEP_MAP[t.name] }));
