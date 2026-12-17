import { vi } from "vitest"
import { fuzzPreset } from "./engine"

vi.mock("../../src/utils/id", () => import("./ids"))

// Things fail: calls of the storage before they are made and after (the answer of the
// database is lost), calls and answers lost on the network, writes to the disk, a record of
// the disk lost while a tab is closed. In one seed of four the document is deleted near the
// end. Nothing is lost that the library could have kept.
fuzzPreset({
  name: "faults",
  file: "test/fuzz/faults.test.ts",
  seeds: 32,
  steps: 160,
  clients: 4,
  weights: { edit: 0.4, offline: 0.08, commit: 0.03, reopen: 0.04, churn: 0.04 },
  backOnline: 0.15,
  restEvery: 20,
  blobGraceMs: 4000,
  faults: true,
  // commits fail often, and while things are at rest nothing fails: more of them come while it can
  commitEvery: 4,
  restarts: true,
  deletes: true,
  protocol: true,
  maxDiscarded: 0.03,
  rejected: [0.003, 0.15],
  covers: [
    "over the protocol",
    "protocol: behind",
    "protocol: subscribes again",
    "protocol: entries before the answer to the append",
    "a user leaves",
    "a user comes back",
    "a user opens with an empty disk",
    "storage fails before append",
    "storage fails after append",
    "storage fails after commit",
    "a call is lost",
    "the heartbeat finds a lost push",
    "chunks fail",
    "an answer is lost",
    "the disk fails",
    "fault persistence",
    "disk retrying",
    "a record of the disk is lost",
    "discard outOfSequence",
    "delete",
    "discard documentDeleted",
    "documentDeleted: disk write",
    "two tabs open on one disk",
    "the store sweeps its blobs",
    "resync",
    "a tab decides by a mirror (applyTx)",
    "applyTx revert",
    "something done from a listener",
    "the server restarts",
    "the server restarts, with a lower limit",
  ],
})
