import { describe, expect, it } from "vitest"
import { draft, update } from "../../src/index"
import { createTestStore, flakyConnection, loadDoc, MemoryLocalPersistence, settle } from "../utils"

type State = { items: string[] }

// The pending edits of a deleted document reach `beforeDiscardLocalChanges` before the
// listeners of the status hear that it stopped, as with a replaced history.
describe("a deletion with pending edits", () => {
  for (const persisted of [false, true]) {
    it(`hands them to the hook before the status says it stopped${persisted ? ", with a local copy" : ""}`, async () => {
      const { store } = createTestStore()
      const storeDoc = await store.createDoc<State>({ initialState: { items: [] } })
      const connection = flakyConnection(storeDoc)
      const events: string[] = []
      const doc = await loadDoc<State>({
        connection,
        persistence: persisted ? new MemoryLocalPersistence() : undefined,
        autoCommit: false,
        beforeDiscardLocalChanges: (info) => {
          events.push(`hook ${info.reason}`)
        },
      })
      doc.subscribeStatus((status) => {
        if (status.stopped !== null && !events.includes("stopped")) events.push("stopped")
      })
      connection.setOnline(false)
      update(() => {
        draft(doc).items.push("unsent")
      })
      await settle()
      await storeDoc.delete()
      connection.setOnline(true)
      await settle()
      expect(events).toEqual(["hook documentDeleted", "stopped"])
    })
  }
})
