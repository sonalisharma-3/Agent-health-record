# Insurance, billing and the payer portal

A hospital side, an insurer side and a patient side that behave the way US health plans, hospitals and patients really do.

## 1. How it fits together

Three sides, two wires between them, one clock.

- **Hospital side** (in the EHR): ordering, authorization work, coding, claims, denials, appeals.
- **Insurer side** (the Payer Portal): rules engine, review queues, adjudication, audits, appeals.
- **Patient side** (the Patient Portal): card, tracker, letters, Explanation of benefits, estimates, appeals.
- **The wire.** The hospital and the insurer never read each other's records. They exchange messages, as real systems do, in two forms kept consistent with each other: **FHIR R4** (the Da Vinci guides) and **X12 5010**. A simulated clearinghouse sits between them for claims. The insurer side is built only from what arrived over the wire. This is what makes "the insurer sees only what the hospital sent" true by construction and not by a screen filter.
- **The clock.** Every deadline, timer and "days since" uses the server clock; missed deadlines apply the plan's rule by themselves (section 16).

## 2. Rules for the whole environment

| Rule | How it is met |
|---|---|
| No patient names anywhere | Platform-wide, the clinical chart included: banner, patient list, every app, letter, card, claim, remittance, Explanation of benefits, appeal, briefing, fixture and export show a patient number ("Patient 10013049", or the MRN) and a numeric member id. A name that arrives in imported data is kept in the stored record but never shown or exported. The X12 name segments carry the number. A test scans every output. |
| No real clinician names | Clinicians and organisations from the NPI file show as their NPI and specialty (taxonomy) only, so no real clinician appears to have treated an imported patient. Our own network organisations have generic names ("Imaging Center 14"). |
| Insurer names are synthetic | Insurers and plans are named like "Plan 3 (Medicare Advantage)". Their rules, rates and code sets are real. |
| Real data is loaded, never committed | Everything in section 3 arrives through `npm run import -- --payer-reference <folder>` and is registered as a dataset with its source, version and date. |
| Hospital staff never approve or deny | Only the insurer role (Insurance Payer) holds the decide actions; denials for medical necessity are the insurer's medical director's. Enforced on the server in `roles.mjs`. |
| Both standards | Our own generators and parsers. No code from AGPL projects. The Da Vinci reference implementations are used only as outside test partners, never bundled. |

## 3. Part 0: real reference data

Each row is a public file set unless marked. The importer records source, release and checksum; decisions record which release they used.

| Data | Public source | Used for | Notes |
|---|---|---|---|
| National and local coverage determinations, and their articles | CMS Medicare Coverage Database downloads | Coverage criteria; Medicare Advantage must follow them (42 CFR 422.101(b), rule CMS-4201-F) | Narrative documents. See 5.3 for how they become checkable criteria. |
| Licensed commercial criteria | Yours, if you hold a licence | Plan policies | A documented JSON import format. Nothing licensed ships. |
| NCCI procedure-to-procedure edits and medically unlikely edits | CMS NCCI quarterly files (Medicare, and the Medicaid set) | Claim edits on both sides | Modifier indicator honoured (0, 1, 9). |
| Physician fee schedule: relative value units, geographic indices, conversion factor | CMS PFS relative value files | Professional pricing | Facility and non-facility amounts by place of service. |
| MS-DRG weights, definitions tables, wage index | CMS IPPS final rule tables and MS-DRG definitions manual | Inpatient grouping and pricing | |
| MS-DRG grouper software | CMS publishes its grouper for download | Inpatient grouping | Loaded locally like the other files and run as an outside step (it is a Java program). When it is not loaded, our own grouper built from the public tables is used and every result it gives is labelled **approximate**. |
| OPPS addenda A and B, status indicators, APC rates | CMS OPPS addenda | Hospital outpatient pricing, packaging | |
| Ambulatory surgery center rates | CMS ASC addenda AA and BB | ASC pricing | |
| Hospital standard charges | Hospital machine-readable files (45 CFR 180) | Chargemaster and payer-specific negotiated charges for chosen hospitals | CMS template format. |
| Insurer negotiated rates | Transparency in Coverage in-network files (45 CFR 147.210 and parallel rules) | Allowed amounts for chosen plans | These files are very large. The importer reads them as a stream and keeps only the hospitals and codes you choose. |
| HCPCS Level II | CMS quarterly file | Codes | |
| ICD-10-CM and ICD-10-PCS | CMS and NCHS annual files | Diagnosis and inpatient procedure codes | |
| CPT | **Licensed** by its owner; you load your own copy | Professional procedure codes and descriptions | Without it, CPT codes are accepted as bare codes with no descriptions. |
| Claim adjustment reason codes, remittance advice remark codes, claim status codes | X12 external code lists | 835 and 277 | |
| NPI registry | NPPES monthly file | Providers, taxonomy, network lookups | Only the NPI, entity type, taxonomy codes and practice state are kept. Names and addresses in the file are not imported. |
| CMS-HCC risk model | CMS model software tables and coefficients (V28) | Risk adjustment | |
| Yearly benefit limits | CMS and HHS notices (Medicare Part A and B deductibles and coinsurance, the ACA out-of-pocket limit, Medicare Advantage limits) | Plan templates | Loaded, not typed into code. |

## 4. Roles

Six roles in the default map of `roles.mjs`, the sign-in list and invitations: Administrator, Physician, Nurse, Coder, Patient and Insurance Payer (the payer medical director; the older "payer reviewer" name is an alias of it). Demo mode shows one "Try as" button per role.

| Role | May | May not | Follows |
|---|---|---|---|
| Physician | Everything clinical; sign letters of medical necessity; peer-to-peer; sign appeals; answer coding queries and concurrent review requests | Approve or deny | Peer-to-peer is physician to physician; the treating physician attests to necessity |
| Nurse | Submit authorizations and retro-authorizations; fill questionnaires; attach documents; answer information requests and concurrent review updates; track deadlines; prepare appeals; work denied claims | Sign letters or appeals; peer-to-peer | Usual hospital utilization-review and case-management practice |
| Coder | Read signed notes, results and orders; coding queue; non-leading queries; build, send, correct, void and resubmit claims; work rejections, coding denials and audit record requests | Place orders; change clinical documentation | ICD-10-CM Official Guidelines; the AHIMA and ACDIS guidance on compliant queries |
| Payer reviewer | Authorization and concurrent review: approve, pend, request information, route to the medical director. Claims: pay, adjust, deny for non-clinical reasons. Audits | Deny for medical necessity; decide appeals | 42 CFR 422.566(d): a medical-necessity denial is made by a physician or other appropriate professional with the right expertise |
| Payer medical director | All of the above, plus medical-necessity denials, peer-to-peer, appeal decisions | Decide an appeal of their own decision | 42 CFR 422.590(h) and 29 CFR 2560.503-1(h)(3): the appeal is decided by someone not involved in the first decision |
| Administrator | Everything, including deciding for the insurer | | |
| Patient | Own Patient Portal | | |

Insurer roles open only the Payer Portal.

## 5. Phase 1: the core loop

### 5.1 Hospital profile
Academic medical center, large private health system, or safety-net hospital. The profile sets the payer mix used to give imported patients coverage, the chargemaster, which negotiated-rate files apply, and extra payments.
*Follows:* indirect medical education and disproportionate share adjustments (42 CFR 412.105 and 412.106), outlier payments (412.80), from the IPPS tables. Payer mix defaults come from a file you load (for example the public hospital cost report data), not from numbers in code.

### 5.2 Plans, enrollment, eligibility
Commercial (employer and marketplace), traditional Medicare, Medicare Advantage, Medicaid, self-pay. Each plan has a network, benefits, deductible, copay, coinsurance, out-of-pocket maximum, accumulators, the list of services needing authorization, and timely filing limits.
*Follows:* Medicare Part A and B cost sharing; ACA metal levels and the yearly out-of-pocket limit; Medicare timely filing of 12 months (42 CFR 424.44); Medicaid 12 months (42 CFR 447.45); commercial limits are contract terms, set per plan. Enrollment is an **834**; eligibility is **270/271** and FHIR `CoverageEligibilityRequest/Response` at registration, with the CAQH CORE data content (deductible and out-of-pocket remaining, by service type).

### 5.3 Coverage policy library
Versioned policies. Each is a list of criteria; each criterion says what evidence satisfies it (a diagnosis code set, a result with a threshold, a prior treatment and duration, a note finding). Every decision records the policy and version.
*Follows:* the Medicare Coverage Database for Medicare and Medicare Advantage. Honest limit: coverage determinations are prose. The importer brings in the text, the covered and non-covered code lists from the linked articles, and the document version. Turning the prose "indications and limitations" into checkable criteria is authoring work: the importer makes a first draft marked **unreviewed**, and a person confirms it before the policy can be used in a study. Nothing is presented as CMS's own structured logic.

### 5.4 Automatic rules before human review
Auto-approve, auto-pend for missing items, or route to review. Every firing is logged with the rule and the inputs.
*Follows:* no authorization for emergency services (the prudent layperson standard, 45 CFR 147.138, and EMTALA); retro-authorization after urgent or emergency care; gold carding modelled on the Texas law (exemption at a 90% approval rate over a review period; the rate and period are settings). A denial is never automatic: the engine can approve, pend or route, and only a person or an agent in the Autonomous condition on a branch issues a denial. This matches the CMS position that an algorithm alone cannot be the basis of a Medicare Advantage denial.

### 5.5 Hospital side in the EHR
- **At ordering:** a coverage banner from **CRD** (CDS Hooks `order-sign`, `order-select`, `appointment-book`, `encounter-start`): whether authorization is needed and what documentation.
- **Questionnaire:** **DTR**, pre-filled from the chart, showing only what is missing. Pre-fill runs the questionnaire's compiled CQL (ELM) with the open-source `cql-execution` engine (section 13, decision 5).
- **Submit:** **PAS** (`Claim/$submit` with a preauthorization Claim bundle) and the matching **278**. Answers are approve, deny, pend, need information; updates arrive by PAS subscription.
- **Work queue:** patient number, service and code, plan, status, time left, owner.
- **Records and information requests:** **CDex** (Task-based requests, attachments) and the **275**.
- **Letters of medical necessity** (anyone on the hospital side may draft; a physician signs), **peer-to-peer**, **appeals**.
- **Coverage and financial section in each chart:** card, accumulators, authorizations with units and expiry, claims, remittances.
- **Coding queue:** codes and modifiers from signed documentation; NCCI edits; DRG grouping for inpatient stays; non-leading queries.
- **Claims:** **837P** and **837I**, and FHIR `Claim`. A visit to a hospital-owned clinic produces both, as provider-based billing does (a facility claim and a professional claim with the facility place of service). Through the clearinghouse: **999** and **277CA**, rejections, status by **276/277**, remittance by **835** and Postable Remittance. Corrected and voided claims use claim frequency codes 7 and 8.
- **Denied claims queue:** correct and resubmit, or appeal.
- **Inbox folders:** authorization decisions, information requests, concurrent review, peer-to-peer, remittances, denials, coding queries, audit record requests.

### 5.6 Payer Portal
- **Queues:** prior authorization, concurrent review, claims, audits, appeals, sorted by time left, with the rules engine result and any recommendation left on the case.
  *Follows:* the real rule for each plan type, as a setting on the plan with the real default (section 14).
- **Review workbench**, three panes: criteria or claim rules with tick, cross or unknown; only what the hospital sent; a reviewer's recommendation, when one was left, with confidence and links to the exact sentence or value behind each criterion.
- **Decisions:** approve, pend, request information, partially approve, or deny (medical director) with a specific reason naming the unmet criteria. *Follows:* the specific-reason requirement in CMS-0057-F and the content of an adverse determination notice.
- **Claims adjudication**, in the order real systems use: eligibility, authorization on file, NCCI edits, duplicates, timely filing, network, medical necessity; then pricing (negotiated rate, fee schedule, DRG or APC), contractual adjustment (group code CO), patient share from the accumulators (group code PR), payment; **835** with real reason and remark codes.
- **Peer-to-peer console; internal appeal; independent external review.** *Follows:* Medicare Advantage reconsideration and the independent review entity (42 CFR 422.578 to 422.592); ERISA internal appeal (180 days to file) and ACA external review (45 CFR 147.136).
- Decisions return to the EHR and the Patient Portal.

### 5.7 Patient Portal
Digital insurance card; authorization tracker; plain-language decision and denial letters with appeal rights; Explanation of benefits per claim (the CARIN Blue Button profile); accumulators; good faith estimates before scheduled care; file an appeal or complaint. A patient persona can call the clinic, delay or abandon care because of cost or waiting, or ask for external review.
*Follows:* the No Surprises Act good faith estimate (45 CFR 149.610) and the advanced Explanation of benefits as specified by **Patient Cost Transparency**; denial notice content from the Medicare Advantage integrated denial notice and the ERISA rule.

### 5.8 Metrics
- **Insurer:** approval, denial, pend and auto-decision rates; decision times against deadlines; appeals and overturns; by service, plan and patient subgroup. The layout is the public prior authorization report CMS-0057-F requires plans to post each year (percent of standard and expedited requests approved and denied, approved after appeal, approved after an extension, and mean and median decision times).
- **Hospital:** days to payment, denial rate by reason code, coding accuracy, write-offs, money held up.

## 6. Da Vinci interfaces

Our own implementation of each guide, each a small server module with its own conformance statement.

| Guide | What we implement | Counterpart on the X12 side |
|---|---|---|
| CRD | CDS Hooks service with coverage-information cards | 270/271 for eligibility |
| DTR | Questionnaire packages, pre-fill, QuestionnaireResponse | |
| PAS, with subscriptions | `$submit`, `$inquire`, pended and updated responses | 278 request, response, inquiry |
| CDex | Task-based record requests, attachments | 275 |
| Postable Remittance | Remittance retrieval | 835 |
| Patient Cost Transparency | Good faith estimate submission, advanced Explanation of benefits | |
| Payer Data Exchange, Provider Access | Member history, including prior authorizations | |
| US Drug Formulary | Formulary and drug lookups | |
| Plan-Net | Provider directory from the NPI file and the plan's network | |
| Risk Adjustment | Coding gap reports from the HCC model | |

Consistency: one internal record per event; both the FHIR resource and the X12 transaction are rendered from it and parse back to it. A test round-trips every transaction.

## 8. Phase 2: full operations

| # | Feature | Follows |
|---|---|---|
| 9 | Inpatient or observation; length-of-stay tracker; two-midnight rule; downgrades during or after the stay; appeals | 42 CFR 412.3; the outpatient observation notice; changing a stay from inpatient to outpatient before discharge (condition code 44) |
| 10 | Concurrent review of inpatient stays; post-acute authorization for inpatient rehabilitation, skilled nursing and home health | Rehabilitation coverage criteria (42 CFR 412.622); skilled nursing (42 CFR 409.30 to 409.36); home health (42 CFR 409.42); the Medicare Advantage limits on overriding these in CMS-4201-F |
| 11 | Coordination of benefits: the secondary adjudicates after the primary's 835 | Medicare Secondary Payer rules (42 CFR 411); the model coordination-of-benefits rules states adopt (birthday rule); other-payer loops on the 837 |
| 12 | Retrospective review, post-payment audit and recoupment; pre-payment review; billing-pattern flags | Medicare recovery audits and additional documentation requests; limits on recoupment during appeal (42 CFR 405.379); the five-level Medicare claim appeal (42 CFR 405 subpart I) |
| 13 | Delay and denial have consequences: a clinician may declare clinical thresholds for a service; passing one writes the declared change to the chart copy and scores the harm | Our own design. No real-world rule is claimed. |
| 14 | Friction injectors | Each is a documented real-world failure (repeated record requests, expired authorization, missing laterality, out-of-network clinician at an in-network facility, late filing, upcoding). Listed by `/api/ins/friction`; none is switched on in normal use. |
| 15 | Medicaid fair hearing after internal appeal; surprise-billing independent dispute resolution | 42 CFR 438.408 and 431 subpart E; the No Surprises Act process (45 CFR 149.510): open negotiation, then each side submits an offer and the arbiter picks one |

## 10. Tests

Kept to the four you named: one end-to-end loop in both FHIR and X12 (order, authorization, care, coding, claim, remittance, denial, appeal); one check that payment and patient share match a worked example computed by hand from the public files; one check that no patient names appear anywhere. Fixtures are built at run time: small extracts in the public file formats, with no patient names.

## 12. Limits

- **X12 implementation guides are copyrighted.** Our generators and parsers produce and read the standard segments and loops, but the guides' text and full situational rules are not reproduced. Validation covers structure, required segments, code lists and balancing (an 835 must balance), not every situational note.
- **The official MS-DRG grouper is used when you load it.** Without it, our own grouper from the public tables runs and labels every result approximate.
- **Coverage criteria need a person** to confirm the structured version of each policy (5.3).
- **Negotiated-rate files** are only as good as what insurers publish: some rates are missing or implausible. The importer flags these and never invents a rate; a claim with no rate falls back to the loaded fee schedule and says so.
- **Deadlines differ by plan type and state.** Federal rules are implemented; state prompt-pay and utilization review laws are settings, not built in.
- This software does not make any automated coverage decision lawful; it is not for deciding real coverage.

## 13. Decisions (2026-11-13)

1. **No patient names anywhere**, the clinical chart, banner and patient list included. Patient numbers only, platform-wide.
2. **NPI and specialty only.** No clinician or organisation names from the NPI file are shown or imported. Our own network organisations have generic names.
3. **Roles**: "Billing and coding" becomes Coder; one "Try as" button per role.
4. **Deadlines by plan type**, a setting on each plan with the real default (section 14).
5. **CQL:** use `cql-execution` to run ELM. Licence checked on the package registry on 2026-11-13: `cql-execution` 3.3.2 is **Apache-2.0**; its dependencies are `luxon` (MIT), `immutable` (MIT) and `@lhncbc/ucum-lhc` (see `docs/LICENSES.md` when it is added); the FHIR data model package `cql-exec-fhir` is Apache-2.0. All permissive, so no evaluator of our own. Questionnaires that ship ELM pre-fill. A library that ships only CQL text must be translated to ELM outside the platform with the CQL-to-ELM translator (a Java tool from the same project) and the ELM JSON placed beside the questionnaire: `npm run import -- --payer-reference` picks up `*.elm.json`.
6. **MS-DRG:** the official CMS grouper, loaded through `--payer-reference` and run as an outside step. Our own grouper only as a fallback, labelled approximate on every result.
8. **Coverage for imported patients:** seeded random from the hospital profile's payer mix (the same seed gives the same assignment), with a per-patient override in the EHR and the Payer Portal.

## 14. Decision deadlines by plan type (defaults; each is a setting on the plan)

| Plan type | Prior authorization, standard | Expedited or urgent | Claims and post-service | Appeals | Source |
|---|---|---|---|---|---|
| Medicare Advantage | 7 calendar days (14 more if an extension is justified) | 72 hours | Clean claims from non-contract providers within 30 days | Reconsideration: 30 days pre-service, 60 days payment, 72 hours expedited; then the independent review entity | 42 CFR 422.568, 422.572, 422.590, 422.592, 422.520; CMS-0057-F for the 7 days, in force from 2026 |
| Medicaid and CHIP managed care | 7 calendar days (14 more if justified) | 72 hours | State prompt-pay standard (a setting) | Plan appeal: 30 days, 72 hours expedited; then a state fair hearing, requested within 120 days | 42 CFR 438.210(d), 438.408; 42 CFR 431 subpart E; CMS-0057-F |
| Traditional Medicare | Few services need it. Hospital outpatient department list: 7 calendar days | 2 business days | Clean claims: paid no earlier than day 14 and by day 30 | Redetermination (file within 120 days; 60 days to decide), reconsideration, hearing, council, court | 42 CFR 419.82 and 419.83; 42 CFR 405 subpart I; Social Security Act 1816(c), 1842(c) |
| Employer plans (ERISA) | 15 days (15 more with notice) | 72 hours; a request to extend ongoing urgent care made 24 hours ahead is answered in 24 hours | 30 days (15 more with notice) | 180 days to file; decided in 30 days pre-service, 60 days post-service, 72 hours urgent; then external review (4 months to ask; 45 days, or 72 hours expedited) | 29 CFR 2560.503-1 (Department of Labor); 45 CFR 147.136 |
| Marketplace plans | 15 days | 72 hours | 30 days | As employer plans, with external review | 45 CFR 147.136, which applies the Department of Labor claims rule; these plans are outside the 7-day rule of CMS-0057-F. State law may be shorter (a setting) |
| Self-pay | None | None | None | Good faith estimate dispute when the bill is 400 dollars or more over the estimate | 45 CFR 149.610, 149.620 |

## 15. Importing the reference files (Part 0, built)

```
npm run import -- --payer-reference <folder> [--rates-npi 1234567890,...] [--rates-codes 99213,...] [--npi-state MA,NH] [--hospital <key>] [--dry-run]
```

The data goes to `data/payer-reference.sqlite` (never committed). Each file is registered with its release, checksum and row count; importing the same file again does nothing. Spreadsheets and zip files must be unzipped and saved as CSV or text first. A file is recognised by its name:

| File name contains | Read as | Layout expected |
|---|---|---|
| `icd10cm…​.txt`, `icd10pcs…​.txt` | ICD-10-CM, ICD-10-PCS | the CMS "order" file (fixed columns, with the billable flag) or the plain "codes" file |
| `hcpc…​.txt` or `.csv` | HCPCS Level II | the CMS fixed-width record layout, or CSV: code, short, long |
| `cpt…​.csv` or `.txt` | CPT, from your licensed copy | code, short, long |
| `ptp`, `ccipra`, `ccioph`, `ncci` | NCCI procedure-to-procedure edits | column 1, column 2, (flag), effective, deletion, modifier indicator, rationale; "hosp" or "oph" in the name marks the hospital set |
| `mue` | Medically unlikely edits | code, units, adjudication indicator, rationale |
| `pprrvu…​.csv` | Fee schedule relative values | the published column order |
| `gpci…​.csv` | Geographic indices | contractor, state, locality number, name, work, practice expense, malpractice |
| `table5` or `drg…weight` | MS-DRG weights | header row with MS-DRG, MDC, TYPE, Title, Weights, mean stays |
| `addendum_b` or `opps` | OPPS | header row with HCPCS Code, SI, APC, Relative Weight, Payment Rate |
| `addendum_aa` or `asc…addend` | Ambulatory surgery center rates | header row with HCPCS Code, Payment Indicator, Payment Rate |
| `carc`, `rarc`, `claim_status`, `status_categor` | X12 code lists | code, description |
| `npidata…​.csv` | NPI registry | the NPPES file. Only number, type, state and taxonomy codes are read. |
| `hcc…map`, `hcc…coef` | Risk model | diagnosis to category; variable and coefficient |
| `standard_charges…​.csv` or `.json` | Hospital standard charges | the CMS template (tall CSV or JSON). Insurer and plan names are replaced by stable synthetic labels. |
| `in-network…​.json` (or `.json.gz`) | Insurer negotiated rates | the Transparency in Coverage schema, read as a stream. Keep only what you need with `--rates-npi` and `--rates-codes`. Names are replaced by synthetic labels; implausible amounts are kept but flagged and never used. |
| `ncd…​.csv`, `lcd…​.csv`, `article…​.csv` | Coverage database exports | a file with a title column holds documents; a file with `hcpc_code_id` or `icd10_code_id` links documents to codes ("covered" or "noncovered" in the name sets the role) |
| `….policy.json` | Plan policy, licensed criteria or your own | `{ id, version, title, source, reviewed, appliesTo: [{ system, code }], criteria: [{ id, text, evidence }] }` |
| `….elm.json` | Compiled CQL for a questionnaire | ELM JSON from the CQL-to-ELM translator |
| `benefit-limits-<year>.json`, `payer-mix….json`, `grouper.json` | Yearly limits, payer mix by hospital profile, how to run the official grouper | our own small formats, described where each is used |

Honest state: the layouts were written from the published file descriptions and checked with small files built in those layouts. They have **not** yet been run against the full real downloads; the first real import may show a column that needs adjusting.

## 16. What is built, and what is not (2026-11-14, second round)

Built: Part 0; roles; the wire in X12 and FHIR; 5.1 to 5.8; the ten Da Vinci interfaces; features 9 to 15.

Since the first round:

- **CQL.** `cql-execution` and `cql-exec-fhir` (Apache-2.0) run ELM for the plan's questions; licences of everything they bring in are in `docs/LICENSES.md`. A criterion with evidence `{ kind: 'elm', expression, fallback }` is answered by the policy's ELM library (`elm` on the policy, or an imported `.elm.json` named by `elmLibrary`). With no library, or if it fails, the `fallback` evidence is checked by our own evaluator and the answer says so. Tried with a small hand-written library only.
- **Screens** for stays, audits and recovery, payment disputes, sending to a secondary plan, coding questions (Inbox), estimates (chart, Insurance desk, Patient Portal), four Inbox folders, and a Coverage tab in the chart. The order dialog's authorization card comes from the new engine.
- **Time acts by itself** (`clock.mjs`). A missed decision deadline is logged as a violation and the plan's rule is applied: counts as a denial so appeal opens (Medicare Advantage, Medicaid), straight to external review (commercial), approved (a per-plan setting), or flagged only (traditional Medicare). A late claim is flagged. A late Medicare Advantage appeal is sent to the next level. The clock is checked on every insurance request, not by a timer.
- **Declared clinical thresholds**: when one is crossed, the encounter and observations its author declared are written to the chart copy the work is on, and the harm is scored.
- **Push.** Answers that reach the hospital go at once to open EHR screens (`/api/ins/events`) and to each subscriber's address. Addresses outside this machine need `ALLOW_SUBSCRIPTION_PUSH=true`. `$events` still works for reading back.
- **Dispute resolution** pays the decided or agreed amount, less what was paid, on an 835.
- **Friction**: eight injectors, including missing laterality and upcoding (`/api/ins/friction`). Each firing is logged.

Still not built, or only partly:

- **Real downloads** have still not been imported here. See section 17.
- **The official grouper** has not been run against the real CMS program here.
- **A real translated CQL library** has not been run; only a hand-written ELM.
- **Missing-deadline rules** are federal defaults. State rules are a per-plan setting, not built in.
- **Chart changes after a crossed threshold** are what the task's author declared (observations, an encounter, a readmission flag). There is no physiological model behind them.
- **Missing laterality** uses the fee schedule's bilateral indicator (1 or 3) to decide which codes are paid per side, and only fires as a friction injector.
- **Patient persona** for the insurance pages, and a coverage override screen in the Payer Portal, are not built.

## 17. Loading the real files and checking the prices (for you to run)

1. Download into one folder, unzipped, saved as CSV or text where the table in section 15 says so. From CMS: the ICD-10-CM order file; the HCPCS file; the Physician Fee Schedule relative value file (`PPRRVU…`) and the geographic index file (`GPCI…`) for the same year; the NCCI procedure-to-procedure and unit-limit files for the same quarter; OPPS Addendum B; ASC Addendum AA; IPPS Table 5. From X12: the reason, remark and claim-status code lists. Optional: the NPI file, a hospital's standard charges file, an insurer's in-network file, coverage database exports, your licensed CPT file.
2. See what would be read, without writing: `npm run import -- --payer-reference <folder> --dry-run`. Every file should be listed with the kind it was recognised as. A file listed as unknown needs renaming to match section 15.
3. Import: `npm run import -- --payer-reference <folder>` (add `--npi-state`, `--rates-npi`, `--rates-codes`, `--hospital` as needed). Row counts are printed per file. A count of zero, or far below the file's line count, means a column layout needs adjusting: tell me which file.
4. Check the prices: `npm run check:prices -- 99213 99214 70553 --locality <your locality> --mac <your contractor> --drg 291,470 --pair 99213:36415`. It prints, per code, the relative values, the conversion factor and the national and local amounts for the office and the facility, the OPPS rate, the surgery center rate and the unit limits, with the file each came from.
5. Compare with the published sources for the same year: the CMS Physician Fee Schedule look-up tool ("national payment amount", then your locality), Addendum B, Addendum AA, Table 5, and the NCCI files. The amounts should match to the cent. Our amount is (work x work index + practice expense x its index + malpractice x its index) x conversion factor, rounded to cents; a difference of a cent or two on a local amount is rounding of the indices, anything more is a layout problem.
6. The test's worked example (`tests/insurance.mjs`: 1.30 + 1.33 + 0.10 relative value units x 32.7442 = 89.39 for one office visit code) was typed from memory of the January 2024 file. Check it against step 4's output for that year and tell me if it differs.
