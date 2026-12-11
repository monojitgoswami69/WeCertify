CREATE TABLE "moderation_audit" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"actor_id" uuid NOT NULL,
	"action" text NOT NULL,
	"subject_hash" text NOT NULL,
	"before" jsonb,
	"after" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "request_windows" (
	"key" text PRIMARY KEY NOT NULL,
	"used" integer NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "certificates" ADD COLUMN "public_name_hidden" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX "request_windows_expiry_idx" ON "request_windows" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "mail_handoff_retention_idx" ON "mail_batch_oauth_handoffs" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "platform_notices_sent_idx" ON "platform_notices" USING btree ("sent_at") WHERE "platform_notices"."status"='sent';
--> statement-breakpoint
CREATE FUNCTION public.audit_account_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  actor uuid := nullif(current_setting('wecertify.actor_id',true),'')::uuid;
  previous jsonb;
  following jsonb;
BEGIN
  IF actor IS NULL THEN RETURN NULL; END IF;
  IF TG_OP <> 'INSERT' THEN
    previous := jsonb_build_object('role',OLD.role,'issuance',OLD.can_issue_certificates,'perMinute',OLD.mails_per_minute,'perSecond',OLD.mails_per_second);
  END IF;
  IF TG_OP <> 'DELETE' THEN
    following := jsonb_build_object('role',NEW.role,'issuance',NEW.can_issue_certificates,'perMinute',NEW.mails_per_minute,'perSecond',NEW.mails_per_second);
  END IF;
  IF previous IS DISTINCT FROM following THEN
    INSERT INTO public.moderation_audit(actor_id,action,subject_hash,"before","after")
      VALUES(actor,'platform_access',encode(sha256(convert_to(coalesce(NEW.email,OLD.email),'UTF8')),'hex'),previous,following);
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER audit_access AFTER INSERT OR UPDATE OF role,can_issue_certificates,mails_per_minute,mails_per_second OR DELETE ON public.platform_access
  FOR EACH ROW EXECUTE FUNCTION public.audit_account_change();
--> statement-breakpoint
CREATE FUNCTION public.audit_certificate_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO public.moderation_audit(actor_id,action,subject_hash,"before","after") VALUES(NEW.user_id,'certificate_visibility',NEW.token_hash,
    jsonb_build_object('status',OLD.status,'hidden',OLD.public_name_hidden),jsonb_build_object('status',NEW.status,'hidden',NEW.public_name_hidden));
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER audit_certificate AFTER UPDATE OF status,public_name_hidden ON public.certificates FOR EACH ROW
  WHEN (OLD.status IS DISTINCT FROM NEW.status OR OLD.public_name_hidden IS DISTINCT FROM NEW.public_name_hidden) EXECUTE FUNCTION public.audit_certificate_change();
--> statement-breakpoint
CREATE FUNCTION public.prune_delivery_metadata() RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  UPDATE public.mail_batch_oauth_handoffs SET encrypted_code=NULL,encrypted_verifier=NULL,encrypted_refresh_token=NULL
    WHERE id IN (SELECT id FROM public.mail_batch_oauth_handoffs WHERE expires_at<=now()
      AND (encrypted_code IS NOT NULL OR encrypted_verifier IS NOT NULL OR encrypted_refresh_token IS NOT NULL) ORDER BY expires_at LIMIT 512 FOR UPDATE SKIP LOCKED);
  DELETE FROM public.mail_batch_oauth_handoffs WHERE id IN (SELECT id FROM public.mail_batch_oauth_handoffs
    WHERE expires_at<now()-interval '30 days' ORDER BY expires_at LIMIT 512 FOR UPDATE SKIP LOCKED);
  DELETE FROM public.platform_notices WHERE id IN (SELECT id FROM public.platform_notices WHERE status='sent'
    AND sent_at<now()-interval '30 days' ORDER BY sent_at LIMIT 512 FOR UPDATE SKIP LOCKED);
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.prune_delivery_metadata() FROM PUBLIC;
--> statement-breakpoint
DO $$ BEGIN IF EXISTS (SELECT FROM pg_roles WHERE rolname='certify_worker') THEN
  GRANT EXECUTE ON FUNCTION public.prune_delivery_metadata() TO certify_worker;
END IF; END $$;
