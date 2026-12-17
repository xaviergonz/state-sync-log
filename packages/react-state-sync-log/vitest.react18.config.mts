import { defineConfig } from "vitest/config"
import { testConfig } from "./vite.config.mts"

// the same tests, with React 18 (held by ./react18)
export default defineConfig({ test: testConfig("./react18") })
