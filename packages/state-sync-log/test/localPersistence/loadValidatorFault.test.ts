import { describe, expect, it } from "vitest"
import { draft, StateSyncLogDoc, update } from "../../src/index"
import { createTestStore, MemoryLocalPersistence } from "../utils"

describe("validator fault while restoring local entries during load", () => {
  it("rejects StateSyncLogDoc.load when a validator throws a fault on a persisted local entry", async () => {
    const { store } = createTestStore()
    const storeDoc = await store.createDoc<{ n: number }>({ initialState: { n: 0 } })
    const persistence = new MemoryLocalPersistence()

    // Persist snapshot at cursor 0 plus local entry 1 ({ n: 1 }).
    const first = await StateSyncLogDoc.load<{ n: number }>({
      connection: storeDoc.createConnection(),
      persistence,
      autoCommit: false,
    })
    update(() => {
      draft(first).n = 1
    })
    await first.whenSynced()
    await first.whenPersisted()
    first.dispose()

    const boom = new Error("validator bug on local entry")
    let loaded: StateSyncLogDoc<{ n: number }> | undefined
    try {
      // Fails on current code: load() resolves with a stopped document (stopped: { reason: "validatorFault" })
      // instead of rejecting with `boom` as an online load does.
      await expect(
        StateSyncLogDoc.load<{ n: number }>({
          validate: (state) => {
            if (state.n === 1) throw boom
          },
          connection: storeDoc.createConnection(),
          persistence,
          autoCommit: false,
        }).then((doc) => {
          loaded = doc
          return doc
        })
      ).rejects.toBe(boom)
    } finally {
      loaded?.dispose()
    }
  })
})
