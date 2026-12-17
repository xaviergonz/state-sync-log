import { vi } from "vitest"
import { fuzzPreset } from "./engine"

vi.mock("../../src/utils/id", () => import("./ids"))

// Newer code is deployed in the middle of a run, with a migration in one seed of two: one tab
// reloads on it, and the others stop with "versionRequired" and reload when they find out,
// some of them offline with edits written for the shape before.
fuzzPreset({
  name: "deploys",
  file: "test/fuzz/deploys.test.ts",
  seeds: 16,
  steps: 160,
  clients: 4,
  weights: { edit: 0.4, offline: 0.12, commit: 0.03, reopen: 0.03, churn: 0.04 },
  backOnline: 0.1,
  restEvery: 20,
  // the entries the last head of the older code leaves are many: the upgrade decides them again
  commitEvery: 24,
  deploys: true,
  maxDiscarded: 0,
  rejected: [0.003, 0.15],
  covers: [
    "a user leaves",
    "a user comes back",
    "a user opens with an empty disk",
    "deploy",
    "deploy with a migration",
    "reloads after versionRequired",
    "discard outdatedVersion",
    "two tabs open on one disk",
    "upgrading, from a head of 1",
    "resync",
    "a tab decides by a mirror (applyTx)",
    "applyTx revert",
    "something done from a listener",
    "made again from inside the hook",
  ],
})
