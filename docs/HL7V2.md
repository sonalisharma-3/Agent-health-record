# HL7 v2 bridge

Plan part B.2. Inbound results and ADT events become FHIR writes through the same transactional path as every app; outbound orders and results are built locally. Parser and builder: `server/lib/hl7v2.mjs` (hand-written; delimiters from MSH-1 and MSH-2, escape sequences, repetitions, components, subcomponents, versions 2.3 to 2.5.1). Bridge: `server/lib/hl7-bridge.mjs`. Raw messages are stored only under `data/hl7/` (gitignored); the database keeps the parsed summary, the ACK and the outcome.

## Transport

- `POST /hl7/v2` with `Content-Type: text/plain` (or `x-application/hl7-v2+er7`), one message per request. The response body is an HL7 `ACK` with `AA`, `AE` or `AR` in MSA-1 and the message control id (MSH-10) in MSA-2; the HTTP status is 200 for AA and 422 otherwise, with headers `X-Hl7-Message-Id` and `X-Hl7-Ack`.
- MLLP: set `HL7_MLLP_PORT` to listen on `127.0.0.1` only (frame `<VT>` message `<FS><CR>`). Off by default.

## Rules

- **Idempotent on MSH-10**: a repeated control id returns the first ACK and writes nothing.
- **Unknown patient, bed already occupied, unknown code, malformed segment** → `AE` (or `AR` when the frame cannot be parsed) and the message goes to the quarantine list in the Lab app (HL7 page), where a person can edit the text and replay it. The original stays in the log; the replay is a new attempt linked to it.
- Every accepted message writes a TraceStep `hl7.receive` with the control id and what it did; refusals write `hl7.reject`.

## Messages

| Message | Effect |
|---|---|
| `ORU^R01` | PID-3 (type MR, else the first identifier) matched to a patient by MRN; OBR-2 placer or OBR-3 filler to the order by id or identifier, else an unsolicited `ServiceRequest` from OBR-4; each OBX becomes an `Observation` (OBX-3 code, OBX-5 value, OBX-6 units, OBX-7 reference range `low-high`, OBX-8 flag when the catalogue has no range for the code, OBX-11 P preliminary, F final, C corrected, OBX-14 time). Final results go through the same path as the Lab app: catalogue flags, critical values, order completion. |
| `ADT^A01` admit | Create or update the inpatient `Encounter` (PV1-2 class, PV1-19 visit number, PV1-44 admit time) and occupy the bed in PV1-3 (point of care, room, bed, matched by name or alias) |
| `ADT^A02` transfer | Move to the bed in PV1-3; the bed left goes to cleaning |
| `ADT^A03` discharge | Finish the encounter; the bed goes to cleaning |
| `ADT^A04` register | Create (or update) the patient from PID with the given MRN and an arrived outpatient or emergency encounter |
| `ADT^A08` update | Update demographics (name, date of birth, sex, address); never moves a bed |
| `ADT^A11` cancel admit | Release the bed and cancel the encounter (a new version; nothing is deleted) |
| `ADT^A12` cancel transfer | Move back to the bed in PV1-3 (the bed left, reclaimed from cleaning if needed) |
| `ADT^A13` cancel discharge | Append a reinstated in-progress encounter linked to the finished one (`urn:hospital-desktop:reinstated-from`) and re-occupy the bed in PV1-3 |

## Outbound

- A new lab `ServiceRequest` builds `ORM^O01` (or `OML^O21` when `HL7_ORDER_MESSAGE=OML`).
- Every newly verified laboratory result builds `ORU^R01` for its order with all final results.
- Messages are stored under `data/hl7/out/` and listed on the Lab app's HL7 page, where they can be downloaded. Nothing is sent unless `HL7_OUT_URL` is set; then each message is POSTed there as text and the response is recorded.

## Field mappings

| HL7 | FHIR |
|---|---|
| PID-3 CX (id, assigning authority, type) | `Patient.identifier` (MR = house MRN) |
| PID-5 XPN | `Patient.name` (family, given) |
| PID-7, PID-8, PID-11 | `Patient.birthDate`, `gender`, `address` |
| PV1-2 class I, E, O | `Encounter.class` IMP, EMER, AMB |
| PV1-3, PV1-6 PL (point of care, room, bed) | `Encounter.location` with `Location` by name or alias |
| PV1-19 | `Encounter.identifier` (`urn:hospital-desktop:visit`) |
| OBR-2, OBR-3 | `ServiceRequest.id` or `identifier` (placer, filler) |
| OBR-4 | `ServiceRequest.code` (LOINC) |
| OBX-3, OBX-5, OBX-6, OBX-7, OBX-8, OBX-11, OBX-14 | `Observation.code`, `value[x]`, unit, `referenceRange`, `interpretation`, `status`, `effectiveDateTime` |

## Samples and tests

No sample messages ship with the release. Send your own with `curl -s -X POST --data-binary @message.hl7 -H "Content-Type: text/plain" http://localhost:3000/hl7/v2`.

## Limits

No batch (FHS/BHS) framing; one message per request. No `ORM` inbound (orders are placed in the EHR). Unknown message types are quarantined, not ignored.
