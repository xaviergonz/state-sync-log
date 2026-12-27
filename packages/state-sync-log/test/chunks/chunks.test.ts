import { describe, expect, it } from "vitest"
import type { StateSyncLogJSONValue } from "../../src/contracts/json"
import {
  assembleChunks,
  assembleChunksSync,
  chunkFromBytes,
  isChunkMissing,
} from "../../src/encoding/chunkAssembly"
import { collectChunkKeys, encodeMissingChunks, indexLocalChunks } from "../../src/encoding/chunks"
import { merkleRoot } from "../../src/encoding/chunkTree"
import { applyOps } from "../../src/ops/applyOps"
import { hash128 } from "../../src/utils/hash"
import { fetchEach } from "../utils"

const card = (i: number) => ({ id: `card-${i}`, title: `Card number ${i}`, body: "x".repeat(400) })
const cards = (count: number) => Array.from({ length: count }, (_, i) => card(i))

function store(value: StateSyncLogJSONValue) {
  const chunks = encodeMissingChunks(value, () => false)
  const fetched: string[] = []
  const fetch = async (key: string) => {
    fetched.push(key)
    return chunks.get(key) ?? null
  }
  return { chunks, fetch, fetched }
}

const bytesOf = (chunks: Map<string, string>) =>
  [...chunks.values()].reduce((sum, text) => sum + text.length, 0)

describe("hash128", () => {
  it("is stable and spreads", () => {
    expect(hash128("")).toMatch(/^[0-9a-f]{32}$/)
    expect(hash128("abc")).toBe(hash128("abc"))
    const seen = new Set<string>()
    for (let i = 0; i < 20_000; i++) seen.add(hash128(`key${i}`))
    expect(seen.size).toBe(20_000)
    expect(hash128("ab")).not.toBe(hash128("ab\u0000"))
  })
})

describe("chunks", () => {
  it("hashes equal values equally, whatever the key order", () => {
    expect(merkleRoot({ a: 1, b: [1, { c: null }] })).toBe(
      merkleRoot({ b: [1, { c: null }], a: 1 })
    )
    expect(merkleRoot({ a: 1 })).not.toBe(merkleRoot({ a: 2 }))
    expect(merkleRoot([1, 2])).not.toBe(merkleRoot({ 0: 1, 1: 2 }))
    expect(merkleRoot([[1], 2])).not.toBe(merkleRoot([1, [2]]))
    expect(merkleRoot([])).not.toBe(merkleRoot({}))
    expect(merkleRoot("1")).not.toBe(merkleRoot(1))
  })

  it("round-trips values through chunks", async () => {
    const wideObject = Object.fromEntries(
      Array.from({ length: 3000 }, (_, i) => [`key ${i}`, { n: i, s: "y".repeat(i % 50) }])
    )
    const values: StateSyncLogJSONValue[] = [
      {},
      [],
      { a: [0, 1, 2, [1, "x"], [0], [2, 3, 4]], "": null, 'é"': "ü\n" },
      { cards: cards(1500), wideObject, small: Array.from({ length: 500 }, (_, i) => i) },
      Array.from({ length: 30_000 }, (_, i) => i % 7),
    ]
    for (const value of values) {
      const { chunks, fetch } = store(value)
      const root = merkleRoot(value)
      expect(chunks.has(root)).toBe(true)
      const read = await assembleChunks(root, fetchEach(fetch))
      expect(read).toStrictEqual(value)
      expect(merkleRoot(read)).toBe(root)
      expect(collectChunkKeys(value)).toEqual(new Set(chunks.keys()))
    }
  })

  it("keeps chunks small for large states", () => {
    const { chunks } = store({ cards: cards(10_000) })
    const sizes = [...chunks.values()].map((text) => text.length)
    expect(Math.max(...sizes)).toBeLessThan(300_000)
    expect(chunks.size).toBeGreaterThan(100)
  })

  it("uploads little for one edit in a large array", () => {
    const base = { cards: cards(10_000) }
    const total = bytesOf(store(base).chunks)
    const have = collectChunkKeys(base)
    const missingAfter = (next: StateSyncLogJSONValue) =>
      bytesOf(encodeMissingChunks(next, (k) => have.has(k)))

    const edited = applyOps(base, [
      { kind: "set", path: ["cards", 5000], key: "title", value: "!" },
    ])
    const inserted = applyOps(base, [
      { kind: "splice", path: ["cards"], index: 0, deleteCount: 0, inserts: [card(-1)] },
    ])
    expect(total).toBeGreaterThan(4_000_000)
    expect(missingAfter(edited)).toBeLessThan(150_000)
    expect(missingAfter(inserted)).toBeLessThan(150_000)
  })

  it("uploads little for one edit in a large object", () => {
    const base = Object.fromEntries(cards(5000).map((c) => [c.id, c]))
    const have = collectChunkKeys(base)
    const next = applyOps(base, [{ kind: "set", path: [], key: "new", value: card(-1) }])
    expect(bytesOf(encodeMissingChunks(next, (k) => have.has(k)))).toBeLessThan(60_000)
  })

  it("fetches only the chunks it does not hold", async () => {
    const base = { cards: cards(3000), other: { list: cards(300) } }
    const next = applyOps(base, [{ kind: "set", path: ["cards", 10], key: "title", value: "!" }])
    const { fetch, fetched, chunks } = store(next)
    const read = await assembleChunks(merkleRoot(next), fetchEach(fetch), indexLocalChunks([base]))
    expect(read).toStrictEqual(next)
    expect(fetched.length).toBeLessThan(6)
    expect(chunks.size).toBeGreaterThan(20)
    // what was held is reused, not copied
    expect((read as typeof base).other.list).toBe(base.other.list)
  })

  it("fails when a chunk is missing or does not hash to its key", async () => {
    const value = { cards: cards(200) }
    const root = merkleRoot(value)
    const { chunks } = store(value)
    const victim = [...chunks.keys()].find(
      (key) => key !== root && chunks.get(key)!.includes("Card number")
    )!

    const missing = async (key: string) => (key === victim ? null : chunks.get(key)!)
    await expect(assembleChunks(root, fetchEach(missing))).rejects.toMatchObject({
      code: "unavailable",
    })

    const tampered = async (key: string) =>
      key === victim ? chunks.get(key)!.replace("Card number", "Card numbex") : chunks.get(key)!
    await expect(assembleChunks(root, fetchEach(tampered))).rejects.toMatchObject({
      code: "unavailable",
    })

    const garbage = async (key: string) => (key === victim ? "[9]" : chunks.get(key)!)
    await expect(assembleChunks(root, fetchEach(garbage))).rejects.toMatchObject({
      code: "unavailable",
    })
  })

  it("rejects cyclic chunks with StateSyncLogError instead of overflowing the stack", () => {
    const cycle = new Map<string, string>([
      ["a", '[0,[1,"b"]]'],
      ["b", '[0,[1,"a"]]'],
    ])
    expect(() => assembleChunksSync("a", (key) => cycle.get(key) ?? null)).toThrowError(
      /expected shape/
    )
  })

  it("treats invalid UTF-8 chunk bytes as corrupt rather than missing", () => {
    const badUtf8 = new Uint8Array([0xff, 0xfe])
    let caught: unknown
    try {
      assembleChunksSync("a", () => chunkFromBytes(badUtf8))
    } catch (error) {
      caught = error
    }
    expect(caught).toMatchObject({ code: "unavailable" })
    expect(isChunkMissing(caught)).toBe(false)
  })

  it("keeps the chunks that come once another call failed, for the next time", async () => {
    const value = { cards: cards(20_000) }
    const root = merkleRoot(value)
    const { chunks } = store(value)
    const kept = new Map<string, unknown>()
    const slow = Promise.withResolvers<void>()
    let running = 0
    let before = 0
    const reading = assembleChunks(
      root,
      async (keys) => {
        // the first time there are two calls at a time, one fails and the other is slow
        if (++running === 2) {
          before = kept.size
          throw new Error("lost")
        }
        await new Promise((resolve) => setTimeout(resolve))
        if (running === 2) await slow.promise
        running--
        return keys.map((key) => chunks.get(key) ?? null)
      },
      undefined,
      kept
    )
    await expect(reading).rejects.toThrow("lost")
    expect(kept.size).toBe(before)
    slow.resolve()
    await new Promise((resolve) => setTimeout(resolve))
    expect(kept.size).toBeGreaterThan(before)
  })

  it.each([
    0, 0.5, 1,
  ])("asks again for a missing chunk and those that name it only, however often it is missing (at %d of the value)", async (at) => {
    const value = { cards: cards(20_000) }
    const root = merkleRoot(value)
    const { chunks } = store(value)
    const leaves = [...chunks.keys()].filter((key) => chunks.get(key)!.includes("Card number"))
    const missing = leaves[Math.floor((leaves.length - 1) * at)]
    const naming = [...chunks].filter(([, text]) => text.includes(missing)).map(([key]) => key)
    const kept = new Map<string, unknown>()
    let asked: string[] = []
    const read = (there: (key: string) => boolean) =>
      assembleChunks(
        root,
        async (keys) => {
          asked.push(...keys)
          return keys.map((key) => (there(key) ? chunks.get(key)! : null))
        },
        undefined,
        kept
      )
    const fails = () => expect(read((key) => key !== missing)).rejects.toSatisfy(isChunkMissing)
    // the first ones bring the rest
    for (let i = 0; i < 20; i++) await fails()
    for (let i = 0; i < 3; i++) {
      asked = []
      await fails()
      expect(new Set(asked)).toEqual(new Set([missing, ...naming]))
    }
    expect(await read(() => true)).toStrictEqual(value)
  })

  it("does not poison caller kept cache when Merkle root verification fails", async () => {
    const value = { cards: cards(200) }
    const root = merkleRoot(value)
    const { chunks } = store(value)
    const victim = [...chunks.keys()].find(
      (key) => key !== root && chunks.get(key)!.includes("Card number")
    )!
    const kept = new Map<string, unknown>()
    const tampered = async (key: string) =>
      key === victim ? chunks.get(key)!.replace("Card number", "Card numbex") : chunks.get(key)!
    await expect(assembleChunks(root, fetchEach(tampered), undefined, kept)).rejects.toMatchObject({
      code: "unavailable",
    })
    expect(kept.has(victim)).toBe(false)
    // nor when the wrong chunk was in it from an earlier call
    kept.set(victim, JSON.parse(await tampered(victim)))
    await expect(assembleChunks(root, fetchEach(tampered), undefined, kept)).rejects.toMatchObject({
      code: "unavailable",
    })
    expect(kept.has(victim)).toBe(false)
    // Subsequent assembly with valid chunks succeeds using the same kept map
    const read = await assembleChunks(
      root,
      fetchEach(async (key) => chunks.get(key) ?? null),
      undefined,
      kept
    )
    expect(read).toStrictEqual(value)
  })
})
