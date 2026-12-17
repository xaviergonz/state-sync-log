import { expect, it } from "vitest"
import type { StateSyncLogJSONValue } from "../../src/contracts/json"
import { encodeMissingChunks } from "../../src/encoding/chunks"
import { applyOps, createOps, type StateSyncLogOp } from "../../src/index"
import { cloneOps, cloneValue, MAX_KEY_LENGTH } from "../../src/ops/valueDomain"

const codeOf = (run: () => unknown) => {
  try {
    run()
  } catch (error) {
    return (error as { code?: string }).code
  }
  return "no error"
}

const longest = "k".repeat(MAX_KEY_LENGTH)
const tooLong = `${longest}k`

it("a key is 4096 characters long at most", () => {
  expect(MAX_KEY_LENGTH).toBe(4096)
  type State = { map: { [key: string]: number } }
  const state: State = { map: {} }

  const { ops, nextState } = createOps(state, (draft) => {
    draft.map[longest] = 1
  })
  expect(applyOps(state, ops)).toEqual(nextState)

  // in a recipe, in a value and in what a document starts with
  expect(
    codeOf(() =>
      createOps(state, (draft) => {
        draft.map[tooLong] = 1
      })
    )
  ).toBe("invalidValue")
  expect(codeOf(() => cloneValue({ a: [{ [tooLong]: 1 }] }))).toBe("invalidValue")
  expect(codeOf(() => cloneValue({ [longest]: 1 }))).toBe("no error")

  // in an op that comes from the log: its key, its path and its value
  const fails = (op: object) => codeOf(() => applyOps(state, [op as StateSyncLogOp]))
  expect(fails({ kind: "set", path: ["map"], key: tooLong, value: 1 })).toBe("opError")
  expect(fails({ kind: "setIf", path: ["map"], key: tooLong, if: "missing", value: 1 })).toBe(
    "opError"
  )
  expect(fails({ kind: "set", path: ["map", tooLong], key: "a", value: 1 })).toBe("opError")
  expect(fails({ kind: "set", path: [], key: "other", value: { [tooLong]: 1 } })).toBe("opError")
  expect(fails({ kind: "set", path: ["map"], key: longest, value: 1 })).toBe("no error")
})

it("the item key field of a splice is a key too, and may be empty", () => {
  const splice = (keyField: string): StateSyncLogOp => ({
    kind: "splice",
    path: ["list"],
    index: 0,
    deleteCount: 0,
    inserts: [{ [longest]: 1 }],
    keyField,
  })
  expect(codeOf(() => cloneOps([splice(tooLong)]))).toBe("invalidValue")
  expect(codeOf(() => cloneOps([splice(longest)]))).toBe("no error")
  expect(codeOf(() => cloneOps([splice("")]))).toBe("no error")
})

it("no chunk of the worst keys and values comes near what a blob may be", () => {
  // a control character takes six bytes in a chunk, the most a character can
  const key = (i: number) => `${String.fromCharCode(1).repeat(MAX_KEY_LENGTH - 4)}${1000 + i}`
  const value = String.fromCharCode(1).repeat(650)
  const largest = (state: StateSyncLogJSONValue) => {
    let bytes = 0
    for (const text of encodeMissingChunks(state, () => false).values()) {
      bytes = Math.max(bytes, new TextEncoder().encode(text).length)
    }
    return bytes
  }
  const objectOf = (count: number) =>
    Object.fromEntries(Array.from({ length: count }, (_, i) => [key(i), value]))

  const narrow = largest(objectOf(64))
  expect(narrow).toBeGreaterThan(1024 * 1024)
  expect(narrow).toBeLessThan(3 * 1024 * 1024)
  // more properties are more chunks, not larger ones
  expect(largest(objectOf(2000))).toBeLessThan(3 * 1024 * 1024)
})
