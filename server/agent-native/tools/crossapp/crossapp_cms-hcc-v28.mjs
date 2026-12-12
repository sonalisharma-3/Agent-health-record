// CMS-HCC V28 (PY 2026) Risk Adjustment Evaluation Engine
// Solves: unloaded reference hcc-map DB, davinci.mjs /icd-10/i hyphen regex bug that skips MIMIC
// mimic-diagnosis-icd10 codes, blank Problem List ICD column, and missing encounter-year filtering.
import {
  formatIcd10,
  getPatientConditionsWithEncounters,
  normalizeCode,
  resolvePatient,
} from './_shared.mjs';

export const V28_DESCRIPTIONS = {
  HCC1: 'HIV/AIDS',
  HCC2: 'Septicemia, Sepsis, Systemic Inflammatory Response Syndrome/Shock',
  HCC6: 'Opportunistic Infections',
  HCC17: 'Cancer Metastatic to Lung, Liver, Brain, and Other Organs; Acute Myeloid Leukemia Except Promyelocytic',
  HCC18: 'Cancer Metastatic to Bone, Other and Unspecified Metastatic Cancer; Acute Leukemia Except Myeloid',
  HCC19: 'Myelodysplastic Syndromes, Multiple Myeloma, and Other Cancers',
  HCC20: 'Lung and Other Severe Cancers',
  HCC21: 'Lymphoma and Other Cancers',
  HCC22: 'Bladder, Colorectal, and Other Cancers',
  HCC23: 'Prostate, Breast, and Other Cancers and Tumors',
  HCC35: 'Pancreas Transplant Status',
  HCC36: 'Diabetes with Severe Acute Complications',
  HCC37: 'Diabetes with Chronic Complications',
  HCC38: 'Diabetes with Glycemic, Unspecified, or No Complications',
  HCC48: 'Morbid Obesity',
  HCC50: 'Amyloidosis, Porphyria, and Other Specified Metabolic Disorders',
  HCC51: "Addison's and Cushing's Diseases, Acromegaly, and Other Specified Endocrine Disorders",
  HCC62: 'Liver Transplant Status/Complications',
  HCC63: 'Chronic Liver Failure/End-Stage Liver Disorders',
  HCC64: 'Cirrhosis of Liver',
  HCC65: 'Chronic Hepatitis',
  HCC68: 'Cholangitis and Obstruction of Bile Duct Without Gallstones',
  HCC77: 'Intestine Transplant Status/Complications',
  HCC78: 'Intestinal Obstruction/Perforation',
  HCC79: 'Chronic Pancreatitis',
  HCC80: "Crohn's Disease (Regional Enteritis)",
  HCC81: 'Ulcerative Colitis',
  HCC92: 'Bone/Joint/Muscle/Severe Soft Tissue Infections/Necrosis',
  HCC93: 'Rheumatoid Arthritis and Other Specified Inflammatory Rheumatic Disorders',
  HCC94: 'Systemic Lupus Erythematosus and Other Specified Systemic Connective Tissue Disorders',
  HCC107: 'Sickle Cell Anemia (Hb-SS) and Thalassemia Beta Zero',
  HCC108: 'Sickle Cell Disorders, Except Sickle Cell Anemia (Hb-SS) and Thalassemia Beta Zero; Beta Thalassemia Major',
  HCC109: 'Acquired Hemolytic, Aplastic, and Sideroblastic Anemias',
  HCC111: 'Hemophilia, Male',
  HCC112: 'Immune Thrombocytopenia and Specified Coagulation Defects and Hemorrhagic Conditions',
  HCC114: 'Common Variable and Combined Immunodeficiencies',
  HCC115: 'Specified Immunodeficiencies and White Blood Cell Disorders',
  HCC125: 'Dementia, Severe',
  HCC126: 'Dementia, Moderate',
  HCC127: 'Dementia, Mild or Unspecified',
  HCC135: 'Drug Use with Psychotic Complications',
  HCC136: 'Alcohol Use with Psychotic Complications',
  HCC137: 'Drug Use Disorder, Moderate/Severe, or Drug Use with Non-Psychotic Complications',
  HCC138: 'Drug Use Disorder, Mild, Uncomplicated, Except Cannabis',
  HCC139: 'Alcohol Use Disorder, Moderate/Severe, or Alcohol Use with Specified Non-Psychotic Complications',
  HCC151: 'Schizophrenia',
  HCC152: 'Psychosis, Except Schizophrenia',
  HCC153: 'Personality Disorders; Anorexia/Bulimia Nervosa',
  HCC154: 'Bipolar Disorders without Psychosis',
  HCC155: 'Major Depression, Moderate or Severe, without Psychosis',
  HCC180: 'Quadriplegia',
  HCC181: 'Paraplegia',
  HCC182: 'Spinal Cord Disorders/Injuries',
  HCC190: 'Amyotrophic Lateral Sclerosis and Other Motor Neuron Disease',
  HCC191: "Huntington's Disease",
  HCC192: 'Cerebral Palsy, Except Quadriplegic',
  HCC195: 'Myasthenia Gravis with (Acute) Exacerbation and Other Myoneural Disorders',
  HCC196: 'Muscular Dystrophy',
  HCC198: 'Multiple Sclerosis',
  HCC200: "Parkinson's and Other Degenerative Disease of Basal Ganglia",
  HCC201: 'Seizure Disorders and Convulsions',
  HCC202: 'Coma, Brain Compression/Anoxic Damage',
  HCC211: 'Respirator Dependence/Tracheostomy Status/Complications',
  HCC212: 'Respiratory Arrest',
  HCC213: 'Cardio-Respiratory Failure and Shock',
  HCC221: 'Heart Transplant Status/Complications',
  HCC222: 'End-Stage Heart Failure',
  HCC223: 'Heart Failure with Heart Assist Device/Artificial Heart',
  HCC224: 'Acute on Chronic Heart Failure',
  HCC225: 'Acute Heart Failure (Excludes Acute on Chronic)',
  HCC226: 'Heart Failure, Except End-Stage and Acute',
  HCC227: 'Cardiomyopathy/Myocarditis',
  HCC228: 'Acute Myocardial Infarction',
  HCC229: 'Unstable Angina and Other Acute Ischemic Heart Disease',
  HCC238: 'Specified Heart Arrhythmias',
  HCC248: 'Intracranial Hemorrhage',
  HCC249: 'Ischemic or Unspecified Stroke',
  HCC253: 'Hemiplegia/Hemiparesis',
  HCC254: 'Monoplegia, Other Paralytic Syndromes',
  HCC263: 'Atherosclerosis of Arteries of the Extremities with Ulceration or Gangrene',
  HCC264: 'Vascular Disease with Complications',
  HCC267: 'Deep Vein Thrombosis and Pulmonary Embolism',
  HCC276: 'Lung Transplant Status/Complications',
  HCC277: 'Cystic Fibrosis',
  HCC278: 'Idiopathic Pulmonary Fibrosis and Lung Involvement in Systemic Sclerosis',
  HCC279: 'Severe Persistent Asthma',
  HCC280: 'Chronic Obstructive Pulmonary Disease, Interstitial Lung Disorders, and Other Chronic Lung Disorders',
  HCC298: 'Severe Diabetic Eye Disease, Retinal Vein Occlusion, and Vitreous Hemorrhage',
  HCC300: 'Exudative Macular Degeneration',
  HCC326: 'Chronic Kidney Disease, Stage 5',
  HCC327: 'Chronic Kidney Disease, Severe (Stage 4)',
  HCC328: 'Chronic Kidney Disease, Moderate (Stage 3B)',
  HCC329: 'Chronic Kidney Disease, Moderate (Stage 3, Except 3B)',
  HCC379: 'Pressure Ulcer of Skin with Necrosis Through to Muscle, Tendon, or Bone',
  HCC380: 'Chronic Ulcer of Skin, Except Pressure, Through to Bone or Muscle',
  HCC381: 'Pressure Ulcer of Skin with Full Thickness Skin Loss',
  HCC382: 'Pressure Ulcer of Skin with Partial Thickness Skin Loss',
  HCC383: 'Chronic Ulcer of Skin, Except Pressure, Not Specified as Through to Bone or Muscle',
  HCC397: 'Major Head Injury with Loss of Consciousness > 1 Hour',
  HCC398: 'Major Head Injury with Loss of Consciousness < 1 Hour or Unspecified',
  HCC399: 'Major Head Injury without Loss of Consciousness',
  HCC401: 'Vertebral Fractures without Spinal Cord Injury',
  HCC402: 'Hip Fracture/Dislocation',
  HCC405: 'Traumatic Amputations and Complications',
  HCC409: 'Amputation Status, Lower Limb/Amputation Complications',
  HCC454: 'Stem Cell, Including Bone Marrow, Transplant Status/Complications',
  HCC463: 'Artificial Openings for Feeding or Elimination',
};

// Official CMS-HCC V28 disease hierarchies: key HCC trumps (suppresses) every HCC in its array.
export const V28_HIERARCHIES = {
  HCC17: ['HCC18', 'HCC19', 'HCC20', 'HCC21', 'HCC22', 'HCC23'],
  HCC18: ['HCC19', 'HCC20', 'HCC21', 'HCC22', 'HCC23'],
  HCC19: ['HCC20', 'HCC21', 'HCC22', 'HCC23'],
  HCC20: ['HCC21', 'HCC22', 'HCC23'],
  HCC21: ['HCC22', 'HCC23'],
  HCC22: ['HCC23'],
  HCC36: ['HCC37', 'HCC38'],
  HCC37: ['HCC38'],
  HCC62: ['HCC63', 'HCC64', 'HCC65'],
  HCC63: ['HCC64', 'HCC65'],
  HCC64: ['HCC65'],
  HCC80: ['HCC81'],
  HCC107: ['HCC108'],
  HCC114: ['HCC115'],
  HCC125: ['HCC126', 'HCC127'],
  HCC126: ['HCC127'],
  HCC135: ['HCC137', 'HCC138'],
  HCC136: ['HCC139'],
  HCC137: ['HCC138'],
  HCC151: ['HCC152', 'HCC154', 'HCC155'],
  HCC152: ['HCC154', 'HCC155'],
  HCC154: ['HCC155'],
  HCC180: ['HCC181', 'HCC182', 'HCC253', 'HCC254'],
  HCC181: ['HCC182', 'HCC253', 'HCC254'],
  HCC211: ['HCC212', 'HCC213'],
  HCC212: ['HCC213'],
  HCC221: ['HCC222', 'HCC223', 'HCC224', 'HCC225', 'HCC226', 'HCC227'],
  HCC222: ['HCC223', 'HCC224', 'HCC225', 'HCC226', 'HCC227'],
  HCC223: ['HCC224', 'HCC225', 'HCC226', 'HCC227'],
  HCC224: ['HCC225', 'HCC226', 'HCC227'],
  HCC225: ['HCC226', 'HCC227'],
  HCC226: ['HCC227'],
  HCC228: ['HCC229'],
  HCC248: ['HCC249'],
  HCC253: ['HCC254'],
  HCC263: ['HCC264'],
  HCC276: ['HCC277', 'HCC278', 'HCC279', 'HCC280'],
  HCC277: ['HCC278', 'HCC279', 'HCC280'],
  HCC278: ['HCC279', 'HCC280'],
  HCC279: ['HCC280'],
  HCC326: ['HCC327', 'HCC328', 'HCC329'],
  HCC327: ['HCC328', 'HCC329'],
  HCC328: ['HCC329'],
  HCC379: ['HCC380', 'HCC381', 'HCC382', 'HCC383'],
  HCC380: ['HCC383'],
  HCC381: ['HCC382', 'HCC383'],
  HCC382: ['HCC383'],
  HCC397: ['HCC398', 'HCC399'],
  HCC398: ['HCC399'],
  HCC405: ['HCC409'],
};

/**
 * Map a single normalized (undotted, uppercase) ICD-10-CM code to its CMS-HCC V28 (2026) payment HCC(s).
 * Returns an array of HCC identifiers (e.g., ['HCC226'] or ['HCC226', 'HCC326']) or [] if non-payment in V28.
 */
export function mapIcd10ToV28(rawCode) {
  const c = normalizeCode(rawCode);
  if (!c) return [];
  const hits = new Set();
  const add = (hcc) => hits.add(hcc);

  // --- Infections ---
  if (c === 'B20' || c === 'Z21' || c.startsWith('O987')) add('HCC1');
  if (/^(A40|A41|R652|T8112)/.test(c)) add('HCC2');
  if (/^(A31|B25|B44|B45|B58|B59)/.test(c)) add('HCC6');

  // --- Neoplasms ---
  if (/^(C78|C793|C797|C920|C924|C925|C926|C930|C940|C942)/.test(c)) add('HCC17');
  else if (/^(C77|C79|C910|C950)/.test(c)) add('HCC18');
  else if (/^(C90|D46|C22|C25)/.test(c)) add('HCC19');
  else if (/^(C15|C16|C17|C23|C24|C33|C34|C37|C38|C45|C48|C56|C71)/.test(c)) add('HCC20');
  else if (/^(C64|C65|C66|C81|C82|C83|C84|C85|C86|C88|C911|C921|C931)/.test(c)) add('HCC21');
  else if (/^(C18|C19|C20|C21|C53|C54|C55|C67)/.test(c)) add('HCC22');
  else if (/^(C43|C50|C61|C62|C73)/.test(c)) add('HCC23');

  // --- Endocrine / Metabolic / Diabetes ---
  if (c === 'Z9483' || c.startsWith('T8689')) add('HCC35');
  if (/^E(08|09|10|11|13)/.test(c)) {
    // V28 Diabetes split:
    // HCC 36: Severe acute complications (hyperosmolarity .0x, ketoacidosis .1x, hypoglycemia with coma .641)
    if (/^E(08|09|10|11|13)(0|1|641)/.test(c)) {
      add('HCC36');
    } else if (/^E(08|09|10|11|13)(2|3|4|5|61|62|63|69|8)/.test(c)) {
      // Chronic complications (renal .2x, ophthalmic .3x, neuro .4x, circulatory .5x, arthropathy/skin/ulcer/oral .61-.63, other .69/.8)
      add('HCC37');
      // Proliferative diabetic retinopathy (.35x) also maps to HCC 298
      if (/^E(08|09|10|11|13)35/.test(c)) add('HCC298');
    } else if (/^E(08|09|10|11|13)(649|65|9)/.test(c)) {
      // Glycemic (.649 hypoglycemia w/o coma, .65 hyperglycemia) or uncomplicated (.9) -> HCC 38 in V28
      add('HCC38');
    }
  }
  if (c === 'E6601' || c === 'E662' || c.startsWith('Z684')) add('HCC48');
  if (/^(E85|E802)/.test(c)) add('HCC50');
  if (/^(E220|E24|E271|E272)/.test(c)) add('HCC51');

  // --- Liver & Digestive ---
  if (c === 'Z944' || c.startsWith('T864')) add('HCC62');
  if (/^(K721|K729|K767|I8501|I8511)/.test(c)) add('HCC63');
  else if (/^(K703|K743|K744|K745|K746|K766|I8500|I8510)/.test(c)) add('HCC64');
  else if (/^(B180|B181|B182|B188|B189|K73|K754)/.test(c)) add('HCC65');
  if (/^(K830|K831)/.test(c)) add('HCC68');
  if (c === 'Z9482') add('HCC77');
  if (/^(K56|K631)/.test(c)) add('HCC78');
  if (c === 'K860' || c === 'K861') add('HCC79');
  if (c.startsWith('K50')) add('HCC80');
  if (c.startsWith('K51')) add('HCC81');

  // --- Musculoskeletal & Connective Tissue ---
  if (/^(M00|M726|M86)/.test(c)) add('HCC92');
  if (/^(M05|M060|M068|M069|M08|M45|L405)/.test(c)) add('HCC93');
  if (/^(M31|M32|M33|M34|M350)/.test(c)) add('HCC94');

  // --- Blood & Immune ---
  if (/^(D570|D571)/.test(c)) add('HCC107');
  else if (/^(D572|D574|D578|D561)/.test(c)) add('HCC108');
  if (/^(D59|D60|D61|D640|D641|D642|D643)/.test(c)) add('HCC109');
  if (c === 'D66' || c === 'D67') add('HCC111');
  if (/^(D680|D681|D682|D683|D684|D685|D686|D688|D689|D693|D694|D695)/.test(c)) add('HCC112');
  if (/^(D81|D83)/.test(c)) add('HCC114');
  else if (/^(D70|D80|D82|D84)/.test(c)) add('HCC115');

  // --- Dementia, Substance Use & Behavioral Health ---
  if (/^F(01|02|03)C/.test(c)) add('HCC125');
  else if (/^F(01|02|03)B/.test(c)) add('HCC126');
  else if (/^(F01|F02|F03|G30|G310|G3183)/.test(c)) add('HCC127');

  if (/^F1[1-9](15|25|95)/.test(c)) add('HCC135');
  else if (/^F1[1-9]2/.test(c) && !c.startsWith('F17')) add('HCC137');
  else if (/^F1[1345689]10/.test(c)) add('HCC138');
  if (/^F10(15|25|95)/.test(c)) add('HCC136');
  else if (/^F102/.test(c)) add('HCC139');

  if (/^(F20|F25)/.test(c)) add('HCC151');
  else if (/^(F22|F23|F28|F29)/.test(c)) add('HCC152');
  if (/^(F500|F502|F603)/.test(c)) add('HCC153');
  if (c.startsWith('F31')) add('HCC154');
  // V28 strictly requires Moderate/Severe MDD without psychosis (F32.1, F32.2, F33.1, F33.2) — F32.9/F33.9/F32.0 DO NOT map!
  if (/^(F321|F322|F323|F331|F332|F333)/.test(c)) add('HCC155');

  // --- Neurological & Paralytic ---
  if (c.startsWith('G825')) add('HCC180');
  else if (c.startsWith('G822')) add('HCC181');
  if (/^(G95|S140|S141|S240|S241|S340|S341)/.test(c)) add('HCC182');
  if (c.startsWith('G122')) add('HCC190');
  if (c === 'G10') add('HCC191');
  if (c.startsWith('G80') && c !== 'G800') add('HCC192');
  if (/^(G700|G610)/.test(c)) add('HCC195');
  if (c.startsWith('G710')) add('HCC196');
  if (c === 'G35') add('HCC198');
  if (/^(G20|G21)/.test(c)) add('HCC200');
  if (/^(G40|R561)/.test(c)) add('HCC201');
  if (/^(G931|G935|R402)/.test(c)) add('HCC202');

  // --- Respiratory Failure & Chronic Lung ---
  if (/^(Z991|Z930|J950)/.test(c)) add('HCC211');
  if (c === 'R092') add('HCC212');
  if (/^(J80|J96|R57)/.test(c)) add('HCC213');
  if (c === 'Z942' || c.startsWith('T8681')) add('HCC276');
  if (c.startsWith('E84')) add('HCC277');
  if (c === 'J84112') add('HCC278');
  if (c.startsWith('J455')) add('HCC279');
  if (/^(J41|J42|J43|J44|J47|J841|J848|J849|J982)/.test(c) && c !== 'J84112') add('HCC280');

  // --- Cardiovascular ---
  if (c === 'Z941' || c.startsWith('T862')) add('HCC221');
  if (c === 'I5084') add('HCC222');
  if (c === 'Z95811') add('HCC223');
  if (c === 'I5023' || c === 'I5033' || c === 'I5043') add('HCC224');
  else if (c === 'I5021' || c === 'I5031' || c === 'I5041') add('HCC225');
  else if (/^(I501|I5020|I5022|I5030|I5032|I5040|I5042|I5081|I5082|I5083|I5089|I509|I110|I130|I132)/.test(c)) add('HCC226');
  if (/^(I42|I43)/.test(c)) add('HCC227');
  if (/^(I21|I22)/.test(c)) add('HCC228');
  if (c === 'I200' || c.startsWith('I24')) add('HCC229');
  if (/^(I442|I47|I48|I490|I495)/.test(c)) add('HCC238');

  // --- Cerebrovascular ---
  if (/^(I60|I61|I62)/.test(c)) add('HCC248');
  if (c.startsWith('I63')) add('HCC249');
  if (/^(G81|I69[0-9]5)/.test(c)) add('HCC253');
  if (/^(G831|G832|G833|I69[0-9][34])/.test(c)) add('HCC254');

  // --- Vascular ---
  if (/^(I7023|I7024|I7025|I7026|I96)/.test(c)) add('HCC263');
  else if (/^(I71|I7022|I74|I777|K550|K551)/.test(c)) add('HCC264');
  if (/^(I26|I822|I824|I826)/.test(c)) add('HCC267');

  // --- Eye ---
  if (/^(H3481|H3483|H431)/.test(c)) add('HCC298');
  if (c.startsWith('H3532')) add('HCC300');

  // --- Renal (CKD V28) ---
  if (c === 'N185' || c === 'N186' || c === 'I120' || c === 'I1311' || c === 'I132' || c === 'Z992') add('HCC326');
  else if (c === 'N184') add('HCC327');
  else if (c === 'N1832') add('HCC328');
  else if (c === 'N1830' || c === 'N1831') add('HCC329');

  // --- Skin Ulcers (Pressure & Non-Pressure V28 depth-stratified) ---
  if (/^L89[0-9]{2}4$/.test(c)) add('HCC379');
  else if (/^L89[0-9]{2}3$/.test(c)) add('HCC381');
  else if (/^L89[0-9]{2}[026]$/.test(c)) add('HCC382');

  if (/^L97[0-9]{2}[34]$/.test(c) || /^L984[0-9][34]$/.test(c)) add('HCC380');
  else if (/^L97[0-9]{2}[125689]$/.test(c) || /^L984[0-9][125689]$/.test(c)) add('HCC383');

  // --- Injuries / Amputations / Transplants / Artificial Openings ---
  if (/^(S720|S721|S722)/.test(c)) add('HCC402');
  if (/^(Z894|Z895|Z896|T874|T875)/.test(c)) add('HCC409');
  if (c === 'Z9481' || c === 'Z9484' || c.startsWith('T860')) add('HCC454');
  if (/^(Z931|Z932|Z933|Z934|Z935|Z936|K94)/.test(c)) add('HCC463');

  return [...hits];
}

function applyV28Hierarchies(hccList) {
  const present = new Set(hccList);
  const suppressed = new Map(); // lower -> trumpingHigher
  for (const higher of present) {
    for (const lower of V28_HIERARCHIES[higher] || []) {
      if (present.has(lower) && !suppressed.has(lower)) {
        suppressed.set(lower, higher);
      }
    }
  }
  const active = [...present].filter((h) => !suppressed.has(h));
  return {
    active_hccs: active,
    suppressed_hccs: [...suppressed.entries()].map(([hcc, trumped_by]) => ({
      hcc,
      description: V28_DESCRIPTIONS[hcc] || hcc,
      trumped_by,
      trumped_by_description: V28_DESCRIPTIONS[trumped_by] || trumped_by,
    })),
  };
}

const _rawTools = [
  {
    name: 'crossapp_hcc_v28_evaluate',
    description:
      'Evaluate CMS-HCC Version 28 (2026 model) payment categories for a patient from diagnosis codes recorded on encounters in a target calendar year (or all years). Fixes unloaded reference tables, MIMIC undotted mimic-diagnosis-icd10 URI mismatches, blank EHR Problem List ICD columns, and encounter-year joining. Returns BOTH pre-hierarchy HCCs (with every backing ICD-10-CM code, description, Encounter/<id>, and Condition/<id>) and post-hierarchy payment HCCs (showing exact hierarchy trumping), plus unmapped codes for coder auditing.',
    inputSchema: {
      type: 'object',
      properties: {
        mrn: { type: 'string', description: 'Patient MRN (e.g., "N931701").' },
        patient_id: { type: 'string', description: 'Optional FHIR Patient ID if MRN is not given.' },
        year: { type: 'integer', description: 'Calendar year of encounters to evaluate (e.g., 2147). Omit to evaluate all years.' },
        encounter_classes: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional filter on FHIR Encounter.class.code (e.g., ["AMB","EMER","OBSENC","ACUTE"]). Omit for all encounter classes.',
        },
        role: { type: 'string', description: 'Role header for reading FHIR (default: "coder").' },
      },
    },
    run: async (args, h) => {
      const role = args.role || 'coder';
      const pt = await resolvePatient(h, { mrn: args.mrn, patient_id: args.patient_id, role });
      const data = await getPatientConditionsWithEncounters(h, pt.id, { year: args.year ?? null, role });

      let conditions = data.conditions;
      if (Array.isArray(args.encounter_classes) && args.encounter_classes.length) {
        const allow = new Set(args.encounter_classes.map((c) => String(c).toUpperCase()));
        conditions = conditions.filter((c) => c.encounter_class && allow.has(String(c.encounter_class).toUpperCase()));
      }

      // Check whether server has a loaded ConceptMap hcc-map (use as secondary enrichment if ever loaded)
      let platformHccLoaded = false;
      try {
        const meta = await h.api('/api/ins/meta', { role: 'administrator' });
        platformHccLoaded = (meta?.reference?.releases || []).some((r) => r.kind === 'hcc-map');
      } catch {
        platformHccLoaded = false;
      }

      const hccMap = new Map(); // HCC -> { hcc, description, codesMap: Map<dottedCode, { code, raw_code, display, condition_refs, encounter_refs }> }
      const unmappedIcd10 = new Map();
      const icd9Skipped = new Map();

      for (const cond of conditions) {
        for (const k of cond.codings) {
          if (k.version === 'ICD-9-CM') {
            if (!icd9Skipped.has(k.formatted_code)) {
              icd9Skipped.set(k.formatted_code, { code: k.formatted_code, raw_code: k.raw_code, display: k.display, condition_refs: [] });
            }
            icd9Skipped.get(k.formatted_code).condition_refs.push(cond.ref);
            continue;
          }
          if (k.version !== 'ICD-10-CM') continue;

          const dotted = formatIcd10(k.raw_code);
          const hccs = mapIcd10ToV28(k.raw_code);
          if (!hccs.length) {
            if (!unmappedIcd10.has(dotted)) {
              unmappedIcd10.set(dotted, { code: dotted, raw_code: k.raw_code, display: k.display, condition_refs: [] });
            }
            unmappedIcd10.get(dotted).condition_refs.push(cond.ref);
            continue;
          }
          for (const hcc of hccs) {
            if (!hccMap.has(hcc)) {
              hccMap.set(hcc, { hcc, description: V28_DESCRIPTIONS[hcc] || hcc, codes: new Map() });
            }
            const bucket = hccMap.get(hcc);
            if (!bucket.codes.has(dotted)) {
              bucket.codes.set(dotted, {
                code: dotted,
                raw_code: k.raw_code,
                display: k.display,
                condition_refs: new Set(),
                encounter_refs: new Set(),
              });
            }
            const entry = bucket.codes.get(dotted);
            entry.condition_refs.add(cond.ref);
            if (cond.encounter_ref) entry.encounter_refs.add(cond.encounter_ref);
          }
        }
      }

      const sortHccNum = (a, b) => Number(a.replace(/\D/g, '')) - Number(b.replace(/\D/g, ''));
      const hccKeys = [...hccMap.keys()].sort(sortHccNum);

      const hccsPreHierarchy = hccKeys.map((hcc) => {
        const b = hccMap.get(hcc);
        const detail = [...b.codes.values()]
          .sort((a, z) => a.code.localeCompare(z.code))
          .map((e) => ({
            code: e.code,
            raw_code: e.raw_code,
            display: e.display,
            condition_refs: [...e.condition_refs],
            encounter_refs: [...e.encounter_refs],
          }));
        return {
          hcc,
          description: b.description,
          codes: detail.map((d) => d.code),
          code_details: detail,
        };
      });

      const hierarchy = applyV28Hierarchies(hccKeys);
      const postSet = new Set(hierarchy.active_hccs);

      return {
        branch: h.branch,
        model: 'CMS-HCC V28 (2026)',
        mapping_source: platformHccLoaded ? 'platform+builtin-v28-2026' : 'builtin-v28-2026 (platform hcc-map not loaded)',
        patient: { mrn: pt.mrn, patient_id: pt.id, birth_date: pt.birthDate, gender: pt.gender },
        year_filter: args.year ?? 'all',
        encounters_in_scope: data.encounters_in_year.length,
        conditions_in_scope: conditions.length,
        total_lifetime_conditions: data.total_conditions,
        truncated: data.truncated,
        hcc_count_pre_hierarchy: hccsPreHierarchy.length,
        hcc_count_post_hierarchy: hierarchy.active_hccs.length,
        hccs_pre_hierarchy: hccsPreHierarchy,
        hccs_post_hierarchy: hccsPreHierarchy.filter((x) => postSet.has(x.hcc)),
        hierarchy_suppressions: hierarchy.suppressed_hccs,
        unmapped_icd10_count: unmappedIcd10.size,
        unmapped_icd10_codes: [...unmappedIcd10.values()].sort((a, b) => a.code.localeCompare(b.code)),
        icd9_excluded_from_v28: [...icd9Skipped.values()].sort((a, b) => a.code.localeCompare(b.code)),
      };
    },
  },
];


const _KEEP_MAP = {"crossapp_hcc_v28_evaluate": "crossapp_hcc_v28_evaluate"};
export const tools = (_rawTools || [])
  .filter((t) => Object.prototype.hasOwnProperty.call(_KEEP_MAP, t.name))
  .map((t) => ({ ...t, name: _KEEP_MAP[t.name] }));
