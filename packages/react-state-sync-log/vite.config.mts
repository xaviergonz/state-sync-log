import path from "node:path"
import dts from "vite-plugin-dts"
import { defineConfig } from "vitest/config"

const resolvePath = (str: string) => path.resolve(__dirname, str)

/** The tests run against the sources of the library, and against the React of `reactDir`. */
export const testConfig = (reactDir: string) => ({
  environment: "jsdom",
  alias: [
    { find: /^state-sync-log\/(.*)$/, replacement: resolvePath("../state-sync-log/src/$1.ts") },
    { find: /^state-sync-log$/, replacement: resolvePath("../state-sync-log/src/index.ts") },
    { find: "react-dom", replacement: resolvePath(`${reactDir}/node_modules/react-dom`) },
    { find: "react", replacement: resolvePath(`${reactDir}/node_modules/react`) },
  ],
})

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
    rollupOptions: { external: ["react", "state-sync-log"] },
  },
  plugins: [
    dts({
      tsconfigPath: resolvePath("./tsconfig.json"),
      entryRoot: resolvePath("./src"),
      include: [resolvePath("./src")],
      outDir: resolvePath("./dist/types"),
    }),
  ],
  test: testConfig("."),
})
