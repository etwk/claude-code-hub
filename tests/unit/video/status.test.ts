// @vitest-environment node
import { expect, test } from "vitest";
import { isCancelledVideo, publicVideo } from "@/app/v1/_lib/video/sync";
import type { VideoJob } from "@/app/v1/_lib/video/types";

test("a failed generation or a stale error on a live job does not confirm cancellation", () => {
  expect(isCancelledVideo({ status: "failed", error: { code: "generation_failed" } })).toBe(false);
  expect(isCancelledVideo({ status: "in_progress", error: { code: "video_cancelled" } })).toBe(
    false
  );
  expect(isCancelledVideo({ status: "failed", error: { code: "video_cancelled" } })).toBe(true);
  expect(isCancelledVideo({ status: "cancelled", error: null })).toBe(true);
});

const job: VideoJob = {
  kind: "video",
  id: "video_public",
  upstreamId: "internal",
  providerId: 2,
  keyId: 3,
  userId: 4,
  model: "video-test",
  progress: 100,
  status: "completed",
  createdAt: 12,
  completedAt: 13,
  expiresAt: 60,
  costUsd: "0.03",
  seconds: 5,
  size: "1344x768",
};

test("lists expose only the local identity, never provider metadata or download credentials", () => {
  const listing = publicVideo(job);
  expect(listing).toMatchObject({ id: "video_public", seconds: "5", size: "1344x768" });
  for (const field of [
    "prompt",
    "url",
    "thumbnail_url",
    "upstreamId",
    "providerId",
    "keyId",
    "userId",
    "costUsd",
  ]) {
    expect(listing).not.toHaveProperty(field);
  }
});

test("authorized retrieval exposes only the admitted spec and allowed download links", () => {
  const download = "https://example.invalid/video.mp4?expires=60";
  const data = {
    id: "internal",
    seconds: 6,
    size: "768x768",
    url: download,
    thumbnail_url: "file:///private",
    diagnostic: "internal",
  };
  const result = publicVideo(job, data);
  expect(result).toMatchObject({
    id: "video_public",
    seconds: "5",
    size: "1344x768",
    url: download,
  });
  expect(result).not.toHaveProperty("thumbnail_url");
  expect(result).not.toHaveProperty("diagnostic");
  expect(job).toMatchObject({ seconds: 5, size: "1344x768", costUsd: "0.03" });
  expect(publicVideo({ ...job, status: "failed" }, data)).not.toHaveProperty("url");
});
