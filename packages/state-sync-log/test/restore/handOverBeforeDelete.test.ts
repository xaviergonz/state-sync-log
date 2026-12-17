import { expect, it } from "vitest"
import { draft, type StateSyncLogDiscardInfo, StateSyncLogStore, update } from "../../src/index"
import { flakyConnection, loadDoc, MemoryLocalPersistence, settle } from "../utils"

type State = { items: string[] }

// The work an earlier session left on disk, and that is never going to be sent, is handed to
// the application before its records are deleted: a session that ends between the two leaves
// them for the next one to hand over, and not nowhere.
it("hands over what another session left on disk while its records are still there", async () => {
  const store = new StateSyncLogStore()
  const storeDoc = await store.createDoc<State>({ initialState: { items: [] } })
  const persistence = new MemoryLocalPersistence()
  const outbox = () => persistence.keys(storeDoc.docId).filter((key) => key.startsWith("o/"))
  const open = (onDiscard?: (info: StateSyncLogDiscardInfo<State>) => void) => {
    const connection = flakyConnection(storeDoc)
    return loadDoc<State>({
      connection,
      persistence,
      autoCommit: false,
      beforeDiscardLocalChanges: onDiscard,
      whileLoading: () => connection,
    }).then((doc) => ({ doc, connection }))
  }

  // a session that is open has nothing to send, and another one stores an edit it cannot send
  const told: { info: StateSyncLogDiscardInfo<State>; stored: string[] }[] = []
  const idle = await open((info) => {
    told.push({ info, stored: outbox() })
  })
  const editor = await open()
  editor.connection.setOnline(false)
  const tx = update(() => {
    draft(editor.doc).items.push("unsent")
  })!
  await editor.doc.whenPersisted()
  expect(outbox()).toHaveLength(1)

  // a backup is restored, and the idle session is the one that finds out
  idle.connection.setOnline(false)
  await store.resetGeneration()
  idle.connection.setOnline(true)
  await expect.poll(() => idle.doc.getStatus().stopped?.reason).toBe("historyReplaced")
  await settle()

  expect(told).toHaveLength(1)
  expect(told[0].stored).toHaveLength(1)
  expect(told[0].info).toMatchObject({ reason: "historyReplaced", transactions: [{ id: tx.id }] })
  expect(told[0].info.transactions).toHaveLength(1)
  expect(outbox()).toEqual([])
  idle.doc.dispose()
  editor.doc.dispose()
})
