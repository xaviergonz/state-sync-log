import { expect, it } from "vitest"
import { draft, type StateSyncLogDiscardInfo, StateSyncLogStore, update } from "../../src/index"
import { backupOf, flakyConnection, loadDoc, restoreBackup, settle } from "../utils"

type State = { items: string[] }

// An application that loads the document again when it hears of a replaced history may do it
// from the listener of the status, disposing of the old one there. The work that is never sent
// is handed over all the same: a document that keeps no local copy has it nowhere else.
it("hands over the pending work of a document disposed of in the status listener", async () => {
  const store = new StateSyncLogStore()
  const storeDoc = await store.createDoc<State>({ initialState: { items: [] } })
  const connection = flakyConnection(storeDoc)
  const discards: StateSyncLogDiscardInfo<State>[] = []
  const doc = await loadDoc<State>({
    connection,
    autoCommit: false,
    beforeDiscardLocalChanges: (info) => {
      discards.push(info)
    },
  })
  const seen: string[][] = []
  doc.subscribeStatus(({ stopped }) => {
    if (stopped?.reason === "historyReplaced") {
      // what the user was seeing is still there to be read
      seen.push(doc.getState().items)
      doc.dispose()
    }
  })
  const backup = backupOf(store)

  connection.setOnline(false)
  const tx = update(() => {
    draft(doc).items.push("unsent")
  })!
  await restoreBackup(store, backup)
  connection.setOnline(true)
  await settle()

  expect(seen).toEqual([["unsent"]])
  expect(discards).toHaveLength(1)
  expect(discards[0]).toMatchObject({
    reason: "historyReplaced",
    optimisticState: { items: ["unsent"] },
  })
  expect(tx.decision).toEqual({ kind: "rejected", reason: "discarded" })
})
