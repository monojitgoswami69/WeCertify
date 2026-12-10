# Handoff prompt for the next WeCertify session

You are taking over WeCertify in `/Users/monojitgoswami/projects/WeCertify`. The GitHub remote is `git@github.com:monojitgoswami69/WeCertify.git`. This repository is a single snapshot commit. It has no history from the old `certify-v2` repo. The old `main` branch was left intact. The old `codex/background-mail-staging` branch was removed locally and from `github.com/monojitgoswami69/certify-v2` after this snapshot was pushed.

`.env` was copied onto this machine only. It is gitignored. Do not commit it, `worker/.env`, or `certificate-templates/test-recipients.csv` (that file contains real email addresses and was left out of the snapshot).

## What this product is

WeCertify designs, issues, emails, and verifies certificates. Vercel runs the web app, Neon stores issued records and delivery status, and Cloudflare R2 holds artwork. Issued designs and recipient fields are locked so a certificate can be regenerated. Recipients verify a link or QR at `/verify/[id]`.

Certificate email is sent through the issuer's own Gmail account. Mailtrap is only for platform notices to the issuer (access changes and batch status). Do not send certificates through Mailtrap.

## How to work

- Read `AGENTS.md` before Next.js work. This is Next.js 16: middleware is `src/proxy.ts`, and matched pages need a per-request nonce.
- Never `git push` without an explicit yes in the current conversation. `main` on this new repo is the branch that was just published.
- Do not print or commit secrets. Server env goes through `src/lib/env.ts`.
- UI is open and editorial. No extra cards, boxes, or status pills.
- Schema changes go through Drizzle. Apply `drizzle/0014_queue_platform_notices.sql` to Neon before relying on platform notices. The worker role needs the grants in that file and in `worker/sql/create-worker-role.sql`.

## Mail delivery

Production on the old `main` (`35a8d70`) still sends from the browser. This snapshot is the background-worker line plus the work that was uncommitted on `codex/background-mail-staging`.

The Heroku worker claims `mail_batches` from Postgres, renders PNG and PDF with Skia from the locked design, and uploads to Gmail. The Gmail token stays in memory. One batch renders at a time, enforced by a Postgres advisory lock, because two max-size templates in one 512 MB process were OOM-killed. Four send slots inside one batch stayed under that cap. Sustained send rate is about 55 certificates a minute, which is the app's Gmail cap. A 50-person burst can look faster because it never fills that minute.

Upscale only when the design has a QR code, and only enough to reach a 2,400 pixel long edge. No QR means draw at the uploaded size. A noisy image under 2,400 pixels was scaled to 3480 and the new PNG was 33 MB, which is why the 24 MB attachment check exists.

`POST /api/events/{id}/mail-format` asks the worker (`POST /internal/mail-format`, shared handoff key) which of `both`, `either`, `pdf-only`, `png-only`, or `none` fits in 24 MB. The background panel uses that. The email sidebar PDF and PNG switches do not yet. Set `WORKER_SIZE_PORT` on the worker and `WORKER_SIZE_URL` on the app or that route returns 503 and enqueue skips the check.

## Platform notices

Access grants, issuance on or off, access removal, batch queued, and batch started are stored in `platform_notices` and retried until Mailtrap accepts them (15s, 1m, 5m, 15m, 1h, then every 6h, with jitter). The worker polls this queue every 5 seconds. Set `MAILTRAP_API_TOKEN`, `MAILTRAP_FROM_EMAIL`, and for sandbox also `MAILTRAP_SANDBOX=true` plus `MAILTRAP_INBOX_ID`, on both the app and the worker. Sandbox does not deliver to real inboxes.

## Do not assume

- Closing the old repo is fine. Work continues in `/Users/monojitgoswami/projects/WeCertify`.
- Template upload max is 10 MB (`MAX_TEMPLATE_BYTES`).
- Nodemailer only builds the certificate MIME stream. Gmail API sends it.
