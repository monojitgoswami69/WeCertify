# WeCertify

WeCertify designs, issues, emails, and verifies certificates.

The Next.js app runs on Vercel. Neon stores accounts, issued certificates, and the mail queue. Cloudflare R2 stores artwork. A private worker renders certificate attachments and sends them through the issuer's Gmail account. Recipients check a link or QR code at `/verify/[id]`.

```bash
npm ci
npm run dev
```

Copy `.env.example` to `.env`. Do not commit `.env`, `worker/.env`, or `certificate-templates/test-recipients.csv`.

The worker is documented in [worker/README.md](worker/README.md). Agents working in this repository follow [AGENTS.md](AGENTS.md).

`npm run db:backup` writes a checksummed database snapshot. `npm run db:restore -- <snapshot-directory> --yes` restores into a **fresh, migrated database**; previously accepted or unconfirmed mail requires review before any resend. Back up R2 separately. `npm run db:check-artwork -- <manifest.json> <bucket-inventory.json>` checks the archive against a complete `list-objects-v2` inventory, without modifying the bucket. An optional third path writes the list of missing and unreferenced objects for review.
