CREATE TABLE "platform_notices" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"to_email" text NOT NULL,
	"subject" text NOT NULL,
	"body" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"attempt_count" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_error" text,
	"sent_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "platform_notices_status_check" CHECK ("platform_notices"."status" in ('queued', 'sent'))
);
--> statement-breakpoint
CREATE INDEX "platform_notices_due_idx" ON "platform_notices" USING btree ("status","next_attempt_at");
--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'certify_worker') THEN
    GRANT SELECT, INSERT, UPDATE ON public.platform_notices TO certify_worker;
  END IF;
END $$;