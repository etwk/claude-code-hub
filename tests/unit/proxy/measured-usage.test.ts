import { describe, expect, it } from "vitest";
import { parseUsageFromResponseText } from "@/app/v1/_lib/proxy/response-handler";
import { calculateRequestCost } from "@/lib/utils/cost-calculation";

const ocr = "/v1/ocr";
const audio = "/v1/audio/transcriptions";
const pageReply = {
  pages: [{ index: 1 }, { index: 7 }],
  usage_info: { pages_processed: 2, document_size_bytes: 4096 },
};
const speechReply = { text: "private transcript", duration: 10.0204 };
function parse(path: string, value: unknown, provider = "openai-compatible") {
  return parseUsageFromResponseText(JSON.stringify(value), provider, path);
}

describe("measured API usage", () => {
  it("charges two selected pages rather than the last index or original document size", () => {
    const result = parse(`${ocr}/`, pageReply);
    expect(result.usageMetrics).toEqual({ ocr_pages: 2 });
    expect(
      calculateRequestCost(result.usageMetrics!, { input_cost_per_page: 0.003 }).toString()
    ).toBe("0.006");
  });

  it("meters decoded audio to milliseconds without retaining the transcript", () => {
    const result = parse(audio, speechReply);
    expect(result.usageRecord).toEqual({ audio_seconds: 10.02 });
    expect(
      calculateRequestCost(result.usageMetrics!, { input_cost_per_audio_second: 0.0001 }).toString()
    ).toBe("0.001002");
    expect(parse(audio, { text: "", duration: 0.1258 }).usageMetrics).toEqual({
      audio_seconds: 0.126,
    });
  });

  it("preserves token rates on transcription providers that also report duration", () => {
    const { usageMetrics } = parse(audio, {
      ...speechReply,
      usage: { prompt_tokens: 10, completion_tokens: 4 },
    });
    expect(
      calculateRequestCost(usageMetrics!, {
        input_cost_per_token: 0.1,
        output_cost_per_token: 0.5,
      }).toString()
    ).toBe("3");
  });

  it("does not infer charges from unrelated or error fields", () => {
    for (const path of [
      "/v1/chat/completions",
      "/v1/embeddings",
      "/v1/audio/translations",
      "/v1/ocr/extra",
    ]) {
      expect(parse(path, { ...pageReply, ...speechReply }).usageMetrics).toBeNull();
    }
    expect(parse(ocr, pageReply, "claude").usageMetrics).toBeNull();
    expect(parse(audio, { ...speechReply, error: { message: "denied" } }).usageMetrics).toBeNull();
    expect(parse(ocr, { ...pageReply, error: { message: "denied" } }).usageMetrics).toBeNull();
    expect(parse(audio, { duration: 10 }).usageMetrics).toBeNull();
    expect(parse(ocr, { usage_info: { pages_processed: 1 } }).usageMetrics).toBeNull();
  });

  it.each([null, "2", true, 0, -1, 0.0001, Number.MAX_VALUE])(
    "rejects invalid measurements: %s",
    (value) => {
      expect(parse(audio, { ...speechReply, duration: value }).usageMetrics).toBeNull();
      expect(
        parse(ocr, { ...pageReply, usage_info: { pages_processed: value } }).usageMetrics
      ).toBeNull();
    }
  );

  it("does not charge for more pages than the response contains", () => {
    expect(
      parse(ocr, { ...pageReply, usage_info: { pages_processed: 63 } }).usageMetrics
    ).toBeNull();
  });
});
