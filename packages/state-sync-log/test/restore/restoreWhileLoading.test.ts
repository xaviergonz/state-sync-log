import { expect, it } from "vitest"
import { draft, type StateSyncLogConnection, StateSyncLogStore, update } from "../../src/index"
import { backupOf, loadDoc, restoreBackup, settle } from "../utils"

type State = { x: number }

it("a document that is still loading shows nothing of a history that was replaced meanwhile", async () => {
  const store = new StateSyncLogStore()
  const storeDoc = await store.createDoc<State>({ initialState: { x: 0 } })
  const backup = backupOf(store)
  // the log has an entry after the head: the first answer brings both
  const seed = await loadDoc<State>({ autoCommit: false, connection: storeDoc.createConnection() })
  update(() => {
    draft(seed).x = 1
  })
  await seed.whenSynced()
  seed.dispose()

  const inner = storeDoc.createConnection()
  let restores = 0
  const connection: StateSyncLogConnection = {
    ...inner,
    // the chunks of the head come, and the store is restored before they are put together:
    // the connection says that it may be behind, as one that connected again does
    getBlobs: async (keys) => {
      const blobs = await inner.getBlobs(keys)
      if (restores++ === 0) await restoreBackup(store, backup)
      return blobs
    },
  }
  const seen: number[] = []
  const loading = loadDoc<State>({
    autoCommit: false,
    connection,
    whileLoading: (loader) => loader.subscribe((state) => seen.push(state.x)),
  })

  await expect(loading).rejects.toMatchObject({ code: "stopped" })
  await settle()
  expect(restores).toBeGreaterThan(0)
  // x = 1 was only ever in the history that is gone
  expect(seen).toEqual([])

  const again = await loadDoc<State>({ autoCommit: false, connection: storeDoc.createConnection() })
  expect(again.getState()).toEqual({ x: 0 })
  again.dispose()
})
