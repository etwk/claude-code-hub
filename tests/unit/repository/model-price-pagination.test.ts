import { describe, expect, it, vi } from "vitest";
import { findAllLatestPricesPaginated } from "@/repository/model-price";

const execute = vi.hoisted(() => vi.fn());
vi.mock("@/drizzle/db", () => ({ db: { execute } }));

describe("findAllLatestPricesPaginated", () => {
  it("returns price rows without count metadata and preserves pagination metadata", async () => {
    const price = {
      id: 1,
      modelName: "aurora",
      priceData: { display_name: "Aurora", input_cost_per_token: 0.00001 },
      source: "manual",
      createdAt: "2026-04-02T00:00:00Z",
      updatedAt: "2026-05-06T00:00:00Z",
    };
    execute.mockResolvedValue([{ ...price, total: "3" }]);

    expect(await findAllLatestPricesPaginated({ page: 2, pageSize: 2 })).toEqual({
      data: [
        {
          ...price,
          createdAt: new Date(price.createdAt),
          updatedAt: new Date(price.updatedAt),
        },
      ],
      page: 2,
      pageSize: 2,
      total: 3,
      totalPages: 2,
    });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it.each([
    { total: 4, totalPages: 2 },
    { total: 0, totalPages: 0 },
  ])("returns an empty page with total $total and no synthetic price", async (counts) => {
    execute.mockResolvedValue([{ id: null, total: String(counts.total) }]);

    expect(await findAllLatestPricesPaginated({ page: 5, pageSize: 2 })).toEqual({
      data: [],
      page: 5,
      pageSize: 2,
      ...counts,
    });
    expect(execute).toHaveBeenCalledTimes(1);
  });
});
