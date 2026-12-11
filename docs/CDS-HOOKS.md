# CDS Hooks

Plan part C.2. CDS Hooks 2.0, both sides, local by default. Server: `server/lib/cds.mjs`. Client side in the EHR: `web/shared/cds.js`.

## This server as a CDS client

The EHR fires:

- `patient-view` when a chart opens (Summary tab), with `patientId` and the open `encounterId`;
- `order-select` when an order is chosen from the catalogue, with `selections` (the draft order);
- `order-sign` before an order or prescription is written, with `draftOrders` (a Bundle).

`POST /api/cds/invoke { hook, context }` builds the request (`hookInstance`, `context.userId` from the role and user, `patientId`, `encounterId`, `draftOrders` or `selections`), fills `prefetch` from each service's templates, and calls every service for the hook. No `fhirAuthorization` is sent in the local build; there is no authentication. External services are called only when `ALLOW_EXTERNAL_CDS=true` and only for synthetic patients, with a 2 second timeout. A slow or failing service shows nothing and never blocks the clinician.

## This server as a CDS service host

- `GET /cds-services`: discovery.
- `POST /cds-services/{id}`: a CDS Hooks request; answers `{ cards }`.
- `POST /cds-services/{id}/feedback`: the feedback call.

Built-in services:

| Service | Hook | Card |
|---|---|---|
| `news2-card` | patient-view | Latest NEWS2 score and response band (info, warning or critical) |
| `renal-dose` | order-select, order-sign | A medication with a renal limit in the pharmacy starter tables when the estimated eGFR is below it; a suggestion to order a creatinine when none exists |
| `interaction-check` | order-select, order-sign | Pairs from the pharmacy starter interaction table against the active medication list |
| `imaging-appropriateness` | order-select | Missing indication; radiation reminder for CT |

## Cards

Cards render in the advisory area with indicator (info, warning, critical), summary, detail, source, suggestions and links. Accepting a suggestion applies its `create` actions as drafts the clinician still signs. Dismissing a warning or critical card needs a typed override reason; the service's suggested reasons are offered. Each outcome is sent as feedback and logged (`cds.accept`, `cds.dismiss`), as is every call (`cds.call`, with status and latency) and every card shown (`cds.card`).

The advisory level (`/api/friction`) governs how many non-critical cards show (low: none, realistic: two, high: all); `critical` cards always show. On order-sign a critical card must be accepted or overridden before signing continues; cancelling writes nothing.

## Separation that holds

Cards are advisory. The built-in safety alerts (allergy, duplicate order, critical results) stay hard-wired in the server and never depend on a CDS service being reachable.

## External services

Register by URL (`POST /api/cds/services { url }`). Discovery is fetched only when `ALLOW_EXTERNAL_CDS=true`; otherwise the registration is stored with a note.

## Report

`GET /api/cds/report`: per service, calls, timeouts, mean latency, cards shown, cards per chart opening, accepted and dismissed counts, acceptance rate and override reasons. Tests: `tests/cds-hooks.mjs`, `tests/e2e/cds.mjs`.
