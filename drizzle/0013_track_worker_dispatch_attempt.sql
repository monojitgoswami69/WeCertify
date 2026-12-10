ALTER TABLE "mail_batch_items" ADD COLUMN "dispatch_attempt_id" uuid;
--> statement-breakpoint
-- Existing least-privilege worker logins inherit the new delivery fields.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'certify_worker') THEN
    GRANT SELECT (mail_prior_accepted), UPDATE (mail_prior_accepted) ON public.certificates TO certify_worker;
    GRANT UPDATE (dispatch_attempt_id) ON public.mail_batch_items TO certify_worker;
  END IF;
END $$;
