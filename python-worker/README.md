# Python worker validation

See [the worker runbook](../worker/README.md) for deployment. This directory also contains the isolated test harness.

## Run

From the repository root with Docker Compose and Linux cgroup v2 available, run the suite or one case.

```sh
./python-worker/run-lab.sh
./python-worker/run-lab.sh --run heavy,heavy --count 25 --mode full --rounds 2
./python-worker/run-lab.sh --run overlay,overlay --count 8 --mode patch
```

The script builds the images, starts an internal-only network, a tmpfs PostgreSQL 17 instance and a mock HTTP receiver, exercises integration tests, runs the selected cases and tears down the project. The build needs access to package registries. No runtime ports are published. Use only the disposable Compose project. The fixture truncates its synthetic data on each seed. The lab never reads an application .env. Images use a fixed test-only key. The worker connects as a member of certify_worker. The separate fixture installs this repository's migrations and worker grants. The mock performs all owner operations.

The default suite includes two independent issuers. A comma-separated list selects one or two batches. Count applies to each batch. Each case uses a fresh container. Rounds use the same Python interpreter and memory cgroup, with fresh batch threads, HTTP listener and seeded records per round. The worker verifies the memory and swap limits before processing. The server can also run its polling loop without --run.

## What runs

- Two batch threads share one Python process limited to one CPU. Initial image decoding and overlay composition take turns to bound startup memory. Once loaded, each batch has an independent drawing image and renders one recipient at a time while up to four uploads overlap. The shared PostgreSQL sender limit applies in the lab too. The test requires overlapping batch timestamps and overlapping render calls for two issuers. It does not imply two CPU cores.
- The queue uses Postgres transactions, claim locking, expiring leases, heartbeats, per-sender rate reservations, dispatch attempt IDs and acknowledgement tracking. Recovery returns an interrupted render to the queue, pauses outstanding work for reauthorization and leaves interrupted submissions unconfirmed.
- The worker decrypts synthetic refresh grants, requests short-lived mock access tokens, merges roster values, renders PNG and PDF, streams MIME into an anonymous temporary file, then uploads it locally. The mock checks the issuer, destination, personalized subject, attachment sizes, page dimensions, presence of name ink and recipient-specific QR in the PNG and rasterized PDF. Its CPU and memory are outside the worker cgroup. Notices and completion reports go only to the local sink.
- The worker serves health, authenticated mail sizing and signed WebSocket progress on its internal interface. A busy sizing request returns 503. Integration tests cover the endpoints, handoff binding, stale target rejection, lease recovery, cancellation, external endpoint refusal and restoration after changing a long name to a short one.
- Full mode keeps a decoded background plus one output image per batch. Patch mode saves the original rectangles under the QR and text and draws on one image. When those rectangles cost at least one page it uses full mode. Both modes encode a complete PNG per recipient. Neither caches compressed strips. Lossless opaque PDFs reuse PNG image data. The RGBA PDF path separates transparency in bounded rows. Images above the 6 MiB PNG threshold use JPEG for PDF.

## Reading results

The final JSON line of each round includes cgroup memory.peak and memory.current in MiB, process high-water RSS, OOM kills, overlap, validation and outcome counts. The cgroup high water is cumulative across rounds. Process RSS includes some shared pages accounted elsewhere by Linux. The cgroup peak is the relevant metric for the enforced Docker limit. A nonzero script exit means a scenario failed. A mock acceptance records a received request even if its response was intentionally dropped.

All fixtures are 4000 × 4000 pixels. Flat uses a small compressed, solid background. Heavy adds a high-entropy region, yielding roughly 9.78 MiB of source data per issuer. Overlay adds a 4000 × 2000 RGBA image drawn into a 2400 × 1200 region. Recipients alternate long and short names. Each gets both file formats.

## Limits

These measurements use synthetic inputs and an isolated HTTP receiver. They exclude live Google authorization, R2 downloads, Gmail quotas and Mailtrap. Pillow uses DejaVu for generic faces and implements its own text and QR drawing. Check representative issued designs before turning on live mail. The recorded comparison predates the production integration, four-slot uploads and sender pacing. The default render mode is now patch. Select --mode full to reproduce full redraws.

## Results on the local Linux ARM64 Docker engine

The [measurements](measurements.csv) cover the default suite and three additional scenarios. Inline stores each heavy PNG as base64 in the event JSON. Each pair uses two issuers. Peaks below are the maximum cgroup readings across the indicated rounds. Comparisons measure the same architecture with different restoration policies. Elapsed times include a separate receiver doing validation and are unsuitable for predicting throughput. Some independent experiments ran at the same time in separate Compose projects.

| Scenario | Rounds × recipients per issuer | Full redraw peak MiB | Patch peak MiB |
|---|---|---:|---:|
| One heavy | 1 × 20 | 215.0 | — |
| One heavy with overlay | 1 × 8 | 215.8 | — |
| Two flat | 1 × 10 | 309.9 | — |
| Two heavy | 2 × 25 | 394.6 | 277.0 |
| Two heavy with overlays | 1 × 8 | 381.7 | 274.2 |
| Two inline | 1 × 6 | 410.1 | 304.4 |
| Two heavy with overlays, repeated | 8 × 4 | — | 292.5 |

Two more runs injected a 429 and an acknowledgement loss. Across 384 synthetic recipients, the mock validated 385 PNG/PDF pairs. One deliberate rejection led to a single retry. The mock accepted 384 unique messages, including one where the response was deliberately lost. The worker recorded 383 confirmed and one unknown. There were zero duplicate acceptances, validation errors or OOM kills. All six integration tests passed.

An earlier experiment allowed both decoders to allocate at once. With an overlay, patch mode peaked at 407.6 MiB. Final runs serialize initial decoding, avoid redundant RGB copies, and limit the amount of saved patch data. The table reports the revised implementation only. The tests establish feasibility for these fixtures, not a guaranteed bound on all designs. Use a single active batch for designs with unmeasured memory demands until production admission control and fidelity tests are in place.

Additional scenarios beyond the default suite can be run individually.

```sh
./python-worker/run-lab.sh --run overlay --count 8
./python-worker/run-lab.sh --run overlay,overlay --mode patch --count 4 --rounds 8
./python-worker/run-lab.sh --run inline,inline --count 6 --mode full
./python-worker/run-lab.sh --run inline,inline --count 6 --mode patch
```
