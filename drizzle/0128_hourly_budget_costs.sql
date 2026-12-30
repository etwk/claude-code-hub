CREATE TABLE IF NOT EXISTS "usage_cost_hourly" (
	"scope" varchar NOT NULL,
	"owner" varchar NOT NULL,
	"bucket" timestamp with time zone NOT NULL,
	"is_job" boolean NOT NULL,
	"cost_usd" numeric NOT NULL,
	CONSTRAINT "usage_cost_hourly_scope_owner_bucket_is_job_pk" PRIMARY KEY("scope","owner","bucket","is_job")
) WITH (fillfactor = 80);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_video_jobs_fixed_key" ON "video_jobs" ("key_id", "key_5h_until") WHERE status = 'completed' AND key_5h_until IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_video_jobs_fixed_user" ON "video_jobs" ("user_id", "user_5h_until") WHERE status = 'completed' AND user_5h_until IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_video_jobs_fixed_provider" ON "video_jobs" ("provider_id", "provider_5h_until") WHERE status = 'completed' AND provider_5h_until IS NOT NULL;
--> statement-breakpoint
-- Both the initial projection and subsequent deltas must match LEDGER_BILLING_CONDITION
-- and JOB_ENDPOINTS. Zero/null charges make no contribution. Never round a subtotal.
CREATE OR REPLACE FUNCTION usage_cost_contribution(entry usage_ledger)
RETURNS SETOF usage_cost_hourly LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT o.scope, o.owner, date_trunc('hour', entry.created_at, 'UTC'),
         COALESCE(entry.endpoint IN ('/v1/videos', '/v1/music'), false), entry.cost_usd
  FROM (VALUES ('key'::varchar, entry.key), ('user', entry.user_id::varchar),
               ('provider', entry.final_provider_id::varchar)) AS o(scope, owner)
  WHERE entry.cost_usd <> 0 AND entry.blocked_by IS NULL AND NOT entry.is_replay
    AND (entry.endpoint IS NULL OR lower(regexp_replace(entry.endpoint, '/+$', ''))
      NOT IN ('/v1/messages/count_tokens', '/v1/responses/compact'))
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION maintain_usage_cost_hourly() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'TRUNCATE' THEN
    DELETE FROM usage_cost_hourly;
    RETURN NULL;
  END IF;

  -- Backfills and user resets change many rows per statement. Apply one net
  -- delta per bucket, including only actual inserts on INSERT ... ON CONFLICT.
  IF TG_OP IN ('INSERT', 'DELETE') THEN
    IF NOT EXISTS (SELECT FROM changed WHERE cost_usd <> 0) THEN
      RETURN NULL;
    END IF;
    INSERT INTO usage_cost_hourly AS h (scope, owner, bucket, is_job, cost_usd)
    SELECT c.scope, c.owner, c.bucket, c.is_job,
           sum(c.cost_usd) * CASE WHEN TG_OP = 'DELETE' THEN -1 ELSE 1 END
    FROM changed l CROSS JOIN LATERAL usage_cost_contribution(l::usage_ledger) c
    GROUP BY 1, 2, 3, 4 ORDER BY 1, 2, 3, 4
    ON CONFLICT (scope, owner, bucket, is_job) DO UPDATE
      SET cost_usd = h.cost_usd + EXCLUDED.cost_usd;
    RETURN NULL;
  END IF;

  -- Most progress/metadata updates don't change billing.
  IF (COALESCE(OLD.cost_usd, 0) = 0 AND COALESCE(NEW.cost_usd, 0) = 0) OR
     (OLD.key, OLD.user_id, OLD.final_provider_id, OLD.created_at, OLD.endpoint,
      OLD.cost_usd, OLD.blocked_by, OLD.is_replay) IS NOT DISTINCT FROM
     (NEW.key, NEW.user_id, NEW.final_provider_id, NEW.created_at, NEW.endpoint,
      NEW.cost_usd, NEW.blocked_by, NEW.is_replay) THEN
    RETURN NULL;
  END IF;

  -- OLD and NEW contribute opposite signs. Combine same-bucket corrections and
  -- lock moved attributions in a consistent order, without a read/modify/write race.
  INSERT INTO usage_cost_hourly AS h (scope, owner, bucket, is_job, cost_usd)
  SELECT scope, owner, bucket, is_job, sum(delta)
  FROM (
    SELECT scope, owner, bucket, is_job, -cost_usd AS delta FROM usage_cost_contribution(OLD)
    UNION ALL
    SELECT * FROM usage_cost_contribution(NEW)
  ) AS changes
  GROUP BY 1, 2, 3, 4 HAVING sum(delta) <> 0
  ORDER BY 1, 2, 3, 4
  ON CONFLICT (scope, owner, bucket, is_job) DO UPDATE
    SET cost_usd = h.cost_usd + EXCLUDED.cost_usd;
  RETURN NULL;
END $$;
--> statement-breakpoint
-- Drizzle runs this migration in one transaction. CREATE TRIGGER fences ledger
-- writers until the backfill commits; no lost or double-applied concurrent rows.
CREATE OR REPLACE TRIGGER trg_usage_cost_hourly_insert
AFTER INSERT ON usage_ledger REFERENCING NEW TABLE AS changed
FOR EACH STATEMENT EXECUTE FUNCTION maintain_usage_cost_hourly();
--> statement-breakpoint
CREATE OR REPLACE TRIGGER trg_usage_cost_hourly_delete
AFTER DELETE ON usage_ledger REFERENCING OLD TABLE AS changed
FOR EACH STATEMENT EXECUTE FUNCTION maintain_usage_cost_hourly();
--> statement-breakpoint
CREATE OR REPLACE TRIGGER trg_usage_cost_hourly_update
AFTER UPDATE ON usage_ledger FOR EACH ROW EXECUTE FUNCTION maintain_usage_cost_hourly();
--> statement-breakpoint
CREATE OR REPLACE TRIGGER trg_usage_cost_hourly_truncate
AFTER TRUNCATE ON usage_ledger
FOR EACH STATEMENT EXECUTE FUNCTION maintain_usage_cost_hourly();
--> statement-breakpoint
TRUNCATE usage_cost_hourly;
--> statement-breakpoint
INSERT INTO usage_cost_hourly (scope, owner, bucket, is_job, cost_usd)
SELECT c.scope, c.owner, c.bucket, c.is_job, sum(c.cost_usd)
FROM usage_ledger l CROSS JOIN LATERAL usage_cost_contribution(l) c
GROUP BY 1, 2, 3, 4 ORDER BY 1, 2, 3, 4;
--> statement-breakpoint
ANALYZE usage_cost_hourly;