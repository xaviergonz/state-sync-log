import { expect, it } from "vitest"
import { draft, type StateSyncLogDoc, StateSyncLogStore, update } from "../../src/index"
import {
  backupOf,
  flakyConnection,
  loadDoc,
  MemoryLocalPersistence,
  restoreBackup,
  settle,
} from "../utils"

type State = { items: string[] }

// An application may load the document again from the listener of the status that says its
// history was replaced. The document it loads then reads the local copy behind the cleanup of
// the one that stopped: it starts from what the store has, and does not stop in turn.
for (const reset of [true, false]) {
  it(`loads from the store a document that is loaded again in the status listener (new generation: ${reset})`, async () => {
    const store = new StateSyncLogStore()
    const storeDoc = await store.createDoc<State>({ initialState: { items: [] } })
    const persistence = new MemoryLocalPersistence()
    const open = (connection = flakyConnection(storeDoc)) =>
      loadDoc<State>({ connection, autoCommit: false, persistence })
    const connection = flakyConnection(storeDoc)
    const doc = await open(connection)
    const backup = backupOf(store)
    update(() => {
      draft(doc).items.push("taken back")
    })
    await doc.whenSynced()
    await doc.whenPersisted()

    let again: Promise<StateSyncLogDoc<State>> | undefined
    doc.subscribeStatus(({ stopped }) => {
      if (stopped?.reason === "historyReplaced") {
        doc.dispose()
        again = open()
      }
    })
    connection.setOnline(false)
    await restoreBackup(store, backup, { reset })
    connection.setOnline(true)
    // without a new generation it is noticed by the retry, which comes after a second
    await expect.poll(() => again, { timeout: 4_000 }).toBeDefined()
    const next = await (again as Promise<StateSyncLogDoc<State>>)
    await next.whenSynced()
    await settle()
    expect(next.getState().items).toEqual([])
    expect(next.getStatus().stopped).toBe(null)
    next.dispose()
  })
}
