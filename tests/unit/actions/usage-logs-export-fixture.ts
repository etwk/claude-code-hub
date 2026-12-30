// Lightweight backing store for action-level tests. The export HTTP fixture
// exercises the real Redis commands, their atomicity and lease behavior.
export const exportStatusStore = new Map<string, unknown>();
export const exportResultStore = new Map<string, Map<string, Buffer>>();
const statusPrefix = "cch:usage-logs:export:status:";

export const exportTestRedis = {
  status: "ready",
  async setex(key: string, _ttl: number, value: string) {
    exportStatusStore.set(key.slice(statusPrefix.length), JSON.parse(value));
    return "OK";
  },
  async get(key: string) {
    const value = exportStatusStore.get(key.slice(statusPrefix.length));
    return value ? JSON.stringify(value) : null;
  },
  async eval(
    script: string,
    _keyCount: number,
    statusKey: string,
    artifactKey: string,
    arg: number,
    value: string | Buffer
  ) {
    const jobId = statusKey.slice(statusPrefix.length);
    if (script.includes("HSET")) {
      if (!exportStatusStore.has(jobId)) return 0;
      const chunks = exportResultStore.get(artifactKey) ?? new Map<string, Buffer>();
      chunks.set(String(arg), Buffer.from(value));
      exportResultStore.set(artifactKey, chunks);
      return 1;
    }
    if (script.includes("cjson.decode")) exportResultStore.delete(artifactKey);
    if (!exportStatusStore.has(jobId)) return 0;
    exportStatusStore.set(jobId, JSON.parse(value.toString()));
    return 1;
  },
  async hgetBuffer(key: string, index: string) {
    return exportResultStore.get(key)?.get(index) ?? null;
  },
};
