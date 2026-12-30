import type { SQL } from "drizzle-orm";
import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres, { type Sql } from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { findAllLatestPricesPaginated, type PaginationParams } from "@/repository/model-price";

const dsn = process.env.DSN || process.env.DATABASE_URL;
let database: PostgresJsDatabase;
vi.mock("@/drizzle/db", () => ({ db: { execute: (query: SQL) => database.execute(query) } }));

describe.skipIf(!dsn)("model price pagination on PostgreSQL", () => {
  let client: Sql;

  beforeAll(async () => {
    client = postgres(dsn!, { max: 1 });
    // The unqualified repository query sees only this connection-local fixture.
    await client.unsafe(`
      SET search_path TO pg_temp, public;
      CREATE TEMP TABLE model_prices (
        id serial PRIMARY KEY,
        model_name varchar NOT NULL,
        price_data jsonb NOT NULL,
        source varchar(20) NOT NULL,
        created_at timestamptz,
        updated_at timestamptz
      );
      INSERT INTO model_prices (id, model_name, source, created_at, updated_at, price_data) VALUES
        (1, 'aurora', 'manual', '2026-04-02', '2026-05-06', '{"display_name":"Pinned Aurora"}'),
        (2, 'aurora', 'cloud', '2026-05-02', '2026-05-03', '{"vendor":"new"}'),
        (3, 'aurora', 'litellm', '2026-04-20', '2026-05-07', '{"display_name":"Classic Needle","vendor":"acme","litellm_provider":"legacy"}'),
        (4, 'beacon', 'litellm', '2026-05-01', '2026-05-05', '{"vendor":"acme","litellm_provider":"legacy"}'),
        (5, 'beacon', 'cloud', '2026-04-30', '2026-06-01', '{"vendor":"acme"}'),
        (6, 'cinder', 'cloud', '2026-05-01', '2026-05-04', '{"vendor":"acme"}'),
        (7, 'cinder', 'cloud', '2026-05-01', '2026-05-02', '{"vendor":"acme"}'),
        (8, 'cinder', 'cloud', NULL, '2026-06-01', '{"vendor":"acme"}'),
        (9, 'dawn', 'manual', '2026-05-01', NULL, '{}'),
        (10, 'legacy-only', 'litellm', '2026-04-30', '2026-05-01', '{"vendor":"acme","litellm_provider":"other"}'),
        (11, 'aurora', 'manual', '2026-04-01', '2026-05-09', '{"display_name":"Old Aurora Pin"}');
    `);
    database = drizzle(client);
  });

  afterAll(async () => {
    await client?.end();
  });

  it.each([
    { page: 1, ids: [1, 4] },
    { page: 2, ids: [7, 10] },
    { page: 3, ids: [9] },
    { page: 4, ids: [] },
  ])("orders winning rows and preserves totals on page $page", async ({ page, ids }) => {
    const result = await findAllLatestPricesPaginated({ page, pageSize: 2 });
    expect({ ...result, data: result.data.map((price) => price.id) }).toEqual({
      data: ids,
      total: 5,
      page,
      pageSize: 2,
      totalPages: 3,
    });
  });

  it.each<{
    scenario: string;
    filters: Omit<PaginationParams, "page" | "pageSize">;
    ids: number[];
  }>([
    { scenario: "manual source", filters: { source: "manual" }, ids: [1, 9] },
    { scenario: "cloud plus legacy", filters: { source: "cloud" }, ids: [4, 2, 7, 10] },
    { scenario: "legacy source only", filters: { source: "litellm" }, ids: [3, 4, 10] },
    { scenario: "vendor before deduplication", filters: { vendor: " acme " }, ids: [3, 4, 7, 10] },
    {
      scenario: "legacy provider before deduplication",
      filters: { litellmProvider: " legacy " },
      ids: [3, 4],
    },
    { scenario: "case-insensitive model name", filters: { search: " AURO " }, ids: [1] },
    { scenario: "SQL search wildcards", filters: { search: "leg_cy-%" }, ids: [10] },
    {
      scenario: "display name of an older matching price with combined filters",
      filters: {
        search: " NEEDLE ",
        source: "cloud",
        vendor: " acme ",
        litellmProvider: " legacy ",
      },
      ids: [3],
    },
    {
      scenario: "blank filters",
      filters: { search: " ", vendor: " ", litellmProvider: " " },
      ids: [1, 4, 7, 10, 9],
    },
    {
      scenario: "no matches after combining search and source",
      filters: { search: "needle", source: "manual" },
      ids: [],
    },
  ])("preserves $scenario", async ({ filters, ids }) => {
    const result = await findAllLatestPricesPaginated({ page: 1, pageSize: 10, ...filters });
    expect(result.data.map((price) => price.id)).toEqual(ids);
    expect(result.total).toBe(ids.length);
    expect(result.totalPages).toBe(ids.length === 0 ? 0 : 1);
  });
});
