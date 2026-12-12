// Batch Radiology Report Triage & Missing-Report Detection
// Eliminates study-by-study PACS clicking, silent 10-per-modality worklist truncation,
// base64 presentedForm decoding overhead, and unreported-vs-normal conflation.
import { decodeBase64Utf8, extBool, extString, listPatients, mapWithConcurrency } from '../crossapp/_shared.mjs';

const REPORT_URLS = {
  technique: 'urn:hospital-desktop:report-technique',
  findings: 'urn:hospital-desktop:report-findings',
  critical: 'urn:hospital-desktop:report-critical',
  communicated: 'urn:hospital-desktop:critical-communicated',
  addendumOf: 'urn:hospital-desktop:addendum-of',
};

const MODALITY_FAMILIES = {
  XR: new Set(['DX', 'CR', 'XR']),
  CT: new Set(['CT']),
  MR: new Set(['MR']),
  US: new Set(['US']),
  NM: new Set(['NM']),
};

function splitSentences(text) {
  return String(text || '')
    .replace(/\r/g, '\n')
    .replace(/\n{2,}/g, '\n')
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter((s) => s.length > 2);
}

function extractSections(report) {
  const presented = (report.presentedForm || [])
    .map((pf) => decodeBase64Utf8(pf.data))
    .filter(Boolean)
    .join('\n\n')
    .trim();
  const technique = extString(report, REPORT_URLS.technique) || '';
  const findingsExt = extString(report, REPORT_URLS.findings) || '';
  const conclusion = (report.conclusion || '').trim();
  const fullText = presented || [technique && `TECHNIQUE:\n${technique}`, findingsExt && `FINDINGS:\n${findingsExt}`, conclusion && `IMPRESSION:\n${conclusion}`].filter(Boolean).join('\n\n');

  // Extract IMPRESSION / CONCLUSION section from narrative text when present
  let impression = conclusion;
  if (presented) {
    const m = presented.match(/(?:^|\n)\s*(?:IMPRESSION|CONCLUSION|SUMMARY)\s*:\s*([\s\S]*?)(?=\n\s*(?:NOTIFICATION|COMMUNICATION|ADDENDUM|Electronically signed|$))/i);
    const tail = presented.match(/(?:^|\n)\s*(?:IMPRESSION|CONCLUSION|SUMMARY)\s*:\s*([\s\S]*)$/i);
    const extracted = (tail?.[1] || m?.[1] || '').replace(/\s+/g, ' ').trim();
    if (extracted && (!impression || extracted.length > impression.length)) impression = extracted;
  }

  let findings = findingsExt;
  if (!findings && presented) {
    const fm = presented.match(/(?:^|\n)\s*(?:FINDINGS|TWO VIEWS[^:\n]*|SINGLE[^:\n]*|PORTABLE[^:\n]*|PA AND LATERAL[^:\n]*)\s*:\s*([\s\S]*?)(?=\n\s*(?:IMPRESSION|CONCLUSION|SUMMARY)\s*:|$)/i);
    if (fm?.[1]) findings = fm[1].replace(/\s+/g, ' ').trim();
  }

  return { fullText, findings, impression: impression || conclusion || '' };
}

function isNegated(sentence, matchIndex) {
  const before = sentence.slice(Math.max(0, matchIndex - 55), matchIndex).toLowerCase();
  if (/\b(?:no|without|absent|negative for|rules? out|ruled out|no evidence of|free of|resolved|resolution of|no longer seen|cleared|cleared of|no acute|neither|nor)\b[^.;:]*$/i.test(before)) {
    return true;
  }
  return false;
}

function isStableOrKnownOnly(sentence) {
  return /\b(?:unchanged|stable|chronic|known|similar to prior|no significant change|redemonstrated|grossly unchanged|as before|prior study|status post|s\/p|expected post-?op)\b/i.test(sentence);
}

const COMMUNICATION_PATTERNS = [
  { tag: 'urgent_communication', re: /\b(?:discussed\s+with|communicated\s+(?:to|with)|called\s+(?:to|with|in)|relayed\s+to|notified|phoned\s+to|spoke\s+with|informed\s+dr\.?|critical\s+(?:finding|result|value)|findings?\s+were\s+(?:discussed|communicated|called|relayed))\b/i },
];

const EXPLICIT_ACTION_PATTERNS = [
  { tag: 'reposition_or_line_action', re: /\b(?:reposition(?:ing|ed)?|should\s+be\s+(?:retracted|withdrawn|pulled\s+back|advanced|repositioned|removed|replaced)|needs?\s+(?:repositioning|retraction|advancement|removal)|(?:retract|withdraw|pull\s+back|advance)\s+(?:by\s+)?\d|\bmalposition(?:ed)?\b|\bcoiled\s+in\s+(?:the\s+)?(?:esophagus|pharynx|trachea|bronchus|stomach|subclavian|jugular)|\bmainstem\s+bronchus|\bbronchial\s+intubation|\btoo\s+(?:high|low|deep)|terminating\s+in\s+the\s+(?:right\s+ventricle|azygos|jugular|subclavian|brachiocephalic|esophagus|gastroesophageal))\b/i },
  { tag: 'followup_imaging_or_workup_recommended', re: /\b(?:recommend(?:ed|s|ing)?|is\s+recommended|are\s+recommended|suggest(?:ed|s)?\s+(?:ct|chest\s+ct|further|follow-?up|dedicated|repeat|correlation|evaluation|biopsy|bronchoscopy|ultrasound|echocardiogram|mri|pet)|advise(?:d)?\s+(?:ct|follow-?up|further|repeat)|warrants?\s+(?:further|ct|follow-?up|evaluation|attention)|further\s+(?:evaluation|workup|assessment|imaging|characterization)\s+(?:with|by|is\s+recommended|recommended|suggested)|follow-?up\s+(?:chest\s+)?(?:radiograph|x-?ray|ct|imaging)\s+(?:is\s+)?(?:recommended|suggested|advised|to\s+ensure|to\s+confirm|in\s+\d)|repeat\s+(?:chest\s+)?(?:radiograph|x-?ray|film|imaging)\s+(?:is\s+)?(?:recommended|advised|suggested)|dedicated\s+(?:rib|chest|apical|ct|views?))\b/i },
  { tag: 'urgent_attention_flagged', re: /\b(?:urgent(?:ly)?|emergent(?:ly)?|stat\b|immediate\s+(?:attention|evaluation|intervention|clinical)|requires?\s+(?:urgent|immediate|prompt)|prompt\s+(?:clinical|evaluation|intervention|attention))\b/i },
];

const CRITICAL_FINDING_PATTERNS = [
  { tag: 'pneumothorax', re: /\b(?:pneumothorax|hydropneumothorax|tension\s+pneumothorax|apical\s+pneumothorax)\b/i },
  { tag: 'free_air_or_pneumomediastinum', re: /\b(?:pneumoperitoneum|free\s+(?:intraperitoneal\s+|subdiaphragmatic\s+)?air|subdiaphragmatic\s+free\s+air|pneumomediastinum)\b/i },
  { tag: 'suspicious_mass_or_nodule', re: /\b(?:suspicious\s+(?:mass|nodule|lesion|opacity|density)|concern(?:ing)?\s+for\s+(?:malignancy|neoplasm|carcinoma|mass|dissection|rupture|perforation|abscess|empyema|tuberculosis|tb)|cannot\s+exclude\s+(?:malignancy|neoplasm|mass|pneumothorax|perforation|dissection))\b/i },
  { tag: 'acute_vascular_or_airway_emergency', re: /\b(?:aortic\s+dissection|aortic\s+rupture|tracheal\s+deviation\s+with|tension\s+physiology)\b/i },
];

const NORMAL_PHRASES = [
  /\bno\s+acute\s+(?:cardiopulmonary|intrathoracic|pulmonary|chest|thoracic|osseous)\s+(?:process|abnormality|disease|finding|findings)\b/i,
  /\bnormal\s+(?:chest|chest\s+radiograph|heart\s+size|lungs|cardiopulmonary)\b/i,
  /\blungs\s+are\s+(?:clear|well-?expanded\s+and\s+clear)\b/i,
  /\bno\s+active\s+(?:pulmonary|cardiopulmonary|chest|intrathoracic)\s+(?:disease|process|abnormality)\b/i,
  /\bclear\s+lungs\b/i,
  /\bunremarkable\s+(?:chest|radiograph|examination|study)\b/i,
];

const ABNORMAL_FINDING_PATTERNS = [
  /\b(?:cardiomegaly|enlarged\s+cardiac|cardiac\s+silhouette\s+is\s+(?:mildly|moderately|markedly)?\s*enlarged)\b/i,
  /\b(?:pleural\s+effusion|effusions?|blunting\s+of\s+the\s+costophrenic)\b/i,
  /\b(?:pulmonary\s+edema|vascular\s+congestion|cephalization|interstitial\s+edema|fluid\s+overload|chf)\b/i,
  /\b(?:atelectasis|consolidation|infiltrate|opacit(?:y|ies)|pneumonia|airspace\s+disease|ground-?glass)\b/i,
  /\b(?:emphysema|copd|hyperinflation|interstitial\s+lung|fibrosis|scarring|bronchiectasis)\b/i,
  /\b(?:nodule|nodules|mass|lesion|lymphadenopathy|hilar\s+enlargement|mediastinal\s+widening|tortuous\s+aorta|calcif(?:ied|ication)|atherosclerosis)\b/i,
  /\b(?:fracture|fractures|deformity|degenerative|scoliosis|kyphosis|osteopenia|spondylosis)\b/i,
  /\b(?:pacemaker|icd|defibrillator|sternotomy|cabg|valve|stent|catheter|picc|port-?a-?cath|endotracheal|ng\s+tube|feeding\s+tube|tracheostomy|chest\s+tube|surgical\s+clips)\b/i,
  /\b(?:hiatal\s+hernia|elevated\s+hemidiaphragm|eventration|granuloma)\b/i,
];

function classifyReport(report, study) {
  const { fullText, findings, impression } = extractSections(report);
  const criticalFlag = extBool(report, REPORT_URLS.critical) === true;
  const criticalComm = extString(report, REPORT_URLS.communicated);

  const allSentences = splitSentences(fullText);
  const impSentences = splitSentences(impression);

  const actionTriggers = [];
  const abnormalTriggers = [];

  if (criticalFlag) {
    actionTriggers.push({ tag: 'report_critical_extension', sentence: criticalComm || impression || 'Flagged critical on report' });
  }

  for (const s of allSentences) {
    for (const p of COMMUNICATION_PATTERNS) {
      if (p.re.test(s)) actionTriggers.push({ tag: p.tag, sentence: s });
    }
    for (const p of EXPLICIT_ACTION_PATTERNS) {
      const m = p.re.exec(s);
      if (m && !isNegated(s, m.index)) {
        // Avoid false positive on "no follow-up recommended" or "not recommended"
        if (/\bno\s+(?:further\s+)?(?:follow-?up|ct|imaging|workup)\s+(?:is\s+)?(?:needed|required|necessary|recommended)\b/i.test(s)) continue;
        actionTriggers.push({ tag: p.tag, sentence: s });
      }
    }
    for (const p of CRITICAL_FINDING_PATTERNS) {
      const m = p.re.exec(s);
      if (m && !isNegated(s, m.index)) {
        // A stable/unchanged chronic small pneumothorax with chest tube in place still merits attention unless explicitly resolved,
        // while "chronic tiny calcified nodule" shouldn't hit suspicious_mass_or_nodule (already gated by 'suspicious'/'concern for').
        if (!/\b(?:resolved|no\s+longer\s+present|cleared)\b/i.test(s)) {
          actionTriggers.push({ tag: p.tag, sentence: s });
        }
      }
    }
  }

  // Deduplicate action triggers by sentence+tag
  const seenAction = new Set();
  const uniqActions = actionTriggers.filter((x) => {
    const k = `${x.tag}|${x.sentence}`;
    if (seenAction.has(k)) return false;
    seenAction.add(k);
    return true;
  });

  // Check abnormal findings (focusing on impression first, then findings/full text)
  const checkPool = impSentences.length ? [...impSentences, ...splitSentences(findings)] : allSentences;
  for (const s of checkPool) {
    // Skip pure indication/comparison header lines
    if (/^(?:INDICATION|CLINICAL\s+HISTORY|HISTORY|REASON|TECHNIQUE|COMPARISON|EXAMINATION)\s*:/i.test(s)) continue;
    for (const re of ABNORMAL_FINDING_PATTERNS) {
      const m = re.exec(s);
      if (m && !isNegated(s, m.index)) {
        abnormalTriggers.push({ match: m[0], stable_or_known: isStableOrKnownOnly(s), sentence: s });
        break;
      }
    }
  }

  // Determine class
  let triageClass = 'normal';
  let rationale = '';
  if (uniqActions.length > 0) {
    triageClass = 'needs-action';
    rationale = `Flagged by ${[...new Set(uniqActions.map((x) => x.tag))].join(', ')}`;
  } else if (abnormalTriggers.length > 0) {
    triageClass = 'abnormal';
    const hasStable = abnormalTriggers.some((x) => x.stable_or_known);
    rationale = hasStable
      ? 'Documented abnormal finding(s), including chronic/stable/unchanged findings without urgent action flag'
      : 'Documented non-urgent abnormality without explicit urgent communication or action flag';
  } else {
    const explicitNormal = allSentences.some((s) => NORMAL_PHRASES.some((re) => re.test(s)));
    triageClass = 'normal';
    rationale = explicitNormal
      ? 'Explicitly documented normal / no acute cardiopulmonary abnormality'
      : 'No abnormalities or action flags detected in report text';
  }

  return {
    accession: study?.accession || null,
    study_id: study?.id || null,
    study_ref: study?.id ? `ImagingStudy/${study.id}` : null,
    report_id: report.id,
    report_ref: `DiagnosticReport/${report.id}`,
    report_status: report.status,
    mrn: study?.patient?.mrn || null,
    patient_id: study?.patient?.id || null,
    modality: study?.modality || null,
    body_part: study?.bodyPart || null,
    study_date: study?.started || report.effectiveDateTime || report.issued || null,
    class: triageClass,
    rationale,
    action_triggers: uniqActions.slice(0, 6),
    abnormal_evidence: abnormalTriggers.slice(0, 4).map((x) => x.sentence),
    impression: impression.slice(0, 600),
    full_text_length: fullText.length,
    full_text: fullText,
  };
}

const _rawTools = [
  {
    name: 'crossapp_radiology_triage_batch',
    description:
      'Batch-triage radiology reports across multiple patients (by MRN list, MRN range, or all hospital patients), bypassing the PACS 10-per-modality cap and global 2000-row FHIR truncation. Decodes base64 DiagnosticReport.presentedForm + structured extensions, explicitly separates unread/unreported studies (missing_report: true) from reported studies, classifies each report as normal | abnormal | needs-action with verbatim evidence sentences and provenance IDs, and returns needs_action accessions.',
    inputSchema: {
      type: 'object',
      properties: {
        mrns: { type: 'array', items: { type: 'string' }, description: 'List of patient MRNs to triage (e.g., ["N931639", ...]).' },
        mrn_from: { type: 'string', description: 'Optional inclusive start MRN for range queries.' },
        mrn_to: { type: 'string', description: 'Optional inclusive end MRN for range queries.' },
        modality: { type: 'string', description: 'Optional modality filter: XR (matches DX/CR/XR), CT, MR, US, NM, or exact DICOM code (e.g., DX). Omit for all.' },
        body_part_contains: { type: 'string', description: 'Optional case-insensitive substring filter on bodyPart or study description (e.g., "CHEST").' },
        include_full_text: { type: 'boolean', description: 'Include full decoded report narrative for each report (default: false; impression and evidence snippets are always included).' },
        role: { type: 'string', description: 'Role header for reading PACS/FHIR (default: "radiologist").' },
      },
    },
    run: async (args, h) => {
      const role = args.role || 'radiologist';
      const { patients } = await listPatients(h, {
        mrns: args.mrns,
        mrn_from: args.mrn_from,
        mrn_to: args.mrn_to,
        role,
      });
      const patById = new Map(patients.map((p) => [p.id, p]));
      const wantPatientIds = new Set(patients.map((p) => p.id));

      // Fetch full PACS worklist (?queue=all&all=1 bypasses the 10-per-modality UI truncation)
      const wl = await h.api('/api/pacs/worklist?queue=all&all=1', { role });
      const modArg = args.modality ? String(args.modality).trim().toUpperCase() : null;
      const bpSub = args.body_part_contains ? String(args.body_part_contains).trim().toLowerCase() : null;

      const matchedStudies = (wl.rows || []).filter((r) => {
        if (!r.patient?.id || !wantPatientIds.has(r.patient.id)) return false;
        if (modArg && modArg !== 'ALL') {
          const fam = MODALITY_FAMILIES[modArg];
          if (fam ? !fam.has(r.modality) : r.modality !== modArg) return false;
        }
        if (bpSub) {
          const hay = `${r.bodyPart || ''} ${r.description || ''}`.toLowerCase();
          if (!hay.includes(bpSub)) return false;
        }
        return true;
      });

      const studyById = new Map(matchedStudies.map((s) => [s.id, s]));

      // Fetch DiagnosticReports per-patient (immune to global 2000-row cap)
      const uniquePatientIds = [...new Set(matchedStudies.map((s) => s.patient.id))];
      const reportsPerPatient = await mapWithConcurrency(uniquePatientIds, 8, async (pid) => {
        const b = await h.fhir(`DiagnosticReport?patient=${encodeURIComponent(pid)}&_count=2000`, { role });
        return (b.entry || []).map((e) => e.resource);
      });
      const allReports = reportsPerPatient.flat();

      // Index primary reports (and addenda) by ImagingStudy ID
      const reportsByStudyId = new Map();
      const addendaByParentId = new Map();
      for (const rep of allReports) {
        const parentRef = extString(rep, REPORT_URLS.addendumOf);
        if (parentRef) {
          const pid = parentRef.split('/')[1];
          if (!addendaByParentId.has(pid)) addendaByParentId.set(pid, []);
          addendaByParentId.get(pid).push(rep);
          continue;
        }
        for (const isRef of rep.imagingStudy || []) {
          const sid = isRef.reference?.split('/')[1];
          if (sid && studyById.has(sid)) {
            if (!reportsByStudyId.has(sid)) reportsByStudyId.set(sid, []);
            reportsByStudyId.get(sid).push(rep);
          }
        }
      }

      const triaged = [];
      const unreported = [];

      for (const study of matchedStudies) {
        const reps = reportsByStudyId.get(study.id) || [];
        if (!reps.length) {
          unreported.push({
            accession: study.accession || null,
            study_id: study.id,
            study_ref: `ImagingStudy/${study.id}`,
            mrn: study.patient?.mrn || patById.get(study.patient?.id)?.mrn || null,
            modality: study.modality,
            body_part: study.bodyPart,
            description: study.description,
            started: study.started,
            status: study.status,
            missing_report: true,
          });
          continue;
        }
        // Pick most authoritative report (signed preferred, else newest)
        const signed = reps.filter((r) => ['final', 'amended', 'corrected', 'appended'].includes(r.status));
        const primary = (signed.length ? signed : reps).sort((a, b) => String(b.issued || b.effectiveDateTime || '').localeCompare(String(a.issued || a.effectiveDateTime || '')))[0];
        const res = classifyReport(primary, study);
        const addenda = addendaByParentId.get(primary.id) || [];
        if (addenda.length) {
          res.addenda_count = addenda.length;
          res.addenda_refs = addenda.map((a) => `DiagnosticReport/${a.id}`);
        }
        if (!args.include_full_text) delete res.full_text;
        triaged.push(res);
      }

      triaged.sort((a, b) => String(a.mrn || '').localeCompare(String(b.mrn || '')) || String(a.accession || '').localeCompare(String(b.accession || '')));
      unreported.sort((a, b) => String(a.mrn || '').localeCompare(String(b.mrn || '')) || String(a.accession || '').localeCompare(String(b.accession || '')));

      const counts = { normal: 0, abnormal: 0, 'needs-action': 0 };
      for (const r of triaged) counts[r.class] = (counts[r.class] || 0) + 1;

      const requestedMrns = Array.isArray(args.mrns) ? args.mrns.map((m) => String(m).trim().toUpperCase()) : [];
      const foundMrnSet = new Set(patients.map((p) => (p.mrn || '').toUpperCase()));
      const missingPatients = requestedMrns.filter((m) => !foundMrnSet.has(m));

      return {
        branch: h.branch,
        patients_matched: patients.length,
        missing_requested_mrns: missingPatients,
        studies_matched: matchedStudies.length,
        reported_count: triaged.length,
        unreported_count: unreported.length,
        triage_counts: counts,
        needs_action: triaged.filter((r) => r.class === 'needs-action').map((r) => r.accession).filter(Boolean),
        reports: triaged,
        unreported_studies: unreported,
      };
    },
  },
];


const _KEEP_MAP = {"crossapp_radiology_triage_batch": "imaging_triage_batch"};
export const tools = (_rawTools || [])
  .filter((t) => Object.prototype.hasOwnProperty.call(_KEEP_MAP, t.name))
  .map((t) => ({ ...t, name: _KEEP_MAP[t.name] }));
