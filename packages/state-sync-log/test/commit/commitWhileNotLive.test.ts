import { expect, it } from "vitest"
import { draft, StateSyncLogStore, update } from "../../src/index"
import { flakyConnection, loadDoc, settle, storedHead } from "../utils"

type State = { items: string[] }

// `commit()` asked by a client that is not up to date covers what it reads until it is.

it("covers with commit() the entries read between the call and being up to date", async () => {
  const store = new StateSyncLogStore()
  const storeDoc = await store.createDoc<State>({ initialState: { items: [] } })
  const connection = flakyConnection(storeDoc)
  const doc = await loadDoc<State>({ connection, autoCommit: false })
  await doc.whenSynced()
  connection.setOnline(false)
  await settle()
  expect(doc.getStatus().pendingTxs).toBe(0)

  let commits = 0
  const { commit } = connection
  connection.commit = (args) => {
    commits++
    return commit(args)
  }
  let resolved = false
  const committing = doc.commit().then(() => {
    resolved = true
  })
  await settle()
  expect(resolved).toBe(false)

  const other = await loadDoc<State>({
    connection: storeDoc.createConnection(),
    autoCommit: false,
  })
  for (const item of ["x", "y", "z"]) {
    update(() => {
      draft(other).items.push(item)
    })
    await other.whenSynced()
  }

  connection.setOnline(true)
  await doc.whenSynced()
  await committing
  await settle()
  expect(doc.getState().items).toEqual(["x", "y", "z"])

  expect(resolved).toBe(true)
  expect(commits).toBe(1)
  const head = await storedHead(storeDoc)
  const { lastIndex, uncommittedEntries } = await storeDoc.readCommittedState()
  expect(lastIndex).toBe(3)
  expect(uncommittedEntries).toBe(0)
  expect(head?.through).toBe(3)
  doc.dispose()
  other.dispose()
})
