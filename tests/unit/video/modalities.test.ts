// @vitest-environment node
import { expect, test } from "vitest";
import { createUpload } from "@/app/v1/_lib/video/upload";

// Model-specific media semantics (decoding, media duration, frame indices) belong to the renderer.
// The two gateway layers must not reinterpret, reorder or transcode any of these inputs.

const image = "data:image/png;base64,AJn/NA==";
const audio = "data:audio/wav;base64,AABB/w==";
const video = "data:video/mp4;base64,AAECAw==";
const cases = {
  text: { task: "t2va", seconds: 300 },
  first: { input_reference: image, seconds: "20" },
  bookends: {
    task: "fl2va",
    input_reference: image,
    conditions: [{ type: "image", role: "keyframe", frame_index: -1, uri: image }],
  },
  video: { input_reference: video },
  audio: { input_reference: audio },
  references: {
    task: "ref2va",
    conditions: [
      { type: "image", role: "reference", uri: image },
      { type: "audio", role: "reference", uri: audio },
      { type: "video_audio", role: "reference", uri: video },
      { type: "video", role: "reference", uri: video },
    ],
  },
};

for (const [name, fields] of Object.entries(cases)) {
  test(`two streamed hops preserve ${name} references and integer seeds`, async () => {
    const text = JSON.stringify({
      ...fields,
      model: "motion",
      prompt: "Snow over water",
      seed: "9223372036854775807",
    }).replace('"9223372036854775807"', "9223372036854775807");
    const committed: string[] = [];
    let body: BodyInit = text;
    for (const hop of ["outer", "inner"]) {
      const init: RequestInit & { duplex: "half" } = {
        method: "POST",
        duplex: "half",
        body,
        headers: {
          "content-length": String(Buffer.byteLength(text)),
          "content-type": "application/json",
        },
      };
      body = await createUpload(
        new Request("http://localhost/v1/videos", init),
        async (metadata) => {
          expect(metadata).toEqual({
            model: "motion",
            prompt: "Snow over water",
            ...("seconds" in fields ? { seconds: fields.seconds } : {}),
          });
          committed.push(hop);
        }
      );
    }
    expect(await new Response(body).text()).toBe(text);
    expect(committed).toEqual(["outer", "inner"]);
  });
}

test("uses the pinned model for a prompt-only submission without rewriting its bytes", async () => {
  const body = JSON.stringify({ prompt: "Snow" });
  const req = new Request("http://localhost/v1/videos", {
    body,
    method: "POST",
    headers: { "content-type": "application/json", "content-length": String(body.length) },
  });
  const stream = await createUpload(
    req,
    async (meta) => {
      expect(meta).toEqual({ model: "motion", prompt: "Snow" });
    },
    req.signal,
    "motion"
  );
  expect(await new Response(stream).text()).toBe(body);
});
