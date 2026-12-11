<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

# AGENTS.md

This is the only agent brief for WeCertify. Read it before changing the app, the worker, the schema, or the docs. `README.md` is the short human introduction. `worker/README.md` is the worker runbook. Do not recreate retired briefs (`HANDOFF.md`, `HANDOVER.md`, `PRELAUNCH_AUDIT.md`, `CLAUDE.md`, `worker/ADR.md`, `.agents/rules/ui-rules.md`).

After every change that alters behavior, architecture, environment, data, or these instructions, update this file in the same commit. A future agent should understand the project from this document alone.

## How to work

- Never `git push` without an explicit yes in the current conversation. `main` is the release branch. Approval to push one change does not carry forward.
- The remote is `origin`: `git@github.com:monojitgoswami69/WeCertify.git`. Push with `git push origin main`.
- Local commits are fine. Use conventional messages (`fix:`, `feat(scope):`, `refactor:`).
- Never add `Co-authored-by: Cursor` or any Cursor co-author trailer to a commit. If a tool inserts one, remove it before pushing.
- Before a push, run `npm run lint`, `npm test`, `npm run build`, and `npm --prefix worker run lint`. When the change touches APIs or the database, also run `node scripts/e2e-smoke.mjs <port>` against a locally booted production server (`PORT=3005 npm run start`). For worker queue behavior, run `npm --prefix worker run test:integration` with the disposable database in `worker/README.md`.
- Do not print or commit secrets. `.env`, `worker/.env`, and `certificate-templates/test-recipients.csv` are local only. `test-recipients.csv` contains real email addresses.
- Server env for the app is validated in `src/lib/env.ts`. Do not read `process.env` ad hoc in app server code. The worker validates its own env in `worker/src/env.ts`.
- This repo began as one snapshot of the background-mail line. Older production history lives in `certify-v2`, not here. Do not treat that history as this git log.

## Dependencies and code health

- Prefer the latest release of a dependency, but only after it has been published for at least 4 days. Skip a version younger than that. Do not stay on an older release once a qualifying latest release exists, unless that release fails the build or tests. `jspdf@4.2.1` allows `dompurify@^3.3.1`. The lockfiles pin `3.5.1`, which is what clears `npm audit --omit=dev --audit-level=high`.
- Write the smallest change that solves the task. Match the surrounding style. Do not add narrating comments.
- Delete dead code, unused exports, and files your change makes obsolete. Do not leave a second path "just in case" after the product decision has moved.
- Do not add dependencies, abstractions, or error handling for cases the code does not have.

## UI

Open, editorial layouts. Typography, whitespace, and alignment carry the hierarchy.

- Do not add cards, floating boxes, bordered content rectangles, gray inset panels, or pill badges unless the control is a real modal or a data table.
- Do not restate a heading with a status chip.
- Separate sections with hairlines (`border-b border-stone-200/60`, `divide-y`) or columns, not nested boxes.
- The Studio sidebar already has segmented controls and form fields. Match those. Do not invent a new chrome language.

## Next.js 16

Read `node_modules/next/dist/docs/` before using a Next API. This tree is Next.js 16.

- Middleware is `src/proxy.ts`. It attaches a per-request script nonce and `x-request-id`.
- Pages matched by that nonce policy must render per request. Use `await connection()` from `next/server` when a matched route has no other dynamic server work. The homepage and legal pages can stay static.
- Classic `dynamic = 'force-dynamic'` is gone.
- `npm run lint` is `next typegen && tsc --noEmit`. It is the app typecheck, not ESLint.

## Product

WeCertify lets an approved organizer design a certificate, issue it to a roster, email it, and let the recipient verify it.

Vercel runs the Next.js app. Neon Postgres stores accounts, events, issued certificates, and queues. Cloudflare R2 stores artwork. A separate worker process (`worker/`) claims mail jobs, renders PNG and PDF with Skia, and sends them through the issuer's own Gmail account. The root `Dockerfile` builds that process, and any host can run it. The root `Procfile` is only for a host that reads one. Mailtrap sends only short platform notices to the issuer. Certificate files never go through Mailtrap.

An issued design and its recipient fields are frozen. Later edits to a template, a font, or the issuer's profile do not rewrite an issued certificate. Regeneration uses the locked row.

## Accounts and access

Sign-in is Google, plus a password path only for the address in `ADMIN_EMAIL`. Sessions are an HttpOnly `certify_session` cookie. A legacy bearer token is still accepted, but an invalid bearer falls through to the cookie. Do not let a stale bearer take priority over a valid cookie. Logout bumps `users.sessions_valid_after`.

Every mutating request must send `X-Certify-Request: 1`. That is the CSRF guard in `src/lib/server-auth.ts`.

`platform_access` is the allowlist. Roles are `user`, `admin`, and `super_admin`. `ADMIN_EMAIL` is the super admin. Other people cannot sign in until an admin grants the address, and they cannot issue until issuance is turned on. Admin analytics are aggregates only. Do not add recipient PII to admin views.

The new Neon database `wecertify` starts empty. Nobody can sign in until `ADMIN_EMAIL` is set and that account is granted.

## Routes

Pages: `/`, `/login`, `/editor` (Canvas Studio), `/dashboard`, `/admin`, `/verify/[id]`, `/mail-batches/callback`.

Issuance writes `events`, `certificates`, and a frozen design. The public id is a UUID. Verification looks the certificate up by the SHA-256 of that id. Identity for a roster row is a fingerprint of event, email, and name. Duplicate registration uses `ON CONFLICT DO NOTHING` on `(user_id, record_fingerprint)`.

Public verification must keep working for certificates that were already issued. Do not change an issued id, and do not take down an old link because new validation is stricter.

## Rendering

Canvas Studio, browser export, the browser mail path, the public verify preview, and the worker do not each invent a layout.

- `src/lib/certificate-paint.ts` (`paintCertificate`) draws artwork, overlays, QR codes, and text in one order.
- `src/lib/certificate-text.ts` fits text into the box and draws it. Sizes are in template pixels. The fitter binary-searches in 0.25 px steps using `measureText`.
- `src/lib/qr-renderer.ts` builds the QR matrix with the `qrcode` package and draws it as vectors.
- `src/lib/export-scale.ts` (`computeExportScale`) scales up only when the design has a QR, and only until the long edge reaches 2,400 px, capped at 3× and 24 megapixels. Without a QR, the file stays at the uploaded size. A noisy image scaled past 2,400 px became a 33 MB PNG. That is why the 24 MB attachment check exists.
- The Studio canvas (`src/components/canvas/canvas-renderer.ts`) adds selection chrome and a sample QR. It is not the issued file.
- The verify page preview caps the long edge at 1,400 px and encodes WebP. It is not the emailed file.

The browser uses the host canvas. The worker uses `@napi-rs/canvas` (Skia) on Linux. They share the paint function, so coordinates, QR payload, scale, and the requested font face match. Pixels, hinting, and PDF bytes do not. There is no pixel-diff test. Do not promise a pixel-identical file across the two engines.

Text boxes store optional `fontWeight` (100–900, missing means 400), `italic`, and `underline`. Missing fields keep old certificates regular, roman, and not underlined. The weight menu lists only weights in the font catalog. Italic is enabled only when that weight has an italic cut. Underline is drawn by the shared text function, so every family can use it. Both the browser and the worker must load that exact face. Do not fake bold or italic by skewing the regular face. The worker registers each face under its own family name because registering several weights under one Skia family name picked the wrong face.

Google Fonts files differ by user agent. The browser asks for the specific weight and style. The worker sends `User-Agent: WeCertify-Worker/1.0` so Google returns TrueType, which Skia can register. If the saved named font cannot be loaded, refuse the render. Do not substitute another family.

Browser PDF is jsPDF. The worker writes its own PDF and sets the page to template pixels × 4/3 so the page box matches Studio. The image inside is still a different encoding.

Template uploads are capped at 10 MB (`MAX_TEMPLATE_BYTES`). Background rendering refuses artwork over its pixel budget. Overlays share an 8 megapixel budget.

## Two ways to email a certificate

Browser delivery is `POST /api/send-email-v2`. The browser renders the files and the server submits them to Gmail. Closing the tab stops the remaining queue. The issuer resumes from the issued event. Gmail acceptance and inbox delivery are different. If a response is lost after submission may have happened, the row becomes unconfirmed and is not auto-retried. The issuer checks Gmail Sent, then confirms or allows a resend. An uncertain resend keeps any earlier acceptance and does not put that recipient back on the bulk retry list.

Background delivery is off until `ENABLE_BACKGROUND_MAIL_WORKER=true` and `WECERTIFY_WORKER_API_KEY` is a valid 64-hex key, with Google client credentials and `DATABASE_URL` set. The app creates `mail_batches` and `mail_batch_items`. One batch per event can be active. The worker claims the batch, renders from the locked design, and uploads through Gmail. Nodemailer only builds the MIME stream. The Gmail API sends it. The access token stays in worker memory and is never written to Postgres.

The issuer's Google consent uses a PKCE handoff with offline access. The app exchanges the authorization code immediately, because that code expires in 10 minutes, and stores the refresh token encrypted with `WECERTIFY_WORKER_API_KEY`. The ciphertext is bound to that handoff, user, and batch. The stored grant lasts 7 days, which covers a batch waiting behind other batches. When the worker starts the batch, and again if the one-hour access token expires while it is still sending, it uses the refresh token to mint a new access token. The access token stays in worker memory. The refresh token is cleared when the batch finishes, fails, or is cancelled. If the worker finds that grant unusable while a batch is still queued, it pauses that batch and sends one notice with a link to `/dashboard?reauth={batchId}`. A grant that expires with nothing queued does not send mail. The dashboard and Canvas Studio show a banner under the header: no active queues, queues that are running, or a queued batch that needs Gmail authorization again. Re-authorization uses the same Google consent as the email panel. A copied row will not decrypt for someone else. The user's login cookie never reaches the worker, so that shared key is the API key between the two processes and the encryption key for the handoff. Both sides must have the same value. A Google Cloud app still in Testing makes Google expire the refresh token after 7 days as well. After the app is published, Google keeps it until the issuer revokes it, it is unused for six months, or the issuer changes their Google password.

One batch renders at a time. A Postgres advisory lock enforces that, because two max-size templates in one 512 MB process were OOM-killed. Draws inside a batch are also serialized. `WORKER_SEND_CONCURRENCY` is how many Gmail uploads overlap. The default is 1. The schema allows 1 through 5. Four slots were the measured safe ceiling in a 512 MB process. The ceiling is 5 because that is the highest concurrency that was asked for and checked. Do not raise it further without measuring Linux RSS on a representative template, on the host that will run it.

Sustained send rate is about 55 certificates a minute. That is the app's Gmail cap (`DEFAULT_MAILS_PER_MINUTE`). A short batch can look faster because it never fills the minute. Per-account limits live on `platform_access` and are enforced in Postgres. Gmail quota pauses the batch. The issuer reauthorizes to resume. Unconfirmed sends stay out of automatic retry.

`POST /api/events/{id}/mail-format` asks the worker which of `both`, `either`, `pdf-only`, `png-only`, or `none` fits in 24 MB. The background panel uses that result. The email sidebar's PDF and PNG switches do not. The worker listens for that call, and any later private routes, on `WORKER_PORT`. `0` leaves the listener off. The app reaches it at `WORKER_URL`, the origin only, and the route path lives in code (`/internal/mail-format` today). Without both, the route returns 503 and enqueue skips the check. If the URL is set and the worker is down, enqueue fails the measurement instead of skipping it. Do not set `WORKER_URL` until the worker is actually listening.

Worker tuning, with code defaults:

| Variable | Default | Meaning |
|---|---|---|
| `WORKER_POLL_INTERVAL_MS` | 2500 | Sleep between polls when the queue is empty. A batch that just finished is followed immediately by another poll. |
| `WORKER_LEASE_SECONDS` | 90 | How long a claimed batch stays locked. After this, a dead worker's batch can be recovered. Allowed 30–600. |
| `WORKER_HEARTBEAT_SECONDS` | 20 | How often a live worker renews the lease. Must be shorter than the lease. |
| `WORKER_SEND_CONCURRENCY` | 1 | Overlapping Gmail uploads inside one batch. Allowed 1–5. |
| `WORKER_MEMORY_SOFT_LIMIT_MB` | 420 | Log a warning when process RSS reaches this. It does not stop the batch. Allowed from 128 MB up. The default sits near the measured RSS of a max-size template. |

If the worker restarts or the Gmail token expires with mail still queued, the batch becomes `paused_auth`. Completed recipients are not sent again. The issuer reauthorizes from the event.

## Platform notices

Access granted, issuance on or off, access removed, batch queued, batch started, and batch completed are rows in `platform_notices`.

Access granted and issuance enabled include the sign-in URL. Queued and started notices include the estimated start, the estimated completion, and a link to `/track/{batchId}`. That page opens a WebSocket on the worker at `/track/{batchId}` and shows the same counts as the certificate console. `connect-src` includes `WORKER_URL` and its `ws:` or `wss:` form, because the browser would otherwise refuse the socket. The worker pushes a snapshot once a second until the batch is completed, failed, or cancelled. The completion notice includes that summary and attaches `batch-report.txt` with one line per recipient. The report marker in the queued body is `---REPORT---` and is not shown as mail text.

The app is only the producer. `enqueuePlatformNotice` inserts the row and returns. It does not call Mailtrap. The worker is the only consumer. Every 5 seconds `deliverPoolNotices` claims due rows with `FOR UPDATE SKIP LOCKED` and sends them. Failures retry at 15s, 1m, 5m, 15m, 1h, then every 6h, with jitter.

This is a Postgres queue, not a separate broker. The same database already holds the certificate and the batch, and a broker would be another secret and another outbox. Polling every few seconds is enough for these emails.

Mailtrap settings belong on the worker only: `MAILTRAP_API_TOKEN`, `MAILTRAP_FROM_EMAIL` (`noreply@wecertify.tech`), `MAILTRAP_FROM_NAME`, `MAILTRAP_SANDBOX`, and `MAILTRAP_INBOX_ID`. `MAILTRAP_SANDBOX=true` posts to `https://sandbox.api.mailtrap.io/api/send/{MAILTRAP_INBOX_ID}` and Mailtrap keeps the message in that sandbox. The inbox id is the number in the sandbox URL. With the flag unset, the worker uses `https://send.api.mailtrap.io/api/send` and the message is delivered. Do not put Mailtrap variables on the Next.js app.

## Data

Schema changes go through Drizzle. Edit `src/db/schema.ts`, run `npm run db:generate -- --name=<change>`, review the SQL, and commit the migration with its snapshot. Apply with `npm run db:migrate` against the intended database. The journal in `drizzle/meta/_journal.json` is the order. Do not hand-edit applied history.

Important tables: `users`, `platform_access`, `certificates`, `events` (frozen `issued_design`), `registration_batches`, `templates`, `template_versions`, `workspace_drafts`, `google_credentials` (legacy browser Gmail tokens), `mail_batches`, `mail_batch_items`, `mail_batch_oauth_handoffs`, `platform_notices`.

The app connects as the database owner through the pooled `DATABASE_URL`. The worker is meant to use `WORKER_DATABASE_URL` for a `certify_worker` role on that same database, created from `worker/sql/create-worker-role.sql`. That role can read locked designs and update delivery state. It cannot read `google_credentials` or account secrets. Until that role exists, a local worker may use the same pooled URL. Do not invent a second database.

`google_credentials` is the legacy browser-send token store. It needs `GMAIL_TOKEN_ENCRYPTION_KEY` (64 hex). Background mail does not use that table.

## Artwork

R2 keys on the app exist to upload. The worker does not upload.

Issued artwork is either inline or an `https` URL. The worker fetches a URL only when it is exactly `R2_PUBLIC_BASE_URL`, uses `https`, has no user, password, query, or hash, and the path matches `designs/<id>/<hash>.png|jpg|webp`. That check is there so a tampered design cannot make the worker request some other host. `R2_PUBLIC_BASE_URL` is required for the check. The access key and secret are required only when the object is private: the worker then signs a GET. If `designs/` is public, omit the keys from `worker/.env` and the worker fetches the stored URL.

CORS on the bucket must allow the app origins to send `Content-Type` and `If-None-Match`. Template objects are create-only. Keep `designs/`. Expire abandoned `mail-staging/v2/` objects.

## Environment

App (`.env`, Vercel): Google client id and secret, `JWT_SECRET` (at least 32 characters in production), `ADMIN_EMAIL`, optional `AUTH_PASSWORD`, pooled `DATABASE_URL`, `NEXT_PUBLIC_APP_URL`, R2, `WECERTIFY_WORKER_API_KEY` when background mail or a worker route is on, `ENABLE_BACKGROUND_MAIL_WORKER`, `WORKER_URL` (origin only), optional `GMAIL_TOKEN_ENCRYPTION_KEY`. `AUTH_USERNAME` is unused. Do not add it back.

Worker (the process environment, `worker/.env` locally): `WORKER_DATABASE_URL`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `WECERTIFY_WORKER_API_KEY`, Mailtrap, `NEXT_PUBLIC_APP_URL`, `R2_PUBLIC_BASE_URL`, optional R2 read keys, `WORKER_PORT` (0 leaves the listener off), and the tuning variables above. The worker id is the host name, the pid, and a random suffix, unless `WORKER_ID` is set. `npm run dev` and `npm start` in `worker/` load `worker/.env`. The Docker image reads only the process environment. Worker TypeScript paths point shared imports at `worker/node_modules`, so the image compiles without installing the Next.js app. When a shared module needs another package the worker already depends on, add that path.

`worker/src/local-env.ts` fills only keys that are not already set, and it prefers `worker/.env` when the process is started from the repo root.

## Worker recovery

- `paused_auth`: the Gmail token expired, the process restarted, the handoff expired, or the issuer picked the wrong Google account. Reauthorize from the event. Do not resend accepted recipients.
- `unknown` on an item: the worker lost the Gmail response or crashed after submission started. Do not auto-retry. The issuer checks Gmail Sent, then marks it found or allows one send.
- Lease expiry (`WORKER_LEASE_SECONDS`, default 90) returns an interrupted render to the queue and leaves an interrupted Gmail attempt unconfirmed.
- Memory warnings at `WORKER_MEMORY_SOFT_LIMIT_MB` are a signal to lower concurrency or send PDF only. They are not an automatic stop.

## Verification commands

```bash
npm run lint
npm test
npm run build
npm --prefix worker run lint
npm --prefix worker test
```

`npm run db:check` and `npm run db:generate` must leave `drizzle/` clean. CI runs that diff.

Do not claim a UI change is done without exercising it. Sign-in is required for Studio. If you cannot sign in, say what you could not click.
