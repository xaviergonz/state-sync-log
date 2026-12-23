import { expect, it } from "vitest"
import type { StateSyncLogJSONValue } from "../../src/contracts/json"
import { assembleChunksSync } from "../../src/encoding/chunkAssembly"
import { encodeMissingChunks, indexLocalChunks } from "../../src/encoding/chunks"
import { merkleRoot } from "../../src/encoding/chunkTree"
import { applyOps, type StateSyncLogOp } from "../../src/index"
import { seededRandom } from "../utils"

type State = { map: { [key: string]: StateSyncLogJSONValue }; other: number }

/** A generator of numbers that gives the same ones each run. */
const fresh = <T>(value: T): T => JSON.parse(JSON.stringify(value))

function readBack(state: State): StateSyncLogJSONValue {
  const chunks = encodeMissingChunks(state, () => false)
  return assembleChunksSync(merkleRoot(state), (key) => chunks.get(key) ?? null)
}

it("a wide object that comes from another is the chunks it would be by itself", () => {
  for (const seed of [1, 2, 3]) {
    const next = seededRandom(seed)
    let state: State = { map: {}, other: 0 }
    for (let i = 0; i < 400; i++) state.map[`k${i}`] = i
    merkleRoot(state)
    let made = 400

    for (let round = 0; round < 60; round++) {
      // some rounds change a little, some a lot, and some take the object below what is wide
      const edits = [1, 3, 20, 150, 500][next(5)]
      for (let i = 0; i < edits; i++) {
        const keys = Object.keys(state.map)
        const existing = keys.length === 0 ? `k${made}` : keys[next(keys.length)]
        const what = next(10)
        let op: StateSyncLogOp
        if (what < 3) {
          op = {
            kind: "set",
            path: ["map"],
            key: `k${made++}`,
            value: { n: made, text: "x".repeat(next(600)) },
          }
        } else if (what < 6 && keys.length > 0) {
          op = { kind: "delete", path: ["map"], key: existing }
        } else if (what < 9) {
          op = { kind: "set", path: ["map"], key: existing, value: next(1000) }
        } else {
          op = { kind: "set", path: [], key: "other", value: round }
        }
        state = applyOps(state, [op])
      }
      // some of the states in between are hashed and some are not
      if (next(3) > 0) {
        expect(merkleRoot(state)).toBe(merkleRoot(fresh(state)))
        expect(readBack(state)).toEqual(state)
      }
    }
    // down to a few keys, and wide again
    for (const key of Object.keys(state.map).slice(10)) {
      state = applyOps(state, [{ kind: "delete", path: ["map"], key }])
    }
    expect(merkleRoot(state)).toBe(merkleRoot(fresh(state)))
    for (let i = 0; i < 200; i++) {
      state = applyOps(state, [{ kind: "set", path: ["map"], key: `again${i}`, value: i }])
      if (i % 50 === 0) expect(merkleRoot(state)).toBe(merkleRoot(fresh(state)))
    }
    expect(merkleRoot(state)).toBe(merkleRoot(fresh(state)))
    expect(readBack(state)).toEqual(state)
  }
})

it("a copy with one key changed holds the buckets of the other keys as they were, not copies", () => {
  let state: State = { map: {}, other: 0 }
  // big enough values for every bucket to be a chunk of its own
  for (let i = 0; i < 400; i++) state.map[`k${i}`] = `value ${i} ${"x".repeat(200)}`
  const bucketsOf = (of: State) => {
    const found = new Map<string, unknown>()
    for (const [key, node] of indexLocalChunks([of])) {
      const { kind, bucket } = node as { kind: string; bucket?: unknown }
      if (kind === "bucket") found.set(key, bucket)
    }
    return found
  }
  const before = bucketsOf(state)
  expect(before.size).toBeGreaterThan(8)

  state = applyOps(state, [{ kind: "set", path: ["map"], key: "k7", value: "another" }])
  const after = bucketsOf(state)
  let shared = 0
  for (const [key, bucket] of after) {
    if (before.has(key)) {
      // the very one: nothing was made for a bucket the edit did not touch
      expect(bucket).toBe(before.get(key))
      shared++
    }
  }
  // the bucket with the key, and the one that names it
  expect(after.size - shared).toBe(2)
  expect(merkleRoot(state)).toBe(merkleRoot(fresh(state)))
  expect(readBack(state)).toEqual(state)
})
