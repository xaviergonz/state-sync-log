import { afterEach, beforeEach, expect, it, vi } from "vitest"
import type { StateSyncLogConnection } from "../../src/contracts/connection"
import { StateSyncLogStore } from "../../src/index"
import { StateSyncLogProtocolClient, StateSyncLogProtocolServer } from "../../src/protocol"
import { decodeMessage, encodeMessage } from "../../src/protocol/wire"
import { codeOf, loadDoc, writeHistoryOf } from "../utils"
import { createLink, sentMessages } from "./testLink"

const KB = 1024

type LinkOptions = {
  /** KB per second towards the client, and towards the server. */
  down?: number
  up?: number
  /** Between these two seconds nothing arrives: it waits. */
  stall?: [from: number, to: number]
  /** Whether a message to the server is lost. */
  lose?: (message: Uint8Array) => boolean
  heartbeatMs?: number
  initialState?: "open" | "connecting"
  /** Without `onUnresponsive`. */
  unwatched?: boolean
}

/** The real client and the real server, over a link that carries so many KB per second. */
async function overLink(options: LinkOptions = {}) {
  const { down = 1000, up = 1000, stall, lose } = options
  const store = new StateSyncLogStore()
  const storeDoc = await store.createDoc({ initialState: {} })
  const { docId } = storeDoc
  const { docId: hungDocId } = await store.createDoc({ initialState: {} })
  const at = await writeHistoryOf(storeDoc)
  const start = performance.now()
  const seconds = () => (performance.now() - start) / 1000

  type Listener = (message: Uint8Array) => void
  function pipe(kbPerSecond: number, loses?: (message: Uint8Array) => boolean) {
    const listeners = new Set<Listener>()
    let freeAt = start
    return {
      send(message: Uint8Array) {
        freeAt = Math.max(freeAt, performance.now()) + (message.length / KB / kbPerSecond) * 1000
        if (stall && freeAt > start + stall[0] * 1000 && freeAt < start + stall[1] * 1000) {
          freeAt = start + stall[1] * 1000
        }
        if (loses?.(message)) return
        setTimeout(() => {
          for (const listener of [...listeners]) listener(message)
        }, freeAt - performance.now())
      },
      onMessage(listener: Listener) {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
    }
  }
  const toClient = pipe(down)
  const toServer = pipe(up, lose)

  const server = new StateSyncLogProtocolServer({
    channel: { send: toClient.send, onMessage: toServer.onMessage },
    store,
    // the calls of this document get no answer
    access: (id) => (id === hungDocId ? new Promise<never>(() => {}) : {}),
  })
  const onUnresponsive = vi.fn(() => client.notifyClose())
  const client: StateSyncLogProtocolClient = new StateSyncLogProtocolClient({
    channel: { send: toServer.send, onMessage: toClient.onMessage },
    onUnresponsive: options.unwatched ? undefined : onUnresponsive,
    heartbeatMs: options.heartbeatMs,
    initialState: options.initialState,
  })

  /** How many seconds the server takes to read each chunk, in the order they are asked for. */
  const readSeconds: number[] = []
  const getBlob = store.storage.getBlob.bind(store.storage)
  store.storage.getBlob = async (...args) => {
    const wait = readSeconds.shift() ?? 0
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait * 1000))
    return getBlob(...args)
  }
  const direct = storeDoc.createConnection()
  await direct.putBlobs({
    ...at,
    blobs: [
      { key: "small", bytes: new Uint8Array(10) },
      { key: "big", bytes: new Uint8Array(200 * KB) },
    ],
  })

  let seq = 0
  const append = (connection: StateSyncLogConnection, from: string, bytes: number) =>
    connection.append({
      ...at,
      version: 1,
      client: from,
      firstSeq: ++seq,
      baseIndex: 0,
      entries: [new Uint8Array(bytes)],
    })
  const pushing: ReturnType<typeof setInterval>[] = []
  return {
    client,
    connection: client.createConnection(docId),
    onUnresponsive,
    readSeconds,
    upload: (bytes: number) => append(client.createConnection(docId), "us", bytes),
    /** A call the server reads and never answers. */
    askForNothing: () => client.createConnection(hungDocId).getBlobs(["small"]),
    /** Another client that writes, and whose writes are pushed to this one. */
    pushEvery(everySeconds: number, bytes: number) {
      pushing.push(setInterval(() => void append(direct, "other", bytes), everySeconds * 1000))
    },
    /** How a call ends and in which second, waiting for it up to `max` seconds more. */
    async endOf(call: Promise<unknown>, max = 1000): Promise<{ how: string; at: number }> {
      let how = "waiting"
      call.then(
        () => {
          how = "answered"
        },
        (error: Error) => {
          how = error.message
        }
      )
      const until = seconds() + max
      while (how === "waiting" && seconds() < until) await vi.advanceTimersByTimeAsync(500)
      return { how, at: seconds() }
    },
    async stop() {
      for (const timer of pushing) clearInterval(timer)
      client.dispose()
      server.dispose()
      await store.dispose()
    },
  }
}

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

it.each([20, 5, 2, 1])("an answer of 200 KB arrives at %i KB/s", async (down) => {
  const link = await overLink({ down })
  const { how, at } = await link.endOf(link.connection.getBlobs(["big"]))
  expect(how).toBe("answered")
  expect(at).toBeGreaterThan(200 / down)
  expect(link.onUnresponsive).not.toHaveBeenCalled()
  await link.stop()
})

it("and with nothing but the call to keep the heartbeat going", async () => {
  const link = await overLink({ down: 5, unwatched: true })
  expect((await link.endOf(link.connection.getBlobs(["big"]))).how).toBe("answered")
  await link.stop()
})

it.each([20, 5, 2, 1])("an append of 900 KB arrives at %i KB/s", async (up) => {
  const link = await overLink({ up })
  const { how, at } = await link.endOf(link.upload(900 * KB))
  expect(how).toBe("answered")
  expect(at).toBeGreaterThan(900 / up)
  expect(link.onUnresponsive).not.toHaveBeenCalled()
  await link.stop()
})

it("an answer that waits behind the pushes of others arrives", async () => {
  const link = await overLink({ down: 10 })
  link.connection.subscribe(() => {})
  link.pushEvery(0.02, 8 * KB)
  await vi.advanceTimersByTimeAsync(1000)
  // some 400 KB of pushes ahead of it
  const { how, at } = await link.endOf(link.connection.getBlobs(["small"]))
  expect(how).toBe("answered")
  expect(at).toBeGreaterThan(35)
  await link.stop()
})

it.each([
  ["long pushes", 20 * KB, 10],
  ["short pushes", KB, 1],
])("a call that gets no answer ends, with %s arriving", async (_, bytes, every) => {
  const link = await overLink()
  link.connection.subscribe(() => {})
  link.pushEvery(every, bytes)
  const { how, at } = await link.endOf(link.askForNothing())
  expect(how).toBe("getBlobs timed out")
  expect(at).toBeLessThan(120)
  expect(link.onUnresponsive).not.toHaveBeenCalled()
  await link.stop()
})

it("a call that gets no answer ends when many pings were lost before it", async () => {
  let pings = 0
  const link = await overLink({
    lose: (message) => decodeMessage(message)?.type === "ping" && ++pings % 3 === 0,
  })
  link.connection.subscribe(() => {})
  link.pushEvery(5, KB)
  await vi.advanceTimersByTimeAsync(1200_000)
  expect(pings).toBeGreaterThan(50)
  const { how, at } = await link.endOf(link.askForNothing())
  expect(how).toBe("getBlobs timed out")
  expect(at - 1200).toBeLessThan(150)
  await link.stop()
})

it("a call that gets no answer ends, with pushes that no listener asked for", async () => {
  // the server did not hear that the listener left
  const link = await overLink({ lose: (message) => decodeMessage(message)?.type === "unsubscribe" })
  link.connection.subscribe(() => {})()
  link.pushEvery(5, KB)
  const { how, at } = await link.endOf(link.askForNothing())
  expect(how).toBe("getBlobs timed out")
  expect(at).toBeLessThan(120)
  await link.stop()
})

it("the time the server has to answer starts when it has the call, not when it is made", async () => {
  const link = await overLink({ up: 20, down: 5 })
  const upload = link.upload(900 * KB) // 45 s
  link.readSeconds.push(20)
  // waits for the upload, and then the server takes 20 s and its answer 40 s
  const { how, at } = await link.endOf(link.connection.getBlobs(["big"]))
  expect(how).toBe("answered")
  expect(at).toBeGreaterThan(100)
  await upload
  await link.stop()
})

it("nor when the client connects, for a call made before", async () => {
  const link = await overLink({ up: 20, down: 5, initialState: "connecting" })
  // the client pings for its sessions as soon as it connects, ahead of the calls
  link.connection.joinEphemeral!("session", () => {})
  const upload = link.upload(900 * KB)
  link.readSeconds.push(2)
  const answer = link.connection.getBlobs(["big"])
  await vi.advanceTimersByTimeAsync(1000)
  link.client.notifyOpen()
  expect((await link.endOf(answer)).how).toBe("answered")
  await upload
  await link.stop()
})

it("the pings for a call do not replace a channel that would have been left alone", async () => {
  const link = await overLink({ stall: [19.5, 45] })
  link.readSeconds.push(25, 19)
  const slow = link.connection.getBlobs(["small"])
  const other = link.connection.getBlobs(["small"])
  const { how, at } = await link.endOf(slow)
  expect(how).toBe("answered")
  expect(at).toBeGreaterThanOrEqual(45)
  await other
  expect(link.onUnresponsive).not.toHaveBeenCalled()
  await link.stop()
})

it("a link that dies halfway through an answer is noticed", async () => {
  const link = await overLink({ down: 5, stall: [20, 100_000] })
  const { how, at } = await link.endOf(link.connection.getBlobs(["big"]))
  expect(how).not.toBe("answered")
  expect(how).not.toBe("waiting")
  expect(at).toBeLessThanOrEqual(60)
  await link.stop()
})

it("without a heartbeat, only the answers give time", async () => {
  const link = await overLink({ down: 5, heartbeatMs: 0 })
  const { how, at } = await link.endOf(link.connection.getBlobs(["big"]))
  expect(how).toBe("getBlobs timed out")
  expect(at).toBeCloseTo(30, 0)
  await link.stop()
})

it("a piece that is dropped gives no time", async () => {
  const link = createLink()
  const client = new StateSyncLogProtocolClient({ channel: link.client })
  let how = "waiting"
  void codeOf(client.createConnection("doc").getBlobs(["key"])).then((code) => {
    how = code
  })
  for (let second = 5; second <= 30; second += 5) {
    expect(how).toBe("waiting")
    await vi.advanceTimersByTimeAsync(5000)
    // the middle of a message whose first piece never came
    link.client.receive(new Uint8Array([0xff, 0, 1, 2, 3]))
  }
  expect(how).toBe("unavailable")
  client.dispose()
})

it("the server says once per second at most that a long message is arriving", async () => {
  const link = createLink()
  const store = new StateSyncLogStore()
  const server = new StateSyncLogProtocolServer({ channel: link.server, store })
  const said = () => sentMessages(link.server).map((message) => message?.type)
  const piece = (flags: number) => link.server.receive(new Uint8Array([0xff, flags, 1, 2, 3]))

  piece(0) // of a message whose first piece never came
  link.server.receive(encodeMessage({ type: "unsubscribe", docId: "doc" }))
  expect(said()).toEqual([])

  piece(1)
  piece(0)
  await vi.advanceTimersByTimeAsync(999)
  piece(0)
  expect(said()).toEqual(["receiving"])
  await vi.advanceTimersByTimeAsync(1)
  piece(0)
  expect(said()).toEqual(["receiving", "receiving"])
  await vi.advanceTimersByTimeAsync(1000)
  piece(2) // the last one: what it completes is answered, or not, by itself
  expect(said()).toEqual(["receiving", "receiving"])
  server.dispose()
  await store.dispose()
})

it("a document that loads while the client connects reads once", async () => {
  const store = new StateSyncLogStore()
  const storeDoc = await store.createDoc({ initialState: { n: 1 } })
  const link = createLink()
  const server = new StateSyncLogProtocolServer({ channel: link.server, store })
  const client = new StateSyncLogProtocolClient({
    channel: link.client,
    initialState: "connecting",
  })
  const loading = loadDoc<{ n: number }>({ connection: client.createConnection(storeDoc.docId) })
  await vi.advanceTimersByTimeAsync(1000)
  client.notifyOpen()
  const doc = await loading
  expect(doc.getSyncedState()).toEqual({ n: 1 })
  const reads = sentMessages(link.client).filter(
    (message) => message?.type === "request" && message.method === "sync"
  )
  expect(reads).toHaveLength(1)
  doc.dispose()
  client.dispose()
  server.dispose()
  await store.dispose()
})
