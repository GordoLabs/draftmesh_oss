import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    // Playwright specs (apps/web/e2e, e2e-cloud, e2e-shots, e2e-video, and the QA
    // acceptance spec in qa-tests/) run via their own Playwright configs, not
    // Vitest. Playwright specs throw at collection time when loaded by Vitest
    // instead, so without this exclude they "fail" even though every real
    // (Vitest) test passes.
    exclude: [
      "**/node_modules/**",
      "**/dist/**",
      "**/e2e/**",
      "**/e2e-shots/**",
      // The marketing-video scene recorder (playwright.video.config.ts).
      "**/e2e-video/**",
      "**/e2e-cloud/**",
      "**/qa-tests/**",
      // Claude Code git worktrees checked out under .claude/worktrees/ are
      // full copies of the repo — without this exclude Vitest collects their
      // test files too, doubling suite counts and runtime.
      "**/.claude/worktrees/**",
      // examples/ hold standalone sample projects outside the pnpm workspace:
      // their dependencies aren't installed by the root install, and their
      // tests run with `node --test` (see each example's package.json), not
      // Vitest.
      "**/examples/**",
    ],
    setupFiles: ["./test/vitest.setup.ts"],
    // Cap the worker pool. Vitest defaults to one forked worker per CPU core
    // (12 on an M2 Max) and forks a fresh process per test file, and most of
    // apps/web/test runs under jsdom at a few hundred MB each. Several agent
    // sessions running suites at once exhausted 32 GB of RAM plus swap and
    // kernel-panicked the host on 2026-09-15. Override with
    // VITEST_MAX_WORKERS when a single run has the machine to itself.
    maxWorkers: Number(process.env.VITEST_MAX_WORKERS) || 4,
    testTimeout: 60000,
    hookTimeout: 120000,
    // Bypass macOS Docker Desktop credential-store lookup that breaks testcontainers
    env: {
      DOCKER_AUTH_CONFIG: '{"auths":{}}',
    },
  },
});
