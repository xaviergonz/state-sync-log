import { describe, expect, it } from "vitest"
import { draft, StateSyncLogDoc, update } from "../../src/index"
import {
  appendArgs,
  createTestStore,
  flakyConnection,
  forgetIdleWriters,
  handTx,
  settle,
} from "../utils"

describe("disconnect while awaiting beforeDiscardLocalChanges", () => {
  it("stays offline instead of becoming live if the connection drops during the discard hook", async () => {
    const { store, clock } = createTestStore(100)
    const storeDoc = await store.createDoc<{ n: number }>({
      initialState: { n: 0 },
    })
    const connection = flakyConnection(storeDoc)

    let enteredHook!: () => void
    const hookEntered = new Promise<void>((resolve) => {
      enteredHook = resolve
    })
    let releaseHook!: () => void
    const hookGate = new Promise<void>((resolve) => {
      releaseHook = resolve
    })

    const doc = await StateSyncLogDoc.load<{ n: number }>({
      connection,
      autoCommit: false,
      // work the hook starts, that nothing waits for
      beforeDiscardLocalChanges: () => {
        enteredHook()
        void hookGate
      },
    })

    try {
      // Emit an edit offline, then move the document forward past offlineWindowMs.
      connection.setOnline(false)
      update(() => {
        draft(doc).n = 1
      })
      await storeDoc.createConnection().append(
        await appendArgs(store, [
          handTx({
            client: "other",
            seq: 1,
            ops: [{ kind: "set", path: [], key: "n", value: 2 }],
            ver: 1,
          }),
        ])
      )
      clock.now += 200
      await forgetIdleWriters(storeDoc)

      // Reconnect: catchUp reads to tip and enters beforeDiscardLocalChanges.
      connection.setOnline(true)
      await hookEntered

      // Connection drops before the async hook finishes.
      connection.setOnline(false)
      expect(doc.getStatus().connection).toBe("offline")

      releaseHook()
      await settle()

      // Fails on current code: catchUp unconditionally calls becomeLive(), reporting "live"
      // while the connection is still offline.
      expect(doc.getStatus().connection).toBe("offline")
    } finally {
      doc.dispose()
    }
  })
})
