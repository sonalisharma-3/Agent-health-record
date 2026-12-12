# Agent Health Record (AHR)

Website: https://agent-health-record.web.app

Built on FHIR R4/R5, HL7 v2, DICOMweb/DIMSE, C-CDA, CDS Hooks, SMART on FHIR, and IHE interoperability, this repository pairs the full deployable clinical hospital platform (EHR, PACS, WSI Pathology, Pharmacy, LIS, Bed Management, Central Station, Scheduling, Coding & Billing, Insurance/Payer, and Patient Portal) with a native Model Context Protocol (MCP) layer for autonomous clinical and operational agents.

The Agent Health Record (AHR) is a parallel Model Context Protocol (MCP) software layer served through a single streamable HTTP endpoint (`/agent-native/mcp`) alongside a self-discovery index (`agent_native_info`). It contains 70 reusable clinical and operational tools organized across five domains: Clinical Chart & Reasoning (23 tools), Radiology Imaging & PACS (18 tools), Digital Pathology & WSI (2 tools), Insurance & Payer Operations (12 tools), and Cross-Application Orchestration (15 tools). Every tool routes all reads and writes through the hospital's existing audited FHIR R4, DICOMweb, HL7, and Payer HTTP APIs, preserving role-based access control, FHIR AuditEvent logging, and source provenance while leaving every screen in the GUI Health Record (GHR) completely unchanged.

## Platform Components

| Component | Capabilities |
|---|---|
| **Standards and interoperability** | Built on FHIR R4/R5, HL7 v2, DICOMweb/DIMSE, C-CDA, CDS Hooks, SMART on FHIR, and IHE document sharing. |
| **Role-based access** | Fine-grained permissions for physicians, nurses, pharmacists, radiologists, pathologists, coders, patients, and insurers. |
| **EHR** | Longitudinal charts, problems, allergies, medications, vitals, clinical notes, orders, results, and inbox worklists. |
| **PACS** | Diagnostic DICOM viewer with 2D/MPR layouts, hanging protocols, calibrated measurements, structured reporting, and worklists. |
| **WSI Pathology Viewer** | Whole-slide digital pathology case accessioning, gigapixel pyramid tile viewer, tissue quantification, and sign-out reports. |
| **Pharmacy** | Verification queue with allergy, interaction, dose, and renal checks, controlled-substance dispensing, and ward views. |
| **Laboratory information system (LIS)** | Specimen collection, accessioning, delta checks, two-person verification, critical-value read-back, and HL7 logs. |
| **Bed management** | Real-time unit bed boards, admissions, transfers, discharges, isolation constraints, cleaning, and reservations. |
| **Central Station** | Remote patient monitoring (RPM) programs, connected devices, home readings, threshold alerts, and escalation actions. |
| **Scheduling and registration** | Front-desk patient registration, clinic scheduling, appointment requests, and encounter check-in workflows. |
| **Coding and billing** | ICD-10-CM/CPT coding workbenches, CMS-HCC risk adjustment, claims generation, and revenue-cycle auditing. |
| **Insurance (payer)** | Payer portal for X12 270/271 eligibility, prior authorization review, concurrent utilization management, and appeals. |
| **Patient portal** | Patient-facing record for released results, medications, imaging, appointments, refill requests, estimates, and messaging. |

## Agent-Native MCP Layer (70 Tools across 5 Domains)

- **Streamable HTTP MCP Endpoint:** `POST /agent-native/mcp?branch=<sandbox>`
- **Self-Discovery Catalog:** `GET /agent-native/info` (or `agent_native_info` MCP tool with optional `domain` / `query` filtering)
- **Machine-Readable Manifest:** `catalog.json`

### Clinical Chart & Reasoning (`clinical_*`, 23 tools)

| Tool Name | Description | Triggering Friction |
|---|---|---|
| `clinical_allergy_reconcile` | Lists documented AllergyIntolerances, cross-checks against active MedicationRequests, and optionally records a new audited AllergyIntolerance entry. | Missing capability & safety risk: no audited AllergyIntolerance write/reconciliation primitive linked against active prescriptions. |
| `clinical_care_note` | Author, optionally sign (preliminary -> final), and read-back verify a structured clinical note (FHIR DocumentReference) to the care team with linked FHIR provenance references.... | Unclear system state & error-prone entry: authoring, signing (preliminary -> final), and verifying clinical notes. |
| `clinical_causal_exposure` | Build a chronological pharmacovigilance exposure graph of medications ADMINISTERED (via MedicationAdministration, resolving eMAR + ICU + FHIR Medication catalog + route) within ... | Hidden temporal relationships: tracing nephrotoxin and drug exposures prior to acute lab deterioration. |
| `clinical_chart_distiller` | One-shot patient chart distiller returning demographics, Conditions, active MedicationRequests, AllergyIntolerances, Procedures, DiagnosticReports, recent Observations, open Tas... | Fragmented information & GUI latency cliff: reading problems, meds, allergies, labs, and buried notes requires 15–35 browser clicks across tabs. |
| `clinical_child_pugh` | Child-Pugh score/class from the record: last bilirubin (total), albumin and INR of the most recent hospital encounter (or a chosen encounter), ascites and encephalopathy points ... | Manual calculation & fragmented information: assembling bilirubin, albumin, INR, ascites, and encephalopathy for Child-Pugh class. |
| `clinical_encounter_adt` | Creates audited outpatient/inpatient Encounters (AMB/IMP/EMER) and completes open clinical inbox/worklist Tasks. | Cross-role mismatch & repetitive actions: outpatient encounter creation, inpatient ADT admission, and inbox task closure require multi-screen UI navigation. |
| `clinical_encounter_checklist` | Pre-completion clinical timeout verifier: reads back all active/stopped MedicationRequests, ServiceRequests, DocumentReferences, and open Tasks on the practice branch to verify ... | Unclear system state & poor recovery: silent API rejections or notes left in preliminary status go unnoticed without a pre-completion branch timeout check. |
| `clinical_evidence_matrix` | Constructs a structured diagnostic evidence matrix pairing candidate differential diagnoses against supporting/refuting Conditions, Observations, Medications, and DocumentRefere... | Memory burden & manual comparison: synthesizing multi-document findings into a source-linked differential diagnosis. |
| `clinical_film_timeline` | Align chest radiographs with the preceding film, PACS viewer, report, preceding creatinine and NTproBNP, and completed furosemide exposures over the prior 24 hours. | Fragmented information & manual comparison: aligning serial chest films with creatinine, NTproBNP, and diuretic doses. |
| `clinical_first_lab_after_med` | Event-anchored lab: given a medication administration (name + time as shown, UTC), confirm the administration exists on the MAR/ICU record and return the FIRST result of a lab a... | Hidden temporal relationships: manually aligning medication administration times against subsequent lab draws. |
| `clinical_fluid_pairs` | Pair pleural protein/LDH and ascitic albumin with nearest serum draws within 24 h. Shows Light's thresholds, SAAG, ties, missing evidence and specimens. | Manual calculation & hidden temporal relationships: pairing pleural/ascitic fluid labs with nearest serum draws within 24h for Light's/SAAG. |
| `clinical_kidney_staging` | Kidney staging from the record: (1) CKD: CKD-EPI 2021 race-free eGFR from the creatinine closest to the most recent urine albumin/creatinine ratio (configurable window), age at ... | Manual calculation: computing CKD-EPI 2021 eGFR and KDIGO G/A staging from scattered creatinine and UACR labs. |
| `clinical_lab_query` | Query laboratory results without FHIR 500-row truncation, with automatic UTC alignment, specimen filtering, dynamic reference-range flagging (low/normal/high even when Observati... | Information overload & truncation: EHR lab tables truncate at 500 rows and mix UTC/local clocks. |
| `clinical_mar_reconcile` | Reconcile historical and active MedicationAdministration records across both eMAR and ICU inputevents profiles, resolving cryptic formulary codes (e.g., BACTDS, ZOSY4FPB, FURO40... | Conflicting evidence: reconciling ward eMAR administrations against ICU charted infusions. |
| `clinical_mar_window` | Review completed administrations in a half-open UTC window with dose, method, actual and ordered route, and linked order and drug identities. Optional case-insensitive literal s... | Fragmented information: reviewing actually administered doses, routes, and linked orders across a UTC window. |
| `clinical_medication_reconcile` | Atomically discontinues/stops an existing active MedicationRequest (status="stopped") and optionally places a replacement MedicationRequest to prevent duplicate or conflicting c... | Poor recovery & conflicting evidence: modifying chronic therapy without stopping the prior order creates duplicate active prescriptions. |
| `clinical_multimodal_timeline` | Build one synchronized longitudinal timeline aligning serial imaging studies (with accession numbers, exact UTC timestamps, unread/final status, and prior DiagnosticReport impre... | Fragmented information: reconstructing inpatient clinical trajectory across labs, vitals, meds, and encounters. |
| `clinical_order_resolver` | Universal formulary-independent audited order writer for MedicationRequest (status="ordered") and ServiceRequest (labs, imaging, referrals, procedures) with built-in drug-allerg... | Error-prone entry & broken functionality: inpatient GUI formulary dropdowns reject outpatient drugs and lack pre-flight allergy/duplicate safety checks. |
| `clinical_physiological_normalizer` | Normalizes patient vitals and key laboratory values against age- and sex-adjusted physiological reference brackets (pediatric, adult, geriatric) using the patient birthDate and ... | Manual calculation & missing context: applying age- and sex-specific vital/lab reference ranges from neonates to geriatrics. |
| `clinical_stage_review` | Review CKD-EPI 2021 G/A, encounter creatinine AKI, or code-proxy Child-Pugh with selected inputs and rule. Optional encounter overrides default for AKI/liver. | Unclear provenance & manual calculation: verifying AKI creatinine baselines and staging rules with source links. |
| `clinical_unified_timeline` | Builds a reverse-chronological cross-modality timeline merging Conditions, MedicationRequests, Observations, Procedures, and DocumentReferences for one patient. | Hidden temporal relationships: correlating symptom onset, medication changes, labs, and outside reports across separate chronological tables. |
| `clinical_unstructured_signal_extractor` | Extracts structured clinical signals (ICU fluid balance, active infusions, ECG interpretations, nursing Braden/Morse scores, pharmacy DUR alerts) buried inside unstructured Docu... | Poor representation & missing capability: specialty workstation values (ICU fluid balance, infusions, ECG HR, Braden scores, DUR alerts) are buried inside unstructured notes. |
| `clinical_workup_gap_detector` | Checks a list of expected diagnostic tests, labs, or imaging studies against structured Observations, ServiceRequests, DiagnosticReports, and clinical notes, explicitly distingu... | Hidden uncertainty or missingness: EHR does not distinguish confirmed negative from never ordered, pending, or mentioned only in prose. |

### Radiology Imaging & PACS (`imaging_*`, 18 tools)

| Tool Name | Description | Triggering Friction |
|---|---|---|
| `imaging_annotate` | Place a saved annotation on an image the way the PACS viewer does. Give the point as FRACTIONS of image width/height (x,y from top-left, 0..1) - the tool reads Rows/Columns from... | Missing capability: persisting calibrated lesion/finding annotations linked to DICOM instances. |
| `imaging_change_ledger` | Longitudinal ledger of findings and devices across a patient's reported studies: per finding/device type, the sequence of (accession, date, present/negated, side, zone, tip, cha... | Manual comparison: tracking interval change across serial imaging studies and reports. |
| `imaging_compare` | Compare two reader-selected images for the same patient and retain both source reports and dates. Returns labeled reference and target frames in their original geometry. | Manual comparison: comparing serial radiographs side-by-side in original geometry with linked prior reports. |
| `imaging_ct_nodule_screen` | Quantitative 3D lung nodule candidate screening aid for chest CTs. Segments 3D aerated lungs, detects intrapulmonary soft-tissue/part-solid/ground-glass nodule candidates >= min... | Information overload & manual comparison: screening lung CT volumes for candidate pulmonary nodules. |
| `imaging_ct_slice_inspect` | Inspect a specific CT/MR slice (resolved by frame_index, viewer_image_number, or slice_position_mm) at full resolution across one or more windows (e.g., ["mediastinum", "lung"])... | Poor representation: inspecting specific CT slices with calibrated physical pixel spacing. |
| `imaging_ct_vessel_measure` | Calibrated CT vascular lumen measurement engine (for aortic root, ascending/descending aorta, or custom ROI). Fetches uncompressed DICOM slices via /dicom-web/wado, converts to ... | Manual calculation: calibrated vessel diameter and aortic/pulmonary artery measurements on CT. |
| `imaging_ct_volume_index` | Index a CT/MR study matching the PACS viewer slice ordering (ImagePositionPatient[2] ascending; slice_position_mm = SliceLocation ?? IPP[2]) with calibrated spacing and DICOM LP... | Missing context: indexing CT series geometry, slice thickness, z-locations, and instance counts. |
| `imaging_ctpa_screen` | Targeted quantitative + multi-window screening pack for CT pulmonary angiograms (CTPA) and contrast chest CTs. Automatically landmarks the PA tree, cardiac 4-chamber level, lung... | Poor representation & information overload: reviewing CT pulmonary angiography in PE vascular windowing. |
| `imaging_frame` | View a PACS instance as an MCP image with original pixel coordinates, slice location, lung or mediastinal window, optional ruler and 10 mm square CT ROI. Index orders instances ... | Poor representation: browser PACS viewer lacks programmatic HU windowing, rulers, and calibrated CT ROIs. |
| `imaging_measure` | Calibrated measurement on one image/slice, computed from the pixel data and header spacing: kind=roi (ellipse: center x,y + radius_mm or radii in mm; returns mean/sd/min/max HU ... | Manual calculation: computing calibrated linear/area measurements from DICOM pixel spacing. |
| `imaging_patient_timeline` | All imaging studies of one patient (by MRN) oldest-to-newest in ONE call: accession, date, modality, views, study id, series uids, report status, full report text, and a structu... | Fragmented information: assembling all imaging studies for a patient chronologically with report status. |
| `imaging_render` | Render one image/slice of a study as a JPEG the agent can look at, with CT window presets (Lung, Mediastinum, Soft Tissue, Bone or explicit center/width), optional crop (fractio... | Poor representation: rendering arbitrary DICOM instances with custom window/level settings. |
| `imaging_report_finalize` | Create or update and finalize (sign) a radiology DiagnosticReport on a PACS study (sandbox branch only; refuses main). Validates all state-machine guards (Technique, Findings, I... | Unclear system state: transitioning radiology reports from preliminary to finalized signed status. |
| `imaging_reports_fetch` | All imaging reports (DiagnosticReport, PACS) for many patients in one call: accession, study date, modality/title, status, impression, full text, and a rule-based triage suggest... | Fragmented information: retrieving accession-linked imaging reports, addenda, and source attachments. |
| `imaging_save_report` | Create or update the radiology report for one study (by accession, study_id, or mrn = its newest unread study) exactly as the PACS reporting screen does: technique, findings, im... | Error-prone entry: saving structured radiology DiagnosticReports through audited PACS write paths. |
| `imaging_stack` | Review a CT stack in ordered pages of up to 12 slices. Sampling stride is explicit. Reopen an individual index with imaging_frame for measurements. | Repetitive actions: scrolling slice-by-slice through multi-hundred-slice CT stacks in a web GUI. |
| `imaging_triage_batch` | Batch-triage radiology reports across multiple patients (by MRN list, MRN range, or all hospital patients), bypassing the PACS 10-per-modality cap and global 2000-row FHIR trunc... | Competing priorities: batch-triaging imaging reports by clinical urgency and follow-up needs. |
| `imaging_worklist_query` | Query ALL radiology (PACS) and whole-slide pathology studies on the active branch without the 10-per-modality UI truncation. Filter by MRN(s), accession, study_id, modality (DX/... | Competing priorities: querying unread/preliminary radiology worklist studies by modality and urgency. |

### Digital Pathology & WSI (`pathology_*`, 2 tools)

| Tool Name | Description | Triggering Friction |
|---|---|---|
| `pathology_save_fragment` | Save one reviewed tissue outline and its calibrated mask area as a preliminary slide annotation in the practice copy. Supply the reviewed candidate’s key from imaging_fragments. | Missing capability: saving reviewed tissue outline masks and calibrated areas as preliminary slide annotations. |
| `pathology_slide_quantify` | Calibrated quantitative whole-slide image (WSI) tissue fragment analyzer and annotator. Fetches pyramid tiles via the platform HTTP tile API, segments tissue fragments >= min_ar... | Poor representation & manual calculation: quantifying whole-slide pathology tissue fragment outlines and calibrated areas. |

### Insurance & Payer Operations (`insurance_*`, 12 tools)

| Tool Name | Description | Triggering Friction |
|---|---|---|
| `insurance_appeal_record` | Join a hospital authorization, denial notices, appeal rights and overlapping encounters for a selected admission date. Displays the original offsets and sources. | Fragmented information: joining denied authorizations, denial notices, appeal rights, and encounters. |
| `insurance_emergency_exception` | For a denied admission authorization: pulls the auth, the plan type, and the patient's FHIR Encounters around the admission to find the emergency-department arrival and the inpa... | Hidden temporal relationships: evaluating inpatient precertification denials against emergency-admission exception rules. |
| `insurance_encounter_timeline` | For appeals/denials: lists a patient's encounters (class, ED vs inpatient, start/end, admit source) and their auths/claims, and flags whether an inpatient stay began through the... | Hidden temporal relationships: aligning hospital encounters, admissions, and payer authorization timelines. |
| `insurance_evaluate_policy` | Dynamically check whether a patient's active plan requires prior authorization for a service/drug code (HCPCS/CPT/RxNorm/local) and evaluate EVERY criterion of the plan's confir... | Manual comparison: evaluating live patient chart criteria against payer coverage policy requirements. |
| `insurance_evidence` | Retrieve date-bounded clinical evidence, versioned authorization criteria, chart inventory and optional same-specimen percentage calculations. Returns candidates for clinician r... | Unclear provenance: gathering source-linked clinical evidence packets for payer review. |
| `insurance_file_appeal` | Draft an appeal letter with structured provenance citations, verify/apply physician signature under the caller's authorized role (never silently elevating permissions), and subm... | Error-prone entry: drafting, signing, and submitting provenance-cited payer appeal letters. |
| `insurance_good_faith_estimate` | Run live X12 270/271 eligibility verification across ALL active coverages (primary and secondary), audit statutory Coordination of Benefits (COB) payer order (Medicare Secondary... | Manual calculation: running X12 270/271 eligibility across primary/secondary coverages for patient cost estimates. |
| `insurance_member_summary` | One call for a patient's insurance picture: resolves a patient number (N931701) to the FHIR id; returns coverage in COB order with plan type, benefits (deductible, coinsurance, ... | Fragmented information: combining member demographics, active coverages, accumulators, and auth history. |
| `insurance_patient_message` | Send a patient a portal message through the platform's own Communication path (appears in the EHR Messages screen and the Patient Portal), after checking reading level (Flesch-K... | Coordination gaps: sending plain-language coverage, estimate, or appeal updates to the patient portal. |
| `insurance_payer_deadline_triage` | Insurer utilization-management (UM) statutory deadline triage engine. Evaluates prior-authorization requests within a received date window as of a specified UTC timestamp (as_of... | Competing priorities: ranking open payer requests against statutory standard/expedited turnaround deadlines. |
| `insurance_receipt` | Verify a submitted authorization against the intended patient and expected result IDs. Distinguishes the hospital attachment list from an insurer decision. | Unclear system state: verifying audited submission receipts and status transitions on payer requests. |
| `insurance_submit_prior_auth` | Submit a prior authorization (or attach additional lab/note records to an existing PA) through /api/ins/auth WITH FHIR Observation lab results attached (fixing the GUI limitatio... | Error-prone entry & repetitive actions: assembling and submitting audited prior-authorization requests. |

### Cross-Application Orchestration (`crossapp_*`, 15 tools)

| Tool Name | Description | Triggering Friction |
|---|---|---|
| `crossapp_chart_documents` | Create (draft) or list chart documents for one or many patients in one call via the EHR write path (DocumentReference, docStatus=preliminary so a human signs it). Each item: {mr... | Fragmented information: clinical reports and outside notes are buried as Base64 DocumentReferences across tabs. |
| `crossapp_cohort_temporal_screen` | Screen a hospital cohort (MRN range, MRN list, or all patients) for temporal ED/inpatient clinical trial eligibility (default preset: sepsis-induced hypotension trial — within 2... | Repeated information gathering: screening multi-patient cohorts with temporal lab/diagnosis criteria. |
| `crossapp_diagnoses` | Join documented Condition codings to encounter start dates across MRNs. Optional encounter year and literal code prefixes (dots ignored). Returns matching evidence, unresolved e... | Fragmented information: joining Condition ICD codes to encounter start dates across patients. |
| `crossapp_draft_diagnosis_note` | Save a preliminary chart note on a practice branch for a reviewer-selected set of documented diagnoses. Verifies the patient and condition IDs, includes recorded coding and sour... | Unclear provenance: drafting source-linked diagnosis review notes with verified Condition IDs and versions. |
| `crossapp_draft_public_health_report` | Draft one or more standardized "Public health case report" DocumentReference entries in patient charts (sandbox branch only; refuses main). Automatically embeds patient demograp... | Error-prone entry: assembling structured public-health surveillance case reports with source citations. |
| `crossapp_encounter_windows` | Align selected observations and medication administrations to encounter start times. Returns source-linked evidence, elapsed hours, recorded encounter links, missing dates and s... | Hidden temporal relationships: aligning observations and medication administrations to encounter start times. |
| `crossapp_followup_review` | Collect one practice patient’s imaging report statuses, orders, task ownership, message recipients and hospital-side authorization statuses. Keeps explicit references and unavai... | Coordination gaps: checking imaging report statuses, pending orders, task ownership, and auths across apps. |
| `crossapp_hcc_v28_evaluate` | Evaluate CMS-HCC Version 28 (2026 model) payment categories for a patient from diagnosis codes recorded on encounters in a target calendar year (or all years). Fixes unloaded re... | Manual calculation & missing capability: mapping encounter ICD-10 codes to CMS-HCC V28 payment categories. |
| `crossapp_incidental_followup_execute` | Execute closed-loop follow-up steps for an incidental finding across EHR, Orders, Insurance Prior Authorization, Follow-Up Task Assignment, and Patient Portal Messaging in one a... | Repetitive actions & coordination gaps: executing multi-step follow-up orders, tasks, and patient notifications. |
| `crossapp_incidental_followup_plan` | Read-only cross-app pre-flight audit for closing the loop on an incidental imaging finding. Inspects PACS DiagnosticReports, EHR Conditions, ServiceRequests, signed DocumentRefe... | Coordination gaps & dependency management: planning guideline-concordant follow-up for incidental imaging findings. |
| `crossapp_nndss_surveillance_screen` | Screen a hospital patient cohort (all patients, MRN range, or MRN list) against the CDC NNDSS (2026) nationally notifiable infectious disease list across BOTH ICD-10-CM and ICD-... | Repeated information gathering: screening patient cohorts for reportable public-health conditions. |
| `crossapp_patient_registry_upsert` | Registers a new patient via audited POST /fhir/R4/Patient with birthDate, gender, and MRN identifier, and returns round-trip read-back verification of stored demographics. | Error-prone entry & unclear system state: patient registration silently masks Patient.name to numbered MRN without confirming stored DOB/gender. |
| `crossapp_resolve_patients` | Resolve a list or range of MRNs (e.g. N931632..N931731) to Patient ids in one call, reporting MRNs with no chart. Removes per-patient lookup loops; use the ids with any other to... | Repeated information gathering: resolving multiple patient MRNs and FHIR IDs one-by-one in the UI search bar. |
| `crossapp_send_staff_message` | Send an internal hospital Communication addressed to a named staff recipient or role (e.g., "Research coordinator", "Study coordinator", "Infection prevention") on the sandbox b... | Coordination gaps: routing audited clinical handoff messages to staff roles across departments. |
| `crossapp_trial_prescreen_ed` | Cohort pre-screen against ED-arrival-anchored criteria across many patients: within window_hours of each emergency encounter start, an antibiotic administration (route inferred,... | Repeated information gathering: evaluating ED/inpatient cohort eligibility against trial inclusion/exclusion rules. |

## Quick Start

```bash
npm install
PORT=5330 DEMO_MODE=true node server/index.mjs
```

- Human GUI: `http://localhost:5330/`
- Agent-Native MCP endpoint: `http://localhost:5330/agent-native/mcp?branch=<sandbox>`
- Agent-Native tool catalog: `http://localhost:5330/agent-native/info`
