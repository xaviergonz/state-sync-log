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
  "a wide array of two levels": () => ({ list: Array.from({ length: 20_000 }, (_, i) => i) }),
  "a wide array of three levels": () => Array.from({ length: 300_000 }, (_, i) => `e${i}`),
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
          "68aa5df417dba84ac8fa8bf2a732c959",
          4,
          "e56cfd707a6d672bf734490f703f179b",
        ],
        "a wide array of one level": [
          "707a8873f9c4aada87abcb2640bc5053",
          4,
          "ed4fdeab4d49d674dd2fe5ceda62103d",
        ],
        "a wide array of three levels": [
          "aea69fc507788697a0cb96f2fc229513",
          3259,
          "d32dcb53e03c68533208a8718fa8a8d7",
        ],
        "a wide array of two levels": [
          "0ec0f6b0ce236a6459fc81d6ef19ea49",
          165,
          "b2766c9630a8c29ab41447b057f1abc1",
        ],
        "cards in a wide array": [
          "1d79e9eb435a31fdb747932644f78937",
          23,
          "354294af50ddb5d61bcc8dbbb94d4ec7",
        ],
        "long strings": [
          "c98861019dcf5941fc351a69a3e4f027",
          289,
          "2833bd4b95c2458ac0f7427a565737a6",
        ],
        "long strings in a wide array": [
          "83851ee10be1aadbbe9679a0de06395a",
          50,
          "717b135c4084d11f1671094754e8aa27",
        ],
        "repeated values in groups of the largest size": [
          "7fe1b4d75ed6b5a5c2e7290956194cae",
          7,
          "a65b6fc5f470322190e00e1600516038",
        ],
        "wide arrays in wide arrays": [
          "e1bd356fec39e2b4220145a4bb2fd209",
          65,
          "b69df01ca51e75bfd8f4a07a35762c39",
        ],
        "wide objects in arrays": [
          "5021af23eabb425a02d8db9a469dd517",
          104,
          "32d452df1ba9bb8fc21b82fc2eeecc81",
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
