import { describe, expect, it, vi } from "vitest"
import {
  applyOps,
  draft,
  failValidation,
  reconcile,
  type StateSyncLogChange,
  type StateSyncLogDiscardInfo,
  type StateSyncLogDoc,
  type StateSyncLogDocOptions,
  StateSyncLogError,
  type StateSyncLogFault,
  type StateSyncLogStop,
  type StateSyncLogTxRejected,
  update,
} from "../../src/index"
import {
  appendArgs,
  codeOfCall,
  createTestStore,
  flakyConnection,
  type LoadOptions,
  loadDoc,
  MemoryLocalPersistence,
  readLog,
  readOnlyWhile,
  recordStops,
  settle,
} from "../utils"

type Todos = { todos: { id: string; text: string }[] }

async function setup(initialState: Todos = { todos: [] }, windowMs?: number) {
  const { store, clock } = createTestStore(windowMs)
  const storeDoc = await store.createDoc({ initialState })
  const open = async (options: Partial<LoadOptions<Todos>> = {}) => {
    const connection = flakyConnection(storeDoc)
    const doc = await loadDoc<Todos>({
      connection,
      ...options,
    } as StateSyncLogDocOptions<Todos>)
    storeDocs.set(doc, storeDoc)
    return { doc, connection }
  }
  return { store, storeDoc, clock, open }
}

const storeDocs = new WeakMap<object, { readCommittedState(): Promise<{ lastIndex: number }> }>()
const storeDocOf = (doc: object) => storeDocs.get(doc)!.readCommittedState()

const add = (doc: StateSyncLogDoc<Todos>, id: string) =>
  update(() => {
    draft(doc).todos.push({ id, text: `todo ${id}` })
  })

const ids = (doc: StateSyncLogDoc<Todos>) => doc.getState().todos.map((todo) => todo.id)

describe("StateSyncLogDoc", () => {
  it("fails to load a document that does not exist", async () => {
    const { store } = createTestStore()
    const load = loadDoc({
      connection: store.doc("missing").createConnection(),
    })
    await expect(load).rejects.toMatchObject({ code: "notFound" })
  })

  it("fails to load when the server does not answer", async () => {
    const { storeDoc } = await setup()
    const connection = flakyConnection(storeDoc)
    connection.setOnline(false)
    await expect(loadDoc({ connection })).rejects.toMatchObject({
      code: "unavailable",
    })
  })

  it("loads the initial state and the entries already in the log", async () => {
    const { open } = await setup({ todos: [{ id: "0", text: "first" }] })
    const { doc: a } = await open()
    add(a, "1")
    await a.whenSynced()

    const { doc: b } = await open()
    expect(b.getState()).toStrictEqual(a.getState())
    expect(ids(b)).toEqual(["0", "1"])
    expect(b.getStatus()).toEqual({
      connection: "live",
      pendingTxs: 0,
      hiddenTxs: 0,
      uncommittedEntries: 1,
      stopped: null,
      readOnly: false,
    })
  })

  it("shows an emit at once and makes it canonical when the log confirms it", async () => {
    const { open } = await setup()
    const { doc } = await open()
    const txId = add(doc, "1")

    expect(txId!.id).toMatch(/:1$/)
    expect(ids(doc)).toEqual(["1"])
    expect(doc.getSyncedState().todos).toEqual([])
    expect(doc.getStatus().pendingTxs).toBe(1)

    await doc.whenSynced()
    expect(doc.getSyncedState()).toBe(doc.getState())
    expect(doc.getStatus().pendingTxs).toBe(0)
  })

  it("syncs two clients in both directions", async () => {
    const { open } = await setup()
    const { doc: a } = await open()
    const { doc: b } = await open()

    add(a, "a1")
    await a.whenSynced()
    expect(ids(b)).toEqual(["a1"])

    add(b, "b1")
    add(b, "b2")
    await b.whenSynced()
    expect(ids(a)).toEqual(["a1", "b1", "b2"])
    expect(a.getState()).toStrictEqual(b.getState())
  })

  it("orders concurrent edits the same way for everyone", async () => {
    const { open } = await setup()
    const { doc: a } = await open()
    const { doc: b } = await open()

    add(a, "a1")
    add(b, "b1")
    expect(ids(a)).toEqual(["a1"])
    expect(ids(b)).toEqual(["b1"])

    await Promise.all([a.whenSynced(), b.whenSynced()])
    expect(ids(a)).toEqual(ids(b))
    expect(ids(a).sort()).toEqual(["a1", "b1"])
  })

  it("notifies once per emit and once per batch, with the ops that were applied", async () => {
    const { open } = await setup()
    const { doc: a } = await open()
    const { doc: b } = await open()
    const changes: StateSyncLogChange[] = []
    let mirror = b.getState()
    b.subscribe((_state, change) => {
      changes.push(change)
      mirror = applyOps(mirror, change.getAppliedOps()!)
    })

    add(a, "a1")
    await a.whenSynced()
    expect(changes.map((change) => [change.source, change.rebased])).toEqual([["remote", false]])

    add(b, "b1")
    expect(changes.length).toBe(2)
    expect(changes[1].source).toBe("local")

    add(a, "a2")
    await Promise.all([a.whenSynced(), b.whenSynced()])
    expect(mirror).toStrictEqual(b.getState())
    expect(ids(b)).toEqual(ids(a))
  })

  it("does not notify when the log just confirms its own txs", async () => {
    const { open } = await setup()
    const { doc } = await open()
    const listener = vi.fn()
    add(doc, "1")
    add(doc, "2")
    const state = doc.getState()
    doc.subscribe(listener)

    await doc.whenSynced()
    expect(listener).not.toHaveBeenCalled()
    expect(doc.getState()).toBe(state)
  })

  it("marks a batch as rebased when pending txs had to be reapplied", async () => {
    const { open } = await setup()
    const { doc: a } = await open()
    const { doc: b, connection } = await open()

    connection.setOnline(false)
    add(b, "b1")
    add(a, "a1")
    await a.whenSynced()

    const changes: StateSyncLogChange[] = []
    let mirror = b.getState()
    b.subscribe((_state, change) => {
      changes.push(change)
      mirror = applyOps(mirror, change.getAppliedOps()!)
    })
    connection.setOnline(true)
    await b.whenSynced()

    expect(changes[0].rebased).toBe(true)
    // b1 was a push: it goes to the end of the list as it is when the log orders it
    expect(ids(b)).toEqual(["a1", "b1"])
    expect(ids(a)).toEqual(["a1", "b1"])
    expect(mirror).toStrictEqual(b.getState())
  })

  it("rejects an emit that fails here, without sending anything", async () => {
    const { open } = await setup()
    const { doc } = await open({
      validate: (state) => {
        if (state.todos.length > 1) failValidation("too many")
      },
    })
    add(doc, "1")

    expect(codeOfCall(() => add(doc, "2"))).toBe("validation")
    expect(() => add(doc, "2")).toThrow("too many")
    expect(codeOfCall(() => doc.emit([{ kind: "set", path: ["nope"], key: "a", value: 1 }]))).toBe(
      "opError"
    )
    expect(
      codeOfCall(() => doc.emit([{ kind: "set", path: [], key: "a", value: undefined as never }]))
    ).toBe("invalidValue")
    expect(ids(doc)).toEqual(["1"])
    await doc.whenSynced()
    expect(doc.getStatus().uncommittedEntries).toBe(1)
  })

  it("rejects the loser of two concurrent edits that cannot both be valid", async () => {
    const { open } = await setup()
    const rejectedA: StateSyncLogTxRejected[] = []
    const rejectedB: StateSyncLogTxRejected[] = []
    const validate = (state: Todos) => {
      if (state.todos.length > 1) failValidation()
    }
    const { doc: a } = await open({
      validate,
      whileLoading: (doc) => doc.subscribeTxRejected((event) => rejectedA.push(event)),
    })
    // as an option, or subscribed after the load
    const { doc: b } = await open({ validate })
    b.subscribeTxRejected((event) => rejectedB.push(event))

    const txA = add(a, "a1")
    const txB = add(b, "b1")
    await Promise.all([a.whenSynced(), b.whenSynced()])

    expect(a.getState()).toStrictEqual(b.getState())
    expect(a.getState().todos.length).toBe(1)
    const winner = ids(a)[0]
    const loserTx = winner === "a1" ? txB : txA
    // only its author is told
    const told = (events: StateSyncLogTxRejected[]) =>
      events.map((event) => [event.txId, event.reason])
    expect(told(rejectedA)).toEqual(winner === "a1" ? [] : [[loserTx, "validation"]])
    expect(told(rejectedB)).toEqual(winner === "b1" ? [] : [[loserTx!.id, "validation"]])
  })

  it("lets an author make a stale edit fail with expect", async () => {
    const { open } = await setup({ todos: [{ id: "1", text: "original" }] })
    const rejected: StateSyncLogTxRejected[] = []
    const { doc: a } = await open()
    const { doc: b, connection } = await open({
      whileLoading: (doc) => doc.subscribeTxRejected((event) => rejected.push(event)),
    })

    connection.setOnline(false)
    b.emit([
      { kind: "expect", path: ["todos", 0, "text"], value: "original" },
      { kind: "set", path: ["todos", 0], key: "text", value: "from b" },
    ])
    update(() => {
      draft(a).todos[0].text = "from a"
    })
    await a.whenSynced()
    connection.setOnline(true)
    await b.whenSynced()

    expect(b.getState().todos[0].text).toBe("from a")
    expect(a.getState()).toStrictEqual(b.getState())
    expect(rejected.map((event) => event.reason)).toEqual(["opError"])
  })

  it("keeps working offline and sends when the connection comes back", async () => {
    const { open } = await setup()
    const { doc: a } = await open()
    const { doc: b, connection } = await open()

    connection.setOnline(false)
    expect(b.getStatus().connection).toBe("offline")
    add(b, "b1")
    add(b, "b2")
    await settle()
    expect(b.getStatus().pendingTxs).toBe(2)
    expect(ids(a)).toEqual([])

    connection.setOnline(true)
    await b.whenSynced()
    expect(b.getStatus().connection).toBe("live")
    expect(ids(a)).toEqual(["b1", "b2"])
  })

  it("does not send again a tx that landed, even if the answer was lost", async () => {
    const { open, storeDoc } = await setup()
    const { doc: a } = await open()
    const { doc: b, connection } = await open()

    connection.loseNextAppendAnswer()
    add(b, "b1")
    await settle()
    expect(b.getStatus()).toMatchObject({ connection: "offline", pendingTxs: 1 })
    b.resync()
    await b.whenSynced()

    expect((await storeDoc.readCommittedState()).lastIndex).toBe(1)
    expect(ids(a)).toEqual(["b1"])
    expect(ids(b)).toEqual(["b1"])
  })

  it("has a tx once in the log even if it is sent twice", async () => {
    const { open, storeDoc } = await setup()
    const { doc: a } = await open()
    const { doc: b } = await open()
    const rejected = vi.fn()
    const { doc: c } = await open({ whileLoading: (doc) => doc.subscribeTxRejected(rejected) })

    add(b, "b1")
    await b.whenSynced()
    const raw = storeDoc.createConnection()
    const [{ client, seq, bytes }] = (await readLog(raw, 0, 10)).entries
    // as its author does when the answer of the append was lost: the store has it already
    const again = await raw.append(
      await appendArgs(storeDoc, [bytes], undefined, { client, firstSeq: seq })
    )
    expect(again).toMatchObject({ receipt: { seq: 1, index: 1 } })
    await settle()

    expect(a.getStatus().uncommittedEntries).toBe(1)
    for (const doc of [a, b, c]) expect(ids(doc)).toEqual(["b1"])
    expect(rejected).not.toHaveBeenCalled()

    const { doc: late } = await open()
    expect(ids(late)).toEqual(["b1"])
  })

  it("drops pending work that is certain to expire, and tells the application", async () => {
    const windowMs = 1_000
    const { open, clock } = await setup({ todos: [] }, windowMs)
    const rejected: StateSyncLogTxRejected[] = []
    const discards: StateSyncLogDiscardInfo<Todos>[] = []
    let finishHook = () => {}
    const { doc: a } = await open()
    const { doc: b, connection } = await open({
      whileLoading: (doc) => doc.subscribeTxRejected((event) => rejected.push(event)),
      beforeDiscardLocalChanges: (info) => {
        discards.push(info)
        void new Promise<void>((resolve) => {
          finishHook = resolve
        })
      },
    })
    const changes: StateSyncLogChange[] = []
    b.subscribe((_state, change) => changes.push(change))

    connection.setOnline(false)
    const staleTx = add(b, "stale")
    add(b, "stale too")
    changes.length = 0

    add(a, "a1")
    await a.whenSynced()
    // the store forgets a, which wrote after what b has pending was written
    clock.now += windowMs + 1
    await a.commit()

    connection.setOnline(true)
    await settle()
    // they are out of the document while the hook runs, and their handles say so: the hook is
    // given the state they were part of
    expect(discards.length).toBe(1)
    expect(ids(b)).toEqual(["a1"])
    expect(b.getStatus().pendingTxs).toBe(0)
    expect(staleTx!.decision).toEqual({ kind: "rejected", reason: "discarded" })
    expect(await staleTx!.whenDecided()).toEqual({ kind: "rejected", reason: "discarded" })
    // told once, as a jump of the state, before the hook
    expect(changes.at(-1)?.getAppliedOps()).toBeNull()
    const told = changes.length
    expect(discards[0].reason).toBe("expired")
    expect(discards[0].optimisticState?.todos.map((todo) => todo.id)).toEqual([
      "a1",
      "stale",
      "stale too",
    ])
    expect(discards[0].syncedState?.todos.map((todo) => todo.id)).toEqual(["a1"])
    expect(discards[0].transactions.length).toBe(2)

    finishHook()
    await b.whenSynced()
    expect(ids(b)).toEqual(["a1"])
    expect(changes.length).toBe(told)
    expect(rejected).toEqual([])
    expect((await storeDocOf(b)).lastIndex).toBe(1)

    // the session goes on under a new client id, and what it re-emits is an ordinary edit
    b.emit(discards[0].transactions[0].ops)
    const freshTx = add(b, "fresh")
    expect(freshTx!.id.split(":")[0]).not.toBe(staleTx!.id.split(":")[0])
    await b.whenSynced()
    expect(ids(a)).toEqual(["a1", "stale", "fresh"])
  })

  it("does not expire anything in a document nobody else touched", async () => {
    const windowMs = 1_000
    const { open, clock } = await setup({ todos: [] }, windowMs)
    const { doc, connection } = await open()
    connection.setOnline(false)
    add(doc, "1")
    clock.now += windowMs * 50
    connection.setOnline(true)
    await doc.whenSynced()
    expect(ids(doc)).toEqual(["1"])
    expect(doc.getSyncedState()).toBe(doc.getState())
  })

  it("stops when the validator breaks, instead of counting it as a rejection", async () => {
    const { open } = await setup()
    const stops: StateSyncLogStop[] = []
    const { doc: a } = await open()
    const { doc: b } = await open({
      validate: (state) => {
        if (state.todos.some((todo) => todo.id === "boom")) throw new Error("bug")
      },
      whileLoading: (doc) => recordStops(doc, stops),
    })

    add(a, "boom")
    await a.whenSynced()

    expect(b.getStatus().stopped?.reason).toBe("validatorFault")
    expect(stops.map((stop) => stop.reason)).toEqual(["validatorFault"])
    expect(ids(b)).toEqual([])
    expect(codeOfCall(() => add(b, "1"))).toBe("stopped")
    await expect(b.whenSynced()).rejects.toMatchObject({ code: "stopped" })
  })

  it("rejects with a plain StateSyncLogError('validation'), which is all failValidation throws", async () => {
    const { open } = await setup()
    const rejected: StateSyncLogTxRejected[] = []
    const { doc } = await open({
      validate: (state) => {
        if (state.todos.length > 2) throw new StateSyncLogError("validation")
        if (state.todos.length > 1) throw new StateSyncLogError("validation", "too many")
      },
      whileLoading: (doc) => doc.subscribeTxRejected((event) => rejected.push(event)),
    })
    add(doc, "1")
    expect(() => add(doc, "2")).toThrow(
      expect.objectContaining({ code: "validation", message: "too many" })
    )
    expect(doc.getStatus().stopped).toBe(null)
    expect(ids(doc)).toEqual(["1"])
    // any other code is not a decision of the rules
    const stops: StateSyncLogStop[] = []
    const { doc: other } = await open({
      validate: (state) => {
        if (state.todos.some((todo) => todo.id === "3")) {
          throw new StateSyncLogError("opError", "not a rejection")
        }
      },
      whileLoading: (doc) => recordStops(doc, stops),
    })
    expect(codeOfCall(() => add(other, "3"))).toBe("opError")
    // a bug in the rules on an edit of its own is thrown at the one who made it: nothing stops
    expect(stops).toEqual([])
  })

  it("takes a validator that returns something as broken: `false` must not pass for valid", async () => {
    const { open } = await setup()
    const stops: StateSyncLogStop[] = []
    const { doc } = await open({
      validate: ((state: Todos) => state.todos.length <= 1) as unknown as () => void,
      whileLoading: (doc) => recordStops(doc, stops),
    })
    expect(() => add(doc, "1")).toThrow(/validators return nothing/)
    expect(stops).toEqual([])
    expect(ids(doc)).toEqual([])
  })

  it("does not run the validator for a tx that touches nothing it read", async () => {
    const { open } = await setup()
    let runs = 0
    const { doc } = await open({
      validate: (state) => {
        runs++
        if (state.todos.length > 3) failValidation("too many")
      },
    })
    add(doc, "1")
    const afterAdd = runs
    for (let i = 0; i < 10; i++) {
      update(() => {
        draft(doc).todos[0].text = `text ${i}`
      })
    }
    await doc.whenSynced()
    expect(runs).toBe(afterAdd)
    add(doc, "2")
    add(doc, "3")
    expect(() => add(doc, "4")).toThrow("too many")
    expect(runs).toBeGreaterThan(afterAdd)
  })

  it("finds out by itself that the server lets it only read", async () => {
    const { storeDoc, open } = await setup()
    const { doc: writer } = await open()
    const statuses: boolean[] = []
    const reader = await loadDoc<Todos>({
      connection: storeDoc.createConnection({ readOnly: true }),
    })
    reader.subscribeStatus((status) => statuses.push(status.readOnly))

    expect(reader.getStatus()).toMatchObject({ readOnly: true, stopped: null })
    expect(writer.getStatus().readOnly).toBe(false)
    expect(codeOfCall(() => add(reader, "1"))).toBe("readOnly")
    await expect(reader.commit()).rejects.toMatchObject({ code: "unauthorized" })

    add(writer, "w1")
    await writer.whenSynced()
    expect(ids(reader)).toEqual(["w1"])
    await reader.whenSynced()
    expect(statuses).not.toContain(false)
  })

  it("becomes a reader when the permission is taken away, and a writer when it comes back", async () => {
    const { storeDoc, open } = await setup()
    const inner = storeDoc.createConnection()
    let canEdit = true
    const connection: typeof inner = {
      ...inner,
      sync: readOnlyWhile(inner.sync, () => !canEdit),
      async append(entries) {
        if (!canEdit) throw new StateSyncLogError("unauthorized")
        return inner.append(entries)
      },
    }
    const discards: StateSyncLogDiscardInfo<Todos>[] = []
    const faults: StateSyncLogFault[] = []
    const doc = await loadDoc<Todos>({
      connection,
      whileLoading: (doc) => doc.subscribeFault((fault) => faults.push(fault)),
      beforeDiscardLocalChanges: (info) => void discards.push(info),
    })
    add(doc, "1")
    await doc.whenSynced()

    // the server finds out late: the append is the first to be told
    canEdit = false
    add(doc, "2")
    expect(ids(doc)).toEqual(["1", "2"])
    await settle()
    expect(doc.getStatus()).toMatchObject({ readOnly: true, pendingTxs: 0, stopped: null })
    expect(ids(doc)).toEqual(["1"])
    expect(discards.map((info) => [info.reason, info.transactions.length])).toEqual([
      ["readOnly", 1],
    ])
    expect(faults).toEqual([])
    expect(codeOfCall(() => add(doc, "3"))).toBe("readOnly")

    canEdit = true
    doc.resync()
    await settle()
    expect(doc.getStatus().readOnly).toBe(false)
    add(doc, "4")
    await doc.whenSynced()
    const { doc: other } = await open()
    expect(ids(other)).toEqual(["1", "4"])
  })

  it("remembers offline that it is a reader", async () => {
    const { storeDoc } = await setup()
    const persistence = new MemoryLocalPersistence()
    const first = await loadDoc<Todos>({
      connection: storeDoc.createConnection({ readOnly: true }),
      persistence,
    })
    await first.whenPersisted()
    first.dispose()

    const connection = flakyConnection(storeDoc)
    connection.setOnline(false)
    const again = await loadDoc<Todos>({
      connection,
      persistence,
    })
    expect(again.getStatus().readOnly).toBe(true)
    expect(codeOfCall(() => add(again, "1"))).toBe("readOnly")

    // and this connection may write
    connection.setOnline(true)
    await settle()
    expect(again.getStatus().readOnly).toBe(false)
    add(again, "1")
    await again.whenSynced()
  })

  it("never sends anything when it is read-only", async () => {
    const { storeDoc, open } = await setup()
    const { doc: writer } = await open()
    const reader = await loadDoc<Todos>({
      connection: storeDoc.createConnection({ readOnly: true }),
      readOnly: true,
    })
    expect(codeOfCall(() => add(reader, "1"))).toBe("readOnly")
    add(writer, "w1")
    await writer.whenSynced()
    expect(ids(reader)).toEqual(["w1"])
    expect(reader.getStatus().stopped).toBeNull()
  })

  it("stops when the document is deleted", async () => {
    const { storeDoc, open } = await setup()
    const { doc } = await open()
    await storeDoc.delete()
    expect(doc.getStatus().stopped?.reason).toBe("documentDeleted")
  })

  it("applies an emit made inside a listener at once and notifies it afterwards", async () => {
    const { open } = await setup()
    const { doc } = await open()
    const seen: string[][] = []
    doc.subscribe((state) => {
      seen.push(state.todos.map((todo) => todo.id))
      if (state.todos.length === 1) {
        add(doc, "from listener")
        expect(ids(doc)).toEqual(["1", "from listener"])
      }
    })
    add(doc, "1")
    expect(seen).toEqual([["1"], ["1", "from listener"]])
    await doc.whenSynced()
    expect(doc.getSyncedState().todos.length).toBe(2)
  })

  it("does not share values with the caller of emit", async () => {
    const { open } = await setup()
    const { doc } = await open()
    const todo = { id: "1", text: "mine" }
    doc.emit([{ kind: "splice", path: ["todos"], index: 0, deleteCount: 0, inserts: [todo] }])
    todo.text = "changed later"
    expect(doc.getState().todos[0].text).toBe("mine")
  })

  it("reconciles the state towards a target", async () => {
    const { open } = await setup({ todos: [{ id: "1", text: "a" }] })
    const { doc: a } = await open()
    const { doc: b } = await open()
    expect(update(() => void reconcile(draft(a), a.getState()))).toBeNull()
    const reconcileTo = (target: ReturnType<typeof a.getState>) =>
      update(() => void reconcile(draft(a), target))
    reconcileTo({
      todos: [
        { id: "1", text: "b" },
        { id: "2", text: "c" },
      ],
    })
    await a.whenSynced()
    expect(b.getState()).toStrictEqual({
      todos: [
        { id: "1", text: "b" },
        { id: "2", text: "c" },
      ],
    })
  })

  it("stops listening after dispose", async () => {
    const { open } = await setup()
    const { doc: a } = await open()
    const { doc: b } = await open()
    b.dispose()
    add(a, "1")
    await a.whenSynced()
    expect(ids(b)).toEqual([])
    expect(codeOfCall(() => add(b, "2"))).toBe("stopped")
  })
})
