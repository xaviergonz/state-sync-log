import { expect, it } from "vitest"
import {
  draft,
  type StateSyncLogConnection,
  StateSyncLogError,
  type StateSyncLogPush,
  type StateSyncLogStatus,
  type StateSyncLogStop,
  StateSyncLogStore,
  update,
} from "../../src/index"
import { appendArgs, codeOf, loadDoc, recordStops, settle, writeHistoryOf } from "../utils"

// A write made for a history of the document that is not the one there is now is refused with a
// code of its own: nothing was written, so the store tells nobody to read. The refusal says the
// history the store is on, and the client that made it ends at once; one that does not say it,
// or says the one the client is on, is taken as any failure, and the client waits to read again.

type State = { items: string[] }

it("refuses a write for another incarnation without telling the listeners to read", async () => {
  const store = new StateSyncLogStore()
  const first = await store.createDoc<State>({ docId: "x", initialState: { items: [] } })
  const append = await appendArgs(first, [new Uint8Array([1])])
  await first.delete()
  await store.createDoc<State>({ docId: "x", initialState: { items: ["new"] } })
  const connection = store.doc("x").createConnection()
  const pushes: StateSyncLogPush[] = []
  const unsubscribe = connection.subscribe((push) => pushes.push(push))

  await expect(connection.append(append)).rejects.toMatchObject({ code: "historyMismatch" })
  expect(pushes).toEqual([])
  expect(store.inDoubt.size).toBe(0)
  unsubscribe()
  store.dispose()
})

it("ends at once, without reading or going offline, when its append is refused for another incarnation", async () => {
  const store = new StateSyncLogStore()
  const first = await store.createDoc<State>({ docId: "x", initialState: { items: [] } })
  const inner = store.doc("x").createConnection()
  // the client hears no push, as when the one of the deletion was lost
  let syncs = 0
  const connection: StateSyncLogConnection = {
    ...inner,
    subscribe: () => () => {},
    sync: (args) => {
      syncs++
      return inner.sync(args)
    },
  }
  const doc = await loadDoc<State>({ connection, autoCommit: false })
  const seen: StateSyncLogStatus["connection"][] = []
  doc.subscribeStatus((status) => {
    seen.push(status.connection)
  })

  await first.delete()
  await store.createDoc<State>({ docId: "x", initialState: { items: ["new"] } })
  syncs = 0
  update(() => {
    draft(doc).items.push("for the deleted one")
  })
  for (let i = 0; i < 20 && doc.getStatus().stopped === null; i++) await settle()

  // the refusal says the history the store is on: nothing needs to be read to know it
  expect(doc.getStatus().stopped?.reason).toBe("historyReplaced")
  expect(syncs).toBe(0)
  expect(seen).not.toContain("offline")
  expect((await store.doc("x").readCommittedState()).state).toEqual({ items: ["new"] })
  doc.dispose()
  store.dispose()
})

it("ends at once when its commit is refused for another incarnation", async () => {
  const store = new StateSyncLogStore()
  const first = await store.createDoc<State>({ docId: "x", initialState: { items: [] } })
  const inner = store.doc("x").createConnection()
  const connection: StateSyncLogConnection = { ...inner, subscribe: () => () => {} }
  const doc = await loadDoc<State>({ connection, autoCommit: false })
  update(() => {
    draft(doc).items.push("a")
  })
  await doc.whenSynced()
  const seen: StateSyncLogStatus["connection"][] = []
  doc.subscribeStatus((status) => {
    seen.push(status.connection)
  })

  await first.delete()
  await store.createDoc<State>({ docId: "x", initialState: { items: ["new"] } })
  await doc.commit().catch(() => {})
  for (let i = 0; i < 20 && doc.getStatus().stopped === null; i++) await settle()

  expect(doc.getStatus().stopped?.reason).toBe("historyReplaced")
  expect(seen).not.toContain("offline")
  doc.dispose()
  store.dispose()
})

it("waits to read again when a write is refused for its history without saying which one", async () => {
  const store = new StateSyncLogStore()
  await store.createDoc<State>({ docId: "x", initialState: { items: [] } })
  const inner = store.doc("x").createConnection()
  // as a server whose binding holds an incarnation of its own: the refusal says no history
  let appends = 0
  const connection: StateSyncLogConnection = {
    ...inner,
    append: async () => {
      appends++
      throw new StateSyncLogError(appends < 10 ? "historyMismatch" : "unavailable")
    },
  }
  const doc = await loadDoc<State>({ connection, autoCommit: false })
  update(() => {
    draft(doc).items.push("refused")
  })
  await settle()

  expect(appends).toBe(1)
  expect(doc.getStatus()).toMatchObject({ connection: "offline", stopped: null })
  doc.dispose()
  store.dispose()
})

it("waits to read again when a write is refused for its history saying the one it is on", async () => {
  const store = new StateSyncLogStore()
  const storeDoc = await store.createDoc<State>({ docId: "x", initialState: { items: [] } })
  const inner = storeDoc.createConnection()
  // the store says the history this client is on: nothing it knows is of another one
  const history = await writeHistoryOf(storeDoc)
  let appends = 0
  const connection: StateSyncLogConnection = {
    ...inner,
    append: async () => {
      appends++
      throw new StateSyncLogError(appends < 10 ? "historyMismatch" : "unavailable", undefined, {
        history,
      })
    },
  }
  const doc = await loadDoc<State>({ connection, autoCommit: false })
  update(() => {
    draft(doc).items.push("refused")
  })
  await settle()

  expect(appends).toBe(1)
  expect(doc.getStatus()).toMatchObject({ connection: "offline", stopped: null })
  expect(doc.getStatus().pendingTxs).toBe(1)
  doc.dispose()
  store.dispose()
})

it("asks for the head again, as for a missing chunk, when the chunks of the one it loads are refused for their history", async () => {
  const store = new StateSyncLogStore()
  const first = await store.createDoc<State>({ docId: "x", initialState: { items: ["first"] } })
  const inner = store.doc("x").createConnection()
  // between the read of the head and the read of its chunks the document is deleted and another
  // created under its id: the server refuses the chunks, as it does for a read of another one.
  // The client hears no push, as when the one of the deletion was lost
  let replaced = false
  const connection: StateSyncLogConnection = {
    ...inner,
    subscribe: () => () => {},
    getBlobs: async (keys) => {
      if (replaced) return inner.getBlobs(keys)
      replaced = true
      await first.delete()
      await store.createDoc<State>({ docId: "x", initialState: { items: ["second"] } })
      throw new StateSyncLogError("historyMismatch")
    },
  }
  const stops: StateSyncLogStop[] = []

  const loading = loadDoc<State>({
    connection,
    autoCommit: false,
    whileLoading: (loader) => recordStops(loader, stops),
  })
  // the head asked for again is of another document: the load stops as for any document
  // replaced while it loads
  expect(await codeOf(loading)).toBe("stopped")
  expect(stops.map((stop) => stop.reason)).toEqual(["historyReplaced"])
  store.dispose()
})
