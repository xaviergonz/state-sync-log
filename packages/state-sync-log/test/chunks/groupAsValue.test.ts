import { describe, expect, it } from "vitest"
import type { StateSyncLogJSONValue } from "../../src/contracts/json"
import { assembleChunks } from "../../src/encoding/chunkAssembly"
import { collectChunkKeys, encodeMissingChunks, indexLocalChunks } from "../../src/encoding/chunks"
import { merkleRoot } from "../../src/encoding/chunkTree"
import { StateSyncLogDoc } from "../../src/index"
import { hash128 } from "../../src/utils/hash"
import { createTestStore, fetchEach, flakyConnection, settle } from "../utils"

// the grouping rule of chunkTree.ts (splitRuns), to find where the groups of an array fall
const closes = (hash: string) => Number.parseInt(hash.slice(0, 6), 16) % 64 === 0
function runs(hashes: string[]): [number, number][] {
  const result: [number, number][] = []
  let start = 0
  for (let i = 0; i < hashes.length; i++) {
    if (closes(hashes[i]) || i + 1 - start === 256 || i === hashes.length - 1) {
      result.push([start, i + 1])
      start = i + 1
    }
  }
  return result
}

/**
 * A long array, and the elements of one of its second level groups (a run of leaf groups) as
 * an array of its own: the chunk of that group and the chunk of that array have the same key
 * and the same text.
 */
function arrayAndOneOfItsGroups(): {
  long: StateSyncLogJSONValue[]
  part: StateSyncLogJSONValue[]
} {
  const long: StateSyncLogJSONValue[] = Array.from({ length: 40_000 }, (_, i) => `item-${i}`)
  const elementHashes = long.map((item) => merkleRoot(item))
  const leaves = runs(elementHashes)
  const leafHashes = leaves.map(([start, end]) =>
    hash128(`g${elementHashes.slice(start, end).join("")}`)
  )
  for (const [first, last] of runs(leafHashes)) {
    const part = long.slice(leaves[first][0], leaves[last - 1][1])
    // wide, and its leaf groups fit in one level: its top node is that run of leaf groups
    if (part.length > 64 && last - first > 8 && last - first <= 64) return { long, part }
  }
  throw new Error("no such group in this array")
}

describe("a chunk key shared by an array and a group of a longer array", () => {
  it("assembles a head from chunks when a chunk it needs is held as an array", async () => {
    const { long, part } = arrayAndOneOfItsGroups()
    // premise: the array is, as a chunk, one of the groups of the long one
    expect(collectChunkKeys(long).has(merkleRoot(part))).toBe(true)

    const held = { b: part }
    const wanted = { a: long }
    const stored = encodeMissingChunks(wanted, () => false)
    const fetch = fetchEach(async (key) => stored.get(key) ?? null)

    // without what is held, it works
    expect(await assembleChunks(merkleRoot(wanted), fetch)).toEqual(wanted)
    // with it (what a client that starts again from a head does), it must give the same
    expect(await assembleChunks(merkleRoot(wanted), fetch, indexLocalChunks([held]))).toEqual(
      wanted
    )
  })

  it("lets a client that was away catch up with a head that has such a group", async () => {
    const { long, part } = arrayAndOneOfItsGroups()
    type State = { b: StateSyncLogJSONValue[]; a?: StateSyncLogJSONValue[] }
    const { store } = createTestStore()
    const storeDoc = await store.createDoc({ initialState: { b: part } })
    const options = { autoCommit: false } as const

    const awayConnection = flakyConnection(storeDoc)
    const away = await StateSyncLogDoc.load<State>({ ...options, connection: awayConnection })
    awayConnection.setOnline(false)

    const writer = await StateSyncLogDoc.load<State>({
      ...options,
      connection: storeDoc.createConnection(),
    })
    // in pieces, so that each tx fits in an entry
    writer.emit([{ kind: "set", path: [], key: "a", value: long.slice(0, 10_000) }])
    for (let from = 10_000; from < long.length; from += 10_000) {
      writer.emit([
        {
          kind: "splice",
          path: ["a"],
          index: "end",
          deleteCount: 0,
          inserts: long.slice(from, from + 10_000),
        },
      ])
    }
    await writer.commit()

    // a third client, with nothing held, reads the head
    const fresh = await StateSyncLogDoc.load<State>({
      ...options,
      connection: storeDoc.createConnection(),
    })
    expect(fresh.getSyncedState().a).toEqual(long)

    const faults: unknown[] = []
    away.subscribeFault((fault) => faults.push(fault))
    awayConnection.setOnline(true)
    await settle()
    away.resync()
    await settle()
    expect(faults).toEqual([])
    expect(away.getStatus().connection).toBe("live")
    expect(away.getSyncedState().a).toEqual(long)
  })
})
