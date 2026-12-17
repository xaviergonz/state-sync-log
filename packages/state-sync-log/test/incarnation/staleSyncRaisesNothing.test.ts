import { expect, it } from "vitest"
import { type StateSyncLogPush, StateSyncLogStore } from "../../src/index"
import { storedHead, writeHistoryOf } from "../utils"

// A client that declares newer code raises the version a document requires, so that older
// clients stop. One that was on another history of the document (it was deleted and created
// again under its id, or a backup was restored) declares nothing about the one there is now.

type State = { items: string[] }

const ways = [
  [
    "of a document deleted and created again under its id",
    async (store: StateSyncLogStore) => {
      await store.doc("x").delete()
      await store.createDoc<State>({ docId: "x", initialState: { items: [] } })
    },
  ],
  ["of a store whose backup was restored", (store: StateSyncLogStore) => store.resetGeneration()],
] as const

for (const [how, replace] of ways) {
  it(`does not raise the version required for a client ${how}`, async () => {
    const store = new StateSyncLogStore()
    const storeDoc = await store.createDoc<State>({ docId: "x", initialState: { items: [] } })
    const was = await writeHistoryOf(storeDoc)
    await replace(store)
    const connection = store.doc("x").createConnection()
    const pushes: StateSyncLogPush[] = []
    connection.subscribe((push) => pushes.push(push))

    const answer = await connection.sync({
      version: 2,
      write: true,
      at: { ...was, headVersion: 1, after: 0 },
      clients: [],
      limit: 10,
    })
    expect(answer).toMatchObject({ kind: "ok" })
    expect(await storedHead(store.doc("x"))).toMatchObject({ requiredVersion: 1 })
    expect(pushes).toEqual([])
    store.dispose()
  })
}
