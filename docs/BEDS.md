# Beds

Bed management for the simulated hospital (plan part A.7): the Beds app at `/beds/`, the bed routes under `/api/beds`, and the records behind them. Everything is synthetic; nothing here is a real hospital's layout.

## Model

The hospital is a `Location` hierarchy linked by `partOf`: site → unit → room → bed. `physicalType` carries the level (`http://terminology.hl7.org/CodeSystem/location-physical-type`: `si` site, `wa` unit, `ro` room, `bd` bed). Every Location has `status: active`, a `name` ("Medical ward", "Room 1", "Bed 1A") and an `alias` ("MED Bed 1A"). Ids are stable: `site-main`, `unit-med`, `room-med-1`, `bed-med-1a`, `bed-ed-3`, `bed-icu-7`.

Beds carry their state twice, kept in step by the server:

- `extension[urn:hospital-desktop:lifecycle].valueCode`: the exact state, one of `available`, `occupied`, `cleaning`, `blocked`, `reserved`.
- `operationalStatus`: HL7 v2 table 0116 (`http://terminology.hl7.org/CodeSystem/v2-0116`): `U` unoccupied (available and reserved), `O` occupied, `K` contaminated (cleaning), `C` closed (blocked). `H` and `I` are read as cleaning and blocked when a bed arrives with them.

Other bed fields: `urn:hospital-desktop:status-reason` (why it is blocked, or "Discharge" / "Transfer out" while cleaning), `urn:hospital-desktop:state-since` (when it entered its current state, stamped by the server on every state change), `urn:hospital-desktop:reserved-for` (an Encounter reference while reserved), `urn:hospital-desktop:isolation` (`valueBoolean`, an isolation bed or room).

Units may declare constraints as extensions: `urn:hospital-desktop:unit-isolation` (isolation beds in this unit take only patients who need isolation, and such patients take only isolation beds) and `urn:hospital-desktop:sex-of-bay` (a room with patients of one sex takes only that sex). A unit that declares nothing takes anyone anywhere.

A patient's isolation need is an extension on the inpatient `Encounter`: `urn:hospital-desktop:isolation` with a `valueString` naming the precautions ("Contact precautions"). It is set from the EHR bed request or straight on the Encounter, shows in the patient banner and on the bed tile, and the nurse's Summary (part A.4) reads the same field.

**Bed assignment is `Encounter.location[]`**: one entry per stay in a bed with `location.reference` (`Location/bed-med-1a`), `location.display` ("Medical ward / Room 1 / Bed 1A"), `status` (`active` while the patient is there, `completed` after) and `period`. The list is the movement record; the server never deletes an entry. Two more Encounter extensions: `urn:hospital-desktop:bed-request` (a pending request: nested `unit`, `requested`, `isolation`) and `urn:hospital-desktop:expected-discharge` (`valueDate`).

Search parameters added for this: `Location?partof=<id>` (comma-separated ids allowed), `Location?physical-type=bd`, `Location?operational-status=O`, `Encounter?location=<bed id,...>` (encounters whose active location is one of those beds).

## States

The bed state machine lives in `server/lib/state-machines.mjs` (`MACHINES.Location`, beds only; sites, units and rooms have no lifecycle) and applies to every write, whether through `/api/beds`, `PUT /fhir/R4/Location/{id}` or `$transition`:

| From | To | Note |
|---|---|---|
| available | occupied, reserved, blocked | blocked needs a reason |
| occupied | cleaning | on discharge or transfer out; never straight to available |
| cleaning | available, blocked | |
| reserved | occupied, available | |
| blocked | available | needs a fresh reason (the blocking reason does not count) |

A new bed starts `available` (or `blocked`). An occupied, cleaning or blocked bed cannot be assigned: the bed routes answer `409` with a plain message naming the bed and, for an occupied bed, who is in it. A reserved bed takes only the patient it is reserved for (or anyone, when reserved with no patient).

## Routes (`/api/beds`)

All reads honour `_asOf` and `_branch`; all writes refuse an as-of view (`409`). Every move runs in one transaction: the Location and Encounter writes go through the FHIR write path (state machine, role map, AuditEvent and TraceStep), then one `bed.*` TraceStep records the move with the bed and encounter in its arguments.

| Route | Does |
|---|---|
| `GET /api/beds/dashboard` | `{ now, site, units[], totals, waiting[], expectedDischarges[], turnaround }`. Each unit: capacity, occupied, available, cleaning, blocked, reserved, constraints, rooms with beds (`state`, `operationalStatus`, `reason`, `since`, `minutesInState`, `isolation`, `reservedFor`, `encounter { id, class, patient { id, name, mrn, sex }, isolation, admitted, expectedDischarge, since }`) |
| `GET /api/beds/movements/{encounterId}` | The movement record of one encounter: `movements[] { bed, display, unit, status, start, end, minutes }` |
| `POST /api/beds/assign { encounter, bed }` | Available or reserved bed → occupied; the Encounter gets an active location entry and moves from `arrived` to `in-progress`; a pending bed request is cleared. Logs `bed.assign` |
| `POST /api/beds/transfer { encounter, bed, reason? }` | New bed → occupied, old bed → cleaning ("Transfer out"), old entry completed. Logs `bed.transfer` |
| `POST /api/beds/discharge { encounter }` | Encounter → `finished` through its own machine (`arrived` goes through `in-progress`), `period.end` set, bed → cleaning ("Discharge"). Logs `bed.discharge` |
| `POST /api/beds/clean { bed }` | cleaning → available. Logs `bed.clean` with `dirtyMinutes` |
| `POST /api/beds/block { bed, reason }`, `POST /api/beds/unblock { bed, reason }` | A reason of at least three characters is required (`422`). Logs `bed.block`, `bed.unblock` |
| `POST /api/beds/reserve { bed, encounter? }`, `POST /api/beds/release { bed }` | available ↔ reserved. Logs `bed.reserve`, `bed.release` |
| `POST /api/beds/request { encounter, unit?, isolation? }` | Puts an open inpatient or emergency encounter on the waiting list (`bed-request` extension with the unit and time); `isolation` (text or `true`) also sets the Encounter's isolation. A bedded patient with a request is a pending transfer. Logs `bed.request` |
| `POST /api/beds/seed` | Loads or reloads the hierarchy (administrator, or any role that may create a Location). Body `{ layout }` generates from a layout, `{ locations }` or a Bundle loads as given, nothing loads `data/hospital.json` (or the default layout). Idempotent: unchanged Locations are skipped and a bed keeps its state, reason and time in state |

`bed` accepts an id, `Location/<id>` or an HL7 PV1-3 style object `{ pointOfCare, room, bed }` matched on names and aliases ("ED", "Bay 3", "Bed 3").

**Who may.** Bed manager and administrator do everything. Physicians and nurses may discharge, request a bed, set an expected discharge, and change a bed's state (clean, block, unblock), but assigning, transferring, reserving and releasing need the bed manager's full `Location` permission ("A nurse cannot change a bed or location"). The scheduler and billing roles touch no bed. Refusals answer `403`, are logged as `role.refuse`, and the browser disables the control with the reason.

**Waiting list.** Inpatient (`IMP`) or emergency (`EMER`) encounters that are `arrived` or `in-progress` with no active bed (`kind: admitted`, waiting since the bed request or else arrival), or in a bed with a pending request (`kind: transfer`), longest wait first.

**Expected discharges today.** Open inpatient encounters whose `expected-discharge` date is today, or whose `period.end` falls today (a planned end on an open encounter). Dates are compared as calendar dates in UTC.

**Turnaround.** `dischargeToClean` is the time a bed spent in `cleaning` (from discharge or transfer out to "mark clean"); `requestToAssign` is the time from a bed request to the assignment or transfer that answered it (a patient placed without a request has no wait to count). Each gives `count`, `medianMinutes` and `meanMinutes` for today and for the last seven days, computed from the `bed.clean`, `bed.assign` and `bed.transfer` TraceSteps on the viewed branch, so an as-of view shows the figures as they were.

## Seed layout

No layout ships with the release. Write your own layout file and load it; `data/hospital.json` (not in the repository) is written from it.

```
npm run import -- --hospital --layout my-layout.json
npm run import -- --hospital
```

The default: site "Main"; Emergency department, 12 bays with one bed each (`bed-ed-1`…`bed-ed-12`); Medical ward, 6 rooms of 4 beds (`bed-med-1a`…`bed-med-6d`), sex of bay declared; Surgical ward, 5 rooms of 4; Intensive care unit, 8 single rooms, isolation declared, rooms 7 and 8 isolation rooms. 100 Locations, 64 beds. A layout file lists `site { id, name }` and `units[] { id, name, alias, rooms, bedsPerRoom, roomLabel, sexOfBay, isolation, isolationRooms[] }`.

The server loads the file on an empty database at start (writing it from the default layout first when missing); `npm run import -- --hospital` and `POST /api/beds/seed` load or reload it at any time. Reloading never resets a bed.

## The Beds app

`/beds/`: the board is one column per unit with a tile per bed (state as a word and a colour, patient and MRN, isolation marker, blocked reason, time in state), occupancy per unit ("18 of 24"), the legend, a strip with hospital occupancy, waiting count and the turnaround figures, a waiting list with Assign (a dialog listing free beds in the requested unit, or any unit), and expected discharges with Discharge. A tile opens a dialog with the actions its state allows. `#/movements/<encounterId>` lists the movement history. "View as of" and practice copies work: the server computes the board at the view, the time strip shows, and every move is disabled.

In the EHR the patient banner shows the bed ("Medical ward / Room 1 / Bed 1A" or "No bed") and the isolation marker; the Encounters tab shows the bed, the expected discharge, "Bed requested", a Movements dialog, and lets a clinician set the expected discharge date or request a bed; Patients has a "By unit" filter that lists the inpatients in a unit with their bed.

## HL7 hooks (part B)

`server/lib/beds.mjs` exports plain functions for the ADT bridge, each taking the transaction, a request and `{ fhir }`, with the same checks and log entries as the routes:

- `admitToBed(tx, { encounter, bed, ctx }, { fhir })` for `ADT^A01` (bed from PV1-3 as `{ pointOfCare, room, bed }`).
- `transferToBed(tx, { encounter, bed, reason, ctx }, { fhir })` for `ADT^A02` (the bed in PV1-6 goes to cleaning as a result).
- `dischargeFromBed(tx, { encounter, ctx }, { fhir })` for `ADT^A03`.
- `resolveBed(hierarchy(locations), ref)` to turn names and aliases into a bed; `requestBed`, `cleanBed`, `blockBed`, `unblockBed`, `reserveBed`, `releaseBed` for the rest.

A bed already occupied answers `409`, which the bridge turns into an `AE`.

## Limits

- Expected discharges and turnaround windows use UTC calendar days.
- Time in state comes from the `state-since` stamp, which the server sets on every state change; a bed imported from elsewhere without one shows time since its last version.
- A reservation has no expiry.
- The sex-of-bay rule ignores patients whose sex is unknown or other, in either direction.
