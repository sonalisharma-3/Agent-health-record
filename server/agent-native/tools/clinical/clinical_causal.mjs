// clinical_causal_exposure: Pharmacovigilance & adverse-event causal exposure graph engine.
// Scans verified MedicationAdministrations (eMAR + ICU + FHIR Medication catalog) in a pre-event
// lookback window, enforces route constraints, separates administered vs ordered-only drugs,
// ranks chronological first exposure, and flags known synergistic toxicity combinations.
import {
  resolvePatient, loadEverything, loadMedCatalog, resolveMedAdmin,
  parseDrugSpec, matchesDrugSpec, deduplicateAdmins, parseObservation,
  summarizeEncounter, parseTime, toUtc, HOUR_MS,
} from './_shared.mjs';

export const CLINICAL_PANELS = {
  nephrotoxins: [
    'vancomycin (IV)', 'piperacillin-tazobactam', 'gentamicin', 'tobramycin', 'amikacin',
    'ketorolac', 'ibuprofen', 'naproxen', 'lisinopril', 'enalapril', 'captopril',
    'losartan', 'valsartan', 'acyclovir', 'amphotericin B', 'trimethoprim-sulfamethoxazole',
    'tacrolimus', 'cyclosporine', 'colistin/polymyxin',
  ],
  hepatotoxins: [
    'acetaminophen', 'amiodarone', 'isoniazid', 'rifampin', 'valproate',
    'methotrexate', 'phenytoin', 'ketorolac', 'ibuprofen', 'naproxen', 'trimethoprim-sulfamethoxazole',
  ],
  hyperkalemia_agents: [
    'lisinopril', 'enalapril', 'captopril', 'losartan', 'valsartan', 'spironolactone',
    'trimethoprim-sulfamethoxazole', 'heparin', 'tacrolimus', 'cyclosporine', 'ketorolac', 'ibuprofen', 'naproxen',
  ],
  qtc_prolongers: ['amiodarone', 'haloperidol', 'ondansetron', 'azithromycin', 'levofloxacin', 'ciprofloxacin'],
  bleeding_agents: ['heparin', 'enoxaparin', 'warfarin', 'apixaban', 'rivaroxaban', 'ketorolac', 'ibuprofen', 'naproxen'],
};

const round = (x, n = 2) => (x != null && Number.isFinite(x) ? Math.round(x * (10 ** n)) / (10 ** n) : null);

function resolveMedRequestMeta(mr, medCatalog) {
  const catRef = mr.medicationReference?.reference ? medCatalog.byId.get(mr.medicationReference.reference) : null;
  const rawCode = mr.medicationCodeableConcept?.coding?.[0]?.code || '';
  const rawDisplay = mr.medicationCodeableConcept?.coding?.[0]?.display || mr.medicationCodeableConcept?.text || '';
  const catCode = rawCode ? medCatalog.byFormulary.get(rawCode.trim().toUpperCase()) : null;
  const name = catRef?.name || catCode?.name || rawDisplay || rawCode || mr.dosageInstruction?.[0]?.text || '';
  const rawRoute = mr.dosageInstruction?.[0]?.route?.coding?.[0]?.code || mr.dosageInstruction?.[0]?.route?.text || '';
  const authoredMs = parseTime(mr.authoredOn);
  return {
    id: mr.id,
    ref: `MedicationRequest/${mr.id}`,
    name,
    raw_code: rawCode,
    raw_display: rawDisplay,
    catalog_name: catRef?.name || catCode?.name || null,
    canonical: parseDrugSpec(name).canonical,
    route: parseDrugSpec(`${name} (${rawRoute || 'UNKNOWN'})`).requiredRoute || 'UNKNOWN',
    authored_ms: authoredMs,
    authored_utc: toUtc(authoredMs),
    status: mr.status || null,
  };
}

function detectSynergies(foundCanonicals, allWindowCanonicals) {
  const alerts = [];
  const has = (k) => foundCanonicals.has(k) || allWindowCanonicals.has(k);
  if (foundCanonicals.has('vancomycin') && foundCanonicals.has('piperacillin-tazobactam')) {
    alerts.push({
      combination: 'Vancomycin (IV) + Piperacillin-Tazobactam',
      severity: 'high',
      mechanism: 'Well-documented synergistic acute kidney injury risk compared to vancomycin + cefepime/meropenem.',
    });
  }
  const hasAceArb = ['lisinopril', 'enalapril', 'captopril', 'losartan', 'valsartan'].some((d) => has(d));
  const hasNsaid = ['ketorolac', 'ibuprofen', 'naproxen'].some((d) => has(d));
  const hasLoop = ['furosemide', 'bumetanide', 'torsemide'].some((d) => has(d));
  if (hasAceArb && hasNsaid && hasLoop) {
    alerts.push({
      combination: 'Triple Whammy (ACEi/ARB + NSAID + Loop Diuretic)',
      severity: 'high',
      mechanism: 'Combined afferent arteriolar vasoconstriction, efferent dilation, and volume depletion causing prerenal/intrinsic AKI.',
    });
  }
  if (foundCanonicals.has('vancomycin') && ['gentamicin', 'tobramycin', 'amikacin'].some((d) => foundCanonicals.has(d))) {
    alerts.push({
      combination: 'Vancomycin + Aminoglycoside',
      severity: 'high',
      mechanism: 'Additive proximal tubular nephrotoxicity.',
    });
  }
  return alerts;
}

const _rawTools = [
  {
    name: 'clinical_causal_exposure',
    description:
      'Build a chronological pharmacovigilance exposure graph of medications ADMINISTERED (via MedicationAdministration, resolving eMAR + ICU + FHIR Medication catalog + route) within a lookback window (default 72h) before a clinical index event (explicit event_time or auto-detected lab peak/nadir). Explicitly separates administered drugs from ordered-only drugs, identifies the first exposure in window, and flags synergistic toxicities (e.g., vancomycin + piperacillin-tazobactam).',
    inputSchema: {
      type: 'object',
      properties: {
        mrn: { type: 'string', description: 'Patient MRN.' },
        patient_id: { type: 'string', description: 'Patient FHIR UUID.' },
        event_time: { type: 'string', description: 'Index event timestamp in UTC ("YYYY-MM-DD HH:MM") or ISO-8601 (e.g., creatinine peak time). Optional if event_lab is provided.' },
        event_lab: { type: 'string', description: 'Optional lab analyte to auto-detect index event (e.g., "Creatinine").' },
        event_stat: { type: 'string', enum: ['peak', 'nadir'], description: 'Whether to auto-detect peak or nadir of event_lab (default peak).' },
        trigger_drug: { type: 'string', description: 'Optional trigger drug to scope auto-detected event_lab to the hospital encounter where trigger_drug was first given (e.g., "vancomycin (IV)").' },
        lookback_hours: { type: 'number', description: 'Lookback window before event_time in hours (default 72).' },
        panel: { type: 'string', enum: ['nephrotoxins', 'hepatotoxins', 'hyperkalemia_agents', 'qtc_prolongers', 'bleeding_agents'], description: 'Built-in clinical pharmacovigilance drug panel (default nephrotoxins if drug_list omitted).' },
        drug_list: { type: 'array', items: { type: 'string' }, description: 'Custom list of candidate culprit drugs (supports route constraints like "vancomycin (IV)"). Overrides panel when provided.' },
      },
    },
    run: async (args, h) => {
      const pt = await resolvePatient(h, { mrn: args.mrn, patient_id: args.patient_id });
      const [ev, medCatalog] = await Promise.all([loadEverything(h, pt.id), loadMedCatalog(h)]);
      const allAdmins = ev.medAdmins.map((m) => resolveMedAdmin(m, ev.medRequestMap, medCatalog));
      const givenAdmins = allAdmins.filter((a) => a.administered && a.start_ms != null);

      let eventMs = parseTime(args.event_time);
      let eventMeta = eventMs != null ? { source: 'explicit', time_utc: toUtc(eventMs) } : null;

      if (eventMs == null && args.event_lab) {
        const encSummaries = ev.encounters.map(summarizeEncounter);
        let scopeEnc = null;
        if (args.trigger_drug) {
          const tSpec = parseDrugSpec(args.trigger_drug);
          const firstTrig = givenAdmins.filter((a) => matchesDrugSpec(a, tSpec)).sort((a, b) => a.start_ms - b.start_ms)[0];
          if (firstTrig) {
            scopeEnc = encSummaries.find((e) => e.ref === firstTrig.encounter_ref && e.kind === 'hospital')
              || encSummaries.find((e) => e.kind === 'hospital' && e.start_ms != null && e.end_ms != null && firstTrig.start_ms >= e.start_ms - 6 * HOUR_MS && firstTrig.start_ms <= e.end_ms + 6 * HOUR_MS)
              || encSummaries.find((e) => e.ref === firstTrig.encounter_ref) || null;
          }
        }
        const want = String(args.event_lab).toLowerCase().trim();
        const labs = ev.observations
          .map((o) => parseObservation(o, ev.specimenMap))
          .filter((o) => o.value != null && o.time_ms != null && (o.specimen_type === 'blood' || o.specimen_type === 'unspecified') && o.display.toLowerCase().includes(want))
          .filter((o) => !scopeEnc || (o.time_ms >= scopeEnc.start_ms && o.time_ms <= scopeEnc.end_ms));
        if (!labs.length) throw new Error(`No ${args.event_lab} results found to anchor index event`);
        const isNadir = args.event_stat === 'nadir';
        labs.sort((a, b) => (isNadir ? a.value - b.value : b.value - a.value) || a.time_ms - b.time_ms);
        const chosen = labs[0];
        eventMs = chosen.time_ms;
        eventMeta = {
          source: `auto_${isNadir ? 'nadir' : 'peak'}`,
          analyte: chosen.display,
          value: chosen.value,
          unit: chosen.unit,
          time_utc: chosen.time_utc,
          observation_ref: chosen.ref,
          encounter_ref: scopeEnc?.ref || chosen.encounter_ref,
        };
      }
      if (eventMs == null) throw new Error('Provide event_time (UTC "YYYY-MM-DD HH:MM" or ISO) or event_lab');

      const lookbackHours = Number(args.lookback_hours) > 0 ? Number(args.lookback_hours) : 72;
      const winStartMs = eventMs - lookbackHours * HOUR_MS;
      const windowAdmins = givenAdmins.filter((a) => a.start_ms >= winStartMs && a.start_ms <= eventMs);
      const windowCanonicals = new Set(windowAdmins.map((a) => a.canonical).filter(Boolean));

      const panelName = args.drug_list?.length ? 'custom' : (args.panel || 'nephrotoxins');
      const drugList = args.drug_list?.length ? args.drug_list : (CLINICAL_PANELS[panelName] || CLINICAL_PANELS.nephrotoxins);
      const specs = drugList.map(parseDrugSpec);

      const administeredMatches = [];
      const orderedOnly = [];
      const foundCanonicals = new Set();

      const resolvedRequests = ev.medRequests.map((mr) => resolveMedRequestMeta(mr, medCatalog));

      for (const spec of specs) {
        const rawHits = windowAdmins.filter((a) => matchesDrugSpec(a, spec)).sort((a, b) => a.start_ms - b.start_ms);
        if (rawHits.length) {
          const { deduplicated, dedup_pairs } = deduplicateAdmins(rawHits, { windowMinutes: 30 });
          const first = rawHits[0];
          const last = rawHits.at(-1);
          foundCanonicals.add(spec.canonical || first.canonical);
          administeredMatches.push({
            name: spec.raw,
            canonical: spec.canonical,
            first_in_window: first.time_utc,
            first_in_window_raw: first.time_raw,
            hours_before_event: round((eventMs - first.start_ms) / HOUR_MS, 2),
            last_in_window: last.time_utc,
            deduplicated_doses_in_window: deduplicated.length,
            raw_records_in_window: rawHits.length,
            cross_profile_duplicates_merged: dedup_pairs.length,
            routes: [...new Set(rawHits.map((r) => r.route))],
            matched_labels: [...new Set(rawHits.map((r) => `${r.name}${r.raw_code && r.raw_code !== r.name ? ` [${r.raw_code}]` : ''} (${r.source})`))],
            first_provenance_ref: first.ref,
            provenance_refs: deduplicated.slice(0, 10).flatMap((d) => d.provenance_refs),
          });
        } else {
          // Check if ordered (MedicationRequest) in window without administration
          const reqHits = resolvedRequests.filter((mr) => {
            if (mr.authored_ms != null && (mr.authored_ms < winStartMs - 24 * HOUR_MS || mr.authored_ms > eventMs)) return false;
            return matchesDrugSpec(mr, spec);
          });
          if (reqHits.length) {
            orderedOnly.push({
              name: spec.raw,
              status: 'ordered_only_not_administered_in_window',
              order_count: reqHits.length,
              sample_order_ref: reqHits[0].ref,
              authored_utc: reqHits[0].authored_utc,
            });
          }
        }
      }

      administeredMatches.sort((a, b) => a.first_in_window.localeCompare(b.first_in_window));
      const synergies = detectSynergies(foundCanonicals, windowCanonicals);

      return {
        branch: h.branch,
        mrn: pt.mrn,
        patient_id: pt.id,
        panel: panelName,
        index_event: eventMeta,
        window_utc: { from: toUtc(winStartMs), to: toUtc(eventMs), lookback_hours: lookbackHours },
        total_mar_records_in_window: windowAdmins.length,
        drugs: administeredMatches,
        first: administeredMatches[0]?.name || null,
        first_time_utc: administeredMatches[0]?.first_in_window || null,
        ordered_only_not_administered: orderedOnly,
        synergy_alerts: synergies,
        panel_checked_count: specs.length,
      };
    },
  },
];


const _KEEP_MAP = {"clinical_causal_exposure": "clinical_causal_exposure"};
export const tools = (_rawTools || [])
  .filter((t) => Object.prototype.hasOwnProperty.call(_KEEP_MAP, t.name))
  .map((t) => ({ ...t, name: _KEEP_MAP[t.name] }));
