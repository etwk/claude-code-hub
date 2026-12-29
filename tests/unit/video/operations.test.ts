// @vitest-environment node
import { afterEach, describe, expect, it } from "vitest";
import { acquireOperation, operations } from "@/app/v1/_lib/video/http";
import type { JobKind, VideoActor } from "@/app/v1/_lib/video/types";

function actor(kind: JobKind, provider: number, owner: number, limit = 0) {
  return {
    kind,
    user: { id: owner },
    key: { id: owner },
    provider: { id: provider, limitConcurrentSessions: limit },
    model: kind,
  } as VideoActor;
}

afterEach(() => operations.clear());

describe("job transport slots", () => {
  it("counts a provider's own limit only against the operations sent to it", () => {
    acquireOperation(actor("music", 10, 1, 1), true);
    // The music download does not use the video provider's single slot.
    acquireOperation(actor("video", 8, 2, 1), false);
    expect(() => acquireOperation(actor("video", 8, 3, 1), false)).toThrow(
      expect.objectContaining({ status: 429, code: "video_busy" })
    );
    expect(() => acquireOperation(actor("music", 10, 4, 1), true)).toThrow(
      expect.objectContaining({ status: 429, code: "download_busy" })
    );
  });

  it("keeps one worker-wide cap across both kinds", () => {
    for (let owner = 1; owner <= 8; owner++) {
      acquireOperation(actor(owner % 2 ? "video" : "music", owner % 2 ? 8 : 10, owner), false);
    }
    expect(() => acquireOperation(actor("music", 10, 9), false)).toThrow(
      expect.objectContaining({ status: 429, code: "music_busy" })
    );
  });
});
