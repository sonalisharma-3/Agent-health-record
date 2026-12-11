# Nursing: the nurse tabs, the MAR and the early-warning score

Plan parts A.4, A.5 and A.6. Everything here is a workflow inside a simulation. NEWS2 is decision support, labelled as such on every screen that shows it.

## Nurse tab bar

In this order: Summary, History, Results, Tasks, MAR, Flowsheets, Intake/Output, Notes, Education, Care Plan, Orders. The role map (`server/lib/roles.mjs`) decides who sees which; a physician sees MAR, Flowsheets and Intake/Output read-only. Tabs are built in `web/ehr/nursing.js` and plugged into the chart in `web/ehr/chart.js`.

| Tab | What it does | Records |
|---|---|---|
| Summary | The usual summary plus a Nursing card: latest NEWS2, code status, isolation (from the inpatient encounter), diet and activity, lines and drains, open tasks | `Observation` (score), `Encounter` extensions |
| Tasks | Time-ordered items for this patient: medications due this shift, vitals due (every 4 hours, hourly when NEWS2 is 5 or more), assessments due after a PRN dose, orders to acknowledge, specimens to collect, escalations. Overdue items are flagged. Open goes to the right tab. The nurse's home screen (`#/worklist`) lists every inpatient, filtered by unit | derived from orders, schedules and `Task`s |
| MAR | See below | `MedicationAdministration` |
| Flowsheets | A time-column grid: vitals, pain, oxygen device and flow, consciousness (ACVPU), fall risk, skin, and the NEWS2 row. "Add column" records a set in one transaction | `Observation` (vital-signs, exam) |
| Intake/Output | Oral, IV, tube; urine, drain, emesis, stool. Totals per shift (07:00 to 18:59, 19:00 to 06:59), per 24 hours from 07:00, and a running balance since admission | `Observation` with category `intake-output`, volume in mL |
| Notes | Nursing note types only; "Handover note (SBAR)" opens a situation, background, assessment, recommendation template | `DocumentReference` (LOINC 34746-8) |
| Education | Topic, taught to, method, how understanding was checked, follow-up needed | `Procedure` with category `education` |
| Care Plan | Plans with goals (target dates), interventions, an evaluation each shift, resolve a goal, complete the plan | `CarePlan`, `Goal` |
| Orders | The existing tab; the nurse acknowledges new orders (`urn:hospital-desktop:nurse-acknowledged`) and may enter verbal, telephone or protocol orders that wait for a co-signature | existing |

## MAR

- Grid: one row per open medication order, sections Scheduled, PRN and Continuous; one cell per due time in the shift for scheduled orders. Due times come from the frequency (`SCHEDULE_HOURS` in `server/lib/nursing.mjs`: daily 09:00, BID 09:00 and 21:00, TID 09:00, 14:00, 21:00, QID 09:00, 13:00, 17:00, 21:00, Q4H, Q6H, Q8H, nightly 21:00; `once` at its authored time). Cell states: Due, Missed (more than 60 minutes after due with nothing recorded), Given, Given late, Held, Refused, Not given.
- **A medication cannot be given until pharmacy has verified it** (`isVerified` from part A.3) or a logged emergency override exists on a STAT order. The server refuses with 409.
- **Administration flow**: `POST /api/nursing/mar/administer` with the wristband scan (typed or scanned, checked against the MRN), the medication scan (RxNorm code), the outcome, dose, route, site, the due time and, for PRN, the reason. The server checks the five rights (patient, medication, dose, route, time window of 60 minutes either side) and answers 409 with every failure in `issues`. The page shows a red blocking dialog; overriding needs a typed reason and is logged as `safety.override` with `alert: five-rights:<right>`.
- Allergy conflict is rechecked at administration with the same rule as ordering (`alert: allergy-at-administration` when overridden).
- High-alert medications (insulins, heparin, opioids, potassium chloride; `highAlert` in the catalogue) need a witness who is a different person; the witness is the second performer.
- Outcomes: given (completed), started (in-progress, infusions), held (on-hold), refused and not given (not-done), each with a reason. A PRN dose creates a follow-up assessment `Task` (`prn-follow-up`) due in an hour. Late doses carry `urn:hospital-desktop:late-minutes`.
- State machine `MedicationAdministration`: `in-progress → completed | not-done | on-hold | stopped`; `entered-in-error` only by the recorder, with a reason (`POST /api/nursing/mar/{id}/error`).

## NEWS2

`server/lib/news2.mjs` scores respiration rate, SpO2 (scale 1, or scale 2 for hypercapnic respiratory failure, chosen when the set is recorded), supplemental oxygen (from the oxygen device or flow), systolic blood pressure, pulse, consciousness (ACVPU) and temperature. Bands are from the Royal College of Physicians NEWS2 chart (2017), cited in the file; every band edge is unit-tested in `tests/news2.mjs`. Response bands: 0 to 4 low; a single parameter scoring 3 is low to medium (urgent ward review); 5 to 6 medium; 7 or more high. A missing parameter gives "incomplete", never a low score.

The score is derived on the server whenever a vital-sign or assessment Observation is saved (`deriveNews2` in `server/lib/nursing.mjs`, called from `clinical-rules.afterSave`): the latest value of each parameter within 60 minutes is gathered, the score is stored as an `Observation` (code `urn:hospital-desktop:score|news2`, `derivedFrom` the components, `interpretation` the band) and, for 5 or more or a single 3, an escalation `Task` (`news2-escalation`, priority `stat` at 7 or more) is created for the physician unless one is already open for that score.

## Routes

| Route | Purpose |
|---|---|
| `GET /api/nursing/worklist?patient=` or `?unit=<name prefix>` | Work list for one patient or for every inpatient (on a unit) |
| `GET /api/nursing/mar?patient=&shift=day|night` | The MAR grid for the shift (current shift by default) |
| `POST /api/nursing/mar/administer` | Record a dose (five rights checked; `override` reason to proceed past a failure) |
| `POST /api/nursing/mar/{id}/error` | Mark an administration entered in error (recorder only) |
| `GET, POST /api/nursing/flowsheet` | The flowsheet grid; record a column (vitals, assessments, `spo2Scale`) |
| `GET, POST /api/nursing/io` | Totals and entries; record intake or output |
| `POST /api/nursing/orders/{id}/acknowledge` | Nurse acknowledgement of an order |
| `POST /api/nursing/education` | A teaching record |
| `POST /api/nursing/careplans/{id}/evaluate` | A shift evaluation on a care plan |

Every write runs through `fhir.writeInTx` inside one transaction, so the state machines, role checks, safety alerts and the log apply; every read honours `_asOf` and `_branch`.

## Limits and choices

- Scanning is simulated by a typed or scanned field; there is no camera.
- Due times use the server's local clock and a fixed schedule per frequency; a real formulary would carry administration times per order.
- Code status, diet, activity, and lines and drains show "Not recorded" unless a record of the expected shape exists; no screen enters them yet.
- The vitals-due interval is a simple rule (4 hours; hourly at NEWS2 5 or more), not a unit policy.
- Assessment codes other than pain (LOINC 72514-3) and oxygen flow (LOINC 3151-8) are local codes marked unverified in the catalogue.
