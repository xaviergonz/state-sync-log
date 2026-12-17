import { expect, it } from "vitest"
import {
  draft,
  type StateSyncLogDiscardInfo,
  StateSyncLogDoc,
  StateSyncLogError,
  update,
} from "../../src/index"
import {
  appendArgs,
  createTestStore,
  flakyConnection,
  handTx,
  MemoryLocalPersistence,
  settle,
} from "../utils"

// A client that is behind starts again from the head the store has. A tx it has pending may be
// in that head already, when the answer of its append was lost: applying it on top would show
// it twice. What the store said of its author in the answer that brought the head tells
// (algorithm.md section 6).

type State = { items: string[] }

async function setup(persistence?: MemoryLocalPersistence, offlineWindowMs?: number) {
  const { store, clock } = createTestStore(offlineWindowMs)
  const storeDoc = await store.createDoc<State>({ initialState: { items: [] } })
  const open = async (online = true, stored = true, validate?: (state: State) => void) => {
    const connection = flakyConnection(storeDoc)
    connection.setOnline(online)
    const discards: StateSyncLogDiscardInfo<State>[] = []
    const doc = await StateSyncLogDoc.load<State>({
      validate,
      connection,
      autoCommit: false,
      ...(stored && persistence ? { persistence } : null),
      beforeDiscardLocalChanges: (info) => {
        discards.push(info)
      },
    })
    const seen: string[][] = []
    doc.subscribe((state) => seen.push(state.items))
    const add = (item: string) =>
      update(() => {
        draft(doc).items.push(item)
      })!
    return { doc, connection, seen, add, discards }
  }
  /** The store gets the tx of a client whose append never heard of it. */
  const land = async (id: string, item: string) => {
    const [client, seq] = id.split(":")
    const ops = [
      {
        kind: "splice" as const,
        path: ["items"],
        index: "end" as const,
        deleteCount: 0,
        inserts: [item],
      },
    ]
    const bytes = handTx({ client, seq: Number(seq), ops, ver: 1 })
    await storeDoc.createConnection().append(await appendArgs(storeDoc, [bytes]))
  }
  /** Another device commits a head through the tip. */
  const commitElsewhere = async () => {
    const { doc } = await open(true, false)
    await doc.whenSynced()
    await doc.commit({ force: true })
    doc.dispose()
  }
  return { storeDoc, clock, open, land, commitElsewhere }
}

it("does not show twice a pending tx the head it jumps to covers, while a later one of its author is read", async () => {
  const { open, land, commitElsewhere } = await setup(new MemoryLocalPersistence())
  // two txs an earlier session left: whether it sent them is not known
  const editor = await open()
  await editor.doc.whenPersisted()
  editor.connection.setOnline(false)
  const a = editor.add("a")
  const b = editor.add("b")
  await editor.doc.whenPersisted()
  editor.doc.dispose()
  const x = await open(false)
  expect(x.doc.getState().items).toEqual(["a", "b"])
  // both got to the store, and a head covers the first one only
  await land(a.id, "a")
  await commitElsewhere()
  await land(b.id, "b")

  x.seen.length = 0
  x.connection.setOnline(true)
  await x.doc.whenSynced()
  await settle()
  expect(x.doc.getState().items).toEqual(["a", "b"])
  for (const items of x.seen) {
    expect(items.filter((item) => item === "a")).toHaveLength(1)
  }
  expect(x.doc.getStatus()).toMatchObject({ pendingTxs: 0, hiddenTxs: 0 })
})

it("shows offline, when it is loaded again, a tx that was pending when this client committed", async () => {
  const persistence = new MemoryLocalPersistence()
  const { open } = await setup(persistence)
  const x = await open()
  const other = await open(true, false)
  // its appends do not get to the store, and its commits do
  x.connection.append = () => new Promise(() => {})
  x.add("mine")
  other.add("theirs")
  await other.doc.whenSynced()
  await settle()
  expect(x.doc.getState().items).toEqual(["theirs", "mine"])
  await x.doc.commit({ force: true })
  await x.doc.whenPersisted()
  x.doc.dispose()
  other.doc.dispose()

  // the head on disk is after the entry the tx was written on, and does not cover it
  const offline = await open(false)
  expect(offline.doc.getState().items).toEqual(["theirs", "mine"])
  expect(offline.doc.getStatus()).toMatchObject({ pendingTxs: 1, hiddenTxs: 0 })
  offline.doc.dispose()
})

it("goes on showing a tx written while the head it jumps to is fetched: one never sent is in no log", async () => {
  const { open } = await setup()
  const x = await open()
  x.connection.setOnline(false)
  const other = await open(true, false)
  other.add("theirs")
  await other.doc.whenSynced()
  await other.doc.commit({ force: true })
  other.doc.dispose()

  // written after the store was asked: its author is not one of those it was asked about
  const { getBlobs } = x.connection
  let typed = false
  const hidden: number[] = []
  x.connection.getBlobs = (keys) => {
    if (!typed) {
      typed = true
      x.seen.length = 0
      x.add("typed")
      x.doc.subscribe(() => hidden.push(x.doc.getStatus().hiddenTxs))
    }
    return getBlobs(keys)
  }
  x.connection.setOnline(true)
  await x.doc.whenSynced()
  await settle()
  expect(typed).toBe(true)
  expect(x.doc.getState().items).toEqual(["theirs", "typed"])
  for (const items of x.seen) {
    expect(items).toContain("typed")
  }
  expect(hidden.every((count) => count === 0)).toBe(true)
})

it("does not show twice a tx it never sent that another tab of the device sent for it", async () => {
  const { open } = await setup(new MemoryLocalPersistence())
  const x = await open()
  await x.doc.whenPersisted()
  x.connection.setOnline(false)

  // the store is asked, about no author. Before it answers, an edit is made and stored, and
  // another tab that loads takes it from the disk, sends it and commits
  const { sync } = x.connection
  let asked = false
  x.connection.sync = async (args) => {
    if (!asked) {
      asked = true
      x.add("a")
      await x.doc.whenPersisted()
      const tab = await open()
      await tab.doc.whenSynced()
      await tab.doc.commit({ force: true })
      await tab.doc.whenPersisted()
      tab.doc.dispose()
      x.seen.length = 0
    }
    return sync(args)
  }
  x.connection.setOnline(true)
  await x.doc.whenSynced()
  await settle()
  expect(asked).toBe(true)
  expect(x.doc.getState().items).toEqual(["a"])
  for (const items of x.seen) {
    expect(items.filter((item) => item === "a")).toHaveLength(1)
  }
  expect(x.doc.getStatus()).toMatchObject({ pendingTxs: 0, hiddenTxs: 0 })
})

it("does not store as not covered a tx the store may have forgotten the author of", async () => {
  const persistence = new MemoryLocalPersistence()
  const { open, land, clock } = await setup(persistence, 1_000)
  const x = await open()
  await x.doc.whenPersisted()
  x.connection.setOnline(false)
  const a = x.add("A1")
  await x.doc.whenPersisted()

  // it got in, and its author was forgotten by the commit of somebody else long after
  await land(a.id, "A1")
  clock.now += 60_000
  const peer = await open(true, false)
  peer.add("P1")
  await peer.doc.whenSynced()
  await peer.doc.commit({ force: true })
  peer.add("P2")
  await peer.doc.whenSynced()
  peer.add("P3")
  await peer.doc.whenSynced()
  peer.doc.dispose()
  // the answer that brings the head does not get to the tip
  const { sync } = x.connection
  let calls = 0
  x.connection.sync = (args) => {
    if (++calls > 1) {
      x.connection.setOnline(false)
    }
    return sync({ ...args, limit: 1 })
  }

  // this one gets to the head, and no further
  x.connection.setOnline(true)
  await expect.poll(() => calls).toBeGreaterThan(1)
  await settle()
  await x.doc.whenPersisted()
  x.doc.dispose()

  const offline = await open(false)
  expect(offline.doc.getState().items.filter((item) => item === "A1")).toHaveLength(1)
  offline.doc.dispose()
})

for (const landed of [true, false]) {
  it(`does not show on top of the head it jumps to a tx the store may have forgotten the author of, and hands it over with the view that had it (it got in: ${landed})`, async () => {
    const { open, land, clock } = await setup(undefined, 1_000)
    const x = await open()
    // sent, and whether it got there is not known
    const { append } = x.connection
    x.connection.append = async () => {
      throw new StateSyncLogError("unavailable")
    }
    const a = x.add("A1")
    await settle()
    x.connection.setOnline(false)
    x.connection.append = append
    // an author the store will have forgotten: from there on it cannot tell what it had
    const first = await open()
    first.add("Z0")
    await first.doc.whenSynced()
    first.doc.dispose()
    if (landed) {
      await land(a.id, "A1")
    }
    // a commit of somebody else, long after, forgets every author before it
    clock.now += 60_000
    const peer = await open()
    peer.add("P1")
    await peer.doc.whenSynced()
    await peer.doc.commit({ force: true })
    peer.doc.dispose()

    x.seen.length = 0
    x.connection.setOnline(true)
    await x.doc.whenSynced()
    await settle()
    const now = landed ? ["Z0", "A1", "P1"] : ["Z0", "P1"]
    expect(x.doc.getState().items).toEqual(now)
    // never twice, and never on top of a head that may hold it
    expect(x.seen).toEqual([now])
    expect(x.discards).toHaveLength(1)
    expect(x.discards[0]).toMatchObject({
      reason: "expired",
      optimisticState: { items: ["A1"] },
      syncedState: { items: now },
      transactions: [{ id: a.id }],
    })
  })
}

it("hands over each tx with the view that had it when two heads in a row took txs out of the view", async () => {
  const { open, clock } = await setup(new MemoryLocalPersistence(), 1_000)
  const x = await open()
  const { append, sync } = x.connection
  const lost = async () => {
    throw new StateSyncLogError("unavailable")
  }
  // sent, and whether it got there is not known
  x.connection.append = lost
  const a1 = x.add("A1")
  await settle()
  x.connection.setOnline(false)
  const write = async (items: string[], commit: boolean) => {
    const peer = await open(true, false)
    for (const item of items) {
      peer.add(item)
      await peer.doc.whenSynced()
      if (commit) {
        await peer.doc.commit({ force: true })
        commit = false
      }
    }
    peer.doc.dispose()
  }
  await write(["Z0"], false)
  clock.now += 60_000
  // a head that forgets the author of Z0, and more log than one answer brings
  await write(["P1", "P2", "P3"], true)

  let calls = 0
  let a2: ReturnType<typeof x.add> | undefined
  x.connection.sync = async (args) => {
    if (++calls === 2) {
      // on the first head, with the first tx hidden: one more, and a second head
      expect(x.doc.getStatus().hiddenTxs).toBe(1)
      a2 = x.add("A2")
      await settle()
      clock.now += 60_000
      await write(["Q1"], true)
      x.connection.append = append
    }
    return sync({ ...args, limit: 1 })
  }
  x.connection.setOnline(true)
  await x.doc.whenSynced()
  await settle()

  expect(calls).toBeGreaterThan(1)
  const handed = new Map(
    x.discards.flatMap((info) =>
      info.transactions.map(({ id }) => [id, info.optimisticState?.items] as const)
    )
  )
  expect([...handed.keys()].sort()).toEqual([a1.id, a2?.id].sort())
  expect(handed.get(a1.id)?.filter((item) => item === "A1")).toEqual(["A1"])
  expect(handed.get(a2?.id as string)?.filter((item) => item === "A2")).toEqual(["A2"])
})

it("settles a tx the head covers when a later entry of the same answer breaks the validator", async () => {
  const { open, land, commitElsewhere } = await setup(new MemoryLocalPersistence())
  const editor = await open()
  await editor.doc.whenPersisted()
  editor.connection.setOnline(false)
  const a = editor.add("a")
  const b = editor.add("b")
  await editor.doc.whenPersisted()
  editor.doc.dispose()
  const x = await open(false, true, (state) => {
    if (state.items.includes("boom")) throw new Error("a bug in the validator")
  })
  // both got to the store, a head covers the first one only, and an entry after the second
  // one breaks the validator of this client
  await land(a.id, "a")
  await commitElsewhere()
  await land(b.id, "b")
  await land("z:1", "boom")

  x.connection.setOnline(true)
  await expect.poll(() => x.doc.getStatus().stopped?.reason).toBe("validatorFault")
  await settle()
  // the entry of the second one was read: it says the first one is behind it
  expect(x.doc.getStatus()).toMatchObject({ pendingTxs: 0, hiddenTxs: 0 })
  x.doc.dispose()
})
