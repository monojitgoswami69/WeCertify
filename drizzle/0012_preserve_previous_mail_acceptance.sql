ALTER TABLE "certificates" ADD COLUMN "mail_prior_accepted" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
-- Older interrupted resends may still carry the prior Gmail message ID.
UPDATE "certificates" SET "mail_prior_accepted" = true
WHERE "mail_status" IN ('sending', 'unknown') AND "mail_gmail_id" IS NOT NULL;
