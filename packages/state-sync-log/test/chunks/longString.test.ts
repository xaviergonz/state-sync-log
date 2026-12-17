import { expect, it } from "vitest"
import type { StateSyncLogJSONValue } from "../../src/contracts/json"
import { assembleChunksSync } from "../../src/encoding/chunkAssembly"
import { collectChunkKeys, encodeMissingChunks } from "../../src/encoding/chunks"
import { merkleRoot } from "../../src/encoding/chunkTree"

const long = "x".repeat(100_000)

function written(value: StateSyncLogJSONValue, stored = new Map<string, string>()) {
  const chunks = encodeMissingChunks(value, (key) => stored.has(key))
  let bytes = 0
  for (const [key, text] of chunks) {
    stored.set(key, text)
    bytes += text.length
  }
  return { chunks, bytes, stored }
}

it("an edit beside a long string does not write the string again", () => {
  const { stored } = written({ note: { done: false, text: long } })
  const edit = written({ note: { done: true, text: long } }, stored)
  expect(edit.bytes).toBeLessThan(500)
})

it("a long string is read back from its pieces", () => {
  const value = { note: { done: false, text: long }, list: [long, "short", `${long}!`] }
  const { stored, chunks } = written(value)
  // a run of one unit is cut where the rolling hash is lowest: pieces of the smallest size, all
  // the same one. That piece once, the last piece of each string, each string, and the root
  expect(chunks.size).toBe(6)
  expect([...collectChunkKeys(value)].sort()).toEqual([...stored.keys()].sort())
  expect(assembleChunksSync(merkleRoot(value), (key) => stored.get(key) ?? null)).toEqual(value)
})

it("a long string in a wide array and in a wide object is its own chunk too", () => {
  const array: StateSyncLogJSONValue[] = Array.from({ length: 500 }, (_, i) => i)
  array[250] = long
  const object: { [key: string]: StateSyncLogJSONValue } = {}
  for (let i = 0; i < 500; i++) object[`k${i}`] = i
  object.k250 = `${long}?`
  const value = { array, object }
  const { stored } = written(value)
  for (const text of stored.values()) {
    if (!text.startsWith('"')) {
      expect(text.length).toBeLessThan(10_000)
    }
  }
  expect([...collectChunkKeys(value)].sort()).toEqual([...stored.keys()].sort())
  expect(assembleChunksSync(merkleRoot(value), (key) => stored.get(key) ?? null)).toEqual(value)
})

it("a string that needs escaping counts by the text that is written", () => {
  // 3000 characters, 6002 of chunk text: its own chunk, and whole, as it ends with no place to
  // cut it
  const quotes = '"'.repeat(3000)
  const value = { a: quotes, b: 1 }
  const { stored, chunks } = written(value)
  expect(chunks.size).toBe(2)
  expect(assembleChunksSync(merkleRoot(value), (key) => stored.get(key) ?? null)).toEqual(value)
})
