# SMART ATTENDANCE KMS — Cloudflare production track

This folder is a separate production-track application. It does not replace or modify the existing Apps Script deployment or the isolated `cloudflare-poc` demo.

## Important separation

- `cloudflare-poc/` remains the synthetic-data lab. Its 300 demo students and 302 pending demo outbox rows are not copied here.
- `cloudflare-production/` uses a new, empty D1 database named `sakms-attendance-production`.
- The GitHub repository is public and contains code only. Never commit student lists, real attendance, email addresses, campus coordinates, workbook IDs, API keys, shared secrets, or deployment URLs. Student data is transferred at runtime over authenticated HTTPS from the private Google Sheets control database directly into the private D1 database in the owner's Cloudflare account; it is not written into GitHub.
- The production API refuses to run unless `APP_ENV=production` and `DEMO_MODE=false`.

## Current production-track features

- Student matric registration for MS/MK numbers using an 8-character email OTP.
- OTP email delivery through the existing Apps Script `MailApp` quota (no Resend account required).
- Hashed device tokens and remembered-device access.
- Timetable-driven lecture/tutorial/practical session discovery using the synced KMS rules.
- GPS validation using configurable campus zones, 100 m accuracy and 150 m radius defaults.
- Manual attendance review requests when GPS is unavailable or outside the permitted area.
- Lecturer dashboard protected by Cloudflare Access.
- Manual session opening/closing and manual-review decisions.
- D1 attendance plus a durable BKP outbox.
- Scheduled Worker that sends approved attendance to the existing V11 Apps Script BKP resolver. Existing non-empty BKP marks remain protected by the V11 conflict checks.

## Local development and verification

Use Node 24 and Python 3. From `cloudflare-production/`:

```bash
npm test
npm install
SAKMS_TEST_D1=1 npm test
npx wrangler d1 migrations apply DB --local --persist-to .wrangler/state
npx wrangler pages dev public --persist-to .wrangler/state
```

The automated scenario seeds an in-memory SQLite database with synthetic MS and MK students. It drives the real Pages handler and Worker code with synthetic Apps Script responses and a test-signed Cloudflare Access token. The local Pages command serves the UI and health endpoint. Registration and admin functions also require the configured integration bindings. The test supplies those bindings without contacting live services.

The scheduled Worker creates one lecturer dashboard alert per enrolled student who has no approved check-in by 30 minutes after the session starts, in Malaysia time. A late check-in remains visible alongside the alert. The Worker considers sessions from the preceding 24 hours to recover from short outages. Alert delivery is through the lecturer dashboard. The available legacy sources do not establish a separate notification channel.

The lecturer dashboard also includes paged session, attendance, roster, audit and BKP-error reports and can mark an enrolled student present against a specific session with a required reason. This adds a missing present mark and preserves any existing D1 or BKP mark. V11 remains the source for roster, timetable and BKP mappings. Import is an atomic upsert. Send inactive records explicitly to deactivate them.

## Deployment after approval

Follow the configuration below only for an approved deployment. For the first pilot, use a dedicated Pages project, Worker, D1 database and synthetic Apps Script/Sheets fixtures. Use the actual V11 control spreadsheet and official BKP workbooks only under separate approval. Verify OTP delivery, identity ownership for unbound roster entries, real BKP conflict behavior, and V11 absence finalisation before activating the production integrations. On the deployed Worker enable the one-minute trigger. Both Pages and Worker must use the same database and schema revision.

## 1. Create a separate production D1 database

From this folder:

```bash
npm install
npx wrangler login
npx wrangler d1 create sakms-attendance-production
```

Copy the new database ID returned by Wrangler into BOTH:

- `wrangler.toml`
- `wrangler.worker.toml`

Replace only `REPLACE_WITH_NEW_PRODUCTION_D1_DATABASE_ID`. Do not use the database ID from `sakms-cloudflare-poc`.

Apply the production migrations:

```bash
npx wrangler d1 migrations apply sakms-attendance-production --remote --config wrangler.toml
```

The migration creates tables only. It contains no student rows or real KMS identifiers.

## 2. Create the production Pages project

Create a NEW Cloudflare Pages project using **Direct Upload**:

- Project name: `sakms-attendance-production`
- Do not reuse or change the existing `sakms-attendance-lab` proof-of-concept project.
- Do not connect this project to GitHub; the manual GitHub Actions workflow below performs the upload.
- The deployment workflow uploads `cloudflare-production/public`.
- D1 binding name: `DB`
- D1 database: `sakms-attendance-production`

Keep the Pages D1 binding aligned with `wrangler.toml`.

## 3. Configure Pages variables and secrets

Set these non-secret variables in the Pages production environment:

- `APP_ENV=production`
- `DEMO_MODE=false`
- `MAX_ACCURACY_M=100`
- `GEOFENCE_RADIUS_M=150`
- Campus coordinates and date exclusions are imported from the private `CONFIG` tab by `cloudflareRosterSyncV1()`; optional Pages variables with the same names can be used as fallback.
- `CF_ACCESS_TEAM_DOMAIN` (Cloudflare Access team domain, without https://)
- `CF_ACCESS_AUD` (the Access application's audience tag)
- `ADMIN_EMAILS` (comma-separated allow-list of lecturer/admin email addresses)

Set these as Pages secrets:

- `OTP_PEPPER` — long random value, at least 24 characters
- `TOKEN_PEPPER` — a different long random value
- `RATE_LIMIT_PEPPER` — another different long random value
- `ROSTER_SYNC_SECRET` — long random value
- `GAS_WEBAPP_URL` — existing V11 Apps Script Web App URL ending in `/exec`
- `GAS_BRIDGE_SECRET` — long random value shared with the Apps Script Script Property `CLOUDFLARE_INGEST_SECRET`

Do not put any of these values in GitHub.

## 4. Configure Cloudflare Access for the lecturer dashboard

Create a self-hosted Access application for the Pages hostname. Protect the dashboard and admin API paths:

- `/admin` and `/admin.html`
- `/api/v1/admin/*`

Allow only the lecturer/admin email address(es) listed in `ADMIN_EMAILS`. The Pages API verifies the signed `CF-Access-Jwt-Assertion`; it does not trust a plain email header.

The student portal at `/` remains available without Cloudflare Access. The server-to-server roster importer uses `/api/v1/integrations/roster-sync` and its separate shared secret.

## 5. Add the two Apps Script bridge files

In the existing V11 Apps Script project:

1. Add the contents of `apps-script/CloudflareRosterSync.gs` as a new script file.
2. Add the contents of `apps-script/CloudflareAttendanceBridge.gs` as a new script file.
3. In the existing `externalStudentApiDispatchV10_` switch, add these two cases:

```javascript
case 'cloudflareSendOtpV1':
  return cloudflareSendOtpV1_(args[0] || '', args[1] || '', args[2] || '', args[3] || '');

case 'cloudflareAttendanceBridgeV1':
  return cloudflareAttendanceBridgeV1_(args[0] || {}, args[1] || '');

case 'cloudflareSessionBridgeV1':
  return cloudflareSessionBridgeV1_(args[0] || {}, args[1] || '');

case 'cloudflareGetReplacementDatesV1':
  return cloudflareGetReplacementDatesV1_(args[0] || '', args[1] || '', args[2] || '');
```

4. In Apps Script Project Settings → Script Properties, set:
   - `CLOUDFLARE_INGEST_SECRET` = the same value as Pages/Worker `GAS_BRIDGE_SECRET`
   - `CLOUDFLARE_PRODUCTION_API_URL` = the production Pages origin, e.g. `https://your-project.pages.dev`
   - `CLOUDFLARE_ROSTER_SYNC_SECRET` = the same value as Pages `ROSTER_SYNC_SECRET`
5. Save and deploy the existing Apps Script Web App as a new version. Keep its existing V11 access settings.
6. Run `cloudflareRosterSyncV1()` once from the Apps Script editor and inspect the returned counts.

Roster sync sends official names and email bindings, matric numbers, active status, enrolments, timetable rules, BKP mapping metadata, approved CONFIG values and legacy device hashes with their active or revoked state directly from the private control spreadsheet to D1. Raw device tokens, OTP records, historical attendance and absence-document URLs stay in the legacy system.

## 6. Deploy the scheduled BKP sync Worker

Use the same production D1 ID in `wrangler.worker.toml`. Configure these Worker secrets:

- `GAS_WEBAPP_URL`
- `GAS_BRIDGE_SECRET`

Then deploy:

```bash
npx wrangler deploy --config wrangler.worker.toml
```

The Worker runs every minute and processes up to five ready outbox events per run. It retries transient Apps Script/BKP errors with backoff and sends conflicts to REVIEW rather than overwriting existing marks.

## 7. One-click deployment from GitHub Actions

After creating the production D1 database and the Pages project:

1. Put the same production D1 database ID in `wrangler.toml` and `wrangler.worker.toml`.
2. In GitHub repository Settings → Secrets and variables → Actions, add:
   - `CLOUDFLARE_API_TOKEN` — token with D1 Edit, Workers Scripts Edit and Pages Edit permissions.
   - `CLOUDFLARE_ACCOUNT_ID` — your Cloudflare account ID.
3. In GitHub Actions, run **Deploy SMART ATTENDANCE KMS production** manually.

The workflow checks that both Wrangler files use the same non-placeholder production D1 ID, applies migrations, deploys the Pages app, and deploys the scheduled BKP Worker. It does not overwrite the existing `sakms-attendance-lab` proof-of-concept project or its `sakms-cloudflare-poc` database.

Runtime secrets and Cloudflare Access policies must still be configured in the Cloudflare dashboard before the student portal or lecturer dashboard is used.

## 8. First verification checklist

1. Open `/api/v1/health`. Confirm D1, OTP bridge and geofence are configured.
2. Confirm the roster sync report contains the expected active student, enrolment, 17 timetable-rule and 12 BKP-mapping counts.
3. Test student registration with an agreed test identity and confirm the OTP arrives by email.
4. Confirm a remembered device can reload the portal without requesting another OTP.
5. Test GPS inside the configured campus zone and verify a single D1 attendance record is created.
6. Test a second check-in for the same session; it must return ALREADY_RECORDED.
7. Confirm the BKP outbox is processed by the scheduled Worker and the official BKP cell is re-read and verified by the existing V11 Apps Script resolver.
8. Test a non-empty BKP cell; it must be sent to REVIEW/CONFLICT and never overwritten.
9. Test the lecturer Access dashboard and manual-review approval.
10. Keep the existing Apps Script attendance portal available as rollback until the pilot passes.

## API routes

Student:
- `GET /api/v1/health`
- `POST /api/v1/auth/request-otp`
- `POST /api/v1/auth/verify-otp`
- `GET /api/v1/me`
- `GET /api/v1/sessions`
- `POST /api/v1/attendance/check-in`
- `POST /api/v1/attendance/manual-request`
- `GET /api/v1/attendance/history`
- `POST /api/v1/auth/revoke-device`

Lecturer (Cloudflare Access required):
- `GET /api/v1/admin/overview`
- `GET /api/v1/admin/attendance-summary?type=LECTURE|TUTORIAL|PRACTICAL&date=YYYY-MM-DD&classCode=...` (lecture overall or by tutorial class; tutorial/practical by class)
- `GET /api/v1/admin/report?report=attendance|alerts|sync|audit|sessions|roster`
- `POST /api/v1/admin/attendance/mark-present`
- `GET /api/v1/admin/classes`
- `GET /api/v1/admin/replacement-dates?classCode=...&type=...`
- `GET /api/v1/admin/roster?classCode=...&type=...`
- `GET /api/v1/admin/manual-review/pending`
- `GET /api/v1/admin/sessions/open`
- `POST /api/v1/admin/sessions/manual`
- `POST /api/v1/admin/sessions/close`
- `POST /api/v1/admin/manual-review/decision`

Roster import (shared-secret protected):
- `POST /api/v1/integrations/roster-sync`

Manual Cloudflare sessions are also mirrored into the V11 `SESSIONS` tab with `RULE_ID=MANUAL`, `STATUS=MANUAL_OPEN` and `REPLACEMENT_FOR_DATES`. Closing a session mirrors `CLOSED_MANUAL`, preserving the existing absence-finalisation workflow. Migration `0003_device_source.sql` separates imported V11 device hashes from newly issued Cloudflare devices so roster refreshes can update legacy revocations without touching Cloudflare-issued devices.
