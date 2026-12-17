import { expect, it } from "vitest"
import { draft, StateSyncLogDoc, update } from "../../src/index"
import type { StateSyncLogMessageChannel } from "../../src/protocol/channel"
import { StateSyncLogProtocolClient } from "../../src/protocol/client"
import { MessageJoiner, splitMessage } from "../../src/protocol/pieces"
import { StateSyncLogProtocolServer } from "../../src/protocol/server"
import { createTestStore, settle, writeHistoryOf } from "../utils"

type Listener = (message: Uint8Array) => void

/** A link that, like a WebSocket server with a maximum payload, does not carry a long message. */
function link(maxBytes: number) {
  const toServer = new Set<Listener>()
  const toClient = new Set<Listener>()
  const sizes: number[] = []
  const end = (own: Set<Listener>, peer: Set<Listener>) =>
    ({
      send(message) {
        sizes.push(message.length)
        if (message.length > maxBytes) return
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
  return { client: end(toClient, toServer), server: end(toServer, toClient), sizes }
}

function setup(maxBytes: number, maxMessageBytes?: number) {
  const { store } = createTestStore()
  const { client, server, sizes } = link(maxBytes)
  const channelServer = new StateSyncLogProtocolServer({
    channel: server,
    store,
    maxMessageBytes,
  })
  const channelClient = new StateSyncLogProtocolClient({
    channel: client,
    callTimeoutMs: 500,
    maxMessageBytes,
  })
  return { store, channelServer, channelClient, sizes }
}

const bytesOf = (length: number) => Uint8Array.from({ length }, (_, i) => (i * 31) % 251)

it("a blob longer than the link carries goes and comes back in pieces", async () => {
  const { store, channelServer, channelClient, sizes } = setup(16 * 1024)
  const storeDoc = await store.createDoc({ initialState: {} })
  const connection = channelClient.createConnection(storeDoc.docId)
  const blob = bytesOf(300_000)

  const history = await writeHistoryOf(storeDoc)
  await connection.putBlobs({ ...history, blobs: [{ key: "a".repeat(32), bytes: blob }] })
  expect((await connection.getBlobs(["a".repeat(32)]))[0]).toEqual(blob)
  expect(Math.max(...sizes)).toBeLessThanOrEqual(16 * 1024)
  channelServer.dispose()
})

it("a push longer than the link carries reaches the documents subscribed", async () => {
  const { store, channelServer, channelClient } = setup(16 * 1024)
  type State = { text: string }
  const storeDoc = await store.createDoc({ initialState: { text: "" } satisfies State })
  const reader = await StateSyncLogDoc.load<State>({
    connection: channelClient.createConnection(storeDoc.docId),
  })
  const writer = await StateSyncLogDoc.load<State>({
    connection: storeDoc.createConnection(),
  })
  const text = "x".repeat(100_000)
  update(() => {
    draft(writer).text = text
  })
  await settle()
  await settle()
  expect(reader.getState().text).toBe(text)
  reader.dispose()
  writer.dispose()
  channelServer.dispose()
})

it("the size of a piece is the one that is asked for", async () => {
  const { store, channelServer, channelClient, sizes } = setup(1000, 1000)
  const storeDoc = await store.createDoc({ initialState: {} })
  const connection = channelClient.createConnection(storeDoc.docId)
  const history = await writeHistoryOf(storeDoc)
  await connection.putBlobs({
    ...history,
    blobs: [{ key: "b".repeat(32), bytes: bytesOf(50_000) }],
  })
  expect((await connection.getBlobs(["b".repeat(32)]))[0]).toEqual(bytesOf(50_000))
  expect(Math.max(...sizes)).toBe(1000)
  channelServer.dispose()
})

it("a message that lost a piece is dropped, and the next one arrives", () => {
  const first = splitMessage(bytesOf(5000), 1000)
  const second = splitMessage(bytesOf(4000), 1000)
  const whole = Uint8Array.of(0, 0, 0, 2, 1, 2)
  const joiner = new MessageJoiner()
  const taken: Uint8Array[] = []
  const lost = [...first.slice(0, 2), ...first.slice(3)]
  // the tail of the first one, with no start, is not taken for a message either
  for (const piece of [...lost.slice(0, 2), ...second, ...first.slice(3), whole]) {
    const message = joiner.take(piece)
    if (message !== undefined) {
      taken.push(message)
    }
  }
  expect(taken).toEqual([bytesOf(4000), whole])
})

it("a message in pieces above what is taken is dropped whole", () => {
  const joiner = new MessageJoiner(3000)
  const results = [...splitMessage(bytesOf(5000), 1000), ...splitMessage(bytesOf(2500), 1000)].map(
    (piece) => joiner.take(piece)
  )
  expect(results.filter((message) => message !== undefined)).toEqual([bytesOf(2500)])
})

it("one append carries about a megabyte at most", async () => {
  const { store } = createTestStore()
  type State = { [key: string]: string }
  const storeDoc = await store.createDoc({ initialState: {} satisfies State })
  const inner = storeDoc.createConnection()
  const appends: number[] = []
  let online = false
  const doc = await StateSyncLogDoc.load<State>({
    connection: {
      ...inner,
      append: (args) => {
        if (!online) {
          return Promise.reject(new Error("offline"))
        }
        appends.push(args.entries.reduce((sum, bytes) => sum + bytes.length, 0))
        return inner.append(args)
      },
    },
    autoCommit: false,
  })
  const text = "y".repeat(200_000)
  for (let i = 0; i < 12; i++) {
    update(() => {
      draft(doc)[`k${i}`] = text
    })
  }
  online = true
  for (let i = 0; i < 200 && doc.getStatus().pendingTxs > 0; i++) {
    await settle()
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  expect(doc.getStatus().pendingTxs).toBe(0)
  expect(appends.length).toBeGreaterThan(1)
  expect(Math.max(...appends)).toBeLessThanOrEqual(1024 * 1024 + 200_100)
  doc.dispose()
})
