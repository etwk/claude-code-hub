import { createCoverageConfig } from "../vitest.base.mts";

export default createCoverageConfig({
  name: "music",
  environment: "node",
  testFiles: [
    "tests/unit/music/**/*.{test,spec}.ts",
    "tests/unit/video/access.test.ts",
    "tests/unit/video/download.test.ts",
    "tests/unit/video/provider-isolation.test.ts",
  ],
  sourceFiles: ["src/app/v1/_lib/music/**", "src/app/v1/_lib/video/http.ts"],
  thresholds: { lines: 80, functions: 80, branches: 70, statements: 80 },
});
