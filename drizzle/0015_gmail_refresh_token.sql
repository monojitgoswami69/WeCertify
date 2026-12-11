ALTER TABLE "mail_batch_oauth_handoffs" ADD COLUMN "encrypted_refresh_token" text;
--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'certify_worker') THEN
    GRANT SELECT (encrypted_refresh_token), UPDATE (encrypted_refresh_token)
      ON public.mail_batch_oauth_handoffs TO certify_worker;
  END IF;
END $$;