// clinical_mar_reconcile: Unified historical MAR + Medication catalog resolver + cross-source (eMAR/ICU)
// deduplicated dose exposure ledger with route normalization and full FHIR provenance.
import {
  resolvePatient, loadEverything, loadMedCatalog, resolveMedAdmin,
  parseDrugSpec, matchesDrugSpec, deduplicateAdmins, normalizeRoute, parseTime, toUtc,
} from './_shared.mjs';

const round = (x, n = 2) => (x != null && Number.isFinite(x) ? Math.round(x * (10 ** n)) / (10 ** n) : null);

function summarizeTotals(records) {
  const byDrug = new Map();
  for (const r of records) {
    const key = `${r.canonical || r.name}|${r.route}|${(r.dose_unit || '').toLowerCase()}`;
    if (!byDrug.has(key)) {
      byDrug.set(key, {
        drug: r.name,
        canonical: r.canonical,
        route: r.route,
        unit: r.dose_unit || null,
        dose_count: 0,
        total_dose: 0,
        has_numeric_dose: false,
        first_utc: r.time_utc,
        last_utc: r.time_utc,
        sources: new Set(),
      });
    }
    const agg = byDrug.get(key);
    agg.dose_count += 1;
    if (r.dose_value != null) {
      agg.total_dose += r.dose_value;
      agg.has_numeric_dose = true;
    }
    if (r.time_utc && (!agg.first_utc || r.time_utc < agg.first_utc)) agg.first_utc = r.time_utc;
    if (r.time_utc && (!agg.last_utc || r.time_utc > agg.last_utc)) agg.last_utc = r.time_utc;
    for (const s of r.sources || [r.source]) agg.sources.add(s);
  }
  return [...byDrug.values()]
    .map((x) => ({
      drug: x.drug,
      canonical: x.canonical,
      route: x.route,
      dose_count: x.dose_count,
      total_dose: x.has_numeric_dose ? round(x.total_dose, 2) : null,
      unit: x.unit,
      first_utc: x.first_utc,
      last_utc: x.last_utc,
      sources: [...x.sources],
    }))
    .sort((a, b) => String(a.first_utc || '').localeCompare(String(b.first_utc || '')));
}

const _rawTools = [
  {
    name: 'clinical_mar_reconcile',
    description:
      'Reconcile historical and active MedicationAdministration records across both eMAR and ICU inputevents profiles, resolving cryptic formulary codes (e.g., BACTDS, ZOSY4FPB, FURO40I, VANC1F) via the hospital FHIR Medication catalog and linked MedicationRequest routes. Automatically filters non-given doses and deduplicates cross-profile eMAR/ICU duplicate recordings so cumulative doses (e.g., 24h IV furosemide mg) are never double-counted.',
    inputSchema: {
      type: 'object',
      properties: {
        mrn: { type: 'string', description: 'Patient MRN.' },
        patient_id: { type: 'string', description: 'Patient FHIR UUID.' },
        drug: { type: 'string', description: 'Filter to one medication name/code, optionally with route suffix like "furosemide (IV)" or "vancomycin (IV)".' },
        drugs: { type: 'array', items: { type: 'string' }, description: 'Filter to multiple medication names/codes.' },
        route: { type: 'string', description: 'Filter by normalized route (e.g., IV, PO, SC, IM, TOPICAL).' },
        from: { type: 'string', description: 'Window start in UTC ("YYYY-MM-DD HH:MM") or ISO-8601 (inclusive).' },
        to: { type: 'string', description: 'Window end in UTC ("YYYY-MM-DD HH:MM") or ISO-8601 (inclusive).' },
        encounter_id: { type: 'string', description: 'Optional FHIR Encounter ID to scope administrations.' },
        deduplicate_sources: { type: 'boolean', description: 'Deduplicate paired eMAR + ICU records of the same dose (default true).' },
        dedup_window_minutes: { type: 'number', description: 'Max minutes between eMAR and ICU entries to treat as same dose (default 30).' },
        include_not_given: { type: 'boolean', description: 'Include held/refused/not-done entries in list (default false; always reported in excluded count).' },
        limit: { type: 'number', description: 'Max individual administration rows to return (default 100; totals always aggregate all matches).' },
      },
    },
    run: async (args, h) => {
      const pt = await resolvePatient(h, { mrn: args.mrn, patient_id: args.patient_id });
      const [ev, medCatalog] = await Promise.all([loadEverything(h, pt.id), loadMedCatalog(h)]);
      const allResolved = ev.medAdmins.map((m) => resolveMedAdmin(m, ev.medRequestMap, medCatalog));

      const specs = [];
      if (args.drug) specs.push(parseDrugSpec(args.drug));
      for (const d of args.drugs || []) specs.push(parseDrugSpec(d));
      const wantRoute = args.route ? normalizeRoute(args.route) : null;
      const fromMs = parseTime(args.from);
      const toMs = parseTime(args.to);
      const encRef = args.encounter_id ? (args.encounter_id.startsWith('Encounter/') ? args.encounter_id : `Encounter/${args.encounter_id}`) : null;

      let matched = allResolved.filter((r) => {
        if (specs.length && !specs.some((sp) => matchesDrugSpec(r, sp))) return false;
        if (wantRoute && r.route !== wantRoute) return false;
        if (fromMs != null && (r.start_ms == null || r.start_ms < fromMs)) return false;
        if (toMs != null && (r.start_ms == null || r.start_ms > toMs)) return false;
        if (encRef && r.encounter_ref !== encRef) return false;
        return true;
      });

      const notGiven = matched.filter((r) => !r.administered);
      const given = matched.filter((r) => r.administered);
      const useDedup = args.deduplicate_sources !== false;
      const dedupWindow = Number(args.dedup_window_minutes) > 0 ? Number(args.dedup_window_minutes) : 30;
      const { deduplicated, dedup_pairs } = useDedup
        ? deduplicateAdmins(given, { windowMinutes: dedupWindow })
        : { deduplicated: given.map((r) => ({ ...r, sources: [r.source], provenance_refs: [r.ref] })), dedup_pairs: [] };

      const rawBySource = {
        emar: summarizeTotals(given.filter((r) => r.source === 'emar')),
        icu: summarizeTotals(given.filter((r) => r.source === 'icu')),
        other: summarizeTotals(given.filter((r) => r.source === 'other')),
      };

      const limit = Math.min(Math.max(Number(args.limit) || 100, 1), 500);
      const rowsToEmit = (args.include_not_given ? [...deduplicated, ...notGiven] : deduplicated)
        .sort((a, b) => (a.start_ms ?? 0) - (b.start_ms ?? 0))
        .slice(0, limit)
        .map((r) => ({
          drug: r.name,
          canonical: r.canonical,
          raw_code: r.raw_code,
          route: r.route,
          method: r.method,
          administered: r.administered,
          status: r.status,
          dose_value: r.dose_value,
          dose_unit: r.dose_unit,
          rate_value: r.rate_value,
          rate_unit: r.rate_unit,
          time_utc: r.time_utc,
          time_raw: r.time_raw,
          end_utc: r.end_utc,
          sources: r.sources || [r.source],
          provenance_refs: r.provenance_refs || [r.ref],
          request_ref: r.request_ref,
          encounter_ref: r.encounter_ref,
        }));

      return {
        branch: h.branch,
        mrn: pt.mrn,
        patient_id: pt.id,
        window: { from_utc: toUtc(fromMs), to_utc: toUtc(toMs), encounter_ref: encRef },
        counts: {
          total_mar_records_on_chart: allResolved.length,
          raw_given_matching: given.length,
          deduplicated_given_matching: deduplicated.length,
          cross_profile_duplicates_merged: dedup_pairs.length,
          excluded_not_given: notGiven.length,
          returned_rows: rowsToEmit.length,
        },
        deduplicated_totals: summarizeTotals(deduplicated),
        raw_totals_by_source: rawBySource,
        cross_profile_dedup_warning: dedup_pairs.length
          ? `${dedup_pairs.length} paired eMAR/ICU duplicate administration(s) merged within ${dedupWindow} min to prevent 2x dose double-counting.`
          : null,
        dedup_pairs: dedup_pairs.slice(0, 30),
        administrations: rowsToEmit,
      };
    },
  },
];


const _KEEP_MAP = {"clinical_mar_reconcile": "clinical_mar_reconcile"};
export const tools = (_rawTools || [])
  .filter((t) => Object.prototype.hasOwnProperty.call(_KEEP_MAP, t.name))
  .map((t) => ({ ...t, name: _KEEP_MAP[t.name] }));
