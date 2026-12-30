import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const dsn = process.env.DSN ?? process.env.DATABASE_URL;

describe.skipIf(!dsn)("dashboard daily rankings", () => {
  let client: ReturnType<typeof postgres>;
  let findRankings: typeof import("@/repository/leaderboard").findDashboardRankings;

  beforeAll(async () => {
    if (!dsn || !/test/i.test(new URL(dsn).pathname)) throw new Error("Test database required");
    client = postgres(dsn, { max: 1 });
    const db = drizzle(client);
    // The test setup can preload the repository through the Redis barrel.
    vi.resetModules();
    vi.doMock("@/drizzle/db", () => ({ db }));
    ({ findDashboardRankings: findRankings } = await import("@/repository/leaderboard"));
    await client`CREATE TEMP TABLE users (id int PRIMARY KEY, name text, deleted_at timestamptz)`;
    await client`CREATE TEMP TABLE providers (LIKE users INCLUDING ALL)`;
    await client`CREATE TEMP TABLE usage_ledger (
      user_id int, final_provider_id int, model text, original_model text, cost_usd numeric,
      endpoint text, input_tokens int DEFAULT 3, output_tokens int DEFAULT 7,
      cache_creation_input_tokens int DEFAULT 1, cache_read_input_tokens int,
      created_at timestamptz DEFAULT now(), blocked_by text, is_replay boolean DEFAULT false
    )`;
    await client`INSERT INTO users SELECT n, 'u'||n, CASE WHEN n=5 THEN now() END FROM generate_series(1,5) n`;
    await client`INSERT INTO providers SELECT n, 'p'||n, CASE WHEN n=4 THEN now() END FROM generate_series(1,5) n`;
    await client`INSERT INTO usage_ledger (user_id,final_provider_id,model,original_model,cost_usd) VALUES
      (1,1,'r1','a',1), (2,2,'r2',NULL,2), (3,3,'r3','b',3), (4,4,'r4','b',4), (5,5,'r5','a',5),
      (1,1,NULL,'a',0.25), (2,2,'','c',0.5)`;
    await client`INSERT INTO usage_ledger (user_id,final_provider_id,model,cost_usd,endpoint,is_replay,blocked_by,created_at) VALUES
      (1,1,'excluded',100,'/v1/RESPONSES/COMPACT/',false,NULL,now()),
      (1,1,'excluded',100,NULL,true,NULL,now()),
      (1,1,'excluded',100,NULL,false,'guard',now()),
      (1,1,'excluded',100,NULL,false,NULL,now()-interval '2 days')`;
  });

  afterAll(async () => {
    vi.doUnmock("@/drizzle/db");
    await client?.end();
  });

  it("keeps independent deletion filters and excludes nonbillable or historical rows", async () => {
    const cards = await findRankings("UTC", "redirected");
    expect(cards.user.map((r) => [r.id, r.totalCost])).toEqual([
      ["user-4", 4],
      ["user-3", 3],
      ["user-2", 2.5],
    ]);
    expect(cards.provider.map((r) => [r.name, r.totalCost])).toEqual([
      ["p5", 5],
      ["p3", 3],
      ["p2", 2.5],
    ]);
    expect(cards.model.map((r) => [r.name, r.totalCost])).toEqual([
      ["r5", 5],
      ["r4", 4],
      ["r3", 3],
    ]);
  });

  it("groups by original billing model with null fallback and exact token sums", async () => {
    const { model } = await findRankings("Asia/Shanghai", "original");
    expect(model).toEqual([
      { id: "model-b", name: "b", totalCost: 7, totalTokens: 22, totalRequests: 2 },
      { id: "model-a", name: "a", totalCost: 6.25, totalTokens: 33, totalRequests: 3 },
      { id: "model-r2", name: "r2", totalCost: 2, totalTokens: 11, totalRequests: 1 },
    ]);
  });
});
