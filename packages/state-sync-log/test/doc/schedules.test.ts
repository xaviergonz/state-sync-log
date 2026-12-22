import { afterEach, describe, expect, it } from "vitest"
import { draft, StateSyncLogError, StateSyncLogStore, update } from "../../src/index"
import { Scheduler } from "../scheduler"
import { loadDoc, MemoryLocalPersistence } from "../utils"

// Orders of events that broke the document once, written as schedules: each one fails if the
// rule that fixed it is taken away.

type State = { n: number; m?: number }

describe("orders of events that broke the document once", () => {
  let scheduler: Scheduler
  const disposables: { dispose(): void }[] = []

  async function fixture() {
    scheduler = new Scheduler()
    scheduler.install()
    const store = new StateSyncLogStore()
    store.dispose()
    const storeDoc = await store.createDoc<State>({ initialState: { n: 0 } })
    const connection = scheduler.connection("a", storeDoc.createConnection())
    const open = (options: Record<string, unknown> = {}) =>
      loadDoc<State>({
        connection: storeDoc.createConnection(),
        autoCommit: false,
        ...options,
      })
    /** A document on the gated connection, loaded with everything let through. */
    const load = async (options: Record<string, unknown> = {}) => {
      const loading = open({ connection, ...options })
      await scheduler.run()
      const doc = await loading
      disposables.push(doc)
      return doc
    }
    return { store, storeDoc, connection, open, load }
  }

  afterEach(() => {
    for (const doc of disposables.splice(0)) doc.dispose()
    scheduler.uninstall()
  })

  it("the connection is lost while a catch-up ends and a push takes the retry away", async () => {
    const { connection, open, load } = await fixture()
    const doc = await load()
    const other = await open()
    disposables.push(other)

    // an edit whose append is on its way
    update(() => {
      draft(doc).n = 1
    })
    expect(await scheduler.has("a call append")).toBe(true)
    // meanwhile the document reads again, and the read is slow to answer
    connection.push({ kind: "behind" })
    await scheduler.open("a call sync")
    expect(doc.getStatus().connection).toBe("catchingUp")
    // the append fails: offline, with a retry due
    await scheduler.fail("a call append")
    expect(doc.getStatus().connection).toBe("offline")
    // somebody else writes: the push says the server is there
    update(() => {
      draft(other).m = 1
    })
    await scheduler.open("a push entries")
    // the slow read is answered, and the catch-up ends well
    await scheduler.open("a reply sync")

    await scheduler.run()
    expect(doc.getStatus()).toMatchObject({ connection: "live", pendingTxs: 0 })
    expect(other.getState()).toEqual({ n: 1, m: 1 })
    expect(scheduler.docTimers()).toEqual([])
  })

  it("the answer of an append makes the document read only while what it sent is not in its view", async () => {
    const { load } = await fixture()
    const doc = await load()

    // answered before its push: the store has it ahead of the cursor, and the document reads
    update(() => {
      draft(doc).n = 1
    })
    await scheduler.open("a call append")
    await scheduler.open("a reply append")
    expect(await scheduler.has("a call sync")).toBe(true)
    expect(doc.getStatus()).toMatchObject({ connection: "catchingUp", pendingTxs: 1 })
    await scheduler.run()
    expect(doc.getStatus()).toMatchObject({ connection: "live", pendingTxs: 0 })

    // pushed before its answer: the answer finds it landed, and nothing is read
    update(() => {
      draft(doc).n = 2
    })
    await scheduler.open("a call append")
    await scheduler.open("a push entries")
    expect(doc.getStatus().pendingTxs).toBe(0)
    await scheduler.open("a reply append")
    expect(await scheduler.has("a call sync")).toBe(false)
    expect(doc.getStatus()).toMatchObject({ connection: "live", pendingTxs: 0 })
    expect(doc.getSyncedState()).toEqual({ n: 2 })
  })

  it("the push of a newer version overtakes the answer to the declaration", async () => {
    const { open, load } = await fixture()
    const old = await load()
    old.resync()
    await scheduler.open("a call sync")
    // the store has answered, and the answer is on its way
    const next = await open({ version: 2 })
    disposables.push(next)
    await scheduler.open("a push versionRequired")
    await scheduler.open("a reply sync")
    await scheduler.run()
    expect(old.getStatus().stopped?.reason).toBe("versionRequired")
  })

  it("a cold load fails after another tab saved to the same disk", async () => {
    const { storeDoc, open } = await fixture()
    const disk = new MemoryLocalPersistence()
    const connection = scheduler.connection("b", storeDoc.createConnection())
    const loading = open({ connection, persistence: scheduler.persistence("b", disk) })
    const outcome = loading.then(
      (doc) => {
        doc.dispose()
        return "loaded"
      },
      (error) => (error as StateSyncLogError).code
    )
    // the tab that loads is about to ask the store
    await scheduler.run({ except: (gate) => gate.label === "b call sync" })
    const tab = await open({ persistence: disk })
    update(() => {
      draft(tab).n = 1
    })
    await tab.whenSynced()
    await tab.whenPersisted()
    tab.dispose()
    expect(disk.keys(storeDoc.docId).some((key) => key.startsWith("e/"))).toBe(true)

    // the load goes on up to the read, which fails
    await scheduler.fail("b call sync")
    await scheduler.run()
    expect(await outcome).toBe("unavailable")

    const unavailable = async (): Promise<never> => {
      throw new StateSyncLogError("unavailable")
    }
    const offline = await open({
      persistence: disk,
      connection: { ...storeDoc.createConnection(), sync: unavailable },
    })
    disposables.push(offline)
    expect(offline.getState().n).toBe(1)
  })

  it("a load is told of the deletion while it reads", async () => {
    const { storeDoc, connection, open } = await fixture()
    const loading = open({ connection })
    const outcome = loading.then(
      (doc) => {
        doc.dispose()
        return "loaded"
      },
      (error) => (error as StateSyncLogError).code
    )
    await scheduler.run({ except: (gate) => gate.label === "a reply sync" })
    await storeDoc.delete()
    await scheduler.open("a push deleted")
    await scheduler.open("a reply sync")
    await scheduler.run()
    expect(await outcome).toBe("notFound")
  })

  it("a refusal answers a read that was asked through a connection that is gone", async () => {
    const { load } = await fixture()
    const doc = await load()
    doc.resync()
    await scheduler.run({ until: () => scheduler.waiting.some((g) => g.label === "a reply sync") })
    // pushes may have been lost: what that read is answered is no longer what the store says
    doc.resync()
    await scheduler.fail("a reply sync", new StateSyncLogError("notFound"))
    await scheduler.run()
    expect(doc.getStatus()).toMatchObject({ stopped: null, connection: "live" })
  })

  it("asks for no more chunks of a head once the document that was loading is disposed of", async () => {
    const { storeDoc } = await fixture()
    const inner = storeDoc.createConnection()
    let calls = 0
    let release = () => {}
    const loading = loadDoc<State>({
      autoCommit: false,
      connection: {
        ...inner,
        // the store gives part of what it is asked for, and the rest is asked for again
        getBlobs: async (keys) => {
          calls++
          const blobs = await inner.getBlobs(keys)
          await new Promise<void>((resolve) => {
            release = resolve
          })
          return blobs.slice(0, 1)
        },
      },
      whileLoading: (doc) => {
        disposables.push(doc)
      },
    }).then(
      () => "loaded",
      (error) => (error as StateSyncLogError).code
    )
    await scheduler.flush()
    expect(calls).toBe(1)
    disposables[0].dispose()
    release()
    await scheduler.flush()
    expect(await loading).toBe("stopped")
    expect(calls).toBe(1)
  })

  it("an append asked through a connection that is gone fails once there is another", async () => {
    const { connection, load } = await fixture()
    const doc = await load()
    update(() => {
      draft(doc).n = 1
    })
    expect(await scheduler.has("a call append")).toBe(true)
    // the connection is lost and comes back, and the append has still not been answered
    connection.push({ kind: "disconnected" })
    await scheduler.run({ except: (gate) => gate.label === "a call append" })
    expect(doc.getStatus().connection).toBe("live")
    await scheduler.fail("a call append")
    // the connection that failed is not the one there is now
    expect(doc.getStatus().connection).not.toBe("offline")
    await scheduler.run()
    expect(doc.getStatus()).toMatchObject({ connection: "live", pendingTxs: 0 })
    expect(doc.getState()).toEqual({ n: 1 })
  })

  it("a read is answered through a connection that was lost meanwhile", async () => {
    const { connection, load } = await fixture()
    const doc = await load()
    doc.resync()
    await scheduler.run({ until: () => scheduler.waiting.some((g) => g.label === "a reply sync") })
    connection.push({ kind: "disconnected" })
    await scheduler.open("a reply sync")
    // it waits before it asks again, as it does whenever the connection is lost
    expect(await scheduler.has("a call sync")).toBe(false)
    expect(doc.getStatus().connection).toBe("offline")
    await scheduler.run()
    expect(doc.getStatus().connection).toBe("live")
  })

  for (const what of ["an edit", "the deletion"] as const) {
    it(`a cold load is pushed ${what} while the chunks of the head are on their way`, async () => {
      const { storeDoc, connection, open } = await fixture()
      const loading = open({ connection })
      const outcome = loading.then(
        (doc) => {
          disposables.push(doc)
          return doc.getStatus().connection === "live" ? doc.getState() : "not live"
        },
        (error) => (error as StateSyncLogError).code
      )
      // the store has answered with the head, and has given its chunks
      await scheduler.run({ except: (gate) => gate.label === "a reply getBlobs" })
      expect(scheduler.waiting.map((gate) => gate.label)).toContain("a reply getBlobs")
      if (what === "an edit") {
        const other = await open()
        disposables.push(other)
        update(() => {
          draft(other).n = 1
        })
        await other.whenSynced()
        await scheduler.open("a push entries")
      } else {
        await storeDoc.delete()
        await scheduler.open("a push deleted")
      }
      await scheduler.open("a reply getBlobs")
      await scheduler.run()
      expect(await outcome).toEqual(what === "an edit" ? { n: 1 } : "notFound")
    })
  }

  it("the turn to commit comes while a commit is in course", async () => {
    const { connection, open, load } = await fixture()
    const author = await open()
    disposables.push(author)
    const doc = await load({
      autoCommit: { maxEntries: 1, idleMs: 60_000, turnDelayMs: { min: 15, max: 15 } },
    })
    let commits = 0
    let atOnce = 0
    let most = 0
    const commit = connection.commit
    connection.commit = async (args) => {
      commits++
      most = Math.max(most, ++atOnce)
      try {
        return await commit(args)
      } finally {
        atOnce--
      }
    }

    // somebody else wrote the entry: this client waits for its turn to commit
    update(() => {
      draft(author).n = 1
    })
    await scheduler.open("a push entries")
    // the quiet time is not counted meanwhile: the turn is the one timer
    expect(scheduler.docTimers().map((gate) => gate.label)).toEqual(["timer 15"])
    // and is asked to commit before the turn comes
    const committed = doc.commit()
    const reachesStore = () => scheduler.waiting.some((gate) => gate.label === "a call commit")
    await scheduler.run({ until: reachesStore, timers: false })
    // the turn that was waiting is that commit's: if it came now, there would be two
    if (await scheduler.has("timer 15")) {
      await scheduler.open("timer 15")
    }
    await scheduler.run({ except: (gate) => gate.label === "a call commit" })
    await scheduler.run()
    await committed
    expect(most).toBe(1)
    expect(commits).toBe(1)
    expect(doc.getStatus().uncommittedEntries).toBe(0)
  })
})
