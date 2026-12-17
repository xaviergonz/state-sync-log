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
import { appendArgs, codeOf, loadDoc, recordStops, settle } from "../utils"

// A write made for a history of the document that is not the one there is now is refused with a
// code of its own: nothing was written, so the store tells nobody to read, and the client that
// made it does not wait to try again: it reads at once, and the read says what became of it.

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

it("reads at once, without going offline, when its append is refused for another incarnation", async () => {
  const store = new StateSyncLogStore()
  const first = await store.createDoc<State>({ docId: "x", initialState: { items: [] } })
  const inner = store.doc("x").createConnection()
  // the client hears no push, as when the one of the deletion was lost
  const connection: StateSyncLogConnection = { ...inner, subscribe: () => () => {} }
  const doc = await loadDoc<State>({ connection, autoCommit: false })
  const seen: StateSyncLogStatus["connection"][] = []
  doc.subscribeStatus((status) => {
    seen.push(status.connection)
  })

  await first.delete()
  await store.createDoc<State>({ docId: "x", initialState: { items: ["new"] } })
  update(() => {
    draft(doc).items.push("for the deleted one")
  })
  // no timer runs: the read that follows the refusal is not a retry after a wait
  for (let i = 0; i < 20 && doc.getStatus().stopped === null; i++) await settle()

  expect(doc.getStatus().stopped?.reason).toBe("historyReplaced")
  expect(seen).not.toContain("offline")
  expect((await store.doc("x").readCommittedState()).state).toEqual({ items: ["new"] })
  doc.dispose()
  store.dispose()
})

it("waits to try again when a write is refused for its history and the read says the same one", async () => {
  const store = new StateSyncLogStore()
  await store.createDoc<State>({ docId: "x", initialState: { items: [] } })
  const inner = store.doc("x").createConnection()
  // a store that disagrees with itself: its reads say the history its writes refuse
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

  expect(appends).toBe(2)
  expect(doc.getStatus()).toMatchObject({ connection: "offline", stopped: null })
  doc.dispose()
  store.dispose()
})

it("reads at once again after a refusal for its history once a commit of it has gone through", async () => {
  const store = new StateSyncLogStore()
  await store.createDoc<State>({ docId: "x", initialState: { items: [] } })
  const inner = store.doc("x").createConnection()
  // a client that only commits: the store refuses its first commit and its third for their
  // history, and the reads that follow say it is the same one. A commit that went through in
  // between makes the second refusal one to read at once for too
  let commits = 0
  const connection: StateSyncLogConnection = {
    ...inner,
    commit: async (args) => {
      commits++
      if (commits === 1 || commits === 3) throw new StateSyncLogError("historyMismatch")
      return inner.commit(args)
    },
  }
  const doc = await loadDoc<State>({ connection, autoCommit: false })
  // the edits are another client's
  const writer = await loadDoc<State>({
    connection: store.doc("x").createConnection(),
    autoCommit: false,
  })
  const seen: StateSyncLogStatus["connection"][] = []
  doc.subscribeStatus((status) => {
    seen.push(status.connection)
  })
  const commit = async (item: string) => {
    update(() => {
      draft(writer).items.push(item)
    })
    await writer.whenSynced()
    await settle()
    await doc.commit()
  }

  await commit("a")
  expect(commits).toBe(2)
  await commit("b")

  expect(commits).toBe(4)
  expect(seen).not.toContain("offline")
  expect(doc.getSyncedState()).toEqual({ items: ["a", "b"] })
  writer.dispose()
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
