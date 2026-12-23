import { describe, expect, it } from "vitest"
import type { StateSyncLogJSONValue } from "../../src/contracts/json"
import { collectChunkKeys, encodeMissingChunks } from "../../src/encoding/chunks"
import { type Bucket, infoOf } from "../../src/encoding/chunkTree"
import { applyOps, type StateSyncLogOp } from "../../src/index"
import { seededRandom } from "../utils"

/** A card of about 200 bytes, with nothing that repeats from one to another. */
const card = (i: number) => ({ id: `c${i}`, text: `${i} `.repeat(400).slice(0, 170), done: false })

/** The bytes of the chunks that 10 edits of cards anywhere add to a state. */
function bytesOfTenEdits(cards: StateSyncLogJSONValue[] | Record<string, StateSyncLogJSONValue>) {
  const count = Object.keys(cards).length
  const next = seededRandom(7)
  const before = { cards }
  const stored = collectChunkKeys(before)
  const ops = Array.from({ length: 10 }, (): StateSyncLogOp => {
    const at = next(count)
    const path = ["cards", Array.isArray(cards) ? at : `card-${at}`]
    return { kind: "set", path, key: "done", value: true }
  })
  let bytes = 0
  const added = encodeMissingChunks(applyOps(before, ops), (key) => stored.has(key))
  for (const chunk of added.values()) bytes += chunk.length
  return bytes
}

const mapOf = <T>(count: number, value: (i: number) => T) =>
  Object.fromEntries(Array.from({ length: count }, (_, i) => [`card-${i}`, value(i)]))

describe("what a few edits of a large document upload", () => {
  // a chunk holds a few cards and not a hundred, whatever the size of the document
  const most = 60_000

  it("is little in a list", () => {
    for (const count of [5000, 10_000, 20_000]) {
      const list = Array.from({ length: count }, (_, i) => card(i))
      expect(bytesOfTenEdits(list), `${count} cards`).toBeLessThan(most)
    }
  })

  it("is little in an object", () => {
    for (const count of [5000, 10_000, 15_000, 20_000]) {
      expect(bytesOfTenEdits(mapOf(count, card)), `${count} cards`).toBeLessThan(most)
    }
  })
})

it("no size of an object leaves its buckets almost empty: each one takes memory", () => {
  const leaves = (bucket: Bucket): number =>
    bucket.kind === "leaf" ? 1 : bucket.children.reduce((sum, child) => sum + leaves(child), 0)
  for (let count = 100; count < 20_000; count = Math.round(count * 1.3)) {
    const { wide } = infoOf(mapOf(count, (i) => i))
    if (wide?.kind !== "bucket") throw new Error("not a wide object")
    expect(count / leaves(wide.bucket), `${count} keys`).toBeGreaterThan(4)
  }
})
