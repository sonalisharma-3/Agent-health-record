# Remote patient monitoring

Plan part B.3. The Monitoring app (`/monitoring/`) enrols patients in home-monitoring programmes, takes readings from the portal, a device gateway or a simulated feed, runs a small rules engine and turns excursions into alerts that the care team works through. Server: `server/lib/rpm.mjs` (rules) and `server/lib/rpm-api.mjs` (routes). Pages: `web/monitoring/app.js`, the portal's "My readings", and the EHR Inbox folder "Monitoring alerts".

## Enrolment

A physician (any role that places orders) enrols a patient in a programme: hypertension, heart failure, diabetes, COPD or post-discharge. Enrolment creates the programme's devices (`Device`: blood pressure cuff, scale, glucometer, pulse oximeter, thermometer), a reading schedule (readings per day per kind) and per-patient thresholds, stored as a `CarePlan` (category `rpm`, extensions `rpm-programme` and `rpm-schedule`) whose goals are coded `Goal`s with a `detailRange` per reading kind. Thresholds can be adjusted per goal; a programme is ended with a reason.

## Readings

A home reading is an `Observation` with the category `home-reading` only (never `vital-signs`), `method` "home", the device reference and the source (`portal`, `device-gateway` or `feed`). It therefore stays out of the chart's vitals, NEWS2 and the inpatient critical-result rules in every list. Sources:

- the patient, from the portal's "My readings" (entry per device, history charts with the target lines, plain-language guidance, the emergency disclaimer);
- `POST /api/rpm/readings` for a device gateway (`patient` id or MRN, `key`, `value`, `at`, optional `device`);
- `npm run rpm -- --mrn <MRN> --days 14 [--deteriorate weight|sbp|spo2|glucose]`, a seeded simulated feed for an enrolled patient.

Device plausibility: a value outside what a device can measure is refused (422); an odd but possible value (for example a 15 kg weight change in a day) is stored with a flag, shown as "check device", and never alerts.

## Rules

- Per-reading thresholds from the goals (high or low; 15 percent beyond the limit is high severity, otherwise medium).
- Trends: weight up 2 kg or more in 3 days on the heart-failure programme (high); three consecutive systolic readings above target (medium).
- Missed readings: adherence over 7 days against the schedule; two days without any reading counts as missed and is listed on the dashboard.

## Alerts

An alert is a `Task` (`rpm-alert`, priority stat, urgent or routine for high, medium, low) linked to the programme and the reading. Repeated alerts for the same rule and kind are de-duplicated while one is open; a snooze (with a reason and hours) keeps the excursion quiet. Actions: acknowledge (time-to-acknowledge is recorded), message the patient (a `Communication`), call (logged with the outcome), adjust thresholds, order (opens the chart), escalate (priority stat, owner physician), close with an outcome. Alerts appear on the Monitoring dashboard and queue (severity, then time) and in the EHR Inbox.

## Routes

| Route | Purpose |
|---|---|
| `GET /api/rpm/dashboard` | One row per enrolled patient (latest readings, sparkline series, adherence, open alerts), the alert queue, missed-reading list, time-to-acknowledge |
| `GET /api/rpm/patients/{id}` | Programme, thresholds, devices, series, alerts for one patient |
| `POST /api/rpm/enrol`, `POST /api/rpm/programmes/{id}/end`, `PUT /api/rpm/thresholds/{goalId}` | Enrol, end, adjust |
| `POST /api/rpm/readings` | A reading from the portal (patient role) or a gateway |
| `POST /api/rpm/alerts/{id}/acknowledge|snooze|call|escalate|close|message` | Alert actions |

Enrolment, thresholds and alert actions are done by staff.

## Limits

Programmes, schedules and thresholds are starter conventions, not guidelines. There is no device pairing; the gateway route trusts its caller like every route in the local build. A patient in the portal records only their own readings.
