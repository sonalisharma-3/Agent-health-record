// clinical_lab_query: Specimen-aware, timezone-safe, medication-anchored laboratory query engine
// with single and multi-patient batch support, dynamic reference-range flagging, and full provenance.
import {
  resolvePatient, loadEverything, loadMedCatalog, resolveMedAdmin, parseDrugSpec, matchesDrugSpec,
  parseObservation, parseTime, toUtc, MIN_MS,
} from './_shared.mjs';

const normName = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

function matchLab(obs, analyte, { specimen = null, source = 'labevents' } = {}) {
  if (obs.status === 'cancelled' || obs.status === 'entered-in-error') return 0;
  if (source !== 'all' && obs.source !== source) return 0;
  if (specimen && specimen !== 'all' && obs.specimen_type !== specimen.toLowerCase()) return 0;

  const want = normName(analyte);
  const disp = normName(obs.display);
  const code = String(obs.code || '').trim().toLowerCase();
  if (!want) return 1;
  if (code === want || disp === want) return 3;
  // Exact match ignoring fluid suffix if user didn't specify one and specimen matches
  const dispBase = normName(obs.display.split(',')[0]);
  if (dispBase === want && (obs.specimen_type === 'blood' || obs.specimen_type === 'unspecified' || specimen)) return 2;
  if (disp.includes(want)) return 1;
  return 0;
}

function formatLab(o) {
  return {
    analyte: o.display,
    code: o.code,
    value: o.value,
    value_string: o.value_string,
    censored: o.censored,
    unit: o.unit,
    flag: o.flag,
    reference_range: o.ref_low != null || o.ref_high != null ? { low: o.ref_low, high: o.ref_high, unit: o.unit } : null,
    time_utc: o.time_utc,
    time_raw: o.time_raw,
    issued_utc: o.issued_utc,
    specimen_type: o.specimen_type,
    source: o.source,
    provenance: { observation_ref: o.ref, specimen_ref: o.specimen_ref, encounter_ref: o.encounter_ref },
  };
}

async function runSingleQuery(q, h, cache) {
  const pt = await resolvePatient(h, { mrn: q.mrn, patient_id: q.patient_id });
  if (!cache.everything.has(pt.id)) {
    cache.everything.set(pt.id, await loadEverything(h, pt.id));
  }
  const ev = cache.everything.get(pt.id);
  if (!cache.parsedObs.has(pt.id)) {
    cache.parsedObs.set(pt.id, ev.observations.map((o) => parseObservation(o, ev.specimenMap)));
  }
  const allObs = cache.parsedObs.get(pt.id);

  const source = q.source || 'labevents';
  const specimen = q.specimen || null;
  const analyte = q.analyte || q.test || '';

  // Score candidate labs (prioritize highest match tier, fall back to chartevents if labevents empty)
  let scored = allObs.map((o) => ({ o, score: matchLab(o, analyte, { specimen, source }) })).filter((x) => x.score > 0);
  if (!scored.length && source === 'labevents') {
    scored = allObs.map((o) => ({ o, score: matchLab(o, analyte, { specimen, source: 'all' }) })).filter((x) => x.score > 0);
  }
  const maxScore = scored.reduce((m, x) => Math.max(m, x.score), 0);
  let candidates = scored.filter((x) => x.score === maxScore).map((x) => x.o);
  // If user didn't filter specimen and we have both blood and non-blood matches for a generic lab name (e.g. Glucose, Albumin), prefer blood unless none
  if (!specimen && analyte && !/pleural|ascit|urine|csf|fluid/i.test(analyte)) {
    const bloodOnly = candidates.filter((o) => o.specimen_type === 'blood' || o.specimen_type === 'unspecified');
    if (bloodOnly.length) candidates = bloodOnly;
  }
  candidates.sort((a, b) => (a.time_ms ?? 0) - (b.time_ms ?? 0));

  const baseMeta = {
    mrn: pt.mrn,
    patient_id: pt.id,
    query_id: q.id ?? q.n ?? undefined,
    analyte_requested: analyte,
    total_matching_results: candidates.length,
  };

  // Mode 1: Relative to a medication administration ("first X after drug Y at time T")
  if (q.after_medication) {
    const am = q.after_medication;
    const medCatalog = await loadMedCatalog(h);
    if (!cache.admins.has(pt.id)) {
      cache.admins.set(pt.id, ev.medAdmins.map((m) => resolveMedAdmin(m, ev.medRequestMap, medCatalog)));
    }
    const admins = cache.admins.get(pt.id).filter((a) => a.administered && a.start_ms != null);
    const spec = parseDrugSpec(am.drug || '');
    const anchorTargetMs = parseTime(am.at_time);
    const tolMs = (am.tolerance_minutes ?? 15) * MIN_MS;

    const matchingAdmins = admins.filter((a) => matchesDrugSpec(a, spec));
    let anchor = null;
    if (anchorTargetMs != null) {
      const within = matchingAdmins
        .map((a) => ({ a, diff: Math.abs(a.start_ms - anchorTargetMs) }))
        .filter((x) => x.diff <= tolMs)
        .sort((x, y) => x.diff - y.diff);
      anchor = within[0]?.a || null;
      // Fallback: check any administration at that exact timestamp if drug name differed unexpectedly
      if (!anchor) {
        const atSameTime = admins
          .map((a) => ({ a, diff: Math.abs(a.start_ms - anchorTargetMs) }))
          .filter((x) => x.diff <= 2 * MIN_MS)
          .sort((x, y) => x.diff - y.diff);
        if (atSameTime.length) {
          anchor = atSameTime[0].a;
        }
      }
    } else if (matchingAdmins.length) {
      matchingAdmins.sort((a, b) => a.start_ms - b.start_ms);
      anchor = am.which === 'last' ? matchingAdmins.at(-1) : matchingAdmins[0];
    }

    const effectiveAnchorMs = anchor?.start_ms ?? anchorTargetMs;
    if (effectiveAnchorMs == null) {
      return { ...baseMeta, status: 'anchor_not_found', missing_reason: `No administered dose of "${am.drug}" found`, result: null };
    }
    const nextLab = candidates.find((o) => o.time_ms != null && o.time_ms > effectiveAnchorMs) || null;
    return {
      ...baseMeta,
      mode: 'after_medication',
      anchor_medication: anchor
        ? {
            matched: true,
            drug: anchor.name,
            raw_code: anchor.raw_code,
            route: anchor.route,
            dose: anchor.dose_value != null ? `${anchor.dose_value} ${anchor.dose_unit || ''}`.trim() : null,
            time_utc: anchor.time_utc,
            time_raw: anchor.time_raw,
            source: anchor.source,
            provenance_ref: anchor.ref,
          }
        : {
            matched: false,
            note: `No MAR record matched "${am.drug}" within ±${am.tolerance_minutes ?? 15} min of ${toUtc(anchorTargetMs)}; used requested timestamp as anchor`,
            time_utc: toUtc(anchorTargetMs),
          },
      result: nextLab ? {
        ...formatLab(nextLab),
        minutes_after_anchor: Math.round((nextLab.time_ms - effectiveAnchorMs) / MIN_MS),
        hours_after_anchor: Math.round(((nextLab.time_ms - effectiveAnchorMs) / (60 * MIN_MS)) * 100) / 100,
      } : null,
      missing_reason: nextLab ? null : `No ${analyte} resulted after ${toUtc(effectiveAnchorMs)}`,
    };
  }

  // Mode 2: Exact or nearest timestamp lookup
  if (q.at_time) {
    const targetMs = parseTime(q.at_time);
    if (targetMs == null) throw new Error(`Invalid at_time: "${q.at_time}"`);
    const tolMs = (q.tolerance_minutes ?? 15) * MIN_MS;
    const ranked = candidates
      .filter((o) => o.time_ms != null)
      .map((o) => ({ o, diff: Math.abs(o.time_ms - targetMs) }))
      .sort((a, b) => a.diff - b.diff);
    const best = ranked[0] && ranked[0].diff <= tolMs ? ranked[0] : null;
    return {
      ...baseMeta,
      mode: 'at_time',
      requested_time_utc: toUtc(targetMs),
      result: best ? { ...formatLab(best.o), delta_minutes: Math.round(best.diff / MIN_MS) } : null,
      nearest_outside_tolerance: !best && ranked[0] ? { time_utc: ranked[0].o.time_utc, value: ranked[0].o.value, delta_minutes: Math.round(ranked[0].diff / MIN_MS) } : null,
      missing_reason: best ? null : `No ${analyte} found within ±${q.tolerance_minutes ?? 15} min of ${toUtc(targetMs)}`,
    };
  }

  // Mode 3: Range / Series / Latest
  const fromMs = parseTime(q.from);
  const toMs = parseTime(q.to);
  let filtered = candidates;
  if (fromMs != null) filtered = filtered.filter((o) => o.time_ms != null && o.time_ms >= fromMs);
  if (toMs != null) filtered = filtered.filter((o) => o.time_ms != null && o.time_ms <= toMs);

  const numericVals = filtered.map((o) => o.value).filter((v) => v != null);
  const limit = Math.min(Math.max(Number(q.limit) || 50, 1), 500);
  const slice = q.order === 'desc' ? [...filtered].reverse().slice(0, limit) : filtered.slice(-limit);
  return {
    ...baseMeta,
    mode: fromMs != null || toMs != null ? 'range' : 'series',
    matched_in_window: filtered.length,
    summary: numericVals.length ? {
      min: Math.min(...numericVals),
      max: Math.max(...numericVals),
      first: formatLab(filtered[0]),
      latest: formatLab(filtered.at(-1)),
    } : null,
    results: slice.map(formatLab),
  };
}

const _rawTools = [
  {
    name: 'clinical_lab_query',
    description:
      'Query laboratory results without FHIR 500-row truncation, with automatic UTC alignment, specimen filtering, dynamic reference-range flagging (low/normal/high even when Observation.interpretation is absent), censored value parsing, medication-administration relative anchoring ("first lab after drug X at time T"), and multi-patient batch mode.',
    inputSchema: {
      type: 'object',
      properties: {
        mrn: { type: 'string', description: 'Patient MRN (e.g., N931695). Use either mrn/patient_id or queries[] batch array.' },
        patient_id: { type: 'string', description: 'FHIR Patient UUID.' },
        analyte: { type: 'string', description: 'Lab test name or code (e.g., "Platelet Count", "Magnesium", "Calcium, Total", "Potassium", "Hemoglobin", "Glucose", "Albumin", "Lactate", "Creatinine").' },
        at_time: { type: 'string', description: 'Target timestamp in UTC ("YYYY-MM-DD HH:MM") or ISO-8601 to find the exact/nearest result.' },
        tolerance_minutes: { type: 'number', description: 'Tolerance in minutes for at_time matching (default 15).' },
        after_medication: {
          type: 'object',
          description: 'Find the first lab result strictly after a verified MedicationAdministration (resolves eMAR + ICU + Medication catalog).',
          properties: {
            drug: { type: 'string', description: 'Medication name or formulary code (e.g., "Dilantin", "Free Water", "Dextrose 5%", "Midodrine", "NaCl 0.9%", "Influenza Vaccine Quadrivalent").' },
            at_time: { type: 'string', description: 'Administration timestamp in UTC ("YYYY-MM-DD HH:MM") or ISO-8601.' },
            tolerance_minutes: { type: 'number', description: 'Tolerance in minutes to match the administration timestamp (default 15).' },
          },
          required: ['drug'],
        },
        from: { type: 'string', description: 'Start of time range (UTC "YYYY-MM-DD HH:MM" or ISO-8601).' },
        to: { type: 'string', description: 'End of time range (UTC "YYYY-MM-DD HH:MM" or ISO-8601).' },
        specimen: { type: 'string', description: 'Optional specimen filter: blood, pleural, ascites, urine, csf, all.' },
        source: { type: 'string', enum: ['labevents', 'chartevents', 'all'], description: 'Lab source profile (default labevents, with automatic fallback to all if none found).' },
        limit: { type: 'number', description: 'Max results to return in series/range mode (default 50).' },
        queries: {
          type: 'array',
          description: 'Optional batch of lab queries across one or many patients (each item accepts the same fields plus optional id/n).',
          items: { type: 'object' },
        },
      },
    },
    run: async (args, h) => {
      const cache = { everything: new Map(), parsedObs: new Map(), admins: new Map() };
      if (Array.isArray(args.queries) && args.queries.length) {
        const results = [];
        for (const q of args.queries) {
          try {
            results.push(await runSingleQuery(q, h, cache));
          } catch (err) {
            results.push({ query_id: q.id ?? q.n ?? undefined, mrn: q.mrn, analyte_requested: q.analyte, error: err.message });
          }
        }
        return { branch: h.branch, batch_count: results.length, results };
      }
      const single = await runSingleQuery(args, h, cache);
      return { branch: h.branch, ...single };
    },
  },
];


const _KEEP_MAP = {"clinical_lab_query": "clinical_lab_query"};
export const tools = (_rawTools || [])
  .filter((t) => Object.prototype.hasOwnProperty.call(_KEEP_MAP, t.name))
  .map((t) => ({ ...t, name: _KEEP_MAP[t.name] }));
