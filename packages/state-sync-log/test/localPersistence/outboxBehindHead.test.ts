import { expect, it } from "vitest"
import { decodeLocalHead, encodeLocalHead, parseLocalKey } from "../../src/doc/localRecords"
import {
  draft,
  StateSyncLogDoc,
  StateSyncLogError,
  type StateSyncLogLocalWriteRequest,
  update,
} from "../../src/index"
import {
  changePlan,
  createTestStore,
  flakyConnection,
  MemoryLocalPersistence,
  settle,
} from "../utils"

// A tx an earlier session left in the outbox, written before the head the local copy holds:
// the head may cover it, and applying it on top would show it twice. What the store said of
// its author in the answer that brought the head tells; without it the tx waits, out of the
// view, for the first sync (algorithm.md section 6).

type State = { items: string[] }

/** A persistence that can lose the deletion of outbox records: a tab closed before it. */
class Persistence extends MemoryLocalPersistence {
  keepOutbox = false

  override write(docId: string, request: StateSyncLogLocalWriteRequest): Promise<void> {
    return super.write(
      docId,
      changePlan(request, (writes) =>
        writes.filter(
          (write) => !(this.keepOutbox && write.kind === "delete" && write.key.startsWith("o/"))
        )
      )
    )
  }
}

async function setup() {
  const { store } = createTestStore()
  const storeDoc = await store.createDoc<State>({ initialState: { items: [] } })
  const persistence = new Persistence()
  const open = async (online = true, stored = true) => {
    const connection = flakyConnection(storeDoc)
    connection.setOnline(online)
    const doc = await StateSyncLogDoc.load<State>({
      connection,
      autoCommit: false,
      ...(stored ? { persistence } : null),
    })
    return { doc, connection }
  }
  const add = (doc: StateSyncLogDoc<State>, item: string) => {
    update(() => {
      draft(doc).items.push(item)
    })
  }
  /** Another device adds an item, if one is given, and commits a head through the tip. */
  const commitElsewhere = async (item?: string) => {
    const { doc } = await open(true, false)
    if (item !== undefined) {
      add(doc, item)
    }
    await doc.whenSynced()
    await doc.commit({ force: true })
    doc.dispose()
  }
  const keys = (prefix: string) =>
    persistence.keys(storeDoc.docId).filter((key) => key.startsWith(prefix))
  const head = () => decodeLocalHead(persistence.docs.get(storeDoc.docId)!.get(keys("h/")[0])!)!
  /** Disposes of it once what it knows is on disk. */
  const close = async (doc: StateSyncLogDoc<State>) => {
    await settle()
    await doc.whenPersisted()
    doc.dispose()
  }
  return { storeDoc, persistence, open, add, commitElsewhere, keys, head, close }
}

it("does not show twice a tx the head on disk covers, left in the outbox by another tab", async () => {
  const { persistence, open, add, commitElsewhere, keys, head, close } = await setup()
  // a tab with nothing to send, which is the one that writes the head later
  const idle = await open()
  // another tab sends an edit and is closed before its record leaves the disk
  const editor = await open(false)
  add(editor.doc, "b")
  await editor.doc.whenPersisted()
  persistence.keepOutbox = true
  editor.connection.setOnline(true)
  await editor.doc.whenSynced()
  await close(editor.doc)
  persistence.keepOutbox = false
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
  expect(head()).toMatchObject({
    through: 1,
    receipts: { sweptIndex: 0, clients: [[expect.any(String), null]] },
  })

  const offline = await open(false)
  expect(offline.doc.getState().items).toEqual(["x", "a"])
  expect(offline.doc.getStatus()).toMatchObject({ pendingTxs: 1, hiddenTxs: 0 })
})

it("drops at load a tx the head says is in the log behind it", async () => {
  const { persistence, storeDoc, open, add, commitElsewhere, keys, head, close } = await setup()
  const idle = await open()
  const editor = await open(false)
  add(editor.doc, "b")
  await editor.doc.whenPersisted()
  const [row] = keys("o/")
  const parsed = parseLocalKey(row)
  if (parsed?.kind !== "outbox") throw new Error("expected an outbox record")
  const { client } = parsed
  persistence.keepOutbox = true
  editor.connection.setOnline(true)
  await editor.doc.whenSynced()
  await close(editor.doc)
  persistence.keepOutbox = false
  await commitElsewhere()
  await idle.doc.whenSynced()
  await close(idle.doc)

  // as a session that had asked about that author would have written it
  const records = persistence.docs.get(storeDoc.docId)!
  const [headKey] = keys("h/")
  records.set(
    headKey,
    encodeLocalHead({
      ...head(),
      receipts: { sweptIndex: 0, clients: [[client, { seq: 1, index: 1 }]] },
    })
  )
  const offline = await open(false)
  expect(offline.doc.getState().items).toEqual(["b"])
  expect(offline.doc.getStatus()).toMatchObject({ pendingTxs: 0, hiddenTxs: 0 })
  await offline.doc.whenPersisted()
  expect(keys("o/")).toEqual([])
})

it("writes with a head only what the answer that brought it said", async () => {
  const { open, add, commitElsewhere, head, close } = await setup()
  // a session that is told of an author in one answer...
  const session = await open()
  session.connection.setOnline(false)
  add(session.doc, "a")
  session.connection.setOnline(true)
  await session.doc.whenSynced()
  await commitElsewhere("x")
  // ...and gets a head in a later one, in which it asked about nobody
  await session.doc.whenSynced()
  await close(session.doc)
  expect(head()).toMatchObject({ through: 2, receipts: { sweptIndex: 0, clients: [] } })
})

it("does not read a head whose receipts are not what they should be", () => {
  const good = { codecId: "c", root: "r", version: 1, through: 3 }
  const receipts = { sweptIndex: 0, clients: [["a", { seq: 1, index: 2 }]] }
  expect(decodeLocalHead(encodeLocalHead({ ...good, receipts } as never))).toMatchObject(good)
  for (const bad of [
    { sweptIndex: 0, clients: [["a", { seq: 1 }]] },
    { sweptIndex: 0, clients: [[1, null]] },
    { clients: [] },
    { sweptIndex: 0, clients: {} },
  ]) {
    expect(decodeLocalHead(encodeLocalHead({ ...good, receipts: bad } as never))).toBeNull()
  }
})
