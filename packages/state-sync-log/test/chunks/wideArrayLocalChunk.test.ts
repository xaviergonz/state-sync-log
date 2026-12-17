import { describe, expect, it } from "vitest"
import { assembleChunks, assembleChunksSync } from "../../src/encoding/chunkAssembly"
import { encodeMissingChunks, indexLocalChunks } from "../../src/encoding/chunks"
import { merkleRoot } from "../../src/encoding/chunkTree"
import { StateSyncLogDoc } from "../../src/index"
import { createTestStore, fetchEach, flakyConnection, settle } from "../utils"

/**
 * Finds a multi-level wide array `big` and one of its mid-level group slices `sub`
 * whose standalone Merkle hash equals the mid-level group's chunk key.
 */
function findSharedWideArrayPair(): { big: number[]; sub: number[]; childHash: string } {
  for (let seed = 0; seed < 50; seed++) {
    const big = Array.from({ length: 8000 }, (_, i) => seed * 100_000 + i)
    const chunks = encodeMissingChunks(big, () => false)
    const rootText = chunks.get(merkleRoot(big))
    if (!rootText) continue
    const parsed = JSON.parse(rootText) as unknown[]
    for (const entry of parsed.slice(1)) {
      if (!Array.isArray(entry) || entry[0] !== 1 || typeof entry[1] !== "string") continue
      const childHash = entry[1]
      try {
        const sub = assembleChunksSync(childHash, (key) => chunks.get(key) ?? null)
        if (Array.isArray(sub) && merkleRoot(sub) === childHash) {
          return { big, sub: sub as number[], childHash }
        }
      } catch {
        // This child group itself has > 64 leaf groups or <= 64 elements; try the next one.
      }
    }
  }
  throw new Error("could not find a wide array sharing a hash with a mid-level group")
}

describe("wide array local chunk hash collision with TAG_GROUPS sub-group", () => {
  it("assembles a wider array when local chunks hold a wide array matching a mid-level group", async () => {
    const { big, sub, childHash } = findSharedWideArrayPair()
    expect(merkleRoot(sub)).toBe(childHash)

    const chunks = encodeMissingChunks(big, () => false)
    const local = indexLocalChunks([sub])

    const assembled = await assembleChunks(
      merkleRoot(big),
      fetchEach(async (key) => chunks.get(key) ?? null),
      local
    )
    expect(assembled).toEqual(big)
  })

  it("lets a reconnecting client bootstrap when a wide array grows into a multi-level wide array", async () => {
    const { big, sub } = findSharedWideArrayPair()
    const { store } = createTestStore()
    const storeDoc = await store.createDoc<{ list: number[] }>({ initialState: { list: sub } })

    const connA = flakyConnection(storeDoc)
    const a = await StateSyncLogDoc.load<{ list: number[] }>({
      connection: connA,
      autoCommit: false,
    })
    const b = await StateSyncLogDoc.load<{ list: number[] }>({
      connection: storeDoc.createConnection(),
      autoCommit: false,
    })

    try {
      connA.setOnline(false)
      b.emit([{ kind: "set", path: [], key: "list", value: big }])
      await b.commit()

      connA.setOnline(true)
      await settle()

      // Fails on current code: A fails assembleChunks on every bootstrap attempt and stays
      // stuck offline forever with the old state { list: sub }.
      expect(a.getStatus().connection).toBe("live")
      expect(a.getSyncedState()).toEqual({ list: big })
    } finally {
      a.dispose()
      b.dispose()
    }
  })
})
