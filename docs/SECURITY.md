# Security

**This software must never hold real patient data.** This page says what the build protects, what it does not, and what would have to be added before anyone ran it with real data.

## What the build does

- Binds to `127.0.0.1` by default. Listening on any other interface, or `RESTRICTED_DATA=true`, requires the hosted sign-in (`SESSION_SECRET`).
- Sign-in has four modes: open (the person running the platform is the Administrator; invited people sign in with email and password), locked (`ADMIN_PASSWORD`: nothing is served without signing in), demo (`DEMO_MODE=true`: "Try as" a role, no password) and hosted (`SESSION_SECRET`: email sign-in with a signed session cookie, an admin password for the emails in `ADMIN_EMAILS`, and an optional private unlock link). Passwords are stored only as scrypt hashes.
- Accepts cross-origin requests only from configured origins (`CORS_ORIGINS`).
- Makes no outbound network calls by default (see Outbound switches).
- Ships no data. `npm run check` fails if a data-like file appears under `data/` or `fixtures/` in the repository; `data/` is gitignored and filled only at run time.
- Logs every action (TraceStep and AuditEvent) in the same transaction as the change. The log is append-only by database trigger and cannot be changed or deleted through the API.
- Applies patient consent on every read and disclosure path (`server/lib/interop/consent.mjs`).
- A signed-in patient reads and writes only their own record, on every route (`server/lib/patient-scope.mjs`).

## What it does not do

| Gap | Consequence |
|---|---|
| Roles in open and demo mode | `X-Role` and `X-User-Id` are taken at face value when no session is required. The server refuses writes that do not fit the role's permission map, but that is workflow fidelity, not security |
| No tenant isolation | `_org` is stored on every record and never checked |
| No TLS | Plain HTTP; terminate TLS at a reverse proxy |
| Audit log integrity | Append-only by database trigger, not signed or shipped off the machine |

## Role enforcement

The server checks every write a person makes against the role (`server/lib/roles.mjs`) and answers `403` with a `role.refuse` entry in the log, so that the hospital behaves like one (a nurse enters medication orders only as verbal, telephone or protocol orders that wait for a physician co-signature). With a session (locked or hosted sign-in) the role comes from the session, not from the browser.

## Outbound switches

Label and overview images inside slide files can show patient details; they are never served unless `SHOW_SLIDE_LABELS=true` and the patient carries the synthetic label. Everything external is off unless an environment variable turns it on: `ALLOW_EXTERNAL_CDS` (external decision-support services, synthetic patients only), and for the HL7 bridge `HL7_OUT_URL` (outbound messages are otherwise built and stored only) and `HL7_MLLP_PORT` (a loopback-only listener). XDS/XCA peers prove themselves with `XCA_PEER_KEY`; the DICOM and device gateways with `DIMSE_GATEWAY_KEY` and `SDC_GATEWAY_KEY`.

## Why the data layer is ready for stronger auth

Every record carries `_patient`, `_released`, `_updatedBy` and `_org`. Every request passes through one function, `requestContext` (`server/lib/http.mjs`), that decides who is acting, on which branch and at which time. Clinical rules never read headers. So authentication and authorisation can be strengthened at that one seam without touching domain logic.

## The lock-down path (not implemented)

Do all of these before any use with real data.

1. **Authentication: OAuth 2.0 / OpenID Connect, SMART on FHIR.** Validate a bearer token on every request; derive `actor.id`, `actor.role` and the organisation from token claims and delete the `X-Role` and `X-User-Id` paths. The portal authenticates the patient and derives `_patient` from the token.
2. **Authorisation.** Enforce role permissions in the server for every route, reads included.
3. **Row-level tenant isolation.** Set `_org` from the token on every write, add it as a column on `resource_versions` and include it in every read; on PostgreSQL add row-level security policies.
4. **Transport.** TLS everywhere, HSTS, a private interface behind a proxy.
5. **Browser hardening.** Exact allowed origins, `Content-Security-Policy`, `X-Content-Type-Options`, `Referrer-Policy`; keep role state in server sessions, not `localStorage`.
6. **Secrets and keys.** `CAPTURE_KEY`, database credentials and gateway keys come from a secret manager, never a file in the working directory.
7. **Audit.** Ship AuditEvents to write-once storage outside the application database, with the authenticated subject, source address and token id.
8. **Data handling.** Encrypt the database and the DICOM store at rest; define retention; use a validated de-identification pipeline before any export leaves the environment.
9. **Abuse limits.** Rate limits and request size limits per route.

## Reporting a problem

Open an issue in the repository that hosts this software, without including any patient data.
