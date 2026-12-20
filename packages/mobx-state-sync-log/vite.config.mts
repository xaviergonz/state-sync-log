import path from "node:path"
import { defineConfig } from "vitest/config"

const resolvePath = (str: string) => path.resolve(import.meta.dirname, str)

export default defineConfig({
  build: {
    target: "es2022",
    lib: {
      entry: { index: resolvePath("./src/index.ts") },
      formats: ["es", "cjs"],
      fileName: (format, entryName) => `${entryName}.${format === "es" ? "mjs" : "cjs"}`,
    },
    sourcemap: true,
    minify: false,
    rolldownOptions: { external: ["mobx", "state-sync-log"] },
  },
  // tests run against the sources of the library
  test: {
    environment: "node",
    alias: { "state-sync-log": resolvePath("../state-sync-log/src/index.ts") },
  },
})
