ALTER TABLE "video_jobs" ADD COLUMN IF NOT EXISTS "kind" varchar(8) DEFAULT 'video' NOT NULL;--> statement-breakpoint
ALTER TABLE "video_jobs" ADD COLUMN IF NOT EXISTS "delivered_seconds" numeric(14, 8);--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = '"video_jobs"'::regclass AND conname = 'video_jobs_kind'
  ) THEN
    ALTER TABLE "video_jobs" ADD CONSTRAINT "video_jobs_kind" CHECK ("video_jobs"."kind" IN ('video', 'music'));
  END IF;
END $$;--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = '"video_jobs"'::regclass AND conname = 'video_jobs_delivery'
  ) THEN
    ALTER TABLE "video_jobs" ADD CONSTRAINT "video_jobs_delivery" CHECK (("video_jobs"."delivered_seconds" IS NOT NULL) = ("video_jobs"."kind" = 'music' AND "video_jobs"."status" = 'completed'));
  END IF;
END $$;
