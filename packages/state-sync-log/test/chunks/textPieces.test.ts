import { expect, it } from "vitest"
import type { StateSyncLogJSONValue } from "../../src/contracts/json"
import { assembleChunks, assembleChunksSync } from "../../src/encoding/chunkAssembly"
import { collectChunkKeys, encodeMissingChunks, indexLocalChunks } from "../../src/encoding/chunks"
import { merkleRoot, textCuts } from "../../src/encoding/chunkTree"
import { hash128 } from "../../src/utils/hash"
import { fetchEach } from "../utils"

/** Prose of about `length` code units: words, punctuation, accents, emoji and new lines. */
function prose(length: number, seed = 1): string {
  // mulberry32
  let state = seed
  const next = (n: number) => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) % n
  }
  const words = [
    "the",
    "log",
    "of",
    "a",
    "document",
    "is",
    "decided",
    "by",
    "every",
    "client",
    "in",
    "order",
    "café",
    "naïve",
    "über",
    "señal",
    "edit",
    "string",
    "piece",
    "store",
    "commit",
    "head",
    "😀",
    "🎉",
    "chunk",
    "with",
    "and",
    "when",
    "replay",
    "server",
    "offline",
    "text",
  ]
  let text = ""
  while (text.length < length) {
    let sentence = ""
    const count = 4 + next(14)
    for (let i = 0; i < count; i++) sentence += `${i === 0 ? "" : " "}${words[next(words.length)]}`
    text += `${sentence}${[". ", "! ", "? ", ".\n", ", "][next(5)]}`
  }
  return text.slice(0, length)
}

function written(value: StateSyncLogJSONValue, stored = new Map<string, string>()) {
  const chunks = encodeMissingChunks(value, (key) => stored.has(key))
  let bytes = 0
  for (const [key, text] of chunks) {
    stored.set(key, text)
    bytes += new TextEncoder().encode(text).length
  }
  return { chunks, bytes, stored }
}

const pieceLengths = (text: string) => {
  const cuts = textCuts(text)
  return cuts.map((end, i) => end - (i === 0 ? 0 : cuts[i - 1]))
}

const isHigh = (unit: number) => unit >= 0xd800 && unit <= 0xdbff
const isLow = (unit: number) => unit >= 0xdc00 && unit <= 0xdfff

it("cuts prose in pieces of 2048 to 16385 units that average about 4096", () => {
  const text = prose(400_000)
  const lengths = pieceLengths(text)
  expect(lengths.reduce((a, b) => a + b, 0)).toBe(text.length)
  for (const length of lengths.slice(0, -1)) {
    expect(length).toBeGreaterThanOrEqual(2048)
    expect(length).toBeLessThanOrEqual(16385)
  }
  const average = text.length / lengths.length
  expect(average).toBeGreaterThan(3000)
  expect(average).toBeLessThan(5500)
})

it("cuts the same text at the same places in every engine", () => {
  // pinned: a change here is a change of codec (CODEC_ID)
  const text = prose(100_000, 7)
  expect(hash128(textCuts(text).join(","))).toMatchInlineSnapshot(
    `"96d90730c13b12df59bdd8c3b2ffedf3"`
  )
  expect(merkleRoot({ text })).toMatchInlineSnapshot(`"b1802e3d869140284e9389bf233fb9a5"`)
})

it("cuts a string by what it holds, however it was made", () => {
  const text = prose(200_000, 3)
  const head = text.slice(0, 77_777)
  const tail = text.slice(77_777)
  // made in another way: by pieces, and by editing another string
  const joined = [head, tail].join("")
  const other = prose(200_000, 4)
  const edited = text.slice(0, 1000) + other.slice(0, 5) + text.slice(1000)
  const back = edited.slice(0, 1000) + edited.slice(1005)

  for (const same of [joined, back]) {
    expect(textCuts(same)).toEqual(textCuts(text))
    expect(merkleRoot({ a: same })).toBe(merkleRoot({ a: text }))
    expect([...collectChunkKeys({ a: same })].sort()).toEqual(
      [...collectChunkKeys({ a: text })].sort()
    )
  }
})

it("a text shorter than the longest piece is cut only where it stays cut however it goes on", () => {
  let whole = 0
  for (let seed = 1; seed <= 60; seed++) {
    const text = prose(3000 + seed * 200, seed)
    const cuts = textCuts(text)
    if (cuts.length === 1) {
      whole++
      continue
    }
    // what comes after a cut does not move it
    expect(textCuts(text + prose(20_000, seed + 100))[0]).toBe(cuts[0])
  }
  // and with no such place, it is one piece: one chunk, not a list of two
  expect(whole).toBeGreaterThan(5)
  const text = "a".repeat(10_000)
  expect(textCuts(text)).toEqual([10_000])
  expect(written({ text }).chunks.size).toBe(2)
})

it("never cuts a surrogate pair in two", () => {
  // all emoji: every other unit is the second half of a pair
  const emoji = "😀🎉🚀🌍".repeat(60_000)
  // and prose with emoji at odd and even places
  for (const text of [emoji, `x${emoji}`, prose(300_000, 5), `y${prose(300_000, 5)}`]) {
    const cuts = textCuts(text)
    expect(cuts.length).toBeGreaterThan(1)
    for (const end of cuts.slice(0, -1)) {
      expect(isHigh(text.charCodeAt(end - 1)) && isLow(text.charCodeAt(end))).toBe(false)
    }
    const value = { text }
    const { stored } = written(value)
    for (const chunk of stored.values()) expect(chunk).not.toMatch(/\\ud[89ab]/)
    expect(assembleChunksSync(merkleRoot(value), (key) => stored.get(key) ?? null)).toEqual(value)
  }
})

it("a text that repeats itself is stored as the few pieces it repeats", () => {
  // nowhere does the rolling hash meet the condition: each piece ends where it is lowest, which
  // is the same place of what repeats
  for (const text of [
    "a".repeat(1_000_000),
    "The quick brown fox jumps over the lazy dog. ".repeat(20_000),
  ]) {
    const value = { text }
    const { chunks, stored, bytes } = written(value)
    expect(textCuts(text).length).toBeGreaterThan(100)
    expect(chunks.size).toBeLessThanOrEqual(8)
    expect(bytes).toBeLessThan(40_000)
    expect(assembleChunksSync(merkleRoot(value), (key) => stored.get(key) ?? null)).toEqual(value)
  }
})

it("a long string with groups of pieces is read back, from the store and from local chunks", async () => {
  // 1 MB: about 250 pieces, so the string holds groups of pieces
  const text = prose(1_000_000, 9)
  const value = { a: { text }, b: [1, text.slice(0, 300_000)] }
  const { stored } = written(value)
  expect([...collectChunkKeys(value)].sort()).toEqual([...stored.keys()].sort())
  for (const chunk of stored.values()) expect(chunk.length).toBeLessThan(40_000)
  expect(assembleChunksSync(merkleRoot(value), (key) => stored.get(key) ?? null)).toEqual(value)

  // an edit, read back with what is held of the state before it: only new chunks are fetched
  const after = { ...value, a: { text: `${text.slice(0, 500_000)}!${text.slice(500_000)}` } }
  const afterChunks = written(after, new Map(stored)).chunks
  const fetched: string[] = []
  const assembled = await assembleChunks(
    merkleRoot(after),
    fetchEach(async (key) => {
      fetched.push(key)
      return afterChunks.get(key) ?? stored.get(key) ?? null
    }),
    indexLocalChunks([value])
  )
  expect(assembled).toEqual(after)
  expect(fetched.sort()).toEqual([...afterChunks.keys()].sort())
})

it("an edit of a long string writes again a piece or two, not the string", () => {
  for (const text of [
    prose(300_000, 11),
    "The quick brown fox jumps over the lazy dog. ".repeat(7_000),
  ]) {
    const { stored } = written({ text })
    const cuts = textCuts(text)
    const edits = {
      insert: `${text.slice(0, 150_000)}x${text.slice(150_000)}`,
      delete: `${text.slice(0, 150_000)}${text.slice(150_001)}`,
      // right before the end of a piece
      besideCut: `${text.slice(0, cuts[10] - 1)}x${text.slice(cuts[10] - 1)}`,
      atStart: `x${text}`,
    }
    for (const edited of Object.values(edits)) {
      const { chunks, bytes } = written({ text: edited }, new Map(stored))
      // a piece or a few, the groups of pieces they are in, the string, and the root
      expect(chunks.size).toBeLessThanOrEqual(7)
      expect(bytes).toBeLessThan(40_000)
    }
  }
})
