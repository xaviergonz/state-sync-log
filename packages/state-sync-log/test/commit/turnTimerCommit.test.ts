import { describe, expect, it } from "vitest"
import { draft, type StateSyncLogConnection, StateSyncLogDoc, update } from "../../src/index"
import { createTestStore, settle } from "../utils"

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

describe("turnTimer launches a concurrent commit alongside explicit commit()", () => {
  it("does not run two commits concurrently on the same client", async () => {
    const { store } = createTestStore()
    const storeDoc = await store.createDoc<{ n: number }>({ initialState: { n: 0 } })

    const author = await StateSyncLogDoc.load<{ n: number }>({
      connection: storeDoc.createConnection(),
      autoCommit: false,
    })

    const innerB = storeDoc.createConnection()
    let inFlight = 0
    let maxInFlight = 0
    let commitCalls = 0
    const bConn: StateSyncLogConnection = {
      ...innerB,
      commit: async (args) => {
        commitCalls++
        inFlight++
        maxInFlight = Math.max(maxInFlight, inFlight)
        try {
          if (commitCalls === 1) await sleep(80)
          return await innerB.commit(args)
        } finally {
          inFlight--
        }
      },
    }

    const b = await StateSyncLogDoc.load<{ n: number }>({
      connection: bConn,
      autoCommit: { maxEntries: 1, idleMs: 60_000, turnDelayMs: { min: 15, max: 15 } },
    })

    try {
      // Author writes entry 1; B is not the author, so the count trigger arms B's turnTimer (15 ms).
      update(() => {
        draft(author).n = 1
      })
      await author.whenSynced()
      await settle()

      // Before turnTimer fires, B starts an explicit commit (held for 80 ms).
      await b.commit()
      await settle()

      // Fails on current code: turnTimer fires at 15 ms while explicit commit is in flight,
      // launching a second concurrent commit (maxInFlight === 2, commitCalls === 2).
      expect(maxInFlight).toBe(1)
      expect(commitCalls).toBe(1)
    } finally {
      author.dispose()
      b.dispose()
    }
  })
})
