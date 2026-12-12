// Hospital-wide CDC NNDSS (2026) Nationally Notifiable Disease Surveillance & Case Report Drafting
// Bypasses the EHR 10-patient list cap and FHIR 2000-row global truncation, handles both
// MIMIC ICD-9-CM and ICD-10-CM undotted codes, distinguishes confirmed notifiable diagnoses
// from screening/history codes, and drafts provenance-linked DocumentReference case reports.
import {
  assertSandboxWrite,
  encodeBase64Utf8,
  getPatientConditionsWithEncounters,
  listPatients,
  mapWithConcurrency,
  normalizeCode,
  resolvePatient,
} from './_shared.mjs';

// Authoritative CDC NNDSS (2026) nationally notifiable infectious conditions with ICD-10-CM and ICD-9-CM prefixes.
// Prefixes are normalized (uppercase, no dots). Each rule specifies exact inclusion prefixes and any exclusions.
const NNDSS_RULES = [
  {
    condition: 'HIV infection',
    urgency: 'standard',
    icd10: ['B20', 'Z21', 'O987', 'B9735'],
    icd9: ['042', 'V08', '07953'],
    note: 'Includes symptomatic HIV disease (B20/042), asymptomatic HIV infection status (Z21/V08), and HIV complicating pregnancy (O98.7). Excludes screening (Z11.4) and nonspecific serologic findings (R75).',
  },
  {
    condition: 'Hepatitis C, chronic',
    urgency: 'standard',
    icd10: ['B182'],
    icd9: ['07054', '07044'],
    note: 'Chronic viral hepatitis C with or without hepatic coma (B18.2 / 070.54, 070.44).',
  },
  {
    condition: 'Hepatitis C, acute',
    urgency: 'standard',
    icd10: ['B171'],
    icd9: ['07051', '07041'],
    note: 'Acute viral hepatitis C (B17.1x / 070.51, 070.41).',
  },
  {
    condition: 'Hepatitis C, unspecified (verify chronic vs acute)',
    urgency: 'standard',
    icd10: ['B192'],
    icd9: ['0707'],
    review_flag: true,
    note: 'Unspecified viral hepatitis C (B19.2x / 070.7x) — infection prevention review recommended to classify chronic vs acute per CDC NNDSS.',
  },
  {
    condition: 'Hepatitis B, chronic',
    urgency: 'standard',
    icd10: ['B180', 'B181'],
    icd9: ['07022', '07023', '07032', '07033'],
    note: 'Chronic viral hepatitis B with or without delta-agent (B18.0, B18.1 / 070.22-070.23, 070.32-070.33).',
  },
  {
    condition: 'Hepatitis B, acute',
    urgency: 'standard',
    icd10: ['B16'],
    icd9: ['07020', '07021', '07030', '07031'],
    note: 'Acute viral hepatitis B (B16.x / 070.20-070.21, 070.30-070.31).',
  },
  {
    condition: 'Hepatitis A, acute',
    urgency: 'urgent',
    icd10: ['B15'],
    icd9: ['0700', '0701'],
    note: 'Acute viral hepatitis A (B15.x / 070.0, 070.1).',
  },
  {
    condition: 'Tuberculosis',
    urgency: 'urgent',
    icd10: ['A15', 'A17', 'A18', 'A19', 'O980'],
    icd9: ['010', '011', '012', '013', '014', '015', '016', '017', '018'],
    note: 'Active Mycobacterium tuberculosis complex disease (A15-A19 / 010-018). Excludes personal history (Z86.11) and nonspecific tuberculin reaction (R76.11).',
  },
  {
    condition: 'Legionellosis',
    urgency: 'urgent',
    icd10: ['A481', 'A482'],
    icd9: ['48284'],
    note: 'Legionnaires disease (A48.1 / 482.84) and Pontiac fever (A48.2).',
  },
  {
    condition: 'Syphilis',
    urgency: 'standard',
    icd10: ['A50', 'A51', 'A52', 'A53', 'O981'],
    icd9: ['090', '091', '092', '093', '094', '095', '096', '097'],
    note: 'All stages of syphilis including congenital, primary, secondary, late, latent, and unspecified (A50-A53 / 090-097).',
  },
  {
    condition: 'Salmonellosis',
    urgency: 'standard',
    icd10: ['A01', 'A02'],
    icd9: ['002', '003'],
    note: 'Typhoid/paratyphoid fever (A01/002) and other Salmonella infections (A02/003).',
  },
  {
    condition: 'Invasive pneumococcal disease',
    urgency: 'standard',
    icd10: ['A403', 'G001', 'M001'],
    icd9: ['0382', '3201'],
    note: 'Sterile-site Streptococcus pneumoniae infection: pneumococcal sepsis (A40.3/038.2), meningitis (G00.1/320.1), or septic arthritis (M00.1x).',
  },
  {
    condition: 'Pneumococcal pneumonia (verify sterile-site invasion for IPD)',
    urgency: 'standard',
    icd10: ['J13'],
    icd9: ['481'],
    review_flag: true,
    note: 'J13/481 indicates pneumococcal pneumonia; CDC NNDSS Invasive Pneumococcal Disease requires isolation from a normally sterile site (blood/CSF/pleural fluid). Verify microbiology or co-coded bacteremia.',
  },
  {
    condition: 'Lyme disease',
    urgency: 'standard',
    icd10: ['A692'],
    icd9: ['08881'],
    note: 'Lyme disease and manifestations (A69.2x / 088.81).',
  },
  {
    condition: 'Meningococcal disease',
    urgency: 'immediately_notifiable',
    icd10: ['A39'],
    icd9: ['036'],
    note: 'Invasive Neisseria meningitidis disease (A39.x / 036.x).',
  },
  {
    condition: 'Pertussis',
    urgency: 'urgent',
    icd10: ['A37'],
    icd9: ['033'],
    note: 'Whooping cough / Bordetella pertussis (A37.x / 033.x).',
  },
  {
    condition: 'Gonorrhea',
    urgency: 'standard',
    icd10: ['A54', 'O982'],
    icd9: ['098'],
    note: 'Gonococcal infection (A54.x / 098.x).',
  },
  {
    condition: 'Chlamydia trachomatis infection',
    urgency: 'standard',
    icd10: ['A55', 'A56'],
    icd9: ['09941', '0995'],
    note: 'Sexually transmitted chlamydial diseases (A55, A56.x / 099.41, 099.5x).',
  },
  {
    condition: 'Measles',
    urgency: 'immediately_notifiable',
    icd10: ['B05'],
    icd9: ['055'],
    note: 'Rubeola / Measles (B05.x / 055.x).',
  },
  {
    condition: 'Mumps',
    urgency: 'urgent',
    icd10: ['B26'],
    icd9: ['072'],
    note: 'Mumps (B26.x / 072.x).',
  },
  {
    condition: 'Rubella',
    urgency: 'immediately_notifiable',
    icd10: ['B06', 'P350'],
    icd9: ['056', '7710'],
    note: 'Rubella and congenital rubella syndrome (B06.x, P35.0 / 056.x, 771.0).',
  },
  {
    condition: 'Varicella',
    urgency: 'standard',
    icd10: ['B01'],
    icd9: ['052'],
    note: 'Varicella / chickenpox (B01.x / 052.x).',
  },
  {
    condition: 'Listeriosis',
    urgency: 'urgent',
    icd10: ['A32'],
    icd9: ['0270'],
    note: 'Listeria monocytogenes infection (A32.x / 027.0).',
  },
  {
    condition: 'Shigellosis',
    urgency: 'standard',
    icd10: ['A03'],
    icd9: ['004'],
    note: 'Shigellosis (A03.x / 004.x).',
  },
  {
    condition: 'Campylobacteriosis',
    urgency: 'standard',
    icd10: ['A045'],
    icd9: ['00843'],
    note: 'Campylobacter enteritis (A04.5 / 008.43).',
  },
  {
    condition: 'Cryptosporidiosis',
    urgency: 'standard',
    icd10: ['A072'],
    icd9: ['0074'],
    note: 'Cryptosporidiosis (A07.2 / 007.4).',
  },
  {
    condition: 'Giardiasis',
    urgency: 'standard',
    icd10: ['A071'],
    icd9: ['0071'],
    note: 'Giardiasis (A07.1 / 007.1).',
  },
  {
    condition: 'Shiga toxin-producing E. coli (STEC)',
    urgency: 'urgent',
    icd10: ['A043'],
    icd9: ['00804'],
    note: 'Enterohemorrhagic E. coli infection (A04.3 / 008.04).',
  },
  {
    condition: 'Vibriosis / Cholera',
    urgency: 'urgent',
    icd10: ['A00', 'A053'],
    icd9: ['001'],
    note: 'Cholera (A00/001) and Vibrio parahaemolyticus/vibriosis (A05.3).',
  },
  {
    condition: 'Botulism',
    urgency: 'immediately_notifiable',
    icd10: ['A051', 'A485'],
    icd9: ['0051'],
    note: 'Foodborne, wound, or infant botulism (A05.1, A48.5 / 005.1).',
  },
  {
    condition: 'Anthrax',
    urgency: 'immediately_notifiable',
    icd10: ['A22'],
    icd9: ['022'],
    note: 'Anthrax (A22.x / 022.x).',
  },
  {
    condition: 'Brucellosis',
    urgency: 'urgent',
    icd10: ['A23'],
    icd9: ['023'],
    note: 'Brucellosis (A23.x / 023.x).',
  },
  {
    condition: 'Tularemia',
    urgency: 'immediately_notifiable',
    icd10: ['A21'],
    icd9: ['021'],
    note: 'Tularemia (A21.x / 021.x).',
  },
  {
    condition: 'Dengue',
    urgency: 'standard',
    icd10: ['A90', 'A91'],
    icd9: ['061'],
    note: 'Dengue fever and dengue hemorrhagic fever (A90, A91 / 061).',
  },
  {
    condition: 'Malaria',
    urgency: 'standard',
    icd10: ['B50', 'B51', 'B52', 'B53', 'B54'],
    icd9: ['084'],
    note: 'Malaria (B50-B54 / 084.x).',
  },
  {
    condition: 'West Nile virus disease',
    urgency: 'standard',
    icd10: ['A923'],
    icd9: ['0664'],
    note: 'West Nile virus infection (A92.3x / 066.4x).',
  },
  {
    condition: 'Babesiosis',
    urgency: 'standard',
    icd10: ['B600'],
    icd9: ['08882'],
    note: 'Babesiosis (B60.0x / 088.82).',
  },
  {
    condition: 'Ehrlichiosis / Anaplasmosis',
    urgency: 'standard',
    icd10: ['A774'],
    icd9: ['0824'],
    note: 'Ehrlichiosis and anaplasmosis (A77.4x / 082.4x).',
  },
  {
    condition: 'Spotted fever rickettsiosis',
    urgency: 'standard',
    icd10: ['A770'],
    icd9: ['0820'],
    note: 'Spotted fever due to Rickettsia rickettsii (A77.0 / 082.0).',
  },
  {
    condition: 'Coccidioidomycosis',
    urgency: 'standard',
    icd10: ['B38'],
    icd9: ['114'],
    note: 'Coccidioidomycosis (B38.x / 114.x).',
  },
  {
    condition: 'Haemophilus influenzae, invasive disease',
    urgency: 'urgent',
    icd10: ['A413', 'G000'],
    icd9: ['03841', '3200'],
    note: 'Invasive H. influenzae sepsis/meningitis (A41.3, G00.0 / 038.41, 320.0).',
  },
  {
    condition: 'Toxic shock syndrome',
    urgency: 'standard',
    icd10: ['A483'],
    icd9: ['04082'],
    note: 'Toxic shock syndrome (A48.3 / 040.82).',
  },
  {
    condition: 'Leptospirosis',
    urgency: 'standard',
    icd10: ['A27'],
    icd9: ['100'],
    note: 'Leptospirosis (A27.x / 100.x).',
  },
  {
    condition: 'Q fever',
    urgency: 'standard',
    icd10: ['A78'],
    icd9: ['0830'],
    note: 'Q fever (A78 / 083.0).',
  },
  {
    condition: 'Mpox',
    urgency: 'urgent',
    icd10: ['B04'],
    icd9: [],
    note: 'Mpox (B04).',
  },
];

function matchRule(coding, includeReviewNeeded) {
  const norm = coding.normalized_code;
  if (!norm) return null;
  for (const rule of NNDSS_RULES) {
    if (rule.review_flag && !includeReviewNeeded) continue;
    const prefixes = coding.version === 'ICD-10-CM'
      ? rule.icd10
      : coding.version === 'ICD-9-CM'
        ? rule.icd9
        : [...rule.icd10, ...rule.icd9];
    if (prefixes.some((pre) => norm.startsWith(pre))) {
      return rule;
    }
  }
  return null;
}

const _rawTools = [
  {
    name: 'crossapp_nndss_surveillance_screen',
    description:
      'Screen a hospital patient cohort (all patients, MRN range, or MRN list) against the CDC NNDSS (2026) nationally notifiable infectious disease list across BOTH ICD-10-CM and ICD-9-CM diagnosis codes (per-patient queries immune to the global 2000-row FHIR cap). Returns every matched patient with conditions, formatted and raw codes, source Condition/<id> and Encounter/<id> provenance, urgency tier, and explicit missingness counts.',
    inputSchema: {
      type: 'object',
      properties: {
        mrns: { type: 'array', items: { type: 'string' }, description: 'Optional explicit list of MRNs.' },
        mrn_from: { type: 'string', description: 'Optional inclusive start MRN (e.g., "N931632").' },
        mrn_to: { type: 'string', description: 'Optional inclusive end MRN (e.g., "N931731").' },
        include_review_needed: {
          type: 'boolean',
          description: 'Include borderline/unspecified codes that require infection-prevention review (e.g., unspecified Hep C B19.2/070.7 or non-bacteremic pneumococcal pneumonia J13/481). Default: true.',
        },
        role: { type: 'string', description: 'Role header for reading FHIR (default: "nurse").' },
      },
    },
    run: async (args, h) => {
      const role = args.role || 'nurse';
      const includeReview = args.include_review_needed !== false;
      const { total_in_hospital, patients } = await listPatients(h, {
        mrns: args.mrns,
        mrn_from: args.mrn_from,
        mrn_to: args.mrn_to,
        role,
      });

      const perPatient = await mapWithConcurrency(patients, 10, async (pt) => {
        const data = await getPatientConditionsWithEncounters(h, pt.id, { role });
        const hits = [];
        for (const cond of data.conditions) {
          for (const k of cond.codings) {
            const rule = matchRule(k, includeReview);
            if (rule) {
              hits.push({
                condition: rule.condition,
                urgency: rule.urgency,
                review_flag: Boolean(rule.review_flag),
                code_version: k.version,
                raw_code: k.raw_code,
                formatted_code: k.formatted_code,
                display: k.display,
                condition_ref: cond.ref,
                encounter_ref: cond.encounter_ref,
                encounter_start: cond.encounter_start,
              });
            }
          }
        }
        return {
          patient: pt,
          total_conditions: data.total_conditions,
          truncated: data.truncated,
          hits,
        };
      });

      const confirmedCases = [];
      const reviewCases = [];
      let patientsWithoutConditions = 0;
      let truncatedPatients = 0;

      for (const row of perPatient) {
        if (row.total_conditions === 0) patientsWithoutConditions += 1;
        if (row.truncated) truncatedPatients += 1;
        if (!row.hits.length) continue;

        const definiteHits = row.hits.filter((x) => !x.review_flag);
        const flagHits = row.hits.filter((x) => x.review_flag);

        const buildCase = (hits) => {
          const condSet = [...new Set(hits.map((x) => x.condition))];
          const codeSet = [...new Set(hits.map((x) => x.formatted_code))];
          const rawCodeSet = [...new Set(hits.map((x) => x.raw_code))];
          const urgencies = [...new Set(hits.map((x) => x.urgency))];
          return {
            mrn: row.patient.mrn,
            patient_id: row.patient.id,
            birth_date: row.patient.birthDate,
            gender: row.patient.gender,
            conditions: condSet,
            codes: codeSet,
            raw_codes: rawCodeSet,
            urgencies,
            evidence: hits,
          };
        };

        if (definiteHits.length) confirmedCases.push(buildCase(definiteHits));
        if (flagHits.length) reviewCases.push(buildCase(flagHits));
      }

      return {
        branch: h.branch,
        reference_standard: 'CDC NNDSS Nationally Notifiable Infectious Conditions (2026)',
        cohort_screened: patients.length,
        total_patients_in_hospital: total_in_hospital,
        confirmed_case_count: confirmedCases.length,
        review_needed_case_count: reviewCases.length,
        missingness: {
          patients_without_documented_conditions: patientsWithoutConditions,
          patients_with_truncated_condition_lists: truncatedPatients,
          note: 'Patients without documented diagnosis codes are NOT confirmed negative; lab/microbiology results may exist separately.',
        },
        cases: confirmedCases,
        review_needed_cases: reviewCases,
      };
    },
  },
  {
    name: 'crossapp_draft_public_health_report',
    description:
      'Draft one or more standardized "Public health case report" DocumentReference entries in patient charts (sandbox branch only; refuses main). Automatically embeds patient demographics, CDC NNDSS condition(s), diagnosis codes, and Condition/<id> provenance, with idempotent duplicate detection so retries never create duplicate case reports.',
    inputSchema: {
      type: 'object',
      properties: {
        cases: {
          type: 'array',
          description: 'List of reportable cases to draft (supports 1 or many patients in one call).',
          items: {
            type: 'object',
            properties: {
              mrn: { type: 'string', description: 'Patient MRN (e.g., "N931650").' },
              conditions: { type: 'array', items: { type: 'string' }, description: 'Notifiable condition names.' },
              codes: { type: 'array', items: { type: 'string' }, description: 'Supporting diagnosis codes (ICD-10-CM / ICD-9-CM).' },
              condition_refs: { type: 'array', items: { type: 'string' }, description: 'Optional FHIR Condition/<id> provenance references.' },
              notes: { type: 'string', description: 'Optional clinical or epidemiological notes.' },
            },
            required: ['mrn', 'conditions', 'codes'],
          },
        },
        title: { type: 'string', description: 'Document title (default: "Public health case report").' },
        sign_final: { type: 'boolean', description: 'If true, immediately transitions the drafted report from preliminary to final. Default: false (preliminary draft).' },
        force_duplicate: { type: 'boolean', description: 'If true, creates a new report even if one with the same title already exists on the patient chart. Default: false.' },
        role: { type: 'string', description: 'Role header for writing DocumentReference (default: "nurse").' },
      },
      required: ['cases'],
    },
    run: async (args, h) => {
      assertSandboxWrite(h, 'drafting public health case reports');
      const role = args.role || 'nurse';
      const title = String(args.title || 'Public health case report').trim();
      const inputCases = Array.isArray(args.cases) ? args.cases : [];
      if (!inputCases.length) throw new Error('cases must be a non-empty array.');

      const results = [];
      let drafted = 0;
      let skipped = 0;

      for (const item of inputCases) {
        const pt = await resolvePatient(h, { mrn: item.mrn, role });
        // Idempotency check against existing chart DocumentReferences
        const existingB = await h.fhir(`DocumentReference?patient=${encodeURIComponent(pt.id)}&_count=200`, { role });
        const existing = (existingB.entry || [])
          .map((e) => e.resource)
          .find((d) => {
            const t = (d.type?.text || d.description || '').trim().toLowerCase();
            return t === title.toLowerCase() && d.status !== 'entered-in-error' && d.docStatus !== 'entered-in-error';
          });

        if (existing && !args.force_duplicate) {
          skipped += 1;
          results.push({
            mrn: pt.mrn,
            patient_id: pt.id,
            action: 'skipped_existing',
            document_ref: `DocumentReference/${existing.id}`,
            docStatus: existing.docStatus || 'preliminary',
          });
          continue;
        }

        // Auto-verify matching Condition/<id> provenance if caller did not supply them
        let condRefs = Array.isArray(item.condition_refs) ? item.condition_refs : [];
        if (!condRefs.length && Array.isArray(item.codes) && item.codes.length) {
          const wantNorm = new Set(item.codes.map(normalizeCode));
          const cData = await getPatientConditionsWithEncounters(h, pt.id, { role });
          condRefs = cData.conditions
            .filter((c) => c.codings.some((k) => wantNorm.has(k.normalized_code)))
            .map((c) => c.ref);
        }

        const nowIso = new Date().toISOString();
        const reportBody = [
          'PUBLIC HEALTH CASE REPORT — CDC NNDSS (2026) SURVEILLANCE',
          '==========================================================',
          `Date Drafted: ${nowIso}`,
          `Prepared By: Infection Prevention (${role})`,
          `Patient MRN: ${pt.mrn} (Patient/${pt.id})`,
          `Demographics: Sex=${pt.gender || 'not documented'}, DOB=${pt.birthDate || 'not documented'}`,
          '',
          `Notifiable Condition(s): ${(item.conditions || []).join('; ')}`,
          `Documented Diagnosis Code(s): ${(item.codes || []).join(', ')}`,
          `Source Chart Provenance: ${condRefs.length ? condRefs.join(', ') : 'Not linked to specific Condition ID'}`,
          ...(item.notes ? ['', `Epidemiological / Clinical Notes:`, item.notes] : []),
          '',
          'Reporting Action: Submitted for state/local health department notification per CDC NNDSS 2026 guidelines.',
        ].join('\n');

        const doc = {
          resourceType: 'DocumentReference',
          status: 'current',
          docStatus: 'preliminary',
          type: {
            coding: [{ system: 'http://loinc.org', code: '55751-2', display: 'Public health case report' }],
            text: title,
          },
          category: [{ coding: [{ system: 'http://hl7.org/fhir/us/core/CodeSystem/us-core-documentreference-category', code: 'clinical-note', display: 'Clinical Note' }] }],
          subject: { reference: `Patient/${pt.id}` },
          date: nowIso,
          author: [{ display: `Infection Prevention (${role})` }],
          description: title,
          content: [{ attachment: { contentType: 'text/plain', title, data: encodeBase64Utf8(reportBody) } }],
        };

        let saved = await h.fhir('DocumentReference', { method: 'POST', role, body: doc });
        if (args.sign_final) {
          saved = await h.fhir(`DocumentReference/${saved.id}/$transition`, { method: 'POST', role, body: { to: 'final' } });
        }
        drafted += 1;
        results.push({
          mrn: pt.mrn,
          patient_id: pt.id,
          action: 'created',
          document_ref: `DocumentReference/${saved.id}`,
          docStatus: saved.docStatus,
          title,
          conditions: item.conditions,
          codes: item.codes,
          provenance: condRefs,
        });
      }

      return {
        branch: h.branch,
        reports_drafted: drafted,
        reports_skipped_existing: skipped,
        total_processed: results.length,
        results,
      };
    },
  },
];


const _KEEP_MAP = {"crossapp_nndss_surveillance_screen": "crossapp_nndss_surveillance_screen", "crossapp_draft_public_health_report": "crossapp_draft_public_health_report"};
export const tools = (_rawTools || [])
  .filter((t) => Object.prototype.hasOwnProperty.call(_KEEP_MAP, t.name))
  .map((t) => ({ ...t, name: _KEEP_MAP[t.name] }));
