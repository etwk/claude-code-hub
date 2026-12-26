CREATE TABLE IF NOT EXISTS "video_jobs" (
	"id" varchar(64) PRIMARY KEY NOT NULL,
	"user_id" integer NOT NULL,
	"key_id" integer NOT NULL,
	"provider_id" integer NOT NULL,
	"model" varchar(128) NOT NULL,
	"upstream_id" varchar(128),
	"status" varchar(16) DEFAULT 'queued' NOT NULL,
	"progress" integer DEFAULT 0 NOT NULL,
	"cancelled" boolean DEFAULT false NOT NULL,
	"seconds" integer NOT NULL,
	"size" varchar(32) NOT NULL,
	"cost_usd" numeric(21, 15) NOT NULL,
	"cost_multiplier" numeric(10, 4) NOT NULL,
	"group_cost_multiplier" numeric(10, 4) NOT NULL,
	"request_id" integer,
	"created_at" timestamp (3) with time zone DEFAULT clock_timestamp() NOT NULL,
	"completed_at" timestamp with time zone,
	"expires_at" timestamp with time zone,
	"deleted_at" timestamp with time zone,
	"next_poll_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_observed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"key_5h_until" timestamp with time zone,
	"user_5h_until" timestamp with time zone,
	"provider_5h_until" timestamp with time zone,
	"submission_token" varchar(36),
	"submission_until" timestamp with time zone,
	"retried" boolean DEFAULT false NOT NULL,
	"delete_requested" boolean DEFAULT false NOT NULL,
	CONSTRAINT "video_jobs_status" CHECK ("video_jobs"."status" IN ('queued', 'in_progress', 'completed', 'failed')),
	CONSTRAINT "video_jobs_progress" CHECK ("video_jobs"."progress" BETWEEN 0 AND 100),
	CONSTRAINT "video_jobs_cancellation" CHECK (NOT "video_jobs"."cancelled" OR "video_jobs"."status" = 'failed'),
	CONSTRAINT "video_jobs_settlement" CHECK (("video_jobs"."status" = 'completed') = ("video_jobs"."request_id" IS NOT NULL)),
	CONSTRAINT "video_jobs_deletion" CHECK ("video_jobs"."deleted_at" IS NULL OR "video_jobs"."status" IN ('completed', 'failed'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "idx_video_jobs_upstream" ON "video_jobs" USING btree ("provider_id","upstream_id") WHERE "video_jobs"."upstream_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "idx_video_jobs_request" ON "video_jobs" USING btree ("request_id") WHERE "video_jobs"."request_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_video_jobs_owner" ON "video_jobs" USING btree ("user_id","key_id","provider_id","model","created_at","id") WHERE "video_jobs"."upstream_id" IS NOT NULL AND "video_jobs"."deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_video_jobs_poll" ON "video_jobs" USING btree ("next_poll_at","id") WHERE "video_jobs"."upstream_id" IS NOT NULL AND "video_jobs"."status" IN ('queued', 'in_progress');--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_video_jobs_stale" ON "video_jobs" USING btree ("last_observed_at") WHERE "video_jobs"."status" IN ('queued', 'in_progress');--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_video_jobs_committed_user" ON "video_jobs" USING btree ("user_id","key_id") WHERE "video_jobs"."status" IN ('queued', 'in_progress', 'completed');--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_video_jobs_held_user" ON "video_jobs" USING btree ("user_id","key_id") WHERE "video_jobs"."status" IN ('queued', 'in_progress');--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_video_jobs_held_provider" ON "video_jobs" USING btree ("provider_id") WHERE "video_jobs"."status" IN ('queued', 'in_progress');