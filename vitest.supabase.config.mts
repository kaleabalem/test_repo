import path from "node:path";

import { defineConfig } from "vitest/config";

/**
 * Integration checks against the local Supabase stack (real Postgres with RLS,
 * check constraints, foreign keys and unique indexes). Run: npm run check:loop
 *
 * Kept apart from the unit suite: the files end in `.supabase.ts`, which the
 * normal config (`*.test.ts`) never picks up. One file at a time, in order,
 * with timeouts long enough for a database round trip per call.
 */
export default defineConfig({
  resolve: {
    alias: {
      "server-only": path.resolve(import.meta.dirname, "test/server-only.ts"),
      "@": path.resolve(import.meta.dirname, "src"),
    },
  },
  test: {
    environment: "node",
    include: ["test/supabase/**/*.supabase.ts"],
    fileParallelism: false,
    maxWorkers: 1,
    sequence: { concurrent: false, shuffle: false },
    // Every step builds on the one before it, so the first failure is the one to read.
    bail: 1,
    testTimeout: 180_000,
    hookTimeout: 180_000,
    teardownTimeout: 30_000,
  },
});
