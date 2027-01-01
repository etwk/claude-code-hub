import { describe, expect, test } from "vitest";
import { deriveClientSafeUpstreamErrorMessage } from "@/app/v1/_lib/proxy/client-error-message";
import { RawJsonBody } from "@/app/v1/_lib/proxy/raw-json-model";

describe("deriveClientSafeUpstreamErrorMessage", () => {
  test("extracts sanitized upstream message from JSON without secrets or origin data", () => {
    const message = deriveClientSafeUpstreamErrorMessage({
      rawText: JSON.stringify({
        error: {
          message:
            "Quota exceeded for key sk-test-1234567890abcdef at https://api.vendor.example/v1/messages request_id=req_abc123",
        },
      }),
    });

    expect(message).toContain("Quota exceeded");
    expect(message).not.toContain("sk-test");
    expect(message).not.toContain("https://");
    expect(message).not.toContain("api.vendor.example");
    expect(message).not.toContain("req_abc123");
  });

  test("extracts sanitized upstream message from SSE data", () => {
    const message = deriveClientSafeUpstreamErrorMessage({
      rawText: 'event: error\ndata: {"error":{"message":"Upstream overload"}}\n\n',
    });

    expect(message).toBe("Upstream overload");
  });

  test("rejects provider and internal details", () => {
    expect(
      deriveClientSafeUpstreamErrorMessage({
        candidateMessage: "Provider Anthropic returned: overload",
        providerName: "Anthropic",
      })
    ).toBeNull();
    expect(
      deriveClientSafeUpstreamErrorMessage({
        candidateMessage: "FAKE_200_JSON_ERROR_NON_EMPTY",
      })
    ).toBeNull();
    expect(
      deriveClientSafeUpstreamErrorMessage({
        candidateMessage: "HTTP 500",
      })
    ).toBeNull();
  });

  test("rejects raw JSON blob instead of returning object text", () => {
    expect(
      deriveClientSafeUpstreamErrorMessage({
        candidateMessage: '{"error":{"message":"Quota exceeded"}}',
      })
    ).toBeNull();
  });

  test("rejects candidates that become empty after redaction", () => {
    expect(
      deriveClientSafeUpstreamErrorMessage({
        candidateMessage: "https://api.vendor.example/v1/messages request_id=req_abc123",
      })
    ).toBeNull();
  });

  test("falls back to candidateMessage when rawText is unsafe but secondary candidate is safe", () => {
    const message = deriveClientSafeUpstreamErrorMessage({
      rawText: JSON.stringify({
        error: {
          message:
            "Provider Anthropic returned: overload at gateway.internal:443 request_id=req_abc",
        },
      }),
      candidateMessage: "Quota exceeded",
      providerName: "Anthropic",
    });

    expect(message).toBe("Quota exceeded");
  });

  test("rejects host-like and internal routing labels without scheme", () => {
    expect(
      deriveClientSafeUpstreamErrorMessage({
        candidateMessage: "gateway.internal:443 region-us-east-1a",
      })
    ).toBeNull();
  });

  test("allows hyphenated model names while still rejecting standalone provider labels", () => {
    expect(
      deriveClientSafeUpstreamErrorMessage({
        candidateMessage:
          "The model 'claude-3-5-sonnet-20241022' does not support this parameter; try gemini-2.5-pro or deepseek-reasoner.",
        providerName: "Anthropic",
      })
    ).toBe(
      "The model 'claude-3-5-sonnet-20241022' does not support this parameter; try gemini-2.5-pro or deepseek-reasoner."
    );

    expect(
      deriveClientSafeUpstreamErrorMessage({
        candidateMessage: "Claude upstream rejected the request",
      })
    ).toBeNull();
    expect(
      deriveClientSafeUpstreamErrorMessage({
        candidateMessage: "Request rejected by Acme-prod",
        providerName: "Acme",
      })
    ).toBeNull();
    expect(
      deriveClientSafeUpstreamErrorMessage({
        candidateMessage: "Model gemini-2.5-pro does not support this parameter",
        providerName: "Gemini",
      })
    ).toBe("Model gemini-2.5-pro does not support this parameter");
    expect(
      deriveClientSafeUpstreamErrorMessage({
        candidateMessage: "Request rejected by claude-pro",
        providerName: "claude-pro",
      })
    ).toBeNull();
    expect(
      deriveClientSafeUpstreamErrorMessage({
        candidateMessage: "Request failed on gemini-proxy",
      })
    ).toBeNull();
    expect(
      deriveClientSafeUpstreamErrorMessage({
        candidateMessage:
          "Models deepseek-r1, kimi-k2, grok-beta, and gemini-embedding-001 are unavailable",
      })
    ).toBe("Models deepseek-r1, kimi-k2, grok-beta, and gemini-embedding-001 are unavailable");
    expect(
      deriveClientSafeUpstreamErrorMessage({
        candidateMessage: "参数错误",
      })
    ).toBeNull();
    expect(
      deriveClientSafeUpstreamErrorMessage({
        candidateMessage: "Connection failed at relay.xyz.",
      })
    ).toBe("Connection failed");
    expect(
      deriveClientSafeUpstreamErrorMessage({
        candidateMessage: "Connection failed at service.xn--p1ai.",
      })
    ).toBe("Connection failed");
  });

  test("strips documentation URLs before checking forbidden provider labels", () => {
    const message = deriveClientSafeUpstreamErrorMessage({
      candidateMessage:
        "Invalid value for 'temperature': must be <= 1.0. See https://docs.anthropic.com/en/api/messages for details.",
    });

    expect(message).toContain("Invalid value for 'temperature': must be <= 1.0.");
    expect(message).not.toContain("anthropic.com");
    expect(message).not.toContain("https://");
  });

  test("falls back through candidateMessages when earlier candidates are raw JSON or internal prefixes", () => {
    expect(
      deriveClientSafeUpstreamErrorMessage({
        candidateMessages: [
          '{"detail":"Invalid temperature value"}',
          "Provider returned 400: Bad Request",
          "Invalid temperature value",
        ],
      })
    ).toBe("Invalid temperature value");
  });

  test("rejects internal concurrency, discovery, timeout, and gate messages", () => {
    for (const internalMessage of [
      "供应商并发 Session 上限已达到（10/10）",
      "Provider concurrent session limit reached (10/10)",
      "Invalid upstream discovery response",
      "MALFORMED_BUFFERED_JSON",
      "Provider failed to respond within 30000ms",
      "Stream content gate rejected upstream before first valid content (gate_error)",
    ]) {
      expect(
        deriveClientSafeUpstreamErrorMessage({
          candidateMessage: internalMessage,
        })
      ).toBeNull();
    }
  });

  describe("a reason with nothing to hide", () => {
    const relay = (reason: string, requestBody?: unknown) =>
      deriveClientSafeUpstreamErrorMessage({
        candidateMessage: reason,
        providerName: "worker",
        requestBody,
      });

    test("reaches the caller as the upstream wrote it", () => {
      for (const reason of [
        "bitrate must be one of 32, 48, 64 for mp3 at 8,000 Hz.",
        "The speech is too long: split the text; one that repeats itself may never end.",
        "ref_audio must be a WAV data URL: data:audio/wav;base64,... (audio/mpeg)",
        "references[0].text must be a non-empty string.",
        "Error: the first line.\n\tThe second line:",
        `Unsupported field: 'seed'. This model takes ${"a_field, ".repeat(27)}edit.`,
      ]) {
        expect(relay(reason)).toBe(reason);
      }
    });

    test("is cut once, at the bound a relayed reason keeps", () => {
      const reason = `${"word ".repeat(120)}end.`;
      const relayed = relay(reason);
      expect(relayed).toHaveLength(500);
      expect(relayed).toBe(`${reason.slice(0, 497).trimEnd()}...`);
    });

    test("keeps a field of the caller's own body, and no other host-shaped token", () => {
      const body = { edit: { before: "x", after: "" }, tools: [{ custom: { input_schema: {} } }] };
      expect(relay("edit.after must be a non-empty string.", body)).toBe(
        "edit.after must be a non-empty string."
      );
      expect(relay("tools.0.custom.input_schema is not valid JSON Schema", body)).toBe(
        "tools.0.custom.input_schema is not valid JSON Schema"
      );
      // Not in this body, or no body: a host as far as anyone can tell.
      for (const requestBody of [undefined, { edit: { before: "x" } }, { edit: "raw" }]) {
        expect(relay("edit.after must be a non-empty string.", requestBody)).toBe(
          "must be a non-empty string."
        );
      }
    });

    test("says nothing of a value the gateway holds unread", () => {
      // A large value forwarded as received is an object of the gateway's, not the caller's
      // JSON: what it shows of itself, such as its type, is not a field the caller sent.
      class Held {
        readonly type = "object";
        readonly byteLength = 70_000;
      }
      const body = { edit: new Held(), references: [new Held()] };
      expect(relay("edit.type must be an object.", body)).toBe("must be an object.");
      expect(relay("edit.after must be a non-empty string.", body)).toBe(
        "must be a non-empty string."
      );
      expect(relay("references.0.type must be an object.", body)).toBe("must be an object.");
    });

    test("names a member of a value held as bytes that the caller sent, and nothing past it", () => {
      const audio = JSON.stringify("A".repeat(70_000));
      const raw = RawJsonBody.from(
        new TextEncoder().encode(
          `{"model":"m","edit":{"audio":${audio},"after":"x"},"references":[{"text":"t","audio":${audio}}]}`
        ),
        new Set(["model"])
      );
      if (!(raw instanceof RawJsonBody)) throw new Error(`Rejected: ${raw}`);
      const body = raw.message();
      expect(relay("edit.after must be a non-empty string.", body)).toBe(
        "edit.after must be a non-empty string."
      );
      // Not one of its members, past one, or in a list held as bytes.
      expect(relay("edit.before must be plain text.", body)).toBe("must be plain text.");
      expect(relay("edit.audio.format must be wav.", body)).toBe("must be wav.");
      expect(relay("edit.after.audio must be wav.", body)).toBe("must be wav.");
      expect(relay("connect edit.after.internal failed.", body)).toBe("connect failed.");
      expect(relay("references.0.text must be a non-empty string.", body)).toBe(
        "must be a non-empty string."
      );
    });

    test("tidies only where something was removed", () => {
      expect(
        relay("input with edit.before and edit.after is at most 2,000 bytes; send less.", {
          edit: { before: "x" },
        })
      ).toBe("input with edit.before and is at most 2,000 bytes; send less.");
    });
  });

  describe("what is hidden stays hidden", () => {
    const body = {
      edit: { after: "" },
      cdn: { assets: { example: { com: "x" } } },
      internal: { example: { com: "x" } },
      references: [{ text: "a" }],
      worker: { x: 1 },
    };
    const relay = (reason: string) =>
      deriveClientSafeUpstreamErrorMessage({
        candidateMessage: reason,
        providerName: "worker",
        requestBody: body,
      });

    test("a host, address or key is removed even when the body names something like it", () => {
      for (const [reason, hidden] of [
        ["Refused by edit.after.example.com for this key.", "example.com"],
        ["Refused by edit.after:8443 for this key.", "8443"],
        ["Refused by https://edit.after/v1 for this key.", "https"],
        ["Refused by gateway.internal:443 for this key.", "gateway"],
        ["Refused by [2001:db8::1]:8443 for this key.", "2001"],
        ["Refused by [::1] for this key.", "::1"],
        ["Refused by 192.0.2.10:9000 for this key.", "192.0.2.10"],
        ["Refused sk-live-0123456789abcdef0123 for this key.", "sk-live"],
        ["Refused, request_id=req_0123456789 for this key.", "req_"],
      ] as const) {
        const relayed = relay(reason);
        expect(relayed).toContain("for this key.");
        expect(relayed).not.toContain(hidden);
      }
    });

    test("a field path must be the caller's whole path, element and all", () => {
      // What the caller wrote is what it reads, even when it looks like a host.
      expect(relay("cdn.assets.example.com must be a string.")).toBe(
        "cdn.assets.example.com must be a string."
      );
      for (const [reason, left] of [
        ["cdn.files must be a string.", "must be a string."], // a field it does not hold
        ["references.length must be 1.", "must be 1."], // an array's length is not a field
        ["references.1.text must be a string.", "must be a string."], // nor an absent element
        // The end of a longer host is not the caller's path, though the body holds it.
        ["Refused by my_api.internal.example.com today.", "Refused by my_api. today."],
      ] as const) {
        expect(relay(reason)).toBe(left);
      }
    });

    test("a field path does not unlock the provider's own name", () => {
      expect(relay("worker.x failed.")).toBeNull();
    });
  });
});
