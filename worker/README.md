# WeCertify mail worker

The root Dockerfile builds the Python 3.11 service from `python-worker/`. One Heroku Basic web dyno handles HTTP, WebSockets and one active batch. Keep the formation at one web dyno. A database advisory lock admits one running or cancelling lease globally. Due queued jobs are claimed oldest first without preemption. One canvas draws recipients serially and restores its drawing regions before reuse. Up to four uploads overlap from separate anonymous files. The coordinator waits for outstanding requests before pausing, cancelling or completing. The 60-second lease renews every 20 seconds. Idle polling runs every 2.5 seconds.

## Scheduling and resource limits

Postgres locks the sender’s platform_access row for each reservation. The worker uses the lower of 55 and the sender’s mails_per_minute, checks the one-second limit and paces attempts across the minute. Other sends from the same sender share those limits. Browser attempts consume the same rolling window. A quota reservation counts even if the subsequent submission fails. An uncertain submission must be reconciled in Gmail Sent.

Each coordinator reuses a thread-local Neon connection with a separate transaction per queue operation. Uploads and heartbeats use independent connections. Local pacing waits in place for up to 45 seconds and defers longer waits. The rolling reservation cap and burst checks still apply. Definitive temporary Gmail refusals defer using Retry-After or exponential backoff. dailyLimitExceeded falls back to 24 hours. Exhausted attempts pause for manual action. Uncertain submissions require reconciliation.

MIME staging writes blocks of 76-character CRLF lines to a buffered temporary file. For RGB PNGs over 6 MiB through 12 MiB with the top quarter free of drawing regions, the renderer can reuse compressed rows above the first drawing region within a batch. The first image uses Pillow. The cache contains only immutable artwork and the compressor state. The worker falls back to Pillow on excessive size growth, crossing the PDF encoding threshold or exceeding the attachment budget. Do not share this cache between batches.

WORKER_SEND_CONCURRENCY selects 1–4 uploads (default 4). WORKER_POLL_INTERVAL_MS, WORKER_HEARTBEAT_SECONDS and WORKER_LEASE_SECONDS configure the polling and lease defaults above. The heartbeat must be shorter than the lease. WORKER_MEMORY_SOFT_LIMIT_MB defaults to 420. The warning and batch peak reflect the Linux process high-water RSS for the process. Check Heroku runtime metrics for total memory and swap. Set WORKER_ID to override the generated worker name. PORT overrides WORKER_PORT and port 0 disables the HTTP listener.

## Deployment

Build from the repository root. The default production image contains neither lab fixtures nor PostgreSQL. Use Heroku Container Registry on Linux amd64, with provenance disabled and Docker media types. The image binds Heroku's PORT automatically. For a local liveness check run

```sh
docker build --target production -t wecertify-worker .
docker run --rm -p 127.0.0.1:8081:8081 --memory 512m --memory-swap 512m wecertify-worker
```

The default is WORKER_MODE=paused and ENABLE_LIVE_MAIL=false. This disables all queue, notice and maintenance polling. GET /health checks the process. With database and bearer key configured, GET /internal/health checks queue connectivity, POST /internal/mail-format measures a locked design, and /track/{batchId} uses a short-lived signed ticket. Keep secrets and tickets out of logs.

## Before enabling delivery

1. Confirm the app and worker use the same migrated Neon database. Apply worker/sql/create-worker-role.sql as owner on a fresh setup. Create a separate LOGIN inheriting certify_worker. Store only its pooled TLS URL as WORKER_DATABASE_URL. Prefer sslmode=verify-full. Never deploy the owner password. Check the login cannot read users or google_credentials.
2. Inject worker/.env.example settings via the environment. The API key and optional current and previous handoff keys must match the app. Use the same Google web client. Configure public R2 origin and only supply read-only signing keys for private objects. The worker does not load .env automatically.
3. Check Mailtrap settings. Sandbox affects platform notices only. Even with sandbox enabled, live certificate delivery goes to Gmail. Review all queued items and notices before activation. Confirm representative issued fonts, QR codes and assets render correctly.
4. Point the app's WORKER_URL at the HTTPS origin and check private readiness. Only with explicit approval for real mail set both WORKER_MODE=live and ENABLE_LIVE_MAIL=true and enable ENABLE_BACKGROUND_MAIL_WORKER on the app. To pause, restore both worker defaults. Review interrupted submissions in Gmail Sent before retrying unknown outcomes.

## Verification

Run `./python-worker/run-lab.sh --run heavy,heavy --count 5 --mode patch` from the root. The disposable Compose suite uses 512 MiB, zero swap, mock providers and the real migrations. See [lab details](../python-worker/README.md). Rebuild the bundled raster presets with `node scripts/build-worker-emblems.mjs` when the five Studio SVG emblems change.

The optional probe Docker target is only for isolated smoke tests with no production credentials. It starts a disposable Unix-socket PostgreSQL cluster and a loopback mail receiver in WORKER_MODE=probe. It runs two 50-recipient batches on each boot. Set paused mode before releasing the production image. Never point fixtures at shared databases.

### Historical measurements

On a single 512 MB Basic dyno the 100-recipient smoke test completed in 61.57 seconds. Python peak RSS was 344.2 MiB and Heroku's largest total sample was 397.53 MB including cache, with zero sampled swap. The receiver checked message metadata and attachment count. The Compose suite also decodes the PNG and PDF and validates QR content. These synthetic measurements exclude live provider latency and do not bound every possible design.

The subsequent Neon test used the released Python coordinator and a temporary loopback receiver on the same Basic dyno. Two issuers each submitted 50 certificates with 4000 × 4000 PNG sources of exactly 10 MiB, a verification QR, and both attachment formats. Randomized receiver waits after upload had a 2.088 s median and 2.320 s p95, based on a small text-message API sample. The stub acknowledged 100 unique messages in 81.71 s. Neon recorded 41 and 40 starts in each sender’s busiest rolling minute. The receiver saw two outstanding responses per sender, four overall. Process peak RSS was 299 MiB, the highest Heroku total sample was 328.55 MB and sampled swap was zero. These waits simulate provider latency. The run excludes real network uploads to Gmail, R2 and live OAuth.

After buffering MIME writes, reusing coordinator connections and caching immutable PNG rows, the same two batches of 50 reached 100 mock acknowledgements in 61.27 s. With the pacing adjustment, two batches of 75 reached 100 acknowledgements in 60.58 s. Neon recorded all 150 acceptances in 88.21 s with 150 unique IDs, one attempt each and 106 submissions in the busiest rolling minute (53 per issuer). At most three responses per batch were outstanding. The longer run peaked at 318.2 MiB process RSS, with 394.66 MB maximum sampled dyno memory and zero sampled swap. The shorter optimized run sampled 410.50 MB. The synthetic templates have a high-entropy top area above all text and QR regions. Designs with fields at the top or transparency can take longer because they use ordinary Pillow encoding.
