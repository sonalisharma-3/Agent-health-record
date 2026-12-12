# Hosting on Google Cloud behind a Firebase link

Placeholders only: replace `PROJECT_ID`, `REGION`, `ADMIN_EMAIL` and the others with your own. No secret is ever
typed on a command line or printed: each is read with `read -s` and piped in.

## What runs where

| Piece | Where | Notes |
|---|---|---|
| The platform | Cloud Run service `hospital-desktop` | one instance, always on, built from source (no Dockerfile: no system library is needed) |
| The database | Cloud SQL for PostgreSQL, instance `hospital-db`, database `hospital_desktop` | reached over the unix socket `/cloudsql/PROJECT_ID:REGION:hospital-db` |
| Files (DICOM, CT, slides, registers) | a private bucket, mounted read-write at `/app/data` | `DATA_DIR=/app/data`; nothing under `data/` is ever in the build |
| The public address | Firebase Hosting, `https://PROJECT_ID.web.app` | rewrites every path to the Cloud Run service |
| Secrets | Secret Manager: `database-url`, `admin-password-hash`, `session-secret`, `test-unlock-key` | given to the service as environment variables |

## How people get in

1. **Private unlock** (while `TEST_UNLOCK_KEY` is set). Every address, the sign-in page and `/healthz` included, answers a plain `404 Not found` until the browser has visited `https://PROJECT_ID.web.app/unlock/<key>`. That marks the browser as unlocked for 30 days. Ten tries an hour per IP address; every try is logged. Remove `TEST_UNLOCK_KEY` to turn the lock off.
2. **Sign-in.** An email (format checked, then a DNS lookup that the domain takes mail; nothing is emailed) and a role. Patient is given a random patient from the live record for the session and sees only the patient number.
3. **Admin (optional).** An admin sign-in with a sign-in log (time, email, role, IP address, browser) is a separate module, `server/lib/signin-admin.mjs`, that is not in this repository. Without it there is no Admin choice and no `/admin` page, and no email or IP address is recorded; `ADMIN_EMAILS` and `ADMIN_PASSWORD_HASH` are then unused.

Everything the browser holds is one signed cookie named `__session` (the only cookie Firebase Hosting passes on): httpOnly, secure, sameSite=lax, signed with `SESSION_SECRET`. Traces and the log keep a hashed id, never the email. Emails and IP addresses are stored only in the sign-in and unlock records and shown only on the admin page.

## Settings (environment)

| Name | Value |
|---|---|
| `DB_BACKEND` | `postgres` |
| `DATABASE_URL` (secret) | `postgres://postgres:PASSWORD@/hospital_desktop?host=/cloudsql/PROJECT_ID:REGION:hospital-db` |
| `SESSION_SECRET` (secret) | from `npm run session-secret`. Setting it turns the hosted sign-in on and makes the server listen on `0.0.0.0` |
| `TEST_UNLOCK_KEY` (secret) | from `npm run session-secret` (a second value). Unset = no lock |
| `SIGNIN_ROLES` | optional: the role ids offered at sign-in, comma-separated (for example `physician,nurse,pharmacist,labtech,coder,patient,payer-medical-director` with `ROLE_MAP=detailed`). Unset: every role |
| `ADMIN_EMAILS` | `ADMIN_EMAIL` (comma-separated for more) |
| `ADMIN_PASSWORD_HASH` (secret) | from `npm run hash-password` |
| `RESTRICTED_DATA` | `true`: no "Try as", no outside advice service, a "Restricted data" strip in every app |
| `DEMO_MODE` | `false` |
| `DATA_DIR` | `/app/data` |
| `PORT` | set by Cloud Run |

`COOKIE_INSECURE=true` drops the cookie's Secure flag, for trying the sign-in over plain http in a browser that refuses Secure cookies on localhost. Never set it when hosted.

## Limits to know

- **Firebase Hosting ends a request after 60 seconds, and a request body is limited to 32 MB.** Viewing is unaffected: image slices, slide tiles and ECGs are small requests. Large uploads and large exports may need to be made directly against the Cloud Run address.
- **Uploads through the Firebase link** of a slide, a CT volume or a large DICOM file will not fit in 32 MB. Load data with the scripts against the cloud database and bucket instead (below), or call the Cloud Run address directly.
- **One instance.** Lockout counters, the unlock rate limit and the day's DNS cache are kept in memory, so the service is deployed with exactly one instance.
- **The bucket has no file locks.** The insurance reference file (`payer-reference.sqlite`) is copied from the bucket to `/tmp` at start and opened there. Other temporary files go to `/tmp` too.

## Steps

```sh
PROJECT_ID=your-project-id
REGION=your-region
ADMIN_EMAIL=you@example.org
BUCKET=${PROJECT_ID}-hospital-data
INSTANCE=hospital-db
SA=hospital-run@${PROJECT_ID}.iam.gserviceaccount.com
```

1. APIs.
```sh
gcloud services enable run.googleapis.com sqladmin.googleapis.com storage.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com secretmanager.googleapis.com firebase.googleapis.com firebasehosting.googleapis.com --project $PROJECT_ID
```
2. Database. The password is typed, never shown.
```sh
gcloud sql instances create $INSTANCE --database-version=POSTGRES_17 --tier=db-g1-small --storage-size=20GB --region=$REGION --edition=enterprise --project $PROJECT_ID
gcloud sql databases create hospital_desktop --instance=$INSTANCE --project $PROJECT_ID
read -s DBPW
gcloud sql users set-password postgres --instance=$INSTANCE --password="$DBPW" --project $PROJECT_ID
```
3. Bucket.
```sh
gcloud storage buckets create gs://$BUCKET --location=$REGION --uniform-bucket-level-access --public-access-prevention --project $PROJECT_ID
```
4. Move the database: dump locally, upload, import, delete the dump.
```sh
pg_dump --no-owner --no-acl --format=plain --file=/tmp/hospital_desktop.sql "<local DATABASE_URL>"
gcloud storage cp /tmp/hospital_desktop.sql gs://$BUCKET/import/hospital_desktop.sql
SQLSA=$(gcloud sql instances describe $INSTANCE --project $PROJECT_ID --format='value(serviceAccountEmailAddress)')
gcloud storage buckets add-iam-policy-binding gs://$BUCKET --member=serviceAccount:$SQLSA --role=roles/storage.objectViewer
gcloud sql import sql $INSTANCE gs://$BUCKET/import/hospital_desktop.sql --database=hospital_desktop --user=postgres --project $PROJECT_ID
gcloud storage rm gs://$BUCKET/import/hospital_desktop.sql
rm /tmp/hospital_desktop.sql
```
5. Move the files (everything under `data/` except the old SQLite database and backups). Check afterwards that no `app.sqlite` file went up: the exclude pattern let them through once.
```sh
gcloud storage rsync data gs://$BUCKET/data --recursive --exclude='^backups/.*$|.*\.DS_Store$|.*app\.sqlite.*'
gcloud storage ls gs://$BUCKET/data/ | grep sqlite
```
6. Compare counts, local against cloud, before going further: rows per record type and branch in the database, and files and bytes per folder under `data/`. They must match.
7. Service account.
```sh
gcloud iam service-accounts create hospital-run --project $PROJECT_ID
gcloud projects add-iam-policy-binding $PROJECT_ID --member=serviceAccount:$SA --role=roles/cloudsql.client
gcloud projects add-iam-policy-binding $PROJECT_ID --member=serviceAccount:$SA --role=roles/secretmanager.secretAccessor
gcloud storage buckets add-iam-policy-binding gs://$BUCKET --member=serviceAccount:$SA --role=roles/storage.objectUser
```
8. Secrets. Each value is typed or pasted unseen.
```sh
npm run hash-password
npm run session-secret
npm run session-secret
for NAME in database-url admin-password-hash session-secret test-unlock-key; do read -s "V?$NAME: "; printf '%s' "$V" | gcloud secrets create $NAME --data-file=- --replication-policy=automatic --project $PROJECT_ID; unset V; echo; done
```
9. Check what would be uploaded: no `data/`, `.env`, SQLite, `.dcm`, `.nii`, `.svs` or `.csv`.
```sh
gcloud meta list-files-for-upload | grep -E '^data/|(^|/)\.env|\.sqlite|\.dcm$|\.nii|\.svs$|\.csv$' && echo STOP || echo clean
```
10. Deploy.
```sh
gcloud run deploy hospital-desktop --source . --project $PROJECT_ID --region $REGION --service-account $SA --execution-environment gen2 --memory 2Gi --cpu 2 --min-instances 1 --max-instances 1 --no-cpu-throttling --session-affinity --timeout 3600 --add-cloudsql-instances $PROJECT_ID:$REGION:$INSTANCE --add-volume name=data,type=cloud-storage,bucket=$BUCKET,mount-options="only-dir=data" --add-volume-mount volume=data,mount-path=/app/data --set-secrets DATABASE_URL=database-url:latest,ADMIN_PASSWORD_HASH=admin-password-hash:latest,SESSION_SECRET=session-secret:latest,TEST_UNLOCK_KEY=test-unlock-key:latest --set-env-vars DB_BACKEND=postgres,DEMO_MODE=false,RESTRICTED_DATA=true,DATA_DIR=/app/data,ADMIN_EMAILS=$ADMIN_EMAIL --set-build-env-vars ONNXRUNTIME_NODE_INSTALL=skip --no-allow-unauthenticated
gcloud run services add-iam-policy-binding hospital-desktop --region $REGION --project $PROJECT_ID --member=allUsers --role=roles/run.invoker
```
The second command lets anyone reach the service: the unlock and the sign-in are the lock. If an organisation policy refuses it, stop.

Notes from the first deployment: in a shell where `$REGION:h` means something (zsh), write the instance as `"${PROJECT_ID}:${REGION}:hospital-db"`. `package.json` pins Node 22 (`"node": "22.x"`), because the build otherwise picks the newest Node. `ONNXRUNTIME_NODE_INSTALL=skip` stops the speech package from downloading GPU files during the build; its CPU files are already in the package. Cloud Run keeps `/healthz` for itself, so that address answers Google's own 404 whether or not the site is unlocked.
11. Firebase Hosting.
```sh
firebase deploy --only hosting --project $PROJECT_ID
```
12. Your links: `https://PROJECT_ID.web.app` and, to unlock a browser, `https://PROJECT_ID.web.app/unlock/<your key>`.

## Pause, resume, and turning the lock off

```sh
gcloud sql instances patch $INSTANCE --activation-policy=NEVER --project $PROJECT_ID
gcloud run services update hospital-desktop --min-instances 0 --region $REGION --project $PROJECT_ID
```
```sh
gcloud sql instances patch $INSTANCE --activation-policy=ALWAYS --project $PROJECT_ID
gcloud run services update hospital-desktop --min-instances 1 --region $REGION --project $PROJECT_ID
```
```sh
gcloud run services update hospital-desktop --remove-secrets TEST_UNLOCK_KEY --region $REGION --project $PROJECT_ID
```

## Data agreements

Before the link is shared with anyone, check what each dataset allows. Data under a credentialed or restricted agreement (for example MIMIC-CXR and INSPECT) may be used only by people who hold that agreement; the sign-in here lets in anyone with an email address.
