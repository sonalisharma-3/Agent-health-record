# Lab app

Plan part B.1. The Lab app (`/lab/`) runs the specimen lifecycle, result entry and verification, critical values, quality control and auto-verification on the same store and log as every other app. Server: `server/lib/lab.mjs` (rules) and `server/lib/lab-api.mjs` (routes). Page: `web/lab/app.js`.

## Specimen lifecycle

A FHIR `Specimen` linked to the order (`request`). The exact state is the lifecycle extension; FHIR `status` stays `available` until a rejection makes it `unsatisfactory`.

`ordered → collected → in-transit → received → in-process → resulted → verified → corrected`, with `rejected` from collected, in transit or received.

- **Collection** (nurse or lab technologist): wristband scan against the MRN and tube label scan against the order id, both simulated as typed or scanned fields and checked on the server (409 with every failure). One specimen per order.
- **Receipt**: an accession number (`A` + two-digit year + five digits) and a bench (chemistry, haematology, coagulation, microbiology; guessed from the analytes, changeable at receipt).
- **Rejection at receipt** with a reason (haemolysed, clotted, unlabelled, insufficient, wrong tube, leaked) sends a `recollect` Task to the nurse (it appears on the nurse's Tasks) and puts the order back under pending collection.

## Worklists

Pending collection, pending receipt, in process by bench, awaiting verification (also orders whose results were entered in the EHR without a specimen), STAT first, with a clock from collection and targets of 60 minutes STAT, 120 urgent, 240 routine. A turnaround strip shows collection-to-verified mean and share within target per priority.

## Results

- Entry per analyte with units and reference range from the catalogue; interpretation flags are applied by the existing clinical rules (L, H, LL, HH).
- **Delta check** against the previous verified result for the same analyte: a change beyond the per-analyte limit (`DELTA_LIMITS`, an unverified starter set, default 50%) is flagged on the result (`urn:hospital-desktop:delta-check`).
- **Verification** is a second step: the technologist who entered a result cannot verify it. Verification releases every preliminary result on the specimen as final, which completes the order through the existing rule.
- **Auto-verification** per analyte (Lab → Auto-verification rules, stored as `LabConfig`): a result for a listed analyte is released at entry when it is in range, has no delta flag, is not critical and the latest QC for the analyte is in range. It is logged as a system action (`lab.autoverify`, actor `auto-verification`).
- **Corrections** of a verified result keep the prior version (`lab.correct`, status `corrected`).
- The EHR's "Enter prelim results" and "Sign final results" keep working for the physician; they write the same Observations.

## Critical values

The existing HH and LL rule marks criticals. The Lab's Criticals page lists them until a **phoned-to record** exists: who was called, by whom, when, and a read-back confirmation (`urn:hospital-desktop:phoned-to`). The physician still acknowledges the result in the EHR before it can be released to the portal.

## Quality control

A QC result is an Observation with category `quality-control`, no patient, the analyser as `device`, and the lot's mean and SD. The QC page plots each analyser, analyte and level as a Levey-Jennings chart (z-scores, lines at the mean, 2 SD and 3 SD) with rules 1-2s, 1-3s, 2-2s and 10x. **A latest point beyond 2 SD blocks verification** for that analyte until a later point is back in range.

## Routes

| Route | Purpose |
|---|---|
| `GET /api/lab/worklist?bench=` | Worklists, criticals to phone, turnaround |
| `POST /api/lab/specimens/collect` | Collect against an order with scans |
| `GET /api/lab/specimens/{id}` | Specimen page: analytes with results, previous values, QC status |
| `POST /api/lab/specimens/{id}/in-transit`, `received`, `in-process`, `rejected` | Lifecycle moves (`bench` at receipt; `reason` on rejection) |
| `POST /api/lab/specimens/{id}/results`, `verify` | Enter preliminary values; verify (second technologist) |
| `POST /api/lab/results/{id}/phone`, `correct` | Phoned-to record; correct a verified result |
| `GET, PUT /api/lab/autoverify` | Auto-verification analytes |
| `GET, POST /api/lab/qc` | QC series and a new QC point |

Results are signed only by people with the role to sign them.

## Limits

Benches, delta limits and QC rules are small starter conventions, marked unverified. There is no microbiology workflow beyond the bench name. Outbound HL7 messages for orders and results arrive with part B.2.
