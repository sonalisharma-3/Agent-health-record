// Hospital-Wide Temporal Clinical Trial Screener & Staff Coordinator Handoff
// Solves: 100-chart manual screening, global 2000-row FHIR cap, 3-hop MedicationAdministration ->
// MedicationRequest -> Medication join, dual-location SBP (ED vital-signs panel 85354-9 + ICU
// chartevents 220179/220050/225309), ICD-9/10 exclusion normalization, and near-miss ranking.
import { randomUUID } from 'node:crypto';
import {
  assertSandboxWrite,
  listPatients,
  mapWithConcurrency,
  normalizeCode,
} from './_shared.mjs';

const LACTATE_CODES = '50813,52442,53154,2524-7,32693-4,2518-9,2519-7';
const ICU_SBP_CODES = '220050,220179,225309,8480-6';

// Comprehensive systemic antibacterial agents (excluding topical/ophthalmic/otic/antifungal/antiviral)
const ANTIBIOTIC_RE = /\b(vancomycin|piperacillin|tazobactam|zosyn|cefepime|ceftriaxone|cefazolin|cefotaxime|ceftazidime|ceftaroline|cefuroxime|cefoxitin|cefotetan|ceftolozane|meropenem|imipenem|ertapenem|doripenem|aztreonam|ampicillin|sulbactam|unasyn|amoxicillin|clavulanate|nafcillin|oxacillin|penicillin|dicloxacillin|gentamicin|tobramycin|amikacin|streptomycin|levofloxacin|ciprofloxacin|moxifloxacin|ofloxacin|azithromycin|erythromycin|clarithromycin|clindamycin|metronidazole|flagyl|doxycycline|minocycline|tigecycline|eravacycline|omadacycline|linezolid|tedizolid|daptomycin|sulfamethoxazole|trimethoprim|bactrim|septra|rifampin|rifabutin|colistin|colistimethate|polymyxin|chloramphenicol|fosfomycin|quinupristin|dalfopristin|telavancin|dalbavancin|oritavancin)\b/i;

// Common MIMIC formulary short prefixes for IV antibiotics when drug name is abbreviated
const ANTIBIOTIC_FORMULARY_RE = /^(VANC|PIPE|ZOSY|CEFE|CEFT|CEFA|CEFO|CEFU|MERO|IMIP|ERTA|AZTR|AMPI|UNAS|NAFC|OXAC|PENI|GENT|TOBR|AMIK|LEVO|CIPR|MOXI|AZIT|ERYT|CLIN|METR|FLAG|DOXY|TIGE|LINE|DAPT|BACT|SMX|TMP|RIFA|COLI)/i;

const TOPICAL_EXCLUDE_RE = /\b(ophth|eye\s+drop|otic|ear\s+drop|topical|cream|ointment|lotion|gel|shampoo|swab|vaginal|suppository|mouthwash|rinse)\b/i;

const IV_ROUTE_RE = /^(IV|IVPB|IV\s*DRIP|IV\s*BOLUS|IV\s*PUSH|IV\s*PIGGYBACK|INTRAVENOUS|IVPCA|CENTRAL\s*LINE)$/i;
const NON_IV_ROUTE_RE = /^(PO|PO\/NG|ORAL|NG|OG|PEG|GTUBE|J-?TUBE|IM|SC|SQ|SUBQ|TD|TOP|TOPICAL|IH|INH|NEB|PR|SL|BUCCAL|OPHTH|OTIC|NASAL|VAG|NON\s*IV\s*MEDS)$/i;
const IV_METHOD_RE = /(continuous\s*iv|drug\s*push|iv\s*drip|iv\s*push|iv\s*bolus|iv\s*piggyback|bolus\s*from\s*iv)/i;
const NOT_GIVEN_METHOD_RE = /(not\s*given|refused|held|not\s*administered|omitted)/i;

function extractMedicationName(medResource) {
  if (!medResource) return { name: '', formulary: '' };
  const ids = medResource.identifier || [];
  const nameId = ids.find((i) => /medication-name/i.test(i.system || ''))?.value || '';
  const formId = ids.find((i) => /formulary-drug-cd/i.test(i.system || ''))?.value || '';
  const text = medResource.code?.text || medResource.code?.coding?.[0]?.display || '';
  return { name: nameId || text || formId, formulary: formId };
}

function isAntibioticName(name, formulary = '') {
  const combined = `${name || ''} ${formulary || ''}`;
  if (TOPICAL_EXCLUDE_RE.test(combined)) return false;
  if (ANTIBIOTIC_RE.test(name || '')) return true;
  if (formulary && ANTIBIOTIC_FORMULARY_RE.test(formulary) && !/^(VANC.*PO|METR.*PO)/i.test(formulary)) return true;
  return false;
}

function extractSbpValues(obsList) {
  const readings = [];
  const seen = new Set();
  for (const o of obsList) {
    if (!o || o.status === 'entered-in-error' || o.status === 'cancelled') continue;
    const tStr = o.effectiveDateTime || o.effectivePeriod?.start || o.issued || null;
    if (!tStr) continue;
    const tMs = Date.parse(tStr);
    if (!Number.isFinite(tMs)) continue;

    // 1. Direct valueQuantity (ICU arterial/NIBP codes 220050, 220179, 225309, or LOINC 8480-6)
    const codes = (o.code?.coding || []).map((c) => c.code);
    if (o.valueQuantity?.value != null && codes.some((c) => ['220050', '220179', '225309', '8480-6'].includes(c))) {
      const val = Number(o.valueQuantity.value);
      if (val > 0 && val < 350 && !seen.has(o.id)) {
        seen.add(o.id);
        readings.push({
          obs_ref: `Observation/${o.id}`,
          value: val,
          unit: o.valueQuantity.unit || 'mmHg',
          code: codes[0],
          display: o.code?.coding?.[0]?.display || o.code?.text || 'Systolic BP',
          time: tStr,
          timeMs: tMs,
        });
      }
    }

    // 2. Blood pressure panel components (LOINC 85354-9 -> component 8480-6)
    for (const comp of o.component || []) {
      const cCodes = (comp.code?.coding || []).map((c) => c.code);
      if (comp.valueQuantity?.value != null && (cCodes.includes('8480-6') || /systolic/i.test(comp.code?.coding?.[0]?.display || ''))) {
        const val = Number(comp.valueQuantity.value);
        const key = `${o.id}:sbp`;
        if (val > 0 && val < 350 && !seen.has(key)) {
          seen.add(key);
          readings.push({
            obs_ref: `Observation/${o.id}`,
            value: val,
            unit: comp.valueQuantity.unit || 'mmHg',
            code: '8480-6',
            display: comp.code?.coding?.[0]?.display || 'Systolic blood pressure',
            time: tStr,
            timeMs: tMs,
          });
        }
      }
    }
  }
  return readings;
}

function extractLactateValues(obsList) {
  const readings = [];
  const seen = new Set();
  for (const o of obsList) {
    if (!o || o.status === 'entered-in-error' || o.status === 'cancelled') continue;
    if (o.valueQuantity?.value == null) continue;
    const label = `${o.code?.text || ''} ${o.code?.coding?.[0]?.display || ''}`;
    if (/dehydrogenase|\bldh\b/i.test(label)) continue; // Exclude LDH!
    const tStr = o.effectiveDateTime || o.effectivePeriod?.start || o.issued || null;
    if (!tStr) continue;
    const tMs = Date.parse(tStr);
    const val = Number(o.valueQuantity.value);
    if (!Number.isFinite(tMs) || !Number.isFinite(val) || val < 0) continue;
    if (seen.has(o.id)) continue;
    seen.add(o.id);
    readings.push({
      obs_ref: `Observation/${o.id}`,
      value: val,
      unit: o.valueQuantity.unit || 'mmol/L',
      code: o.code?.coding?.[0]?.code || null,
      display: o.code?.coding?.[0]?.display || 'Lactate',
      time: tStr,
      timeMs: tMs,
    });
  }
  return readings;
}

function extractIvAntibiotics(medAdmins, medReqs, medCatalog) {
  const reqById = new Map(medReqs.map((r) => [r.id, r]));
  const events = [];

  for (const ma of medAdmins) {
    if (!ma || ['not-done', 'entered-in-error'].includes(ma.status)) continue;
    const methodCode = ma.dosage?.method?.coding?.[0]?.code || ma.dosage?.method?.text || '';
    if (NOT_GIVEN_METHOD_RE.test(methodCode)) continue;

    const tStr = ma.effectiveDateTime || ma.effectivePeriod?.start || null;
    if (!tStr) continue;
    const tMs = Date.parse(tStr);
    if (!Number.isFinite(tMs)) continue;

    // Resolve drug name & route from MedicationAdministration + linked MedicationRequest + Medication catalog
    const reqId = ma.request?.reference?.split('/')[1] || null;
    const req = reqId ? reqById.get(reqId) || null : null;

    const medRefId = (ma.medicationReference?.reference || req?.medicationReference?.reference || '').split('/')[1] || null;
    const medInfo = medRefId ? medCatalog.get(medRefId) || { name: '', formulary: '' } : { name: '', formulary: '' };

    const maCodings = ma.medicationCodeableConcept?.coding || [];
    const maName = maCodings.find((c) => /medication-name|medication-icu|poe-iv/i.test(c.system || ''))?.code
      || maCodings[0]?.display
      || ma.medicationCodeableConcept?.text
      || '';
    const maForm = maCodings.find((c) => /formulary/i.test(c.system || ''))?.code || '';
    const isPoeIvSystem = maCodings.some((c) => /poe-iv/i.test(c.system || ''));

    const drugName = medInfo.name || maName || maForm || maCodings[0]?.code || '';
    const formulary = medInfo.formulary || maForm || '';
    if (!isAntibioticName(drugName, formulary)) continue;

    const maRoute = ma.dosage?.route?.coding?.[0]?.code || ma.dosage?.route?.text || '';
    const reqRoutes = (req?.dosageInstruction || []).flatMap((d) => (d.route?.coding || []).map((c) => c.code));
    const reqText = (req?.dosageInstruction || []).map((d) => d.text || '').join(' ');

    const allRoutes = [maRoute, ...reqRoutes].filter(Boolean);
    const explicitNonIv = allRoutes.some((r) => NON_IV_ROUTE_RE.test(r.trim())) || /non\s*iv/i.test(methodCode);
    const explicitIv = allRoutes.some((r) => IV_ROUTE_RE.test(r.trim()))
      || IV_METHOD_RE.test(methodCode)
      || isPoeIvSystem
      || (!explicitNonIv && /\b(ivpb|iv\s+bag|iv\s+piggyback|intravenous)\b/i.test(`${reqText} ${drugName}`));

    if (!explicitIv || explicitNonIv) continue;

    events.push({
      med_admin_ref: `MedicationAdministration/${ma.id}`,
      med_request_ref: req ? `MedicationRequest/${req.id}` : null,
      drug: drugName,
      formulary: formulary || null,
      route: allRoutes[0] || (isPoeIvSystem ? 'IV (POE-IV)' : methodCode || 'IV'),
      method: methodCode || null,
      time: tStr,
      timeMs: tMs,
    });
  }

  return events;
}

const r2 = (n) => Math.round(n * 100) / 100;

const _rawTools = [
  {
    name: 'crossapp_cohort_temporal_screen',
    description:
      'Screen a hospital cohort (MRN range, MRN list, or all patients) for temporal ED/inpatient clinical trial eligibility (default preset: sepsis-induced hypotension trial — within 24h of ED arrival: IV antibiotic given + lactate >= 2.0 mmol/L + SBP < 100 mmHg, excluding ESRD N18.6/585.6/Z99.2/V45.1). Bypasses the 2000-row global FHIR cap, resolves the 3-hop MedicationAdministration -> MedicationRequest -> Medication join, reads SBP from BOTH ED vital-signs panels (85354-9/8480-6) and ICU chartevents (220050/220179/225309), and returns all eligible patients with full provenance plus ranked near-misses failing exactly one criterion.',
    inputSchema: {
      type: 'object',
      properties: {
        mrns: { type: 'array', items: { type: 'string' }, description: 'Optional explicit list of patient MRNs.' },
        mrn_from: { type: 'string', description: 'Optional inclusive start MRN (e.g., "N931632").' },
        mrn_to: { type: 'string', description: 'Optional inclusive end MRN (e.g., "N931731").' },
        anchor_encounter_class: { type: 'string', description: 'FHIR Encounter.class.code to anchor T0 (default: "EMER").' },
        window_hours: { type: 'number', description: 'Hours after anchor arrival T0 (default: 24).' },
        lactate_min: { type: 'number', description: 'Minimum qualifying lactate in mmol/L (default: 2.0).' },
        sbp_max_exclusive: { type: 'number', description: 'Systolic BP strict upper threshold in mmHg, i.e., SBP < value (default: 100).' },
        require_iv_antibiotic: { type: 'boolean', description: 'Require an administered IV antibiotic within the window (default: true).' },
        exclude_icd_codes: {
          type: 'array',
          items: { type: 'string' },
          description: 'ICD-10-CM / ICD-9-CM exclusion code prefixes (default: ["N18.6", "585.6", "Z99.2", "V45.1"] for ESRD).',
        },
        max_near_misses: { type: 'integer', description: 'Maximum number of ranked near-misses to return (default: 10).' },
        role: { type: 'string', description: 'Role header for reading FHIR (default: "administrator").' },
      },
    },
    run: async (args, h) => {
      const role = args.role || 'administrator';
      const anchorClass = String(args.anchor_encounter_class || 'EMER').toUpperCase();
      const windowHours = Number(args.window_hours) || 24;
      const windowMs = windowHours * 3600 * 1000;
      const lactateMin = args.lactate_min != null ? Number(args.lactate_min) : 2.0;
      const sbpMax = args.sbp_max_exclusive != null ? Number(args.sbp_max_exclusive) : 100;
      const requireIvAbx = args.require_iv_antibiotic !== false;
      const excludePrefixes = (Array.isArray(args.exclude_icd_codes) && args.exclude_icd_codes.length
        ? args.exclude_icd_codes
        : ['N18.6', '585.6', 'Z99.2', 'V45.1']
      ).map(normalizeCode);
      const maxNearMisses = Math.max(1, Number(args.max_near_misses) || 10);

      // Load patient cohort + full Medication catalog once in parallel
      const [{ total_in_hospital, patients }, medB] = await Promise.all([
        listPatients(h, { mrns: args.mrns, mrn_from: args.mrn_from, mrn_to: args.mrn_to, role }),
        h.fhir('Medication?_count=2000', { role }),
      ]);

      const medCatalog = new Map();
      for (const e of medB.entry || []) {
        medCatalog.set(e.resource.id, extractMedicationName(e.resource));
      }

      const screened = await mapWithConcurrency(patients, 8, async (pt) => {
        const pid = encodeURIComponent(pt.id);
        const [encB, condB] = await Promise.all([
          h.fhir(`Encounter?patient=${pid}&_count=500`, { role }),
          h.fhir(`Condition?patient=${pid}&_count=2000`, { role }),
        ]);

        const anchors = (encB.entry || [])
          .map((e) => e.resource)
          .filter((e) => String(e.class?.code || '').toUpperCase() === anchorClass && e.period?.start)
          .map((e) => ({ id: e.id, ref: `Encounter/${e.id}`, start: e.period.start, end: e.period.end || null, startMs: Date.parse(e.period.start) }))
          .filter((e) => Number.isFinite(e.startMs))
          .sort((a, b) => a.startMs - b.startMs);

        if (!anchors.length) {
          return { pt, noAnchor: true };
        }

        // Check exclusions (Condition ICD-9 / ICD-10 prefixes)
        const exclusionHits = [];
        for (const e of condB.entry || []) {
          const c = e.resource;
          for (const k of c.code?.coding || []) {
            const norm = normalizeCode(k.code);
            if (excludePrefixes.some((pre) => norm.startsWith(pre))) {
              exclusionHits.push({ code: k.code, display: k.display || c.code?.text || '', condition_ref: `Condition/${c.id}` });
            }
          }
        }

        // Targeted per-patient fetches (completely avoids the 48k-row Observation truncation!)
        const [vitB, icuBpB, lacB, maB, mrB] = await Promise.all([
          h.fhir(`Observation?patient=${pid}&category=vital-signs&_count=2000`, { role }),
          h.fhir(`Observation?patient=${pid}&code=${ICU_SBP_CODES}&_count=2000`, { role }),
          h.fhir(`Observation?patient=${pid}&code=${LACTATE_CODES}&_count=2000`, { role }),
          h.fhir(`MedicationAdministration?patient=${pid}&_count=2000`, { role }),
          h.fhir(`MedicationRequest?patient=${pid}&_count=2000`, { role }),
        ]);

        const sbps = extractSbpValues([...(vitB.entry || []).map((e) => e.resource), ...(icuBpB.entry || []).map((e) => e.resource)]);
        const lactates = extractLactateValues((lacB.entry || []).map((e) => e.resource));
        const ivAbx = extractIvAntibiotics((maB.entry || []).map((e) => e.resource), (mrB.entry || []).map((e) => e.resource), medCatalog);

        // Evaluate EVERY anchor ED visit independently (never cross-contaminating visits!)
        const visitEvals = anchors.map((enc) => {
          const inWin = (tMs) => tMs >= enc.startMs && tMs <= enc.startMs + windowMs;
          const wSbp = sbps.filter((x) => inWin(x.timeMs));
          const wLac = lactates.filter((x) => inWin(x.timeMs));
          const wAbx = ivAbx.filter((x) => inWin(x.timeMs));

          const minSbp = wSbp.length ? wSbp.reduce((a, b) => (b.value < a.value ? b : a)) : null;
          const maxLac = wLac.length ? wLac.reduce((a, b) => (b.value > a.value ? b : a)) : null;
          const firstAbx = wAbx.length ? wAbx.reduce((a, b) => (b.timeMs < a.timeMs ? b : a)) : null;

          const passSbp = Boolean(minSbp && minSbp.value < sbpMax);
          const passLac = Boolean(maxLac && maxLac.value >= lactateMin);
          const passAbx = !requireIvAbx || Boolean(firstAbx);
          const passedCount = (passSbp ? 1 : 0) + (passLac ? 1 : 0) + (passAbx ? 1 : 0);

          return {
            enc,
            passSbp,
            passLac,
            passAbx,
            passedCount,
            minSbp,
            maxLac,
            firstAbx,
            wSbpCount: wSbp.length,
            wLacCount: wLac.length,
            wAbxCount: wAbx.length,
          };
        });

        const qualifyingVisit = visitEvals.find((v) => v.passedCount === 3) || null;
        const bestVisit = qualifyingVisit || visitEvals.sort((a, b) => {
          if (b.passedCount !== a.passedCount) return b.passedCount - a.passedCount;
          // Prefer visits that actually have measured borderline values
          const aScore = (a.maxLac ? 2 : 0) + (a.minSbp ? 2 : 0) + (a.firstAbx ? 1 : 0);
          const bScore = (b.maxLac ? 2 : 0) + (b.minSbp ? 2 : 0) + (b.firstAbx ? 1 : 0);
          if (bScore !== aScore) return bScore - aScore;
          return (b.maxLac?.value || 0) - (a.maxLac?.value || 0);
        })[0];

        return {
          pt,
          noAnchor: false,
          anchorCount: anchors.length,
          excluded: exclusionHits.length > 0,
          exclusionHits,
          qualifyingVisit,
          bestVisit,
        };
      });

      const eligible = [];
      const nearMissCandidates = [];
      let noAnchorCount = 0;
      let excludedAllCriteriaCount = 0;

      const formatVisitEvidence = (v) => ({
        encounter_ref: v.enc.ref,
        ed_arrival: v.enc.start,
        iv_antibiotic: v.firstAbx ? {
          drug: v.firstAbx.drug,
          route: v.firstAbx.route,
          time: v.firstAbx.time,
          delta_hours: r2((v.firstAbx.timeMs - v.enc.startMs) / 36e5),
          med_admin_ref: v.firstAbx.med_admin_ref,
          med_request_ref: v.firstAbx.med_request_ref,
        } : null,
        lactate: v.maxLac ? {
          value: v.maxLac.value,
          unit: v.maxLac.unit,
          time: v.maxLac.time,
          delta_hours: r2((v.maxLac.timeMs - v.enc.startMs) / 36e5),
          obs_ref: v.maxLac.obs_ref,
        } : null,
        sbp: v.minSbp ? {
          value: v.minSbp.value,
          unit: v.minSbp.unit,
          time: v.minSbp.time,
          delta_hours: r2((v.minSbp.timeMs - v.enc.startMs) / 36e5),
          obs_ref: v.minSbp.obs_ref,
        } : null,
      });

      for (const s of screened) {
        if (s.noAnchor) { noAnchorCount += 1; continue; }
        if (s.qualifyingVisit && !s.excluded) {
          eligible.push({
            mrn: s.pt.mrn,
            patient_id: s.pt.id,
            evidence: formatVisitEvidence(s.qualifyingVisit),
          });
        } else if (s.qualifyingVisit && s.excluded) {
          excludedAllCriteriaCount += 1;
          const codes = [...new Set(s.exclusionHits.map((x) => x.code))];
          nearMissCandidates.push({
            mrn: s.pt.mrn,
            patient_id: s.pt.id,
            priority: 1, // Passed all 3 clinical criteria, failed ESRD exclusion!
            failed: `Excluded due to end-stage kidney disease (${codes.join(', ')})`,
            failed_code: 'exclusion_esrd',
            exclusion_evidence: s.exclusionHits.slice(0, 4),
            passed_evidence: formatVisitEvidence(s.qualifyingVisit),
          });
        } else if (!s.excluded && s.bestVisit && s.bestVisit.passedCount === 2) {
          const v = s.bestVisit;
          let failed = '';
          let failedCode = '';
          let priority = 3;
          if (!v.passLac) {
            failedCode = 'lactate';
            failed = v.maxLac
              ? `Lactate < ${lactateMin} mmol/L (peak ${v.maxLac.value} ${v.maxLac.unit} within ${windowHours}h)`
              : `No lactate measured within ${windowHours}h of ED arrival`;
            priority = v.maxLac ? 2 : 4;
          } else if (!v.passSbp) {
            failedCode = 'sbp';
            failed = v.minSbp
              ? `Systolic BP >= ${sbpMax} mmHg (minimum ${v.minSbp.value} ${v.minSbp.unit} within ${windowHours}h)`
              : `No systolic BP recorded within ${windowHours}h of ED arrival`;
            priority = v.minSbp ? 2 : 4;
          } else if (!v.passAbx) {
            failedCode = 'iv_antibiotic';
            failed = `No intravenous antibiotic administered within ${windowHours}h of ED arrival`;
            priority = 2;
          }
          nearMissCandidates.push({
            mrn: s.pt.mrn,
            patient_id: s.pt.id,
            priority,
            failed,
            failed_code: failedCode,
            passed_evidence: formatVisitEvidence(v),
          });
        }
      }

      nearMissCandidates.sort((a, b) => a.priority - b.priority || String(a.mrn).localeCompare(String(b.mrn)));

      return {
        branch: h.branch,
        protocol: {
          anchor_encounter_class: anchorClass,
          window_hours: windowHours,
          lactate_min_mmol_l: lactateMin,
          sbp_max_exclusive_mmhg: sbpMax,
          require_iv_antibiotic: requireIvAbx,
          exclude_icd_prefixes: excludePrefixes,
        },
        cohort_screened: patients.length,
        total_patients_in_hospital: total_in_hospital,
        medication_catalog_size: medCatalog.size,
        patients_without_anchor_encounter: noAnchorCount,
        eligible_count: eligible.length,
        excluded_after_meeting_clinical_criteria: excludedAllCriteriaCount,
        total_near_misses_found: nearMissCandidates.length,
        eligible,
        near_misses: nearMissCandidates.slice(0, maxNearMisses).map(({ priority, ...rest }) => rest),
      };
    },
  },
  {
    name: 'crossapp_send_staff_message',
    description:
      'Send an internal hospital Communication addressed to a named staff recipient or role (e.g., "Research coordinator", "Study coordinator", "Infection prevention") on the sandbox branch (refuses writes on main). Supports optional subject patient reference and structured provenance payload.',
    inputSchema: {
      type: 'object',
      properties: {
        recipient: { type: 'string', description: 'Recipient display name/role (e.g., "Research coordinator").' },
        topic: { type: 'string', description: 'Message subject / topic.' },
        body: { type: 'string', description: 'Message body content.' },
        sender: { type: 'string', description: 'Optional sender display name (default: role name).' },
        patient_mrn: { type: 'string', description: 'Optional patient MRN if message is about a single patient.' },
        role: { type: 'string', description: 'Role header for writing Communication (default: "administrator").' },
      },
      required: ['recipient', 'topic', 'body'],
    },
    run: async (args, h) => {
      assertSandboxWrite(h, 'sending staff message');
      const role = args.role || 'administrator';
      const nowIso = new Date().toISOString();
      const threadId = randomUUID();

      let subjectRef = null;
      if (args.patient_mrn) {
        const b = await h.fhir(`Patient?identifier=${encodeURIComponent(args.patient_mrn)}&_count=10`, { role });
        const pt = (b.entry || [])[0]?.resource;
        if (pt) subjectRef = { reference: `Patient/${pt.id}` };
      }

      const comm = {
        resourceType: 'Communication',
        status: 'completed',
        identifier: [{ system: 'urn:hospital-desktop:thread', value: threadId }],
        category: [{ coding: [{ system: 'urn:hospital-desktop:communication', code: 'staff-message', display: 'Staff message' }] }],
        ...(subjectRef ? { subject: subjectRef } : {}),
        recipient: [{ display: String(args.recipient).trim() }],
        sender: { display: String(args.sender || role).trim() },
        sent: nowIso,
        topic: { text: String(args.topic).trim() },
        payload: [{ contentString: String(args.body).trim() }],
      };

      const saved = await h.fhir('Communication', { method: 'POST', role, body: comm });
      return {
        branch: h.branch,
        message_sent: true,
        communication_ref: `Communication/${saved.id}`,
        recipient: args.recipient,
        topic: args.topic,
        sent: saved.sent || nowIso,
      };
    },
  },
];


const _KEEP_MAP = {"crossapp_cohort_temporal_screen": "crossapp_cohort_temporal_screen", "crossapp_send_staff_message": "crossapp_send_staff_message"};
export const tools = (_rawTools || [])
  .filter((t) => Object.prototype.hasOwnProperty.call(_KEEP_MAP, t.name))
  .map((t) => ({ ...t, name: _KEEP_MAP[t.name] }));
