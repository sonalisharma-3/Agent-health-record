# Pharmacy

The Pharmacy app (`/pharmacy/`) is where medication orders are verified before they can be given, and where they are dispensed. Built in Phase 1 part A.3 of `PLAN-TWO-PHASES.md`. Server: `server/lib/pharmacy.mjs` (verification state, review context, automatic checks), `server/lib/pharmacy-api.mjs` (`/api/pharmacy/**`). Browser: `web/pharmacy/`.

## Workflow

1. A prescriber places a medication order in the EHR. Since part A.3 every medication order is created straight into `pending-verification`, with a priority (routine, urgent, STAT). Nurse-entered verbal, telephone and protocol orders go the same way and also wait for a co-signature.
2. The order appears in the pharmacist's **verification queue** (`#/queue`): STAT first, then urgent, then routine, oldest first. Each row shows patient, MRN, unit, medication, dose, route, frequency, prescriber, priority, age and the turnaround target (15 minutes STAT, 30 urgent, 60 routine); an order past its target is labelled "over target" in red. "My queue" hides orders another pharmacist has open; "All" shows everything. The metrics strip shows verified today, mean turnaround by priority, the share within target and the interventions made (changes, rejections, queries).
3. **Opening** an order locks it to that pharmacist for 30 minutes, like the PACS reading lock (`POST /api/pharmacy/orders/{id}/open`; `423` with the holder's name when someone else has it; `{ force: true }` takes it over; `/close` releases it). A read-only role opens without a lock.
4. The **review screen** (`#/review/<orderId>`) shows the order beside the patient's allergies, current medications, latest weight, latest creatinine with an estimated eGFR (CKD-EPI 2021, labelled "estimated, unverified formula"), potassium, INR and glucose, the thread of questions to the prescriber, and the automatic checks.
5. The pharmacist records one of four **decisions** with their reasoning (required, kept as `why` in the log):
   - **Verify**: the order becomes `active` and can be dispensed and given.
   - **Verify with change**: dose, unit, route or frequency are changed on the order, it becomes `active`, and the prescriber gets a Task in the EHR Inbox folder "Pharmacy changes".
   - **Reject**: the order becomes `rejected` (FHIR status `cancelled`) with the reason; the prescriber gets a Task.
   - **Query**: a `Communication` goes to the prescriber and the order waits, flagged "Awaiting prescriber". The prescriber answers from the chart (Medications or Orders tab) or the Inbox; the reply clears the flag and the order returns to the queue.
6. Verified inpatient orders appear in the **dispense queue** (`#/dispense`). Starting a dispense records quantity, days supply and lot; completing it needs the lot and an unexpired expiry date and, for a controlled drug, a second checker who is a different person from the one filling. The **label preview** (`#/label/<dispenseId>`) is a plain page with patient, MRN, drug, dose, route, frequency, lot, expiry and "filled by / checked by". Nothing is printed.
7. The **ward view** (`#/wards`) lists completed dispenses grouped by the unit named on the patient's current inpatient encounter location (part A.7 fills that in; until then "No unit assigned"). Every row says "Not yet given" until the medication administration record (part A.5) records a dose against the dispense.

## States

Medication order (`MedicationRequest`, lifecycle in extension `urn:hospital-desktop:lifecycle`, FHIR status kept in step):

```
ordered → pending-verification → active → completed | discontinued | cancelled
                 │                  ↕
                 │               on-hold
                 ├→ rejected (status cancelled, reason required)
                 └→ cancelled (reason required)
```

`pending-verification → active` is only possible through the pharmacy decision route: it adds the extension `urn:hospital-desktop:verified` ("`<pharmacist id> at <iso>`") and `urn:hospital-desktop:verification-note`; a `$transition` or a plain `PUT` answers `422`, and a write cannot add, change or remove these extensions. `isVerified(order)` in `server/lib/pharmacy.mjs` is what the MAR (part A.5) uses. Orders that were active before this part existed are tagged once at server start (`migrateVerified`: extension value "migrated: active before pharmacy verification existed", one `pharmacy.migrate` step with the count).

Dispense (`MedicationDispense`, FHIR R4 statuses): `preparation → in-progress → completed`, with `on-hold` (from preparation or in progress, back to in progress), `cancelled`, `declined` (from preparation), `stopped` (from in progress) and `entered-in-error` (also from completed). Cancelled, declined, stopped and entered-in-error need a reason. A controlled drug (catalogue `controlled: true`: morphine, oxycodone, hydromorphone, fentanyl, midazolam, lorazepam) cannot reach `completed` without `urn:hospital-desktop:checked-by` naming a different person from the performer (`422`). Lot and expiry are extensions `urn:hospital-desktop:lot` and `urn:hospital-desktop:expiry`.

## Automatic checks

Run on the server when the review opens (`GET /api/pharmacy/orders/{id}/review`) and stored once per finding as a FHIR `DetectedIssue` (`code` system `urn:hospital-desktop:detected-issue`, `severity` high, moderate or low, `implicated` references, `detail`, `patient`, `identifiedDateTime`). A finding stays `preliminary` until the pharmacist decides; the decision closes it as `final` with `mitigation` carrying the decision and reasoning. A role that may not create DetectedIssues (for example a nurse) sees the findings without them being stored.

| Code | What it checks | Source |
|---|---|---|
| `allergy` | The same substance or the same cross-reactive class as an active allergy (the prescriber's override reason, if any, is shown beside it) | `allergyConflict` in `safety-alerts.mjs`, the same check that blocked or was overridden at ordering |
| `duplicate-therapy` | Another open order for the same RxNorm code (high) or the same drug class (moderate) | catalogue classes |
| `drug-interaction` | A pair in the starter interaction table, by RxNorm code or class, against each current medication | `INTERACTIONS` in `catalog.mjs` |
| `dose-range` | Single dose or daily dose above the starter table, dose per kilogram above the table when a weight is on file, and a renal flag when the estimated eGFR is below the table's threshold | `DOSE_RANGES` in `catalog.mjs` |
| `wrong-route` | The ordered route is not valid for the dosage form the formulary stocks | `FORM_ROUTES` in `catalog.mjs` |

**The interaction, dose range and route tables are a small hand-entered starter set, marked `unverified: true`. They support the simulation and are not clinical reference.** The review screen says so. The eGFR is the CKD-EPI 2021 creatinine equation transcribed by hand and labelled "estimated, unverified formula".

## Routes

| Route | Purpose |
|---|---|
| `GET /api/pharmacy/queue?queue=my` or `all` | Queue rows (sorted), counts, metrics |
| `GET /api/pharmacy/metrics` | The metrics strip alone |
| `POST /api/pharmacy/orders/{id}/open`, `/close` | Review lock (`423` when held by someone else; `{ force: true }` takes over) |
| `GET /api/pharmacy/orders/{id}/review` | Order, patient facts, checks as DetectedIssues, thread, notices |
| `POST /api/pharmacy/orders/{id}/decision` | `{ decision, reasoning, change: { dose, unit, route, frequency }, reason, message }` with decision `verify`, `verify-with-change`, `reject` or `query` |
| `POST /api/pharmacy/orders/{id}/answer` | `{ message }`: the prescriber's reply to a query |
| `POST /api/pharmacy/orders/{id}/emergency-override` | `{ reason }`: a STAT dose given before verification (`422` for routine or urgent) |
| `GET /api/pharmacy/dispense?setting=inpatient` or `all` | Orders to fill, dispenses in progress, recently completed |
| `POST /api/pharmacy/dispense` | `{ orderId, quantity, quantityUnit, daysSupply, lot, expiry }`: start a dispense (`preparation`) |
| `POST /api/pharmacy/dispenses/{id}/complete` | `{ lot, expiry, quantity, daysSupply, checkedBy }`: fill and complete |
| `GET /api/pharmacy/dispenses/{id}/label` | Label data |
| `GET /api/pharmacy/wards` | Completed dispenses by unit |

Every read honours `_asOf` and `_branch`; writes are refused while viewing a past time. Every decision is one transaction: the order, its DetectedIssues, the prescriber's Task or Communication, the AuditEvents and the TraceStep commit together or not at all.

## Who may do what

From the permission map (`server/lib/roles.mjs`), never a role name in the code:

- Verify, verify with change, reject, query: the `verify` qualifier on `MedicationRequest` (pharmacist, administrator). A physician cannot verify their own orders; a nurse cannot verify.
- Answer a query: a role that places medication orders, outright or as a verbal order (physician, nurse, administrator).
- Emergency override: a role that gives medications (`MedicationAdministration` create: nurse) or prescribes (physician), and administrator. STAT orders only; logged as `safety.override` with `alert: unverified-stat` and the reason; the order stays `pending-verification` and goes to the top of the queue labelled "Given before verification: retrospective review".
- Dispense: `MedicationDispense` (pharmacist, administrator).

## Log

Actions: `pharmacy.open`, `pharmacy.unlock`, `pharmacy.check`, `pharmacy.check.close`, `pharmacy.verify`, `pharmacy.verify-change`, `pharmacy.reject`, `pharmacy.query`, `pharmacy.query.send`, `pharmacy.notice`, `pharmacy.answer`, `pharmacy.answer.send`, `pharmacy.dispense`, `pharmacy.dispense.fill`, `pharmacy.dispense.complete`, `pharmacy.migrate`, and `safety.override` with `alert: unverified-stat`. The decision steps carry `priority`, `minutes` (from ordering to decision), `withinTarget`, the `change`, the `reason` and the codes of the checks closed; `why` is the pharmacist's reasoning. The metrics strip is computed from these steps for the day.

## Limits

- The tables are starter sets (about 13 interaction pairs, 12 dose ranges, 6 dosage forms). Drugs outside them raise no interaction or dose finding.
- Inpatient means an encounter in progress or arrived with class `IMP` (or `EMER`); orders without one are outpatient and only appear in the dispense queue under "All verified orders".
- "Not yet given" on the ward view is every completed dispense until part A.5 records administrations.
- Nothing prints. The label preview is a page.
