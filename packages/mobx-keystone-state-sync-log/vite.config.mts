import path from "node:path"
import dts from "vite-plugin-dts"
import { configDefaults, defineConfig } from "vitest/config"

const resolvePath = (str: string) => path.resolve(__dirname, str)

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
    rollupOptions: { external: ["mobx", "mobx-keystone", /^state-sync-log(\/.*)?$/] },
  },
  plugins: [
    dts({
      tsconfigPath: resolvePath("./tsconfig.json"),
      entryRoot: resolvePath("./src"),
      include: [resolvePath("./src")],
      outDir: resolvePath("./dist/types"),
    }),
  ],
  // tests run against the sources of the library
  test: {
    environment: "node",
    // benchmarks, only with BENCH=1
    exclude: process.env.BENCH
      ? configDefaults.exclude
      : [...configDefaults.exclude, "**/*.bench.test.ts"],
    alias: [
      { find: /^state-sync-log\/(.*)$/, replacement: resolvePath("../state-sync-log/src/$1.ts") },
      { find: /^state-sync-log$/, replacement: resolvePath("../state-sync-log/src/index.ts") },
    ],
  },
})
