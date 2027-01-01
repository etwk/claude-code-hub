// @vitest-environment node
import { once } from "node:events";
import http from "node:http";
import { createRequire } from "node:module";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket, { WebSocketServer } from "ws";

const fromHere = createRequire(import.meta.url);
const { createPublicUpgradeHandler, listenOnPrivateLoopback } = fromHere("../../server.js");
const { createSpeechGateway } = fromHere("../../server-lib/realtime-speech.cjs");
const cleanup = new Set<() => Promise<void>>();
afterEach(async () => {
  for (const close of cleanup) await close();
  cleanup.clear();
});

type SpeechEvent = { type: string; delta?: string };
const update = { type: "session.update", session: { mode: "commit", voice: "ryan" } };
const append = { type: "input_text_buffer.append", text: "One." };
const finish = { type: "session.finish" };
const commit = { type: "input_text_buffer.commit" };
const auth = { authorization: "Bearer example" };

async function serve(onSpeech: http.RequestListener, maxPayload = 32 << 20) {
  const requests: { method?: string; url?: string; headers: http.IncomingHttpHeaders }[] = [];
  const internalServer = http.createServer((req, res) => {
    requests.push({ method: req.method, url: req.url, headers: req.headers });
    if (req.method === "HEAD") {
      const key = req.headers.authorization;
      const user =
        key === auth.authorization || key === "Bearer other-key"
          ? "1"
          : key === "Bearer second"
            ? "2"
            : null;
      if (user && req.headers["x-cch-internal-secret"] === "test-tunnel") {
        res.writeHead(204, { "x-cch-speech-principal": user });
      } else res.writeHead(401);
      res.end();
      return;
    }
    onSpeech(req, res);
  });
  const internalHttpTarget = await listenOnPrivateLoopback(internalServer);
  const speech = createSpeechGateway({
    WebSocketServer,
    internalHttpTarget,
    model: "tts",
    internalSecret: "test-tunnel",
    maxPayload,
  });
  const server = http.createServer();
  server.on(
    "upgrade",
    createPublicUpgradeHandler({ dev: false, internalServer, internalHttpTarget, speech })
  );
  const target = await listenOnPrivateLoopback(server);
  const clients = new Set<WebSocket>();
  function stop() {
    const { promise, resolve } = Promise.withResolvers<void>();
    speech.close(resolve);
    return promise;
  }
  cleanup.add(async () => {
    for (const client of clients) client.terminate();
    await stop();
    for (const listener of [server, internalServer]) {
      listener.closeAllConnections();
      const closed = once(listener, "close");
      listener.close();
      await closed;
    }
  });
  function open(headers: Record<string, string> = auth, query = "?model=tts") {
    const client = new WebSocket(`ws://127.0.0.1:${target.port}/v1/realtime${query}`, { headers });
    clients.add(client);
    const events: SpeechEvent[] = [];
    client.on("message", (data) => events.push(JSON.parse(data.toString())));
    return { client, events };
  }
  return { open, requests, stop };
}

function send(client: WebSocket, ...events: unknown[]) {
  for (const event of events) client.send(JSON.stringify(event));
}

describe("speech WebSocket gateway", () => {
  it("takes a reference of any size the frame bound allows, and closes on a larger frame", async () => {
    // 4 MiB: larger than any provider limit the gateway once copied.
    const reference = "UklGRiQAAABXQVZF".repeat(256 * 1024);
    const clone = {
      type: "session.update",
      session: { mode: "commit", ref_audio: reference, voice_consent: true },
    };
    const sent: Array<{ ref_audio?: string; input?: string }> = [];
    const { open } = await serve(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      sent.push(JSON.parse(body));
      res.setHeader("content-type", "audio/pcm;rate=24000");
      res.end(Buffer.alloc(4));
    }, 5 << 20);
    const { client } = open();
    await once(client, "open");
    send(client, clone, append, commit, finish);
    expect((await once(client, "close"))[0]).toBe(1000);
    expect(sent).toHaveLength(1);
    expect(sent[0].input).toBe("One.");
    expect(sent[0].ref_audio === reference).toBe(true);

    const larger = open({ authorization: "Bearer second" });
    await once(larger.client, "open");
    send(larger.client, {
      ...clone,
      session: { ...clone.session, ref_audio: `${reference}${reference}` },
    });
    expect((await once(larger.client, "close"))[0]).toBe(1009);
    expect(sent).toHaveLength(1);
  });

  it("refuses missing, invalid and wrong-model handshakes before exposing a session", async () => {
    const { open, requests } = await serve(() => {
      throw new Error("unexpected speech request");
    });
    for (const [headers, query, status] of [
      [{}, "?model=tts", 401],
      [{ authorization: "Bearer denied" }, "?model=tts", 401],
      [auth, "?model=other", 400],
      [auth, "?model=tts-base", 400],
      [auth, "?model=tts&model=other", 400],
    ] as const) {
      const { client } = open(headers, query);
      const [error] = await once(client, "error");
      expect(error.message).toContain(String(status));
    }
    expect(requests.map((req) => req.method)).toEqual(["HEAD"]);
  });

  it("shares a single slot across keys for one user while allowing another user", async () => {
    const { open } = await serve(() => {
      throw new Error("unexpected synthesis");
    });
    const { client } = open();
    await once(client, "open");
    const duplicate = open({ authorization: "Bearer other-key" });
    expect((await once(duplicate.client, "error"))[0].message).toContain("429");
    const other = open({ authorization: "Bearer second" });
    await once(other.client, "open");
    send(other.client, update, finish);
    expect((await once(other.client, "close"))[0]).toBe(1000);
  });

  it("limits repeated starts independently of synthesis", async () => {
    const { open } = await serve(() => {
      throw new Error("unexpected synthesis");
    });
    for (let i = 0; i < 12; i++) {
      const { client } = open();
      await once(client, "open");
      send(client, update, finish);
      expect((await once(client, "close"))[0]).toBe(1000);
    }
    expect((await once(open().client, "error"))[0].message).toContain("429");
  });

  it("streams before EOF, preserves sample boundaries, and serializes pipelined utterances", async () => {
    const bodies: unknown[] = [];
    let complete!: () => void;
    const { open, requests } = await serve(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      bodies.push(JSON.parse(body));
      res.setHeader("content-type", "audio/pcm;rate=24000");
      if (bodies.length === 1) {
        complete = () => res.end(Buffer.from([4]));
        res.write(Buffer.from([1, 2, 3]));
      } else res.end(Buffer.from([5, 6]));
    });
    const { client, events } = open(
      {
        ...auth,
        "x-cch-internal-secret": "untrusted",
        cookie: "private",
        "true-client-ip": "192.0.2.1",
      },
      ""
    );
    await once(client, "open");
    const closed = once(client, "close");
    const delta = Promise.withResolvers<void>();
    client.on("message", (data) => {
      if (JSON.parse(data.toString()).type === "response.audio.delta") delta.resolve();
    });
    send(client, update, append, commit, { ...append, text: "Two." }, finish);
    await delta.promise;
    expect(events.at(-1)?.type).toBe("response.audio.delta");
    expect(bodies).toHaveLength(1);
    complete();
    expect((await closed)[0]).toBe(1000);
    expect(events.at(-1)?.type).toBe("session.finished");
    const chunks = events.flatMap((e) => (e.delta ? [Buffer.from(e.delta, "base64")] : []));
    expect(chunks.every((c) => c.length % 2 === 0)).toBe(true);
    expect(Buffer.concat(chunks)).toEqual(Buffer.from([1, 2, 3, 4, 5, 6]));
    expect(bodies).toEqual(
      ["One.", "Two."].map((input) => ({
        model: "tts",
        input,
        voice: "ryan",
        stream: true,
        response_format: "pcm",
      }))
    );
    expect(requests.map((r) => [r.method, r.url])).toEqual([
      ["HEAD", "/v1/realtime"],
      ["POST", "/v1/audio/speech"],
      ["POST", "/v1/audio/speech"],
    ]);
    for (const request of requests) {
      expect(request.headers).toMatchObject({ ...auth, "true-client-ip": "192.0.2.1" });
      if (request.method === "POST") {
        expect(request.headers["x-cch-internal-secret"]).toBeUndefined();
        expect(request.headers["x-cch-responses-ws-forward"]).toBeUndefined();
      }
      expect(request.headers.cookie).toBeUndefined();
    }
  });

  it.each([401, 429, 502, 200])(
    "never reports completion for a %s JSON refusal",
    async (status) => {
      const { open } = await serve((req, res) => {
        req.resume();
        res.writeHead(status, { "content-type": "application/json" });
        res.end('{"error":"private text"}');
      });
      const { client, events } = open();
      await once(client, "open");
      send(client, update, append, finish);
      expect((await once(client, "close"))[0]).not.toBe(1000);
      expect(events.at(-1)?.type).toBe("error");
      expect(events.some((e) => e.type === "response.done" || e.delta)).toBe(false);
      expect(JSON.stringify(events)).not.toContain("private text");
    }
  );

  it("relays the reason the gateway gave for refusing a speech request", async () => {
    const reason = "input must be at most 4,096 characters. (cch_session_id: s1)";
    const { open } = await serve((req, res) => {
      req.resume();
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: reason, type: "invalid_request_error" } }));
    });
    const { client, events } = open();
    await once(client, "open");
    send(client, update, append, finish);
    expect((await once(client, "close"))[0]).toBe(1008);
    expect(events.at(-1)).toMatchObject({ type: "error", error: { message: reason } });
  });

  it.each(["disconnect", "shutdown", "overflow"])(
    "aborts work and drops pending commits on %s",
    async (cause) => {
      const inFlight = Promise.withResolvers<void>();
      const aborted = Promise.withResolvers<void>();
      const { open, requests, stop } = await serve((req, res) => {
        req.resume();
        res.once("close", aborted.resolve);
        inFlight.resolve();
      });
      const { client } = open();
      await once(client, "open");
      send(client, update, append, commit, append, commit);
      await inFlight.promise;
      if (cause === "disconnect") client.terminate();
      else if (cause === "shutdown") await stop();
      else {
        const closed = once(client, "close");
        send(client, ...Array(65).fill(append));
        expect((await closed)[0]).toBe(1009);
      }
      await aborted.promise;
      expect(requests.filter((r) => r.method === "POST")).toHaveLength(1);
    }
  );
});
