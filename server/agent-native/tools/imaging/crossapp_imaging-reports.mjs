// crossapp_imaging_reports: every imaging report for a set of patients in ONE call, with accession, full text,
// impression and an evidence-linked triage suggestion (normal / abnormal / needs-action). The suggestion is a
// transparent rule (matched phrases are returned) — the agent/radiologist makes the call.
import { resolvePatients, entries, b64, pmap } from '../crossapp/_common.mjs';

const ACTION = [
  /\b(?:were|was|been|are) (?:discussed|communicated|telephoned|paged|notified)\b/i, /\bdiscussed (?:with|by)\b/i, /\b(?:telephone|phone)d?\b[^.]{0,80}\b(?:dr\.?|nurse|team)\b/i,
  /\bnotified\b/i, /\bcommunicated\b/i, /\burgent(?:ly)?\b/i, /\bimmediate(?:ly)?\b/i, /\bcritical\b/i,
  /\brecommend(?:ed|ation)?\b[^.]*\b(?:ct|follow-?up|further evaluation|repeat|chest ct|biopsy|correlation)\b/i, /\bfurther (?:evaluation|assessment) (?:is|with)\b/i,
  /\b(?:new|development of (?:a )?(?:\w+ )?|increas\w* (?:\w+ )?)pneumothorax\b/i, /\bmalpositioned\b/i, /\bfree air\b/i, /\bpneumoperitoneum\b/i,
];
// Positive pneumothorax only if some sentence mentions it without a negation/resolution in that sentence.
const NEG_PTX_SENT = /\b(?:no|not|without|negative|resolved|resolution|removed|nor)\b/i;
const ptxPositive = (whole) => whole.split(/(?<=\.)\s+/).some((x) => /pneumothorax/i.test(x) && !NEG_PTX_SENT.test(x));
const NORMAL = [/\bno acute (?:cardio(?:pulmonary)?|intrathoracic|cardiopulmonary|pulmonary|chest)? ?(?:process|abnormalit|disease|findings?)/i, /\bnormal (?:chest|study|radiograph|examination)\b/i, /\bno (?:radiographic )?evidence of acute\b/i, /\bunremarkable\b/i, /\bclear lungs?\b/i, /\blungs are clear\b/i, /\bwithin normal limits\b/i];
const ABN = /\b(?:effusion|consolidation|opacit|atelectasis|edema|cardiomegaly|enlarged|pneumonia|nodule|mass|fracture|scarring|fibrosis|emphysema|hyperinflat|tube|catheter|line|pacemaker|device|calcifi|tortuous|degenerative|interval|unchanged|stable|chronic|prior|postoperative|sternotomy|granuloma|thickening|elevation|hernia|kyphosis)/i;

function impression(text) {
  const m = text.match(/IMPRESSION:?([\s\S]*?)(?:\n\s*(?:NOTIFICATION|RECOMMENDATION\(S\)|ADDENDUM)\b|$)/i); return (m ? m[1] : '').replace(/\s+/g, ' ').trim();
}
function triage(text, imp) {
  const scope = (imp || text); const whole = text.replace(/\s+/g, ' ');
  const hits = [];
  for (const r of ACTION) { const m = whole.match(r); if (m) { if (/pneumothorax/i.test(r.source) && !ptxPositive(whole)) continue; hits.push(m[0].slice(0, 120)); } }
  const norm = NORMAL.map((r) => scope.match(r)?.[0]).filter(Boolean);
  const abn = (imp || '').match(ABN)?.[0];
  if (hits.length) return { suggested: 'needs-action', why: hits, confidence: hits.some((x) => /discuss|notif|communicat|telephon|paged|critical|urgent/i.test(x)) ? 'high' : 'medium' };
  if (norm.length && !(imp || '').replace(/no acute[^.]*\.?/i, '').match(ABN)) return { suggested: 'normal', why: norm, confidence: 'high' };
  if (norm.length) return { suggested: 'abnormal', why: [...norm, abn].filter(Boolean), confidence: 'medium', note: 'no acute process but a known/chronic finding is described' };
  return { suggested: 'abnormal', why: [abn || 'no normal phrase in impression'], confidence: abn ? 'medium' : 'low' };
}

const _rawTools = [{
  name: 'crossapp_imaging_reports',
  description: 'All imaging reports (DiagnosticReport, PACS) for many patients in one call: accession, study date, modality/title, status, impression, full text, and a rule-based triage suggestion (normal | abnormal | needs-action) with the exact phrases that triggered it. Removes opening each patient → each study → each report in the PACS/EHR. Filter with kind (e.g. "chest radiograph", "CT"). Example: {"mrns":["N931701"],"kind":"chest radiograph"}',
  inputSchema: { type: 'object', properties: { mrns: { type: 'array', items: { type: 'string' } }, mrn_range: { type: 'string', description: 'e.g. N931632-N931731' }, kind: { type: 'string', description: 'case-insensitive substring of report title/code, e.g. "chest radiograph", "CT"' }, include_text: { type: 'boolean', description: 'return full report text (default true)' } } },
  run: async (args, h) => {
    const { found, missing } = await resolvePatients(h, args); const kind = args.kind ? String(args.kind).toLowerCase() : null;
    const rows = await pmap(found, 8, async ({ mrn, id }) => {
      const reps = entries(await h.fhir(`DiagnosticReport?patient=${id}&_count=500`)).filter((r) => (r.category || []).some((c) => (c.coding || []).some((x) => ['RAD', 'IMG', 'LP29684-5'].includes(x.code))) || r.imagingStudy);
      return pmap(reps, 4, async (r) => {
        const title = r.code?.text || r.code?.coding?.[0]?.display || ''; if (kind && !title.toLowerCase().includes(kind) && !(kind.includes('chest') && /cxr|chest x/i.test(title))) return null;
        let accession = null; const st = r.imagingStudy?.[0]?.reference;
        if (st) { try { const s = await h.fhir(st); accession = (s.identifier || []).find((i) => (i.type?.coding || []).some((c) => c.code === 'ACSN'))?.value || null; } catch {} }
        const text = (r.presentedForm || []).map((f) => f.data ? b64(f.data) : '').join('\n') || r.conclusion || ''; const imp = impression(text) || r.conclusion || '';
        return { mrn, accession, report_id: r.id, study: st || null, title, status: r.status, date: r.effectiveDateTime || r.issued, impression: imp, triage: triage(text, imp), ...(args.include_text === false ? {} : { text: text.trim() }) };
      });
    });
    const reports = rows.flat().filter(Boolean).sort((a, b) => a.mrn.localeCompare(b.mrn) || String(a.date).localeCompare(String(b.date)));
    const noReports = found.filter((f) => !reports.some((r) => r.mrn === f.mrn)).map((f) => f.mrn);
    return { branch: h.branch, count: reports.length, missing_patients: missing, patients_without_matching_reports: noReports,
      caution: 'triage.suggested is a keyword rule, not a read; check triage.why and the impression before committing. needs-action = report flags communication/recommendation/urgent finding.',
      reports };
  },
}];


const _KEEP_MAP = {"crossapp_imaging_reports": "imaging_reports_fetch"};
export const tools = (_rawTools || [])
  .filter((t) => Object.prototype.hasOwnProperty.call(_KEEP_MAP, t.name))
  .map((t) => ({ ...t, name: _KEEP_MAP[t.name] }));
