import { expect, it } from "vitest"
import {
  type StateSyncLogPush,
  StateSyncLogStore,
  type StateSyncLogSyncArgs,
} from "../../src/index"
import { StateSyncLogProtocolClient } from "../../src/protocol/client"
import { StateSyncLogProtocolServer } from "../../src/protocol/server"
import { appendArgs, settle, wrappedStore } from "../utils"
import { createLink } from "./testLink"

// A store that delivers its pushes late can hand the entry of the document under an id now the
// deletion of an older one under that id.

const fromHead: StateSyncLogSyncArgs = {
  version: 1,
  write: false,
  at: "head",
  clients: [],
  limit: 10,
}

it("keeps a listener of the current document served when the deletion of an older one arrives late", async () => {
  const store = new StateSyncLogStore()
  await store.createDoc({ docId: "board", initialState: { n: 0 } })
  // the pushes of the id, held until the test delivers them to whoever listens then
  const held: StateSyncLogPush[] = []
  store
    .doc("board")
    .createConnection()
    .subscribe((push) => held.push(push))
  const listeners = new Set<(push: StateSyncLogPush) => void>()
  const deliver = () => {
    for (const push of held.splice(0)) {
      for (const listener of [...listeners]) listener(push)
    }
  }
  const link = createLink()
  const server = new StateSyncLogProtocolServer({
    channel: link.server,
    store: wrappedStore(store, (connection) => ({
      ...connection,
      subscribe: (listener) => {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
    })),
  })
  const client = new StateSyncLogProtocolClient({ channel: link.client, heartbeatMs: 0 })
  try {
    // the older document is deleted and another one takes the id, before the server opens it
    await store.doc("board").delete()
    const current = await store.createDoc({ docId: "board", initialState: { n: 1 } })

    // a listener that keeps to the contract: it ignores the deletion of another incarnation, and
    // reads when told it is behind
    const connection = client.createConnection("board")
    const kinds: string[] = []
    connection.subscribe((push) => {
      kinds.push(push.kind)
      if (push.kind === "behind") void connection.sync(fromHead)
    })
    expect((await connection.sync(fromHead)).kind).toBe("ok")
    await settle()

    // the deletion of the older document arrives now, at the entry of the current one
    deliver()
    await settle()

    // the current document is written to: the listener gets it
    const writer = current.createConnection()
    await writer.append(await appendArgs(current, [new Uint8Array([1])]))
    deliver()
    await settle()
    expect(kinds).toContain("entries")
  } finally {
    client.dispose()
    server.dispose()
    store.dispose()
  }
})
