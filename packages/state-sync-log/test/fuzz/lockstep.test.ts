import { vi } from "vitest"
import { fuzzPreset } from "./engine"

vi.mock("../../src/utils/id", () => import("./ids"))

// One thing at a time: after every step everything comes to rest, and every client that is
// online has what the store has. Clients edit, go offline and come back, close their tabs and
// commit; nothing is lost and nothing is discarded.
fuzzPreset({
  name: "lockstep",
  file: "test/fuzz/lockstep.test.ts",
  seeds: 12,
  steps: 120,
  clients: 4,
  weights: { edit: 0.6, offline: 0.2, commit: 0.08, reopen: 0.07, churn: 0.05 },
  backOnline: 0.15,
  lockstep: true,
  maxDiscarded: 0,
  rejected: [0, 0.15],
  covers: [
    "a user leaves",
    "a user comes back",
    "a user opens with an empty disk",
    "edit addTask",
    "edit removeTask",
    "edit editTask",
    "edit addNote",
    "edit removeNote",
    "edit log",
    "edit settings",
    "edit readUpTo",
    "edit editText",
    "edit offline",
    "goes offline",
    "comes back online",
    "reopens",
    "reopens offline",
    "commit asked",
    "commit running",
    "commit of everything",
    "two tabs open on one disk",
    "resync",
    "a tab decides by a mirror (applyTx)",
    "applyTx revert",
    "something done from a listener",
  ],
})
