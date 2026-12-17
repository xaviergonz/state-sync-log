import { describe, expect, it } from "vitest"
import {
  draft,
  type StateSyncLogDiscardInfo,
  type StateSyncLogDoc,
  type StateSyncLogError,
  StateSyncLogStore,
  type StateSyncLogTx,
  update,
} from "../../src/index"
import {
  appendArgs,
  backupOf,
  type FlakyConnection,
  flakyConnection,
  handTx,
  historyOf,
  loadDoc,
  MemoryLocalPersistence,
  recordHeard,
  restoreBackup,
  type StoreBackup,
  settle,
} from "../utils"

type State = { items: string[] }

type Session = {
  doc: StateSyncLogDoc<State>
  connection: FlakyConnection
  /** The faults, and the stop, its listeners heard. */
  heard: string[]
  discards: StateSyncLogDiscardInfo<State>[]
  options: OpenOptions
}

type OpenOptions = {
  persistence?: MemoryLocalPersistence
  online?: boolean
  version?: number
  onDiscard?: (info: StateSyncLogDiscardInfo<State>, doc: StateSyncLogDoc<State>) => unknown
}

const add = (doc: StateSyncLogDoc<State>, ...items: string[]) => {
  let last: StateSyncLogTx | null = null
  for (const item of items) {
    last = update(() => {
      draft(doc).items.push(item)
    })
  }
  return last as StateSyncLogTx
}

const itemsOf = (info: StateSyncLogDiscardInfo<State>) =>
  info.transactions.map(({ ops }) => ops.flatMap((op) => (op as { inserts: string[] }).inserts))

async function setup() {
  const store = new StateSyncLogStore()
  const storeDoc = await store.createDoc<State>({ initialState: { items: [] } })
  const sessions: Session[] = []
  const open = async (options: OpenOptions = {}): Promise<Session> => {
    const connection = flakyConnection(storeDoc)
    connection.setOnline(options.online ?? true)
    const heard: string[] = []
    const discards: StateSyncLogDiscardInfo<State>[] = []
    let loaded: StateSyncLogDoc<State> | null = null
    const doc = await loadDoc<State>({
      version: options.version,
      connection,
      autoCommit: false,
      ...(options.persistence ? { persistence: options.persistence } : null),
      beforeDiscardLocalChanges: (info) => {
        discards.push(info)
        options.onDiscard?.(info, loaded as StateSyncLogDoc<State>)
      },
      whileLoading: (loading) => {
        recordHeard(loading, heard)
        loading.subscribeStatus(({ stopped }) => {
          if (stopped !== null && !heard.includes(stopped.reason)) heard.push(stopped.reason)
        })
      },
    })
    loaded = doc
    const session = { doc, connection, heard, discards, options }
    sessions.push(session)
    return session
  }
  /** The servers stop, the backup goes back with a new generation, and the servers start. */
  const restore = async (backup: StoreBackup) => {
    for (const { connection } of sessions) connection.setOnline(false)
    await restoreBackup(store, backup)
  }
  /** The document found out, and stopped: what it shows stays as the user saw it. */
  const stopped = async (session: Session) => {
    await expect.poll(() => session.doc.getStatus().stopped?.reason).toBe("historyReplaced")
    await settle()
  }
  /** What an application does when it hears of it: it loads the document again. */
  const reload = async (session: Session): Promise<Session> => {
    session.doc.dispose()
    return open({ ...session.options, online: true })
  }
  return { store, storeDoc, docId: storeDoc.docId, open, restore, stopped, reload }
}

describe("a store restored from a backup", () => {
  for (const commitAfterBackup of [false, true]) {
    for (const commitBeforeBackup of [false, true]) {
      const name = `(commit before the backup: ${commitBeforeBackup}, after: ${commitAfterBackup})`
      it(`stops the clients that reconnect, which load again ${name}`, async () => {
        const { store, open, restore, stopped, reload } = await setup()
        const alice = await open()
        const bob = await open()
        add(alice.doc, "x1", "x2")
        await alice.doc.whenSynced()
        if (commitBeforeBackup) {
          await alice.doc.commit()
        }
        await settle()
        const backup = backupOf(store)

        const accepted = add(alice.doc, "x3", "x4")
        await alice.doc.whenSynced()
        if (commitAfterBackup) {
          await alice.doc.commit()
        }
        await settle()
        expect(bob.doc.getState().items).toEqual(["x1", "x2", "x3", "x4"])

        // the servers go down, come back with the backup, and the clients reconnect
        alice.connection.setOnline(false)
        const unsent = add(alice.doc, "offline")
        await restore(backup)
        alice.connection.setOnline(true)
        bob.connection.setOnline(true)
        await stopped(alice)
        await stopped(bob)

        // a document is of one history: it shows what the user was seeing, and takes no more
        const seen = ["x1", "x2", "x3", "x4", "offline"]
        expect(alice.doc.getState().items).toEqual(seen)
        expect(bob.doc.getState().items).toEqual(["x1", "x2", "x3", "x4"])
        expect(alice.doc.getStatus().pendingTxs).toBe(0)
        expect(() => add(alice.doc, "late")).toThrow()
        expect(alice.heard).toEqual(["historyReplaced"])
        expect(bob.heard).toEqual(["historyReplaced"])
        expect(unsent.decision).toEqual({ kind: "rejected", reason: "discarded" })
        expect(accepted.decision?.kind).toBe("accepted")

        // who had edits that were never sent is handed them, once, with what it was seeing
        expect(bob.discards).toEqual([])
        expect(alice.discards).toHaveLength(1)
        expect(alice.discards[0].reason).toBe("historyReplaced")
        expect(alice.discards[0].optimisticState?.items).toEqual(seen)
        expect(alice.discards[0].syncedState).toBeNull()
        expect(itemsOf(alice.discards[0])).toEqual([["offline"]])

        // loaded again, everybody is at what the store has: what was not sent is not sent to it
        const alice2 = await reload(alice)
        const bob2 = await reload(bob)
        const carol = await open()
        const expected = ["x1", "x2"]
        expect(carol.doc.getState().items).toEqual(expected)
        expect(alice2.doc.getState().items).toEqual(expected)
        expect(bob2.doc.getState().items).toEqual(expected)

        // and it all goes on
        add(carol.doc, "y")
        add(alice2.doc, "z")
        add(bob2.doc, "w")
        await Promise.all([alice2.doc.whenSynced(), bob2.doc.whenSynced(), carol.doc.whenSynced()])
        await settle()
        expect(alice2.doc.getState()).toEqual(carol.doc.getState())
        expect(bob2.doc.getState()).toEqual(carol.doc.getState())
        expect(carol.doc.getState().items).toHaveLength(5)
        await carol.doc.commit()
        await settle()
        expect([...alice2.heard, ...bob2.heard]).toEqual([])
        expect([...alice2.discards, ...bob2.discards]).toEqual([])
        expect(alice.discards).toHaveLength(1)
      })
    }
  }

  it("is noticed when the new history has grown past where the client was", async () => {
    const { store, open, restore, stopped, reload } = await setup()
    const alice = await open()
    add(alice.doc, "x1", "x2")
    await alice.doc.whenSynced()
    const backup = backupOf(store)
    add(alice.doc, "x3")
    await alice.doc.whenSynced()

    await restore(backup)
    const carol = await open()
    add(carol.doc, "y1", "y2", "y3")
    await carol.doc.whenSynced()
    await carol.doc.commit()
    add(carol.doc, "y4")
    await carol.doc.whenSynced()

    alice.connection.setOnline(true)
    await stopped(alice)
    expect(alice.doc.getState().items).toEqual(["x1", "x2", "x3"])
    expect(alice.heard).toEqual(["historyReplaced"])
    expect(alice.discards).toEqual([])
    expect((await reload(alice)).doc.getState()).toEqual(carol.doc.getState())
  })

  it("is told once to a listener that asks for the log to be read again on hearing it", async () => {
    const { store, open, restore, stopped } = await setup()
    const alice = await open()
    add(alice.doc, "x1", "x2")
    await alice.doc.whenSynced()
    const backup = backupOf(store)
    alice.connection.setOnline(false)
    add(alice.doc, "offline")

    await restore(backup)
    alice.doc.subscribeStatus(({ stopped }) => {
      if (stopped?.reason === "historyReplaced") {
        alice.doc.resync()
      }
    })
    alice.connection.setOnline(true)
    await stopped(alice)
    expect(alice.heard).toEqual(["historyReplaced"])
    expect(alice.discards.map(itemsOf)).toEqual([[["offline"]]])
  })

  it("hands over its edits when a listener disposes of it on hearing of it", async () => {
    const { store, open, restore } = await setup()
    const alice = await open()
    add(alice.doc, "x1")
    await alice.doc.whenSynced()
    const backup = backupOf(store)
    alice.connection.setOnline(false)
    const tx = add(alice.doc, "offline")

    await restore(backup)
    alice.doc.subscribeStatus((status) => {
      if (status.stopped !== null) {
        alice.doc.dispose()
      }
    })
    alice.connection.setOnline(true)
    await expect(tx.whenDecided()).resolves.toEqual({ kind: "rejected", reason: "discarded" })
    await settle()
    expect(alice.doc.getStatus().stopped?.reason).toBe("historyReplaced")
    expect(alice.discards.map((info) => [info.reason, itemsOf(info)])).toEqual([
      ["historyReplaced", [["offline"]]],
    ])
  })

  it("is noticed when the same entry ends the old history and the new one", async () => {
    // the head, the number of entries and the last entry are the same in both: only the
    // generation tells them apart
    const { store, storeDoc, open, restore, stopped, reload } = await setup()
    const backup = backupOf(store)
    const old = await open()
    const write = storeDoc.createConnection()
    const edit = (client: string, item: string) =>
      handTx({
        client,
        seq: 1,
        ver: 1,
        ops: [{ kind: "set", path: [], key: "items", value: [item] }],
      })
    const retry = handTx({
      client: "B",
      seq: 1,
      ver: 1,
      ops: [{ kind: "splice", path: ["items"], index: 0, deleteCount: 0, inserts: ["b"] }],
    })
    await write.append(await appendArgs(store, [edit("A", "before the restore")]))
    await write.append(await appendArgs(store, [retry]))
    await settle()
    expect(old.doc.getState().items).toEqual(["b", "before the restore"])

    await restore(backup)
    await write.append(await appendArgs(store, [edit("C", "after the restore")]))
    await write.append(await appendArgs(store, [retry]))
    old.connection.setOnline(true)
    await stopped(old)
    expect(old.doc.getState().items).toEqual(["b", "before the restore"])
    expect(old.heard).toEqual(["historyReplaced"])

    const again = await reload(old)
    const fresh = await open()
    expect(fresh.doc.getState().items).toEqual(["b", "after the restore"])
    expect(again.doc.getState()).toEqual(fresh.doc.getState())
    await again.doc.commit()
    const committed = await storeDoc.readCommittedState()
    expect(committed.uncommittedEntries).toBe(0)
    expect(committed.state).toEqual(fresh.doc.getState())
  })

  it("is noticed by a client that loads from its local copy", async () => {
    const { store, docId, open, restore, stopped } = await setup()
    const persistence = new MemoryLocalPersistence()
    const first = await open({ persistence })
    add(first.doc, "x1", "x2")
    await first.doc.whenSynced()
    const backup = backupOf(store)
    add(first.doc, "x3")
    await first.doc.whenSynced()
    first.connection.setOnline(false)
    add(first.doc, "offline")
    await first.doc.whenPersisted()
    first.doc.dispose()
    expect(persistence.histories(docId)).toHaveLength(1)

    // the load shows what the local copy has, and the store then says it is of another history
    await restore(backup)
    const second = await open({ persistence })
    expect(second.doc.getState().items).toEqual(["x1", "x2", "x3", "offline"])
    await stopped(second)
    expect(second.doc.getState().items).toEqual(["x1", "x2", "x3", "offline"])
    expect(second.heard).toEqual(["historyReplaced"])
    expect(second.discards).toHaveLength(1)
    expect(second.discards[0].optimisticState?.items).toEqual(["x1", "x2", "x3", "offline"])
    expect(itemsOf(second.discards[0])).toEqual([["offline"]])
    // nothing of the old generation is left: the next load is of the store
    expect(persistence.histories(docId)).toEqual([])
    second.doc.dispose()

    for (const online of [true, false, true]) {
      const third = await open({ persistence, online })
      expect(third.doc.getState().items).toEqual(["x1", "x2"])
      await settle()
      expect(third.heard).toEqual([])
      expect(third.discards).toEqual([])
      await third.doc.whenPersisted()
      third.doc.dispose()
      expect(persistence.histories(docId)).toEqual([await historyOf(store.doc(docId))])
    }
  })

  it("a load that is started on hearing of it reads the local copy after it was cleaned", async () => {
    const { store, open, restore } = await setup()
    const persistence = new MemoryLocalPersistence()
    const first = await open({ persistence })
    add(first.doc, "x1")
    await first.doc.whenSynced()
    const backup = backupOf(store)
    add(first.doc, "x2")
    await first.doc.whenSynced()
    await first.doc.whenPersisted()

    await restore(backup)
    let again: Promise<Session> | null = null
    first.doc.subscribeStatus((status) => {
      if (status.stopped?.reason === "historyReplaced" && again === null) {
        first.doc.dispose()
        again = open({ persistence })
      }
    })
    first.connection.setOnline(true)
    await expect.poll(() => again).not.toBeNull()
    const second = await (again as unknown as Promise<Session>)
    // not from the copy of the old history: it would stop again
    expect(second.doc.getState().items).toEqual(["x1"])
    await second.doc.whenSynced()
    await settle()
    expect(second.doc.getStatus().stopped).toBeNull()
    expect(second.heard).toEqual([])
  })

  it("is not seen where there is none", async () => {
    const { open } = await setup()
    const persistence = new MemoryLocalPersistence()
    const alice = await open({ persistence })
    const bob = await open()
    add(alice.doc, "a")
    await alice.doc.whenSynced()
    for (const commit of [false, true, false]) {
      bob.connection.setOnline(false)
      add(alice.doc, "b", "c")
      await alice.doc.whenSynced()
      if (commit) {
        await alice.doc.commit()
      }
      add(bob.doc, "offline")
      bob.connection.setOnline(true)
      await bob.doc.whenSynced()
      await settle()
    }
    await alice.doc.whenPersisted()
    alice.doc.dispose()
    const again = await open({ persistence })
    await again.doc.whenSynced()
    expect(again.doc.getState()).toEqual(bob.doc.getState())
    expect(bob.doc.getState().items).toHaveLength(10)
    expect([...alice.heard, ...bob.heard, ...again.heard]).toEqual([])
    expect([...alice.discards, ...bob.discards, ...again.discards]).toEqual([])
  })

  it("is not noticed when the store is not given a new generation", async () => {
    // what the operator has to do and did not: the clients go on as if nothing had happened
    const { store, open } = await setup()
    const alice = await open()
    add(alice.doc, "x1")
    await alice.doc.whenSynced()
    const backup = backupOf(store)
    alice.connection.setOnline(false)
    await restoreBackup(store, backup, { reset: false })
    alice.connection.setOnline(true)
    add(alice.doc, "x2")
    await alice.doc.whenSynced()
    await settle()
    expect(alice.heard).toEqual([])
    expect((await open()).doc.getState().items).toEqual(["x1", "x2"])
  })

  it("does not leave waiting who waited for edits of the old history", async () => {
    const { store, open, restore, reload } = await setup()
    const alice = await open()
    add(alice.doc, "x1")
    await alice.doc.whenSynced()
    const backup = backupOf(store)
    alice.connection.setOnline(false)
    const tx = add(alice.doc, "offline")
    const decided = tx.whenDecided()
    const synced = alice.doc.whenSynced().then(
      () => "synced",
      (error) => (error as StateSyncLogError).code
    )

    await restore(backup)
    alice.connection.setOnline(true)
    await expect(decided).resolves.toEqual({ kind: "rejected", reason: "discarded" })
    expect(await synced).toBe("stopped")
    // and a commit of the document that is loaded again is one of the new history
    const again = await reload(alice)
    add(again.doc, "x2")
    await again.doc.commit()
    const fresh = await open()
    expect(fresh.doc.getState().items).toEqual(["x1", "x2"])
  })

  it("hands over its edits to a client that cannot read the new history", async () => {
    const { store, open, restore, stopped, reload } = await setup()
    const alice = await open()
    add(alice.doc, "x1")
    await alice.doc.whenSynced()
    const backup = backupOf(store)
    alice.connection.setOnline(false)
    add(alice.doc, "offline")

    await restore(backup)
    const newer = await open({ version: 2 })
    await newer.doc.whenSynced()
    alice.connection.setOnline(true)
    await stopped(alice)
    expect(alice.heard).toEqual(["historyReplaced"])
    expect(alice.discards).toHaveLength(1)
    expect(alice.discards[0]).toMatchObject({ reason: "historyReplaced", syncedState: null })
    expect(alice.discards[0].optimisticState?.items).toEqual(["x1", "offline"])
    expect(itemsOf(alice.discards[0])).toEqual([["offline"]])
    // the new history is one this code does not load
    const failed = await reload(alice).then(
      () => null,
      (error) => (error as StateSyncLogError).code
    )
    expect(failed).toBe("versionRequired")
  })

  it("hands over the edits left on disk under the old generation to code that cannot read the new history", async () => {
    const { store, docId, open, restore } = await setup()
    const persistence = new MemoryLocalPersistence()
    const first = await open({ persistence })
    add(first.doc, "x1")
    await first.doc.whenSynced()
    const backup = backupOf(store)
    first.connection.setOnline(false)
    add(first.doc, "offline")
    await first.doc.whenPersisted()
    first.doc.dispose()
    // the head on disk cannot be used: only the store can say what there is
    const records = persistence.docs.get(docId)!
    for (const key of [...records.keys()]) {
      if (key.startsWith("h/")) {
        records.delete(key)
      }
    }

    await restore(backup)
    const newer = await open({ version: 2 })
    await newer.doc.whenSynced()
    const discards: StateSyncLogDiscardInfo<State>[] = []
    const failed = await open({ persistence, onDiscard: (info) => discards.push(info) }).then(
      () => null,
      (error) => (error as StateSyncLogError).code
    )
    expect(failed).toBe("versionRequired")
    expect(discards).toHaveLength(1)
    expect(discards[0]).toMatchObject({
      reason: "historyReplaced",
      optimisticState: null,
      syncedState: null,
    })
    expect(itemsOf(discards[0])).toEqual([["offline"]])
  })

  it("hands over the edits left on disk under the old generation, without a state to show them on", async () => {
    const { store, docId, open, restore } = await setup()
    const persistence = new MemoryLocalPersistence()
    const first = await open({ persistence })
    add(first.doc, "x1")
    await first.doc.whenSynced()
    const backup = backupOf(store)
    first.connection.setOnline(false)
    add(first.doc, "offline")
    await first.doc.whenPersisted()
    first.doc.dispose()
    // the head on disk cannot be used: only the store can say what there is
    const records = persistence.docs.get(docId)!
    for (const key of [...records.keys()]) {
      if (key.startsWith("h/")) {
        records.delete(key)
      }
    }

    // this session was never on the old history: it goes on
    await restore(backup)
    const second = await open({ persistence })
    await second.doc.whenSynced()
    await settle()
    expect(second.doc.getStatus().stopped).toBeNull()
    expect(second.heard).toEqual([])
    expect(second.doc.getState().items).toEqual(["x1"])
    expect(second.doc.getStatus().pendingTxs).toBe(0)
    expect(second.discards).toHaveLength(1)
    expect(second.discards[0]).toMatchObject({ reason: "historyReplaced", optimisticState: null })
    expect(second.discards[0].syncedState?.items).toEqual(["x1"])
    expect(itemsOf(second.discards[0])).toEqual([["offline"]])
    await second.doc.whenPersisted()
    expect(persistence.histories(docId)).toEqual([await historyOf(store.doc(docId))])
  })

  it("hands over the edits left on disk under the old generation before the load resolves", async () => {
    const { store, docId, open, restore } = await setup()
    const persistence = new MemoryLocalPersistence()
    const first = await open({ persistence })
    add(first.doc, "x1")
    await first.doc.whenSynced()
    const backup = backupOf(store)
    first.connection.setOnline(false)
    add(first.doc, "offline")
    await first.doc.whenPersisted()
    first.doc.dispose()
    // the head on disk cannot be used: the load waits for the store
    const records = persistence.docs.get(docId)!
    for (const key of [...records.keys()]) {
      if (key.startsWith("h/")) {
        records.delete(key)
      }
    }

    await restore(backup)
    // the disk is slow to answer
    let release = () => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const write = persistence.write.bind(persistence)
    persistence.write = async (...args) => {
      await held
      return write(...args)
    }
    const events: string[] = []
    const loading = open({
      persistence,
      onDiscard: (info) => {
        events.push(`hook ${itemsOf(info)}`)
      },
    }).then((session) => {
      events.push("loaded")
      return session
    })
    await settle()
    release()
    const second = await loading
    await second.doc.whenSynced()
    expect(events).toEqual(["hook offline", "loaded"])
    await second.doc.whenPersisted()
    expect(persistence.histories(docId)).toEqual([await historyOf(store.doc(docId))])
  })

  it("keeps what another tab has written under the new generation, which is sent by who loads next", async () => {
    const { store, docId, open, restore, stopped, reload } = await setup()
    const persistence = new MemoryLocalPersistence()
    const a = await open({ persistence })
    const b = await open({ persistence })
    add(a.doc, "x1")
    await a.doc.whenSynced()
    await settle()
    const backup = backupOf(store)
    a.connection.setOnline(false)
    add(a.doc, "a-old")
    await a.doc.whenPersisted()

    // tab B finds out first: it is handed what A left on disk, loads again, and leaves an edit
    // unsent under the new generation
    await restore(backup)
    b.connection.setOnline(true)
    await stopped(b)
    expect(b.discards.map(itemsOf)).toEqual([[["a-old"]]])
    const b2 = await reload(b)
    await b2.doc.whenSynced()
    b2.connection.setOnline(false)
    add(b2.doc, "b-new")
    await b2.doc.whenPersisted()
    b2.doc.dispose()

    // tab A finds out later: it drops nothing of the new generation
    a.connection.setOnline(true)
    await stopped(a)
    // handed over again by the session that had it: accepted
    expect(a.discards.map(itemsOf)).toEqual([[["a-old"]]])
    expect(persistence.histories(docId)).toEqual([await historyOf(store.doc(docId))])

    // and loaded again it takes what B left
    const a2 = await reload(a)
    await a2.doc.whenSynced()
    await settle()
    expect(a2.doc.getState().items).toEqual(["x1", "b-new"])
    expect(a2.doc.getStatus().pendingTxs).toBe(0)
    expect(a2.discards).toEqual([])
    expect((await open()).doc.getState().items).toEqual(["x1", "b-new"])
    await a2.doc.whenPersisted()
    a2.doc.dispose()
    const offline = await open({ persistence, online: false })
    expect(offline.doc.getState().items).toEqual(["x1", "b-new"])
  })

  it("does not delete what a delayed answer finds of a generation that came later", async () => {
    // two restores in a row: a tab that hears of the first when the second is already on disk
    const { store, docId, open, restore, stopped } = await setup()
    const persistence = new MemoryLocalPersistence()
    const a = await open({ persistence })
    add(a.doc, "x1")
    await a.doc.whenSynced()
    await a.doc.whenPersisted()
    const backup = backupOf(store)

    await restore(backup)
    // what a tab on a generation this one knows nothing of has left
    const later = "generation-that-came-later/its-incarnation"
    const records = persistence.docs.get(docId)!
    for (const [key, bytes] of [...records]) {
      if (key.startsWith("h/")) {
        records.set(key.replace(persistence.histories(docId)[0], later), bytes)
      }
    }
    a.connection.setOnline(true)
    await stopped(a)
    expect(persistence.histories(docId)).toEqual([later])
  })

  it("stops from an old local copy and sends, loaded again, what is on disk under the new generation", async () => {
    const { store, docId, open, restore, stopped, reload } = await setup()
    const persistence = new MemoryLocalPersistence()
    const a = await open({ persistence })
    add(a.doc, "x1")
    await a.doc.whenSynced()
    const backup = backupOf(store)
    add(a.doc, "x2")
    await a.doc.whenSynced()
    await a.doc.whenPersisted()
    a.doc.dispose()
    const old = [...persistence.docs.get(docId)!].filter(([key]) => !key.startsWith("o/"))

    await restore(backup)
    const stale = await open({ persistence })
    await stopped(stale)
    const b = await reload(stale)
    await b.doc.whenSynced()
    b.connection.setOnline(false)
    add(b.doc, "b-new")
    await b.doc.whenPersisted()
    b.doc.dispose()
    // a tab that was still on the old generation wrote its copy last
    const records = persistence.docs.get(docId)!
    for (const key of [...records.keys()]) {
      if (!key.startsWith("o/")) {
        records.delete(key)
      }
    }
    for (const [key, bytes] of old) {
      records.set(key, bytes)
    }

    const c = await open({ persistence, online: false })
    expect(c.doc.getState().items).toEqual(["x1", "x2"])
    expect(c.doc.getStatus().pendingTxs).toBe(0)
    c.connection.setOnline(true)
    await stopped(c)
    expect(c.heard).toEqual(["historyReplaced"])
    expect(c.discards).toEqual([])
    expect(persistence.histories(docId)).toEqual([await historyOf(store.doc(docId))])

    const c2 = await reload(c)
    await c2.doc.whenSynced()
    await settle()
    expect(c2.doc.getState().items).toEqual(["x1", "b-new"])
    expect((await open()).doc.getState().items).toEqual(["x1", "b-new"])
  })

  it("does not delete what a backup brought back while the disk was slow to answer a deletion", async () => {
    const { store, storeDoc, docId, open, restore } = await setup()
    const persistence = new MemoryLocalPersistence()
    const a = await open({ persistence })
    add(a.doc, "x1")
    await a.doc.whenSynced()
    await a.doc.whenPersisted()
    const backup = backupOf(store)

    // the document is deleted, and the disk does not answer what this tab asks it to clean up
    let release = () => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const write = persistence.write.bind(persistence)
    let gated = true
    persistence.write = async (id, request) => {
      if (gated) {
        gated = false
        await held
      }
      return write(id, request)
    }
    await storeDoc.delete()
    await settle()
    expect(a.doc.getStatus().stopped?.reason).toBe("documentDeleted")
    expect(gated).toBe(false)

    // a backup brings the document back, and another tab works on it and leaves an edit unsent
    await restore(backup)
    const b = await open()
    await b.doc.whenSynced()
    b.doc.dispose()
    const c = await open({ persistence: new MemoryLocalPersistence() })
    await c.doc.whenSynced()
    c.connection.setOnline(false)
    add(c.doc, "b-unsent")
    await c.doc.whenPersisted()
    c.doc.dispose()
    const records = persistence.docs.get(docId)!
    for (const [key, bytes] of c.options.persistence!.docs.get(docId)!) {
      records.set(key, bytes)
    }

    release()
    await settle()
    expect(a.discards).toEqual([])
    expect(persistence.histories(docId)).toEqual([await historyOf(store.doc(docId))])
    const again = await open({ persistence, online: false })
    expect(again.doc.getState().items).toEqual(["x1", "b-unsent"])
    expect(again.doc.getStatus().pendingTxs).toBe(1)
  })

  it("does not delete what is written after a backup brings back a document that was deleted", async () => {
    const { store, storeDoc, docId, open, restore } = await setup()
    const persistence = new MemoryLocalPersistence()
    const a = await open({ persistence })
    add(a.doc, "x1")
    await a.doc.whenSynced()
    const backup = backupOf(store)
    a.connection.setOnline(false)
    add(a.doc, "offline")
    await a.doc.whenPersisted()

    // the document is deleted, this tab has cleaned up after it, and a backup brings it back
    await storeDoc.delete()
    a.connection.setOnline(true)
    await settle()
    expect(a.doc.getStatus().stopped?.reason).toBe("documentDeleted")
    expect(a.discards.map((info) => info.reason)).toEqual(["documentDeleted"])
    await restore(backup)
    const b = await open({ persistence })
    await b.doc.whenSynced()
    add(b.doc, "x2")
    await b.doc.whenSynced()
    await settle()
    b.connection.setOnline(false)
    add(b.doc, "b-unsent")
    await b.doc.whenPersisted()
    b.doc.dispose()

    await settle()
    expect(persistence.histories(docId)).toEqual([await historyOf(store.doc(docId))])
    const again = await open({ persistence, online: false })
    expect(again.doc.getState().items).toEqual(["x1", "x2", "b-unsent"])
    expect(again.doc.getStatus().pendingTxs).toBe(1)
  })
})

describe("a store restored from a backup taken before the document existed", () => {
  async function created() {
    const store = new StateSyncLogStore()
    const backup = backupOf(store)
    const storeDoc = await store.createDoc<State>({ initialState: { items: [] } })
    return { store, backup, storeDoc }
  }

  it("stops a client that has it open as a replaced history", async () => {
    const { store, backup, storeDoc } = await created()
    const connection = flakyConnection(storeDoc)
    const heard: string[] = []
    const discards: StateSyncLogDiscardInfo<State>[] = []
    const doc = await loadDoc<State>({
      connection,
      autoCommit: false,
      beforeDiscardLocalChanges: (info) => {
        discards.push(info)
      },
      whileLoading: (loading) => {
        recordHeard(loading, heard)
        loading.subscribeStatus(({ stopped }) => {
          if (stopped !== null && !heard.includes(stopped.reason)) heard.push(stopped.reason)
        })
      },
    })
    add(doc, "x1")
    await doc.whenSynced()
    connection.setOnline(false)
    add(doc, "offline")
    await restoreBackup(store, backup)
    connection.setOnline(true)
    await expect.poll(() => doc.getStatus().stopped?.reason).toBe("historyReplaced")
    await settle()
    expect(heard).toEqual(["historyReplaced"])
    expect(discards.map((info) => info.reason)).toEqual(["historyReplaced"])
    expect(itemsOf(discards[0])).toEqual([["offline"]])
  })

  it("hands over as a replaced history what a local copy without a head has", async () => {
    const { store, backup, storeDoc } = await created()
    const persistence = new MemoryLocalPersistence()
    const connection = flakyConnection(storeDoc)
    const first = await loadDoc<State>({
      connection,
      persistence,
      autoCommit: false,
    })
    add(first, "x1")
    await first.whenSynced()
    connection.setOnline(false)
    add(first, "offline")
    await first.whenPersisted()
    first.dispose()
    // the head on disk cannot be used: only the store can say what there is
    const records = persistence.docs.get(storeDoc.docId)!
    for (const key of [...records.keys()]) {
      if (key.startsWith("h/")) {
        records.delete(key)
      }
    }

    await restoreBackup(store, backup)
    connection.setOnline(true)
    const discards: StateSyncLogDiscardInfo<State>[] = []
    const failed = await loadDoc<State>({
      connection,
      persistence,
      autoCommit: false,
      beforeDiscardLocalChanges: (info) => {
        discards.push(info)
      },
    }).then(
      () => null,
      (error) => (error as StateSyncLogError).code
    )
    expect(failed).not.toBeNull()
    await settle()
    expect(discards.map((info) => info.reason)).toEqual(["historyReplaced"])
    expect(itemsOf(discards[0])).toEqual([["offline"]])
  })
})
