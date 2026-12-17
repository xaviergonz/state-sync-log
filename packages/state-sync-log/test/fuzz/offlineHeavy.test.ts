import { vi } from "vitest"
import { fuzzPreset } from "./engine"

vi.mock("../../src/utils/id", () => import("./ids"))

// Clients that are offline much of the time: they edit there, close their tabs and open them
// again without the network, and come back to a log others have moved on. Once in a run the
// clock of the store passes the offline window while a client waits to send: what it had is
// discarded, and nothing else.
fuzzPreset({
  name: "offline-heavy",
  file: "test/fuzz/offlineHeavy.test.ts",
  seeds: 30,
  steps: 320,
  clients: 4,
  weights: { edit: 0.35, offline: 0.2, commit: 0.02, reopen: 0.05, churn: 0.04 },
  backOnline: 0.04,
  restEvery: 30,
  offlineWindowMs: 12 * 60 * 60 * 1000,
  expiry: true,
  maxDiscarded: 0.2,
  rejected: [0.003, 0.15],
  covers: [
    "a user leaves",
    "a user comes back",
    "a user opens with an empty disk",
    "edit offline",
    "goes offline",
    "comes back online",
    "reopens offline",
    "offline: disk write",
    "catchingUp: reply sync",
    "the window passes",
    "discard expired",
    "rebased",
    "rejected validation",
    "two tabs open on one disk",
    "resync",
    "a tab decides by a mirror (applyTx)",
    "applyTx revert",
    "something done from a listener",
    "made again from inside the hook",
  ],
})
