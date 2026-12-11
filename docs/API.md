# API

Base URL in local use: `http://localhost:3000`. Everything is JSON unless stated. Sign-in modes are described in SECURITY.md.

## Who is calling

| Header | Meaning |
|---|---|
| `X-Role` | Role label for the log (`physician`, `nurse`, `pharmacist`, `radiologist`, `technologist`, `labtech`, `bedmanager`, `scheduler`, `billing`, `patient`, `administrator`; the default map has `administrator`, `physician`, `nurse`, `coder`, `patient`, `payer-medical-director`). Writes by a person are checked against the role's permission map; an unknown role is refused on writes with the list of known ids. |
| `X-User-Id` | Name label for the log. |
| `X-Reasoning` | URL-encoded reason, stored as the step's "why". |
| `Idempotency-Key` | Optional on writes. A repeat returns the first answer with HTTP 200. |
| `If-Match` | `W/"<versionId>"` for optimistic concurrency on PUT. |

These are labels, not credentials.

## Core

| Route | Purpose |
|---|---|
| `GET /healthz` | `{"ok":true,"uptime":<seconds>}` |
| `GET /auth/roles` | `{ roles, built, apps }`. Each role: `id`, `label`, `apps`, `landing { app, hash }`, `nav` (EHR sections), `chartTabs` (ordered), `readOnlyTabs`, `readOnly`, `writes` (resource type → interactions `create`, `update`, `transition`, `sign`, `sign:<category>`, `create:order-mode`, `cosign`; keys `$release`, `$acknowledge`; `'*'` for the administrator). `built` says which app ids have a page; `apps` lists every app id |
| `GET /auth/patients` | Sorted patient list for the portal picker |

## FHIR R4 (`/fhir/R4`)

| Route | Purpose |
|---|---|
| `GET /metadata` | CapabilityStatement |
| `GET /{Type}` | Search. Parameters: `_id`, `patient`, `status`, `code`, `category`, `identifier`, `_released`; for beds `partof`, `physical-type`, `operational-status` (Location) and `location` (Encounter with that bed active) |
| `POST /{Type}` | Create |
| `GET /{Type}/{id}` | Read |
| `PUT /{Type}/{id}` | Update (a state change is checked by the same rules as `$transition`) |
| `GET /{Type}/{id}/_history` | All versions |
| `GET /Patient/{id}/$everything` | The patient's bundle |
| `POST /{Type}/{id}/$transition` | `{ "to": "<state>", "reason": "..." }` lifecycle move |
| `POST /{Type}/{id}/$release` | `{ "released": true }` show or hide in the portal |
| `POST /Observation/{id}/$acknowledge` | Acknowledge a critical result |
| `POST /{ServiceRequest,MedicationRequest}/{id}/$cosign` | Physician or administrator co-signs a nurse-entered order: `pending-cosign` becomes false, `cosigned-by` records who and when, logged as `order.cosign`. `409` when nothing is pending, `405` on other types |
| `POST /` | Transaction Bundle: all entries commit or none |

Every read accepts `_asOf=<iso>` and `_branch=<id>`. Writes accept `?dry=true` (runs every rule, writes nothing). Errors are `OperationOutcome`. Fields starting with `_` are never returned.

Safety alerts answer HTTP 409 with coded issues (`duplicate-order`, `allergy-conflict`). An override is an extension on the order carrying a typed reason.

Medication orders (Phase 1 part A.3): `ordered → pending-verification → active`. An order may be created directly in `pending-verification` (extension `urn:hospital-desktop:lifecycle`). Only `POST /api/pharmacy/orders/{id}/decision` moves it to `active` or `rejected`; a `$transition` to `active` answers `422`, and the extensions `urn:hospital-desktop:verified`, `verification-note`, `queried` and `emergency-override` are kept by the server across plain writes. New types: `DetectedIssue` (required `status`) and `MedicationDispense` (required `status` and `medication[x]`; lifecycle per FHIR R4 with reasons for cancelled, declined, stopped, entered-in-error).

Role checks run after the safety checks. A write the role may not make answers `403` with a plain message naming the roles that may, and is logged as a `role.refuse` TraceStep (args: `role`, `type`, `interaction`) with an AuditEvent of outcome `4`. Reads are never refused. Nurse-entered orders carry `urn:hospital-desktop:order-mode` (`verbal`, `telephone`, `protocol`); without it a nurse's order answers `422`. The server adds `urn:hospital-desktop:pending-cosign: true`; a plain update cannot clear it. Agent Ops routes and server-internal writes do not apply the role map.

```
curl -s http://localhost:3000/fhir/R4/metadata
curl -s "http://localhost:3000/fhir/R4/Observation?patient=<id>&category=laboratory&_asOf=2026-01-01T00:00:00Z"
curl -s -X POST http://localhost:3000/fhir/R4/Patient -H "Content-Type: application/json" -H "X-Role: physician" -d '{"resourceType":"Patient","name":[{"family":"Example","given":["Synthetic"]}]}'
```

## Helper routes (`/api`)

| Route | Purpose |
|---|---|
| `GET /api/catalog` | Terminology starter set (unverified) |
| `GET /api/badges` | Unacknowledged critical results, unsigned notes |
| `GET /api/advisories`, `POST /api/advisories/respond`, `GET, PUT /api/friction` | Non-safety advisories, a response to one, and the friction level |
| `GET /api/datasets` | The dataset register (`data/datasets.json`), read-only: `{ datasets: [{ id, source, licence, kind, files, checksum, importedAt, synthetic, restricted, patients }] }` |
| `GET /api/pacs/worklist` | Worklist rows, counts, turnaround metrics |
| `GET /api/pacs/studies/{id}` | Study, prior, history, report |
| `POST /api/pacs/studies/{id}/open`, `/close` | Take or release the reading lock |
| `PUT /api/pacs/studies/{id}/priority` | STAT, urgent, routine |
| `GET /api/pacs/studies/{id}/annotations` | Measurements drawn on the images, as `{ id, kind, value, unit, series, plane, frame, points, space, engine, by, at }` |
| `POST /api/pacs/studies/{id}/annotations` | Save one: `{ kind: length \| angle \| roi, series, plane, frame, points, mm \| degrees \| areaMm2, engine, space }`. A preliminary `Observation` (category `image-measurement`, `derivedFrom` the study). Needs `Observation: create` |
| `DELETE /api/pacs/studies/{id}/annotations/{obsId}` | Cancels the Observation |
| `GET /api/pathology/worklist?queue=my|all&type=&stain=` | Cases with priority, lock, turnaround, stains, pending work; orders awaiting accessioning; metrics |
| `POST /api/pathology/cases` | Accession: `{ order | patient, type, parts: [{ description, blocks: [{ slides: [stain codes] }] }], gross, priority }` → case, parts, blocks, slides |
| `GET /api/pathology/cases/{id}` | Case, tree with slide images, report, addenda, priors, reference lists |
| `POST /api/pathology/cases/{id}/open`, `/close` | Case lock (423 when held; `{ force: true }` takes over) |
| `PUT /api/pathology/cases/{id}/gross` | Gross description |
| `POST /api/pathology/cases/{id}/addon` | `{ block, kind: recut | levels | stain, stain }` → a histology Task for the lab |
| `POST /api/pathology/cases/{id}/slides/generate` | `{ block, stain, task? }` generates a synthetic slide, attaches it, completes the task |
| `GET/POST/DELETE /api/pathology/slides/{id}/annotations[/{obsId}]` | Ruler, area, count, arrow, text, rect, freehand in level-0 pixels as preliminary Observations |
| `GET /api/pathology/reference` | Stains, specimen types, synoptic templates, targets (all marked unverified) |
| `GET /pathology/slides/{id}/info`, `/tiles/{level}/{x}_{y}.jpg`, `/label.jpg` | Slide info (logged as a slide open), tiles as stored, label (gated) |
| `POST /pathology/slides/upload?patient=&slide=` | Raw slide file streamed to disk and registered |
| `GET /api/beds/dashboard` | The bed board at the view: units with beds and state, occupancy, waiting list with times, expected discharges today, turnaround (`docs/BEDS.md`) |
| `GET /api/beds/movements/{encounterId}` | One encounter's movement record |
| `POST /api/beds/assign`, `/transfer`, `/discharge`, `/clean`, `/block`, `/unblock`, `/reserve`, `/release`, `/request` | Bed moves; one transaction each, logged as `bed.*`. `409` for an illegal move or a broken constraint, `422` for a missing reason, `403` for an agent or a role that may not |
| `POST /api/beds/seed` | Load or reload the hospital layout, idempotently |
| `GET /api/pharmacy/queue?queue=my` or `all`, `GET /api/pharmacy/metrics` | Verification queue rows (overrides, then STAT, urgent, routine, oldest first), counts, metrics |
| `POST /api/pharmacy/orders/{id}/open`, `/close` | Review lock; `423` with the holder when someone else has it, `{ force: true }` takes over |
| `GET /api/pharmacy/orders/{id}/review` | Order, patient facts (allergies, medications, weight, creatinine and estimated eGFR, potassium, INR, glucose), checks stored as `DetectedIssue`, question thread |
| `POST /api/pharmacy/orders/{id}/decision` | `{ decision, reasoning, change, reason, message }` with decision `verify`, `verify-with-change`, `reject` or `query`; needs the `verify` qualifier (pharmacist); `409` when not pending |
| `POST /api/pharmacy/orders/{id}/answer` | `{ message }`: the prescriber's reply (`Communication` with `inResponseTo`), clears the query flag |
| `POST /api/pharmacy/orders/{id}/emergency-override` | `{ reason }`: nurse or physician gives a STAT dose before verification; `422` unless STAT; logged `safety.override` (`unverified-stat`) |
| `GET /api/pharmacy/dispense?setting=inpatient` or `all`, `POST /api/pharmacy/dispense` | Orders to fill and dispenses in progress; start a dispense `{ orderId, quantity, daysSupply, lot, expiry }` |
| `POST /api/pharmacy/dispenses/{id}/complete` | `{ lot, expiry, quantity, checkedBy }`; a controlled drug needs `checkedBy`, a different person from the filler (`422`) |
| `GET /api/pharmacy/dispenses/{id}/label`, `GET /api/pharmacy/wards` | Label data; completed dispenses by unit |
| `GET /api/nursing/worklist?patient=` or `?unit=` | Work list items for one patient or every inpatient on a unit (medications due, vitals due, assessments, orders to acknowledge, specimens, escalations), overdue flagged |
| `GET /api/nursing/mar?patient=&shift=` | MAR grid for the shift: scheduled, PRN and continuous rows, one cell per due time |
| `POST /api/nursing/mar/administer`, `POST /api/nursing/mar/{id}/error` | Record a dose after the five rights and the allergy recheck (409 with `issues` on a failure; `override` reason to proceed, logged `safety.override`); mark entered in error (recorder only) |
| `GET, POST /api/nursing/flowsheet`, `GET, POST /api/nursing/io` | Flowsheet grid and a new column (NEWS2 is derived); intake and output totals and entries |
| `POST /api/nursing/orders/{id}/acknowledge`, `POST /api/nursing/education`, `POST /api/nursing/careplans/{id}/evaluate` | Nurse acknowledgement, a teaching record, a shift evaluation |
| `GET /api/ecg?patient=`, `GET /api/ecg/{id}` | ECGs for a patient with status (unread, preliminary, final), open ECG orders, rhythms; one ECG with its leads (sampled data), measurements, report and prior |
| `POST /api/ecg/record` | Synthesise and record a 12-lead ECG (`patient` or `order`, `rhythm`, `seed`); nurse, technologist or physician |
| `POST /api/ecg/{id}/interpret` | Edit measurements and save the interpretation as a preliminary `DiagnosticReport` (`critical` marks the ECG HH); sign with `$transition`, release with `$release` |
| `GET /api/lab/worklist?bench=`, `GET /api/lab/specimens/{id}` | Lab worklists (pending collection, receipt, in process by bench, awaiting verification), criticals to phone, turnaround; one specimen with analytes, previous values and QC status |
| `POST /api/lab/specimens/collect`, `POST /api/lab/specimens/{id}/in-transit|received|in-process|rejected|results|verify` | Specimen lifecycle with scans at collection, accession at receipt, rejection with a recollect task, result entry with delta checks, second-technologist verification |
| `POST /api/lab/results/{id}/phone|correct`, `GET, PUT /api/lab/autoverify`, `GET, POST /api/lab/qc` | Phoned-to record with read-back, correction of a verified result, auto-verification analytes, QC points and Levey-Jennings series |
| `GET /cds-services`, `POST /cds-services/{id}`, `POST /cds-services/{id}/feedback` | CDS Hooks 2.0 service host: discovery, a hook request answered with cards, feedback |
| `POST /api/cds/invoke`, `POST /api/cds/feedback`, `GET, POST /api/cds/services`, `GET /api/cds/report` | The EHR's CDS client: fan out to every service for a hook with timeouts and friction; feedback for a card; list and register external services; the alert-burden report |
| `GET /api/rpm/dashboard`, `GET /api/rpm/patients/{id}` | Monitoring dashboard rows and alert queue; one patient's programme, thresholds, series and alerts |
| `POST /api/rpm/enrol`, `POST /api/rpm/programmes/{id}/end`, `PUT /api/rpm/thresholds/{goalId}`, `POST /api/rpm/readings`, `POST /api/rpm/alerts/{id}/acknowledge|snooze|call|escalate|close|message` | Enrolment, thresholds, readings (portal or gateway; impossible values refused, odd ones flagged), alert actions |
| `GET /api/audit/log` | The action log behind the audit trail: every TraceStep (who, what, why, when), oldest first |
| `GET, POST /api/admin/people`, `GET, PUT /api/admin/people/{id}`, `POST /api/admin/people/{id}/invite`, `/revoke`, `GET /api/admin/people/sign-in-log` | People who may sign in (Administrator only): invite with a role, change, switch off, new link, sign-in log |
| `GET /api/admin/storage`, `POST /api/admin/storage/test` | Active database and storage per kind, and a connection test |
| `POST /hl7/v2` (text body) | HL7 v2 inbound: one message, answered with an HL7 ACK (`AA`, `AE`, `AR`); 200 or 422; idempotent on MSH-10 |
| `GET /api/hl7/messages?direction=in|out&status=`, `GET /api/hl7/messages/{id}/raw`, `POST /api/hl7/messages/{id}/replay` | Message log without raw text; raw message download; fix and replay a quarantined message (`{ text }`) |

## DICOMweb (`/dicom-web`)

| Route | Purpose |
|---|---|
| `GET /studies` | QIDO-RS: `PatientID`, `AccessionNumber`, `StudyDate`, `ModalitiesInStudy`, `limit` |
| `GET /studies/{uid}` | WADO-RS, `multipart/related` |
| `GET /studies/{uid}/series`, `.../instances` | Metadata |
| `GET /wado?studyUID=&seriesUID=&objectUID=` | One instance |
| `POST /studies` | STOW-RS. Already-archived SOP instances are skipped. `?patient=<Patient id>` attaches every instance to that patient whatever the header `PatientID` (422 if the patient does not exist); the override is recorded on the study and in the `dicom.store` log step (`patientOverride`, `headerPatientId`). Without it the header `PatientID` must equal an MRN |
| `POST /nifti` | NIfTI import |

## Status codes

`400` bad request · `403` refused (role may not make this write) · `404` not found · `405` not allowed (for example changing a log entry) · `409` conflict, state rule or safety alert · `410` branch dropped · `412` version mismatch · `413` too large · `415` STOW-RS body is not `multipart/related` · `422` invalid content · `423` study locked by another reader · `429` agent rate limit exceeded.
