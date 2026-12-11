ALTER TABLE "platform_notices" DROP CONSTRAINT "platform_notices_status_check";--> statement-breakpoint
ALTER TABLE "mail_batches" ADD COLUMN "intent_hash" text;--> statement-breakpoint
ALTER TABLE "mail_batches" ADD COLUMN "authorization_id" uuid;--> statement-breakpoint
ALTER TABLE "mail_batches" ADD COLUMN "notice_origin" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "google_subject" text;--> statement-breakpoint
ALTER TABLE "workspace_drafts" ADD COLUMN "revision" uuid DEFAULT gen_random_uuid() NOT NULL;--> statement-breakpoint
CREATE INDEX "mail_batch_oauth_handoffs_expiring_idx" ON "mail_batch_oauth_handoffs" USING btree ("expires_at") WHERE "mail_batch_oauth_handoffs"."encrypted_verifier" is not null or "mail_batch_oauth_handoffs"."encrypted_code" is not null or "mail_batch_oauth_handoffs"."encrypted_refresh_token" is not null;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_google_subject_unique" UNIQUE("google_subject");--> statement-breakpoint
ALTER TABLE "platform_notices" ADD CONSTRAINT "platform_notices_status_check" CHECK ("platform_notices"."status" in ('queued', 'sent', 'held'));
--> statement-breakpoint
CREATE FUNCTION public.record_batch_transition() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  origin text := coalesce(NEW.notice_origin, 'https://wecertify.tech');
  subject_line text;
  message text;
  ahead bigint;
  wait_seconds numeric;
  rate integer;
  starts timestamptz;
  finishes timestamptz;
BEGIN
  IF NEW.status IN ('cancelled','completed','failed','cancelling','paused_auth') AND OLD.status IS DISTINCT FROM NEW.status THEN
    UPDATE public.mail_batch_oauth_handoffs SET encrypted_refresh_token=NULL, encrypted_code=NULL, encrypted_verifier=NULL, claimed_at=now()
      WHERE batch_id=NEW.id AND (encrypted_refresh_token IS NOT NULL OR encrypted_code IS NOT NULL OR encrypted_verifier IS NOT NULL);
  END IF;
  IF NEW.status='queued' AND OLD.status IN ('awaiting_auth','paused_auth','paused_rate_limit') THEN
    SELECT count(*), coalesce(sum(60.0 * remaining.n / greatest(1, least(p.mails_per_minute, 60*p.mails_per_second))),0)
      INTO ahead, wait_seconds FROM public.mail_batches b
      JOIN public.platform_access p ON p.email=b.sender_email
      CROSS JOIN LATERAL (SELECT count(*) n FROM public.mail_batch_items i WHERE i.batch_id=b.id AND i.status IN ('queued','rendering','sending')) remaining
      WHERE b.id<>NEW.id AND (b.status IN ('running','cancelling') OR (b.status='queued' AND (b.created_at,b.id)<(NEW.created_at,NEW.id)));
    starts := now() + wait_seconds * interval '1 second';
    subject_line := CASE WHEN ahead=0 THEN 'Your WeCertify batch is first in line' ELSE 'Your WeCertify batch is queued' END;
    message := format('Your batch is number %s in line.',ahead+1);
  ELSIF NEW.status='running' AND OLD.started_at IS NULL AND NEW.started_at IS NOT NULL THEN
    starts := NEW.started_at;
    subject_line := 'Your WeCertify batch has started';
    message := 'The worker has started your batch.';
  ELSIF NEW.status='paused_auth' AND OLD.status IN ('queued','running') AND EXISTS (SELECT 1 FROM public.mail_batch_items WHERE batch_id=NEW.id AND status='queued') THEN
    subject_line := 'A queued WeCertify batch needs Gmail authorization again';
    message := 'Authorize Gmail again for this batch: ' || origin || '/dashboard?reauth=' || NEW.id;
  ELSIF NEW.status='completed' AND OLD.status <> 'completed' THEN
    subject_line := 'Your WeCertify batch is complete';
    SELECT concat_ws(E'\n', NEW.status_reason, 'Live progress: ' || origin || '/track/' || NEW.id,
      E'The delivery report is attached.\n\n---REPORT---', string_agg(format('%s <%s> %s',regexp_replace(c.recipient_name, '[[:cntrl:]]', ' ', 'g'),c.recipient_email,i.status), E'\n' ORDER BY i.recipient_order))
      INTO message FROM public.mail_batch_items i JOIN public.certificates c ON c.id=i.certificate_id AND c.user_id=i.user_id WHERE i.batch_id=NEW.id;
  END IF;
  IF starts IS NOT NULL THEN
    SELECT least(mails_per_minute, 60*mails_per_second) INTO rate FROM public.platform_access WHERE email=NEW.sender_email;
    finishes := starts + (60.0 * NEW.total_items / coalesce(rate,55)) * interval '1 second';
    message := concat_ws(E'\n', message, 'Certificates: ' || NEW.total_items,
      'Estimated start: ' || to_char(starts AT TIME ZONE 'UTC','YYYY-MM-DD HH24:MI UTC'),
      'Estimated completion: ' || to_char(finishes AT TIME ZONE 'UTC','YYYY-MM-DD HH24:MI UTC'), 'Live progress: ' || origin || '/track/' || NEW.id);
  END IF;
  IF subject_line IS NOT NULL THEN
    INSERT INTO public.platform_notices(to_email,subject,body) VALUES(NEW.sender_email,subject_line,message);
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER mail_batch_transition AFTER UPDATE OF status, started_at ON public.mail_batches FOR EACH ROW
  WHEN (OLD.status IS DISTINCT FROM NEW.status OR OLD.started_at IS DISTINCT FROM NEW.started_at) EXECUTE FUNCTION public.record_batch_transition();
--> statement-breakpoint
UPDATE public.mail_batch_oauth_handoffs h SET encrypted_refresh_token=NULL,encrypted_code=NULL,encrypted_verifier=NULL
  FROM public.mail_batches b WHERE b.id=h.batch_id AND b.status IN ('completed','failed','cancelled');
--> statement-breakpoint
CREATE FUNCTION public.record_access_notice() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  origin text := nullif(current_setting('wecertify.notice_origin', true),'');
  recipient text;
  subject_line text;
  message text;
BEGIN
  IF origin IS NULL THEN RETURN NULL; END IF;
  IF TG_OP='DELETE' THEN
    recipient := OLD.email;
    subject_line := 'Your WeCertify access has been removed';
    message := 'Your sign-in access was removed. Existing certificate links are unchanged.';
  ELSIF TG_OP='INSERT' OR OLD.role IS DISTINCT FROM NEW.role THEN
    recipient := NEW.email;
    subject_line := 'Your WeCertify account has been authorized';
    message := 'Your sign-in role is ' || NEW.role || '. Sign in: ' || origin || '/login';
  ELSIF OLD.can_issue_certificates IS DISTINCT FROM NEW.can_issue_certificates THEN
    recipient := NEW.email;
    subject_line := CASE WHEN NEW.can_issue_certificates THEN 'Certificate sending is enabled on your WeCertify account' ELSE 'Certificate sending is turned off on your WeCertify account' END;
    message := subject_line || '. Sign in: ' || origin || '/login';
  END IF;
  IF subject_line IS NOT NULL THEN INSERT INTO public.platform_notices(to_email,subject,body) VALUES(recipient,subject_line,message); END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER platform_access_notice AFTER INSERT OR UPDATE OF role, can_issue_certificates OR DELETE ON public.platform_access FOR EACH ROW EXECUTE FUNCTION public.record_access_notice();
--> statement-breakpoint
UPDATE public.platform_notices SET body='' WHERE status='sent';
