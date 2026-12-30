-- Existing installations build this concurrently in the session index preflight.
-- Do not block writes if a large database is migrated directly instead.
DO $$
BEGIN
  IF to_regclass('public.idx_message_request_session_sources') IS NULL
    AND pg_relation_size('public.message_request'::regclass) > 64 * 1024 * 1024 THEN
    RAISE EXCEPTION 'Migration 0129 would block writes while indexing message_request'
      USING HINT = 'Run bun run db:migrate or use AUTO_MIGRATE=true to build the index concurrently.';
  END IF;
END $$;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_message_request_session_sources" ON "public"."message_request" USING btree ("session_identity","session_id","user_id","key") WHERE "message_request"."deleted_at" IS NULL AND "message_request"."session_id" IS NOT NULL;--> statement-breakpoint
COMMENT ON INDEX "public"."idx_message_request_session_sources" IS 'cch:migration:0129:session-sources:v1';