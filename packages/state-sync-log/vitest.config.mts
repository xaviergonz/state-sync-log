import { configDefaults, defineConfig } from "vitest/config"

export default defineConfig({
  test: {
    environment: "node",
    globals: true,
    setupFiles: ["./test/setup.ts"],
    // benchmarks, only with BENCH=1
    exclude: process.env.BENCH
      ? configDefaults.exclude
      : [...configDefaults.exclude, "**/*.bench.test.ts"],
    coverage: {
      provider: "v8",
      reporter: ["text", "lcov"],
    },
  },
})
