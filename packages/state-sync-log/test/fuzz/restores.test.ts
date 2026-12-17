import { vi } from "vitest"
import { fuzzPreset } from "./engine"

vi.mock("../../src/utils/id", () => import("./ids"))

// Backups are taken as the clients go, and one or two of them are restored: most with the
// servers stopped, as the runbook says, some with the connections still open. Every client
// stops with "historyReplaced" and the application loads it again, on the restored log.
fuzzPreset({
  name: "restores",
  file: "test/fuzz/restores.test.ts",
  seeds: 15,
  steps: 400,
  clients: 4,
  weights: { edit: 0.4, offline: 0.08, commit: 0.03, reopen: 0.03, churn: 0.04 },
  backOnline: 0.15,
  restEvery: 20,
  restores: true,
  maxDiscarded: 0,
  rejected: [0.003, 0.15],
  covers: [
    "a user leaves",
    "a user comes back",
    "a user opens with an empty disk",
    "backup",
    "restore",
    "restore, live",
    "stop historyReplaced",
    "reloads after historyReplaced",
    "discard historyReplaced",
    "historyReplaced: disk write",
    "made again after a discard",
    "two tabs open on one disk",
    "resync",
    "a tab decides by a mirror (applyTx)",
    "applyTx revert",
    "something done from a listener",
  ],
})
