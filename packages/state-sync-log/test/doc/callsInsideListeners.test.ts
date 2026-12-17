import { describe, expect, it } from "vitest"
import {
  draft,
  type StateSyncLogConnection,
  StateSyncLogDoc,
  type StateSyncLogDocOptions,
  type StateSyncLogTx,
  update,
} from "../../src/index"
import { createTestStore, settle } from "../utils"

// A handler of the document is synchronous, but a listener it calls can edit, commit, ask to
// read again or dispose of the document. The rules that keep that from being an interleaving
// (algorithm.md, "What a client is doing at any moment"): the state is complete before a
// listener is called, nothing is asked of the connection or the disk while a handler runs, and
// after calling a listener the handler looks at whether the document ended.

type State = { n: number; m?: number }

const METHODS = ["sync", "append", "commit", "putBlobs", "getBlobs"] as const

async function setup() {
  const { store } = createTestStore()
  const storeDoc = await store.createDoc<State>({ initialState: { n: 0 } })
  /** A connection that says which of its calls were made while `inside.listener` was set. */
  const watched = () => {
    const connection = storeDoc.createConnection()
    const inside = { listener: false, calls: [] as string[] }
    const calls = connection as unknown as Record<string, (...args: unknown[]) => unknown>
    for (const method of METHODS) {
      const call = calls[method]
      calls[method] = (...args) => {
        if (inside.listener) inside.calls.push(method)
        return call(...args)
      }
    }
    return { connection, inside }
  }
  const load = (
    connection: StateSyncLogConnection = storeDoc.createConnection(),
    options: Partial<StateSyncLogDocOptions<State>> = {}
  ) =>
    StateSyncLogDoc.load<State>({
      connection,
      autoCommit: false,
      ...options,
    } as StateSyncLogDocOptions<State>)
  return { storeDoc, watched, load }
}

describe("what a listener asks for from inside a handler", () => {
  it("an edit is sent once the handler has returned, and is decided", async () => {
    const { watched, load } = await setup()
    const { connection, inside } = watched()
    const doc = await load(connection)
    const other = await load()
    let tx: StateSyncLogTx | null = null
    let seen: unknown
    doc.subscribe((_, change) => {
      if (change.source !== "remote" || tx !== null) return
      inside.listener = true
      // the state is complete: the entry is in it, and so is the edit as soon as it is made
      seen = doc.getSyncedState()
      tx = update(() => {
        draft(doc).m = 1
      })
      expect(doc.getState()).toEqual({ n: 1, m: 1 })
      expect(doc.getStatus().pendingTxs).toBe(1)
      inside.listener = false
    })
    update(() => {
      draft(other).n = 1
    })
    await other.whenSynced()
    await doc.whenSynced()
    await settle()

    expect(seen).toEqual({ n: 1 })
    expect(inside.calls).toEqual([])
    expect(await (tx as StateSyncLogTx | null)?.whenDecided()).toEqual({ kind: "accepted" })
    expect(other.getState()).toEqual({ n: 1, m: 1 })
    doc.dispose()
    other.dispose()
  })

  it("a commit starts once the handler has returned, and there is one", async () => {
    const { storeDoc, watched, load } = await setup()
    const { connection, inside } = watched()
    let commits = 0
    const { commit } = connection
    connection.commit = (args) => {
      commits++
      return commit(args)
    }
    const doc = await load(connection)
    const other = await load()
    const committed: Promise<void>[] = []
    doc.subscribe((_, change) => {
      if (change.source !== "remote" || committed.length > 0) return
      inside.listener = true
      committed.push(doc.commit({ force: true }), doc.commit({ force: true }))
      inside.listener = false
    })
    update(() => {
      draft(other).n = 1
    })
    await other.whenSynced()
    await settle()
    await Promise.all(committed)

    expect(inside.calls).toEqual([])
    expect(commits).toBe(1)
    expect(await storeDoc.readCommittedState()).toMatchObject({ state: { n: 1 }, lastIndex: 1 })
    expect(doc.getStatus().uncommittedEntries).toBe(0)
    doc.dispose()
    other.dispose()
  })

  it("a read asked for starts once the handler has returned", async () => {
    const { watched, load } = await setup()
    const { connection, inside } = watched()
    let syncs = 0
    const { sync } = connection
    connection.sync = (args) => {
      syncs++
      return sync(args)
    }
    const doc = await load(connection)
    const other = await load()
    const before = syncs
    let asked = false
    doc.subscribe((_, change) => {
      if (change.source !== "remote" || asked) return
      asked = true
      inside.listener = true
      doc.resync()
      doc.resync()
      expect(doc.getStatus().connection).toBe("catchingUp")
      inside.listener = false
    })
    update(() => {
      draft(other).n = 1
    })
    await other.whenSynced()
    await doc.whenSynced()

    expect(inside.calls).toEqual([])
    // asked for twice, read once
    expect(syncs).toBe(before + 1)
    expect(doc.getStatus().connection).toBe("live")
    doc.dispose()
    other.dispose()
  })

  it("nothing is asked for a document that a listener disposed of while it asked", async () => {
    const { watched, load } = await setup()
    const { connection } = watched()
    const called: string[] = []
    const calls = connection as unknown as Record<string, (...args: unknown[]) => unknown>
    for (const method of METHODS) {
      const call = calls[method]
      calls[method] = (...args) => {
        called.push(method)
        return call(...args)
      }
    }
    const doc = await load(connection)
    const other = await load()
    called.length = 0
    doc.subscribe((_, change) => {
      if (change.source !== "remote") return
      // an edit and a read are asked for, and then the document is gone
      update(() => {
        draft(doc).m = 1
      })
      doc.resync()
      doc.dispose()
    })
    update(() => {
      draft(other).n = 1
    })
    await other.whenSynced()
    await settle()

    expect(called).toEqual([])
    expect(other.getState()).toEqual({ n: 1 })
    other.dispose()
  })

  it("an answer is not gone on with after a listener it called disposed of the document", async () => {
    const { storeDoc, load } = await setup()
    const connection = storeDoc.createConnection()
    // it hears no pushes: what others write comes with the answer to a read
    connection.subscribe = () => () => {}
    let denied = false
    const { sync } = connection
    connection.sync = async (args) => {
      const answer = await sync(args)
      return denied && answer.kind === "ok" ? { ...answer, readOnly: true } : answer
    }
    const doc = await load(connection)
    const other = await load()
    update(() => {
      draft(other).n = 1
    })
    await other.whenSynced()

    let notified = 0
    doc.subscribe(() => notified++)
    // the answer says, before its entries, that this client may only read
    doc.subscribeStatus((status) => {
      if (status.readOnly) doc.dispose()
    })
    denied = true
    doc.resync()
    await settle()

    expect(doc.getStatus().readOnly).toBe(true)
    expect(notified).toBe(0)
    expect(doc.getSyncedState()).toEqual({ n: 0 })
    other.dispose()
  })
})
