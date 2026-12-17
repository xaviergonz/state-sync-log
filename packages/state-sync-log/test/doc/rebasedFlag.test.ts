import { expect, it } from "vitest"
import { draft, type StateSyncLogChange, StateSyncLogStore, update } from "../../src/index"
import { loadDoc, settle } from "../utils"

type State = { n: number; other: number }

/** A document whose appends wait, so that what it emits stays pending, and another one. */
async function setup() {
  const store = new StateSyncLogStore()
  const storeDoc = await store.createDoc<State>({ initialState: { n: 0, other: 0 } })
  const connection = storeDoc.createConnection()
  const held = Promise.withResolvers<void>()
  const { append } = connection
  connection.append = async (args) => {
    await held.promise
    return append(args)
  }
  const doc = await loadDoc<State>({ connection, autoCommit: false })
  const other = await loadDoc<State>({
    connection: storeDoc.createConnection(),
    autoCommit: false,
  })
  const changes: StateSyncLogChange[] = []
  doc.subscribe((_state, change) => changes.push(change))
  const remoteEdit = async () => {
    update(() => {
      draft(other).other++
    })
    await other.whenSynced()
    await settle()
  }
  const end = () => {
    held.resolve()
    doc.dispose()
    other.dispose()
  }
  return { doc, changes, remoteEdit, end }
}

it("does not say rebased when the only pending tx changed nothing", async () => {
  const { doc, changes, remoteEdit, end } = await setup()
  doc.emit([{ kind: "expect", path: ["n"], value: 0 }])
  changes.length = 0
  await remoteEdit()
  expect(doc.getState().other).toBe(1)
  expect(changes.map((change) => [change.source, change.rebased])).toEqual([["remote", false]])
  end()
})

it("says rebased when a pending tx that changed something was applied again", async () => {
  const { doc, changes, remoteEdit, end } = await setup()
  update(() => {
    draft(doc).n = 1
  })
  changes.length = 0
  await remoteEdit()
  expect(changes.map((change) => [change.source, change.rebased])).toEqual([["remote", true]])
  end()
})
