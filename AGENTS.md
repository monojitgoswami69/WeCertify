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
- Before a push, run `npm run lint`, `npm test`, `npm run build`, and `docker build --target production -t wecertify-worker .`. Run `npm run test:e2e:local` for API changes, `npm run test:restore` for data changes and `npm run test:e2e:browser` for Studio changes. These start disposable fixtures. The standalone smoke script requires `--disposable-target`. For worker queue behavior run `./python-worker/run-lab.sh --run heavy,heavy --count 5` with the disposable database in `worker/README.md`.
- Do not print or commit secrets. `.env`, `worker/.env`, and `certificate-templates/test-recipients.csv` are local only. `test-recipients.csv` contains real email addresses.
- Server env for the app is validated in `src/lib/env.ts`. Do not read `process.env` ad hoc in app server code. The worker validates its own env in `python-worker/settings.py`.
- This repo began as one snapshot of the background-mail line. Older production history lives in `certify-v2`, not here. Do not treat that history as this git log.

## Dependencies and code health

- Prefer the latest release of a dependency, but only after it has been published for at least 4 days. Skip a version younger than that. Do not stay on an older release once a qualifying latest release exists, unless that release fails the build or tests. `jspdf@4.2.1` allows `dompurify@^3.3.1`. The lockfiles pin `3.5.1`, which is what clears `npm audit --omit=dev --audit-level=high`.
- Write the smallest change that solves the task. Match the surrounding style. Do not add narrating comments.
- Delete dead code, unused exports, and files your change makes obsolete. Do not leave a second path "just in case" after the product decision has moved.
- Do not add dependencies, abstractions, or error handling for cases the code does not have.

## UI

Use shared radius tokens for controls, `ui-popover` for dropdowns, and `ui-overlay` / `ui-dialog` for modal surfaces. `src/components/ui/Presence.tsx` retains closing content briefly with `inert` and skips the delay for reduced motion. Use `useConfirmation` for actions requiring confirmation. Cancel is the default, and closing the dialog or leaving the event must not perform the action. Present validation errors inline. Keep certificate artwork and exported geometry unchanged.

Keep focus cues inside controls or under links. Fields darken their existing border on focus. Avoid outer focus rings and preserve system focus indicators in forced colors.

Open, editorial layouts. Typography, whitespace, and alignment carry the hierarchy.

- Do not add cards, floating boxes, bordered content rectangles, gray inset panels, or pill badges unless the control is a real modal or a data table.
- Do not restate a heading with a status chip.
- Separate sections with hairlines (`border-b border-stone-200/60`, `divide-y`) or columns, not nested boxes.
- The Studio sidebar already has segmented controls and form fields. Match those. Do not invent a new chrome language.

## Next.js 16

Read `node_modules/next/dist/docs/` before using a Next API. This tree is Next.js 16.

- Middleware is `src/proxy.ts`. It attaches a per-request script nonce and `x-request-id`.
- Pages matched by that nonce policy must render per request. Use `await connection()` from `next/server` when a matched route has no other dynamic server work. The homepage and legal pages can stay static.
- Use `connection()` for nonce-rendered pages. API requests receive a request ID without replacing the route's cache policy.
- `npm run lint` is `next typegen && tsc --noEmit`. It is the app typecheck, not ESLint.

## Product

WeCertify lets an approved organizer design a certificate, issue it to a roster, email it, and let the recipient verify it.

Vercel runs the Next.js app. Neon Postgres stores accounts, events, issued certificates, and queues. Cloudflare R2 stores artwork. A separate worker process (`python-worker/`) claims mail jobs, renders PNG and PDF with Pillow and a bounded PDF writer, and sends them through the issuer's own Gmail account. The root `Dockerfile` builds that process, and any host can run it. The root `Procfile` is only for a host that reads one. Mailtrap sends platform notices to the issuer, including the recipient-level text report on batch completion. Certificate files never go through Mailtrap.

An issued design and its recipient fields are frozen. Later edits to a template, a font, or the issuer's profile do not rewrite an issued certificate. Regeneration uses the locked row.

## Accounts and access

Sign-in is Google, plus a password path only for `ADMIN_EMAIL`. Better Auth stores the browser session in Postgres (`session`, `account`, `verification`) and keeps `users.id` as a UUID. The first verified Google login binds the stable provider subject to the account; reusing its mailbox with a different subject cannot open it. Sign-in returns the profile and an HttpOnly `certify_session` cookie. Logout waits for server confirmation, deletes the account's Better Auth sessions, and bumps `users.sessions_valid_after`. A change of account cancels account-bound requests, clears private state and remounts Studio.

Cookie mutations require `X-Certify-Request: 1`. The bound Google OAuth redirect for Gmail sending is a separate flow and does not use the login session tables. Browser workspace requests also send `X-Certify-Account` so a stale tab cannot save under a different signed-in identity.

`platform_access` is the allowlist. Roles are `user`, `admin`, and `super_admin`. `ADMIN_EMAIL` is the super admin. Other people cannot sign in until an admin grants the address, and they cannot issue until issuance is turned on. Admin analytics are aggregates only. Do not add recipient PII to admin views.

On an empty migrated database the configured super admin can sign in without a previous grant. Issuance is off until explicitly enabled, including for the super admin.

## Routes

Pages: `/` (rewritten to `public/home.html`), `/login`, `/editor` (Canvas Studio), `/dashboard`, `/admin`, `/verify/[id]`, `/mail-batches/callback`, `/track/[batchId]`, `/privacy`, `/terms`.

Issuance writes `events`, `certificates`, and a frozen design. The public id is a UUID. Verification looks the certificate up by the SHA-256 of that id. Identity for a roster row is a fingerprint of event, email, and name. Duplicate registration uses `ON CONFLICT DO NOTHING` on `(user_id, record_fingerprint)`.

Public verification must keep working for certificates that were already issued. Do not change an issued id, and do not take down an old link because new validation is stricter.

Only an explicitly mapped roster column or recognized person-name column supplies the public recipient name. Draft writes are serialized with a server revision per organizer; discard leaves a revision tombstone. Studio records the issuance event ID before registration and offers the existing event on recovery. Dashboard and Studio show active background mail queues in a bell dropdown beside the profile. The badge counts all nonterminal queues, including paused batches. The Dashboard event list uses “Add New Certificates” as its only Studio shortcut. Dashboard lists use pages of 100; complete CSV exports and the legacy full-roster API stream bounded database pages. The event mail queue and recipients use distinct event-scoped React keys. Raw fields are loaded for individual actions or explicit bulk operations. Duplicating a reusable template creates a new row and version atomically.

## Rendering

Canvas Studio, browser export, the browser mail path, the public verify preview, and the worker do not each invent a layout.

- `src/lib/certificate-paint.ts` (`paintCertificate`) draws artwork, overlays, QR codes, and text in one order.
- `src/lib/certificate-text.ts` fits text into the box and draws it. Sizes are in template pixels. The fitter uses `measureText` and stops its binary search when the remaining interval is at most 0.25 px.
- `src/lib/qr-renderer.ts` builds the QR matrix with the `qrcode` package and draws it as vectors.
- `src/lib/export-scale.ts` upscales only QR designs, to a maximum long edge of 2,400 px or 3×, whichever comes first. The 24-megapixel export budget applies to all designs. PDF page dimensions retain aspect ratio within the 14,400 pt per-edge limit in both engines. QR-only layouts can be issued, downloaded and mailed. New QR zones include four modules of quiet space; old placements retain their geometry.
- The Studio canvas (`src/components/canvas/canvas-renderer.ts`) adds selection chrome and a sample QR. It is not the issued file.
- The verify page preview caps the long edge at 1,400 px and encodes WebP. It is not the emailed file.

The browser uses the host canvas. The Python worker independently implements the frozen layout with Pillow and qrcode. Keep its geometry, QR payload and font selection aligned with the browser. Check representative designs since pixels and line metrics may differ. Regenerate the five allowlisted QR rasters with `node scripts/build-worker-emblems.mjs` when their Studio SVG definitions change.

Text boxes store optional `fontWeight` (100–900, missing means 400), `italic`, and `underline`. Missing fields keep old certificates regular, roman, and not underlined. The weight menu lists only weights in the font catalog. Italic is enabled only when that weight has an italic cut. Underline is drawn in both text implementations, so every family can use it. Both the browser and the worker must load that exact face. Do not fake bold or italic by skewing the regular face. Pillow loads individual font files for each face.

At issuance, `src/lib/issued-fonts.ts` requests the full font with `User-Agent: WeCertify-Worker/1.0` and pins each used named face’s Google asset URL and SHA-256 in `issued_design.fontAssets`. Browsers and Pillow verify the bytes before drawing. The worker releases the font bytes with the batch. Generic families are intentional host faces. Older issued designs use named face lookup without a digest. A missing named font blocks the file, not verification. Studio rasterizes custom QR logo uploads before freezing them; historic unsupported worker artwork fails rather than silently disappearing. After issuing, Studio reloads artwork, layout and recipient rows from the locked event for ZIP and browser mail.

Browser PDF is jsPDF. The worker writes its own PDF and sets the page to template pixels × 4/3 so the page box matches Studio. The image inside is still a different encoding.

The static homepage loads only first-party CSS and fonts under its route-specific content security policy. The homepage and app share public/brand.css, licensed Space Grotesk for interface text and Jersey 10 for page titles, and original pixel illustrations in public/art. Keep these UI faces separate from certificate font selection and rendering. The font menu catalog is checked in; `npm run fonts:update` rebuilds the catalog from a pinned revision. Large browser ZIPs stream to disk where supported, or download in numbered parts with a 64 MiB accumulation target. On narrow screens, Studio switches between the sidebar and the canvas. Text and QR placement have keyboard-accessible controls.

Regenerate the 10 light pixel-brick backgrounds and manifest in `public/starter-templates/` with `node scripts/build-starter-templates.mjs`. Selecting a design applies it directly in Studio. Only the artwork is rasterized. `src/lib/starter-templates.ts` supplies editable title, introduction, roster Name, event and verification QR layers. Sample values stay in the gallery. Event text follows the roster and Studio event name until independently edited. Existing issued designs use frozen artwork.

Template uploads are capped at 10 MB (`MAX_TEMPLATE_BYTES`). Background rendering refuses artwork over its pixel budget. Overlays share an 8 megapixel budget.

## Two ways to email a certificate

Browser delivery is `POST /api/send-email-v2`. The browser renders the files and the server submits them to Gmail. Closing the tab stops the remaining queue. The issuer resumes from the issued event. Gmail acceptance and inbox delivery are different. If a response is lost after submission may have happened, the row becomes unconfirmed and is not auto-retried. The issuer checks Gmail Sent, then confirms or allows a resend. An uncertain resend keeps any earlier acceptance and does not put that recipient back on the bulk retry list.

Background delivery is off until `ENABLE_BACKGROUND_MAIL_WORKER=true` and `WECERTIFY_WORKER_API_KEY` is a valid 64-hex key, with Google client credentials and `DATABASE_URL` set. The app creates `mail_batches` and `mail_batch_items`. One batch per event can be active. The worker claims the batch, renders from the locked design, and uploads through Gmail. Python stages MIME in an anonymous temporary file. The Gmail API sends it. The access token stays in worker memory and is never written to Postgres.

Google consent uses offline PKCE. `mail_batches.authorization_id` identifies the current attempt. The app reserves the callback, exchanges the short-lived code, checks the mailbox and scope, then locks and rechecks the batch before publishing the encrypted refresh grant and `queued` state together. A superseded or cancelled attempt cannot publish. Encryption binds handoff, user, batch and kind. Use matching optional `WECERTIFY_HANDOFF_KEY` on both processes; the worker API key remains the compatibility default. During rotation set `WECERTIFY_PREVIOUS_HANDOFF_KEY` to the prior encryption key on both sides for the seven-day grant lifetime. Access tokens are never persisted for background mail. The worker serializes refresh, records rotated grants, retries temporary provider outages and requests new consent for unusable grants. Empty or terminal work never requires another send.

The Postgres claim lock admits one running or cancelling batch globally. Due queued jobs are claimed oldest first without preemption. One canvas draws recipients serially, restoring its drawing regions before reuse. The coordinator overlaps up to four uploads from separate anonymous files and drains them before finalization. The worker locks platform_access for each reservation, enforces the lower of 55 and the configured sender rate per rolling minute, paces reservations and checks the per-second burst policy. Local pacing waits in place up to 45 seconds and defers longer waits. Definitive temporary Gmail refusals defer using Retry-After or exponential backoff; dailyLimitExceeded falls back to 24 hours. Exhausted attempts pause for manual action. Uncertain submissions remain unconfirmed. Sizing coalesces identical calls and caches up to 128 measurements keyed by user and frozen event. Patch mode restores only the original rectangles for text and QR on a reusable image, falling back to a full background when those regions cover a page. Sizing runs exclusively and returns a typed busy 503 when reserved. Enqueue can proceed on that specific response. Check the 24 MiB attachment limit again before upload.

The coordinator reuses a thread-local Neon connection with a separate transaction per queue operation. Uploads and heartbeats use independent connections. The rolling reservation cap and burst checks still apply. Lower sender limits keep their full spacing.

MIME staging writes blocks of 76-character CRLF lines to a buffered temporary file. For RGB PNGs over 6 MiB through 12 MiB with the top quarter free of drawing regions, the renderer can reuse compressed rows above the first drawing region within a batch. The first image uses Pillow. The cache contains only immutable artwork and the compressor state. The worker falls back to Pillow on excessive size growth, crossing the PDF encoding threshold or exceeding the attachment budget. Do not share this cache between batches.

Sustained send rate is about 55 certificates a minute. That is the app's Gmail cap (`DEFAULT_MAILS_PER_MINUTE`). A short batch can look faster because it never fills the minute. Per-account limits live on `platform_access` and are enforced in Postgres. Definitive temporary Gmail quota refusals defer automatically until the retry time. Exhausted attempts pause for manual action. Unconfirmed sends stay out of automatic retry.

`POST /api/events/{id}/mail-format` asks the worker which of `both`, `either`, `pdf-only`, `png-only`, or `none` fits in 24 MB. The background panel uses that result. The email sidebar's PDF and PNG switches do not. The worker listens on PORT, then WORKER_PORT, default 8081. Set WORKER_URL to the HTTPS origin only once the authenticated /internal/mail-format route is available. Polling is every 2.5 seconds, leases last 60 seconds, heartbeat runs every 20 seconds and maintenance every 30 seconds. WORKER_POLL_INTERVAL_MS, WORKER_LEASE_SECONDS, WORKER_HEARTBEAT_SECONDS and WORKER_ID override defaults. WORKER_SEND_CONCURRENCY selects 1–4 uploads (default 4). WORKER_MEMORY_SOFT_LIMIT_MB defaults to 420. The logged and persisted peak represents the Linux process high-water RSS across batches. PORT or WORKER_PORT set to 0 disables the listener.

Normal Gmail access-token expiry refreshes automatically. After an interrupted worker lease, queued work that needs new consent becomes `paused_auth`. Completed recipients are not sent again.

## Platform notices

Access granted, issuance on or off, access removed, batch queued, batch started, and batch completed are rows in `platform_notices`.

Access granted and issuance enabled include the sign-in URL. Queued and started notices include the estimated start, the estimated completion, and a link to `/track/{batchId}`. That page opens a WebSocket on the worker at `/track/{batchId}` and shows the same counts as the certificate console. `connect-src` includes `WORKER_URL` and its `ws:` or `wss:` form, because the browser would otherwise refuse the socket. The worker pushes a snapshot once a second until the batch is completed, failed, or cancelled. The completion notice includes that summary and attaches `batch-report.txt` with one line per recipient. The report marker in the queued body is `---REPORT---` and is not shown as mail text.

`drizzle/0016_delivery_integrity.sql` installs transaction triggers for account and batch notices. Explicit access edits set a transaction-local notice origin. Batch transitions produce notices, including completion during lease recovery, and erase terminal grants in the same transaction. The worker consumes due rows with `FOR UPDATE SKIP LOCKED`; delivery is at least once across a provider acknowledgement and a crash. Sent notice bodies, including the roster report, are cleared on acceptance. Failures retry at 15s, 1m, 5m, 15m, 1h, then every 6h. Restored pending notices are `held`.

Tracking pages require the issuing account for a five-minute socket ticket. Browsers renew tickets on reconnect. One query cycle serves all active viewers of each batch; the terminal frame stays on screen after the connection closes. Set `WORKER_PUBLIC_URL` if its public WSS origin differs from `WORKER_URL`. Non-loopback origins require HTTPS. Worker `GET /health` is process liveness; bearer-authenticated `GET /internal/health` reports DB/queue and notice readiness without recipient data.

This is a Postgres queue, not a separate broker. The same database already holds the certificate and the batch, and a broker would be another secret and another outbox. Polling every few seconds is enough for these emails.

Mailtrap settings belong on the worker only: `MAILTRAP_API_TOKEN`, `MAILTRAP_FROM_EMAIL` (`noreply@wecertify.tech`), `MAILTRAP_FROM_NAME`, `MAILTRAP_SANDBOX`, and `MAILTRAP_INBOX_ID`. `MAILTRAP_SANDBOX=true` posts to `https://sandbox.api.mailtrap.io/api/send/{MAILTRAP_INBOX_ID}` and Mailtrap keeps the message in that sandbox. The inbox id is the number in the sandbox URL. With the flag unset, the worker uses `https://send.api.mailtrap.io/api/send` and the message is delivered. Do not put Mailtrap variables on the Next.js app.

## Data

Schema changes go through Drizzle. Edit `src/db/schema.ts`, run `npm run db:generate -- --name=<change>`, review the SQL, and commit the migration with its snapshot. Apply with `npm run db:migrate` against the intended database. The journal in `drizzle/meta/_journal.json` is the order. Do not hand-edit applied history.

Important tables: `users`, `session`, `account`, `verification`, `platform_access`, `certificates`, `events` (frozen `issued_design`), `registration_batches`, `templates`, `template_versions`, `workspace_drafts`, `google_credentials` (legacy browser Gmail tokens), `mail_batches`, `mail_batch_items`, `mail_batch_oauth_handoffs`, `platform_notices`, `moderation_audit`, `request_windows`.

Offboard through the allowlist. Deleting an organizer’s database user cascades to issued records and is not an offboarding procedure. Before restoring dispatch, reconcile access removals and mail accepted after the snapshot time. An expired issued record remains `status: 'valid', expired: true` in the API; static files do not have a public verification record.

The app connects as the database owner through the pooled `DATABASE_URL`. The worker is meant to use `WORKER_DATABASE_URL` for a `certify_worker` role on that same database, created from `worker/sql/create-worker-role.sql`. That role can read locked designs and update delivery state. It cannot read `google_credentials` or account secrets. Use a separate LOGIN inheriting this role with a TLS connection. Keep owner credentials off the dyno. Do not invent a second database.

`google_credentials` is the legacy browser-send token store. Browser sending requires a Google client ID, its secret and a stable server-only `GMAIL_TOKEN_ENCRYPTION_KEY` (64 hex). `GET /api/auth/google/tokens` reports `configured` separately from `account`. Studio and Dashboard offer consent only after a successful configured check with no grant. Studio displays authorization errors beside the sender. Background mail does not use that table.

Logical backups stream checksummed NDJSON over a PostgreSQL cursor. They include mail history, prior acceptance, moderation and notices, exclude credentials and ephemeral request limits, and list referenced R2 keys. Restore into a fresh migrated target only. Restore also accepts legacy JSON archives, invalidates old sessions, preserves UUIDs, holds queued notices and keeps potentially sent recipients out of automatic retry. `npm run db:check-artwork` compares an archive to a complete bucket inventory. Production recovery also needs a tested Neon point-in-time restore and matching R2 retention.

Migration 0017 records actual access, issuance, quota, visibility and revocation changes with an actor ID, subject digest and old/new settings. An issuer can withhold a public name and download without changing the UUID, printed fields or registry status. One registration request commits its event, new certificates and audit row together. A larger roster can span several requests using the same event ID. Password sign-in, registration and upload authorization use shared Postgres admission counters. Expired handoffs are scrubbed in bounded batches; handoff metadata and accepted notice rows expire after 30 days.

## Artwork

R2 keys on the app exist to upload. The worker does not upload.

Issued artwork is either inline or an `https` URL. The worker fetches a URL only when it is exactly `R2_PUBLIC_BASE_URL`, uses `https`, has no user, password, query, or hash, and the path matches `designs/<id>/<hash>.png|jpg|webp`. That check is there so a tampered design cannot make the worker request some other host. `R2_PUBLIC_BASE_URL` is required for the check. The access key and secret are required only when the object is private: the worker then signs a GET. If `designs/` is public, omit the keys from `worker/.env` and the worker fetches the stored URL.

CORS on the bucket must allow the app origins to send `Content-Type` and `If-None-Match`. Template objects are create-only. Keep `designs/`. Expire abandoned `mail-staging/v2/` objects.

`R2_PRIVATE_READS=true` serves browser artwork through the application with signed upstream reads. `R2_PREVIOUS_PUBLIC_BASE_URL` may name a historic public base for objects still present under the same bucket keys. Optional blank environment entries are treated as absent. The Google web client ID is passed from the server to sign-in and Gmail controls; if both names are set they must match.

## Environment

App (`.env`, Vercel): Google client id and secret, `JWT_SECRET` (at least 32 characters in production), optional `BETTER_AUTH_SECRET`, `ADMIN_EMAIL`, optional `AUTH_PASSWORD`, pooled `DATABASE_URL`, `NEXT_PUBLIC_APP_URL`, R2, `WECERTIFY_WORKER_API_KEY` when background mail or a worker route is on, `ENABLE_BACKGROUND_MAIL_WORKER`, `WORKER_URL` (origin only), optional `GMAIL_TOKEN_ENCRYPTION_KEY`. `AUTH_USERNAME` is unused. Do not add it back.

Worker configuration is injected via the environment. See worker/.env.example and worker/README.md. The production Docker target runs a single Python web process on Heroku Basic. WORKER_MODE=paused and ENABLE_LIVE_MAIL=false disable all dispatch and maintenance. Only enable both live mode and the true flag with explicit approval. Configure WORKER_DATABASE_URL, matching WECERTIFY_WORKER_API_KEY and handoff keys, Google client credentials, R2_PUBLIC_BASE_URL, optional private R2 read credentials and Mailtrap. Mailtrap sandbox alone never blocks Gmail.

Heroku app `wecertify-mail-worker` is a paused deployment on one Basic web dyno connected to the separate `wecertify-python-worker-test` Neon project. The pooled login `wecertify_heroku` inherits `certify_worker`. The test API key is independent of the app and mail provider credentials are absent. The public and authenticated health checks are available. Never enable live dispatch against the test database. For a future cutover, verify the app and worker are using the same intended database, keys and assets before enabling dispatch.

The retired Node worker source, manifests, build output and tooling are gone. Only the Python worker runs background jobs. Keep worker/ for the shared SQL grants, environment template, private local environment and runbook. The Next.js app remains a Node application.

## Python worker tests

Run ./python-worker/run-lab.sh for disposable Compose tests under 512 MiB with zero swap and one CPU. The harness resets disposable data and mocks OAuth, storage, notices and mail. The separate Docker probe target uses Unix-socket PostgreSQL and loopback delivery on the same dyno. Use only on an isolated instance without production secrets. Never connect either fixture to shared data. See python-worker/README.md for experiments and limitations.

## Worker recovery

- `paused_auth`: the saved Gmail grant is unusable, lease recovery interrupted queued work, or the issuer selected the wrong Google account. Reauthorize from the event.
- `unknown` on an item: the worker lost the Gmail response or crashed after submission started. Do not auto-retry. The issuer checks Gmail Sent, then marks it found or allows one send.
- Lease expiry (60 seconds) returns an interrupted render to the queue and leaves an interrupted Gmail attempt unconfirmed.
- Monitor Heroku total memory, swap, R14 and R15 alongside Python peak RSS.

## Verification commands

```bash
npm run lint
npm test
npm run build
docker build --target production -t wecertify-worker .
./python-worker/run-lab.sh --run heavy,heavy --count 5
npm run test:e2e:local
npm run test:restore
npm run test:e2e:browser
```

`npm run db:check` and `npm run db:generate` must leave `drizzle/` clean. CI runs that diff.

Do not claim a UI change is done without exercising it. Sign-in is required for Studio. If you cannot sign in, say what you could not click.

<!-- BEGIN:nextjs-agent-upgrade -->

## Next.js upgrade reminders

Upgrade reminders emitted by this project's installed Next.js CLI during `next dev` or `next build` are part of the `experimental.agentUpgrade` workflow. Follow these reminders' instructions while respecting user instructions declining upgrades.

<!-- END:nextjs-agent-upgrade -->
