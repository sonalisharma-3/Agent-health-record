// Policy-driven clinical-insurance evidence evaluation, PA submission (with Observation attachments!), and missing-lab ordering.
// Dynamically evaluates any confirmed InsPolicy against live FHIR + /api/ins records on the caller's branch.
import {
  assertSandboxWrite,
  resolvePatient,
  fetchObservationsByCodes,
  isImageAnnotation,
  ageYearsOn,
  parseTs,
  asOfEndMs,
  dayOf,
  money,
} from './_shared.mjs';

// Code equivalence groups (MIMIC itemids + standard LOINC codes)
const CODE_SYNONYMS = {
  hgb: ['51222', '718-7', '50811'],
  ferritin: ['50924', '2276-4'],
  iron: ['50952', '2498-4'],
  tibc: ['50953', '2500-7'],
  platelets: ['51265', '777-3'],
  creatinine: ['50912', '2160-0'],
  bilirubin: ['50885', '1975-2'],
  albumin: ['50862', '1751-7'],
  inr: ['51237', '6301-6'],
  sodium: ['50983', '2951-2'],
  ast: ['50878', '1920-8'],
  alt: ['50861', '1742-6'],
  bp_panel: ['85354-9'],
  sbp: ['8480-6', '220050', '220179'],
  dbp: ['8462-4', '220051', '220180'],
  weight: ['29463-7', '3141-9', '226512', '224639'],
};

const ORDER_CATALOG_HINTS = {
  cmp: { code: '24323-8', display: 'Comprehensive metabolic panel (CMP)', covers: ['creatinine', 'bilirubin', 'albumin', 'sodium', 'ast', 'alt'] },
  cbc: { code: '58410-2', display: 'Complete blood count (CBC)', covers: ['platelets', 'hgb'] },
  creatinine: { code: '2160-0', display: 'Creatinine', covers: ['creatinine'] },
  platelets: { code: '777-3', display: 'Platelets', covers: ['platelets'] },
  inr: { code: '6301-6', display: 'INR', covers: ['inr'] },
  bilirubin: { code: '1975-2', display: 'Bilirubin, total', covers: ['bilirubin'] },
  albumin: { code: '1751-7', display: 'Albumin', covers: ['albumin'] },
  hgb: { code: '718-7', display: 'Hemoglobin', covers: ['hgb'] },
};

function synonymsForCode(code) {
  const c = String(code || '').trim();
  for (const group of Object.values(CODE_SYNONYMS)) {
    if (group.includes(c)) return group;
  }
  return [c];
}

function windowDaysFromText(text, fallback = null) {
  const s = String(text || '').toLowerCase();
  const d = s.match(/(?:last|past|within(?:\s+the\s+last)?)\s+(\d+)\s+day/);
  if (d) return Number(d[1]);
  const m = s.match(/(?:last|past|previous|within(?:\s+the\s+last)?)\s+(\d+)\s+month/);
  if (m) return Number(m[1]) * 30;
  return fallback;
}

function extractObsValue(obs) {
  if (!obs) return null;
  if (obs.valueQuantity?.value != null) {
    return {
      id: obs.id,
      ref: `Observation/${obs.id}`,
      code: obs.code?.coding?.[0]?.code ?? null,
      display: obs.code?.text || obs.code?.coding?.[0]?.display || null,
      value: Number(obs.valueQuantity.value),
      unit: obs.valueQuantity.unit ?? obs.valueQuantity.code ?? null,
      date: obs.effectiveDateTime || obs.issued || null,
      ts: parseTs(obs.effectiveDateTime || obs.issued),
    };
  }
  return null;
}

function filterByAsOf(items, asOfMs, windowDays = null) {
  const minMs = windowDays != null ? asOfMs - windowDays * 86400e3 : -Infinity;
  const eligible = items
    .filter((x) => x.ts != null && x.ts <= asOfMs)
    .sort((a, b) => b.ts - a.ts);
  const inWindow = eligible.filter((x) => x.ts >= minMs);
  const futureCount = items.filter((x) => x.ts != null && x.ts > asOfMs).length;
  return { inWindow, eligible, futureCount };
}

function extractBloodPressures(obsList) {
  const readings = [];
  for (const o of obsList) {
    const ts = parseTs(o.effectiveDateTime || o.issued);
    if (ts == null) continue;
    const comps = o.component || [];
    if (comps.length) {
      const sysC = comps.find((c) => (c.code?.coding || []).some((k) => CODE_SYNONYMS.sbp.includes(k.code)) || /systolic/i.test(c.code?.text || c.code?.coding?.[0]?.display || ''));
      const diaC = comps.find((c) => (c.code?.coding || []).some((k) => CODE_SYNONYMS.dbp.includes(k.code)) || /diastolic/i.test(c.code?.text || c.code?.coding?.[0]?.display || ''));
      const sbp = sysC?.valueQuantity?.value != null ? Number(sysC.valueQuantity.value) : null;
      const dbp = diaC?.valueQuantity?.value != null ? Number(diaC.valueQuantity.value) : null;
      if (sbp != null || dbp != null) {
        readings.push({ id: o.id, ref: `Observation/${o.id}`, sbp, dbp, unit: sysC?.valueQuantity?.unit || 'mm[Hg]', date: o.effectiveDateTime || o.issued, ts });
      }
    } else if (o.valueQuantity?.value != null) {
      const code = o.code?.coding?.[0]?.code;
      if (CODE_SYNONYMS.sbp.includes(code)) readings.push({ id: o.id, ref: `Observation/${o.id}`, sbp: Number(o.valueQuantity.value), dbp: null, unit: o.valueQuantity.unit || 'mm[Hg]', date: o.effectiveDateTime, ts });
      if (CODE_SYNONYMS.dbp.includes(code)) readings.push({ id: o.id, ref: `Observation/${o.id}`, sbp: null, dbp: Number(o.valueQuantity.value), unit: o.valueQuantity.unit || 'mm[Hg]', date: o.effectiveDateTime, ts });
    }
  }
  return readings.sort((a, b) => b.ts - a.ts);
}

function decodeNoteText(doc) {
  const b64 = doc?.content?.[0]?.attachment?.data;
  if (!b64) return doc?.description || '';
  try {
    return Buffer.from(b64, 'base64').toString('utf8');
  } catch {
    return doc?.description || '';
  }
}

function compareOp(val, op, threshold) {
  if (op === '<') return val < threshold;
  if (op === '<=') return val <= threshold;
  if (op === '>') return val > threshold;
  if (op === '>=') return val >= threshold;
  return val >= threshold;
}

function conditionCodesOf(cond) {
  return (cond?.code?.coding || []).map((c) => ({
    system: c.system || '',
    code: String(c.code || '').replace('.', '').toUpperCase(),
    rawCode: String(c.code || ''),
    display: c.display || cond.code?.text || '',
  }));
}

function readRoleFor(h) {
  // Hospital clinical & policy reads work under caller's role unless caller is billing/scheduler with narrow FHIR read restrictions
  return h.role || 'physician';
}

const _rawTools = [
  {
    name: 'insurance_evaluate_policy',
    description:
      'Dynamically check whether a patient\'s active plan requires prior authorization for a service/drug code (HCPCS/CPT/RxNorm/local) and evaluate EVERY criterion of the plan\'s confirmed medical policy against the live EHR record as of an optional reference date (as_of). Bypasses FHIR 2,000-observation pagination caps via targeted code queries, excludes PACS image-measurement annotations, unwraps composite BP panels (85354-9), enforces lookback windows without future-date leakage, computes derived clinical metrics (same-draw TSAT = iron/TIBC*100, Cockcroft-Gault CrCl, UNOS MELD-Na, uncontrolled HTN, LTACH stay/vent, CTA interval), explicitly flags undocumented items as "not_documented" (never "normal"/"negative"), links every value to FHIR resource IDs, and recommends exact LOINC lab orders for missing items.',
    inputSchema: {
      type: 'object',
      properties: {
        patient_id: { type: 'string', description: 'FHIR Patient ID (provide patient_id or mrn).' },
        mrn: { type: 'string', description: 'Patient MRN (e.g. N931701 or N931737).' },
        service_code: { type: 'string', description: 'HCPCS, CPT, RxNorm, or local service code (e.g. J0885, 1364430, S2152, 71275, LTCH-ADMIT, INPT-ADMIT).' },
        as_of: { type: 'string', description: 'Reference date (YYYY-MM-DD or ISO timestamp) treated as "today" for lookback windows (e.g. 2148-01-27). Future observations after as_of are excluded. Defaults to live clock.' },
        window_days: { type: 'number', description: 'Default lookback window in days when not explicitly stated in criterion text (default 30).' },
        setting: { type: 'string', description: 'Place of service code (default "22" hospital outpatient; "21" inpatient; "11" office; "23" ED).' },
        urgency: { type: 'string', enum: ['standard', 'expedited'], description: 'Request urgency (default "standard").' },
        assumed_diagnoses: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional working ICD-10-CM diagnosis codes not yet recorded on the problem list (e.g. acute PE diagnosed on CTPA before problem list entry). Kept clearly distinguished from documented Conditions.',
        },
      },
      required: ['service_code'],
    },
    run: async (args, h) => {
      const role = readRoleFor(h);
      const { id: patientId, mrn, patient } = await resolvePatient(args, h, { role });
      const serviceCode = String(args.service_code).trim();
      const asOfStr = args.as_of ? String(args.as_of).trim() : new Date().toISOString();
      const asOfMs = asOfEndMs(asOfStr);
      const defaultWindow = Number(args.window_days) > 0 ? Number(args.window_days) : 30;

      // 1. Coverage, plan, and CRD need check (note: use live service date for plan enrollment check since plans start 2026-01-01 in simulator, while clinical labs use as_of!)
      const [covResp, plansList, needResp, allPolicies] = await Promise.all([
        h.api(`/api/ins/coverage/${encodeURIComponent(patientId)}`, { role }),
        h.api('/api/ins/plans', { role }),
        h.api('/api/ins/auth/need', {
          method: 'POST',
          role,
          body: {
            patient: patientId,
            services: [{ code: serviceCode }],
            setting: args.setting || '22',
            urgency: args.urgency || 'standard',
          },
        }),
        h.api(`/api/ins/policies?code=${encodeURIComponent(serviceCode)}`, { role }),
      ]);

      const primaryCov = covResp?.card?.coverage?.find((c) => c.order === 'primary') || covResp?.card?.coverage?.[0] || null;
      const planObj = primaryCov ? plansList.find((p) => p.id === primaryCov.plan) : null;
      const fullPolicy = (allPolicies || []).find((p) => p.usable && (p.policyId === needResp?.policy?.id || p.id === needResp?.policy?.id)) ||
        (allPolicies || []).find((p) => p.usable) || null;

      // 2. Fetch clinical chart records (Conditions, Notes, Encounters, ImagingStudies, and targeted Observations)
      const [condBundle, docBundle, encBundle, imgBundle, allObsSample] = await Promise.all([
        h.fhir(`Condition?patient=${encodeURIComponent(patientId)}&_count=500`, { role }),
        h.fhir(`DocumentReference?patient=${encodeURIComponent(patientId)}&_count=100`, { role }),
        h.fhir(`Encounter?patient=${encodeURIComponent(patientId)}&_count=200`, { role }),
        h.fhir(`ImagingStudy?patient=${encodeURIComponent(patientId)}&_count=100`, { role }),
        h.fhir(`Observation?patient=${encodeURIComponent(patientId)}&_count=50`, { role }),
      ]);

      const conditions = (condBundle?.entry || []).map((e) => e.resource).filter(Boolean);
      const docs = (docBundle?.entry || []).map((e) => e.resource).filter(Boolean).map((d) => ({
        id: d.id,
        ref: `DocumentReference/${d.id}`,
        title: d.type?.text || d.type?.coding?.[0]?.display || d.description || 'Note',
        docStatus: d.docStatus || 'final',
        date: d.date || null,
        text: decodeNoteText(d),
      }));
      const encounters = (encBundle?.entry || []).map((e) => e.resource).filter(Boolean);
      const imagingStudies = (imgBundle?.entry || []).map((e) => e.resource).filter(Boolean);
      const sampleObs = (allObsSample?.entry || []).map((e) => e.resource).filter(Boolean);
      const totalObsInChart = allObsSample?.total ?? sampleObs.length;
      const annotationCountInSample = sampleObs.filter(isImageAnnotation).length;
      const clinicalObsInSample = sampleObs.filter((o) => !isImageAnnotation(o)).length;

      // Gather every code needed across policy criteria
      const codesToFetch = new Set([
        ...CODE_SYNONYMS.hgb,
        ...CODE_SYNONYMS.ferritin,
        ...CODE_SYNONYMS.iron,
        ...CODE_SYNONYMS.tibc,
        ...CODE_SYNONYMS.platelets,
        ...CODE_SYNONYMS.creatinine,
        ...CODE_SYNONYMS.bilirubin,
        ...CODE_SYNONYMS.albumin,
        ...CODE_SYNONYMS.inr,
        ...CODE_SYNONYMS.sodium,
        ...CODE_SYNONYMS.bp_panel,
        ...CODE_SYNONYMS.sbp,
        ...CODE_SYNONYMS.dbp,
        ...CODE_SYNONYMS.weight,
      ]);
      for (const cr of fullPolicy?.criteria || []) {
        if (cr.evidence?.kind === 'value' && cr.evidence.code) {
          for (const syn of synonymsForCode(cr.evidence.code)) codesToFetch.add(syn);
        }
      }

      const targetedObs = await fetchObservationsByCodes(patientId, [...codesToFetch], h, { count: 200, role });
      const getGroup = (codes) => targetedObs
        .filter((o) => (o.code?.coding || []).some((k) => codes.includes(String(k.code))))
        .map(extractObsValue)
        .filter(Boolean);

      const criteriaResults = [];
      const attachObsIds = new Set();
      const attachDocIds = new Set();
      const matchedDiagnoses = new Set();
      const answers = {};
      const notDocumented = [];
      const missingLabNeeds = new Set();

      const assumedDx = (args.assumed_diagnoses || []).map((d) => String(d).replace('.', '').toUpperCase());

      // Pre-extract ferritin so TSAT can check exact same draw
      const ferritinAll = getGroup(CODE_SYNONYMS.ferritin);
      const ferritinFiltered = filterByAsOf(ferritinAll, asOfMs, null);
      const latestFerritin = ferritinFiltered.eligible[0] || null;

      for (const cr of fullPolicy?.criteria || []) {
        const cid = cr.id;
        const text = cr.text || '';
        const textLower = text.toLowerCase();
        const ev = cr.evidence || {};
        const winDays = windowDaysFromText(text, null);

        // A. Diagnosis criterion
        if (ev.kind === 'diagnosis') {
          const wanted = (ev.codes || []).map((c) => String(c).replace('.', '').toUpperCase());
          const hits = [];
          for (const cond of conditions) {
            const condTs = parseTs(cond.recordedDate || cond.onsetDateTime);
            if (condTs != null && condTs > asOfMs) continue;
            for (const c of conditionCodesOf(cond)) {
              if (wanted.some((w) => c.code.startsWith(w))) {
                hits.push({ id: cond.id, ref: `Condition/${cond.id}`, code: c.rawCode || c.code, display: c.display, date: cond.recordedDate || cond.onsetDateTime || null });
              }
            }
          }
          if (hits.length) {
            const best = hits[0];
            matchedDiagnoses.add(best.code.replace('.', '').toUpperCase());
            criteriaResults.push({
              id: cid, text, status: 'met', met: true,
              value: `${best.code}${best.display ? ` (${best.display})` : ''}`,
              unit: null, date: dayOf(best.date),
              provenance: hits.slice(0, 5).map((x) => x.ref),
              detail: `Documented on problem list (${hits.length} matching Condition record${hits.length === 1 ? '' : 's'}).`,
            });
          } else {
            const assumedHit = assumedDx.find((d) => wanted.some((w) => d.startsWith(w)));
            if (assumedHit) {
              matchedDiagnoses.add(assumedHit);
              criteriaResults.push({
                id: cid, text, status: 'needs_clinical_review', met: null,
                value: `${assumedHit} (working/assumed diagnosis; NOT yet on FHIR Condition list)`,
                unit: null, date: dayOf(asOfStr),
                provenance: [],
                detail: `Working diagnosis ${assumedHit} supplied by caller, but no matching Condition resource is currently documented in the chart.`,
                missing_inputs: [`Documented Condition (${wanted.join(' or ')}) on chart problem list`],
              });
            } else {
              const reason = conditions.length === 0 ? 'not_documented' : 'not_met';
              if (reason === 'not_documented') notDocumented.push({ criterion: cid, item: text, detail: 'No Conditions documented in chart.' });
              criteriaResults.push({
                id: cid, text, status: reason, met: false,
                value: reason === 'not_documented' ? 'not documented' : null,
                unit: null, date: null, provenance: [],
                detail: reason === 'not_documented'
                  ? `No diagnoses documented in chart (requires ICD-10-CM ${wanted.join(' or ')}).`
                  : `None of the ${conditions.length} chart Conditions match required ICD-10-CM prefixes (${wanted.join(', ')}).`,
              });
            }
          }
          continue;
        }

        // B. Direct numeric value criterion (e.g., hgb, ferritin, plt)
        if (ev.kind === 'value' && ev.code) {
          const syns = synonymsForCode(ev.code);
          const allVals = getGroup(syns);
          const { inWindow, eligible, futureCount } = filterByAsOf(allVals, asOfMs, winDays);
          const picked = inWindow[0] || null;
          if (picked) {
            const ok = compareOp(picked.value, ev.op || '>=', ev.threshold);
            attachObsIds.add(picked.id);
            criteriaResults.push({
              id: cid, text, status: ok ? 'met' : 'not_met', met: ok,
              value: picked.value, unit: picked.unit, date: picked.date,
              threshold: `${ev.op || '>='} ${ev.threshold}`,
              provenance: [picked.ref],
              detail: `${picked.display || ev.code} = ${picked.value} ${picked.unit || ''} on ${picked.date} (${ok ? 'meets' : 'fails'} ${ev.op || '>='} ${ev.threshold}${winDays ? ` within ${winDays}d of ${dayOf(asOfStr)}` : ''}).${futureCount ? ` Excluded ${futureCount} observation(s) dated after as_of (${dayOf(asOfStr)}).` : ''}`,
            });
          } else if (eligible.length > 0 && winDays != null) {
            const stale = eligible[0];
            notDocumented.push({ criterion: cid, item: text, detail: `No result within ${winDays} days of ${dayOf(asOfStr)} (most recent prior was ${stale.value} ${stale.unit || ''} on ${stale.date}).` });
            if (syns.some((s) => CODE_SYNONYMS.platelets.includes(s))) missingLabNeeds.add('cbc');
            if (syns.some((s) => CODE_SYNONYMS.hgb.includes(s))) missingLabNeeds.add('cbc');
            criteriaResults.push({
              id: cid, text, status: 'not_documented', met: false,
              value: 'not documented in window', unit: stale.unit, date: null,
              stale_prior: { value: stale.value, unit: stale.unit, date: stale.date, ref: stale.ref },
              provenance: [],
              detail: `No ${ev.code} result within ${winDays} days on or before ${dayOf(asOfStr)}. Most recent prior result (${stale.value} ${stale.unit || ''} on ${stale.date}) is outside the ${winDays}-day window.`,
            });
          } else {
            notDocumented.push({ criterion: cid, item: text, detail: `No ${ev.code} observation documented on or before ${dayOf(asOfStr)}.` });
            if (syns.some((s) => CODE_SYNONYMS.platelets.includes(s))) missingLabNeeds.add('cbc');
            if (syns.some((s) => CODE_SYNONYMS.hgb.includes(s))) missingLabNeeds.add('cbc');
            criteriaResults.push({
              id: cid, text, status: 'not_documented', met: false,
              value: 'not documented', unit: null, date: null, provenance: [],
              detail: `No matching clinical lab (${syns.join('/')}) documented on or before ${dayOf(asOfStr)}.`,
            });
          }
          continue;
        }

        // C. Derived criterion: Transferrin Saturation (TSAT)
        if (cid === 'tsat' || /transferrin saturation|tsat/i.test(textLower)) {
          const ironList = filterByAsOf(getGroup(CODE_SYNONYMS.iron), asOfMs, winDays).inWindow;
          const tibcList = filterByAsOf(getGroup(CODE_SYNONYMS.tibc), asOfMs, winDays).inWindow;
          const sameDrawRequired = /same draw as.*ferritin/i.test(textLower);
          const thresholdMatch = textLower.match(/(?:at least|>=)\s*(\d+(?:\.\d+)?)\s*%/);
          const threshold = thresholdMatch ? Number(thresholdMatch[1]) : 20;

          let pair = null;
          let sameDrawAsFerritin = false;
          if (sameDrawRequired && latestFerritin) {
            const fDate = latestFerritin.date;
            const ironSame = ironList.find((x) => x.date === fDate) || ironList.find((x) => Math.abs(x.ts - latestFerritin.ts) <= 3600e3);
            const tibcSame = tibcList.find((x) => x.date === fDate) || tibcList.find((x) => Math.abs(x.ts - latestFerritin.ts) <= 3600e3);
            if (ironSame && tibcSame && tibcSame.value > 0) {
              pair = { iron: ironSame, tibc: tibcSame };
              sameDrawAsFerritin = true;
            }
          }
          if (!pair) {
            for (const ir of ironList) {
              const tb = tibcList.find((x) => x.date === ir.date) || tibcList.find((x) => Math.abs(x.ts - ir.ts) <= 3600e3);
              if (tb && tb.value > 0) {
                pair = { iron: ir, tibc: tb };
                if (latestFerritin && Math.abs(ir.ts - latestFerritin.ts) <= 3600e3) sameDrawAsFerritin = true;
                break;
              }
            }
          }
          if (pair) {
            const tsat = Math.round((pair.iron.value / pair.tibc.value) * 10000) / 100;
            const ok = tsat >= threshold && (!sameDrawRequired || sameDrawAsFerritin);
            attachObsIds.add(pair.iron.id);
            attachObsIds.add(pair.tibc.id);
            if (latestFerritin) attachObsIds.add(latestFerritin.id);
            answers[cid] = ok;
            criteriaResults.push({
              id: cid, text, status: ok ? 'met' : 'not_met', met: ok,
              value: tsat, unit: '%', date: pair.iron.date,
              threshold: `>= ${threshold}%`,
              same_draw_as_ferritin: sameDrawAsFerritin,
              formula: `(${pair.iron.value} ${pair.iron.unit || 'ug/dL'} / ${pair.tibc.value} ${pair.tibc.unit || 'ug/dL'}) * 100 = ${tsat}%`,
              provenance: [pair.iron.ref, pair.tibc.ref, ...(latestFerritin ? [latestFerritin.ref] : [])],
              detail: `Calculated TSAT = ${tsat}% (${pair.iron.value} / ${pair.tibc.value} * 100) drawn on ${pair.iron.date}${sameDrawRequired ? (sameDrawAsFerritin ? ', same draw as ferritin.' : ', WARNING: NOT on same draw as ferritin.') : '.'}`,
            });
          } else {
            const missing = [];
            if (!ironList.length) missing.push('serum iron (50952 / 2498-4)');
            if (!tibcList.length) missing.push('TIBC (50953 / 2500-7)');
            if (sameDrawRequired && !latestFerritin) missing.push('ferritin (50924 / 2276-4)');
            notDocumented.push({ criterion: cid, item: text, detail: `Missing: ${missing.join(', ')}.` });
            criteriaResults.push({
              id: cid, text, status: 'not_documented', met: false,
              value: 'not documented', unit: '%', date: null, provenance: [],
              missing_inputs: missing,
              detail: `Cannot compute TSAT; missing ${missing.join(', ')}.`,
            });
          }
          continue;
        }

        // D. Derived criterion: Blood pressure / Uncontrolled hypertension
        if (cid === 'bp' || /uncontrolled hypertension|blood pressure/i.test(textLower)) {
          const bpRaw = targetedObs.filter((o) =>
            (o.code?.coding || []).some((k) =>
              CODE_SYNONYMS.bp_panel.includes(k.code) || CODE_SYNONYMS.sbp.includes(k.code) || CODE_SYNONYMS.dbp.includes(k.code)
            )
          );
          const allBps = extractBloodPressures(bpRaw).filter((r) => r.ts <= asOfMs);
          const recent30d = allBps.filter((r) => r.ts >= asOfMs - defaultWindow * 86400e3);
          const crisisConds = conditions.filter((c) => conditionCodesOf(c).some((k) => /^I16/.test(k.code) || /hypertensive crisis|hypertensive emergency|hypertensive urgency|uncontrolled hypertension/i.test(k.display)));
          const uncontrolledNote = docs.find((d) => /uncontrolled hypertension|hypertensive crisis|hypertensive emergency/i.test(d.text));
          const severeBp = recent30d.filter((r) => (r.sbp != null && r.sbp >= 180) || (r.dbp != null && r.dbp >= 120));
          const elevatedBp = recent30d.filter((r) => (r.sbp != null && r.sbp >= 160) || (r.dbp != null && r.dbp >= 100));

          if (!allBps.length && !docs.length && !crisisConds.length) {
            notDocumented.push({ criterion: cid, item: text, detail: 'No blood pressure measurements or clinical notes documented.' });
            criteriaResults.push({
              id: cid, text, status: 'not_documented', met: false,
              value: 'not documented', unit: 'mm[Hg]', date: null, provenance: [],
              detail: 'No blood pressure readings or clinical hypertension assessments documented.',
            });
          } else {
            const uncontrolled = crisisConds.length > 0 || Boolean(uncontrolledNote) || severeBp.length > 0 || (elevatedBp.length >= 3 && recent30d.slice(0, 3).every((r) => (r.sbp || 0) >= 160 || (r.dbp || 0) >= 100));
            const latest = allBps[0] || null;
            if (latest) attachObsIds.add(latest.id);
            const ok = !uncontrolled;
            answers[cid] = ok;
            const maxSbp = recent30d.length ? Math.max(...recent30d.map((r) => r.sbp ?? 0)) : latest?.sbp ?? null;
            const maxDbp = recent30d.length ? Math.max(...recent30d.map((r) => r.dbp ?? 0)) : latest?.dbp ?? null;
            criteriaResults.push({
              id: cid, text, status: ok ? 'met' : 'not_met', met: ok,
              value: latest ? `${latest.sbp ?? '?'}/${latest.dbp ?? '?'}` : (uncontrolled ? 'uncontrolled hypertension documented' : 'no uncontrolled HTN'),
              unit: latest ? latest.unit : null,
              date: latest ? latest.date : null,
              recent_30d_count: recent30d.length,
              recent_30d_max: recent30d.length ? `${maxSbp}/${maxDbp}` : null,
              provenance: [...(latest ? [latest.ref] : []), ...crisisConds.map((c) => `Condition/${c.id}`)],
              detail: latest
                ? `Most recent BP on/before ${dayOf(asOfStr)} is ${latest.sbp}/${latest.dbp} ${latest.unit} on ${latest.date} (${recent30d.length} reading(s) in prior ${defaultWindow}d, max ${maxSbp}/${maxDbp}). ${uncontrolled ? 'Uncontrolled hypertension criteria triggered.' : 'No uncontrolled hypertension or hypertensive crisis (I16.x) documented.'}`
                : 'Evaluated from problem list/notes.',
            });
          }
          continue;
        }

        // E. Derived criterion: Cockcroft-Gault Creatinine Clearance (SIM-DOAC)
        if (cid === 'crcl' || /creatinine clearance|cockcroft/i.test(textLower)) {
          const crWin = winDays ?? 30;
          const scrFiltered = filterByAsOf(getGroup(CODE_SYNONYMS.creatinine), asOfMs, crWin);
          const scr = scrFiltered.inWindow[0] || null;
          const wtFiltered = filterByAsOf(getGroup(CODE_SYNONYMS.weight), asOfMs, null);
          const wt = wtFiltered.eligible[0] || null;
          const age = ageYearsOn(patient.birthDate, asOfStr);
          const sex = patient.gender ? String(patient.gender).toLowerCase() : null;
          const thresholdMatch = textLower.match(/(?:of|>=|at least)\s*(\d+(?:\.\d+)?)\s*ml\/min/);
          const threshold = thresholdMatch ? Number(thresholdMatch[1]) : 25;

          const missing = [];
          if (!scr) missing.push(`serum creatinine within last ${crWin} days`);
          if (!wt) missing.push('documented body weight');
          if (age == null) missing.push('patient date of birth (age)');
          if (!sex || !['male', 'female'].includes(sex)) missing.push('patient biological sex');

          if (missing.length) {
            if (!scr) missingLabNeeds.add('cmp');
            notDocumented.push({ criterion: cid, item: text, missing_inputs: missing, detail: `Cannot calculate Cockcroft-Gault CrCl; not documented: ${missing.join(', ')}.` });
            criteriaResults.push({
              id: cid, text, status: 'not_documented', met: false,
              value: 'not documented', unit: 'mL/min', date: null,
              provenance: [...(scr ? [scr.ref] : []), ...(wt ? [wt.ref] : [])],
              missing_inputs: missing,
              detail: `Not documented: ${missing.join('; ')}.`,
            });
          } else {
            const wtKg = /lb/i.test(String(wt.unit || '')) ? wt.value * 0.453592 : wt.value;
            const rawCrcl = ((140 - age) * wtKg) / (72 * scr.value) * (sex === 'female' ? 0.85 : 1.0);
            const crcl = Math.round(rawCrcl * 10) / 10;
            const ok = crcl >= threshold;
            attachObsIds.add(scr.id);
            attachObsIds.add(wt.id);
            answers[cid] = ok;
            criteriaResults.push({
              id: cid, text, status: ok ? 'met' : 'not_met', met: ok,
              value: crcl, unit: 'mL/min', date: scr.date,
              threshold: `>= ${threshold} mL/min`,
              inputs: { creatinine: scr.value, creatinine_date: scr.date, weight_kg: Math.round(wtKg * 10) / 10, weight_date: wt.date, age, sex },
              provenance: [scr.ref, wt.ref, `Patient/${patientId}`],
              detail: `Cockcroft-Gault CrCl = ${crcl} mL/min (age ${age}, ${sex}, weight ${Math.round(wtKg * 10) / 10} kg, SCr ${scr.value} on ${scr.date}).`,
            });
          }
          continue;
        }

        // F. Derived criterion: Liver / Child-Pugh cirrhosis (SIM-DOAC)
        if (cid === 'liver' || /child-pugh|cirrhosis/i.test(textLower)) {
          const bili = filterByAsOf(getGroup(CODE_SYNONYMS.bilirubin), asOfMs, 90).inWindow[0] || null;
          const alb = filterByAsOf(getGroup(CODE_SYNONYMS.albumin), asOfMs, 90).inWindow[0] || null;
          const inr = filterByAsOf(getGroup(CODE_SYNONYMS.inr), asOfMs, 90).inWindow[0] || null;
          const cirrhosisConds = conditions.filter((c) => conditionCodesOf(c).some((k) => /^(K703|K746|K743|K744|K745|K721)/.test(k.code) || /cirrhosis|child-pugh/i.test(k.display)));
          const childPughNote = docs.find((d) => /child[- ]pugh|cirrhosis|liver function|hepatic/i.test(d.text));

          if (!bili && !alb && !inr && !cirrhosisConds.length && !childPughNote) {
            missingLabNeeds.add('cmp');
            missingLabNeeds.add('inr');
            const missing = ['hepatic panel / total bilirubin & albumin', 'INR / coagulation profile', 'clinical hepatic / cirrhosis & ascites/encephalopathy documentation'];
            notDocumented.push({ criterion: cid, item: text, missing_inputs: missing, detail: 'No liver labs (bilirubin, albumin, INR), cirrhosis problem history, or clinical hepatic assessment documented. Do NOT assume negative.' });
            criteriaResults.push({
              id: cid, text, status: 'not_documented', met: false,
              value: 'not documented', unit: null, date: null, provenance: [],
              missing_inputs: missing,
              detail: 'Liver function labs (bilirubin, albumin, INR) and clinical hepatic status are NOT documented in the chart (absence of documentation is NOT negative).',
            });
          } else {
            const explicitChildC = docs.some((d) => /child[- ]pugh\s*(class\s*)?c/i.test(d.text));
            if (bili) attachObsIds.add(bili.id);
            if (alb) attachObsIds.add(alb.id);
            if (inr) attachObsIds.add(inr.id);
            if (childPughNote) attachDocIds.add(childPughNote.id);
            const missingSub = [];
            if (!bili) { missingSub.push('total bilirubin'); missingLabNeeds.add('cmp'); }
            if (!alb) { missingSub.push('albumin'); missingLabNeeds.add('cmp'); }
            if (!inr) { missingSub.push('INR'); missingLabNeeds.add('inr'); }
            if (explicitChildC) {
              answers[cid] = false;
              criteriaResults.push({
                id: cid, text, status: 'not_met', met: false, value: 'Child-Pugh class C documented', unit: null, date: childPughNote?.date || null,
                provenance: [...(childPughNote ? [childPughNote.ref] : []), ...cirrhosisConds.map((c) => `Condition/${c.id}`)],
                detail: 'Note documents Child-Pugh class C cirrhosis.',
              });
            } else if (missingSub.length) {
              notDocumented.push({ criterion: cid, item: text, missing_inputs: missingSub, detail: `Incomplete hepatic labs: missing ${missingSub.join(', ')}.` });
              criteriaResults.push({
                id: cid, text, status: 'not_documented', met: false, value: 'not documented (incomplete labs)', unit: null, date: null,
                provenance: [...(bili ? [bili.ref] : []), ...(alb ? [alb.ref] : []), ...(inr ? [inr.ref] : [])],
                missing_inputs: missingSub,
                detail: `Missing hepatic labs: ${missingSub.join(', ')}.`,
              });
            } else {
              const noCirrhosis = cirrhosisConds.length === 0 && bili.value < 2.0 && alb.value >= 3.5 && inr.value < 1.7;
              answers[cid] = noCirrhosis;
              criteriaResults.push({
                id: cid, text, status: noCirrhosis ? 'met' : 'needs_clinical_review', met: noCirrhosis ? true : null,
                value: `Bili ${bili.value}, Alb ${alb.value}, INR ${inr.value}`, unit: null, date: bili.date,
                provenance: [bili.ref, alb.ref, inr.ref, ...cirrhosisConds.map((c) => `Condition/${c.id}`)],
                detail: noCirrhosis ? 'Normal synthetic liver labs and no cirrhosis diagnosis.' : 'Abnormal hepatic parameters or cirrhosis diagnosis — clinician must score Child-Pugh class (ascites/encephalopathy).',
              });
            }
          }
          continue;
        }

        // G. Derived criterion: Active bleeding assessment (SIM-DOAC)
        if (cid === 'bleed' || /active bleeding|hemorrhage/i.test(textLower)) {
          const bleedConds = conditions.filter((c) => conditionCodesOf(c).some((k) => /^(K92[012]|I6[012]|R58|D683|K250|K254|K260|K264)/.test(k.code) || /hemorrhage|active bleed|gi bleed/i.test(k.display)));
          const activeBleedNote = docs.find((d) => /active bleed|acute hemorrhage|melena|hematemesis|gross hematuria/i.test(d.text) && !/no active bleed|denies.*bleed|negative for.*bleed/i.test(d.text));
          const noBleedNote = docs.find((d) => /no active bleed|denies.*bleed|without active bleed|no evidence of.*bleed/i.test(d.text));

          if (bleedConds.length || activeBleedNote) {
            if (activeBleedNote) attachDocIds.add(activeBleedNote.id);
            answers[cid] = false;
            criteriaResults.push({
              id: cid, text, status: 'not_met', met: false, value: 'active bleeding/hemorrhage documented', unit: null, date: activeBleedNote?.date || null,
              provenance: [...(activeBleedNote ? [activeBleedNote.ref] : []), ...bleedConds.slice(0, 3).map((c) => `Condition/${c.id}`)],
              detail: 'Bleeding or hemorrhage diagnosis/note documented.',
            });
          } else if (noBleedNote) {
            attachDocIds.add(noBleedNote.id);
            answers[cid] = true;
            criteriaResults.push({
              id: cid, text, status: 'met', met: true, value: 'no active bleeding documented in clinical note', unit: null, date: noBleedNote.date,
              provenance: [noBleedNote.ref],
              detail: `Clinical note (${noBleedNote.title}) explicitly documents absence of active bleeding.`,
            });
          } else {
            notDocumented.push({ criterion: cid, item: text, missing_inputs: ['clinical bleeding assessment / history & physical note'], detail: 'No clinical note documenting bleeding status on file. Absence of a note is NOT "no active bleeding".' });
            criteriaResults.push({
              id: cid, text, status: 'not_documented', met: false,
              value: 'not documented', unit: null, date: null, provenance: [],
              missing_inputs: ['clinical bleeding assessment / history & physical note'],
              detail: 'No clinical note or assessment addressing active bleeding is documented in the chart (not documented != negative).',
            });
          }
          continue;
        }

        // H. Derived criterion: MELD-Na (SIM-LIVER-TX-EVAL)
        if (cid === 'meldna' || /meld-?na/i.test(textLower)) {
          const w = winDays ?? 30;
          const bili = filterByAsOf(getGroup(CODE_SYNONYMS.bilirubin), asOfMs, w).inWindow[0] || null;
          const inr = filterByAsOf(getGroup(CODE_SYNONYMS.inr), asOfMs, w).inWindow[0] || null;
          const cr = filterByAsOf(getGroup(CODE_SYNONYMS.creatinine), asOfMs, w).inWindow[0] || null;
          const na = filterByAsOf(getGroup(CODE_SYNONYMS.sodium), asOfMs, w).inWindow[0] || null;
          const missing = [];
          if (!bili) { missing.push(`total bilirubin within ${w}d`); missingLabNeeds.add('cmp'); }
          if (!inr) { missing.push(`INR within ${w}d`); missingLabNeeds.add('inr'); }
          if (!cr) { missing.push(`creatinine within ${w}d`); missingLabNeeds.add('cmp'); }
          if (!na) { missing.push(`sodium within ${w}d`); missingLabNeeds.add('cmp'); }
          if (missing.length) {
            notDocumented.push({ criterion: cid, item: text, missing_inputs: missing, detail: `Cannot compute MELD-Na; missing ${missing.join(', ')}.` });
            criteriaResults.push({
              id: cid, text, status: 'not_documented', met: false, value: 'not documented', unit: 'points', date: null, provenance: [], missing_inputs: missing,
              detail: `Missing required labs for MELD-Na: ${missing.join(', ')}.`,
            });
          } else {
            const b = Math.max(1.0, bili.value);
            const i = Math.max(1.0, inr.value);
            const c = Math.max(1.0, Math.min(4.0, cr.value));
            const s = Math.max(125, Math.min(137, na.value));
            const meld = Math.round((0.957 * Math.log(c) + 0.378 * Math.log(b) + 1.120 * Math.log(i) + 0.643) * 10);
            const meldNa = meld > 11 ? Math.round(meld + 1.32 * (137 - s) - (0.033 * meld * (137 - s))) : meld;
            const thr = Number(textLower.match(/(?:at least|>=)\s*(\d+)/)?.[1] || 15);
            const ok = meldNa >= thr;
            [bili, inr, cr, na].forEach((x) => attachObsIds.add(x.id));
            answers[cid] = ok;
            criteriaResults.push({
              id: cid, text, status: ok ? 'met' : 'not_met', met: ok, value: meldNa, unit: 'points', date: bili.date, threshold: `>= ${thr}`,
              inputs: { bilirubin: bili.value, inr: inr.value, creatinine: cr.value, sodium: na.value, meld_base: meld },
              provenance: [bili.ref, inr.ref, cr.ref, na.ref],
              detail: `UNOS MELD-Na = ${meldNa} (Bili ${bili.value}, INR ${inr.value}, Cr ${cr.value}, Na ${na.value}).`,
            });
          }
          continue;
        }

        // I. Derived criterion: Surveillance CTA interval (SIM-CTA-AORTA)
        if (cid === 'interval' || /no ct or mr.*previous \d+ months/i.test(textLower)) {
          const w = winDays ?? 180;
          const recentAorta = imagingStudies.filter((st) => {
            const ts = parseTs(st.started);
            if (ts == null || ts > asOfMs || ts < asOfMs - w * 86400e3) return false;
            const mod = (st.modality || []).map((m) => m.code).join(' ');
            return /CT|MR/i.test(mod) && /aort|chest|thorac|cta/i.test(st.description || '');
          });
          const ok = recentAorta.length === 0;
          answers[cid] = ok;
          criteriaResults.push({
            id: cid, text, status: ok ? 'met' : 'not_met', met: ok,
            value: recentAorta.length ? `${recentAorta.length} prior study in window` : 'none in window',
            unit: null, date: recentAorta[0]?.started || dayOf(asOfStr),
            provenance: recentAorta.map((s) => `ImagingStudy/${s.id}`),
            detail: ok ? `No thoracic aorta CT/MR found within ${w} days before ${dayOf(asOfStr)}.` : `Found ${recentAorta.length} prior CT/MR study within ${w} days.`,
          });
          continue;
        }

        // J. Derived criterion: Referring acute stay duration (SIM-LTACH)
        if (cid === 'stay' || /acute stay of \d+ days/i.test(textLower)) {
          const minDays = Number(textLower.match(/(\d+)\s*day/)?.[1] || 3);
          const acuteEncs = encounters
            .filter((e) => ['IMP', 'ACUTE'].includes(e.class?.code))
            .map((e) => {
              const s = parseTs(e.period?.start);
              const en = parseTs(e.period?.end) ?? asOfMs;
              const days = s != null ? Math.round(((en - s) / 86400e3) * 10) / 10 : null;
              return { id: e.id, ref: `Encounter/${e.id}`, start: e.period?.start, end: e.period?.end, days };
            })
            .filter((e) => e.days != null && parseTs(e.start) <= asOfMs)
            .sort((a, b) => parseTs(b.start) - parseTs(a.start));
          const latest = acuteEncs[0] || null;
          if (!latest) {
            notDocumented.push({ criterion: cid, item: text, detail: 'No acute inpatient encounter documented.' });
            criteriaResults.push({ id: cid, text, status: 'not_documented', met: false, value: 'not documented', unit: 'days', date: null, provenance: [], detail: 'No acute inpatient stay documented.' });
          } else {
            const ok = latest.days >= minDays;
            answers[cid] = ok;
            criteriaResults.push({
              id: cid, text, status: ok ? 'met' : 'not_met', met: ok, value: latest.days, unit: 'days', date: latest.start,
              threshold: `>= ${minDays} days`, provenance: [latest.ref],
              detail: `Most recent acute inpatient stay (${latest.ref}) lasted ${latest.days} days (${latest.start} to ${latest.end || 'ongoing'}).`,
            });
          }
          continue;
        }

        // K. Fallback for text / document / judgement criteria
        if (ev.kind === 'document' && (ev.types || []).length) {
          const hit = docs.find((d) => ev.types.some((t) => d.title.toLowerCase().includes(String(t).toLowerCase())));
          if (hit) {
            attachDocIds.add(hit.id);
            criteriaResults.push({ id: cid, text, status: 'met', met: true, value: hit.title, unit: null, date: hit.date, provenance: [hit.ref], detail: `Document "${hit.title}" on file.` });
          } else {
            notDocumented.push({ criterion: cid, item: text, detail: `Required document (${ev.types.join(', ')}) not on file.` });
            criteriaResults.push({ id: cid, text, status: 'not_documented', met: false, value: 'not documented', unit: null, date: null, provenance: [], detail: `No document matching ${ev.types.join(', ')} found.` });
          }
        } else {
          notDocumented.push({ criterion: cid, item: text, detail: 'Requires explicit clinical review or supporting documentation.' });
          criteriaResults.push({ id: cid, text, status: 'not_documented', met: false, value: 'not documented', unit: null, date: null, provenance: [], detail: 'Not automatically verifiable from structured records; clinician review required.' });
        }
      }

      // Check requiredDocuments on policy
      const missingDocs = (fullPolicy?.requiredDocuments || []).filter(
        (reqTitle) => !docs.some((d) => d.title.toLowerCase().includes(String(reqTitle).toLowerCase()))
      );
      for (const md of missingDocs) {
        notDocumented.push({ criterion: 'required_document', item: `Required document: ${md}`, detail: `No signed DocumentReference matching "${md}" found in chart.` });
      }

      // Build deduplicated recommended lab orders for missing lab items
      const recommendedOrders = [];
      const orderCodesAdded = new Set();
      for (const needKey of missingLabNeeds) {
        const item = ORDER_CATALOG_HINTS[needKey];
        if (item && !orderCodesAdded.has(item.code)) {
          orderCodesAdded.add(item.code);
          recommendedOrders.push({ loinc: item.code, display: item.display, covers: item.covers });
        }
      }

      const requiredCriteria = criteriaResults.filter((c) => !fullPolicy?.criteria?.find((x) => x.id === c.id)?.exception);
      const anyNotMet = requiredCriteria.some((c) => c.status === 'not_met');
      const anyNotDoc = requiredCriteria.some((c) => c.status === 'not_documented' || c.status === 'needs_clinical_review') || missingDocs.length > 0;
      const allMet = requiredCriteria.length > 0 && requiredCriteria.every((c) => c.status === 'met') && missingDocs.length === 0;

      const submissionReadiness = !needResp?.needed
        ? 'no_auth_required'
        : allMet
          ? 'ready_to_submit'
          : anyNotMet
            ? 'do_not_submit_unmet'
            : 'incomplete_missing_documentation';

      return {
        patient: { id: patientId, mrn, birthDate: patient.birthDate ?? 'not documented', gender: patient.gender ?? 'not documented' },
        service_code: serviceCode,
        as_of: dayOf(asOfStr),
        chart_inventory: {
          total_observations: totalObsInChart,
          image_measurement_annotations_excluded: annotationCountInSample > 0 && clinicalObsInSample === 0 ? annotationCountInSample : 'filtered_out_automatically',
          conditions_count: conditions.length,
          signed_notes_count: docs.filter((d) => d.docStatus !== 'preliminary').length,
          encounters_count: encounters.length,
          imaging_studies_count: imagingStudies.length,
        },
        coverage: primaryCov ? {
          plan_id: primaryCov.plan,
          plan_name: primaryCov.planName,
          plan_type: primaryCov.type,
          member_id: primaryCov.memberId,
          deadlines: planObj?.deadlines ?? null,
          deadlines_source: planObj?.deadlinesSource ?? null,
        } : null,
        auth_required: Boolean(needResp?.needed),
        auth_need_why: needResp?.why || needResp?.note || null,
        policy: fullPolicy ? {
          id: fullPolicy.policyId || fullPolicy.id,
          version: fullPolicy.version,
          title: fullPolicy.title,
          source: fullPolicy.source ?? null,
          required_documents: fullPolicy.requiredDocuments || [],
        } : null,
        criteria: criteriaResults,
        all_criteria_met: allMet,
        not_documented: notDocumented,
        missing_required_documents: missingDocs,
        recommended_lab_orders: recommendedOrders,
        submission_readiness: submissionReadiness,
        recommended_attachments: {
          diagnoses: [...matchedDiagnoses],
          observation_ids: [...attachObsIds],
          document_ids: [...attachDocIds],
          answers,
        },
      };
    },
  },

  {
    name: 'insurance_submit_prior_auth',
    description:
      'Submit a prior authorization (or attach additional lab/note records to an existing PA) through /api/ins/auth WITH FHIR Observation lab results attached (fixing the GUI limitation that only attaches signed notes!), and/or place deduplicated LOINC laboratory orders (FHIR ServiceRequest) needed to complete missing policy criteria. Refuses to write on branch "main".',
    inputSchema: {
      type: 'object',
      properties: {
        patient_id: { type: 'string', description: 'FHIR Patient ID (provide patient_id or mrn).' },
        mrn: { type: 'string', description: 'Patient MRN.' },
        mode: {
          type: 'string',
          enum: ['submit', 'attach', 'order_missing_labs'],
          description: 'Action: "submit" creates a new PA (and optionally orders labs if lab_orders provided); "attach" sends observations/documents to existing auth_id; "order_missing_labs" only places FHIR ServiceRequest lab orders.',
        },
        auth_id: { type: 'string', description: 'Existing authorization ID (required when mode="attach").' },
        service_code: { type: 'string', description: 'Service/drug code for PA (required when mode="submit", e.g. J0885, 1364430).' },
        units: { type: 'number', description: 'Requested units (default 1).' },
        diagnoses: { type: 'array', items: { type: 'string' }, description: 'ICD-10-CM diagnosis codes (principal first).' },
        observation_ids: { type: 'array', items: { type: 'string' }, description: 'FHIR Observation IDs to attach as supporting lab/vital results (bypasses GUI note-only restriction).' },
        document_ids: { type: 'array', items: { type: 'string' }, description: 'FHIR DocumentReference IDs to attach.' },
        answers: { type: 'object', description: 'Questionnaire answers map { criterionId: true|false } for verified criteria ONLY (never answer true/false for undocumented items!).' },
        statement: { type: 'string', description: 'Clinical justification statement sent as attachment (include exact values, dates, calculations, and explicit "not documented" items if starting an incomplete request).' },
        service_date: { type: 'string', description: 'Requested service date (YYYY-MM-DD, defaults to today).' },
        setting: { type: 'string', description: 'Place of service code (default "22").' },
        urgency: { type: 'string', enum: ['standard', 'expedited'], description: 'Urgency (default "standard").' },
        kind: { type: 'string', enum: ['initial', 'retro', 'concurrent', 'post-acute', 'extension'], description: 'Request kind (default "initial").' },
        lab_orders: {
          type: 'array',
          description: 'Optional list of laboratory tests/panels to order via FHIR ServiceRequest (e.g. [{"code":"24323-8","display":"Comprehensive metabolic panel (CMP)"},{"code":"58410-2","display":"Complete blood count (CBC)"},{"code":"6301-6","display":"INR"}]).',
          items: {
            type: 'object',
            properties: {
              code: { type: 'string', description: 'LOINC code (e.g. 24323-8, 58410-2, 6301-6, 2160-0, 777-3).' },
              display: { type: 'string', description: 'Order display name.' },
              priority: { type: 'string', enum: ['routine', 'urgent', 'stat'] },
              reason: { type: 'string', description: 'Clinical reason for order.' },
            },
            required: ['code'],
          },
        },
      },
      required: ['mode'],
    },
    run: async (args, h) => {
      assertSandboxWrite(h, `execute insurance_submit_prior_auth (${args.mode})`);
      const role = h.role || 'physician';
      const { id: patientId, mrn } = await resolvePatient(args, h, { role });

      const cleanIds = (arr) => (arr || []).map((x) => String(x).replace(/^(Observation|DocumentReference)\//, '').trim()).filter(Boolean);
      const out = { branch: h.branch, patient_id: patientId, mrn, mode: args.mode };

      if (args.mode === 'submit') {
        if (!args.service_code) throw new Error('service_code is required for mode="submit"');
        const body = {
          patient: patientId,
          services: [{ code: String(args.service_code).trim(), units: Number(args.units) || 1 }],
          diagnoses: (args.diagnoses || []).map((d) => String(d).trim()),
          observations: cleanIds(args.observation_ids),
          documents: cleanIds(args.document_ids),
          answers: args.answers && Object.keys(args.answers).length ? args.answers : undefined,
          statement: args.statement ? String(args.statement).trim() : undefined,
          serviceDate: args.service_date || undefined,
          setting: args.setting || '22',
          urgency: args.urgency || 'standard',
          kind: args.kind || 'initial',
        };
        const auth = await h.api('/api/ins/auth', { method: 'POST', role, body });
        out.authorization = {
          auth_id: auth.id,
          status: auth.status,
          auth_number: auth.authNumber || null,
          plan: auth.planName || auth.plan,
          deadline: auth.deadline || null,
          no_auth_needed: Boolean(auth.noAuthNeeded),
          decision_note: auth.decisionNote || null,
          info_needed: auth.infoNeeded || [],
          unmet: auth.unmet || [],
          attached_observations: body.observations.length,
          attached_documents: body.documents.length + (body.statement ? 1 : 0),
        };
      } else if (args.mode === 'attach') {
        if (!args.auth_id) throw new Error('auth_id is required for mode="attach"');
        const body = {
          observations: cleanIds(args.observation_ids),
          documents: cleanIds(args.document_ids),
          answers: args.answers && Object.keys(args.answers).length ? args.answers : undefined,
        };
        const res = await h.api(`/api/ins/auth/${encodeURIComponent(args.auth_id)}/attach`, { method: 'POST', role, body });
        out.attachment_result = { auth_id: args.auth_id, sent: res.sent, observations: body.observations.length, documents: body.documents.length };
      }

      // Optional lab orders (mode='order_missing_labs' OR alongside mode='submit')
      if (Array.isArray(args.lab_orders) && args.lab_orders.length) {
        const existingSr = await h.fhir(`ServiceRequest?patient=${encodeURIComponent(patientId)}&_count=200`, { role }).catch(() => ({ entry: [] }));
        const activeCodes = new Set(
          (existingSr?.entry || [])
            .map((e) => e.resource)
            .filter((r) => r && ['active', 'draft'].includes(r.status))
            .flatMap((r) => (r.code?.coding || []).map((c) => String(c.code)))
        );
        const createdOrders = [];
        for (const ord of args.lab_orders) {
          const code = String(ord.code).trim();
          const catalogMatch = Object.values(ORDER_CATALOG_HINTS).find((x) => x.code === code);
          const display = ord.display || catalogMatch?.display || code;
          if (activeCodes.has(code)) {
            createdOrders.push({ code, display, status: 'already_active_skipped', id: null });
            continue;
          }
          const sr = await h.fhir('ServiceRequest', {
            method: 'POST',
            role,
            body: {
              resourceType: 'ServiceRequest',
              status: 'active',
              intent: 'order',
              subject: { reference: `Patient/${patientId}` },
              authoredOn: new Date().toISOString(),
              priority: ord.priority || 'routine',
              requester: { display: `agent-native:${role}` },
              category: [{ coding: [{ system: 'urn:hospital-desktop:order-category', code: 'laboratory' }] }],
              code: { coding: [{ system: 'http://loinc.org', code, display }], text: display },
              ...(ord.reason ? { reasonCode: [{ text: String(ord.reason) }] } : {}),
            },
          });
          activeCodes.add(code);
          createdOrders.push({ id: sr.id, ref: `ServiceRequest/${sr.id}`, code, display, status: sr.status, priority: sr.priority });
        }
        out.orders = createdOrders;
      }

      return out;
    },
  },
];


const _KEEP_MAP = {"insurance_evaluate_policy": "insurance_evaluate_policy", "insurance_submit_prior_auth": "insurance_submit_prior_auth"};
export const tools = (_rawTools || [])
  .filter((t) => Object.prototype.hasOwnProperty.call(_KEEP_MAP, t.name))
  .map((t) => ({ ...t, name: _KEEP_MAP[t.name] }));
