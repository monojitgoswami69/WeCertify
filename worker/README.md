# WeCertify Background Mail Worker

Long-running process that dequeues background certificate mailing jobs from Neon Postgres, renders high-resolution PNG and PDF certificates from locked event designs using Skia (`@napi-rs/canvas`), exchanges ephemeral PKCE OAuth codes in memory, and sends directly through the issuer's Gmail account. It runs on any host. The root `Dockerfile` is the image.

---

## 1. Local Development Setup

```bash
# 1. Install root & worker dependencies
npm ci
npm ci --prefix worker

# 2. Configure worker environment (never commit worker/.env)
cp worker/.env.example worker/.env

# 3. Apply database migrations from repo root
npm run db:migrate

# 4. Run checks & start worker locally
cd worker
npm run lint
npm run build
npm test
node --env-file=.env dist/worker/src/index.js
```

---

## 2. Environment Variables & Secrets Matrix

Keep the **worker**, the **app**, and **Google OAuth** secrets strictly scoped:

| Variable | Vercel | Worker | Purpose |
|---|:---:|:---:|---|
| `DATABASE_URL` | **Required** | — | App role connection (`neondb_owner` or pooled app role). |
| `WORKER_DATABASE_URL` | — | **Required** | Dedicated least-privilege `certify_worker` role (`worker/sql/create-worker-role.sql`). |
| `JWT_SECRET` | **Required** | **Never** | Cookie session signing/verification on Vercel. |
| `GMAIL_TOKEN_ENCRYPTION_KEY` | Optional | **Never** | Only used by the legacy browser `google_credentials` store. |
| `WECERTIFY_WORKER_API_KEY` | **Required** | **Required** | Shared 64-hex AES-256-GCM key binding `(handoffId, userId, batchId, kind)` on PKCE handoffs. |
| `ENABLE_BACKGROUND_MAIL_WORKER` | **Required (`true`)** | — | Explicit rollout gate activating background delivery UI & `/api/mail-batches`. |
| `WORKER_URL` | Optional | — | Origin of the worker listener, with no path. The app appends the route, such as `/internal/mail-format`. |
| `WORKER_PORT` | — | Optional (`0`) | Port for that listener. `0` leaves it off. Additional private routes share this port. |
| `NEXT_PUBLIC_GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_ID` | **Required** | **Required** | Google OAuth Web Client ID. |
| `GOOGLE_CLIENT_SECRET` | Existing app OAuth configuration | **Required** | The worker exchanges the background OAuth code. |
| `NEXT_PUBLIC_APP_URL` | **Required** | Optional | Public HTTPS origin (`https://wecertify.tech`) fallback for QR links. |
| `R2_PUBLIC_BASE_URL` | Required for R2 art | Required for R2 art | Exact asset origin for public template downloads. |
| `R2_ACCOUNT_ID`, `R2_BUCKET`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | Required for uploads | Optional | Use bucket-scoped, read-only credentials on the worker if it needs signed reads. |

Generate `WECERTIFY_WORKER_API_KEY`:
```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

### Google Cloud OAuth Client Configuration
Under **Google Cloud Console → APIs & Services → Credentials → Web client**, add the callback route to **Authorized redirect URIs**:
- Production: `https://wecertify.tech/api/mail-batches/oauth/callback`
- Local development: `http://localhost:3000/api/mail-batches/oauth/callback`

---

## 3. Provisioning the Least-Privilege Database Role (`certify_worker`)

After applying the Drizzle migrations, run `worker/sql/create-worker-role.sql` as the database owner using the direct connection. Set the new role’s password interactively before enabling its login.

```text
\password certify_worker
ALTER ROLE certify_worker LOGIN;
```

The role can read the locked designs and the recipient fields needed for delivery across issuers. It can update queue state, mail status, and rate-limit counters. It has no grants on account or OAuth credential tables.

Construct `WORKER_DATABASE_URL` using the Neon **pooled** hostname (`-pooler`) with `?sslmode=require`.

---

## 4. Running the worker

The worker is a long-running Node process. The image builds from the repo root so the worker can share `src/lib/*` and `src/db/schema.ts`.

```bash
docker build -t wecertify-worker .
docker run --env-file worker/.env -p 8081:8081 wecertify-worker
```

The container starts `node dist/worker/src/index.js` and reads the process environment. It does not read `worker/.env` itself. `--env-file` is how Docker injects that file. Set `WORKER_PORT` to publish the private listener, and leave it unset or `0` to poll only.

A host without Docker runs the same command after `npm ci --include=dev --prefix worker && npm run build --prefix worker && npm prune --omit=dev --prefix worker`. The root `Procfile` is that command for a host that reads a process file. A Heroku Node buildpack runs the root `heroku-postbuild` script, which is the same compile. Nothing in the worker reads a Heroku variable.

Configure `R2_PUBLIC_BASE_URL` for public artwork and supply R2 access keys only when private, signed reads are needed. Start with one delivery slot. Apply the schema and provision the role before starting the worker. Enable background mail on the app after a test batch succeeds.

### Isolated integration tests

Run `npm --prefix worker run test:integration` with `WORKER_TEST_DATABASE_URL` set to a disposable PostgreSQL database named `wecertify_worker_test` on loopback. The runner applies the Drizzle migrations, creates a restricted worker login, and starts the local HTTP adapter for app queries. CI runs this suite with a fresh PostgreSQL service. Google OAuth and Gmail are simulated. The plain `npm --prefix worker test` command skips database scenarios unless the fixture URLs are set.

Apply migration `0013_track_worker_dispatch_attempt` before deploying this revision. The worker records the exact attempt ID before contacting Gmail, so expired lease recovery can reconcile that attempt without modifying another send. The migration also grants the new delivery columns to existing `certify_worker` roles.

Long or repeated Gmail cooldowns and project quota errors pause the batch with recipients still queued. A paused worker discards its in-memory Gmail token. Resume by re-authorizing Gmail from the event after the displayed retry time or after the project quota has been resolved.

---

## 5. Operations Runbook

### A. Batch shows `paused_auth` ("Paused — Gmail re-authorization needed")
- **Cause**: Short-lived Google access token (~1h) expired during a large batch, the process restarted or stopped on `SIGTERM`, the OAuth handoff expired (>180s) before claiming, or the issuer picked the wrong Google account in consent.
- **Action**: Open **Dashboard → Event → Email delivery → Re-authorize Gmail to resume** (or Studio Email tab) and sign in with the issuing email address. Completed items are never re-sent.

### B. Items show `unknown` ("unconfirmed" — worker crash or Gmail 5xx/timeout)
- **Cause**: The worker lost its response from `gmail.googleapis.com` *after* submission started, or crashed while an item was in `sending` state. WeCertify refuses to auto-retry these to prevent duplicate certificates.
- **Action**: Check **Gmail Sent** for that recipient and subject, then open **Dashboard → Event → Email delivery → Review uncertain sends**. Choose **Found in Sent** to confirm the send. If you cannot find it, choose **Allow send** for a first attempt or **Keep previous acceptance** for a resend.

### C. Memory warnings (`rssMb >= WORKER_MEMORY_SOFT_LIMIT_MB`)
- **Action**: Start with `WORKER_SEND_CONCURRENCY=1` and measure Linux RSS before increasing it. Background rendering caps the original at 16 megapixels and decoded image overlays at 8 megapixels combined. If both attachments exceed 24 MiB, choose PDF only. Larger templates are still available through the regular send flow.

Local benchmarks use one delivery slot and a mock Gmail endpoint. Four sequential PDF sends from a textured 14.63 MiB, 4000×4000 JPEG peaked at 398 MiB of process RSS, compared with 554 MiB before the rendering and upload changes. A 16-recipient run peaked at 436 MiB, including a separate run with an 8-megapixel overlay. Measure representative templates on the host before increasing throughput.

### D. Stalled worker (`status = 'running'` after the process died)
- Leases expire after `WORKER_LEASE_SECONDS` (default 90 seconds). A healthy worker returns interrupted renders to the queue and marks interrupted Gmail attempts as unconfirmed. If recipients are still queued, the batch waits for reauthorization. Otherwise, it shows the completed delivery report.
