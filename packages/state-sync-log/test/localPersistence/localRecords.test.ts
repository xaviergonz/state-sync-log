import { describe, expect, it } from "vitest"
import {
  decodeLocalRecords,
  deleteLocalChunk,
  localEntryKey,
  localHeadKey,
  localOutboxKey,
  localOutboxStamp,
  parseLocalKey,
  putLocalChunk,
  putLocalEntry,
  putLocalHead,
  putLocalOutboxTx,
} from "../../src/doc/localRecords"
import type { StateSyncLogLocalWrite } from "../../src/doc/StateSyncLogLocalPersistence"
import { MemoryLocalPersistence } from "../utils"

const bytes = (...values: number[]) => new Uint8Array(values)
const entry = (index: number, ...values: number[]) => ({
  index,
  // a client id is any string
  client: `clié/nt-${index % 2}`,
  seq: index * 3,
  bytes: bytes(...values),
})

async function stored(...writes: StateSyncLogLocalWrite[]) {
  const persistence = new MemoryLocalPersistence()
  await persistence.write("doc", { read: "nothing", plan: () => writes })
  return persistence
}

describe("the records of a local copy", () => {
  it("reads back the head, the chunks, the entries in order and the outboxes", async () => {
    const persistence = await stored(
      putLocalEntry("g/k", entry(10, 1)),
      putLocalEntry("g/k", entry(9, 2)),
      putLocalEntry("g/k", entry(100, 3)),
      putLocalHead("g/k", 2, bytes(7)),
      putLocalChunk("kb", bytes(2)),
      putLocalChunk("ka", bytes(1)),
      putLocalOutboxTx("g/k", "zed", 2, 5, 40 + 2, bytes(2)),
      putLocalOutboxTx("g/k", "zed", 10, 6, 40 + 10, bytes(10)),
      putLocalOutboxTx("g/k", "abc", 1, 7, 40 + 1, bytes(1))
    )
    expect(persistence.data("doc")).toEqual({
      head: { history: "g/k", version: 2, bytes: bytes(7) },
      // in whatever order the store gives them: chunks are looked up by key
      chunks: expect.arrayContaining([
        { key: "ka", bytes: bytes(1) },
        { key: "kb", bytes: bytes(2) },
      ]),
      entries: [entry(9, 2), entry(10, 1), entry(100, 3)],
      // by the oldest tx stored of each, not by client
      outboxes: [
        {
          history: "g/k",
          client: "zed",
          txs: [
            { key: "o/g/k/zed/2", seq: 2, baseIndex: 42, bytes: bytes(2) },
            { key: "o/g/k/zed/10", seq: 10, baseIndex: 50, bytes: bytes(10) },
          ],
        },
        {
          history: "g/k",
          client: "abc",
          txs: [{ key: "o/g/k/abc/1", seq: 1, baseIndex: 41, bytes: bytes(1) }],
        },
      ],
      histories: new Set(["g/k"]),
    })
  })

  it("is nothing without a head, entries or txs, and skips records it does not know", () => {
    expect(decodeLocalRecords([])).toBeNull()
    expect(decodeLocalRecords([{ key: "c/k", bytes: bytes(1) }])).toBeNull()
    // the layouts before the generation, and then the incarnation, were in the keys
    expect(
      decodeLocalRecords([
        { key: "h", bytes: bytes(1) },
        { key: "s/g/1", bytes: bytes(1) },
        { key: "e/1", bytes: bytes(1) },
        { key: "o/client/1", bytes: bytes(1) },
        { key: "h/g/1", bytes: bytes(1) },
        { key: "e/g/1", bytes: bytes(1) },
        { key: "o/g/a/1", bytes: new Uint8Array(12) },
        { key: "future/x", bytes: bytes(1) },
      ])
    ).toBeNull()
    expect(
      decodeLocalRecords([
        { key: "h/g/k/1", bytes: bytes(1) },
        { key: "future/x", bytes: bytes(1) },
        // too short to hold its seq
        { key: "e/g/k/1", bytes: bytes(1) },
        // or its author: a client id longer than what is left
        { key: "e/g/k/2", bytes: new Uint8Array([...new Array(8).fill(0), 0, 0, 0, 9, 1]) },
        // or the index its tx was written on
        { key: "o/g/k/a/1", bytes: new Uint8Array(12) },
      ])
    ).toMatchObject({
      head: { history: "g/k", version: 1 },
      chunks: [],
      entries: [],
      outboxes: [],
    })
  })

  it("gives only the entries of the history of the head, and the outboxes of every one", async () => {
    const persistence = await stored(
      putLocalHead("g2/k", 1, bytes(7)),
      putLocalEntry("g1/k", entry(5, 1)),
      putLocalEntry("g2/k", entry(7, 3)),
      putLocalOutboxTx("g1/k", "a", 1, 1, 40 + 1, bytes(1)),
      putLocalOutboxTx("g2/k", "a", 1, 2, 40 + 1, bytes(2))
    )
    const data = persistence.data("doc")!
    expect(data.entries).toEqual([entry(7, 3)])
    expect(data.outboxes.map((o) => [o.history, o.client])).toEqual([
      ["g1/k", "a"],
      ["g2/k", "a"],
    ])
    expect([...data.histories].sort()).toEqual(["g1/k", "g2/k"])
  })

  it("uses no head when there is more than one", async () => {
    const persistence = await stored(
      putLocalHead("g/k", 1, bytes(7)),
      putLocalHead("g/k", 2, bytes(8)),
      putLocalEntry("g/k", entry(7, 3))
    )
    const data = persistence.data("doc")!
    expect(data.head).toBeNull()
    expect(data.entries).toEqual([])
  })

  it("deletes an entry, a tx of one client and a chunk by their keys", async () => {
    const persistence = await stored(
      putLocalHead("g/k", 1, bytes(7)),
      ...[1, 2, 3, 10].map((index) => putLocalEntry("g/k", entry(index, index))),
      ...[1, 2, 3].map((seq) => putLocalOutboxTx("g/k", "a", seq, seq, 40 + seq, bytes(seq))),
      ...[1, 2].map((seq) => putLocalOutboxTx("g/k", "ab", seq, 10 + seq, 40 + seq, bytes(seq))),
      putLocalChunk("ka", bytes(1)),
      putLocalChunk("kab", bytes(2))
    )
    await persistence.write("doc", {
      read: "nothing",
      plan: () => [
        { kind: "delete", key: localEntryKey("g/k", 1) },
        { kind: "delete", key: localEntryKey("g/k", 2) },
        { kind: "delete", key: localOutboxKey("g/k", "a", 1) },
        { kind: "delete", key: localOutboxKey("g/k", "a", 2) },
        deleteLocalChunk("ka"),
      ],
    })
    const data = persistence.data("doc")!
    expect(data.entries.map((e) => e.index)).toEqual([3, 10])
    expect(data.outboxes.map((o) => [o.client, o.txs.map((tx) => tx.seq)])).toEqual([
      ["a", [3]],
      ["ab", [1, 2]],
    ])
    expect(data.chunks.map((chunk) => chunk.key)).toEqual(["kab"])
  })

  it("tells what a record is by its key", () => {
    expect(parseLocalKey(localHeadKey("g/k", 3))).toEqual({
      kind: "head",
      history: "g/k",
      version: 3,
    })
    expect(parseLocalKey("c/e/7")).toEqual({ kind: "chunk", key: "e/7" })
    expect(parseLocalKey(localEntryKey("g/k", 12))).toEqual({
      kind: "entry",
      history: "g/k",
      index: 12,
    })
    // a client id is any string
    expect(parseLocalKey(localOutboxKey("g/k", "a/b", 4))).toEqual({
      kind: "outbox",
      history: "g/k",
      client: "a/b",
      seq: 4,
    })
    for (const key of [
      "h",
      "h/g",
      "h/g/1",
      "h/g/k",
      "h/g/k/x",
      "h//k/1",
      "h/g//1",
      "s/g/k/1",
      "e/g/1",
      "e/g/k",
      "e/g/k/x",
      "e/g/k/1/1",
      "o/g/a/1",
      "o/g/k/1",
      "o/g/k/a/x",
      "x/g/k/1",
    ]) {
      expect(parseLocalKey(key)).toBeNull()
    }
  })

  it("never stamps two txs alike", () => {
    const stamps = Array.from({ length: 1000 }, () => localOutboxStamp())
    expect(new Set(stamps).size).toBe(1000)
    expect([...stamps].sort((a, b) => a - b)).toEqual(stamps)
  })
})
