# Architecture

An unbranded hospital workstation. Browser apps (desktop, EHR, PACS, Pathology, Lab, Pharmacy, Beds, Monitoring, Patient Portal, Payer Portal) share one server and one store, and every action lands in one log. It never holds real patient data.

## The pieces

```mermaid
flowchart LR
  subgraph Browser
    D[Desktop] --- E[EHR] --- P[PACS] --- PA[Pathology] --- O[Portal] --- Y[Payer]
  end
  subgraph Server["Node 22 http server (server/index.mjs)"]
    F[FHIR API\nfhir-api.mjs]
    X[DICOMweb, DIMSE\ndicomweb.mjs, dimse-api.mjs]
    H[Helper routes /api\nehr-api, pacs-api, pathology-api,\nbeds-api, pharmacy-api, nursing-api,\necg-api, lab-api, rpm-api, payer/]
    I[Interoperability\nHL7 v2, CDS Hooks, SMART,\nBulk, Subscriptions, XDS, SDC]
  end
  S[(Store\nstore.mjs)]
  DB[(PostgreSQL or SQLite)]
  FS[(object store\ndata/dicom, data/slides)]
  Browser -->|HTTP, vanilla ES modules| Server
  F --> S
  H --> S
  I --> F
  X --> S
  X --> FS
  S --> DB
```

The same picture in words:

```
browser apps ──HTTP──► route modules ──► store ──► SQL adapter ──► database
                                            └──► one append-only table of versions
```

## Layers and what each may know

| Layer | Files | Knows about |
|---|---|---|
| Browser apps | `web/**` | The HTTP API only. No app keeps data of its own. No build step. |
| Transport | `server/index.mjs`, `server/lib/http.mjs` | Routing, CORS, who is asking (`requestContext`). |
| Sign-in | `accounts.mjs`, `signin.mjs`, `patient-scope.mjs` | Open, locked, demo ("Try as") and hosted sign-in; invited people; a patient's session limited to their own record. |
| Roles | `roles.mjs` | The one permission map (apps, landing, navigation, chart tabs, writes per role), served by `/auth/roles` and applied to writes by the FHIR API and helper routes. `ROLE_MAP=detailed` serves the detailed clinical roles. |
| Clinical rules | `state-machines.mjs`, `safety-alerts.mjs`, `clinical-rules.mjs`, `catalog.mjs`, `pharmacy.mjs` | FHIR documents. No HTTP, no SQL. |
| Beds | `beds.mjs`, `beds-api.mjs` | The Location hierarchy and every bed move as a plain function the routes and the HL7 bridge both call. |
| CDS Hooks | `cds.mjs` | Service host and the EHR's client, built-in services, the advisory level, feedback, the report. |
| Monitoring | `rpm.mjs`, `rpm-api.mjs` | Programmes, devices, home readings, thresholds as goals, alert de-duplication and actions. |
| HL7 v2 | `hl7v2.mjs`, `hl7-bridge.mjs`, `interop/v2.mjs` | Parser and builder; inbound messages through the FHIR write path; quarantine and replay; outbound order and result messages. |
| Lab | `lab.mjs`, `lab-api.mjs` | Specimen lifecycle, accession numbers, benches, delta checks, auto-verification, phoned criticals, QC. |
| ECG | `ecg.mjs`, `ecg-api.mjs`, `wfdb.mjs` | Sampled-data ECG Observations, WFDB read and write, measurements, the interpretation report. |
| Nursing | `nursing.mjs`, `nursing-api.mjs`, `news2.mjs` | The MAR, NEWS2 scoring and escalation, intake and output, the work list, education and care-plan evaluation. |
| Pharmacy | `pharmacy-api.mjs` | Queue, review lock, verification decisions, queries, emergency override, dispensing with two-person checks for controlled drugs. |
| Imaging | `pacs-api.mjs`, `dicom.mjs`, `dicomweb.mjs`, `packages/dicom` | Worklist, reading locks, reports and addenda, measurements; DICOM bytes shared with the browser by `npm run sync`. |
| Pathology | `pathology.mjs`, `pathology-api.mjs`, `slides.mjs`, `pathology-analysis.mjs`, `slide-analysis.mjs` | Cases, slides, tiles, annotations and image analysis tools. |
| Insurance | `payer/*` | Plans, enrolment, policies, prior authorization, claims, appeals, X12, Da Vinci, the payer portal. |
| Interoperability | `interop/*` | SMART, UDAP, terminology, consent, C-CDA, IPS, Bulk Data, Subscriptions, R5 face, XDS/XCA/MHD, SDC devices. |
| FHIR API | `fhir-api.mjs` | Applies the rules above, then writes through the store. |
| Storage | `server/store.mjs`, `server/db/*`, `storage.mjs` | Versions, branches, time, object storage. Nothing clinical. |

## The log

Every action writes one **TraceStep**: what it saw (as-of time, branch, the record versions read), what it did (action and arguments), why (reasoning, from `X-Reasoning`), who (kind, id, role) and when (wall clock and chart time). Clinical actions also write a FHIR `AuditEvent` (IHE Basic Audit profiles) that references the TraceStep. Both are written in the same transaction as the change, and both are append-only. `GET /api/audit/log` returns the TraceSteps; the EHR's Administration → Audit log shows the AuditEvents.

## The time machine

`store.save` never overwrites. Each save appends a version with `meta.versionId`, `_recordedAt` (when it entered the chart) and `_validAt` (when it was clinically true).

- **As-of reads.** `get` and `query` take `{ asOf, branch }` and return, per record, the latest version recorded at or before `asOf`. The apps show the chart "as of" a past time, read-only.
- **Branches.** A branch is `{ id, parentBranch, forkedAt, kind }`. A read on a branch sees the parent's versions up to `forkedAt` plus the branch's own (copy-on-write). `main` never sees a branch's writes.
- **Tests** (`tests/time-machine.mjs`): no as-of read returns a later version; no branch sees parent writes made after its fork; main sees no branch write.

## SQL schema

Two interchangeable adapters (`server/db/postgres.mjs`, `server/db/sqlite.mjs`) behind one interface: `run`, `all`, `get`, `exec`, `transaction`. Migrations are numbered SQL files in `migrations/<dialect>/`, applied once each and recorded in `schema_migrations`.

| Table | Purpose |
|---|---|
| `branches` | `id`, `parent_branch`, `forked_at`, `kind`, `created_at`, `dropped_at`, `care_cap`. `main` is the only row with no parent. |
| `resource_versions` | One row per version of every record, FHIR or internal: `seq`, `resource_type`, `id`, `version_id`, `branch`, `recorded_at`, `valid_at`, `patient`, `group_key`, `internal`, `body` (JSON). Triggers refuse UPDATE and DELETE. |
| `idempotency_keys` | `scope`, `key`, stored response. Makes retried writes safe. |
| `schema_migrations` | Which migrations have run. |

Internal (non-FHIR) record types share `resource_versions` with `internal = 1` and are never served by `/fhir/R4` (the list is `INTERNAL_TYPES` in `server/lib/validate.mjs`).

Concurrency: writes run in SQL transactions; `If-Match` gives optimistic concurrency on a record's version; a unique-constraint clash surfaces as HTTP 409.

## Server-owned fields

Every stored record carries `_patient`, `_released`, `_updatedBy`, `_org`, `_recordedAt`, `_validAt`, `_branch`, `_sandbox` (and where relevant `_lock`, `_ack`). They are stripped from every FHIR response and ignored on input. `_org` is unused today; it exists so tenant isolation can be added without touching clinical code.

## Extension points

| To add | Do this |
|---|---|
| An import format | Add an adapter beside `server/lib/importer.mjs` (FHIR), `server/lib/import-media.mjs` (DICOM, WFDB ECG) and `server/lib/wfdb.mjs`; keep it resumable and idempotent, and record the run in the dataset register (`server/lib/datasets.mjs`). |
| A storage backend | Implement the five adapter methods and a `migrations/<dialect>/` folder. |
| A CDS service | Add it to the built-in list in `server/lib/cds.mjs`, or register an external one by URL. |
| A role | Add it to the map in `server/lib/roles.mjs`; every page reads the map from `/auth/roles`. |
| A hospital layout | `npm run import -- --hospital --layout <file>` (units, rooms, beds per room, constraints). |

## What is deliberately simple

- Roles are workflow labels unless a sign-in mode is used (SECURITY.md).
- Whole-slide images are read by a pure-JavaScript TIFF reader and served tile by tile as stored (docs/PATHOLOGY.md); the viewer is OpenSeadragon, vendored the same way as Cornerstone3D.
- The PACS viewer keeps its hand-written canvas engine for plain series; Cornerstone3D is vendored (`web/vendor/`, built once by `npm run vendor`, committed) and used for the volume layouts, compressed series and the extra measurement tools (docs/VIEWER.md).
