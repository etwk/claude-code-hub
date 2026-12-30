-- Sync whole message statements to ledger statements. Do not lose a committed
-- charge on trigger errors: the source statement and both projections roll back.
CREATE OR REPLACE FUNCTION fn_upsert_usage_ledger() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  changed_ids integer[];
BEGIN
  IF TG_OP = 'UPDATE' THEN
    -- UPDATE OF is not available with a transition table, and mixed batches
    -- assign untouched columns back to themselves. Compare only sync inputs.
    SELECT array_agg(n.id) INTO changed_ids
    FROM new_requests n LEFT JOIN old_requests o USING (id)
    WHERE o.id IS NULL OR
      ROW(n.user_id, n.key, n.provider_id, n.provider_chain, n.model, n.original_model,
          n.actual_response_model, n.endpoint, n.api_type, n.session_id, n.session_identity,
          n.session_identity_kind, n.affinity_scope_tag, n.affinity_fingerprint,
          n.affinity_fingerprint_chain, n.is_replay, n.replay_source_request_id,
          n.status_code, n.error_message, n.blocked_by, n.cost_usd, n.cost_multiplier,
          n.group_cost_multiplier, n.input_tokens, n.output_tokens, n.cache_creation_input_tokens,
          n.cache_read_input_tokens, n.cache_creation_5m_input_tokens, n.cache_creation_1h_input_tokens,
          n.cache_ttl_applied, n.context_1m_applied, n.swap_cache_ttl_applied,
          n.duration_ms, n.ttfb_ms, n.first_byte_ms, n.client_ip, n.created_at)
      IS DISTINCT FROM
      ROW(o.user_id, o.key, o.provider_id, o.provider_chain, o.model, o.original_model,
          o.actual_response_model, o.endpoint, o.api_type, o.session_id, o.session_identity,
          o.session_identity_kind, o.affinity_scope_tag, o.affinity_fingerprint,
          o.affinity_fingerprint_chain, o.is_replay, o.replay_source_request_id,
          o.status_code, o.error_message, o.blocked_by, o.cost_usd, o.cost_multiplier,
          o.group_cost_multiplier, o.input_tokens, o.output_tokens, o.cache_creation_input_tokens,
          o.cache_read_input_tokens, o.cache_creation_5m_input_tokens, o.cache_creation_1h_input_tokens,
          o.cache_ttl_applied, o.context_1m_applied, o.swap_cache_ttl_applied,
          o.duration_ms, o.ttfb_ms, o.first_byte_ms, o.client_ip, o.created_at);
    IF changed_ids IS NULL THEN
      RETURN NULL;
    END IF;
  END IF;

  -- Keep the branches in one statement so warmup and conflict updates feed
  -- the same ledger UPDATE transition tables. Each request takes one branch.
  WITH candidates AS (
    -- Materialize only the projection's inputs, not diagnostics/routing traces.
    SELECT n.id, n.user_id, n.key, n.provider_id, n.provider_chain, n.model, n.original_model,
           n.actual_response_model, n.endpoint, n.api_type, n.session_id, n.session_identity,
           n.session_identity_kind, n.affinity_scope_tag, n.affinity_fingerprint,
           n.affinity_fingerprint_chain, n.is_replay, n.replay_source_request_id,
           n.status_code, n.error_message, n.blocked_by, n.cost_usd, n.cost_multiplier,
           n.group_cost_multiplier, n.input_tokens, n.output_tokens, n.cache_creation_input_tokens,
           n.cache_read_input_tokens, n.cache_creation_5m_input_tokens, n.cache_creation_1h_input_tokens,
           n.cache_ttl_applied, n.context_1m_applied, n.swap_cache_ttl_applied,
           n.duration_ms, n.ttfb_ms, n.first_byte_ms, n.client_ip, n.created_at,
           CASE
             WHEN n.blocked_by = 'warmup' THEN 'warmup'
             WHEN lower(regexp_replace(n.endpoint, '/+$', ''))
               IN ('/v1/messages/count_tokens', '/v1/responses/compact') THEN 'exclude'
             ELSE 'upsert'
           END AS action
    FROM new_requests n LEFT JOIN unnest(changed_ids) AS c(id) USING (id)
    WHERE TG_OP = 'INSERT' OR c.id IS NOT NULL
  ), warmups AS (
    -- Never create a warmup ledger row. Mark an existing row without changing
    -- its previously recorded attribution, even for an excluded endpoint.
    UPDATE usage_ledger l
    SET blocked_by = 'warmup', success_rate_outcome = 'excluded',
        actual_response_model = n.actual_response_model
    FROM candidates n
    WHERE n.action = 'warmup' AND l.request_id = n.id
      AND (l.blocked_by, l.success_rate_outcome, l.actual_response_model)
          IS DISTINCT FROM ('warmup'::varchar, 'excluded'::varchar, n.actual_response_model)
  ), excluded AS (
    DELETE FROM usage_ledger l USING candidates n
    WHERE n.action = 'exclude' AND l.request_id = n.id
  )
  INSERT INTO usage_ledger AS l (
    request_id, user_id, key, provider_id, final_provider_id,
    model, original_model, actual_response_model, endpoint, api_type, session_id,
    session_identity, session_identity_kind, affinity_scope_tag,
    affinity_fingerprint, affinity_fingerprint_chain, is_replay, replay_source_request_id,
    status_code, is_success, success_rate_outcome, blocked_by,
    cost_usd, cost_multiplier, group_cost_multiplier,
    input_tokens, output_tokens,
    cache_creation_input_tokens, cache_read_input_tokens,
    cache_creation_5m_input_tokens, cache_creation_1h_input_tokens,
    cache_ttl_applied, context_1m_applied, swap_cache_ttl_applied,
    duration_ms, ttfb_ms, first_byte_ms, client_ip, created_at
  )
  SELECT n.id, n.user_id, n.key, n.provider_id,
    CASE WHEN jsonb_typeof(n.provider_chain) = 'array'
           AND (n.provider_chain -> -1 ->> 'id') ~ '^[0-9]+$'
         THEN (n.provider_chain -> -1 ->> 'id')::integer ELSE n.provider_id END,
    n.model, n.original_model, n.actual_response_model, n.endpoint, n.api_type, n.session_id,
    n.session_identity, n.session_identity_kind, n.affinity_scope_tag,
    n.affinity_fingerprint, n.affinity_fingerprint_chain, n.is_replay, n.replay_source_request_id,
    n.status_code, (n.error_message IS NULL OR n.error_message = '')
      AND (n.status_code IS NULL OR n.status_code < 400),
    fn_compute_message_request_success_rate_outcome(
      n.blocked_by, n.status_code, n.error_message, n.provider_chain), n.blocked_by,
    CASE WHEN n.is_replay THEN 0 ELSE n.cost_usd END,
    n.cost_multiplier, n.group_cost_multiplier, n.input_tokens, n.output_tokens,
    n.cache_creation_input_tokens, n.cache_read_input_tokens,
    n.cache_creation_5m_input_tokens, n.cache_creation_1h_input_tokens,
    n.cache_ttl_applied, n.context_1m_applied, n.swap_cache_ttl_applied,
    n.duration_ms, n.ttfb_ms, n.first_byte_ms, n.client_ip, n.created_at
  FROM candidates n WHERE n.action = 'upsert' ORDER BY n.id
  -- Preserve the existing ledger creation time on conflict, just as at import.
  ON CONFLICT (request_id) DO UPDATE SET
    (user_id, key, provider_id, final_provider_id, model, original_model,
     actual_response_model, endpoint, api_type, session_id, session_identity,
     session_identity_kind, affinity_scope_tag, affinity_fingerprint, affinity_fingerprint_chain,
     is_replay, replay_source_request_id, status_code, is_success, success_rate_outcome,
     blocked_by, cost_usd, cost_multiplier, group_cost_multiplier, input_tokens, output_tokens,
     cache_creation_input_tokens, cache_read_input_tokens, cache_creation_5m_input_tokens,
     cache_creation_1h_input_tokens, cache_ttl_applied, context_1m_applied, swap_cache_ttl_applied,
     duration_ms, ttfb_ms, first_byte_ms, client_ip) =
    ROW(EXCLUDED.user_id, EXCLUDED.key, EXCLUDED.provider_id, EXCLUDED.final_provider_id,
        EXCLUDED.model, EXCLUDED.original_model, EXCLUDED.actual_response_model, EXCLUDED.endpoint,
        EXCLUDED.api_type, EXCLUDED.session_id, EXCLUDED.session_identity,
        EXCLUDED.session_identity_kind, EXCLUDED.affinity_scope_tag, EXCLUDED.affinity_fingerprint,
        EXCLUDED.affinity_fingerprint_chain, EXCLUDED.is_replay, EXCLUDED.replay_source_request_id,
        EXCLUDED.status_code, EXCLUDED.is_success, EXCLUDED.success_rate_outcome, EXCLUDED.blocked_by,
        EXCLUDED.cost_usd, EXCLUDED.cost_multiplier, EXCLUDED.group_cost_multiplier,
        EXCLUDED.input_tokens, EXCLUDED.output_tokens, EXCLUDED.cache_creation_input_tokens,
        EXCLUDED.cache_read_input_tokens, EXCLUDED.cache_creation_5m_input_tokens,
        EXCLUDED.cache_creation_1h_input_tokens, EXCLUDED.cache_ttl_applied,
        EXCLUDED.context_1m_applied, EXCLUDED.swap_cache_ttl_applied,
        EXCLUDED.duration_ms, EXCLUDED.ttfb_ms, EXCLUDED.first_byte_ms, EXCLUDED.client_ip)
  WHERE ROW(l.user_id, l.key, l.provider_id, l.final_provider_id, l.model, l.original_model,
            l.actual_response_model, l.endpoint, l.api_type, l.session_id, l.session_identity,
            l.session_identity_kind, l.affinity_scope_tag, l.affinity_fingerprint,
            l.affinity_fingerprint_chain, l.is_replay, l.replay_source_request_id, l.status_code,
            l.is_success, l.success_rate_outcome, l.blocked_by, l.cost_usd, l.cost_multiplier,
            l.group_cost_multiplier, l.input_tokens, l.output_tokens, l.cache_creation_input_tokens,
            l.cache_read_input_tokens, l.cache_creation_5m_input_tokens, l.cache_creation_1h_input_tokens,
            l.cache_ttl_applied, l.context_1m_applied, l.swap_cache_ttl_applied,
            l.duration_ms, l.ttfb_ms, l.first_byte_ms, l.client_ip)
        IS DISTINCT FROM
        ROW(EXCLUDED.user_id, EXCLUDED.key, EXCLUDED.provider_id, EXCLUDED.final_provider_id,
            EXCLUDED.model, EXCLUDED.original_model, EXCLUDED.actual_response_model, EXCLUDED.endpoint,
            EXCLUDED.api_type, EXCLUDED.session_id, EXCLUDED.session_identity,
            EXCLUDED.session_identity_kind, EXCLUDED.affinity_scope_tag, EXCLUDED.affinity_fingerprint,
            EXCLUDED.affinity_fingerprint_chain, EXCLUDED.is_replay, EXCLUDED.replay_source_request_id,
            EXCLUDED.status_code, EXCLUDED.is_success, EXCLUDED.success_rate_outcome, EXCLUDED.blocked_by,
            EXCLUDED.cost_usd, EXCLUDED.cost_multiplier, EXCLUDED.group_cost_multiplier,
            EXCLUDED.input_tokens, EXCLUDED.output_tokens, EXCLUDED.cache_creation_input_tokens,
            EXCLUDED.cache_read_input_tokens, EXCLUDED.cache_creation_5m_input_tokens,
            EXCLUDED.cache_creation_1h_input_tokens, EXCLUDED.cache_ttl_applied,
            EXCLUDED.context_1m_applied, EXCLUDED.swap_cache_ttl_applied,
            EXCLUDED.duration_ms, EXCLUDED.ttfb_ms, EXCLUDED.first_byte_ms, EXCLUDED.client_ip);
  RETURN NULL;
END $$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS trg_upsert_usage_ledger ON message_request;
--> statement-breakpoint
CREATE OR REPLACE TRIGGER trg_sync_usage_ledger_insert
AFTER INSERT ON message_request REFERENCING NEW TABLE AS new_requests
FOR EACH STATEMENT EXECUTE FUNCTION fn_upsert_usage_ledger();
--> statement-breakpoint
CREATE OR REPLACE TRIGGER trg_sync_usage_ledger_update
AFTER UPDATE ON message_request REFERENCING OLD TABLE AS old_requests NEW TABLE AS new_requests
FOR EACH STATEMENT EXECUTE FUNCTION fn_upsert_usage_ledger();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION maintain_usage_cost_hourly() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'TRUNCATE' THEN
    DELETE FROM usage_cost_hourly;
    RETURN NULL;
  END IF;

  IF TG_OP IN ('INSERT', 'DELETE') THEN
    INSERT INTO usage_cost_hourly AS h (scope, owner, bucket, is_job, cost_usd)
    SELECT c.scope, c.owner, c.bucket, c.is_job,
           sum(c.cost_usd) * CASE WHEN TG_OP = 'DELETE' THEN -1 ELSE 1 END
    FROM changed l CROSS JOIN LATERAL usage_cost_contribution(l::usage_ledger) c
    GROUP BY 1, 2, 3, 4 HAVING sum(c.cost_usd) <> 0
    ORDER BY 1, 2, 3, 4
    ON CONFLICT (scope, owner, bucket, is_job) DO UPDATE
      SET cost_usd = h.cost_usd + EXCLUDED.cost_usd;
    RETURN NULL;
  END IF;

  -- Pair rows to skip progress-only changes. A full join also handles an
  -- explicit ledger id change; only the total across all old/new rows matters.
  -- PostgreSQL supplies only actual updates here, including UPSERT conflicts.
  INSERT INTO usage_cost_hourly AS h (scope, owner, bucket, is_job, cost_usd)
  SELECT c.scope, c.owner, c.bucket, c.is_job, sum(c.delta)
  FROM old_ledger o FULL JOIN new_ledger n USING (id)
  CROSS JOIN LATERAL (
    SELECT scope, owner, bucket, is_job, -cost_usd AS delta FROM usage_cost_contribution(o::usage_ledger)
    UNION ALL
    SELECT * FROM usage_cost_contribution(n::usage_ledger)
  ) c
  WHERE (COALESCE(o.cost_usd, 0) <> 0 OR COALESCE(n.cost_usd, 0) <> 0)
    AND ROW(o.key, o.user_id, o.final_provider_id, o.created_at, o.endpoint,
            o.cost_usd, o.blocked_by, o.is_replay)
        IS DISTINCT FROM
        ROW(n.key, n.user_id, n.final_provider_id, n.created_at, n.endpoint,
            n.cost_usd, n.blocked_by, n.is_replay)
  GROUP BY 1, 2, 3, 4 HAVING sum(c.delta) <> 0
  -- Take each affected hourly row at most once per delta batch, in key order.
  ORDER BY 1, 2, 3, 4
  ON CONFLICT (scope, owner, bucket, is_job) DO UPDATE
    SET cost_usd = h.cost_usd + EXCLUDED.cost_usd;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE OR REPLACE TRIGGER trg_usage_cost_hourly_update
AFTER UPDATE ON usage_ledger REFERENCING OLD TABLE AS old_ledger NEW TABLE AS new_ledger
FOR EACH STATEMENT EXECUTE FUNCTION maintain_usage_cost_hourly();
