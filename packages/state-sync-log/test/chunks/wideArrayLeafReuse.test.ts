import { expect, it } from "vitest"
import type { StateSyncLogJSONValue } from "../../src/contracts/json"
import { assembleChunks } from "../../src/encoding/chunkAssembly"
import { collectChunkKeys, encodeMissingChunks, indexLocalChunks } from "../../src/encoding/chunks"
import { closes, infoOf, merkleRoot, partOf } from "../../src/encoding/chunkTree"
import { noteCopy } from "../../src/ops/copyOrigin"
import {
  expectSameAsFresh,
  fetchEach,
  groupLevels,
  jsonCopy,
  leafGroupsOf as leavesOf,
} from "../utils"

// A wide array that is known to be a copy of another takes the leaf groups of it that are still
// groups of the copy, as they are, and makes again only the rest.

/** `copy`, made from `original`, hashed: what it took of it, and what it made. */
function hashCopy(original: StateSyncLogJSONValue[], copy: StateSyncLogJSONValue[]) {
  merkleRoot(original)
  noteCopy(copy, original)
  const before = new Set(leavesOf(original))
  const after = leavesOf(copy)
  expectSameAsFresh(copy)
  const kept = after.filter((leaf) => before.has(leaf)).length
  return { kept, made: after.length - kept, total: after.length }
}

const closesAlone = (value: StateSyncLogJSONValue) => closes(partOf(value))

/** A number that closes the group it is in, and one that does not, nor do full groups of it. */
let closing = 0
while (!closesAlone(closing)) closing++
let open = 0
while (closesAlone(open) || leavesOf(Array.from({ length: 96 }, () => open)).some(closes)) open++

const numbers = (length: number, from = 0) => Array.from({ length }, (_, i) => from + i)

it("an edit keeps the leaves it does not touch, the same objects", () => {
  const list = numbers(100_000)
  const middle = 50_000
  const cases: Record<string, StateSyncLogJSONValue[]> = {
    "one changed": list.map((item, i) => (i === middle ? -1 : item)),
    "one inserted at the start": [-1, ...list],
    "one appended": [...list, -1],
    "two far inserts": [
      ...list.slice(0, 25_000),
      -1,
      ...list.slice(25_000, 75_000),
      -2,
      ...list.slice(75_000),
    ],
    "a move": [
      ...list.slice(0, 25_000),
      ...list.slice(25_001, 75_000),
      list[25_000],
      ...list.slice(75_000),
    ],
    "a block deleted": [...list.slice(0, 40_000), ...list.slice(41_000)],
  }
  for (const [name, copy] of Object.entries(cases)) {
    const { made, total } = hashCopy(list, copy)
    expect(made, name).toBeLessThanOrEqual(6)
    expect(total, name).toBeGreaterThan(1000)
  }
})

it("a block inserted and an element removed after it keep the leaves between them", () => {
  // between the two, the elements moved by the block, one more than the array grew
  const list = numbers(100_000)
  const block = numbers(2000, -10_000)
  const copy = [
    ...list.slice(0, 10_000),
    ...block,
    ...list.slice(10_000, 90_000),
    ...list.slice(90_001),
  ]
  const { made } = hashCopy(list, copy)
  // the block, about 2000 / 8 leaves, and the ones at its ends and at the removal
  expect(made).toBeLessThanOrEqual(270)
})

it("an array appended to that ended without closing its last group makes that group again", () => {
  // 65 equal elements that do not close: two groups of the largest size, and one that ended
  // with the array
  const same = Array.from({ length: 65 }, () => open)
  expect(leavesOf(same).map((leaf) => leaf.closed)).toEqual([true, true, false])
  expect(hashCopy(same, [...same, open])).toEqual({ kept: 2, made: 1, total: 3 })

  // one whose last group closed by its hash: that group is kept
  const closed = [...numbers(80, 1000), closing]
  const leaves = leavesOf(closed)
  expect(leaves[leaves.length - 1].closed).toBe(true)
  const appended = hashCopy(closed, [...closed, open])
  expect(appended.kept).toBe(leaves.length)
  expect(appended.made).toBe(1)
})

it("an array that grows and shrinks past 64 elements and past full groups hashes as a fresh copy", () => {
  for (const lengths of [
    [64, 65, 64, 66, 65],
    [95, 96, 97, 96, 95, 110, 95],
  ]) {
    let list = Array.from({ length: lengths[0] }, () => open)
    merkleRoot(list)
    for (const length of lengths.slice(1)) {
      const copy = Array.from({ length }, () => open)
      hashCopy(list, copy)
      list = copy
    }
  }
  // 96 equal elements that do not close are three groups that closed by their size: all kept
  const full = Array.from({ length: 96 }, () => open)
  expect(leavesOf(full).map((leaf) => leaf.closed)).toEqual([true, true, true])
  expect(hashCopy(full, [...full, open])).toEqual({ kept: 3, made: 1, total: 4 })
})

it("an array that gains and loses levels of groups hashes as a fresh copy", () => {
  // from one leaf of elements that do not close; with elements that close, one leaf each, so
  // that there are levels above them soon
  for (const [value, block, top] of [
    [closing, 1000, 3],
    [open, 9000, 2],
  ] as const) {
    let list: StateSyncLogJSONValue[] = Array.from({ length: 65 }, () => open)
    merkleRoot(list)
    const seen = new Set([groupLevels(list)])
    while (groupLevels(list) < top) {
      const copy = [...list, ...Array.from({ length: block }, () => value)]
      hashCopy(list, copy)
      list = copy
      seen.add(groupLevels(list))
    }
    while (list.length > 65) {
      const copy = list.slice(0, Math.max(65, list.length - block))
      hashCopy(list, copy)
      list = copy
      seen.add(groupLevels(list))
    }
    expect([...seen].sort()).toEqual(top === 3 ? [1, 2, 3] : [1, 2])
  }
})

it("an array that grew by the length of some leaves keeps the leaves it pushed on", () => {
  // leaves of two elements: a number that does not close, and one that does
  const opens = (count: number, from: number) => {
    const found: number[] = []
    for (let n = from; found.length < count; n++) {
      if (!closesAlone(n)) found.push(n)
    }
    return found
  }
  const pairs = (firsts: number[]) => firsts.flatMap((first) => [first, closing])
  const list = pairs(opens(97, closing + 1))
  merkleRoot(list)
  const before = leavesOf(list)
  expect(before.length).toBe(97)
  // six leaves ahead of the rest: at each place of the copy the origin has a leaf, another one,
  // and the one that was pushed there is further than the leaves near it
  const copy = [...pairs(opens(6, closing + 1_000_000)), ...list]
  const { made } = hashCopy(list, copy)
  expect(made).toBe(6)
  expect(leavesOf(copy)[6]).toBe(before[0])
})

it("a wide array of long strings and wide objects is read back from local and fetched chunks", async () => {
  const wideObject = (n: number) =>
    Object.fromEntries(numbers(100).map((i) => [`k${i}`, n * 1000 + i]))
  const list: StateSyncLogJSONValue[] = numbers(3000).map((i) =>
    i % 200 === 0
      ? `${"long text of its own ".repeat(1000)}${i}`
      : i % 300 === 7
        ? wideObject(i)
        : { id: i, text: `card ${i} ${"x".repeat(80)}` }
  )
  const value = { list }
  merkleRoot(value)
  const stored = encodeMissingChunks(value, () => false)

  const copy = list.slice()
  copy.splice(1500, 0, "inserted", wideObject(-1), `${"another long text ".repeat(800)}`)
  copy[10] = { id: -1 }
  noteCopy(copy, list)
  const after = { list: copy }
  expectSameAsFresh(after)
  expect(new Set(indexLocalChunks([after]).keys())).toEqual(collectChunkKeys(jsonCopy(after)))
  const listLeaves = new Set(leavesOf(list))
  expect(leavesOf(copy).filter((leaf) => listLeaves.has(leaf)).length).toBeGreaterThan(20)

  const added = encodeMissingChunks(after, (key) => stored.has(key))
  const fetched: string[] = []
  const assembled = await assembleChunks(
    merkleRoot(after),
    fetchEach(async (key) => {
      fetched.push(key)
      return added.get(key) ?? stored.get(key) ?? null
    }),
    indexLocalChunks([value])
  )
  expect(assembled).toEqual(after)
  expect(fetched.sort()).toEqual([...added.keys()].sort())
})

it("no group of a copy holds on to the array it was made from", () => {
  const list = numbers(20_000).map((i) => (i % 9 === 0 ? `${"s".repeat(5000)}${i}` : i))
  merkleRoot(list)
  const copy = [-1, ...list.slice(0, 10_000), -2, ...list.slice(10_000)]
  noteCopy(copy, list)
  merkleRoot(copy)
  const seen = new Set<unknown>()
  const walk = (value: unknown) => {
    if (value === null || typeof value !== "object" || seen.has(value)) return
    expect(value).not.toBe(list)
    seen.add(value)
    const values = value instanceof Map ? [...value.values()] : Object.values(value)
    for (const item of values) walk(item)
  }
  walk(infoOf(copy))
  expect(seen.size).toBeGreaterThan(300)
})
