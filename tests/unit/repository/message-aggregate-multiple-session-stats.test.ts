// @vitest-environment node
import type { SQL } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import {
  aggregateMultipleSessionStats,
  resolveMultipleSessionMetadata,
} from "@/repository/message";

const { execute } = vi.hoisted(() => ({ execute: vi.fn() }));
vi.mock("@/drizzle/db", () => ({ db: { execute } }));

// Opt in with an isolated PostgreSQL DSN; all fixture tables are connection-local.
const dsn = process.env.ACTIVE_SESSION_TEST_DSN;
const root = "pfx:scope:root";
const fork = "pfx:scope:fork";
const epoch = "2025-01-01T00:00:00Z";
const recent = "2026-12-30T00:00:00Z";

test("returns empty batches without accessing PostgreSQL", async () => {
  expect(await aggregateMultipleSessionStats([])).toEqual([]);
  expect(await resolveMultipleSessionMetadata([])).toEqual([]);
  expect(execute).not.toHaveBeenCalled();
});

describe.skipIf(!dsn)("active session aggregation on PostgreSQL", () => {
  let client: ReturnType<typeof postgres>;
  let db: ReturnType<typeof drizzle>;
  const statements: Array<{ query: string; params: unknown[] }> = [];

  beforeAll(async () => {
    client = postgres(dsn!, { max: 1 });
    await client`SET search_path TO pg_temp`;
    await client.unsafe(`
      CREATE TEMP TABLE users (id integer PRIMARY KEY, name varchar);
      CREATE TEMP TABLE keys (id integer PRIMARY KEY, key varchar UNIQUE, name varchar);
      CREATE TEMP TABLE providers (id integer PRIMARY KEY, name varchar);
      CREATE TEMP TABLE message_request (
        id serial PRIMARY KEY, session_id varchar(64), session_identity varchar(64),
        user_id integer NOT NULL, key varchar NOT NULL, deleted_at timestamptz, created_at timestamptz,
        session_identity_kind varchar(20), affinity_fingerprint varchar(64),
        api_type varchar(20), user_agent text
      );
      CREATE INDEX ON message_request (COALESCE(session_identity, session_id), created_at DESC NULLS LAST, id DESC)
        WHERE deleted_at IS NULL;
      CREATE INDEX ON message_request (session_id) WHERE deleted_at IS NULL;
      CREATE TEMP TABLE usage_ledger (
        id serial PRIMARY KEY, session_id varchar(64), session_identity varchar(64), user_id integer NOT NULL,
        final_provider_id integer NOT NULL, cost_usd numeric(21,15), input_tokens bigint,
        output_tokens bigint, cache_creation_input_tokens bigint, cache_read_input_tokens bigint,
        duration_ms integer, model varchar(128), cache_ttl_applied varchar(10), endpoint varchar(256),
        is_replay boolean NOT NULL DEFAULT false, blocked_by varchar(50), created_at timestamptz NOT NULL
      );
      CREATE INDEX ON usage_ledger (COALESCE(session_identity, session_id), user_id, created_at DESC NULLS LAST)
        WHERE blocked_by IS NULL AND is_replay = false;

      INSERT INTO users VALUES (1, 'Alice'), (2, 'Bob');
      INSERT INTO keys VALUES (11, 'alice-key', 'Alice key'), (12, 'alice-next', 'Next key'), (21, 'bob-key', 'Bob key');
      INSERT INTO providers VALUES (3, 'Named provider'), (4, '');
      INSERT INTO message_request (
        session_id, session_identity, user_id, key, created_at, deleted_at,
        session_identity_kind, affinity_fingerprint, user_agent, api_type
      ) VALUES
        ('physical-merge', '${root}', 1, 'alice-key', '${epoch}', NULL, 'prefix_affinity', 'root', 'merge-agent', 'chat'),
        ('physical-fork', '${root}', 1, 'alice-key', '${epoch}', NULL, 'prefix_affinity', 'root', NULL, NULL),
        ('physical-fork', '${fork}', 1, 'alice-key', '${recent}', NULL, 'prefix_affinity', 'fork', NULL, NULL),
        ('physical-fork', '${root}', 1, 'alice-key', '2027-01-01', now(), 'prefix_affinity', 'deleted', NULL, NULL),
        ('physical-next', '${root}', 1, 'alice-next', '${recent}', NULL, 'prefix_affinity', 'root', 'current-agent', 'codex'),
        ('other-source', '${root}', 2, 'bob-key', '${recent}', NULL, 'prefix_affinity', 'root', NULL, NULL),
        ('physical-fork', 'sid:bob', 2, 'bob-key', '2027-01-01', NULL, 'session_id', NULL, NULL, NULL),
        ('${root}', 'sid:spoof', 1, 'alice-key', '2027-01-01', NULL, 'session_id', NULL, NULL, NULL),
        ('${root}', NULL, 1, 'alice-key', '2027-01-01', NULL, NULL, NULL, NULL, NULL),
        ('old-client', NULL, 1, 'alice-key', '${recent}', NULL, NULL, NULL, NULL, NULL),
        ('exact-source', 'old-client', 1, 'alice-key', '${epoch}', NULL, 'session_id', NULL, 'exact-agent', 'chat'),
        ('old-client', 'sid:newer', 1, 'alice-key', '2027-01-01', NULL, 'session_id', NULL, NULL, NULL),
        ('legacy-null', NULL, 1, 'alice-key', '${recent}', NULL, NULL, NULL, NULL, NULL),
        ('physical-sid', 'sid:root', 1, 'alice-key', '${recent}', NULL, 'session_id', NULL, NULL, NULL),
        ('replay-source', 'sid:replay-only', 1, 'alice-key', '${recent}', NULL, 'session_id', NULL, NULL, NULL);

      INSERT INTO usage_ledger (
        session_id, session_identity, user_id, final_provider_id, cost_usd, input_tokens, output_tokens,
        cache_creation_input_tokens, cache_read_input_tokens, duration_ms, model, cache_ttl_applied,
        endpoint, is_replay, blocked_by, created_at
      ) VALUES
        ('retired-source', '${root}', 1, 3, 0.000000000000001, 12, 4, 2, 1, 200, 'alpha', '5m', NULL, false, NULL, '${epoch}'),
        ('physical-fork', '${root}', 1, 3, 0.2, 8, 2, NULL, 3, 100, 'alpha', '5m', '/v1/messages', false, NULL, '2025-02-01'),
        ('physical-merge', '${root}', 1, 4, NULL, NULL, NULL, NULL, NULL, NULL, NULL, '', '', false, NULL, '2025-03-01'),
        ('physical-next', '${root}', 1, 9, 0.3, 10, 5, 6, 9, 300, 'omega', '1h', '/v1/responses', false, NULL, '${recent}'),
        ('physical-fork', '${fork}', 1, 3, 0.1, 42, NULL, NULL, NULL, 50, '', '5m', '/v1/messages', false, NULL, '${recent}'),
        ('unobserved-fork', '${fork}', 1, 3, NULL, 1, NULL, NULL, NULL, NULL, NULL, NULL, NULL, false, NULL, '${epoch}'),
        ('physical-merge', '${root}', 1, 99, 99, 99, 99, 99, 99, 99, 'replay', 'wrong', NULL, true, NULL, '2027-01-01'),
        ('physical-merge', '${root}', 1, 99, 99, 99, 99, 99, 99, 99, 'blocked', 'wrong', NULL, false, 'guard', '2027-01-01'),
        ('physical-merge', '${root}', 1, 99, 99, 99, 99, 99, 99, 99, 'count', 'wrong', '/V1/MESSAGES/COUNT_TOKENS///', false, NULL, '2027-01-01'),
        ('physical-merge', '${root}', 1, 99, 99, 99, 99, 99, 99, 99, 'compact', 'wrong', '/v1/responses/compact/', false, NULL, '2027-01-01'),
        ('${root}', NULL, 1, 99, 99, 99, 99, 99, 99, 99, 'spoof', 'wrong', NULL, false, NULL, '2027-01-01'),
        ('${root}', 'sid:spoof', 1, 99, 99, 99, 99, 99, 99, 99, 'other', 'wrong', NULL, false, NULL, '2027-01-01'),
        ('other-source', '${root}', 2, 19, 99, 99, 99, 99, 99, 99, 'private', 'wrong', NULL, false, NULL, '${recent}'),
        ('old-client', NULL, 1, 3, 0.1, 7, NULL, NULL, NULL, NULL, NULL, '', NULL, false, NULL, '${recent}'),
        ('exact-source', 'old-client', 1, 3, 0.1, 8, NULL, NULL, NULL, NULL, NULL, NULL, NULL, false, NULL, '${epoch}'),
        ('legacy-null', NULL, 1, 3, NULL, 5, NULL, NULL, NULL, NULL, NULL, NULL, NULL, false, NULL, '${recent}'),
        ('physical-sid', 'sid:root', 1, 3, 0.1, 2, NULL, NULL, NULL, NULL, NULL, NULL, NULL, false, NULL, '${recent}'),
        ('sid:root', NULL, 1, 99, 99, 99, 99, 99, 99, 99, 'spoof', 'wrong', NULL, false, NULL, '2027-01-01'),
        ('replay-source', 'sid:replay-only', 1, 99, 0, 99, 99, 99, 99, 99, 'replay', 'wrong', NULL, true, NULL, '${recent}');

      INSERT INTO usage_ledger (session_id, user_id, final_provider_id, created_at)
        SELECT 'unrelated-' || i, 1, 3, '${recent}' FROM generate_series(1, 8000) AS i;
      ANALYZE usage_ledger;
    `);
    db = drizzle(client, {
      logger: { logQuery: (query, params) => statements.push({ query, params }) },
    });
  });

  beforeEach(() => {
    statements.length = 0;
    execute.mockImplementation((query: SQL) => db.execute(query));
  });

  afterAll(async () => {
    await client?.end();
  });

  test("keeps full merged and forked history while returning only requested identities", async () => {
    const result = await aggregateMultipleSessionStats(
      ["physical-fork", "missing", root, "physical-merge", "physical-merge"],
      1
    );

    expect(result).toHaveLength(2);
    expect(result[0]).toMatchObject({
      sessionId: fork,
      requestedSessionIds: ["physical-fork"],
      sessionIdentityKind: "prefix_affinity",
      sessionFingerprint: "fork",
      requestCount: 2,
      totalInputTokens: 43,
      cacheTtlApplied: "5m",
      models: [""],
      firstRequestAt: new Date(epoch),
    });
    expect(result[1]).toEqual({
      sessionId: root,
      requestedSessionIds: [root, "physical-merge"],
      sessionIdentityKind: "prefix_affinity",
      sessionFingerprint: "root",
      userName: "Alice",
      userId: 1,
      keyName: "Next key",
      keyId: 12,
      userAgent: "current-agent",
      apiType: "codex",
      requestCount: 4,
      totalCostUsd: "0.500000000000001",
      totalInputTokens: 30,
      totalOutputTokens: 11,
      totalCacheCreationTokens: 8,
      totalCacheReadTokens: 13,
      totalDurationMs: 600,
      firstRequestAt: new Date(epoch),
      lastRequestAt: new Date(recent),
      providers: [
        { id: 3, name: "Named provider" },
        { id: 4, name: "Provider #4" },
        { id: 9, name: "Provider #9" },
      ],
      models: ["alpha", "omega"],
      cacheTtlApplied: "mixed",
    });
  });

  test("preserves null legacy fallback, exact-identity precedence and nonbilling-only sessions", async () => {
    expect(
      await aggregateMultipleSessionStats(
        ["old-client", "legacy-null", "sid:root", "sid:replay-only"],
        1
      )
    ).toEqual([
      expect.objectContaining({
        sessionId: "old-client",
        userAgent: "exact-agent",
        requestCount: 2,
        totalInputTokens: 15,
        cacheTtlApplied: null,
      }),
      expect.objectContaining({
        sessionId: "legacy-null",
        sessionIdentityKind: "session_id",
        requestCount: 1,
        totalInputTokens: 5,
        totalCostUsd: "0",
      }),
      expect.objectContaining({ sessionId: "sid:root", requestCount: 1, totalInputTokens: 2 }),
      expect.objectContaining({
        sessionId: "sid:replay-only",
        requestCount: 0,
        totalCostUsd: "0",
        totalInputTokens: 0,
        firstRequestAt: null,
        lastRequestAt: null,
        providers: [],
        models: [],
        cacheTtlApplied: null,
      }),
    ]);
  });

  test("selects and aggregates only the authorized owner when public or physical IDs collide", async () => {
    expect(await aggregateMultipleSessionStats([root, "physical-fork"], 2)).toEqual([
      expect.objectContaining({ sessionId: root, userId: 2, requestCount: 1, models: ["private"] }),
      expect.objectContaining({
        sessionId: "sid:bob",
        requestedSessionIds: ["physical-fork"],
        userId: 2,
      }),
    ]);
    expect(await aggregateMultipleSessionStats(["other-source", "sid:bob"], 1)).toEqual([]);
    expect(await aggregateMultipleSessionStats(["physical-merge", root])).toEqual([
      expect.objectContaining({
        sessionId: root,
        userId: 1,
        keyId: 11,
        requestedSessionIds: ["physical-merge", root],
        requestCount: 4,
      }),
    ]);
  });

  test("reads the ledger once for duplicate aliases and never for metadata-only authorization", async () => {
    await aggregateMultipleSessionStats([root, "physical-merge", root], 1);
    expect(statements).toHaveLength(1);
    const [{ query, params }] = statements;
    const [explain] = await client.unsafe(
      `EXPLAIN (ANALYZE, FORMAT JSON) ${query}`,
      params as Parameters<typeof client.unsafe>[1]
    );

    type Plan = {
      "Node Type": string;
      "Relation Name"?: string;
      "Actual Loops": number;
      Plans?: Plan[];
    };
    const ledgerNodes: Plan[] = [];
    const visit = (node: Plan) => {
      if (node["Relation Name"] === "usage_ledger") ledgerNodes.push(node);
      node.Plans?.forEach(visit);
    };
    visit(explain["QUERY PLAN"][0].Plan);
    expect(ledgerNodes).toEqual([
      expect.objectContaining({
        "Node Type": expect.stringMatching(/^(Index|Bitmap Heap) Scan$/),
        "Actual Loops": 1,
      }),
    ]);

    statements.length = 0;
    // Prove the ownership path doesn't need the ledger, even when it cannot read the relation.
    await client`ALTER TABLE usage_ledger RENAME TO inaccessible_session_ledger`;
    try {
      expect(
        await resolveMultipleSessionMetadata([root, "physical-merge", "other-source"], 1)
      ).toEqual([
        expect.objectContaining({
          sessionId: root,
          userId: 1,
          requestedSessionIds: [root, "physical-merge"],
        }),
      ]);
      expect(statements).toHaveLength(1);
    } finally {
      await client`ALTER TABLE inaccessible_session_ledger RENAME TO usage_ledger`;
    }
  });

  test("sees both late historical corrections and newly committed requests on the next read", async () => {
    const [before] = await aggregateMultipleSessionStats(["legacy-null"], 1);
    expect(before).toMatchObject({ requestCount: 1, totalInputTokens: 5, totalCostUsd: "0" });
    await client.begin(async (tx) => {
      await tx`UPDATE usage_ledger SET input_tokens = 20 WHERE session_id = 'legacy-null'`;
      await tx`INSERT INTO usage_ledger (session_id, user_id, final_provider_id, input_tokens, cost_usd, created_at)
        VALUES ('legacy-null', 1, 3, 12, 0.15, '2026-12-31T00:00:00Z')`;
    });
    const [after] = await aggregateMultipleSessionStats(["legacy-null"], 1);
    expect(after).toMatchObject({
      requestCount: 2,
      totalInputTokens: 32,
      totalCostUsd: "0.150000000000000",
      lastRequestAt: new Date("2026-12-31T00:00:00Z"),
    });
  });
});
