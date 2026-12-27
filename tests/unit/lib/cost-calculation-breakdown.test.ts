import { describe, expect, test } from "vitest";
import {
  calculateRequestCost,
  calculateRequestCostBreakdown,
  matchLongContextPricing,
} from "@/lib/utils/cost-calculation";
import type { ModelPriceData } from "@/types/model-price";

function makePriceData(overrides: Partial<ModelPriceData> = {}): ModelPriceData {
  return {
    input_cost_per_token: 0.000003, // $3/MTok
    output_cost_per_token: 0.000015, // $15/MTok
    cache_creation_input_token_cost: 0.00000375, // 1.25x input
    cache_read_input_token_cost: 0.0000003, // 0.1x input
    ...overrides,
  };
}

describe("calculateRequestCostBreakdown", () => {
  test("basic input + output tokens", () => {
    const result = calculateRequestCostBreakdown(
      { input_tokens: 1000, output_tokens: 500 },
      makePriceData()
    );

    expect(result).toEqual({
      input: 0.003,
      input_token_cost: 0.003,
      output: 0.0075,
      cache_creation: 0,
      cache_creation_5m: 0,
      cache_creation_1h: 0,
      cache_read: 0,
      total: 0.0105,
    });
  });

  test("cache creation (5m + 1h) + cache read", () => {
    const result = calculateRequestCostBreakdown(
      {
        input_tokens: 100,
        output_tokens: 50,
        cache_creation_5m_input_tokens: 200,
        cache_creation_1h_input_tokens: 300,
        cache_read_input_tokens: 1000,
      },
      makePriceData({
        cache_creation_input_token_cost_above_1hr: 0.000006, // 2x input
      })
    );

    // cache_creation = 200 * 0.00000375 + 300 * 0.000006
    expect(result.cache_creation).toBeCloseTo(0.00255, 6);
    // cache_read = 1000 * 0.0000003
    expect(result.cache_read).toBeCloseTo(0.0003, 6);
    expect(result.total).toBeCloseTo(
      result.input + result.output + result.cache_creation + result.cache_read,
      10
    );
  });

  test("image tokens go to input/output buckets", () => {
    const result = calculateRequestCostBreakdown(
      {
        input_tokens: 100,
        output_tokens: 50,
        input_image_tokens: 500,
        output_image_tokens: 200,
      },
      makePriceData({
        input_cost_per_image_token: 0.00001,
        output_cost_per_image_token: 0.00005,
      })
    );

    expect(result.input_token_cost).toBe(0.0003);
    // input = 100 * 0.000003 + 500 * 0.00001
    expect(result.input).toBeCloseTo(0.0053, 6);
    // output = 50 * 0.000015 + 200 * 0.00005
    expect(result.output).toBeCloseTo(0.01075, 6);
    expect(result.total).toBe(0.01605);
  });

  describe("measured input pricing", () => {
    const legacyUsage = {
      input_tokens: 100,
      output_tokens: 50,
      cache_read_input_tokens: 100,
      output_image_tokens: 20,
    };
    const priceData = makePriceData({
      input_cost_per_request: 0.1,
      input_cost_per_page: 0.003,
      input_cost_per_audio_second: 0.0007,
      input_cost_per_character: 0.000025,
      input_cost_per_token_priority: 0.00002,
    });

    test.each([
      { unit: "OCR pages", usage: { ocr_pages: 2 }, raw: 0.006, total: "0.015" },
      { unit: "audio seconds", usage: { audio_seconds: 10.02 }, raw: 0.007014, total: "0.017535" },
      {
        unit: "input characters",
        usage: { input_characters: 25 },
        raw: 0.000625,
        total: "0.0015625",
      },
      {
        unit: "all measured units together",
        usage: { ocr_pages: 2, audio_seconds: 10.02, input_characters: 25 },
        raw: 0.013639,
        total: "0.0340975",
      },
    ])("bills $unit instead of token, cache, image and request fees", ({ usage, raw, total }) => {
      const billableUsage = { ...legacyUsage, ...usage };
      expect(
        calculateRequestCost(billableUsage, priceData, {
          multiplier: 2,
          groupMultiplier: 1.25,
          priorityServiceTierApplied: true,
        }).toString()
      ).toBe(total);
      expect(calculateRequestCostBreakdown(billableUsage, priceData)).toEqual({
        input: raw,
        input_token_cost: 0,
        output: 0,
        cache_creation: 0,
        cache_creation_5m: 0,
        cache_creation_1h: 0,
        cache_read: 0,
        total: raw,
      });
    });

    test.each([
      {
        unit: "a missing matching rate",
        usage: { audio_seconds: 4 },
        rates: { input_cost_per_page: 1 },
      },
      { unit: "missing measurements", usage: {}, rates: { input_cost_per_page: 1 } },
      { unit: "fractional pages", usage: { ocr_pages: 1.5 }, rates: { input_cost_per_page: 1 } },
      {
        unit: "invalid seconds",
        usage: { audio_seconds: Infinity },
        rates: { input_cost_per_audio_second: 1 },
      },
      { unit: "an invalid rate", usage: { ocr_pages: 2 }, rates: { input_cost_per_page: -1 } },
    ])("retains legacy charges with $unit", ({ usage, rates }) => {
      const billableUsage = { ...usage, input_tokens: 100, output_tokens: 50 };
      const prices = makePriceData({ ...rates, input_cost_per_request: 0.02 });
      expect(calculateRequestCost(billableUsage, prices).toString()).toBe("0.02105");
      expect(calculateRequestCostBreakdown(billableUsage, prices)).toMatchObject({
        input: 0.0203,
        input_token_cost: 0.0003,
        output: 0.00075,
        total: 0.02105,
      });
    });

    test.each([
      { characters: undefined, rate: 0.000025 },
      { characters: 0, rate: 0.000025 },
      { characters: -1, rate: 0.000025 },
      { characters: 1.5, rate: 0.000025 },
      { characters: Number.MAX_SAFE_INTEGER + 1, rate: 0.000025 },
      { characters: Infinity, rate: 0.000025 },
      { characters: 25, rate: undefined },
      { characters: 25, rate: -0.000025 },
      { characters: 25, rate: Infinity },
    ])(
      "retains legacy charges with $characters characters at rate $rate",
      ({ characters, rate }) => {
        const usage = { input_tokens: 100, input_characters: characters };
        const prices = { ...priceData, input_cost_per_character: rate };
        expect(calculateRequestCost(usage, prices).toString()).toBe("0.1003");
        expect(calculateRequestCostBreakdown(usage, prices)).toMatchObject({
          input: 0.1003,
          input_token_cost: 0.0003,
          total: 0.1003,
        });
      }
    );

    test.each([
      { usage: { ocr_pages: 2 }, rate: { input_cost_per_page: 0 } },
      { usage: { input_characters: 25 }, rate: { input_cost_per_character: 0 } },
    ])("an explicit zero measured rate $rate suppresses legacy fees", ({ usage, rate }) => {
      const billableUsage = { ...legacyUsage, ...usage };
      const prices = { ...priceData, ...rate };
      expect(calculateRequestCost(billableUsage, prices).isZero()).toBe(true);
      expect(calculateRequestCostBreakdown(billableUsage, prices).total).toBe(0);
    });

    test.each([
      { usage: { audio_seconds: 10.25 }, prices: { input_cost_per_audio_second: 1.25e-16 } },
      { usage: { input_characters: 11 }, prices: { input_cost_per_character: 1.25e-16 } },
    ])(
      "retains sub-scale rates $prices until quantity and both multipliers are applied",
      ({ usage, prices }) => {
        expect(calculateRequestCostBreakdown(usage, prices).input).toBe(1e-15);
        expect(
          calculateRequestCost(usage, prices, {
            multiplier: 2,
            groupMultiplier: 1.4,
          }).toString()
        ).toBe("0.000000000000004");
      }
    );
  });

  test("context1mApplied alone does not change breakdown without explicit long-context price fields", () => {
    const result = calculateRequestCostBreakdown(
      {
        input_tokens: 300000, // crosses 200k threshold
        output_tokens: 100,
      },
      makePriceData(),
      true // context1mApplied
    );

    expect(result.input).toBeCloseTo(0.9, 6);
    expect(result.input_token_cost).toBe(0.9);
    expect(result.output).toBeCloseTo(0.0015, 6);
  });

  test("200k tier pricing (Gemini style)", () => {
    const result = calculateRequestCostBreakdown(
      {
        input_tokens: 300000, // crosses 200k threshold
        output_tokens: 100,
      },
      makePriceData({
        input_cost_per_token_above_200k_tokens: 0.000006, // 2x base for >200k
      })
    );

    // input: 300000 * 0.000006 = 1.8 (all tokens at above-200k rate when context > 200K)
    expect(result.input).toBeCloseTo(1.8, 4);
    expect(result.input_token_cost).toBe(1.8);
  });

  test("uses priority long-context pricing fields in breakdown when available", () => {
    const result = calculateRequestCostBreakdown(
      {
        input_tokens: 272001,
        output_tokens: 2,
        cache_read_input_tokens: 10,
      },
      makePriceData({
        mode: "responses",
        model_family: "gpt",
        input_cost_per_token_priority: 2,
        output_cost_per_token_priority: 20,
        cache_read_input_token_cost_priority: 0.2,
        input_cost_per_token_above_272k_tokens: 5,
        output_cost_per_token_above_272k_tokens: 50,
        cache_read_input_token_cost_above_272k_tokens: 0.5,
        input_cost_per_token_above_272k_tokens_priority: 7,
        output_cost_per_token_above_272k_tokens_priority: 70,
        cache_read_input_token_cost_above_272k_tokens_priority: 0.7,
      }),
      false,
      true
    );

    expect(result.input).toBe(1904007);
    expect(result.input_token_cost).toBe(1904007);
    expect(result.output).toBe(140);
    expect(result.cache_read).toBe(7);
    expect(result.total).toBe(1904154);
  });

  test("falls back to regular long-context pricing in breakdown when priority long-context fields are absent", () => {
    const result = calculateRequestCostBreakdown(
      {
        input_tokens: 272001,
        output_tokens: 2,
        cache_read_input_tokens: 10,
      },
      makePriceData({
        mode: "responses",
        model_family: "gpt",
        input_cost_per_token_priority: 2,
        output_cost_per_token_priority: 20,
        cache_read_input_token_cost_priority: 0.2,
        input_cost_per_token_above_272k_tokens: 5,
        output_cost_per_token_above_272k_tokens: 50,
        cache_read_input_token_cost_above_272k_tokens: 0.5,
        input_cost_per_token_above_272k_tokens_priority: undefined,
        output_cost_per_token_above_272k_tokens_priority: undefined,
        cache_read_input_token_cost_above_272k_tokens_priority: undefined,
      }),
      false,
      true
    );

    expect(result.input).toBe(1360005);
    expect(result.input_token_cost).toBe(1360005);
    expect(result.output).toBe(100);
    expect(result.cache_read).toBe(5);
    expect(result.total).toBe(1360110);
  });

  test("categories sum to total", () => {
    const result = calculateRequestCostBreakdown(
      {
        input_tokens: 5000,
        output_tokens: 2000,
        cache_creation_input_tokens: 1000,
        cache_read_input_tokens: 3000,
      },
      makePriceData()
    );

    const sum = result.input + result.output + result.cache_creation + result.cache_read;
    expect(result.total).toBeCloseTo(sum, 10);
  });

  test("zero usage returns all zeros", () => {
    const result = calculateRequestCostBreakdown({}, makePriceData());

    expect(result).toEqual({
      input: 0,
      input_token_cost: 0,
      output: 0,
      cache_creation: 0,
      cache_creation_5m: 0,
      cache_creation_1h: 0,
      cache_read: 0,
      total: 0,
    });
  });

  test("per-request cost goes to input bucket", () => {
    const result = calculateRequestCostBreakdown(
      { input_tokens: 0 },
      makePriceData({ input_cost_per_request: 0.01 })
    );

    expect(result.input).toBeCloseTo(0.01, 6);
    expect(result.input_token_cost).toBe(0);
    expect(result.total).toBeCloseTo(0.01, 6);
  });

  test("request fees do not inflate the input-token subtotal", () => {
    const result = calculateRequestCostBreakdown(
      { input_tokens: 1000, cache_read_input_tokens: 1000 },
      makePriceData({ input_cost_per_request: 0.01 })
    );

    expect(result).toEqual({
      input: 0.013,
      input_token_cost: 0.003,
      output: 0,
      cache_creation: 0,
      cache_creation_5m: 0,
      cache_creation_1h: 0,
      cache_read: 0.0003,
      total: 0.0133,
    });
  });

  test("input-token subtotal uses priority pricing without request fees", () => {
    const result = calculateRequestCostBreakdown(
      { input_tokens: 1000 },
      makePriceData({
        input_cost_per_token_priority: 0.000006,
        input_cost_per_request: 0.01,
      }),
      { priorityServiceTierApplied: true }
    );

    expect(result.input_token_cost).toBe(0.006);
    expect(result.input).toBe(0.016);
    expect(result.total).toBe(0.016);
  });

  test("cache_creation_input_tokens distributed by cache_ttl", () => {
    // When only cache_creation_input_tokens is set (no 5m/1h split),
    // it should be assigned based on cache_ttl
    const result = calculateRequestCostBreakdown(
      {
        input_tokens: 0,
        output_tokens: 0,
        cache_creation_input_tokens: 1000,
        cache_ttl: "1h",
      },
      makePriceData({
        cache_creation_input_token_cost_above_1hr: 0.000006,
      })
    );

    // 1000 tokens should go to 1h tier at 0.000006
    expect(result.cache_creation).toBeCloseTo(0.006, 6);
  });

  test("long_context_pricing uses full-request premium prices after threshold", () => {
    const priceData = makePriceData({
      long_context_pricing: {
        threshold_tokens: 272000,
        scope: "request",
        input_multiplier: 2,
        output_multiplier: 1.5,
        cache_read_input_multiplier: 2,
      },
    });

    const usage = {
      input_tokens: 272001,
      output_tokens: 100,
      cache_read_input_tokens: 50,
    };
    const match = matchLongContextPricing(usage, priceData);

    expect(match).not.toBeNull();

    const cost = calculateRequestCost(usage, priceData, {
      multiplier: 1,
      context1mApplied: false,
      longContextPricing: match?.pricing ?? null,
    });

    expect(cost.toNumber()).toBeCloseTo(1.634286, 6);
    const breakdown = calculateRequestCostBreakdown(usage, priceData, {
      longContextPricing: match?.pricing ?? null,
    });
    expect(breakdown).toEqual({
      input: 1.632006,
      input_token_cost: 1.632006,
      output: 0.00225,
      cache_creation: 0,
      cache_creation_5m: 0,
      cache_creation_1h: 0,
      cache_read: 0.00003,
      total: 1.634286,
    });
  });

  test("long_context_pricing threshold is exclusive at exactly 272000 tokens", () => {
    const priceData = makePriceData({
      long_context_pricing: {
        threshold_tokens: 272000,
        scope: "request",
        input_multiplier: 2,
      },
    });

    const match = matchLongContextPricing(
      {
        input_tokens: 272000,
        output_tokens: 10,
      },
      priceData
    );

    expect(match).toBeNull();
  });
});
