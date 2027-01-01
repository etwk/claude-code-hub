"use strict";

const { randomUUID } = require("node:crypto");
const { STATUS_CODES } = require("node:http");
const { getHeapStatistics } = require("node:v8");
// Never use a framework-patched global fetch for private authenticated requests.
const { fetch } = require("undici");
const { createSpeechSession, SpeechProtocolError } = require("./realtime-speech-protocol.cjs");

// A session may hold a WAV reference. Keep both active and waiting work bounded,
// including during authentication and before the client acknowledges a close.
const MAX_SESSIONS = 2;
// A session peaks at about 8 times its largest frame: the frame, its text, the parsed
// reference, and each request's JSON and body. Measured with one reference per frame and
// three requests: 24, 112 and 262 MiB for 3, 15 and 32 MiB frames. As a request body may
// take half the free heap, sessions may take half the heap between them. How large a
// reference a provider takes is the provider's to say.
const SESSION_BYTES_PER_FRAME_BYTE = 8;
const MAX_STARTS_PER_MINUTE = 12;
const MAX_SESSION_MS = 15 * 60_000;
const MAX_PENDING_UPGRADES = 16;
const MAX_QUEUED_FRAMES = 64;

function proxyHeaders(req) {
  const headers = {};
  for (const name of [
    "authorization", "x-api-key", "user-agent",
    // Preserve all candidates from src/lib/ip. The worker's configured extraction
    // policy, not the WebSocket server, decides which forwarding header to trust.
    "x-forwarded-for", "x-real-ip", "cf-connecting-ip", "true-client-ip",
    "x-client-ip", "x-cluster-client-ip", "forwarded",
  ]) {
    const value = req.headers[name];
    if (typeof value === "string") headers[name] = value;
  }
  return headers;
}

// Use only the owning worker's loopback listener. No upgrade query, subprotocol,
// reserved x-cch-* markers, cookies or hop-by-hop headers enter the proxy.
const LOOPBACK_OPTIONS = { redirect: "error", cache: "no-store" };

// The reply is the gateway's own error, whose message is already worded for the caller.
async function refusalReason(res) {
  if (!/^application\/json(?:;|$)/i.test(res.headers.get("content-type") ?? "")) {
    await res.body?.cancel();
    return null;
  }
  try {
    const message = (await res.json())?.error?.message;
    return typeof message === "string" && message.trim() ? message : null;
  } catch {
    return null;
  }
}

async function streamSpeech(base, headers, body, onAudio, signal) {
  const res = await fetch(`${base}/v1/audio/speech`, {
    ...LOOPBACK_OPTIONS,
    method: "POST",
    headers: { ...headers, "content-type": "application/json", accept: "audio/pcm" },
    body: JSON.stringify(body),
    signal: AbortSignal.any([signal, AbortSignal.timeout(180_000)]),
  });
  if (res.status !== 200 || !/^audio\/pcm(?:;|$)/i.test(res.headers.get("content-type")) || !res.body) {
    if (res.status >= 400 && res.status < 500) {
      const reason = await refusalReason(res);
      throw new SpeechProtocolError(reason ?? `Speech request rejected (HTTP ${res.status}).`);
    }
    await res.body?.cancel();
    throw new Error("Speech unavailable");
  }

  // HTTP chunk boundaries need not coincide with a signed 16-bit sample.
  let carry = null;
  let delivered = false;
  for await (const chunk of res.body) {
    signal.throwIfAborted();
    let data = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    if (carry !== null) data = Buffer.concat([carry, data]);
    const end = data.length - (data.length % 2);
    carry = end === data.length ? null : data.subarray(end);
    if (end) {
      await onAudio(data.subarray(0, end));
      delivered = true;
    }
  }
  if (!delivered || carry !== null) throw new Error("Incomplete audio");
}

function runSession(ws, base, headers, model, maxQueuedBytes) {
  const controller = new AbortController();
  const { signal } = controller;
  const queue = [];
  let bytes = 0;
  let idle;
  let running = false;
  const lifetime = setTimeout(() => close(1008), MAX_SESSION_MS);

  function stop() {
    clearTimeout(lifetime);
    clearTimeout(idle);
    queue.length = 0;
    controller.abort();
  }

  function close(code) {
    stop();
    if (ws.readyState === ws.OPEN) ws.close(code);
  }

  function emit(event) {
    if (ws.readyState !== ws.OPEN) throw new Error("Session closed");
    const { promise, resolve, reject } = Promise.withResolvers();
    const timeout = setTimeout(() => {
      ws.terminate();
      reject(new Error("Client write timeout"));
    }, 10_000);
    ws.send(JSON.stringify(event), (error) => {
      clearTimeout(timeout);
      if (error) reject(error);
      else resolve();
    });
    return promise;
  }

  const session = createSpeechSession({
    model,
    signal,
    emit,
    synthesize(body, onAudio) {
      if (ws.readyState !== ws.OPEN) throw new Error("Session closed");
      return streamSpeech(base, headers, body, onAudio, signal);
    },
  });

  async function drain(start) {
    if (running) return;
    running = true;
    clearTimeout(idle);
    try {
      if (start) await session.start();
      while (queue.length && !signal.aborted && ws.readyState === ws.OPEN) {
        const data = queue.shift();
        bytes -= data.length;
        let event;
        try {
          event = JSON.parse(data.toString("utf8"));
        } catch {
          throw new SpeechProtocolError("Malformed JSON event.");
        }
        if (await session.receive(event)) return close(1000);
      }
      if (!signal.aborted) idle = setTimeout(() => close(1008), 60_000);
    } catch (error) {
      if (signal.aborted || ws.readyState !== ws.OPEN) return;
      stop();
      const clientError = error instanceof SpeechProtocolError;
      const message = clientError ? error.message : "Unable to complete speech synthesis.";
      try {
        await emit({ type: "error", event_id: randomUUID(), error: { message } });
        close(clientError ? 1008 : 1011);
      } catch {
        ws.terminate();
      }
    } finally {
      running = false;
    }
  }

  ws.once("close", stop);
  ws.on("error", stop);
  ws.on("message", (data, binary) => {
    if (signal.aborted) return;
    if (binary) return close(1003);
    if (queue.length >= MAX_QUEUED_FRAMES || bytes + data.length > maxQueuedBytes) {
      return close(1009);
    }
    queue.push(data);
    bytes += data.length;
    void drain(false);
  });
  void drain(true);
}

function rejectUpgrade(socket, status) {
  if (!socket.destroyed) {
    socket.once("error", () => socket.destroy());
    socket.end(`HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, () => socket.destroy());
  }
}

function createSpeechGateway({ WebSocketServer, internalHttpTarget, model, internalSecret, maxPayload }) {
  const heapShare = getHeapStatistics().heap_size_limit / 2 / (MAX_SESSIONS * SESSION_BYTES_PER_FRAME_BYTE);
  const maxFrame = Math.min(maxPayload, Math.floor(heapShare));
  const wss = new WebSocketServer({ noServer: true, maxPayload: maxFrame, perMessageDeflate: false });
  // One whole frame and the small events sent after it.
  const maxQueuedBytes = maxFrame + (64 << 10);
  const base = `http://${internalHttpTarget.hostname}:${internalHttpTarget.port}`;
  const pending = new Set();
  const active = new Set();
  // One live slot per authenticated user, across all of their keys. Entries
  // expire a minute after the first start; no request payload or key retained.
  const starts = new Map();
  let closed = false;

  async function upgrade(req, socket, head) {
    const params = new URLSearchParams(req.url.slice("/v1/realtime".length));
    const models = params.getAll("model");
    if (models.length > 1 || (models.length && models[0] !== model)) return rejectUpgrade(socket, 400);
    const headers = proxyHeaders(req);
    if (!headers.authorization && !headers["x-api-key"]) return rejectUpgrade(socket, 401);
    if (closed || pending.size >= MAX_PENDING_UPGRADES) return rejectUpgrade(socket, 503);

    const controller = new AbortController();
    const abort = () => {
      controller.abort();
      socket.destroy();
    };
    socket.once("close", abort);
    socket.once("error", abort);
    pending.add(socket);
    socket.pause();
    try {
      const response = await fetch(`${base}/v1/realtime`, {
        ...LOOPBACK_OPTIONS,
        method: "HEAD",
        headers: {
          ...headers,
          "x-cch-internal-secret": internalSecret,
          "x-cch-responses-ws-forward": "1",
        },
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]),
      });
      if (closed || socket.destroyed || controller.signal.aborted) return socket.destroy();
      if (response.status !== 204) {
        return rejectUpgrade(socket, [400, 401, 403, 429].includes(response.status) ? response.status : 503);
      }
      const principal = response.headers.get("x-cch-speech-principal");
      if (!principal) return rejectUpgrade(socket, 503);
      const count = starts.get(principal) ?? 0;
      if (active.has(principal) || active.size >= MAX_SESSIONS || count >= MAX_STARTS_PER_MINUTE) {
        return rejectUpgrade(socket, 429);
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        active.add(principal);
        ws.once("close", () => active.delete(principal));
        if (!count) setTimeout(() => starts.delete(principal), 60_000).unref();
        starts.set(principal, count + 1);
        runSession(ws, base, headers, model, maxQueuedBytes);
        socket.resume();
      });
    } catch {
      if (!socket.destroyed) rejectUpgrade(socket, 503);
    } finally {
      pending.delete(socket);
      socket.off("close", abort);
      socket.off("error", abort);
    }
  }

  return {
    upgrade,
    close(callback) {
      closed = true;
      for (const socket of pending) socket.destroy();
      for (const client of wss.clients) client.terminate();
      wss.close(callback);
    },
  };
}

module.exports = { createSpeechGateway };
