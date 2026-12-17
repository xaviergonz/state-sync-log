import { expect, it } from "vitest"
import { draft, StateSyncLogDoc, update } from "../../src/index"
import { createTestStore, MemoryLocalPersistence } from "../utils"

it("drops the local copy of a deleted document also when newer code opens it", async () => {
  const { store } = createTestStore()
  const storeDoc = await store.createDoc({ initialState: { n: 0 } })
  const persistence = new MemoryLocalPersistence()
  const open = (version: number) =>
    StateSyncLogDoc.load<any>({
      version,
      connection: storeDoc.createConnection(),
      autoCommit: false,
      persistence,
    })

  const first = await open(1)
  update(() => {
    draft(first).n = 1
  })
  await first.whenSynced()
  await first.whenPersisted()
  first.dispose()
  expect(persistence.docs.size).toBe(1)

  await storeDoc.delete()

  // the local copy is shown, whatever code wrote it: the deletion is found and the copy goes
  const second = await open(2)
  expect(second.getState()).toEqual({ n: 1 })
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(second.getStatus().stopped?.reason).toBe("documentDeleted")
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect([...(persistence.docs.get(storeDoc.docId)?.keys() ?? [])]).toEqual([])
})
