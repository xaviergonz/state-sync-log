import { it } from "vitest"
import type { StateSyncLogJSONValue } from "../../src/contracts/json"
import { merkleRoot } from "../../src/encoding/chunkTree"
import { applyOps, type StateSyncLogOp } from "../../src/index"
import { noteCopy } from "../../src/ops/copyOrigin"
import { expectSameAsFresh } from "../utils"

// A wide array hashed after edits of an earlier version of it, which may reuse what was worked
// out for that version, has the root and the chunks of the same array hashed from nothing: a
// JSON clone, which no copy origin is known of.

/** A generator of numbers that gives the same ones each run. */
function random(seed: number) {
  let state = seed
  return (below: number) => {
    state = (state * 1664525 + 1013904223) >>> 0
    return (state >>> 8) % below
  }
}

type Make = (next: (below: number) => number) => StateSyncLogJSONValue

/** Long strings, each its own chunk, some of them in pieces. */
const longStrings = Array.from({ length: 4 }, (_, i) =>
  `${"chunk of its own ".repeat(300 + i * 400)}${i}`.slice(0, 5000 + i * 9000)
)

const wideObjects = Array.from({ length: 3 }, (_, i) => {
  const object: Record<string, StateSyncLogJSONValue> = {}
  for (let k = 0; k < 70 + i * 30; k++) object[`key${k}`] = k * (i + 1)
  return object
})

const kinds: Record<string, { make: Make; length: number }> = {
  // few distinct values: many groups end at the largest size
  "repeated primitives": {
    make: (next) => [0, 1, true, null, "a"][next(5)],
    length: 22_000,
  },
  "one value": { make: () => "same", length: 21_000 },
  "distinct numbers": { make: (next) => next(1e9), length: 25_000 },
  mixed: {
    make: (next) => {
      const what = next(10)
      if (what === 0) return longStrings[next(longStrings.length)]
      if (what === 1) return wideObjects[next(wideObjects.length)]
      if (what < 4) return { id: next(1e6), tags: [next(9), next(9)] }
      if (what < 6) return `s${next(500)}`
      return next(1000)
    },
    length: 3000,
  },
}

/** Hashed, so that it can be given as the origin of an array it has nothing to do with. */
const unrelated: StateSyncLogJSONValue[] = Array.from({ length: 500 }, (_, i) => i * 3)
merkleRoot(unrelated)

/** One edit of `list`, on a copy of it, as an op list would make it. */
function edit(
  list: StateSyncLogJSONValue[],
  next: (below: number) => number,
  make: Make
): StateSyncLogJSONValue[] {
  const copy = list.slice()
  const at = next(copy.length + 1)
  switch (next(7)) {
    case 0:
      if (copy.length > 0) copy[Math.min(at, copy.length - 1)] = make(next)
      break
    case 1:
      copy.splice(
        at,
        0,
        ...Array.from({ length: 1 + next(next(2) === 0 ? 3 : 400) }, () => make(next))
      )
      break
    case 2:
      copy.splice(at, 1 + next(next(2) === 0 ? 3 : 400))
      break
    case 3: {
      // a move
      if (copy.length < 2) break
      const [item] = copy.splice(Math.min(at, copy.length - 1), 1)
      copy.splice(next(copy.length + 1), 0, item)
      break
    }
    case 4:
      copy.push(make(next))
      break
    case 5:
      copy.unshift(make(next))
      break
    default: {
      // a block moved
      const count = 1 + next(300)
      const block = copy.splice(at, count)
      copy.splice(next(copy.length + 1), 0, ...block)
    }
  }
  return copy
}

it("a wide array hashed from its origin has the root and chunks of a fresh copy", () => {
  for (const [name, { make, length }] of Object.entries(kinds)) {
    for (const seed of [1, 2]) {
      const next = random(seed * 7919 + name.length)
      let list: StateSyncLogJSONValue[] = Array.from({ length }, () => make(next))
      expectSameAsFresh(list)
      /** Versions hashed so far: a wrong origin is taken from them. */
      const hashed: StateSyncLogJSONValue[][] = [list]
      for (let round = 0; round < 25; round++) {
        // a few edits, each a copy of the one before: some versions are never hashed
        const edits = 1 + next(next(3) === 0 ? 12 : 3)
        for (let i = 0; i < edits; i++) {
          const copy = edit(list, next, make)
          noteCopy(copy, list)
          list = copy
        }
        // wrong origins: an older version, or one of another array
        const wrong = next(8)
        if (wrong === 0) noteCopy(list, hashed[next(hashed.length)])
        else if (wrong === 1) noteCopy(list, unrelated)
        if (next(4) > 0) {
          expectSameAsFresh(list)
          hashed.push(list)
        }
      }
      expectSameAsFresh(list)
    }
  }
}, 120_000)

it("an array that goes down to 64 elements or less and up again hashes as a fresh copy", () => {
  const next = random(11)
  let list: StateSyncLogJSONValue[] = Array.from({ length: 2000 }, (_, i) => i)
  merkleRoot(list)
  for (let round = 0; round < 30; round++) {
    const copy =
      round % 3 === 0
        ? list.slice(0, 40 + next(30))
        : [...list, ...Array.from({ length: next(2000) }, () => next(1e6))]
    noteCopy(copy, list)
    list = copy
    expectSameAsFresh(list)
  }
})

it("a state edited by ops hashes as a fresh copy", () => {
  const next = random(5)
  type State = { list: StateSyncLogJSONValue[]; other: number }
  let state: State = {
    list: Array.from({ length: 20_000 }, (_, i) => (i % 7 === 0 ? { id: i } : i)),
    other: 0,
  }
  expectSameAsFresh(state)
  for (let round = 0; round < 40; round++) {
    const ops: StateSyncLogOp[] = []
    for (let i = 0, count = 1 + next(4); i < count; i++) {
      const length = state.list.length
      const what = next(5)
      if (what === 0) {
        ops.push({ kind: "set", path: ["list"], key: next(length - 10), value: next(100) })
      } else if (what === 1) {
        ops.push({
          kind: "splice",
          path: ["list"],
          index: next(length - 10),
          deleteCount: next(3),
          inserts: [next(1e6), { id: next(1e6) }],
        })
      } else if (what === 2) {
        ops.push({ kind: "move", path: ["list"], from: next(length - 10), to: next(length - 10) })
      } else if (what === 3) {
        ops.push({ kind: "set", path: ["list"], key: next(length - 10), value: { id: next(1e6) } })
      } else {
        ops.push({ kind: "set", path: [], key: "other", value: round })
      }
    }
    state = applyOps(state, ops)
    if (next(3) > 0) expectSameAsFresh(state)
  }
  expectSameAsFresh(state)
}, 60_000)
