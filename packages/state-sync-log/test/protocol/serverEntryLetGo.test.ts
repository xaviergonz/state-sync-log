import { expect, it } from "vitest"
import {
  type StateSyncLogConnection,
  StateSyncLogError,
  StateSyncLogStore,
  type StateSyncLogSyncArgs,
} from "../../src/index"
import { StateSyncLogProtocolClient } from "../../src/protocol/client"
import { StateSyncLogProtocolServer } from "../../src/protocol/server"
import { encodeMessage } from "../../src/protocol/wire"
import { codeOf, loadDoc, settle, wrappedStore } from "../utils"
import { createLink, sentMessages, type TestChannel } from "./testLink"

// What the server does around an entry it lets go of: the entry of a document that turned out
// not to be the one under its id any more.

const fromHead: StateSyncLogSyncArgs = {
  version: 1,
  write: false,
  at: "head",
  clients: [],
  limit: 10,
}

/** The kinds of the pushes `channel` sent for `docId`. */
function pushesSent(channel: TestChannel, docId: string): string[] {
  const kinds: string[] = []
  for (const message of sentMessages(channel)) {
    if (message?.type === "push" && message.docId === docId) kinds.push(message.push.kind)
  }
  return kinds
}

/**
 * A sync of `docId` that fails once, when `state.fail` is set, as one of another document does.
 * `state.onLetGo` is called when the server lets go of the entry that sync went through.
 */
function failingSyncOnce(
  docId: string,
  state: { fail: boolean; onLetGo?: () => void }
): (connection: StateSyncLogConnection, id: string) => StateSyncLogConnection {
  return (connection, id) => {
    if (id !== docId) return connection
    let failed = false
    return {
      ...connection,
      sync: async (args) => {
        if (state.fail) {
          state.fail = false
          failed = true
          throw new StateSyncLogError("historyMismatch")
        }
        return connection.sync(args)
      },
      subscribe: (listener) => {
        const unsubscribe = connection.subscribe(listener)
        return () => {
          unsubscribe()
          if (failed) state.onLetGo?.()
        }
      },
    }
  }
}

it("sends no behind for a document the client unsubscribed from while it was lagging", async () => {
  const store = new StateSyncLogStore()
  const link = createLink()
  let unsentBytes = 0
  Object.defineProperty(link.server, "unsentBytes", { get: () => unsentBytes })
  const server = new StateSyncLogProtocolServer({
    channel: link.server,
    store,
    maxUnsentBytes: 10,
  })
  const client = new StateSyncLogProtocolClient({ channel: link.client, heartbeatMs: 0 })
  try {
    // no document is under the id: the call lets go of the entry, and tells the client that
    // wants its pushes that it is behind. The client lags, so that waits for its queue
    const connection = client.createConnection("missing")
    const unsubscribe = connection.subscribe(() => {})
    await settle()
    unsentBytes = 11
    expect(await codeOf(connection.getBlobs(["k"]))).toBe("historyMismatch")
    unsubscribe()
    await settle()
    unsentBytes = 0
    // longer than the server takes to look at the queue again
    await new Promise((resolve) => setTimeout(resolve, 400))
    expect(pushesSent(link.server, "missing")).toStrictEqual([])
  } finally {
    client.dispose()
    server.dispose()
    store.dispose()
  }
})

it("tells a loaded document to read when another one of the same client meets another document under the id", async () => {
  const store = new StateSyncLogStore()
  await store.createDoc({ docId: "board", initialState: { n: 0 } })
  const link = createLink()
  // what the store tells the server of the document is held until the test delivers it
  const held: (() => void)[] = []
  const server = new StateSyncLogProtocolServer({
    channel: link.server,
    store: wrappedStore(store, (connection) => ({
      ...connection,
      subscribe: (listener) => connection.subscribe((push) => held.push(() => listener(push))),
    })),
  })
  const client = new StateSyncLogProtocolClient({ channel: link.client, heartbeatMs: 10 })
  try {
    const first = await loadDoc<{ n: number }>({ connection: client.createConnection("board") })
    await settle()
    expect(first.getState()).toStrictEqual({ n: 0 })

    // another document takes the id, and the server has not heard of the deletion yet
    await store.doc("board").delete()
    await store.createDoc({ docId: "board", initialState: { n: 1 } })
    await settle()

    // its sync goes through the entry of the document that is gone: the server asks it again
    const second = await loadDoc<{ n: number }>({ connection: client.createConnection("board") })
    expect(second.getState()).toStrictEqual({ n: 1 })

    // the deletion arrives late, for an entry the server let go of
    for (const deliver of held.splice(0)) deliver()
    // longer than a few heartbeats
    await new Promise((resolve) => setTimeout(resolve, 100))
    await settle()
    // it read, and found that another document is under its id: it does not stay live on a state that
    // nothing will ever change
    expect(first.getStatus().stopped?.reason).toBe("historyReplaced")
  } finally {
    client.dispose()
    server.dispose()
    store.dispose()
  }
})

it("answers unavailable to a sync asked again when another document took its place meanwhile", async () => {
  const store = new StateSyncLogStore()
  await store.createDoc({ docId: "board", initialState: { n: 0 } })
  const link = createLink()
  const sync = {
    fail: false,
    // the request of another document arrives between the entry being let go and the sync
    // being asked again
    onLetGo: () =>
      queueMicrotask(() =>
        link.server.receive(
          encodeMessage({
            type: "request",
            id: 9999,
            docId: "extra",
            method: "sync",
            args: [fromHead],
          })
        )
      ),
  }
  const server = new StateSyncLogProtocolServer({
    channel: link.server,
    store: wrappedStore(store, failingSyncOnce("board", sync)),
    // the other document keeps its place: its call is never over
    access: (docId) => (docId === "extra" ? new Promise(() => {}) : {}),
  })
  const client = new StateSyncLogProtocolClient({ channel: link.client, heartbeatMs: 0 })
  try {
    // every place is taken: 999 documents the client wants the pushes of, and this one
    for (let i = 0; i < 999; i++) client.createConnection(`id${i}`).subscribe(() => {})
    const board = client.createConnection("board")
    board.subscribe(() => {})
    await settle()
    expect(await codeOf(board.sync(fromHead))).toBe("no error")

    sync.fail = true
    expect(await codeOf(board.sync(fromHead))).toBe("unavailable")
    const { docs } = server as unknown as { docs: Map<string, unknown> }
    expect(docs.has("extra")).toBe(true)
    expect(docs.size).toBe(1000)
  } finally {
    client.dispose()
    server.dispose()
    store.dispose()
  }
})
