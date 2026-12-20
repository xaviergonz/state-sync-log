import path from "node:path"
import { defineConfig } from "vitest/config"

// the library is used from its sources, so the example runs without building it first
const lib = path.resolve(import.meta.dirname, "../../packages/state-sync-log/src")

export default defineConfig({
  resolve: {
    alias: [
      { find: /^state-sync-log$/, replacement: `${lib}/index.ts` },
      { find: /^state-sync-log\/(.+)$/, replacement: `${lib}/$1.ts` },
    ],
  },
  test: { environment: "node" },
})
