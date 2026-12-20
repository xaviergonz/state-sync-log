import { describe, expect, it } from "vitest"
import { parseLocalKey } from "../../src/doc/localRecords"
import {
  StateSyncLogDoc,
  type StateSyncLogDocLoader,
  type StateSyncLogError,
  type StateSyncLogFault,
  type StateSyncLogLocalPersistence,
  StateSyncLogStore,
  type StateSyncLogStoreDoc,
  type StateSyncLogTx,
  type StateSyncLogTxDecision,
} from "../../src/index"
import { explore, type GatedConnection, type GatedHook, Scheduler } from "../scheduler"
import { changePlan, loadDoc, MemoryLocalPersistence } from "../utils"

// The same few clients, with the events from outside in every order. After each event, and
// once things come to rest, what must hold is checked. Random orders of longer runs, by seed,
// are in test/fuzz.

type State = { items: Record<string, true> }

/** How long a tx may wait to get in the log, in these documents. */
const WINDOW_MS = 60_000
/** Newer code, with a migration: what was written for the shape before is outdated. */
const NEWER = { version: 2, migrations: { 2: () => {} } }

/** One client of the document, with everything that reaches it behind gates. */
type Client = {
  name: string
  doc: StateSyncLogDoc<State> | null
  /** Why it did not load, if it did not. */
  failed: string | null
  connection: GatedConnection
  disk: MemoryLocalPersistence
  hook: GatedHook<State>
  faults: StateSyncLogFault[]
  /** The edits it made: the id it added, and what became of each. */
  edits: { id: string; tx: StateSyncLogTx; decision: StateSyncLogTxDecision | "stopped" | null }[]
  /** Puts made to its disk after the document was known to be deleted. */
  putsAfterDeletion: number
  /** How many times its listeners were told of a change. */
  notified: number
  /** What it showed when it ended, and how many times it had told: none of it changes after. */
  ended: { doc: StateSyncLogDoc<State>; state: State; synced: State; notified: number } | null
}

class Session {
  readonly scheduler = new Scheduler()
  /** The clock of the store. */
  clock = 1_000_000
  readonly store = new StateSyncLogStore({ now: () => this.clock, offlineWindowMs: WINDOW_MS })
  storeDoc!: StateSyncLogStoreDoc
  readonly clients: Client[] = []
  private nextEdit = 0

  async start(random: () => number = () => 0.5): Promise<this> {
    this.scheduler.install(random)
    this.store.dispose()
    this.storeDoc = await this.store.createDoc<State>({
      initialState: { items: {} },
    })
    this.scheduler.invariant(() => this.checkAlways())
    return this
  }

  /** Starts loading a client. It is in `clients` at once, and its `doc` once it has loaded. */
  open(
    name: string,
    options: Record<string, unknown> = {},
    connection: { readOnly?: boolean } = {},
    disk = new MemoryLocalPersistence()
  ): Client {
    const { scheduler } = this
    const client: Client = {
      name,
      doc: null,
      failed: null,
      connection: scheduler.connection(name, this.storeDoc.createConnection(connection)),
      disk,
      hook: scheduler.hook<State>(name),
      faults: [],
      edits: [],
      putsAfterDeletion: 0,
      notified: 0,
      ended: null,
    }
    let loading: StateSyncLogDocLoader<State> | null = null
    const inner = scheduler.persistence(name, disk)
    const persistence: StateSyncLogLocalPersistence = {
      load: inner.load,
      write: (docId, request) =>
        inner.write(
          docId,
          changePlan(request, (writes) => {
            if (loading?.getStatus().stopped?.reason === "documentDeleted") {
              client.putsAfterDeletion += writes.filter((write) => write.kind === "put").length
            }
            return writes
          })
        ),
    }
    this.clients.push(client)
    loadDoc<State>({
      connection: client.connection,
      persistence,
      autoCommit: { maxEntries: 4, idleMs: 60_000, turnDelayMs: { min: 5_000, max: 30_000 } },
      beforeDiscardLocalChanges: client.hook,
      whileLoading: (doc) => {
        loading = doc
        doc.subscribeFault((fault) => client.faults.push(fault))
        doc.subscribe(() => client.notified++)
      },
      ...options,
    }).then(
      (doc) => {
        client.doc = doc
      },
      (error) => {
        client.failed = (error as StateSyncLogError).code ?? String(error)
      }
    )
    return client
  }

  /**
   * The session of a client ends, as a tab that is closed, and another one starts on its disk.
   * With `lose`, a record of its outbox is lost in between, if it has two of one author: the
   * txs after it can never get in.
   */
  reopen(client: Client, options: Record<string, unknown>, lose: boolean): Client | null {
    const { doc } = client
    if (doc === null) return null
    doc.dispose()
    client.ended ??= {
      doc,
      state: doc.getState(),
      synced: doc.getSyncedState(),
      notified: client.notified,
    }
    // the first record of an author that has two
    const first = lose ? this.outboxWithTwo(client) : null
    const lost = first !== null
    if (first !== null) client.disk.docs.get(this.storeDoc.docId)?.delete(first)
    this.scheduler.note(`${client.name} is closed and opened again${lost ? ", a record lost" : ""}`)
    return this.open(`${client.name}'`, options, {}, client.disk)
  }

  /** The key of the first tx stored of an author that has two or more on the disk of a client. */
  outboxWithTwo(client: Client): string | null {
    const keys = new Map<string, { seq: number; key: string }[]>()
    for (const key of client.disk.keys(this.storeDoc.docId)) {
      const parsed = parseLocalKey(key)
      if (parsed?.kind !== "outbox") continue
      const author = `${parsed.history}/${parsed.client}`
      const of = keys.get(author) ?? []
      of.push({ seq: parsed.seq, key })
      keys.set(author, of)
    }
    for (const of of keys.values()) {
      if (of.length >= 2) return of.sort((a, b) => a.seq - b.seq)[0].key
    }
    return null
  }

  /** An edit that adds one id, if the client takes edits now. */
  edit(client: Client): void {
    const { doc } = client
    if (doc === null || doc.getStatus().stopped !== null || doc.getStatus().readOnly) return
    const id = `${client.name}${this.nextEdit++}`
    const tx = doc.emit([{ kind: "set", path: ["items"], key: id, value: true }])
    const edit: Client["edits"][number] = { id, tx, decision: null }
    client.edits.push(edit)
    tx.whenDecided().then(
      (decision) => {
        edit.decision = decision
      },
      () => {
        edit.decision = "stopped"
      }
    )
  }

  /** What must hold after every event. */
  private checkAlways(): void {
    for (const client of this.clients) {
      // an answer that comes late changes nothing in a document that has ended
      const { doc } = client
      if (doc !== null && client.ended === null && doc.getStatus().stopped !== null) {
        client.ended = {
          doc,
          state: doc.getState(),
          synced: doc.getSyncedState(),
          notified: client.notified,
        }
      }
      const { ended } = client
      if (ended !== null) {
        if (ended.doc.getState() !== ended.state || ended.doc.getSyncedState() !== ended.synced) {
          throw new Error(`${client.name}: its state changed after it ended`)
        }
        if (client.notified !== ended.notified) {
          throw new Error(`${client.name}: its listeners were told of a change after it ended`)
        }
      }
      // an edit is handed to the hook at most once in a session
      const told = new Map<string, number>()
      for (const call of client.hook.calls) {
        for (const { ops } of call.transactions) {
          for (const op of ops) {
            const id = (op as { key: string }).key
            told.set(id, (told.get(id) ?? 0) + 1)
          }
        }
      }
      for (const [id, times] of told) {
        if (times > 1) throw new Error(`${client.name}: ${id} was given to the hook ${times} times`)
      }
      // a transaction never goes before the one before it, and one commit registers at a time
      for (const method of ["append", "commit"]) {
        const calls = client.connection.inFlight[method] ?? 0
        if (calls > 1) throw new Error(`${client.name}: ${calls} calls of ${method} at once`)
      }
      if (client.putsAfterDeletion > 0) {
        throw new Error(`${client.name}: wrote to disk for a document that was deleted`)
      }
    }
  }

  /**
   * Everything is let through, the oldest first, with every connection back, until nothing is
   * left to do. Then: the clients agree, no accepted edit is missing, and what waits settles.
   */
  async rest(): Promise<void> {
    const { scheduler } = this
    for (const client of this.clients) {
      client.connection.reconnect()
      client.disk.failWrites = false
    }
    await scheduler.run({ timers: false })
    // the retries that were armed, and whatever they set off
    await scheduler.run({ maxSteps: 2000, except: (gate) => gate.label === "timer 60000" })

    const fresh = await this.storeDoc.readSnapshot().then(
      // with the newest code any client here has
      (snapshot) => StateSyncLogDoc.readState<State>({ snapshot, ...NEWER }),
      () => null
    )
    for (const client of this.clients) {
      const { doc, name } = client
      // closed on the way: what it left is the business of the session that took its disk
      if (client.ended !== null && doc?.getStatus().stopped === null) continue
      if (doc === null) {
        if (client.failed === null) throw new Error(`${name}: the load never settled`)
        continue
      }
      const status = doc.getStatus()
      if (status.stopped === null) {
        if (status.connection !== "live")
          throw new Error(`${name}: at rest and ${status.connection}`)
        if (status.pendingTxs !== 0) throw new Error(`${name}: at rest with txs pending`)
        expect(doc.getSyncedState(), `${name} against the store`).toEqual(fresh)
        expect(doc.getState()).toEqual(doc.getSyncedState())
        await doc.whenSynced()
      }
      await scheduler.flush()
      for (const edit of client.edits) {
        if (edit.decision === null) throw new Error(`${name}: ${edit.id} was never decided`)
        if (edit.decision !== "stopped" && edit.decision.kind === "accepted" && fresh !== null) {
          if (fresh.items[edit.id] !== true)
            throw new Error(`${name}: ${edit.id} accepted and lost`)
        }
      }
    }
  }

  /** Disposes of every client: nothing of theirs is left waiting. */
  end(): void {
    for (const client of this.clients) client.doc?.dispose()
    const left = this.scheduler.docTimers().map((gate) => gate.label)
    this.scheduler.uninstall()
    if (left.length > 0) throw new Error(`timers left after dispose: ${left.join(", ")}`)
  }
}

// The three with `maxRuns` stop long before every order (6000 runs are not enough for any of
// them): they are a sample from the start of the tree, not a proof. The first one is small
// enough to be gone through whole, and says so.
// They take about a second each, but several times that when the computer is busy. One that times
// out goes on behind the next one, with its timers in place of the real ones, and breaks it too.
describe("every order of a few events", { timeout: 60_000 }, () => {
  // Every client is pushed its own entries too, and with two appends at large the orders are
  // too many to go through. The other client's append is let in first, with two ways for the
  // two of them to be in the log, and every order of what is left is gone through.
  const editWhileAnotherArrives = (first: string[]) => async () => {
    const result = await explore(
      async (scheduler) => {
        const session = Object.assign(new Session(), { scheduler })
        await session.start()
        const a = session.open("a", { autoCommit: false, persistence: undefined })
        const b = session.open("b", { autoCommit: false, persistence: undefined })
        await scheduler.run()
        session.edit(a)
        session.edit(b)
        for (const label of first) {
          await scheduler.open(label)
        }
        return async () => {
          await session.rest()
          expect(Object.keys(a.doc?.getState().items ?? {})).toHaveLength(2)
          expect(Object.keys(b.doc?.getState().items ?? {})).toHaveLength(2)
          session.end()
        }
      },
      { maxRuns: 5000 }
    )
    if (process.env.SEEN) {
      console.log(`${result.runs} orders`)
    }
    expect(result.complete).toBe(true)
  }

  it(
    "an edit that is sent while another client's, which is before it, arrives: every order",
    editWhileAnotherArrives(["b call append", "b push entries", "b reply append"])
  )

  it(
    "an edit that is sent while another client's, which is after it, arrives: every order",
    editWhileAnotherArrives([
      "a call append",
      "b call append",
      "b push entries",
      "b push entries",
      "b reply append",
    ])
  )

  it("an edit, a push and a reconnection", async () => {
    const result = await explore(
      async (scheduler) => {
        const session = Object.assign(new Session(), { scheduler })
        await session.start()
        const a = session.open("a", { autoCommit: false })
        const b = session.open("b", { autoCommit: false })
        await scheduler.run()
        session.edit(a)
        session.edit(b)
        a.connection.disconnect()
        a.connection.reconnect()
        return async () => {
          await session.rest()
          expect(Object.keys(a.doc?.getState().items ?? {})).toHaveLength(2)
          session.end()
        }
      },
      { maxRuns: 400 }
    )
    expect(result.runs).toBeGreaterThan(100)
  })

  it("a store that is restored under a client with an edit and a slow hook", async () => {
    const result = await explore(
      async (scheduler) => {
        const session = Object.assign(new Session(), { scheduler })
        await session.start()
        const a = session.open("a", { autoCommit: false })
        const b = session.open("b", { autoCommit: false })
        await scheduler.run()
        a.connection.disconnect()
        session.edit(a)
        await scheduler.run({ timers: false })
        await session.store.resetGeneration()
        session.edit(b)
        a.connection.reconnect()
        return async () => {
          await session.rest()
          expect(a.hook.calls.map((call) => call.reason)).toEqual(["historyReplaced"])
          expect(a.edits[0].decision).toEqual({ kind: "rejected", reason: "discarded" })
          session.end()
        }
      },
      { maxRuns: 400 }
    )
    expect(result.runs).toBeGreaterThan(100)
  })

  it("a document that is deleted while a client loads it and another edits it", async () => {
    const result = await explore(
      async (scheduler) => {
        const session = Object.assign(new Session(), { scheduler })
        await session.start()
        const a = session.open("a", { autoCommit: false })
        await scheduler.run()
        session.edit(a)
        const b = session.open("b", { autoCommit: false })
        await session.storeDoc.delete()
        return async () => {
          await session.rest()
          expect(a.doc?.getStatus().stopped?.reason).toBe("documentDeleted")
          if (b.doc !== null) expect(b.doc.getStatus().stopped?.reason).toBe("documentDeleted")
          else expect(b.failed).toBe("notFound")
          session.end()
        }
      },
      { maxRuns: 400 }
    )
    expect(result.runs).toBeGreaterThan(20)
  })
})
