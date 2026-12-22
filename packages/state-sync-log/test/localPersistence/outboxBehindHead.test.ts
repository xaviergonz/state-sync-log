import { expect, it } from "vitest"
import { decodeLocalHead } from "../../src/doc/localRecords"
import { StateSyncLogError } from "../../src/index"
import { settle } from "../utils"
import { setupTabs } from "./otherTabs"

// A tx an earlier session left in the outbox, written before the head the local copy holds:
// the head may cover it, and applying it on top would show it twice. It is shown only if the
// session that wrote the head showed it; otherwise it waits, out of the view, for what the
// store says of its author in the first sync (algorithm.md section 6).

async function setup() {
  const tabs = await setupTabs()
  const { persistence, storeDoc } = tabs
  const keys = (prefix: string) =>
    persistence.keys(storeDoc.docId).filter((key) => key.startsWith(prefix))
  const head = () => decodeLocalHead(persistence.docs.get(storeDoc.docId)!.get(keys("h/")[0])!)!
  return { ...tabs, keys, head }
}

it("does not show twice a tx the head on disk covers, left in the outbox by another tab", async () => {
  const { open, commitElsewhere, keys, head, close, sendAndLeaveInOutbox } = await setup()
  // a tab with nothing to send, which is the one that writes the head later
  const idle = await open()
  await sendAndLeaveInOutbox("b")
  expect(keys("o/")).toHaveLength(1)

  await commitElsewhere()
  await idle.doc.whenSynced()
  await close(idle.doc)
  expect(head().through).toBe(1)

  const offline = await open(false)
  expect(offline.doc.getState().items).toEqual(["b"])
  expect(offline.doc.getStatus()).toMatchObject({ pendingTxs: 1, hiddenTxs: 1 })

  // the store says it has it: it leaves the outbox, and nothing is sent
  offline.connection.setOnline(true)
  await offline.doc.whenSynced()
  expect(offline.doc.getState().items).toEqual(["b"])
  expect(offline.doc.getStatus()).toMatchObject({ pendingTxs: 0, hiddenTxs: 0 })
  await offline.doc.whenPersisted()
  expect(keys("o/")).toEqual([])
})

it("shows a tx the head does not cover once the store says it does not have it, and sends it", async () => {
  const { open, add, commitElsewhere, close } = await setup()
  const idle = await open()
  // another tab leaves an edit it never sent
  const editor = await open(false)
  add(editor.doc, "b")
  await close(editor.doc)

  await commitElsewhere("x")
  await idle.doc.whenSynced()
  await close(idle.doc)

  const offline = await open(false)
  const changes: string[][] = []
  offline.doc.subscribe((state) => {
    changes.push(state.items)
  })
  // the head on disk says nothing of its author: whether it covers the tx is not known
  expect(offline.doc.getState().items).toEqual(["x"])
  expect(offline.doc.getStatus()).toMatchObject({ pendingTxs: 1, hiddenTxs: 1 })
  // what is written meanwhile goes on top of what is shown
  add(offline.doc, "c")
  expect(offline.doc.getState().items).toEqual(["x", "c"])

  offline.connection.setOnline(true)
  await offline.doc.whenSynced()
  expect(offline.doc.getSyncedState().items).toEqual(["x", "b", "c"])
  expect(offline.doc.getStatus()).toMatchObject({ pendingTxs: 0, hiddenTxs: 0 })
  expect(changes).toContainEqual(["x", "b", "c"])
})

it("shows the unsent work of a session whose sync brought the head", async () => {
  const { open, add, commitElsewhere, head, close } = await setup()
  const editor = await open()
  editor.connection.setOnline(false)
  add(editor.doc, "a")
  await editor.doc.whenPersisted()
  await commitElsewhere("x")

  // it reads the log, and the head with it, but nothing it sends gets through
  editor.connection.append = async () => {
    throw new StateSyncLogError("unavailable")
  }
  editor.connection.setOnline(true)
  await settle()
  await close(editor.doc)
  expect(head()).toMatchObject({ through: 1, uncovered: [[expect.any(String), 1]] })

  const offline = await open(false)
  expect(offline.doc.getState().items).toEqual(["x", "a"])
  expect(offline.doc.getStatus()).toMatchObject({ pendingTxs: 1, hiddenTxs: 0 })
})

it("deletes from the disk, with a head it takes in place, a tx it learns the head covers", async () => {
  const { open, add, commitElsewhere, keys, head, close, sendAndLeaveInOutbox } = await setup()
  const idle = await open()
  await sendAndLeaveInOutbox("b")
  await commitElsewhere()
  // the local copy is read past its head, to "x"
  const other = await open(true, false)
  add(other.doc, "x")
  await other.doc.whenSynced()
  await idle.doc.whenSynced()
  await close(idle.doc)
  // a head through "x" is committed, and more is written after it
  await other.doc.commit({ force: true })
  add(other.doc, "y")
  add(other.doc, "z")
  await other.doc.whenSynced()
  other.doc.dispose()

  const session = await open(false)
  expect(session.doc.getStatus()).toMatchObject({ pendingTxs: 1, hiddenTxs: 1 })
  // it takes the head in place and stops before the tip: it never reads past "y"
  const sync = session.connection.sync
  let calls = 0
  session.connection.sync = (args) => {
    calls++
    return calls === 1 ? sync({ ...args, limit: 1 }) : new Promise(() => {})
  }
  session.connection.setOnline(true)
  await settle()
  expect(calls).toBe(2)
  await close(session.doc)
  expect(head().through).toBe(2)
  expect(keys("o/")).toEqual([])

  const offline = await open(false)
  expect(offline.doc.getState().items).toEqual(["b", "x", "y"])
  expect(offline.doc.getStatus()).toMatchObject({ pendingTxs: 0, hiddenTxs: 0 })
})

it("deletes from the disk a tx a head it takes in place covers, before a status listener can end the read", async () => {
  const { open, add, commitElsewhere, keys, head, close, sendAndLeaveInOutbox } = await setup()
  const idle = await open()
  await sendAndLeaveInOutbox("b")
  await commitElsewhere()
  // the local copy is read past its head, to "x", and a head through "x" is committed then
  const other = await open(true, false)
  add(other.doc, "x")
  await other.doc.whenSynced()
  await idle.doc.whenSynced()
  await close(idle.doc)
  await other.doc.commit({ force: true })
  other.doc.dispose()

  const session = await open(false)
  expect(session.doc.getStatus()).toMatchObject({ pendingTxs: 1, hiddenTxs: 1 })
  // the application disposes of it as soon as the status says the head is taken
  session.doc.subscribeStatus((status) => {
    if (status.uncommittedEntries === 0) {
      session.doc.dispose()
    }
  })
  session.connection.setOnline(true)
  await settle()
  await session.doc.whenPersisted()
  expect(head().through).toBe(2)
  expect(keys("o/")).toEqual([])
})
