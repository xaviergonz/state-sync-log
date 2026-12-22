import { expect, it } from "vitest"
import { decodeDocSnapshot, encodeDocSnapshot } from "../../src/encoding/docSnapshot"
import {
  draft,
  StateSyncLogDoc,
  StateSyncLogError,
  StateSyncLogMemoryStoreStorage,
  StateSyncLogStore,
  update,
} from "../../src/index"
import {
  appendArgs,
  flakyConnection,
  handTx,
  loadDoc,
  MemoryLocalPersistence,
  readOnlyWhile,
  settle,
  storedHead,
} from "../utils"

const set = (key: string, value: number) => ({ kind: "set" as const, path: [], key, value })
const tx = (client: string, seq: number, ops: any[], ver = 1) => handTx({ client, seq, ops, ver })
const v2 = {
  version: 2,
  migrations: {
    2: (d: any) => {
      d.count = d.n
      delete d.n
    },
  },
}
const open = (sd: any, o: any = {}) =>
  loadDoc<any>({
    connection: sd.createConnection(),
    autoCommit: false,
    ...o,
  })

it("opens offline to the state it had, after a migrated commit and a late edit of the old shape", async () => {
  const sd = await new StateSyncLogStore({ now: () => 0 }).createDoc({ initialState: { n: 0 } })
  const p = new MemoryLocalPersistence()
  const a = await open(sd, { ...v2, persistence: p })
  await a.commit()
  await settle()
  await sd.createConnection().append(await appendArgs(sd, [tx("old", 1, [set("n", 4)])]))
  await settle()
  await a.whenPersisted()
  const live = a.getSyncedState()
  a.dispose()
  const c = flakyConnection(sd)
  c.setOnline(false)
  const b = await open(sd, { ...v2, persistence: p, connection: c })
  expect(b.getSyncedState()).toEqual(live)
})

it("commits what it holds now when a commit is retried after starting again from a head", async () => {
  const sd = await new StateSyncLogStore({ now: () => 0 }).createDoc({ initialState: { n: 0 } })
  const raw = sd.createConnection()
  await raw.append(await appendArgs(sd, [tx("o", 1, [set("n", 1)])]))
  const aC = sd.createConnection()
  const bC = sd.createConnection()
  const a = await open(sd, { ...v2, connection: aC })
  const b = await open(sd, { ...v2, connection: bC })
  await settle()
  // the document is of the new code from here on: an edit for b to commit
  await raw.append(await appendArgs(sd, [tx("o", 2, [set("count", 5)], 2)]))
  await settle()
  let br: any
  let ready: any
  const bReady = new Promise((r) => (ready = r))
  const bgate = new Promise((r) => (br = r))
  const bc = bC.commit
  bC.commit = async (args: any) => {
    ready()
    await bgate
    return bc(args)
  }
  const bp = b.commit()
  await bReady
  await raw.append(await appendArgs(sd, [tx("o", 3, [set("count", 6)], 2)]))
  let first = true
  const ac = aC.commit
  aC.commit = async (args: any) => {
    if (first) {
      first = false
      br()
      await bp
      await settle()
      throw new StateSyncLogError("missingBlob")
    }
    return ac(args)
  }
  await a.commit()
  await settle()
  const fresh = await open(sd, { ...v2 })
  expect(a.getSyncedState()).toEqual(fresh.getSyncedState())
  expect(b.getSyncedState()).toEqual(fresh.getSyncedState())
})

it("drops the local entries of a history that is gone", async () => {
  const st = new StateSyncLogMemoryStoreStorage() as any
  const sd = await new StateSyncLogStore({ storage: st, now: () => 100 }).createDoc({
    initialState: { n: 0 },
  })
  const raw = sd.createConnection()
  const backup = structuredClone(st.docs)
  const p = new MemoryLocalPersistence()
  const c = flakyConnection(sd)
  const a = await open(sd, { connection: c, persistence: p })
  await raw.append(await appendArgs(sd, [tx("x", 1, [set("n", 1)]), tx("x", 2, [set("n", 2)])]))
  await settle()
  c.setOnline(false)
  st.docs = structuredClone(backup)
  c.setOnline(true)
  // the store is behind where the client had read it to: what it holds is of another history
  await expect.poll(() => a.getStatus().stopped?.reason).toBe("historyReplaced")
  await a.whenPersisted()
  a.dispose()
  expect(p.keys(sd.docId).filter((key) => !key.startsWith("c/"))).toEqual([])
  const b = await open(sd, { persistence: p, connection: flakyConnection(sd) })
  expect(b.getSyncedState()).toEqual({ n: 0 })
})

it("does not load old code when newer code connects while it loads", async () => {
  const sd = await new StateSyncLogStore({ now: () => 0 }).createDoc({ initialState: { n: 0 } })
  const c = sd.createConnection()
  const getBlobs = c.getBlobs
  let other: StateSyncLogDoc<any> | undefined
  c.getBlobs = async (keys) => {
    other ??= await open(sd, { ...v2 })
    return getBlobs(keys)
  }
  await expect(open(sd, { connection: c, readOnly: true })).rejects.toMatchObject({
    code: "versionRequired",
  })
  other?.dispose()
})

it("refuses a snapshot with the end of the log missing", async () => {
  const sd = await new StateSyncLogStore({ now: () => 0 }).createDoc({ initialState: { n: 0 } })
  await sd.createConnection().append(await appendArgs(sd, [tx("x", 1, [set("n", 1)])]))
  const snapshot = decodeDocSnapshot(await sd.readSnapshot())
  expect(StateSyncLogDoc.readState({ snapshot: encodeDocSnapshot(snapshot) })).toEqual({ n: 1 })
  expect(() =>
    StateSyncLogDoc.readState({
      snapshot: encodeDocSnapshot({ ...snapshot, entries: [] }),
    })
  ).toThrow(expect.objectContaining({ code: "invalidValue" }))
})

it("leaves the outbox of another session alone when it is read-only", async () => {
  const sd = await new StateSyncLogStore({ now: () => 0 }).createDoc({ initialState: { n: 0 } })
  const p = new MemoryLocalPersistence()
  const c = flakyConnection(sd)
  const writer = await open(sd, { connection: c, persistence: p })
  c.setOnline(false)
  writer.emit([set("n", 2)])
  await writer.whenPersisted()
  writer.dispose()

  const reader = await open(sd, { persistence: p, readOnly: true })
  await settle()
  expect(reader.getStatus().pendingTxs).toBe(0)
  expect(reader.getState()).toEqual({ n: 0 })
  reader.dispose()

  // and a session that can write still sends it
  const again = await open(sd, { persistence: p })
  await again.whenSynced()
  expect(again.getSyncedState()).toEqual({ n: 2 })
})

it("rejects the load with what a migration threw on an entry of the log", async () => {
  const sd = await new StateSyncLogStore({ now: () => 0 }).createDoc({ initialState: { n: 0 } })
  await sd.createConnection().append(await appendArgs(sd, [tx("x", 1, [set("n", 1)])]))
  const boom = new Error("boom")
  const schema = {
    version: 2,
    migrations: {
      2: (d: any) => {
        if (d.n === 1) {
          throw boom
        }
      },
    },
  }
  await expect(open(sd, { ...schema })).rejects.toBe(boom)
})

it("remembers in a head a client whose id is __proto__", async () => {
  const sd = await new StateSyncLogStore({ now: () => 0 }).createDoc({ initialState: { n: 0 } })
  const raw = sd.createConnection()
  const a = await open(sd)
  await raw.append(await appendArgs(sd, [tx("__proto__", 1, [set("n", 1)])]))
  await settle()
  await a.commit()
  const b = await open(sd)
  // a gap: skipped by whoever knows the client is at 1
  await raw.append(await appendArgs(sd, [tx("__proto__", 3, [set("n", 3)])]))
  await settle()
  expect(a.getSyncedState()).toEqual({ n: 1 })
  expect(b.getSyncedState()).toEqual({ n: 1 })
})

it("does not register a commit after it has stopped", async () => {
  const sd = await new StateSyncLogStore({ now: () => 0 }).createDoc({ initialState: { n: 0 } })
  const c = sd.createConnection()
  const putBlobs = c.putBlobs
  let release = () => {}
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  c.putBlobs = async (blobs) => {
    await held
    return putBlobs(blobs)
  }
  const a = await open(sd, { ...v2, connection: c })
  const committing = a.commit().catch(() => {})
  await settle()
  // newer code that writes opens the document while that commit is on its way
  await sd.createConnection().sync({ version: 3, write: true, at: "head", clients: [], limit: 1 })
  await settle()
  expect(a.getStatus().stopped?.reason).toBe("versionRequired")
  release()
  await committing
  await settle()
  expect((await sd.readCommittedState()).version).toBe(1)
})

it("decides the entries of a push under the head they come after", async () => {
  const sd = await new StateSyncLogStore({ now: () => 0 }).createDoc({ initialState: { n: 0 } })
  const schema = {
    version: 2,
    migrations: {
      2: (d: any) => {
        if (d.n < 0) {
          throw new Error("never migrated by whoever reads from the head")
        }
        d.count = d.n
        delete d.n
      },
    },
  }
  const inner = sd.createConnection()
  // misses the pushes of new heads
  const deaf = {
    ...inner,
    subscribe: (listener: (push: any) => void) =>
      inner.subscribe((push) => {
        if (push.kind !== "head") {
          listener(push)
        }
      }),
  }
  const b = await open(sd, { ...schema, connection: deaf })
  const a = await open(sd, { ...schema })
  await a.commit()
  await settle()
  const raw = sd.createConnection()
  await raw.append(await appendArgs(sd, [tx("new", 1, [set("count", 8)], 2)]))
  await settle()
  await b.whenSynced()
  expect(a.getSyncedState()).toEqual({ count: 8 })
  expect(b.getStatus().stopped).toBe(null)
  expect(b.getSyncedState()).toEqual({ count: 8 })
})

it("takes a snapshot of the document as it was at its first look, version required included", async () => {
  const storage = new StateSyncLogMemoryStoreStorage()
  const sd = await new StateSyncLogStore({ storage, now: () => 0 }).createDoc({
    initialState: { n: 0 },
  })
  const getBlob = storage.getBlob.bind(storage)
  let once = false
  storage.getBlob = async (docId, key) => {
    if (!once) {
      once = true
      await sd.createConnection().append(await appendArgs(sd, [tx("late", 1, [set("n", 1)])]))
      await sd.setRequiredVersion(2)
    }
    return getBlob(docId, key)
  }
  // what lands while it is being read is of a later moment: neither the entry nor the version
  const snapshot = await sd.readSnapshot()
  expect(StateSyncLogDoc.readState({ snapshot })).toEqual({ n: 0 })
  // and the next one has both
  const next = await sd.readSnapshot()
  expect(() => StateSyncLogDoc.readState({ snapshot: next })).toThrow(
    expect.objectContaining({ code: "versionRequired" })
  )
  expect(StateSyncLogDoc.readState({ snapshot: next, version: 2 })).toEqual({
    n: 1,
  })
})

/** A connection whose permission to write and whose pushes the test controls. */
function controlled(sd: any) {
  const inner = sd.createConnection()
  const listeners = new Set<(push: any) => void>()
  const control = { canEdit: true, pushes: true, landThenRefuse: false }
  inner.subscribe((push: any) => {
    if (control.pushes) {
      for (const listener of [...listeners]) {
        listener(push)
      }
    }
  })
  const connection = {
    ...inner,
    sync: readOnlyWhile(inner.sync, () => !control.canEdit),
    async append(entries: Uint8Array[]) {
      if (control.landThenRefuse) {
        // the permission goes away right after this append got in, and its push is lost
        control.landThenRefuse = false
        control.pushes = false
        await inner.append(entries)
        control.pushes = true
        control.canEdit = false
      }
      if (!control.canEdit) {
        throw new StateSyncLogError("unauthorized")
      }
      return inner.append(entries)
    },
    subscribe(listener: (push: any) => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
  const push = (value: any) => {
    for (const listener of [...listeners]) {
      listener(value)
    }
  }
  return { connection, control, push }
}

it("does not report as discarded an edit that got in before the permission was taken away", async () => {
  const sd = await new StateSyncLogStore({ now: () => 0 }).createDoc({ initialState: { n: 0 } })
  const { connection, control } = controlled(sd)
  const discards: any[] = []
  const doc = await open(sd, {
    connection,
    beforeDiscardLocalChanges: (info: any) => void discards.push(info.transactions.length),
  })
  control.landThenRefuse = true
  update(() => {
    draft(doc).n = 1
  })
  await settle()
  expect(doc.getStatus()).toMatchObject({ readOnly: true, pendingTxs: 0 })
  expect(discards).toEqual([])
  expect(doc.getSyncedState()).toEqual({ n: 1 })
  const fresh = await open(sd)
  expect(fresh.getSyncedState()).toEqual({ n: 1 })
})

it("is not synced while it knows there is more to read", async () => {
  const sd = await new StateSyncLogStore({ now: () => 0 }).createDoc({ initialState: { n: 0 } })
  const { connection, control, push } = controlled(sd)
  let inHook: any
  let release: any
  const hookEntered = new Promise((resolve) => (inHook = resolve))
  const hookGate = new Promise((resolve) => (release = resolve))
  const doc = await open(sd, {
    connection,
    beforeDiscardLocalChanges: async () => {
      inHook()
      await hookGate
    },
  })
  control.canEdit = false
  update(() => {
    draft(doc).n = 1
  })
  await hookEntered
  // somebody else writes while the catch-up is in its last step, and only the hint arrives
  control.pushes = false
  await sd.createConnection().append(await appendArgs(sd, [tx("other", 1, [set("n", 2)])]))
  control.pushes = true
  push({ kind: "behind" })
  const synced = doc.whenSynced()
  release()
  await synced
  expect(doc.getSyncedState()).toEqual({ n: 2 })
})

it("refuses a document id that is not well-formed", async () => {
  const store = new StateSyncLogStore({ now: () => 0 })
  await expect(store.createDoc({ initialState: {}, docId: "a\uD800" })).rejects.toMatchObject({
    code: "invalidValue",
  })
  expect(() => store.doc("\uDC00")).toThrow(expect.objectContaining({ code: "invalidValue" }))
  await store.createDoc({ initialState: {}, docId: "a�😀" })
})

it("does not read a document written with another codec", async () => {
  const storage = new StateSyncLogMemoryStoreStorage()
  const sd = await new StateSyncLogStore({ storage, now: () => 0 }).createDoc({
    initialState: { n: 0 },
  })
  // the codec of a document is fixed when it is created: this one was created by another
  const stored = storage as unknown as { docs: Map<string, { codecId: string }> }
  stored.docs.get(sd.docId)!.codecId = "another-codec"
  await expect(open(sd)).rejects.toMatchObject({
    code: "versionRequired",
    requiredVersion: undefined,
  })
  const snapshot = await sd.readSnapshot()
  expect(() => StateSyncLogDoc.readState({ snapshot })).toThrow(
    expect.objectContaining({ code: "versionRequired" })
  )
})

it("takes off the disk an unsent edit once its entry is written there", async () => {
  const sd = await new StateSyncLogStore({ now: () => 0 }).createDoc({ initialState: { n: 0 } })
  const p = new MemoryLocalPersistence()
  const c = flakyConnection(sd)
  const a = await open(sd, { persistence: p, connection: c })
  await a.whenPersisted()
  // the edit gets in, and the session goes without knowing it
  c.loseNextAppendAnswer()
  update(() => {
    draft(a).n = 1
  })
  c.setOnline(false)
  await settle()
  await a.whenPersisted()
  a.dispose()
  const stored = () => p.data(sd.docId)!.outboxes.reduce((sum, o) => sum + o.txs.length, 0)
  expect(stored()).toBe(1)

  const reader = await open(sd, { persistence: p, readOnly: true })
  await settle()
  await reader.whenPersisted()
  reader.dispose()
  // the entry is on disk, by whoever read it: no session inherits the edit any more
  expect(stored()).toBe(0)

  const writer = await open(sd, { persistence: p })
  await writer.whenSynced()
  await writer.whenPersisted()
  expect(writer.getStatus().pendingTxs).toBe(0)
  expect(writer.getSyncedState()).toEqual({ n: 1 })
  expect(stored()).toBe(0)
})

it("does not send again an inherited edit that a head covers", async () => {
  const sd = await new StateSyncLogStore({ now: () => 0 }).createDoc({ initialState: { n: 0 } })
  const p = new MemoryLocalPersistence()
  const c = flakyConnection(sd)
  const a = await open(sd, { persistence: p, connection: c })
  await a.whenPersisted()
  // the edit gets in, and the session goes without knowing it
  c.loseNextAppendAnswer()
  update(() => {
    draft(a).n = 1
  })
  c.setOnline(false)
  await settle()
  await a.whenPersisted()
  a.dispose()
  const stored = () => p.data(sd.docId)!.outboxes.reduce((sum, o) => sum + o.txs.length, 0)
  expect(stored()).toBe(1)
  // somebody else commits it: its entry is not there to be read
  const other = await open(sd)
  update(() => {
    draft(other).m = 2
  })
  await other.commit()

  const appends: unknown[] = []
  const inner = sd.createConnection()
  const heir = await open(sd, {
    persistence: p,
    connection: {
      ...inner,
      append: (args: unknown) => {
        appends.push(args)
        return inner.append(args as any)
      },
    },
  })
  await heir.whenSynced()
  await heir.whenPersisted()
  // the store said it has that edit of that session, behind the head: nothing is sent
  expect(appends).toEqual([])
  expect(heir.getStatus().pendingTxs).toBe(0)
  expect(heir.getSyncedState()).toEqual({ n: 1, m: 2 })
  expect((await storedHead(sd))!.lastIndex).toBe(2)
  expect(stored()).toBe(0)
})

it("lets no edit of the old shape in once new code is committing the migrated state", async () => {
  const sd = await new StateSyncLogStore({ now: () => 0 }).createDoc({ initialState: { n: 0 } })
  const old = await open(sd)
  const bC = sd.createConnection()
  const b = await open(sd, { ...v2, connection: bC })
  let release: any
  let reached: any
  const atCommit = new Promise((resolve) => (reached = resolve))
  const gate = new Promise((resolve) => (release = resolve))
  const commit = bC.commit
  bC.commit = async (args: any) => {
    reached()
    await gate
    return commit(args)
  }
  const committed = b.commit()
  await atCommit
  // the old code writes while that commit is on its way: the store does not take it
  expect(old.getStatus().stopped?.reason).toBe("versionRequired")
  expect(() => update(() => void (draft(old).n = 1))).toThrow(
    expect.objectContaining({ code: "stopped" })
  )
  // nor from a connection of the old code that has not been told yet
  const late = sd.createConnection()
  await expect(
    late.append(await appendArgs(sd, [tx("late", 1, [set("n", 1)])], 1))
  ).rejects.toMatchObject({ code: "versionRequired" })
  release()
  await committed
  await settle()
  const fresh = await open(sd, { ...v2 })
  expect(fresh.getSyncedState()).toEqual({ count: 0 })
  expect(b.getSyncedState()).toEqual({ count: 0 })
  expect((await storedHead(sd))!.lastIndex).toBe(0)
})

it("leaves whole the local copy another tab wrote on a later head", async () => {
  const big = (letter: string) => letter.repeat(6000)
  const sd = await new StateSyncLogStore({ now: () => 0 }).createDoc({
    initialState: { a: big("x") },
  })
  const p = new MemoryLocalPersistence()
  const schema = { version: 2 }
  const a = await open(sd, { persistence: p, ...schema })
  const { connection, control } = controlled(sd)
  const b = await open(sd, { persistence: p, connection, ...schema })
  await b.whenSynced()
  await a.whenPersisted()
  await b.whenPersisted()

  // the other tab moves on and commits: the piece with the old value leaves the disk
  control.pushes = false
  const before = p.data(sd.docId)!.head!.version
  for (let i = 0; i < 256; i++) {
    update(() => {
      draft(a).a = big("y") + i
    })
  }
  await a.whenSynced()
  await a.commit()
  await a.whenPersisted()
  expect(p.data(sd.docId)!.head!.version).toBeGreaterThan(before)

  // this tab, still on the old head, writes what it knows (the server now lets it only read)
  let reads = 0
  const { sync } = connection
  connection.sync = async (args: any) => {
    if (reads++ > 0) {
      return new Promise(() => {})
    }
    const answer = await sync(args)
    return answer.kind === "ok" ? { ...answer, entries: [], readOnly: true } : answer
  }
  b.resync()
  await settle()
  await b.whenPersisted()
  a.dispose()
  b.dispose()

  const offline = flakyConnection(sd)
  offline.setOnline(false)
  const again = await open(sd, { persistence: p, connection: offline, ...schema })
  expect((again.getSyncedState() as any).a.slice(0, 3)).toBe("yyy")
})

it("replaces a damaged piece of the local copy once it has the state again", async () => {
  const sd = await new StateSyncLogStore({ now: () => 0 }).createDoc({
    initialState: { a: "x".repeat(6000) },
  })
  const p = new MemoryLocalPersistence()
  const first = await open(sd, { persistence: p })
  await first.whenPersisted()
  first.dispose()
  const records = p.docs.get(sd.docId)!
  const chunkKeys = [...records.keys()].filter((key) => key.startsWith("c/"))
  expect(chunkKeys.length).toBeGreaterThan(0)
  for (const key of chunkKeys) {
    records.set(key, new Uint8Array([1, 2, 3]))
  }

  const online = await open(sd, { persistence: p })
  await online.whenSynced()
  await settle()
  await online.whenPersisted()
  online.dispose()

  const offline = flakyConnection(sd)
  offline.setOnline(false)
  const again = await open(sd, { persistence: p, connection: offline })
  expect(again.getSyncedState()).toEqual({ a: "x".repeat(6000) })
})

it("asks nothing of the connection when it is disposed of before it loads", async () => {
  const sd = await new StateSyncLogStore({ now: () => 0 }).createDoc({ initialState: { n: 0 } })
  const real = sd.createConnection()
  let calls = 0
  let subscriptions = 0
  const connection = new Proxy(real, {
    get(target, key) {
      const value = (target as any)[key]
      if (typeof value !== "function") return value
      return (...args: unknown[]) => {
        calls++
        const result = value.apply(target, args)
        if (key !== "subscribe") return result
        subscriptions++
        return () => {
          subscriptions--
          result()
        }
      }
    },
  })
  const p = new MemoryLocalPersistence()
  let asked = -1
  const loading = open(sd, {
    connection,
    persistence: p,
    whileLoading: (doc: any) => {
      doc.dispose()
      asked = calls
    },
  })
  await expect(loading).rejects.toMatchObject({ code: "stopped" })
  await settle()
  // not even to be subscribed
  expect(asked).toBe(0)
  expect(calls).toBe(0)
  expect(subscriptions).toBe(0)
  expect(p.keys(sd.docId)).toEqual([])
})

it("stops loading, at once, when the document is disposed of while it loads", async () => {
  const sd = await new StateSyncLogStore({ now: () => 0 }).createDoc({ initialState: { n: 0 } })
  const connection = flakyConnection(sd)
  // a server that never answers
  connection.sync = () => new Promise(() => {})
  let unsubscribed = 0
  const subscribe = connection.subscribe.bind(connection)
  connection.subscribe = (listener) => {
    const unsubscribe = subscribe(listener)
    return () => {
      unsubscribed++
      unsubscribe()
    }
  }
  let loadingDoc: any
  const loading = open(sd, { connection, whileLoading: (doc: any) => (loadingDoc = doc) })
  const outcome = loading.then(
    () => "loaded",
    (error: StateSyncLogError) => error.code
  )
  await settle()
  loadingDoc.dispose()
  expect(await outcome).toBe("stopped")
  expect(unsubscribed).toBe(1)
  // twice is the same as once
  loadingDoc.dispose()
})
