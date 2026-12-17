import { expect, it } from "vitest"
import { decodeEntry } from "../../src/encoding/codec"
import { draft, update } from "../../src/index"
import { createUndoManager } from "../../src/undo"
import { backupOf, MemoryLocalPersistence, restoreBackup, settle } from "../utils"
import { converged, holdAppends, initialTasks, openStore, type Tasks } from "./helpers"

async function setup() {
  const env = await openStore<Tasks>(initialTasks())
  const persistence = new MemoryLocalPersistence()
  const luis = await env.open()
  /** The ops of the unsent tx with that seq, as the local copy has it. */
  const storedOps = (seq: number) => {
    const outboxes = persistence.data(env.storeDoc.docId)?.outboxes ?? []
    for (const { client, txs } of outboxes) {
      const tx = txs.find((one) => one.seq === seq)
      if (tx === undefined) continue
      const decoded = decodeEntry({ client, seq, bytes: tx.bytes })
      return decoded === null || decoded === "newerFormat" ? decoded : decoded.ops
    }
    return undefined
  }
  /** Ana, offline, sets the title and undoes it: the undo waits on disk. */
  const undoneOffline = async () => {
    const ana = await env.open({ persistence })
    const undo = createUndoManager(ana.doc)
    ana.line.setOnline(false)
    await settle()
    update(() => {
      draft(ana.doc).title = "B2"
    })
    undo.undo()
    await ana.doc.whenPersisted()
    return ana
  }
  return { env, persistence, luis, storedOps, undoneOffline }
}

it("the local copy of an undo is written again with its new ops when the client is live again", async () => {
  const { env, persistence, luis, storedOps, undoneOffline } = await setup()
  const ana = await undoneOffline()
  expect(storedOps(2)).toEqual([
    { kind: "expect", path: ["title"], value: "B2" },
    { kind: "set", path: [], key: "title", value: "B" },
  ])

  update(() => {
    draft(luis.doc).title = "Luis"
  })
  await settle()
  holdAppends(ana)
  ana.line.setOnline(true)
  await settle()
  await ana.doc.whenPersisted()
  // placed on what Luis did: it puts back his value
  expect(storedOps(2)).toEqual([
    { kind: "expect", path: ["title"], value: "B2" },
    { kind: "set", path: [], key: "title", value: "Luis" },
  ])

  // a reload sends what is on disk: Luis's value is kept
  ana.doc.dispose()
  const again = await env.open({ persistence })
  await settle()
  expect(luis.doc.getState().title).toBe("Luis")
  expect((await converged(again.doc, luis.doc)).same).toBe(true)
  expect(again.rejected).toEqual([])
  expect(again.discarded).toEqual([])
})

it("a reload that sends an undo written before another client's edit converges without gaps", async () => {
  const { env, persistence, luis, undoneOffline } = await setup()
  const ana = await undoneOffline()
  ana.doc.dispose()

  update(() => {
    draft(luis.doc).title = "Luis"
  })
  await settle()
  const again = await env.open({ persistence })
  await settle()
  // the limit of a reload: the undo on disk was made before Luis's edit, and puts back "B"
  expect(luis.doc.getState().title).toBe("B")
  expect((await converged(again.doc, luis.doc)).same).toBe(true)
  expect(again.rejected).toEqual([])
  expect(again.discarded).toEqual([])
  expect(again.appends.flatMap(({ seqs }) => seqs)).toEqual([1, 2])
})

it("a client whose undo another tab sent in an older version takes what the log says, not its own copy", async () => {
  const { env, persistence, luis, undoneOffline } = await setup()
  const ana = await undoneOffline()

  update(() => {
    draft(luis.doc).title = "Luis"
  })
  await settle()
  // another tab loads the local copy and sends what it finds there
  const tab = await env.open({ persistence })
  await settle()
  expect(luis.doc.getState().title).toBe("B")

  // Ana reads the log one entry at a time: her undo is placed on Luis's edit, and changes
  ana.pageLimit = 1
  ana.line.setOnline(true)
  await settle()
  expect(ana.doc.getState().title).toBe("B")
  expect((await converged(ana.doc, tab.doc, luis.doc)).same).toBe(true)
  expect(ana.rejected).toEqual([])
  expect(ana.discarded).toEqual([])
})

it("a store that went back takes the ops of an undo as the client has them now, not as the disk had them", async () => {
  const { env, persistence, luis, storedOps } = await setup()
  const backup = backupOf(env.store)
  update(() => {
    draft(luis.doc).title = "Luis"
  })
  await settle()
  const ana = await env.open({ persistence })
  const undo = createUndoManager(ana.doc)
  ana.line.setOnline(false)
  await settle()
  update(() => {
    draft(ana.doc).title = "B2"
  })
  undo.undo()
  update(() => {
    draft(luis.doc).title = "Luis 2"
  })
  await settle()
  await ana.doc.whenPersisted()

  // Ana reads Luis's edit, and her undo changes; the disk takes no batch of writes, and what
  // she sends is lost
  const write = persistence.write.bind(persistence)
  persistence.write = async (docId, request) => {
    // what a store that went back makes of the copy reads every record: that one goes
    if (request.read !== "records") {
      throw new Error("disk full")
    }
    return write(docId, request)
  }
  ana.line.loseNextAppendAnswer()
  ana.line.setOnline(true)
  await settle()
  ana.line.setOnline(false)
  await settle()
  await restoreBackup(env.store, backup, { reset: false })

  // the store is behind what Ana had read: the unsent txs stay on disk, as she holds them
  ana.line.setOnline(true)
  await expect.poll(() => ana.doc.getStatus().stopped?.reason).toBe("historyReplaced")
  await settle()
  expect(storedOps(2)).toEqual([
    { kind: "expect", path: ["title"], value: "B2" },
    { kind: "set", path: [], key: "title", value: "Luis 2" },
  ])
})

it("an undo placed again on an edit that arrives while the client is live is written again, and a reload sends that", async () => {
  const { env, persistence, luis, storedOps } = await setup()
  const ana = await env.open({ persistence })
  const undo = createUndoManager(ana.doc)
  holdAppends(ana)
  update(() => {
    draft(ana.doc).title = "B2"
  })
  undo.undo()
  await settle()
  // Ana is live, her edit is on the wire; Luis's edit arrives by push
  update(() => {
    draft(luis.doc).title = "Luis"
  })
  await settle()
  await ana.doc.whenPersisted()
  expect(storedOps(2)).toEqual([
    { kind: "expect", path: ["title"], value: "B2" },
    { kind: "set", path: [], key: "title", value: "Luis" },
  ])

  ana.doc.dispose()
  const again = await env.open({ persistence })
  await settle()
  expect(luis.doc.getState().title).toBe("Luis")
  expect((await converged(again.doc, luis.doc)).same).toBe(true)
})

for (const answered of [false, true]) {
  it(`an undo hidden after a head jump, while the store has not said whether it has the edit${answered ? " (sent, answer lost)" : ""}, is not sent before the edit is decided`, async () => {
    const env = await openStore<Tasks>(initialTasks())
    const ana = await env.open({ persistence: new MemoryLocalPersistence() })
    const luis = await env.open()
    const undo = createUndoManager(ana.doc)
    if (answered) {
      ana.line.loseNextAppendAnswer()
      ana.doc.emit([{ kind: "set", path: [], key: "title", value: "X" }])
      await settle()
    }
    ana.line.setOnline(false)
    await settle()
    if (!answered) ana.doc.emit([{ kind: "set", path: [], key: "title", value: "X" }])
    expect(undo.undo().kind).toBe("applied")
    ana.doc.emit([{ kind: "set", path: [], key: "count", value: 3 }])
    await ana.doc.whenPersisted()
    // Luis edits the title, and a commit makes the head jump past where Ana was
    luis.doc.emit([{ kind: "set", path: [], key: "title", value: "L" }])
    await settle()
    await luis.doc.commit()
    // the first read after the jump does not ask the store what it has of Ana: her txs stay hidden
    const outbox = (ana.doc as unknown as { outbox: { syncClients: (limit: number) => string[] } })
      .outbox
    const syncClients = outbox.syncClients.bind(outbox)
    outbox.syncClients = () => {
      outbox.syncClients = syncClients
      return []
    }
    ana.line.setOnline(true)
    await ana.doc.whenSynced()
    await settle()
    await settle()
    // the edit alone, then the undo and the edit after it, once the edit was decided
    expect(ana.appends.map(({ seqs }) => seqs)).toEqual([[1], [2, 3]])
    expect(ana.doc.getState()).toMatchObject({ title: "L", count: 3 })
    expect((await converged(ana.doc, luis.doc)).same).toBe(true)
  })
}
