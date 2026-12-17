import { expect, it } from "vitest"
import type { StateSyncLogJSONValue } from "../../src/contracts/json"
import { assembleChunksSync } from "../../src/encoding/chunkAssembly"
import { encodeMissingChunks } from "../../src/encoding/chunks"
import { merkleRoot } from "../../src/encoding/chunkTree"

it("a wide object is the same chunks whatever order its keys were put in", () => {
  const keys = Array.from({ length: 3000 }, (_, i) => `key-${(i * 7919) % 3000}`)
  const forwards: Record<string, StateSyncLogJSONValue> = {}
  const backwards: Record<string, StateSyncLogJSONValue> = {}
  for (const key of keys) forwards[key] = key.length
  for (const key of [...keys].reverse()) backwards[key] = key.length
  expect(Object.keys(forwards)).not.toEqual(Object.keys(backwards))
  expect(merkleRoot(backwards)).toBe(merkleRoot(forwards))

  const chunks = encodeMissingChunks(backwards, () => false)
  const read = assembleChunksSync(merkleRoot(forwards), (key) => chunks.get(key) ?? null)
  expect(read).toEqual(forwards)
  // and it is read back with its keys in order, as it always was
  expect(Object.keys(read as object)).toEqual([...keys].sort())
})
