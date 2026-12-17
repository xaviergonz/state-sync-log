import { expect, it } from "vitest"
import type { StateSyncLogPush } from "../../src/index"
import type { StateSyncLogMessageChannel } from "../../src/protocol/channel"
import { StateSyncLogProtocolClient } from "../../src/protocol/client"
import { StateSyncLogProtocolServer } from "../../src/protocol/server"
import { decodeMessage } from "../../src/protocol/wire"
import { appendArgs, createTestStore, settle } from "../utils"

type Listener = (message: Uint8Array) => void

function link() {
  const toServer = new Set<Listener>()
  const toClient = new Set<Listener>()
  const sentByServer: Uint8Array[] = []
  const end = (own: Set<Listener>, peer: Set<Listener>, sent?: Uint8Array[]) =>
    ({
      send(message) {
        sent?.push(message)
        queueMicrotask(() => {
          for (const listener of [...peer]) listener(message)
        })
      },
      onMessage(listener) {
        own.add(listener)
        return () => {
          own.delete(listener)
        }
      },
    }) satisfies StateSyncLogMessageChannel
  return {
    client: end(toClient, toServer),
    server: end(toServer, toClient, sentByServer),
    sentByServer,
  }
}

it("a push is encoded once for all the clients it is sent to", async () => {
  const { store } = createTestStore()
  const storeDoc = await store.createDoc({ initialState: {} })
  const other = await store.createDoc({ initialState: {} })
  const sessions = [storeDoc.docId, storeDoc.docId, other.docId].map((docId) => {
    const { client, server, sentByServer } = link()
    const channelServer = new StateSyncLogProtocolServer({
      channel: server,
      store,
    })
    const pushes: StateSyncLogPush[] = []
    new StateSyncLogProtocolClient({ channel: client })
      .createConnection(docId)
      .subscribe((push) => pushes.push(push))
    return { channelServer, sentByServer, pushes }
  })
  await settle()
  const pushOf = (sent: Uint8Array[]) =>
    sent.filter((message) => decodeMessage(message)?.type === "push")

  await storeDoc.createConnection().append(await appendArgs(storeDoc, [new Uint8Array([1, 2, 3])]))
  await other.createConnection().append(await appendArgs(other, [new Uint8Array([4])]))
  await settle()
  const [a, b, c] = sessions.map((session) => pushOf(session.sentByServer))
  expect(a).toHaveLength(1)
  // the very same bytes, not a second encoding of them
  expect(b[0]).toBe(a[0])
  // and each document its own
  expect(c).toHaveLength(1)
  expect(c[0]).not.toBe(a[0])
  expect(sessions[0].pushes).toEqual(sessions[1].pushes)
  expect(sessions[0].pushes).toMatchObject([
    { kind: "entries", entries: [{ index: 1, bytes: new Uint8Array([1, 2, 3]) }] },
  ])
  expect(sessions[2].pushes).toMatchObject([
    { kind: "entries", entries: [{ index: 1, bytes: new Uint8Array([4]) }] },
  ])
  for (const session of sessions) session.channelServer.dispose()
})
