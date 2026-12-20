import path from "node:path"
import { defineConfig } from "vite"

const resolvePath = (str: string) => path.resolve(import.meta.dirname, str)

export default defineConfig({
  build: {
    target: "es2022",
    lib: {
      entry: {
        index: resolvePath("./src/index.ts"),
        protocol: resolvePath("./src/protocol.ts"),
        indexeddb: resolvePath("./src/indexeddb.ts"),
        websocket: resolvePath("./src/websocket.ts"),
        sqlite: resolvePath("./src/sqlite.ts"),
        undo: resolvePath("./src/undo.ts"),
        ephemeral: resolvePath("./src/ephemeral.ts"),
      },
      formats: ["es", "cjs"],
      fileName: (format, entryName) => `${entryName}.${format === "es" ? "mjs" : "cjs"}`,
    },
    sourcemap: true,
    minify: false,
    rolldownOptions: {
      external: ["nanoid", /^node:/],
    },
  },
})
