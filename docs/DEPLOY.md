# Running and deploying

## Local (the supported way)

Requirements: Node 22 and npm. No Docker, no global installs.

```
npm install
npm run check
npm run db:migrate
npm test
npm run dev
```

`npm run dev` starts the API, the static file server and the local database, and prints the URLs:

```
Desktop     http://localhost:3000/
EHR         http://localhost:3000/ehr/
PACS        http://localhost:3000/pacs/
Portal      http://localhost:3000/portal/
Beds        http://localhost:3000/beds/
Pharmacy    http://localhost:3000/pharmacy/
Lab         http://localhost:3000/lab/
Monitoring  http://localhost:3000/monitoring/
Pathology   http://localhost:3000/pathology/
Payer       http://localhost:3000/payer/
FHIR API    http://localhost:3000/fhir/R4/metadata
```

The hospital starts empty. Load synthetic data at run time:

```
npm run import -- --fhir <folder> --dicom <folder>
npm run import -- --hospital --layout <file>
```

`--fhir` runs before `--dicom`, so patients exist when images are matched to them by MRN. Both accept `--dry-run`. Running an import twice adds nothing.

To start again from nothing:

```
node server/index.mjs --reset-demo
```

The database is never reset implicitly.

## Settings

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `3000` | Port on 127.0.0.1 |
| `DB_BACKEND` | `sqlite` | `sqlite` or `postgres` |
| `SQLITE_FILE` | `data/app.sqlite` | SQLite database file |
| `DATABASE_URL` | | PostgreSQL connection string |
| `CORS_ORIGINS` | the two localhost origins | Allowed cross-origin callers, comma separated |
| `DICOM_DIR` | `data/dicom` | Where DICOM files are stored |
| `SLIDES_DIR` | `data/slides` | Where whole-slide image files and their tile indexes are stored |
| `SHOW_SLIDE_LABELS` | off | Set `true` to serve the label and macro images embedded in slide files, for patients marked synthetic only (they can show handwritten patient details) |
| `CAPTURE_KEY` | | 64 hex characters; key for the encrypted `recordings` object store |
| `CAPTURE_KEY_FILE` | `data/capture.key` | Where a key is generated if `CAPTURE_KEY` is unset |
| `ALLOW_EXTERNAL_CDS` | off | Set `true` to call registered external CDS services (synthetic patients only, 2 second timeout) |
| `ROLE_MAP` | default roles | `detailed` serves the detailed clinical roles (pharmacist, radiologist, pathologist, lab technologist, scheduler, billing and others); demo "Try as" then offers them |
| `HL7_MLLP_PORT` | off | Set a port to accept HL7 v2 over MLLP on 127.0.0.1 only (HTTP `POST /hl7/v2` is always on) |
| `HL7_OUT_URL` | off | Where outbound ORM/OML and ORU messages are POSTed as text; unset, they are built and stored only |
| `HL7_ORDER_MESSAGE` | `ORM` | `OML` to build OML^O21 instead of ORM^O01 for new lab orders |
| `OBJECT_STORE` | | Reserved. Object storage for DICOM is not implemented; files are always written under `DICOM_DIR` |

## Migrations, backup, restore

```
npm run db:migrate
npm run db:backup -- --out backups/app.sqlite
npm run db:backup -- --restore backups/app.sqlite
```

Migrations are numbered SQL files under `migrations/sqlite/` and `migrations/postgres/`. Each runs once, in a transaction, and is recorded in `schema_migrations`. An existing database is upgraded in place.

The SQLite backup is a consistent copy made with `VACUUM INTO`. Back up `data/dicom/` and, if the encrypted `recordings` store is used, `data/capture.key` alongside it: without the key its content cannot be read.

## PostgreSQL

```
npm install pg
DB_BACKEND=postgres DATABASE_URL=postgres://user:pass@host:5432/db npm run db:migrate
DB_BACKEND=postgres DATABASE_URL=postgres://user:pass@host:5432/db npm run dev
```

**UNVERIFIED.** The PostgreSQL adapter and its migrations are written but have never been run against a server in this project's test runs. Before relying on it, run the contract tests against your database:

```
TEST_BACKEND=postgres DATABASE_URL=postgres://user:pass@host:5432/testdb npm test
```

Back up PostgreSQL with `pg_dump`.

## Beyond one machine

The server binds to loopback and has no login. Do not put it on a network as it is. Anything shared, and anything involving real records, needs the whole lock-down profile in SECURITY.md first: authentication, authorisation, tenant isolation, TLS, restrictive CORS, managed secrets, shipped audit logs and a validated de-identification pipeline. With that in place the shape of a deployment is:

```
client ──TLS──► reverse proxy ──► node server/index.mjs (private interface) ──► PostgreSQL
                                          └──► DICOM store (encrypted volume)
```

One server process is the simple case. Several workers can share one PostgreSQL database with `npm run cluster` (`WORKERS=4`).

## Browser support

A current Chromium-family browser. The apps are plain ES modules with no build step. Dictation uses the browser's speech recognition, which in Chrome sends audio to an online service; the apps warn about this.

## Known gaps

- Cornerstone3D is not vendored; the PACS viewer is hand-written and refuses compressed DICOM.
- `docs/` describes the lock-down path; none of it is implemented.
