// Shared clinical data layer for all clinical_* agent-native MCP tools.
// Accesses hospital records strictly via the platform's own HTTP APIs (h.api / h.fhir).
// Exports empty tools array so the tool loader skips registering helpers as tools.

export const tools = [];

const HOUR_MS = 3600 * 1000;
const DAY_MS = 24 * HOUR_MS;
const MIN_MS = 60 * 1000;

export { MIN_MS, HOUR_MS, DAY_MS };

// ---------- Timestamps & Age ----------

/** Parse ISO-8601 or "YYYY-MM-DD HH:MM[:SS]" (treated as UTC, matching EHR display). */
export function parseTime(input) {
  if (input == null || input === '') return null;
  if (typeof input === 'number' && Number.isFinite(input)) return input;
  const s = String(input).trim();
  if (!s) return null;
  // Already has timezone Z or +/-HH:MM
  if (/[zZ]$|[+-]\d{2}:?\d{2}$/.test(s)) {
    const ms = Date.parse(s);
    return Number.isNaN(ms) ? null : ms;
  }
  // Bare "YYYY-MM-DD HH:MM" or "YYYY-MM-DDTHH:MM(:SS)?" -> interpret as UTC
  const m = s.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})(?::(\d{2}))?(?:\.(\d+))?$/);
  if (m) {
    const iso = `${m[1]}T${m[2]}:${m[3] || '00'}${m[4] ? `.${m[4]}` : ''}Z`;
    const ms = Date.parse(iso);
    return Number.isNaN(ms) ? null : ms;
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const ms = Date.parse(`${s}T00:00:00Z`);
    return Number.isNaN(ms) ? null : ms;
  }
  const ms = Date.parse(s);
  return Number.isNaN(ms) ? null : ms;
}

export function toUtc(input) {
  const ms = parseTime(input);
  if (ms == null) return null;
  return new Date(ms).toISOString().slice(0, 16).replace('T', ' ');
}

export function toUtcIso(input) {
  const ms = parseTime(input);
  if (ms == null) return null;
  return new Date(ms).toISOString();
}

/** Exact chronological age in years at a target timestamp, immune to EHR century-shift. */
export function computeAgeYears(birthDateStr, atInput) {
  if (!birthDateStr || !atInput) return null;
  const bm = String(birthDateStr).match(/^(\d{4})-(\d{2})-(\d{2})/);
  const atMs = parseTime(atInput);
  if (!bm || atMs == null) return null;
  const at = new Date(atMs);
  const by = Number(bm[1]);
  const bmo = Number(bm[2]);
  const bd = Number(bm[3]);
  const ay = at.getUTCFullYear();
  const amo = at.getUTCMonth() + 1;
  const ad = at.getUTCDate();
  let years = ay - by;
  if (amo < bmo || (amo === bmo && ad < bd)) years -= 1;
  const birthMs = Date.UTC(by, bmo - 1, bd);
  const exact = Math.round(((atMs - birthMs) / (365.2425 * DAY_MS)) * 100) / 100;
  return { years, exact, birthDate: `${bm[1]}-${bm[2]}-${bm[3]}`, at_utc: toUtc(atMs) };
}

// ---------- Patient Resolution & Compartment Loading ----------

const patientListCache = new Map(); // branch -> { at, patients }
const medCatalogCache = new Map();  // branch -> { at, byId, byFormulary, byNdc, all }
const CACHE_TTL_MS = 60 * 1000;

export async function listPatients(h) {
  const key = h.branch || 'main';
  const hit = patientListCache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.patients;
  const res = await h.api('/auth/patients');
  const patients = res?.patients || [];
  patientListCache.set(key, { at: Date.now(), patients });
  return patients;
}

export async function resolvePatient(h, { mrn, patient_id } = {}) {
  const patients = await listPatients(h);
  let found = null;
  if (patient_id) {
    const cleanId = String(patient_id).replace(/^Patient\//, '').trim();
    found = patients.find((p) => p.id === cleanId) || null;
    if (!found) {
      try {
        const pt = await h.fhir(`Patient/${cleanId}`);
        if (pt?.id) {
          const m = pt.identifier?.find((i) => i.type?.coding?.some((c) => c.code === 'MR'))?.value ?? pt.identifier?.[0]?.value ?? null;
          return { id: pt.id, mrn: m, gender: pt.gender || null, birthDate: pt.birthDate || null, family: pt.name?.[0]?.family || '' };
        }
      } catch { /* fall through */ }
    }
  }
  if (!found && mrn) {
    const want = String(mrn).trim().toUpperCase();
    found = patients.find((p) => String(p.mrn || '').trim().toUpperCase() === want) || null;
    if (!found) {
      try {
        const bundle = await h.fhir(`Patient?identifier=${encodeURIComponent(String(mrn).trim())}`);
        const pt = bundle?.entry?.[0]?.resource;
        if (pt?.id) {
          return { id: pt.id, mrn: String(mrn).trim(), gender: pt.gender || null, birthDate: pt.birthDate || null, family: pt.name?.[0]?.family || '' };
        }
      } catch { /* fall through */ }
    }
  }
  if (!found) {
    throw new Error(`Patient not found on branch "${h.branch}" for ${mrn ? `MRN ${mrn}` : `patient_id ${patient_id}`}`);
  }
  return found;
}

/** Loads complete patient compartment via $everything (avoids FHIR search 500-row truncation). */
export async function loadEverything(h, patientId) {
  const bundle = await h.fhir(`Patient/${patientId}/$everything`);
  const all = (bundle?.entry || []).map((e) => e.resource).filter(Boolean);
  const byType = (t) => all.filter((r) => r.resourceType === t);
  const patient = byType('Patient')[0] || null;
  const specimens = byType('Specimen');
  const specimenMap = new Map(specimens.map((s) => [`Specimen/${s.id}`, s]));
  const medRequests = byType('MedicationRequest');
  const medRequestMap = new Map(medRequests.map((m) => [`MedicationRequest/${m.id}`, m]));
  const encounters = byType('Encounter');
  const encounterMap = new Map(encounters.map((e) => [`Encounter/${e.id}`, e]));
  return {
    patient,
    all,
    observations: byType('Observation'),
    specimens,
    specimenMap,
    encounters,
    encounterMap,
    conditions: byType('Condition'),
    medRequests,
    medRequestMap,
    medAdmins: byType('MedicationAdministration'),
    medDispenses: byType('MedicationDispense'),
    studies: byType('ImagingStudy'),
    reports: byType('DiagnosticReport'),
    docs: byType('DocumentReference'),
    procedures: byType('Procedure'),
  };
}

// ---------- Authoritative FHIR Medication Catalog ----------

export async function loadMedCatalog(h) {
  const key = h.branch || 'main';
  const hit = medCatalogCache.get(key);
  if (hit && Date.now() - hit.at < 5 * CACHE_TTL_MS) return hit;
  const byId = new Map();
  const byFormulary = new Map();
  const byNdc = new Map();
  try {
    const bundle = await h.fhir('Medication?_count=2000');
    const meds = (bundle?.entry || []).map((e) => e.resource).filter(Boolean);
    for (const m of meds) {
      const ids = m.identifier || [];
      const name = ids.find((i) => /medication-name/i.test(i.system || ''))?.value
        || m.code?.text
        || m.code?.coding?.[0]?.display
        || null;
      const formularyCode = ids.find((i) => /formulary-drug-cd/i.test(i.system || ''))?.value || null;
      const ndc = ids.find((i) => /ndc/i.test(i.system || ''))?.value || m.code?.coding?.[0]?.code || null;
      const rec = { id: m.id, name, formularyCode, ndc };
      byId.set(`Medication/${m.id}`, rec);
      if (formularyCode) {
        const k = formularyCode.trim().toUpperCase();
        if (!byFormulary.has(k) || (!byFormulary.get(k).name && name)) byFormulary.set(k, rec);
      }
      if (ndc) byNdc.set(String(ndc).trim(), rec);
    }
  } catch { /* catalog optional if unavailable */ }
  const out = { at: Date.now(), byId, byFormulary, byNdc };
  medCatalogCache.set(key, out);
  return out;
}

// ---------- Drug Normalization, Synonym Resolution & Route Parsing ----------

export const DRUG_SYNONYMS = {
  vancomycin: ['vancomycin', 'vancocin', 'vanc'],
  'piperacillin-tazobactam': ['piperacillin-tazobactam', 'piperacillin/tazobactam', 'piperacillin', 'tazobactam', 'zosyn', 'zosy', 'pip-tazo', 'piptazo'],
  gentamicin: ['gentamicin', 'garamycin', 'gent'],
  tobramycin: ['tobramycin', 'nebcin', 'tobra'],
  amikacin: ['amikacin', 'amikin', 'amik'],
  ketorolac: ['ketorolac', 'toradol', 'keto'],
  ibuprofen: ['ibuprofen', 'motrin', 'advil'],
  naproxen: ['naproxen', 'naprosyn', 'aleve'],
  lisinopril: ['lisinopril', 'prinivil', 'zestril'],
  enalapril: ['enalapril', 'enalaprilat', 'vasotec'],
  captopril: ['captopril', 'capoten'],
  losartan: ['losartan', 'cozaar'],
  valsartan: ['valsartan', 'diovan'],
  acyclovir: ['acyclovir', 'zovirax', 'acyc'],
  'amphotericin b': ['amphotericin b', 'amphotericin', 'ambisome', 'abelcet', 'amph'],
  'trimethoprim-sulfamethoxazole': ['trimethoprim-sulfamethoxazole', 'trimethoprim/sulfamethoxazole', 'sulfamethoxazole-trimethoprim', 'sulfamethoxazole/trimethoprim', 'sulfameth/trimethoprim', 'bactrim', 'septra', 'tmp-smx', 'tmp/smx', 'cotrimoxazole', 'bactds', 'bactss', 'bacti'],
  tacrolimus: ['tacrolimus', 'prograf', 'fk506', 'tacro'],
  cyclosporine: ['cyclosporine', 'neoral', 'sandimmune', 'gengraf', 'cyclo'],
  'colistin/polymyxin': ['colistin', 'colistimethate', 'polymyxin', 'polymyxin b', 'colymycin'],
  furosemide: ['furosemide', 'lasix', 'furo'],
  bumetanide: ['bumetanide', 'bumex', 'bume'],
  torsemide: ['torsemide', 'demadex', 'tors'],
  phenytoin: ['phenytoin', 'dilantin', 'fosphenytoin', 'cerebyx', 'pheny'],
  midodrine: ['midodrine', 'proamatine', 'mido'],
  'nacl 0.9%': ['nacl 0.9%', '0.9% sodium chloride', 'sodium chloride 0.9%', 'normal saline', 'nslv', 'naclflush', '0.9% nacl'],
  'dextrose 5%': ['dextrose 5%', 'd5w', '5% dextrose', 'd5'],
  'free water': ['free water', 'sterile water', 'water'],
  'influenza vaccine quadrivalent': ['influenza vaccine quadrivalent', 'influenza virus vaccine', 'flu vaccine', 'fluzone', 'flulaval', 'fluvirin'],
  acetaminophen: ['acetaminophen', 'tylenol', 'apap', 'ofirmev'],
  heparin: ['heparin', 'heppremix', 'hepa'],
  spironolactone: ['spironolactone', 'aldactone'],
  amiodarone: ['amiodarone', 'cordarone', 'pacerone'],
  haloperidol: ['haloperidol', 'haldol'],
  ondansetron: ['ondansetron', 'zofran'],
  azithromycin: ['azithromycin', 'zithromax'],
  levofloxacin: ['levofloxacin', 'levaquin'],
  ciprofloxacin: ['ciprofloxacin', 'cipro'],
  isoniazid: ['isoniazid', 'inh'],
  rifampin: ['rifampin', 'rifadin'],
  valproate: ['valproate', 'valproic acid', 'depakote', 'depacon'],
  methotrexate: ['methotrexate', 'mtx'],
  warfarin: ['warfarin', 'coumadin'],
  enoxaparin: ['enoxaparin', 'lovenox'],
  apixaban: ['apixaban', 'eliquis'],
  rivaroxaban: ['rivaroxaban', 'xarelto'],
};

const FORMULARY_PREFIX_HINTS = [
  [/^VANC/i, 'Vancomycin'],
  [/^ZOSY/i, 'Piperacillin-Tazobactam'],
  [/^BACT/i, 'Sulfamethoxazole/Trimethoprim'],
  [/^FURO/i, 'Furosemide'],
  [/^BUME/i, 'Bumetanide'],
  [/^GENT/i, 'Gentamicin'],
  [/^TOBR/i, 'Tobramycin'],
  [/^AMIK/i, 'Amikacin'],
  [/^KETO/i, 'Ketorolac'],
  [/^IBUP/i, 'Ibuprofen'],
  [/^NAPR/i, 'Naproxen'],
  [/^LISI/i, 'Lisinopril'],
  [/^ENAL/i, 'Enalapril'],
  [/^CAPT/i, 'Captopril'],
  [/^LOSA/i, 'Losartan'],
  [/^VALS/i, 'Valsartan'],
  [/^ACYC/i, 'Acyclovir'],
  [/^AMPH/i, 'Amphotericin B'],
  [/^TACR/i, 'Tacrolimus'],
  [/^CYCL/i, 'Cyclosporine'],
  [/^COLI|^POLY/i, 'Colistin/Polymyxin'],
  [/^DILA|^PHEN\d/i, 'Phenytoin'],
  [/^MIDO/i, 'Midodrine'],
];

export function normalizeRoute(rawRoute, rawMethod, formularyCode, reqText) {
  const r = String(rawRoute || '').trim().toUpperCase();
  const m = String(rawMethod || '').trim().toUpperCase();
  const f = String(formularyCode || '').trim().toUpperCase();
  const t = String(reqText || '').trim().toUpperCase();

  if (/\b(IV|IVP|IVPB|IV DRIP|IV BOLUS|INTRAVENOUS|IV PUSH|DRUG PUSH|CONTINUOUS IV|CONTINUOUS MED)\b/.test(r)) return 'IV';
  if (/\b(PO|PO\/NG|ORAL|NG|OG|PEG|GT|ENTERAL|TUBE|SL|SUBLINGUAL)\b/.test(r)) return 'PO';
  if (/\b(SC|SQ|SUBQ|SUBCUTANEOUS)\b/.test(r)) return 'SC';
  if (/\b(IM|INTRAMUSCULAR)\b/.test(r)) return 'IM';
  if (/\b(TP|TOPICAL|TRANSDERMAL|PATCH|TD)\b/.test(r)) return 'TOPICAL';
  if (/\b(OU|OD|OS|BOTH EYES|OPHTHALMIC|EYE)\b/.test(r)) return 'OPHTHALMIC';
  if (/\b(IH|INH|NEB|INHAL)\b/.test(r)) return 'INHALED';
  if (/\b(PR|RECTAL|SUPP)\b/.test(r)) return 'RECTAL';

  // Fallback to ICU method
  if (/DRUG PUSH|CONTINUOUS IV|CONTINUOUS MED|IV BOLUS|PIGGYBACK|ADMINISTERED BOLUS FROM IV DRIP/.test(m)) return 'IV';
  if (/ORAL|PO INTAKE|GASTRIC/.test(m)) return 'PO';

  // Fallback to formulary / container hints when route not explicit
  if (/(PREMIX|BAG|VIAL|IVPB|SYRINGE|FLUSH|AMPULE)/.test(t) && !/SYRINGE.*ORAL/.test(t)) return 'IV';
  if (/TABLET|CAPSULE|CUP|PACKET|SUSPENSION/.test(t)) return 'PO';
  if (/^FURO\d+I$|^VANC\d|^ZOSY|^CEFE|^METR\d+PM|^PANT\d+I$|^ACET\d+I$/.test(f)) return 'IV';
  return r || 'UNKNOWN';
}

export function canonicalDrugKey(name) {
  const s = String(name || '').toLowerCase().trim();
  if (!s) return '';
  for (const [canon, syns] of Object.entries(DRUG_SYNONYMS)) {
    for (const syn of syns) {
      if (syn.length <= 4) {
        if (s === syn || new RegExp(`\\b${escapeRegex(syn)}\\b`, 'i').test(s)) return canon;
      } else if (s.includes(syn)) {
        return canon;
      }
    }
  }
  return s.replace(/\s*\([^)]*\)\s*/g, ' ').replace(/[^a-z0-9.%/-]+/g, ' ').trim();
}

export function escapeRegex(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Resolves a MedicationAdministration into a clean, normalized object with full provenance. */
export function resolveMedAdmin(ma, medRequestMap, medCatalog) {
  const prof = (ma.meta?.profile?.[0] || '').split('/').pop() || '';
  const source = prof.includes('icu') ? 'icu' : prof.includes('medication-administration') ? 'emar' : 'other';

  const req = ma.request?.reference ? medRequestMap.get(ma.request.reference) : null;
  const coding = ma.medicationCodeableConcept?.coding?.[0] || {};
  const rawCode = coding.code || '';
  const rawDisplay = coding.display || ma.medicationCodeableConcept?.text || '';

  const catFromMaRef = ma.medicationReference?.reference ? medCatalog.byId.get(ma.medicationReference.reference) : null;
  const catFromReqRef = req?.medicationReference?.reference ? medCatalog.byId.get(req.medicationReference.reference) : null;
  const catFromCode = rawCode ? medCatalog.byFormulary.get(rawCode.trim().toUpperCase()) : null;
  const reqCode = req?.medicationCodeableConcept?.coding?.[0]?.code || '';
  const reqDisplay = req?.medicationCodeableConcept?.coding?.[0]?.display || req?.medicationCodeableConcept?.text || '';
  const catFromReqCode = reqCode ? medCatalog.byFormulary.get(reqCode.trim().toUpperCase()) : null;

  let resolvedName = catFromMaRef?.name
    || catFromReqRef?.name
    || catFromCode?.name
    || catFromReqCode?.name
    || rawDisplay
    || reqDisplay
    || (reqCode && !/^\d+$/.test(reqCode) ? reqCode : '')
    || rawCode;

  // If resolvedName is still a cryptic formulary code, apply known prefix hints
  if (resolvedName === rawCode && /^[A-Z0-9./-]{3,14}$/.test(rawCode)) {
    for (const [re, hint] of FORMULARY_PREFIX_HINTS) {
      if (re.test(rawCode)) { resolvedName = hint; break; }
    }
  }

  const rawRoute = ma.dosage?.route?.coding?.[0]?.code
    || ma.dosage?.route?.text
    || req?.dosageInstruction?.[0]?.route?.coding?.[0]?.code
    || req?.dosageInstruction?.[0]?.route?.text
    || '';
  const rawMethod = ma.dosage?.method?.coding?.[0]?.code || ma.dosage?.method?.text || '';
  const reqText = req?.dosageInstruction?.[0]?.text || '';
  const route = normalizeRoute(rawRoute, rawMethod, rawCode, reqText);

  const effRaw = ma.effectiveDateTime || ma.effectivePeriod?.start || null;
  const endRaw = ma.effectivePeriod?.end || null;
  const startMs = parseTime(effRaw);
  const endMs = parseTime(endRaw);

  const doseVal = ma.dosage?.dose?.value != null ? Number(ma.dosage.dose.value) : null;
  const doseUnit = ma.dosage?.dose?.unit || ma.dosage?.dose?.code || null;
  const rateVal = ma.dosage?.rateQuantity?.value != null ? Number(ma.dosage.rateQuantity.value) : null;
  const rateUnit = ma.dosage?.rateQuantity?.unit || ma.dosage?.rateQuantity?.code || null;

  const status = ma.status || 'unknown';
  const notGivenMethod = /not given|refused|held|not administered|canceled|cancelled/i.test(rawMethod);
  const administered = !['not-done', 'entered-in-error', 'stopped'].includes(status) && !notGivenMethod;

  return {
    id: ma.id,
    ref: `MedicationAdministration/${ma.id}`,
    request_ref: ma.request?.reference || null,
    encounter_ref: ma.context?.reference || req?.encounter?.reference || null,
    source,
    status,
    administered,
    name: resolvedName,
    canonical: canonicalDrugKey(resolvedName || rawCode),
    raw_code: rawCode || null,
    raw_display: rawDisplay || null,
    catalog_name: catFromMaRef?.name || catFromReqRef?.name || catFromCode?.name || null,
    route,
    raw_route: rawRoute || null,
    method: rawMethod || null,
    dose_value: doseVal != null && Number.isFinite(doseVal) ? Math.round(doseVal * 1000) / 1000 : null,
    dose_unit: doseUnit,
    rate_value: rateVal != null && Number.isFinite(rateVal) ? Math.round(rateVal * 1000) / 1000 : null,
    rate_unit: rateUnit,
    time_utc: toUtc(startMs),
    time_raw: effRaw,
    end_utc: toUtc(endMs),
    start_ms: startMs,
    end_ms: endMs,
  };
}

/** Matches a resolved med record (or MedicationRequest) against a user drug query (optionally with "(IV)" / "(PO)" route constraint). */
export function parseDrugSpec(spec) {
  const s = String(spec || '').trim();
  const routeMatch = s.match(/\((IV|PO|ORAL|SC|SQ|IM|TOPICAL|INHALED|OPHTHALMIC|RECTAL)\)\s*$/i);
  const requiredRoute = routeMatch ? normalizeRoute(routeMatch[1]) : null;
  const baseName = routeMatch ? s.slice(0, routeMatch.index).trim() : s;
  const canonical = canonicalDrugKey(baseName);
  const aliases = new Set([baseName.toLowerCase()]);
  if (canonical) {
    aliases.add(canonical);
    for (const syn of DRUG_SYNONYMS[canonical] || []) aliases.add(syn.toLowerCase());
  }
  // Support slash alternatives like "colistin/polymyxin"
  if (baseName.includes('/')) {
    for (const part of baseName.split('/')) {
      const p = part.trim().toLowerCase();
      if (p.length >= 3) aliases.add(p);
    }
  }
  return { raw: s, baseName, canonical, requiredRoute, aliases: [...aliases] };
}

export function matchesDrugSpec(rec, spec) {
  if (spec.requiredRoute && rec.route !== spec.requiredRoute) return false;
  if (spec.canonical && rec.canonical && rec.canonical === spec.canonical) return true;
  const hay = [rec.name, rec.catalog_name, rec.raw_display, rec.raw_code].filter(Boolean).join(' | ').toLowerCase();
  if (!hay) return false;
  for (const a of spec.aliases) {
    if (!a) continue;
    if (a.length <= 4) {
      if (new RegExp(`\\b${escapeRegex(a)}`, 'i').test(hay)) return true;
    } else if (hay.includes(a)) {
      return true;
    }
  }
  return false;
}

/**
 * Deduplicates cross-profile (eMAR <-> ICU inputevents) paired administrations of the same drug
 * within windowMinutes and compatible dose (within 5% or 1 unit), never deduplicating within the same source.
 */
export function deduplicateAdmins(records, { windowMinutes = 30 } = {}) {
  const sorted = [...records].filter((r) => r.start_ms != null).sort((a, b) => a.start_ms - b.start_ms);
  const used = new Set();
  const deduplicated = [];
  const dedupPairs = [];
  const windowMs = windowMinutes * MIN_MS;

  for (let i = 0; i < sorted.length; i += 1) {
    if (used.has(i)) continue;
    const a = sorted[i];
    let pairedIdx = -1;
    if (a.source === 'emar' || a.source === 'icu') {
      const otherSource = a.source === 'emar' ? 'icu' : 'emar';
      for (let j = i + 1; j < sorted.length; j += 1) {
        if (used.has(j)) continue;
        const b = sorted[j];
        if (b.start_ms - a.start_ms > windowMs) break;
        if (b.source !== otherSource) continue;
        if (b.canonical !== a.canonical) continue;
        // Dose compatibility check (if both have numeric dose in compatible units)
        if (a.dose_value != null && b.dose_value != null && String(a.dose_unit || '').toLowerCase() === String(b.dose_unit || '').toLowerCase()) {
          const diff = Math.abs(a.dose_value - b.dose_value);
          const tol = Math.max(1, 0.05 * Math.max(Math.abs(a.dose_value), Math.abs(b.dose_value)));
          if (diff > tol) continue;
        }
        pairedIdx = j;
        break;
      }
    }
    if (pairedIdx >= 0) {
      const b = sorted[pairedIdx];
      used.add(pairedIdx);
      const merged = {
        ...a,
        deduplicated_with: b.ref,
        sources: [a.source, b.source],
        provenance_refs: [a.ref, b.ref],
        dose_value: a.dose_value != null ? Math.round(a.dose_value * 100) / 100 : b.dose_value != null ? Math.round(b.dose_value * 100) / 100 : null,
      };
      deduplicated.push(merged);
      dedupPairs.push({
        kept: a.ref,
        paired_duplicate: b.ref,
        drug: a.name,
        delta_minutes: Math.round((b.start_ms - a.start_ms) / MIN_MS),
        doses: [`${a.dose_value ?? '?'} ${a.dose_unit || ''} (${a.source})`, `${b.dose_value ?? '?'} ${b.dose_unit || ''} (${b.source})`],
      });
    } else {
      deduplicated.push({ ...a, sources: [a.source], provenance_refs: [a.ref] });
    }
  }
  return { deduplicated, dedup_pairs: dedupPairs };
}

// ---------- Observation Parsing, Censored Values & Reference Flags ----------

export function parseCensoredValue(str) {
  if (typeof str !== 'string') return null;
  const s = str.trim();
  let m = s.match(/^(?:LESS\s+THAN|UNDER|BELOW|<)\s*=?\s*([0-9]+(?:\.[0-9]+)?)/i);
  if (m) return { op: s.includes('<=') ? '<=' : '<', bound: Number(m[1]), raw: s };
  m = s.match(/^(?:GREATER\s+THAN|MORE\s+THAN|OVER|ABOVE|>)\s*=?\s*([0-9]+(?:\.[0-9]+)?)/i);
  if (m) return { op: s.includes('>=') ? '>=' : '>', bound: Number(m[1]), raw: s };
  return null;
}

export function inferSpecimenType(o, specimenMap) {
  const sp = o.specimen?.reference ? specimenMap.get(o.specimen.reference) : null;
  const spCoding = sp?.type?.coding?.[0];
  const spText = (spCoding?.display || spCoding?.code || sp?.type?.text || '').trim();
  const disp = (o.code?.coding?.[0]?.display || o.code?.text || '').trim();
  const combo = `${spText} ${disp}`.toLowerCase();
  if (/pleural/.test(combo)) return 'pleural';
  if (/ascit|peritoneal/.test(combo)) return 'ascites';
  if (/csf|cerebrospinal/.test(combo)) return 'csf';
  if (/synovial|joint/.test(combo)) return 'synovial';
  if (/urine/.test(combo)) return 'urine';
  if (/blood|serum|plasma/.test(combo)) return 'blood';
  return spText ? spText.toLowerCase() : 'unspecified';
}

export function computeRefFlag(value, refLow, refHigh, interpCode, censored = null) {
  if (value != null && Number.isFinite(value)) {
    if (refLow != null && value < refLow) return 'low';
    if (refHigh != null && value > refHigh) return 'high';
    if (refLow != null || refHigh != null) return 'normal';
  }
  if (censored) {
    if ((censored.op === '<' || censored.op === '<=') && refLow != null && censored.bound <= refLow) return 'low';
    if ((censored.op === '>' || censored.op === '>=') && refHigh != null && censored.bound >= refHigh) return 'high';
  }
  const c = String(interpCode || '').toUpperCase();
  if (c === 'L' || c === 'LL') return 'low';
  if (c === 'H' || c === 'HH') return 'high';
  if (c === 'N') return 'normal';
  return 'no_reference_range';
}

export function parseObservation(o, specimenMap) {
  const coding = o.code?.coding?.[0] || {};
  const display = coding.display || o.code?.text || coding.code || 'Unknown';
  const code = coding.code || null;
  const value = o.valueQuantity?.value != null && Number.isFinite(Number(o.valueQuantity.value)) ? Number(o.valueQuantity.value) : null;
  const unit = o.valueQuantity?.unit || o.valueQuantity?.code || o.referenceRange?.[0]?.high?.unit || o.referenceRange?.[0]?.low?.unit || null;
  const valueString = o.valueString ?? o.valueCodeableConcept?.text ?? o.valueCodeableConcept?.coding?.[0]?.display ?? null;
  const noteText = o.note?.[0]?.text || null;
  const censored = value == null ? parseCensoredValue(valueString || noteText || '') : null;

  const rr = o.referenceRange?.[0] || null;
  const refLow = rr?.low?.value != null ? Number(rr.low.value) : null;
  const refHigh = rr?.high?.value != null ? Number(rr.high.value) : null;
  const interpCode = o.interpretation?.[0]?.coding?.[0]?.code || null;
  const flag = computeRefFlag(value, refLow, refHigh, interpCode, censored);

  const effRaw = o.effectiveDateTime || o.issued || null;
  const effMs = parseTime(effRaw);
  const issuedMs = parseTime(o.issued);
  const catCode = o.category?.[0]?.coding?.[0]?.code || '';
  const prof = (o.meta?.profile?.[0] || '').split('/').pop() || '';
  const source = prof.includes('chartevents') || catCode === 'Labs' ? 'chartevents' : catCode === 'laboratory' ? 'labevents' : 'other';

  return {
    id: o.id,
    ref: `Observation/${o.id}`,
    specimen_ref: o.specimen?.reference || null,
    encounter_ref: o.encounter?.reference || null,
    code,
    display,
    value,
    unit,
    value_string: valueString,
    censored,
    ref_low: refLow,
    ref_high: refHigh,
    interpretation: interpCode,
    flag,
    specimen_type: inferSpecimenType(o, specimenMap),
    source,
    status: o.status || null,
    time_utc: toUtc(effMs),
    time_raw: effRaw,
    time_ms: effMs,
    issued_utc: toUtc(issuedMs),
  };
}

// ---------- ICD Normalization & Encounter Classification ----------

export function normalizeIcd(code) {
  return String(code || '').replace(/\./g, '').trim().toUpperCase();
}

export function extractConditions(conditions) {
  const byNorm = new Map();
  for (const c of conditions) {
    for (const coding of c.code?.coding || []) {
      const raw = String(coding.code || '').trim();
      if (!raw) continue;
      const norm = normalizeIcd(raw);
      if (!byNorm.has(norm)) {
        byNorm.set(norm, {
          normalized: norm,
          raw_codes: new Set([raw]),
          display: coding.display || c.code?.text || '',
          system: coding.system || '',
          provenance_refs: [`Condition/${c.id}`],
        });
      } else {
        const cur = byNorm.get(norm);
        cur.raw_codes.add(raw);
        if (!cur.display && coding.display) cur.display = coding.display;
        cur.provenance_refs.push(`Condition/${c.id}`);
      }
    }
  }
  return [...byNorm.values()].map((x) => ({ ...x, raw_codes: [...x.raw_codes] }));
}

export function matchIcdPatterns(extractedConditions, patterns) {
  const hits = [];
  for (const pat of patterns) {
    const clean = normalizeIcd(pat);
    const isPrefix = clean.endsWith('X') || clean.endsWith('*');
    const prefix = isPrefix ? clean.slice(0, -1) : clean;
    for (const c of extractedConditions) {
      if (isPrefix ? c.normalized.startsWith(prefix) : c.normalized === clean) {
        hits.push({ pattern: pat, matched_code: c.raw_codes[0], normalized: c.normalized, display: c.display, provenance_refs: c.provenance_refs.slice(0, 5) });
      }
    }
  }
  return hits;
}

export function classifyEncounter(e) {
  const sys = (e.identifier || []).map((i) => i.system || '').join(' ');
  const cls = e.class?.code || '';
  if (/encounter-hosp/i.test(sys)) return 'hospital';
  if (/encounter-icu/i.test(sys)) return 'icu';
  if (/encounter-ed/i.test(sys)) return 'ed';
  if (['IMP', 'ACUTE', 'OBSENC'].includes(cls)) return 'hospital';
  if (cls === 'EMER') return 'ed';
  if (cls === 'AMB') return 'outpatient';
  return 'other';
}

export function summarizeEncounter(e) {
  const startMs = parseTime(e.period?.start);
  const endMs = parseTime(e.period?.end);
  return {
    id: e.id,
    ref: `Encounter/${e.id}`,
    kind: classifyEncounter(e),
    class_code: e.class?.code || null,
    status: e.status || null,
    part_of: e.partOf?.reference || null,
    start_utc: toUtc(startMs),
    end_utc: toUtc(endMs),
    start_raw: e.period?.start || null,
    end_raw: e.period?.end || null,
    start_ms: startMs,
    end_ms: endMs,
  };
}

export function accessionOfStudy(study) {
  return (study.identifier || []).find((i) => i.type?.coding?.some((c) => c.code === 'ACSN'))?.value
    || (study.identifier || []).find((i) => /acsn|accession/i.test(i.system || ''))?.value
    || null;
}

export function studyUidOfStudy(study) {
  const raw = (study.identifier || []).find((i) => i.system === 'urn:dicom:uid')?.value || '';
  return raw.replace(/^urn:oid:/i, '') || null;
}
