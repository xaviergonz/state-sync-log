import { expect, it } from "vitest"
import { draft, type StateSyncLogDiscardInfo, type StateSyncLogDoc, update } from "../../src/index"
import {
  createTestStore,
  flakyConnection,
  loadDoc,
  MemoryLocalPersistence,
  recordHeard,
  settle,
  writeHistoryOf,
} from "../utils"

// The id of a document that was deleted can be given to a new one. The new one has another
// incarnation: a client of the one that was deleted never takes it for its own.

type State = { items: string[] }

const add = (doc: StateSyncLogDoc<State>, item: string) =>
  update(() => {
    draft(doc).items.push(item)
  })

async function setup() {
  const { store } = createTestStore()
  const first = await store.createDoc<State>({ docId: "x", initialState: { items: ["first"] } })
  const persistence = new MemoryLocalPersistence()
  const connection = flakyConnection(store.doc("x"))
  const discards: StateSyncLogDiscardInfo<State>[] = []
  const heard: string[] = []
  const doc = await loadDoc<State>({
    connection,
    persistence,
    autoCommit: false,
    beforeDiscardLocalChanges: (info) => {
      discards.push(info)
    },
    whileLoading: (loading) => recordHeard(loading, heard),
  })
  return { store, first, persistence, connection, discards, heard, doc }
}

it("stops a client whose unsent edits were made on the document that was deleted, and leaves the new one alone", async () => {
  const { store, first, persistence, connection, discards, heard, doc } = await setup()
  add(doc, "sent")
  await doc.whenSynced()
  connection.setOnline(false)
  add(doc, "unsent")
  await doc.whenPersisted()

  // while it is offline, X is deleted and created again, with a log as long as the one it had
  await first.delete()
  const second = await store.createDoc<State>({ docId: "x", initialState: { items: ["second"] } })
  const writer = await loadDoc<State>({ connection: second.createConnection(), autoCommit: false })
  add(writer, "of the second")
  await writer.whenSynced()
  writer.dispose()
  const before = await second.readCommittedState()
  expect(before).toMatchObject({ lastIndex: 1 })

  connection.setOnline(true)
  await expect.poll(() => doc.getStatus().stopped?.reason).toBe("historyReplaced")
  expect(heard).toEqual(["historyReplaced"])
  expect(discards.map((info) => [info.reason, info.transactions.length])).toEqual([
    ["historyReplaced", 1],
  ])
  // told while what the user was seeing is still there
  expect(doc.getState().items).toEqual(["first", "sent", "unsent"])
  await doc.whenPersisted()
  doc.dispose()
  await settle()
  expect(await second.readCommittedState()).toEqual(before)

  // loaded again from the same local copy, it is the new document, and it sends nothing
  const again = await loadDoc<State>({
    connection: flakyConnection(store.doc("x")),
    persistence,
    autoCommit: false,
  })
  await again.whenSynced()
  expect(again.getState().items).toEqual(["second", "of the second"])
  expect(again.getStatus()).toMatchObject({ stopped: null, pendingTxs: 0 })
  await settle()
  expect(await second.readCommittedState()).toEqual(before)
  again.dispose()
})

it("stops a client that loads from its local copy of the document that was deleted", async () => {
  const { store, first, persistence, connection, discards, doc } = await setup()
  connection.setOnline(false)
  add(doc, "unsent")
  await doc.whenPersisted()
  doc.dispose()
  await first.delete()
  const second = await store.createDoc<State>({ docId: "x", initialState: { items: ["second"] } })

  const offline = flakyConnection(store.doc("x"))
  offline.setOnline(false)
  const heard: string[] = []
  const again = await loadDoc<State>({
    connection: offline,
    persistence,
    autoCommit: false,
    beforeDiscardLocalChanges: (info) => {
      discards.push(info)
    },
    whileLoading: (loading) => recordHeard(loading, heard),
  })
  // offline, it shows what it has
  expect(again.getState().items).toEqual(["first", "unsent"])
  offline.setOnline(true)
  await expect.poll(() => again.getStatus().stopped?.reason).toBe("historyReplaced")
  expect(heard).toEqual(["historyReplaced"])
  expect(discards).toMatchObject([{ reason: "historyReplaced", transactions: [{}] }])
  expect((await second.readCommittedState()).state).toEqual({ items: ["second"] })
  again.dispose()
})

it("tells a document that was deleted, and not created again, from one that was replaced", async () => {
  const { first, connection, discards, heard, doc } = await setup()
  connection.setOnline(false)
  add(doc, "unsent")
  await doc.whenPersisted()
  await first.delete()

  // the store says it does not have it, in the generation the client knows
  connection.setOnline(true)
  await expect.poll(() => doc.getStatus().stopped?.reason).toBe("documentDeleted")
  expect(heard).toEqual(["documentDeleted"])
  expect(discards).toMatchObject([{ reason: "documentDeleted", transactions: [{}] }])
  doc.dispose()
})

it("goes on when told of the deletion of the document that had its id before", async () => {
  const { store } = createTestStore()
  const first = await store.createDoc<State>({ docId: "x", initialState: { items: [] } })
  const { incarnation: old } = await writeHistoryOf(first)
  await first.delete()
  const second = await store.createDoc<State>({ docId: "x", initialState: { items: [] } })
  const connection = flakyConnection(second)
  const doc = await loadDoc<State>({ connection, autoCommit: false })

  // the deletion of the first one reaches it late, after it loaded the second
  connection.push({ kind: "deleted", incarnation: old })
  await settle()
  expect(doc.getStatus().stopped).toBeNull()
  add(doc, "still here")
  await doc.whenSynced()
  const reader = await loadDoc<State>({ connection: second.createConnection(), autoCommit: false })
  expect(reader.getState().items).toEqual(["still here"])
  reader.dispose()

  // the deletion of its own stops it
  connection.push({ kind: "deleted", incarnation: (await writeHistoryOf(second)).incarnation })
  await settle()
  expect(doc.getStatus().stopped?.reason).toBe("documentDeleted")
  doc.dispose()
})
