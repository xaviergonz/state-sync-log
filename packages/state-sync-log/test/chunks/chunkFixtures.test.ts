import { describe, expect, it } from "vitest"
import type { StateSyncLogJSONValue } from "../../src/contracts/json"
import { assembleChunks } from "../../src/encoding/chunkAssembly"
import { encodeMissingChunks, indexLocalChunks } from "../../src/encoding/chunks"
import { merkleRoot, partOf } from "../../src/encoding/chunkTree"
import { hash128 } from "../../src/utils/hash"
import { fetchEach, groupLevels, seededRandom } from "../utils"

// Pinned roots and chunk texts: a change here is a change of codec (CODEC_ID). They are what
// any way of computing the chunks, from scratch or from an earlier version of the state, has to
// give.

/** Text of `length` units with no long repeats, so that it is cut by its content. */
function text(length: number, seed: number): string {
  const next = seededRandom(seed)
  const words = ["state", "sync", "log", "chunk", "piece", "über", "😀", "head", "commit", "a"]
  let result = ""
  while (result.length < length) result += `${words[next(words.length)]}${" .,\n"[next(4)]}`
  return result.slice(0, length)
}

const states: Record<string, () => StateSyncLogJSONValue> = {
  "a wide array of one level": () => Array.from({ length: 300 }, (_, i) => i * 7),
  "a wide array of two levels": () => ({ list: Array.from({ length: 3000 }, (_, i) => i) }),
  "a wide array of three levels": () => Array.from({ length: 20_000 }, (_, i) => `e${i}`),
  "repeated values in groups of the largest size": () => ({
    zeros: Array.from({ length: 1000 }, () => 0),
    pairs: Array.from({ length: 20_000 }, (_, i) => i % 2 === 0),
  }),
  "65 and 257 elements": () => ({
    a: Array.from({ length: 65 }, (_, i) => i),
    b: Array.from({ length: 257 }, () => "same"),
  }),
  "cards in a wide array": () =>
    Array.from({ length: 2000 }, (_, i) => ({
      id: `c${i}`,
      done: i % 5 === 0,
      text: text(400, i),
    })),
  "long strings": () => ({
    short: text(5000, 1),
    pieces: text(100_000, 2),
    groupsOfPieces: text(1_000_000, 3),
  }),
  "long strings in a wide array": () =>
    Array.from({ length: 150 }, (_, i) => (i % 30 === 0 ? text(40_000 + i, i) : `x${i}`)),
  "wide objects in arrays": () => {
    const next = seededRandom(5)
    const objectOf = (n: number) => {
      const object: Record<string, StateSyncLogJSONValue> = {}
      for (let i = 0; i < n; i++) object[`k${next(100_000)}`] = next(3) === 0 ? text(300, i) : i
      return object
    }
    return {
      small: [objectOf(100), objectOf(10), 1],
      wide: Array.from({ length: 200 }, (_, i) => (i % 40 === 0 ? objectOf(150 + i) : i)),
    }
  },
  "wide arrays in wide arrays": () =>
    Array.from({ length: 100 }, (_, i) =>
      i % 25 === 0 ? Array.from({ length: 70 + i * 40 }, (_, j) => i * 10_000 + j) : i
    ),
}

describe("chunks of fixed states", () => {
  it("are what they were", () => {
    const found: Record<string, [string, number, string]> = {}
    for (const [name, make] of Object.entries(states)) {
      const value = make()
      const chunks = encodeMissingChunks(value, () => false)
      const digest = hash128(
        [...chunks]
          .sort(([a], [b]) => (a < b ? -1 : 1))
          .map(([key, chunk]) => `${key}\n${chunk}`)
          .join("\n")
      )
      found[name] = [merkleRoot(value), chunks.size, digest]
    }
    expect(found).toMatchInlineSnapshot(`
      {
        "65 and 257 elements": [
          "b23e02229f09b5f2cdcd014713c9d0ce",
          3,
          "4341b96d1f0fc1a68264aefcfdfddde2",
        ],
        "a wide array of one level": [
          "71de47e64eb1bf1dca8cf5c9fda02db2",
          1,
          "8c240865e1b2fda114f529bb052b7ea4",
        ],
        "a wide array of three levels": [
          "7e6dbcf06c3f0885977e9aa4c931599b",
          268,
          "1aedb1f00758929b508930ff9184c3a5",
        ],
        "a wide array of two levels": [
          "fb324e69a3f38622b9afe9792f973468",
          24,
          "c2a5af3dc2b797242ac3305244f5a436",
        ],
        "cards in a wide array": [
          "cbe8c106fc466b9381cbca99be3dc1ae",
          253,
          "518f4500fc8f6f96f2405c9cefdc6685",
        ],
        "long strings": [
          "1eab7585aea6e1bd74618de2ca9bbcbe",
          302,
          "394d99dfa7293771c71b4199c11196ff",
        ],
        "long strings in a wide array": [
          "0333ff6cccb10d9f56893459f63388dc",
          48,
          "3b692383ef88606bd6886220ccec0de9",
        ],
        "repeated values in groups of the largest size": [
          "4d170b9a4f5f4e1bd90f0744dac394e8",
          5,
          "4a0dd9120b04cee6403a785a6b621549",
        ],
        "wide arrays in wide arrays": [
          "08e199ee8a1c290ea18fac719573915e",
          65,
          "b659ed53fd696f8d7202151e5648c3bb",
        ],
        "wide objects in arrays": [
          "9db9d9820c394d6dfdb2a9723eeba204",
          181,
          "d6e3d259f84b473995c1e136397c01f2",
        ],
      }
    `)
  })

  it("have as many levels of groups as their names say", () => {
    expect(groupLevels(states["a wide array of one level"]() as StateSyncLogJSONValue[])).toBe(1)
    const two = states["a wide array of two levels"]() as { list: StateSyncLogJSONValue[] }
    expect(groupLevels(two.list)).toBe(2)
    expect(groupLevels(states["a wide array of three levels"]() as StateSyncLogJSONValue[])).toBe(3)
    const long = states["long strings"]() as Record<string, string>
    expect(partOf(long.pieces).text?.group.kind).toBe("leaf")
    expect(partOf(long.groupsOfPieces).text?.group.kind).toBe("branch")
  })

  it("are assembled again from the chunks held of the value, the root fetched", async () => {
    for (const make of Object.values(states)) {
      const value = make()
      const root = merkleRoot(value)
      const chunks = encodeMissingChunks(value, () => false)
      const local = indexLocalChunks([value])
      local.delete(root)
      const fetched: string[] = []
      const assembled = await assembleChunks(
        root,
        fetchEach(async (key) => {
          fetched.push(key)
          return chunks.get(key) ?? null
        }),
        local
      )
      expect(assembled).toEqual(value)
      expect(fetched).toEqual([root])
    }
  })
})
