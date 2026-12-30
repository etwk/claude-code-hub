import { createTestRunnerConfig } from "../vitest.base.mts";

export default createTestRunnerConfig({
  environment: "node",
  testTimeout: 20000,
  hookTimeout: 20000,
  fileParallelism: false,
  testFiles: [
    "tests/integration/usage-ledger.test.ts",
    "tests/integration/dashboard-rankings-postgres.test.ts",
    "tests/integration/historical-analytics-postgres.test.ts",
    "tests/integration/session-identity-postgres.test.ts",
    "tests/integration/my-usage-imported-ledger.test.ts",
    "tests/integration/rolling-cost-redis.test.ts",
    "tests/integration/read-cache-redis.test.ts",
    "tests/integration/lease-settlement-redis.test.ts",
    "tests/integration/lease-quota-redis.test.ts",
    "tests/integration/session-binding-versioning-redis.test.ts",
    "tests/integration/session-concurrency-redis.test.ts",
    "tests/integration/session-response-body-dedup-redis.test.ts",
    "tests/integration/db-pool-isolation-postgres.test.ts",
    "tests/integration/db-pool-slow-close-postgres.test.ts",
    "tests/integration/model-price-pagination-postgres.test.ts",
    "tests/integration/message-write-buffer-recovery-postgres.test.ts",
    "tests/integration/availability-projection-postgres.test.ts",
    "tests/integration/proxy-hedge-lifecycle.test.ts",
    "tests/integration/public-status/rebuild-lifecycle.test.ts",
  ],
  api: {
    host: process.env.VITEST_API_HOST || "127.0.0.1",
    port: Number(process.env.VITEST_API_PORT || 51204),
    strictPort: false,
  },
});
