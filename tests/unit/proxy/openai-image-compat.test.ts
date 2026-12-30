import { describe, expect, it } from "vitest";
import type { Provider } from "@/types/provider";
import {
  buildOpenAIImageLogicalBody,
  parseOpenAIImageMultipartMetadata,
  sanitizeGenerationsRequestForProvider,
  cloneOpenAIImageRequestMetadata,
  rememberOriginalOpenAIImageMultipart,
  serializeOpenAIImageMultipartRequest,
  setOpenAIImageMultipartModel,
  syncOpenAIImageMultipartFromLogicalBody,
  validateOpenAIImageRequest,
  type OpenAIImageRequestMetadata,
} from "@/app/v1/_lib/proxy/openai-image-compat";

function createProvider(name: string, url: string): Provider {
  return {
    id: 1,
    name,
    url,
    key: "test-key",
    providerType: "openai-compatible",
  } as unknown as Provider;
}

function buildPngBytes(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(33);
  bytes.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  bytes.set([0, 0, 0, 13], 8);
  bytes.set([73, 72, 68, 82], 12);
  bytes[16] = (width >>> 24) & 0xff;
  bytes[17] = (width >>> 16) & 0xff;
  bytes[18] = (width >>> 8) & 0xff;
  bytes[19] = width & 0xff;
  bytes[20] = (height >>> 24) & 0xff;
  bytes[21] = (height >>> 16) & 0xff;
  bytes[22] = (height >>> 8) & 0xff;
  bytes[23] = height & 0xff;
  bytes.set([8, 6, 0, 0, 0], 24);
  return bytes;
}

function createPngFile(name: string, width: number, height: number): File {
  return new File([buildPngBytes(width, height)], name, { type: "image/png" });
}

async function createMultipartMetadata(parts: {
  pathname: string;
  fields?: Array<[string, string]>;
  files?: Array<[string, File]>;
}): Promise<OpenAIImageRequestMetadata> {
  const formData = new FormData();
  for (const [name, value] of parts.fields ?? []) {
    formData.append(name, value);
  }
  for (const [name, file] of parts.files ?? []) {
    formData.append(name, file, file.name);
  }

  const request = new Request(`https://proxy.example.com${parts.pathname}`, {
    method: "POST",
    body: formData,
  });

  const metadata = await parseOpenAIImageMultipartMetadata(
    request,
    parts.pathname,
    request.headers.get("content-type")
  );

  if (!metadata) {
    throw new Error("Expected multipart metadata to be parsed");
  }

  return metadata;
}

describe("openai-image-compat - generations constraints", () => {
  it("accepts GPT image variant rendering options", async () => {
    const result = await validateOpenAIImageRequest({
      pathname: "/v1/images/generations",
      body: {
        model: "gpt-image-2.6-flare",
        prompt: "otter",
        output_format: "png",
        quality: "low",
        size: "1024x1024",
        stream: true,
      },
    });

    expect(result.ok).toBe(true);
  });

  it.each(["gpt-image", "vendor-gpt-image-2.6"])(
    "does not grant GPT rendering options to %s",
    async (model) => {
      const result = await validateOpenAIImageRequest({
        pathname: "/v1/images/generations",
        body: { model, prompt: "otter", output_format: "png" },
      });

      expect(result.ok).toBe(false);
      expect(result.message).toContain("output_format");
    }
  );

  it.each(["gpt-image-1.5", "gpt-image-2.6-flare"])(
    "rejects %s generations with response_format",
    async (model) => {
      const result = await validateOpenAIImageRequest({
        pathname: "/v1/images/generations",
        body: { model, prompt: "otter", response_format: "url" },
      });

      expect(result.ok).toBe(false);
      expect(result.message).toContain("response_format");
    }
  );

  it("rejects transparent background with jpeg output", async () => {
    const result = await validateOpenAIImageRequest({
      pathname: "/v1/images/generations",
      body: {
        model: "gpt-image-1",
        prompt: "otter",
        background: "transparent",
        output_format: "jpeg",
      },
    });

    expect(result.ok).toBe(false);
    expect(result.message).toContain("transparent background");
  });

  it("rejects dall-e-3 n values other than 1", async () => {
    const result = await validateOpenAIImageRequest({
      pathname: "/v1/images/generations",
      body: {
        model: "dall-e-3",
        prompt: "otter",
        n: 2,
      },
    });

    expect(result.ok).toBe(false);
    expect(result.message).toContain("n=1");
  });

  it("rejects invalid prompt length for dall-e-2", async () => {
    const result = await validateOpenAIImageRequest({
      pathname: "/v1/images/generations",
      body: {
        model: "dall-e-2",
        prompt: "x".repeat(1001),
      },
    });

    expect(result.ok).toBe(false);
    expect(result.message).toContain("1000");
  });

  it("accepts valid implicit dall-e-2 generations requests", async () => {
    const result = await validateOpenAIImageRequest({
      pathname: "/v1/images/generations",
      body: {
        prompt: "otter",
        response_format: "url",
        size: "1024x1024",
      },
    });

    expect(result.ok).toBe(true);
  });

  it("treats chatgpt-image-latest as a GPT image model on generations", async () => {
    const result = await validateOpenAIImageRequest({
      pathname: "/v1/images/generations",
      body: {
        model: "chatgpt-image-latest",
        prompt: "otter",
        output_format: "png",
      },
    });

    expect(result.ok).toBe(true);
  });

  it("fails open for gpt-image-2 until the API reference documents its matrix", async () => {
    const result = await validateOpenAIImageRequest({
      pathname: "/v1/images/generations",
      body: {
        model: "gpt-image-2",
        prompt: "otter",
        background: "transparent",
        output_format: "png",
        size: "2048x2048",
        response_format: "url",
      },
    });

    expect(result.ok).toBe(true);
  });
});

describe("openai-image-compat - Ming Image 0.2 Design", () => {
  const model = "ming-image-0.2-design";
  const prompt = "a kingfisher";
  const generate = (options: Record<string, unknown>) =>
    validateOpenAIImageRequest({
      pathname: "/v1/images/generations",
      body: { model, prompt, ...options },
    });

  async function edit(fields: Array<[string, string]>, files: Array<[string, File]>) {
    const pathname = "/v1/images/edits";
    const metadata = await createMultipartMetadata({
      pathname,
      fields: [["model", model], ["prompt", prompt], ...fields],
      files,
    });
    return validateOpenAIImageRequest({ pathname, body: {}, imageRequestMetadata: metadata });
  }

  it.each([
    "auto",
    "1024x1024",
    "1152x864",
    "864x1152",
    "1248x832",
    "832x1248",
    "1280x720",
    "720x1280",
    "1536x1024",
    "1024x1536",
    "2048x2048",
    "2432x1824",
    "1824x2432",
    "2496x1664",
    "1664x2496",
    "2560x1440",
    "1440x2560",
  ])("accepts %s with transparent WebP and a reproducible seed", async (size) => {
    const result = await generate({
      size,
      background: "transparent",
      output_format: "webp",
      output_compression: 90,
      response_format: "b64_json",
      seed: 4294967295,
      n: 1,
      stream: false,
    });
    expect(result.ok).toBe(true);
  });

  it("counts prompt characters as code points, not UTF-16 units", async () => {
    const boundary = "𠮷".repeat(32768);
    expect((await generate({ prompt: boundary })).ok).toBe(true);
    expect((await generate({ prompt: `${boundary}a` })).ok).toBe(false);
  });

  it.each([
    { size: "1792x1024" },
    { n: 2 },
    { stream: true },
    { partial_images: 1 },
    { response_format: "url" },
    { output_format: "gif" },
    { background: "blue" },
    { output_compression: -1 },
    { size: "constructor" },
    { output_format: "jpeg", background: "transparent" },
    { output_compression: 90.5 },
    { seed: -1 },
    { seed: 4294967296 },
    { prompt: "   " },
  ])("rejects unsupported generation options %j", async (options) => {
    expect((await generate(options)).ok).toBe(false);
  });

  it.each(["ming-image-0.2-design-extra", "vendor/ming-image-0.2-design", "gpt-image-1"])(
    "does not extend Ming sizes to %s",
    async (otherModel) => {
      expect((await generate({ model: otherModel, size: "1280x720" })).ok).toBe(false);
    }
  );

  it("rejects JSON edits even when an image reference is present", async () => {
    const result = await validateOpenAIImageRequest({
      pathname: "/v1/images/edits",
      body: { model, prompt, images: [{ file_id: "file-1" }] },
    });
    expect(result.ok).toBe(false);
    expect(result.message).toContain("multipart/form-data");
  });

  const source = createPngFile("source.png", 48, 32);
  it.each(["image", "image[]"])("accepts one %s file and auto-sized JPEG output", async (name) => {
    const result = await edit(
      [
        ["size", "auto"],
        ["output_format", "jpeg"],
        ["output_compression", "0"],
        ["seed", "0"],
        ["stream", "false"],
        ["quality", "high"],
        ["response_format", "b64_json"],
      ],
      [[name, source]]
    );
    expect(result.ok).toBe(true);
  });

  it("accepts PNG edits with compatibility hints but no explicit size", async () => {
    const result = await edit(
      [
        ["input_fidelity", "high"],
        ["output_format", "png"],
        ["background", "transparent"],
      ],
      [["image", source]]
    );
    expect(result.ok).toBe(true);
  });

  it("rejects missing and empty edit uploads", async () => {
    expect((await edit([], [])).ok).toBe(false);
    expect((await edit([], [["image", new File([], "empty.png")]])).ok).toBe(false);
  });

  it.each(["image[]", "mask", "attachment"])("rejects an extra %s file", async (name) => {
    const result = await edit(
      [],
      [
        ["image", source],
        [name, source],
      ]
    );
    expect(result.ok).toBe(false);
  });

  it.each([
    ["size", "1024x1024"],
    ["output_compression", "101"],
    ["seed", "0xff"],
    ["stream", "true"],
    ["mask", "file-id"],
    ["prompt", "duplicate"],
  ])("rejects invalid multipart %s", async (field, value) => {
    expect((await edit([[field, value]], [["image", source]])).ok).toBe(false);
  });
});

describe("openai-image-compat - edits constraints", () => {
  it("accepts JSON edits rendering options for a new GPT image version", async () => {
    const result = await validateOpenAIImageRequest({
      pathname: "/v1/images/edits",
      body: {
        model: "gpt-image-2.6",
        prompt: "edit this",
        images: [{ file_id: "file-1" }],
        output_format: "webp",
        quality: "high",
      },
    });

    expect(result.ok).toBe(true);
  });

  it("preserves the gpt-image-2 fail-open exception for JSON edit image counts", async () => {
    const result = await validateOpenAIImageRequest({
      pathname: "/v1/images/edits",
      body: {
        model: "gpt-image-2",
        prompt: "edit this",
        images: Array.from({ length: 17 }, (_, index) => ({ file_id: `file-${index}` })),
      },
    });

    expect(result.ok).toBe(true);
  });

  it.each(["gpt-image-1.5", "gpt-image-2"])(
    "rejects %s JSON edit requests without images",
    async (model) => {
      const result = await validateOpenAIImageRequest({
        pathname: "/v1/images/edits",
        body: { model, prompt: "edit this" },
      });

      expect(result.ok).toBe(false);
      expect(result.message).toContain("images");
    }
  );

  it("rejects masks that provide both file_id and image_url", async () => {
    const result = await validateOpenAIImageRequest({
      pathname: "/v1/images/edits",
      body: {
        model: "gpt-image-1.5",
        prompt: "edit this",
        images: [{ file_id: "file-1" }],
        mask: {
          file_id: "mask-file",
          image_url: "https://example.com/mask.png",
        },
      },
    });

    expect(result.ok).toBe(false);
    expect(result.message).toContain("mask");
  });

  it("rejects dall-e-3 on /images/edits", async () => {
    const result = await validateOpenAIImageRequest({
      pathname: "/v1/images/edits",
      body: {
        model: "dall-e-3",
        prompt: "edit this",
        images: [{ file_id: "file-1" }],
      },
    });

    expect(result.ok).toBe(false);
    expect(result.message).toContain("dall-e-3");
  });

  it.each(["gpt-image-1.5", "gpt-image-2.6-sunburst"])(
    "rejects %s JSON edits with more than 16 input images",
    async (model) => {
      const images = Array.from({ length: 17 }, (_, index) => ({
        image_url: `https://example.com/${index}.png`,
      }));

      const result = await validateOpenAIImageRequest({
        pathname: "/v1/images/edits",
        body: { model, prompt: "edit this", images },
      });

      expect(result.ok).toBe(false);
      expect(result.message).toContain("16");
    }
  );

  it.each(["gpt-image-1.5", "gpt-image-2"])(
    "rejects %s multipart edits without input images",
    async (model) => {
      const metadata = await createMultipartMetadata({
        pathname: "/v1/images/edits",
        fields: [
          ["model", model],
          ["prompt", "edit this"],
        ],
      });

      const result = await validateOpenAIImageRequest({
        pathname: "/v1/images/edits",
        body: {},
        imageRequestMetadata: metadata,
      });

      expect(result.ok).toBe(false);
      expect(result.message).toContain("image");
    }
  );

  it("rejects repeated multipart prompt fields", async () => {
    const metadata = await createMultipartMetadata({
      pathname: "/v1/images/edits",
      fields: [
        ["model", "gpt-image-1.5"],
        ["prompt", "safe text"],
        ["prompt", "blocked text"],
      ],
      files: [["image[]", createPngFile("source.png", 32, 32)]],
    });

    const result = await validateOpenAIImageRequest({
      pathname: "/v1/images/edits",
      body: {},
      imageRequestMetadata: metadata,
    });

    expect(result.ok).toBe(false);
    expect(result.message).toContain('multipart field "prompt"');
  });

  it.each(["gpt-image-1.5", "gpt-image-2.6-sunburst"])(
    "accepts valid multipart edits for %s",
    async (model) => {
      const metadata = await createMultipartMetadata({
        pathname: "/v1/images/edits",
        fields: [
          ["model", model],
          ["prompt", "edit this"],
          ["output_format", "png"],
          ["size", "1024x1024"],
          ["stream", "true"],
        ],
        files: [["image[]", createPngFile("source.png", 32, 32)]],
      });

      const result = await validateOpenAIImageRequest({
        pathname: "/v1/images/edits",
        body: {},
        imageRequestMetadata: metadata,
      });

      expect(result.ok).toBe(true);
    }
  );

  it("preserves the gpt-image-2 fail-open exception for multipart edit image counts", async () => {
    const metadata = await createMultipartMetadata({
      pathname: "/v1/images/edits",
      fields: [
        ["model", "gpt-image-2"],
        ["prompt", "edit this"],
      ],
      files: Array.from({ length: 17 }, (_, index) => [
        "image[]",
        createPngFile(`source-${index}.png`, 32, 32),
      ]),
    });

    const result = await validateOpenAIImageRequest({
      pathname: "/v1/images/edits",
      body: {},
      imageRequestMetadata: metadata,
    });

    expect(result.ok).toBe(true);
  });

  it("rejects multipart GPT image variants with more than 16 input images", async () => {
    const metadata = await createMultipartMetadata({
      pathname: "/v1/images/edits",
      fields: [
        ["model", "gpt-image-2.6-sunburst"],
        ["prompt", "edit this"],
      ],
      files: Array.from({ length: 17 }, (_, index) => [
        "image[]",
        createPngFile(`source-${index}.png`, 32, 32),
      ]),
    });

    const result = await validateOpenAIImageRequest({
      pathname: "/v1/images/edits",
      body: {},
      imageRequestMetadata: metadata,
    });

    expect(result.ok).toBe(false);
    expect(result.message).toContain("16");
  });
});

describe("openai-image-compat - variations constraints", () => {
  it("rejects non-multipart variation requests", async () => {
    const result = await validateOpenAIImageRequest({
      pathname: "/v1/images/variations",
      body: { image: "x" },
    });

    expect(result.ok).toBe(false);
    expect(result.message).toContain("multipart/form-data");
  });

  it.each(["gpt-image-1.5", "gpt-image-2.6-flare", "ming-image-0.2-design"])(
    "rejects %s on the dall-e-2-only variations endpoint",
    async (model) => {
      const metadata = await createMultipartMetadata({
        pathname: "/v1/images/variations",
        fields: [["model", model]],
        files: [["image", createPngFile("square.png", 32, 32)]],
      });

      const result = await validateOpenAIImageRequest({
        pathname: "/v1/images/variations",
        body: {},
        imageRequestMetadata: metadata,
      });

      expect(result.ok).toBe(false);
      expect(result.message).toContain("dall-e-2");
    }
  );

  it("rejects non-PNG variation files", async () => {
    const metadata = await createMultipartMetadata({
      pathname: "/v1/images/variations",
      files: [["image", new File(["gif"], "image.gif", { type: "image/gif" })]],
    });

    const result = await validateOpenAIImageRequest({
      pathname: "/v1/images/variations",
      body: {},
      imageRequestMetadata: metadata,
    });

    expect(result.ok).toBe(false);
    expect(result.message).toContain("PNG");
  });

  it("rejects non-square PNG variation files", async () => {
    const metadata = await createMultipartMetadata({
      pathname: "/v1/images/variations",
      files: [["image", createPngFile("wide.png", 64, 32)]],
    });

    const result = await validateOpenAIImageRequest({
      pathname: "/v1/images/variations",
      body: {},
      imageRequestMetadata: metadata,
    });

    expect(result.ok).toBe(false);
    expect(result.message).toContain("square");
  });

  it("accepts valid square PNG variation files", async () => {
    const metadata = await createMultipartMetadata({
      pathname: "/v1/images/variations",
      files: [["image", createPngFile("square.png", 64, 64)]],
    });

    const result = await validateOpenAIImageRequest({
      pathname: "/v1/images/variations",
      body: {},
      imageRequestMetadata: metadata,
    });

    expect(result.ok).toBe(true);
  });
});

describe("openai-image-compat - multipart helpers", () => {
  it("parses multipart model fields and serializes rewritten models", async () => {
    const metadata = await createMultipartMetadata({
      pathname: "/v1/images/edits",
      fields: [
        ["model", "gpt-image-1.5"],
        ["prompt", "edit this"],
      ],
      files: [["image[]", createPngFile("source.png", 32, 32)]],
    });

    setOpenAIImageMultipartModel(metadata, "redirected-model");
    const serialized = serializeOpenAIImageMultipartRequest(metadata);
    const bodyText = await new Response(serialized.body).text();

    expect(serialized.contentType).toContain("multipart/form-data");
    expect(bodyText).toContain('name="model"');
    expect(bodyText).toContain("redirected-model");
  });
});

describe("openai-image-compat - provider sanitizer", () => {
  it("strips response_format for YunAI Azure generations requests", () => {
    const body: Record<string, unknown> = {
      prompt: "otter",
      response_format: "url",
    };

    const stripped = sanitizeGenerationsRequestForProvider(
      body,
      createProvider("YunAI Azure", "https://yunai.azure.example.com/openai")
    );

    expect(stripped).toBe(true);
    expect(body.response_format).toBeUndefined();
  });

  it("keeps response_format for other providers", () => {
    const body: Record<string, unknown> = {
      prompt: "otter",
      response_format: "url",
    };

    const stripped = sanitizeGenerationsRequestForProvider(
      body,
      createProvider("Regular OpenAI", "https://api.example.com/openai")
    );

    expect(stripped).toBe(false);
    expect(body.response_format).toBe("url");
  });
});

describe("openai-image-compat - multipart round-trip", () => {
  it("invalidates a cached wire variant when changed text, files, or deletions are forwarded", async () => {
    const originalForm = new FormData();
    originalForm.append("model", "gpt-image-1");
    originalForm.append(
      "image[]",
      new File([new Uint8Array([0x00, 0xff])], "first.png", { type: "image/png" })
    );
    originalForm.append("prompt", "initial");
    originalForm.append(
      "mask",
      new File([new Uint8Array([0x01])], "mask.png", { type: "image/png" })
    );
    const source = new Request("https://proxy.test/v1/images/edits", {
      method: "POST",
      body: originalForm,
    });
    const raw = await source.clone().arrayBuffer();
    const original = (await parseOpenAIImageMultipartMetadata(
      source,
      "/v1/images/edits",
      source.headers.get("content-type"),
      true
    ))!;
    rememberOriginalOpenAIImageMultipart(original, raw);
    const first = cloneOpenAIImageRequestMetadata(original)!;
    syncOpenAIImageMultipartFromLogicalBody(first, {
      ...buildOpenAIImageLogicalBody(first),
      prompt: "edited",
    });
    const firstWire = serializeOpenAIImageMultipartRequest(first, raw);
    expect(firstWire.body).not.toBe(raw);

    const next = cloneOpenAIImageRequestMetadata(original)!;
    const file = next.parts.find((part) => part.kind === "file" && part.name === "image[]");
    if (file?.kind !== "file") throw new Error("Missing image part");
    file.value = new File([new Uint8Array([0xff, 0x7f])], "first.png", { type: "image/png" });
    const logical = buildOpenAIImageLogicalBody(next);
    delete logical.mask;
    logical.prompt = "edited";
    syncOpenAIImageMultipartFromLogicalBody(next, logical);
    const nextWire = serializeOpenAIImageMultipartRequest(next, raw);
    const nextForm = await new Response(nextWire.body, {
      headers: { "content-type": nextWire.contentType },
    }).formData();
    expect(nextForm.get("mask")).toBeNull();
    expect(nextForm.get("prompt")).toBe("edited");
    const effectiveFile = nextForm.get("image[]");
    if (!effectiveFile || typeof effectiveFile === "string")
      throw new Error("Missing rewritten image part");
    expect(new Uint8Array(await effectiveFile.arrayBuffer())).toEqual(new Uint8Array([0xff, 0x7f]));
    expect(serializeOpenAIImageMultipartRequest(original, raw).body).toBe(raw);
  });
  it("does not duplicate mask field when round-tripping through logical body", async () => {
    const metadata = await createMultipartMetadata({
      pathname: "/v1/images/edits",
      fields: [
        ["prompt", "edit it"],
        ["model", "gpt-image-1"],
      ],
      files: [
        ["image", createPngFile("image.png", 32, 32)],
        ["mask", createPngFile("mask.png", 32, 32)],
      ],
    });

    const logicalBody = buildOpenAIImageLogicalBody(metadata);
    expect(logicalBody.mask).toBe("[file]");

    syncOpenAIImageMultipartFromLogicalBody(metadata, logicalBody);

    const maskParts = metadata.parts.filter((part) => part.name === "mask");
    expect(maskParts).toHaveLength(1);
    expect(maskParts[0].kind).toBe("file");

    const serialized = serializeOpenAIImageMultipartRequest(metadata);
    const reparsed = await parseOpenAIImageMultipartMetadata(
      new Request("https://proxy.example.com/v1/images/edits", {
        method: "POST",
        body: serialized.body,
        headers: { "content-type": serialized.contentType ?? "" },
      }),
      "/v1/images/edits",
      serialized.contentType
    );

    expect(reparsed).not.toBeNull();
    const reparsedMaskParts = reparsed?.parts.filter((part) => part.name === "mask") ?? [];
    expect(reparsedMaskParts).toHaveLength(1);
    expect(reparsedMaskParts[0]?.kind).toBe("file");
  });
});
