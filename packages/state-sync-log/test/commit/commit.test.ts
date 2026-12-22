import { describe, expect, it } from "vitest"
import {
  draft,
  failValidation,
  type StateSyncLogConnection,
  type StateSyncLogDoc,
  type StateSyncLogDocOptions,
  StateSyncLogError,
  type StateSyncLogFault,
  update,
} from "../../src/index"
import {
  createTestStore,
  flakyConnection,
  type LoadOptions,
  loadDoc,
  readOnlyWhile,
  settle,
  writeHistoryOf,
} from "../utils"

type State = { items: { id: number; text: string }[]; note?: string }

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

async function setup(initialState: State = { items: [] }) {
  const { store, clock } = createTestStore()
  const storeDoc = await store.createDoc({ initialState })
  const open = async (options: Partial<LoadOptions<State>> = {}) => {
    const connection = flakyConnection(storeDoc)
    const puts: string[] = []
    const counted: StateSyncLogConnection = {
      ...connection,
      putBlobs: (args) => {
        for (const { key } of args.blobs) puts.push(key)
        return connection.putBlobs(args)
      },
    }
    const doc = await loadDoc<State>({
      connection: counted,
      autoCommit: false,
      ...options,
    } as StateSyncLogDocOptions<State>)
    return { doc, connection, puts }
  }
  return { store, storeDoc, clock, open }
}

let nextId = 0
const add = (doc: StateSyncLogDoc<State>, text = "x") =>
  update(() => {
    draft(doc).items.push({ id: nextId++, text })
  })

describe("commits", () => {
  it("commit() registers a head through the tip and leaves the log empty", async () => {
    const { open, storeDoc } = await setup()
    const { doc: a } = await open()
    const { doc: b } = await open()
    add(a)
    add(a)
    add(b)
    await a.commit()

    const committed = await storeDoc.readCommittedState()
    expect(committed).toMatchObject({ uncommittedEntries: 0, lastIndex: 3, headVersion: 2 })
    expect(committed.state).toStrictEqual(a.getState())
    expect(a.getStatus().uncommittedEntries).toBe(0)
    await settle()
    expect(b.getStatus().uncommittedEntries).toBe(0)
    expect(b.getState()).toStrictEqual(a.getState())

    // a new client opens it with nothing to replay
    const { doc: c } = await open()
    expect(c.getState()).toStrictEqual(a.getState())
    expect(c.getStatus().uncommittedEntries).toBe(0)

    // and everyone goes on from there
    add(c)
    await c.whenSynced()
    expect(a.getState().items.length).toBe(4)
    expect(b.getState()).toStrictEqual(a.getState())
  })

  it("commit() with nothing to commit resolves, and fails when it cannot commit", async () => {
    const { open, storeDoc } = await setup()
    const { doc, connection } = await open()
    await doc.commit()
    expect((await storeDoc.readCommittedState()).headVersion).toBe(1)

    // offline, the commit that must happen now fails; the other one waits for the network
    connection.setOnline(false)
    add(doc)
    await expect(doc.commit({ force: true })).rejects.toMatchObject({ code: "unavailable" })
    let committed = false
    const waiting = doc.commit().then(() => {
      committed = true
    })
    await settle()
    expect(committed).toBe(false)
    connection.setOnline(true)
    await waiting
    expect((await storeDoc.readCommittedState()).headVersion).toBe(2)

    const reader = await loadDoc<State>({
      connection: storeDoc.createConnection(),
      readOnly: true,
    })
    await expect(reader.commit()).rejects.toMatchObject({ code: "unauthorized" })
  })

  it("lets a client that was behind a commit start again from the head", async () => {
    const { open } = await setup()
    const { doc: a } = await open()
    const { doc: b, connection } = await open()
    const changes: (readonly unknown[] | null)[] = []
    b.subscribe((_state, change) => changes.push(change.getAppliedOps()))

    connection.setOnline(false)
    add(b, "from b")
    for (let i = 0; i < 5; i++) add(a)
    await a.commit()

    connection.setOnline(true)
    await b.whenSynced()
    expect(changes).toContainEqual(null)
    expect(b.getState().items.length).toBe(6)
    expect(b.getState()).toStrictEqual(a.getState())
    expect(b.getSyncedState()).toBe(b.getState())
  })

  it("drops a pending tx that a head covers, without an individual outcome", async () => {
    const { open } = await setup()
    const { doc: a } = await open()
    const rejected: unknown[] = []
    const { doc: b, connection } = await open({
      whileLoading: (doc) => doc.subscribeTxRejected((event) => rejected.push(event)),
    })

    connection.loseNextAppendAnswer()
    const txId = add(b, "landed")!
    await settle()
    connection.setOnline(false)
    expect(b.getStatus().pendingTxs).toBe(1)
    await a.commit()

    connection.setOnline(true)
    await b.whenSynced()
    // the entries that said what became of it are gone
    expect(await txId.whenDecided()).toEqual({ kind: "unknown" })
    expect(b.getState().items.map((item) => item.text)).toEqual(["landed"])
    expect(b.getStatus()).toMatchObject({ pendingTxs: 0, uncommittedEntries: 0 })
    expect(rejected).toEqual([])
  })

  it("survives two clients committing at once", async () => {
    const { open, storeDoc } = await setup()
    const { doc: a } = await open()
    const { doc: b } = await open()
    add(a)
    add(b)
    await Promise.all([a.whenSynced(), b.whenSynced()])
    await Promise.all([a.commit(), b.commit()])
    const committed = await storeDoc.readCommittedState()
    expect(committed.lastIndex - committed.uncommittedEntries).toBe(2)
    expect(committed.state).toStrictEqual(a.getState())
    expect(b.getState()).toStrictEqual(a.getState())
    add(a)
    await a.commit()
    expect((await storeDoc.readCommittedState()).state).toStrictEqual(b.getState())
  })

  it("makes at most two commits out of many asked for while one is in course", async () => {
    const { storeDoc } = await setup()
    const connection = storeDoc.createConnection()
    let commits = 0
    let release = () => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const doc = await loadDoc<State>({
      connection: {
        ...connection,
        commit: async (args) => {
          commits++
          await held
          return connection.commit(args)
        },
      },
      autoCommit: false,
    })
    add(doc)
    const first = doc.commit()
    await settle()
    expect(commits).toBe(1)

    // nine more while the first one has not finished, each after one more edit
    const rest: Promise<void>[] = []
    for (let i = 0; i < 9; i++) {
      add(doc)
      rest.push(doc.commit())
      await settle()
    }
    expect(commits).toBe(1)

    release()
    await Promise.all([first, ...rest])
    // the second one took what there was when its turn came, so it covers the other eight
    expect(commits).toBe(2)
    expect(await storeDoc.readCommittedState()).toMatchObject({
      lastIndex: 10,
      uncommittedEntries: 0,
    })
    expect(doc.getStatus().uncommittedEntries).toBe(0)
  })

  it("uploads only what changed and lets the rest expire", async () => {
    const big = { items: Array.from({ length: 3000 }, (_, id) => ({ id, text: "y".repeat(200) })) }
    const { open, storeDoc, clock } = await setup(big)
    const { doc, puts } = await open()
    const { doc: other, puts: otherPuts } = await open()

    update(() => {
      draft(doc).items[1500].text = "changed"
    })
    await doc.commit()
    expect(puts.length).toBeGreaterThan(0)
    expect(puts.length).toBeLessThan(8)

    // a client that did not commit holds the head too, and uploads as little
    await settle()
    update(() => {
      draft(other).items[10].text = "changed too"
    })
    await other.commit()
    expect(otherPuts.length).toBeLessThan(8)

    // dropped chunks are gone after the grace period, and the document still reads whole
    clock.now += 11 * 60 * 1000
    update(() => {
      draft(doc).note = "later"
    })
    await doc.commit()
    const committed = await storeDoc.readCommittedState()
    expect(committed.state).toStrictEqual(doc.getState())
    const { doc: fresh } = await open()
    expect(fresh.getState()).toStrictEqual(doc.getState())
  })

  it("commits on the stride when the log reaches the entry count", async () => {
    const { open, storeDoc } = await setup()
    const faults: StateSyncLogFault[] = []
    const autoCommit = { maxEntries: 70, idleMs: 60_000, turnDelayMs: { min: 0, max: 0 } }
    const { doc: a, puts: aPuts } = await open({ autoCommit })
    const { doc: b, puts: bPuts } = await open({
      autoCommit: { ...autoCommit, turnDelayMs: { min: 50, max: 50 } },
      whileLoading: (doc) => doc.subscribeFault((fault) => faults.push(fault)),
    })
    for (let i = 0; i < 70; i++) add(a)
    await a.whenSynced()
    await sleep(100)

    expect(await storeDoc.readCommittedState()).toMatchObject({
      uncommittedEntries: 6,
      lastIndex: 70,
    })
    expect(a.getStatus().uncommittedEntries).toBe(6)
    expect(b.getStatus().uncommittedEntries).toBe(6)
    // the author of the entry at `through` committed; the other one saw it and uploaded nothing
    expect(aPuts.length).toBeGreaterThan(0)
    expect(bPuts.length).toBe(0)
    expect(faults).toEqual([])
    expect(b.getState()).toStrictEqual(a.getState())
  })

  it("lets another client commit when the author of the last entry has left", async () => {
    const { open, storeDoc } = await setup()
    const autoCommit = { maxEntries: 5, idleMs: 60_000, turnDelayMs: { min: 10, max: 20 } }
    const { doc: a } = await open()
    const { doc: b } = await open({ autoCommit })
    for (let i = 0; i < 5; i++) add(a)
    await a.whenSynced()
    a.dispose()
    await sleep(80)
    expect(await storeDoc.readCommittedState()).toMatchObject({
      uncommittedEntries: 0,
      lastIndex: 5,
    })
    expect(b.getStatus().uncommittedEntries).toBe(0)
  })

  it("commits through the tip once nobody has written for a while", async () => {
    const { open, storeDoc } = await setup()
    const { doc } = await open({
      autoCommit: { idleMs: 30, turnDelayMs: { min: 0, max: 0 } },
    })
    add(doc)
    add(doc)
    await doc.whenSynced()
    expect(await storeDoc.readCommittedState()).toMatchObject({
      lastIndex: 2,
      uncommittedEntries: 2,
    })
    await sleep(100)
    const committed = await storeDoc.readCommittedState()
    expect(committed).toMatchObject({ uncommittedEntries: 0, lastIndex: 2 })
    expect(committed.state).toStrictEqual(doc.getState())
  })

  it("commits at once when leaving, without waiting for pending txs", async () => {
    const { open, storeDoc } = await setup()
    const { doc } = await open()
    add(doc)
    await doc.whenSynced()
    add(doc)
    await doc.commit({ force: true })
    const { lastIndex, uncommittedEntries } = await storeDoc.readCommittedState()
    expect(lastIndex - uncommittedEntries).toBeGreaterThanOrEqual(1)
  })

  it("reports a head that disagrees with its own replay, and adopts it", async () => {
    const { open } = await setup()
    const faults: StateSyncLogFault[] = []
    const { doc: a } = await open()
    // b rejects what everyone else accepts
    const { doc: b } = await open({
      validate: (state) => {
        if (state.items.length > 1) failValidation()
      },
      whileLoading: (doc) => doc.subscribeFault((fault) => faults.push(fault)),
    })
    add(a)
    add(a)
    await a.whenSynced()
    await settle()
    expect(b.getState().items.length).toBe(1)

    await a.commit()
    await settle()
    expect(faults).toEqual([{ kind: "divergence", through: 2 }])
    expect(b.getState()).toStrictEqual(a.getState())
  })

  it("reports a head that disagrees with its replay also when it missed the heads before it", async () => {
    const { open, storeDoc } = await setup()
    const faults: StateSyncLogFault[] = []
    const { doc: a } = await open()
    // c hears no entries: it stays where it is until it reads
    const inner = storeDoc.createConnection()
    const c = await loadDoc<State>({
      connection: {
        ...inner,
        subscribe: (listener) =>
          inner.subscribe((push) => {
            if (push.kind !== "entries") listener(push)
          }),
      },
      autoCommit: false,
    })
    // b rejects what everyone else accepts
    const { doc: b, connection } = await open({
      validate: (state) => {
        if (state.items.length > 1) failValidation()
      },
      whileLoading: (doc) => doc.subscribeFault((fault) => faults.push(fault)),
    })
    add(c)
    add(a)
    await c.whenSynced()
    await a.whenSynced()
    await settle()
    add(a)
    await a.whenSynced()
    await settle()
    // b has read all three, and hears nothing of the two heads registered next
    connection.setOnline(false)
    await c.commit()
    await settle()
    expect(await storeDoc.readCommittedState()).toMatchObject({
      headVersion: 2,
      uncommittedEntries: 1,
    })
    await a.commit()
    expect(await storeDoc.readCommittedState()).toMatchObject({
      headVersion: 3,
      uncommittedEntries: 0,
    })

    connection.setOnline(true)
    await b.whenSynced()
    await settle()
    expect(faults).toEqual([{ kind: "divergence", through: 3 }])
    expect(b.getState()).toStrictEqual(a.getState())
  })

  it("becomes a reader when the server refuses its commit", async () => {
    const { storeDoc, open } = await setup()
    const inner = storeDoc.createConnection()
    let refused = false
    const refuse = () => {
      refused = true
      return Promise.reject(new StateSyncLogError("unauthorized"))
    }
    const doc = await loadDoc<State>({
      connection: {
        ...inner,
        commit: refuse,
        putBlobs: refuse,
        sync: readOnlyWhile(inner.sync, () => refused),
      },
      autoCommit: { maxEntries: 1, turnDelayMs: { min: 0, max: 0 } },
    })
    add(doc)
    await doc.whenSynced()
    await settle()
    expect(doc.getStatus()).toMatchObject({ readOnly: true, stopped: null })
    await expect(doc.commit()).rejects.toMatchObject({ code: "unauthorized" })
    const { doc: other } = await open()
    expect(other.getState()).toStrictEqual(doc.getState())
  })

  it("uploads again only the chunk that expired before the commit that keeps it", async () => {
    const { store, storeDoc, clock } = await setup()
    const inner = storeDoc.createConnection()
    let expire = true
    const puts: string[] = []
    const doc = await loadDoc<State>({
      autoCommit: false,
      connection: {
        ...inner,
        putBlobs: (args) => {
          for (const { key } of args.blobs) puts.push(key)
          return inner.putBlobs(args)
        },
        commit: async (args) => {
          if (expire) {
            expire = false
            // the upload took longer than the store keeps it, and only the first chunk was not
            // renewed in time
            clock.now += store.blobGraceMs + 1
            await inner.touchBlobs({ ...(await writeHistoryOf(storeDoc)), keys: puts.slice(1) })
            await store.sweepBlobs(clock.now)
          }
          return inner.commit(args)
        },
      },
    })
    for (let i = 0; i < 50; i++) add(doc, "y".repeat(100))
    await doc.commit()
    expect((await storeDoc.readCommittedState()).state).toStrictEqual(doc.getState())
    const sent = new Set(puts).size
    expect(sent).toBeGreaterThan(1)
    expect(puts).toEqual([...puts.slice(0, sent), puts[0]])
  })

  it("keeps identical state whether a client replayed the log or started from a head", async () => {
    const { open } = await setup()
    const { doc: a } = await open()
    const { doc: replayed } = await open()
    for (let round = 0; round < 6; round++) {
      for (let i = 0; i < 40; i++) add(a, `r${round}`)
      update(() => {
        draft(a).items.splice(0, 20)
      })
      await a.commit()
      const { doc: fresh } = await open()
      expect(fresh.getState()).toStrictEqual(a.getState())
    }
    await settle()
    expect(replayed.getState()).toStrictEqual(a.getState())
    expect(replayed.getStatus().uncommittedEntries).toBe(0)
  })
})
