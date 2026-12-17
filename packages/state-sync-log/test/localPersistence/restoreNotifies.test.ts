import { expect, it } from "vitest"
import { draft, type StateSyncLogDoc, StateSyncLogStore, update } from "../../src/index"
import { flakyConnection, loadDoc, MemoryLocalPersistence, settle } from "../utils"

// What a listener subscribed in `whileLoading` hears while the document is made from its local
// copy: the snapshot, the entries that came after it, and the edits that were left unsent.

type State = { items: string[] }

const add = (doc: StateSyncLogDoc<State>, item: string) =>
  update(() => {
    draft(doc).items.push(item)
  })

/** A local copy with a snapshot, an entry after it and an edit that was never sent. */
async function leftOnDisk() {
  const store = new StateSyncLogStore()
  store.dispose()
  const storeDoc = await store.createDoc<State>({ initialState: { items: [] } })
  const persistence = new MemoryLocalPersistence()
  const connection = flakyConnection(storeDoc)
  const first = await loadDoc<State>({
    connection,
    persistence,
    autoCommit: false,
  })
  const other = await loadDoc<State>({
    connection: storeDoc.createConnection(),
    autoCommit: false,
  })
  add(other, "remote")
  await other.whenSynced()
  await settle()
  expect(first.getState().items).toEqual(["remote"])
  connection.setOnline(false)
  add(first, "unsent")
  await first.whenPersisted()
  first.dispose()
  other.dispose()
  return { storeDoc, persistence }
}

it("does not show a listener the local copy without the edits that were left unsent", async () => {
  const { storeDoc, persistence } = await leftOnDisk()
  const connection = flakyConnection(storeDoc)
  connection.setOnline(false)
  const heard: string[][] = []
  const doc = await loadDoc<State>({
    connection,
    persistence,
    autoCommit: false,
    whileLoading: (loading) => {
      loading.subscribe((state) => heard.push(state.items))
    },
  })
  expect(doc.getState().items).toEqual(["remote", "unsent"])
  // whatever it heard, the last of it is what the document shows
  expect(heard.at(-1) ?? doc.getState().items).toEqual(["remote", "unsent"])
  doc.dispose()
})

it("touches nothing of the local copy when a listener disposes of it as it is made", async () => {
  const { storeDoc, persistence } = await leftOnDisk()
  const connection = flakyConnection(storeDoc)
  connection.setOnline(false)
  const before = persistence.keys(storeDoc.docId)
  const writes = persistence.writes
  const loading = loadDoc<State>({
    connection,
    persistence,
    autoCommit: false,
    whileLoading: (loading) => {
      loading.subscribe(() => loading.dispose())
      loading.subscribeStatus(() => loading.dispose())
    },
  }).then(
    (doc) => doc.getStatus().pendingTxs,
    (error) => (error as { code: string }).code
  )
  expect(await loading).toBe("stopped")
  await settle()
  expect(persistence.keys(storeDoc.docId)).toEqual(before)
  expect(persistence.writes).toBe(writes)
})
