import { describe, expect, it } from "vitest"
import { draft, update } from "../../src/index"
import {
  createTestStore,
  flakyConnection,
  loadDoc,
  MemoryLocalPersistence,
  recordHeard,
} from "../utils"

type State = { items: string[] }

describe("rules that throw on what the local copy has, at a load", () => {
  it("reach the fault listeners, and the load fails with their error", async () => {
    const { store } = createTestStore()
    const storeDoc = await store.createDoc<State>({ initialState: { items: [] } })
    const persistence = new MemoryLocalPersistence()
    const connection = flakyConnection(storeDoc)
    const first = await loadDoc<State>({
      connection,
      persistence,
      autoCommit: false,
    })
    connection.setOnline(false)
    update(() => {
      draft(first).items.push("x")
    })
    await first.whenPersisted()
    first.dispose()

    const bug = new TypeError("bug in rules")
    const faults: string[] = []
    const loading = loadDoc<State>({
      validate: (state) => {
        if (state.items.includes("x")) {
          throw bug
        }
      },
      connection,
      persistence,
      autoCommit: false,
      whileLoading: (doc) => {
        recordHeard(doc, faults)
      },
    })
    await expect(loading).rejects.toBe(bug)
    expect(faults).toEqual(["validatorFault"])
  })
})
