import { StateSyncLogDoc, StateSyncLogStore } from "state-sync-log"
import { expect, it } from "vitest"
import { createStateSyncLogObservable } from "../src/index"

it("the mobx mirror follows a splice of 200,000 items", async () => {
  const store = new StateSyncLogStore({ maxEntryBytes: 10 * 1024 * 1024 })
  const storeDoc = await store.createDoc<{ items: { id: number }[] }>({
    initialState: { items: [{ id: 1 }] },
  })
  const doc = await StateSyncLogDoc.load<{ items: { id: number }[] }>({
    connection: storeDoc.createConnection(),
    autoCommit: false,
    freezeState: false,
  })
  const obs = createStateSyncLogObservable(doc)
  expect(obs.state.items[0].id).toBe(1)

  // an error thrown while the mirror applies it would be uncaught, which fails the run
  try {
    const big = Array.from({ length: 200_000 }, (_, i) => ({ id: i + 2 }))
    doc.emit([{ kind: "splice", path: ["items"], index: 0, deleteCount: 0, inserts: big }])
    for (let i = 0; i < 20; i++) await new Promise<void>((r) => setImmediate(r))
    expect(doc.getState().items.length).toBe(200_001)
    expect(obs.state.items.length).toBe(200_001)
  } finally {
    obs.dispose()
    doc.dispose()
    store.dispose()
  }
})
