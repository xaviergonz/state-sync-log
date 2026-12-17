import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { type StateSyncLogPush, StateSyncLogStore } from "../../src/index"
import { StateSyncLogProtocolClient } from "../../src/protocol/client"
import { StateSyncLogProtocolServer } from "../../src/protocol/server"
import { decodeMessage } from "../../src/protocol/wire"
import { appendArgs } from "../utils"

// A channel that stays up and loses a push leaves the documents behind without anybody
// knowing. The answer to a ping says how many pushes the server has sent on the channel: a
// client that has counted another number has its documents read.

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

async function setup(options: { onUnresponsive?: () => void } = {}) {
  const store = new StateSyncLogStore()
  const storeDoc = await store.createDoc({ initialState: {} })
  let toClient: (message: Uint8Array) => void = () => {}
  let toServer: (message: Uint8Array) => void = () => {}
  const link = { losePushes: 0, pings: 0 }
  const server = new StateSyncLogProtocolServer({
    channel: {
      send: (message) => {
        const kind = decodeMessage(message)?.type
        if ((kind === "push" || kind === "echo") && link.losePushes > 0) {
          link.losePushes--
          return
        }
        toClient(message)
      },
      onMessage(listener) {
        toServer = listener
        return () => {}
      },
    },
    store,
  })
  const client = new StateSyncLogProtocolClient({
    channel: {
      send: (message) => {
        if (decodeMessage(message)?.type === "ping") {
          link.pings++
        }
        toServer(message)
      },
      onMessage(listener) {
        toClient = listener
        return () => {}
      },
    },
    heartbeatMs: 1000,
    ...options,
  })
  const connection = client.createConnection(storeDoc.docId)
  const kinds: string[] = []
  const listen = () => connection.subscribe((push: StateSyncLogPush) => kinds.push(push.kind))
  let written = 0
  const write = async () => {
    const writer = storeDoc.createConnection()
    await writer.append(await appendArgs(storeDoc, [new Uint8Array([++written])]))
    await vi.advanceTimersByTimeAsync(0)
  }
  return { client, server, connection, link, kinds, listen, write }
}

it("has the documents read when a push did not get to the client", async () => {
  const { client, server, link, kinds, listen, write } = await setup()
  listen()
  await vi.advanceTimersByTimeAsync(0)
  await write()
  expect(kinds).toEqual(["entries"])

  link.losePushes = 1
  await write()
  expect(kinds).toEqual(["entries"])
  await vi.advanceTimersByTimeAsync(1000)
  expect(kinds).toEqual(["entries", "behind"])

  // told once: the count starts again from what the server says
  await vi.advanceTimersByTimeAsync(5000)
  expect(kinds).toEqual(["entries", "behind"])
  await write()
  await vi.advanceTimersByTimeAsync(1000)
  expect(kinds).toEqual(["entries", "behind", "entries"])
  client.notifyClose()
  server.dispose()
})

it("finds out also while other pushes go on coming", async () => {
  const { client, server, link, kinds, listen, write } = await setup()
  listen()
  await vi.advanceTimersByTimeAsync(0)
  link.losePushes = 1
  await write()
  // the channel is not quiet: something comes in every beat
  for (let i = 0; i < 4; i++) {
    await vi.advanceTimersByTimeAsync(500)
    await write()
  }
  expect(kinds.filter((kind) => kind === "behind")).toHaveLength(1)
  client.notifyClose()
  server.dispose()
})

it("sends no pings on a channel that carries messages when no document listens", async () => {
  const { client, server, connection, link } = await setup()
  for (let i = 0; i < 4; i++) {
    await vi.advanceTimersByTimeAsync(500)
    await connection.getBlobs(["key"])
  }
  expect(link.pings).toBe(0)
  client.notifyClose()
  server.dispose()
})

it("sends no pings on a busy channel that no document listens to, also while it watches for silence", async () => {
  let unresponsive = 0
  const { client, server, connection, link } = await setup({ onUnresponsive: () => unresponsive++ })
  for (let i = 0; i < 4; i++) {
    await vi.advanceTimersByTimeAsync(500)
    await connection.getBlobs(["key"])
  }
  expect(link.pings).toBe(0)
  expect(unresponsive).toBe(0)
  client.notifyClose()
  server.dispose()
})

it("goes on watching for silence after the last document stops listening", async () => {
  let unresponsive = 0
  const { client, server, link, listen } = await setup({ onUnresponsive: () => unresponsive++ })
  const stop = listen()
  await vi.advanceTimersByTimeAsync(0)
  stop()
  // the server stops answering
  server.dispose()
  await vi.advanceTimersByTimeAsync(5000)
  expect(link.pings).toBeGreaterThan(0)
  expect(unresponsive).toBe(1)
  client.notifyClose()
})

it("counts from nothing on a channel that opens again", async () => {
  const { client, server, kinds, listen, write } = await setup()
  listen()
  await vi.advanceTimersByTimeAsync(0)
  await write()
  await write()
  // the same link stands for a new one here: the server counts on, and the client is told
  client.notifyClose()
  client.notifyOpen()
  kinds.length = 0
  await vi.advanceTimersByTimeAsync(1000)
  expect(kinds).toEqual(["behind"])
  client.notifyClose()
  server.dispose()
})
