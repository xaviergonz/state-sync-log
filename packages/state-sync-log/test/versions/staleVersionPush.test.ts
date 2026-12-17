import { expect, it } from "vitest"
import { draft, type StateSyncLogPush, StateSyncLogStore, update } from "../../src/index"
import { loadDoc, settle, writeHistoryOf } from "../utils"

type State = { n: number }

// A push of the version required is a hint: the answer of the store is what stops a client.

it("stays open when a push names a version the store no longer requires", async () => {
  const store = new StateSyncLogStore()
  const storeDoc = await store.createDoc<State>({ initialState: { n: 0 } })
  const connection = storeDoc.createConnection()
  let push: (push: StateSyncLogPush) => void = () => {}
  const { subscribe } = connection
  connection.subscribe = (listener) => {
    push = listener
    return subscribe(listener)
  }
  const doc = await loadDoc<State>({ connection, autoCommit: false })
  await doc.whenSynced()

  // of a raise that was undone before this client opened, and that arrives late
  push({
    kind: "versionRequired",
    requiredVersion: 2,
    incarnation: (await writeHistoryOf(storeDoc)).incarnation,
  })
  await settle()
  expect(doc.getStatus().stopped).toBeNull()
  expect(doc.getStatus().connection).toBe("live")
  update(() => {
    draft(doc).n = 1
  })
  await doc.whenSynced()
  doc.dispose()
})

it("stops when the store does require the version a push names", async () => {
  const store = new StateSyncLogStore()
  const storeDoc = await store.createDoc<State>({ initialState: { n: 0 } })
  const doc = await loadDoc<State>({
    connection: storeDoc.createConnection(),
    autoCommit: false,
  })
  await doc.whenSynced()
  await storeDoc.setRequiredVersion(2)
  await settle()
  expect(doc.getStatus().stopped?.reason).toBe("versionRequired")
})
