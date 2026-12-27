import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { type StateSyncLogPush, StateSyncLogStore } from "../../src/index"
import {
  refuseWebSocket,
  StateSyncLogWebSocketClient,
  type StateSyncLogWebSocketEvent,
  type StateSyncLogWebSocketLike,
  StateSyncLogWebSocketServer,
} from "../../src/websocket"
import { backoff, type StateSyncLogRetry } from "../../src/websocket/backoff"
import { webSocketChannel } from "../../src/websocket/websocket"
import { appendArgs, codeOf, headOf } from "../utils"

type EventType = "open" | "message" | "close" | "error"
type Listener = (event: StateSyncLogWebSocketEvent) => void

/** The standard interface and nothing else. The test plays the network. */
class FakeWebSocket implements StateSyncLogWebSocketLike {
  static created: FakeWebSocket[] = []
  static failToConstruct = false

  binaryType = "blob"
  readyState = 0
  bufferedAmount = 0
  sent: Uint8Array[] = []
  /** The other end of the socket, if the test gave it one. */
  peer?: FakeWebSocket
  private readonly listeners = new Map<EventType, Set<Listener>>()

  constructor(readonly url = "") {
    if (FakeWebSocket.failToConstruct) throw new Error("invalid url")
    FakeWebSocket.created.push(this)
  }

  send(data: Uint8Array): void {
    if (this.readyState !== 1) throw new Error("not open")
    this.sent.push(data)
    const peer = this.peer
    // as on a real socket: a copy, in an ArrayBuffer, later
    if (peer) queueMicrotask(() => peer.dispatch("message", { data: data.slice().buffer }))
  }

  close(code?: number, reason?: string): void {
    if (this.readyState === 3) return
    this.readyState = 3
    const { peer } = this
    queueMicrotask(() => {
      this.dispatch("close", { code, reason })
      // a close with a code is one the test wants the other end to see
      if (code !== undefined && peer && peer.readyState !== 3) {
        peer.readyState = 3
        peer.dispatch("close", { code, reason })
      }
    })
  }

  addEventListener(type: EventType, listener: Listener): void {
    let listeners = this.listeners.get(type)
    if (!listeners) this.listeners.set(type, (listeners = new Set()))
    listeners.add(listener)
  }

  removeEventListener(type: EventType, listener: Listener): void {
    this.listeners.get(type)?.delete(listener)
  }

  dispatch(type: EventType, event: { data?: unknown; code?: number; reason?: string } = {}): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener({ type, ...event })
  }

  // --- what the network does ---

  open(): void {
    this.readyState = 1
    this.dispatch("open")
  }

  drop(): void {
    this.readyState = 3
    this.dispatch("close")
  }

  /** An error and then the close, as the socket of "ws" does: unheard, the error is thrown. */
  fail(): void {
    if (!this.listeners.get("error")?.size) throw new Error("Unhandled 'error' event")
    this.dispatch("error")
    this.drop()
  }
}

const bytes = (...values: number[]) => new Uint8Array(values)

async function flush(): Promise<void> {
  for (let i = 0; i < 100; i++) await Promise.resolve()
}

const lastSocket = () => FakeWebSocket.created[FakeWebSocket.created.length - 1]

beforeEach(() => {
  FakeWebSocket.created = []
  FakeWebSocket.failToConstruct = false
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe("the channel of a WebSocket", () => {
  it("sends and receives binary messages", () => {
    const socket = new FakeWebSocket()
    const channel = webSocketChannel(socket)
    expect(socket.binaryType).toBe("arraybuffer")

    const received: Uint8Array[] = []
    const unsubscribe = channel.onMessage((message) => received.push(message))
    const padded = bytes(0, 0, 4, 5, 0)
    socket.dispatch("message", { data: bytes(1, 2, 3).buffer })
    socket.dispatch("message", { data: padded.subarray(2, 4) }) // e.g. a Node Buffer
    socket.dispatch("message", { data: new DataView(bytes(6).buffer) })
    socket.dispatch("message", { data: "text" })
    socket.dispatch("message")
    expect(received).toEqual([bytes(1, 2, 3), bytes(4, 5), bytes(6)])
    for (const message of received) expect(message).toBeInstanceOf(Uint8Array)

    unsubscribe()
    socket.dispatch("message", { data: bytes(7).buffer })
    expect(received).toHaveLength(3)
  })

  it("throws when the socket is not open, and reports the unsent bytes", () => {
    const socket = new FakeWebSocket()
    const channel = webSocketChannel(socket)
    expect(() => channel.send(bytes(1))).toThrow()
    socket.open()
    channel.send(bytes(1))
    expect(socket.sent).toEqual([bytes(1)])
    socket.bufferedAmount = 42
    expect(channel.unsentBytes).toBe(42)
  })
})

describe("an error of the socket", () => {
  it("is heard by a client, which retries when the close comes", async () => {
    const client = new StateSyncLogWebSocketClient({ url: "ws://x", WebSocket: FakeWebSocket })
    await flush()
    const first = lastSocket()
    expect(() => first.fail()).not.toThrow()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(lastSocket()).not.toBe(first)
    client.close()
  })

  it("is heard by a client that was closed while the socket was still connecting", async () => {
    const client = new StateSyncLogWebSocketClient({ url: "ws://x", WebSocket: FakeWebSocket })
    await flush()
    const socket = lastSocket()
    client.close()
    // the handshake that was cancelled ends with an error
    expect(() => socket.fail()).not.toThrow()
  })

  it("is heard by a server, also after it was closed", () => {
    const store = new StateSyncLogStore()
    const socket = new FakeWebSocket()
    socket.open()
    const server = new StateSyncLogWebSocketServer({
      socket,
      store,
    })
    server.dispose()
    expect(() => socket.fail()).not.toThrow()
    store.dispose()
  })
})

describe("StateSyncLogWebSocketClient", () => {
  /** A store whose documents are served to every socket the client opens. */
  async function setup(
    options: Partial<ConstructorParameters<typeof StateSyncLogWebSocketClient>[0]> = {}
  ) {
    const store = new StateSyncLogStore()
    // these tests count timers: not the one of the store
    store.dispose()
    const storeDoc = await store.createDoc({ initialState: {} })
    const client = new StateSyncLogWebSocketClient({
      url: "ws://test/sync",
      WebSocket: FakeWebSocket,
      ...options,
    })
    await flush()

    /** The server accepts the socket the client is waiting on. */
    function accept(): FakeWebSocket {
      const socket = lastSocket()
      const serverSocket = new FakeWebSocket()
      FakeWebSocket.created.pop()
      serverSocket.readyState = 1
      socket.peer = serverSocket
      serverSocket.peer = socket
      new StateSyncLogWebSocketServer({
        socket: serverSocket,
        store,
      })
      socket.open()
      return socket
    }

    return { store, storeDoc, client, accept }
  }

  it("holds the calls made before the first attempt ends, then sends them", async () => {
    const { client, storeDoc, accept } = await setup()
    const connection = client.createConnection(storeDoc.docId)
    expect(connection.docId).toBe(storeDoc.docId)
    const pushes: StateSyncLogPush[] = []
    connection.subscribe((push) => pushes.push(push))
    const head = headOf(connection)
    await flush()
    expect(FakeWebSocket.created).toHaveLength(1)
    expect(lastSocket().url).toBe("ws://test/sync")
    expect(lastSocket().binaryType).toBe("arraybuffer")
    expect(lastSocket().sent).toEqual([])

    accept()
    expect((await head)?.headVersion).toBe(1)
    // the read went after the subscribe: it missed nothing
    expect(pushes).toEqual([])

    await storeDoc.createConnection().append(await appendArgs(storeDoc, [bytes(1)]))
    await flush()
    expect(pushes.map((push) => push.kind)).toEqual(["entries"])
  })

  it("fails the calls made before the first attempt ends if it fails", async () => {
    const { client, storeDoc, accept } = await setup()
    const connection = client.createConnection(storeDoc.docId)
    const call = headOf(connection)
    lastSocket().drop()
    expect(await codeOf(call)).toBe("unavailable")
    // from here on calls fail at once, until a socket opens
    expect(await codeOf(headOf(connection))).toBe("unavailable")

    await vi.advanceTimersByTimeAsync(500)
    expect(FakeWebSocket.created).toHaveLength(2)
    expect(await codeOf(headOf(connection))).toBe("unavailable")
    accept()
    expect((await headOf(connection))?.headVersion).toBe(1)
  })

  it("carries several documents over one socket", async () => {
    const { client, store, storeDoc, accept } = await setup()
    const otherDoc = await store.createDoc({ initialState: {} })
    accept()
    const a = client.createConnection(storeDoc.docId)
    const b = client.createConnection(otherDoc.docId)
    await a.append(await appendArgs(storeDoc, [bytes(1)]))
    expect((await headOf(a))?.lastIndex).toBe(1)
    expect((await headOf(b))?.lastIndex).toBe(0)
    expect(
      await client
        .createConnection("missing")
        .sync({ version: 1, write: true, at: "head", clients: [], limit: 1 })
    ).toMatchObject({ kind: "notFound" })
    expect(FakeWebSocket.created).toHaveLength(1)
  })

  it("waits what `retry` says, telling it the attempt and how long it has been failing", async () => {
    const calls: { attempt: number; elapsedMs: number }[] = []
    await setup({
      retry: (info) => {
        calls.push(info)
        return info.attempt * 100
      },
    })
    for (const wait of [100, 200, 300]) {
      const count = FakeWebSocket.created.length
      lastSocket().drop()
      await vi.advanceTimersByTimeAsync(wait - 1)
      expect(FakeWebSocket.created).toHaveLength(count)
      await vi.advanceTimersByTimeAsync(1)
      expect(FakeWebSocket.created).toHaveLength(count + 1)
    }
    expect(calls).toEqual([
      { attempt: 1, elapsedMs: 0 },
      { attempt: 2, elapsedMs: 100 },
      { attempt: 3, elapsedMs: 300 },
    ])
  })

  it("tells `retry` the code and the reason the server closed the socket with", async () => {
    const calls: object[] = []
    await setup({
      retry: (info) => {
        calls.push(info)
        return info.closeCode === 4401 ? false : 100
      },
    })
    const refused = lastSocket()
    refused.readyState = 3
    refused.dispatch("close", { code: 4401, reason: "unauthorized" })
    expect(calls).toEqual([
      { attempt: 1, elapsedMs: 0, closeCode: 4401, closeReason: "unauthorized" },
    ])
    // it gave up: the application logs in again and tells it to reconnect
    const count = FakeWebSocket.created.length
    await vi.advanceTimersByTimeAsync(60_000)
    expect(FakeWebSocket.created).toHaveLength(count)
  })

  it("does not connect again when the server refuses it, until it is told to", async () => {
    const retries: object[] = []
    const refusals: (string | undefined)[] = []
    const { client } = await setup({
      retry: (info) => {
        retries.push(info)
        return 100
      },
      onRefused: (reason) => refusals.push(reason),
    })
    const clientSide = lastSocket()
    const serverSide = new FakeWebSocket()
    FakeWebSocket.created.pop()
    serverSide.readyState = 1
    serverSide.peer = clientSide
    clientSide.open()
    const count = FakeWebSocket.created.length

    refuseWebSocket(serverSide, "log in again")
    await vi.advanceTimersByTimeAsync(60_000)
    expect(refusals).toEqual(["log in again"])
    expect(retries).toEqual([])
    expect(FakeWebSocket.created).toHaveLength(count)

    // e.g. once the user has logged in
    client.reconnect()
    await vi.advanceTimersByTimeAsync(0)
    expect(FakeWebSocket.created).toHaveLength(count + 1)
  })

  it("makes retry functions with backoff", () => {
    const waits = (retry: StateSyncLogRetry, attempts: number, elapsedMs = 0) =>
      Array.from({ length: attempts }, (_, i) => retry({ attempt: i + 1, elapsedMs }))

    const random = vi.spyOn(Math, "random").mockReturnValue(0.5)
    expect(waits(backoff(), 4)).toEqual([375, 750, 1500, 3000])
    expect(waits(backoff({ jitter: 0 }), 8)).toEqual([
      500, 1000, 2000, 4000, 8000, 16_000, 30_000, 30_000,
    ])
    expect(waits(backoff({ minMs: 100, maxMs: 350, jitter: 0 }), 4)).toEqual([100, 200, 350, 350])
    expect(waits(backoff({ minMs: 2000, factor: 1, jitter: 0 }), 3)).toEqual([2000, 2000, 2000])
    expect(waits(backoff({ minMs: 100, maxRetries: 2, jitter: 0 }), 3)).toEqual([100, 200, false])

    const forAMinute = backoff({ maxElapsedMs: 60_000, jitter: 0 })
    expect(forAMinute({ attempt: 3, elapsedMs: 59_999 })).toBe(2000)
    expect(forAMinute({ attempt: 3, elapsedMs: 60_000 })).toBe(false)

    const jittered = backoff({ minMs: 1000, jitter: 0.5 })
    random.mockReturnValue(0)
    expect(jittered({ attempt: 4, elapsedMs: 0 })).toBe(8000)
    random.mockReturnValue(0.5)
    expect(jittered({ attempt: 4, elapsedMs: 0 })).toBe(6000)
    random.mockReturnValue(0.999)
    expect(jittered({ attempt: 4, elapsedMs: 0 })).toBeCloseTo(4004)
    random.mockRestore()
  })

  it("gives up when `retry` returns false, until it is told to reconnect", async () => {
    const { client, storeDoc, accept } = await setup({
      retry: ({ attempt }) => (attempt < 3 ? 100 : false),
    })
    const connection = client.createConnection(storeDoc.docId)
    lastSocket().drop()
    await vi.advanceTimersByTimeAsync(100)
    lastSocket().drop()
    await vi.advanceTimersByTimeAsync(100)
    lastSocket().drop()
    expect(FakeWebSocket.created).toHaveLength(3)

    await vi.advanceTimersByTimeAsync(600_000)
    expect(FakeWebSocket.created).toHaveLength(3)
    expect(await codeOf(headOf(connection))).toBe("unavailable")

    client.reconnect()
    await flush()
    expect(FakeWebSocket.created).toHaveLength(4)
    accept()
    expect((await headOf(connection))?.headVersion).toBe(1)

    // counts from one again
    lastSocket().drop()
    await vi.advanceTimersByTimeAsync(100)
    expect(FakeWebSocket.created).toHaveLength(5)
  })

  it("reconnects at once when told to while it waits, and not while a socket is up", async () => {
    const { client, accept } = await setup({ retry: () => 10_000 })
    client.reconnect()
    await flush()
    expect(FakeWebSocket.created).toHaveLength(1)

    lastSocket().drop()
    await vi.advanceTimersByTimeAsync(1000)
    expect(FakeWebSocket.created).toHaveLength(1)
    client.reconnect()
    await flush()
    expect(FakeWebSocket.created).toHaveLength(2)

    // the wait that was cancelled does not make another socket
    accept()
    await vi.advanceTimersByTimeAsync(20_000)
    client.reconnect()
    await flush()
    expect(FakeWebSocket.created).toHaveLength(2)

    client.close()
    client.reconnect()
    await flush()
    expect(FakeWebSocket.created).toHaveLength(2)
  })

  it("opens one socket, not two, when `retry` itself tells it to reconnect", async () => {
    let reconnect = () => {}
    const { client } = await setup({
      retry: () => {
        reconnect()
        return 1000
      },
    })
    reconnect = () => client.reconnect()
    lastSocket().drop()
    await flush()
    expect(FakeWebSocket.created).toHaveLength(2)

    // the wait that `retry` asked for does not open another one beside it
    await vi.advanceTimersByTimeAsync(5000)
    expect(FakeWebSocket.created).toHaveLength(2)
    client.close()
  })

  it("counts the attempts from one again once the server has answered", async () => {
    const { accept, client, storeDoc } = await setup({ retry: ({ attempt }) => attempt * 100 })
    lastSocket().drop()
    await vi.advanceTimersByTimeAsync(100)
    lastSocket().drop()
    await vi.advanceTimersByTimeAsync(200)
    expect(FakeWebSocket.created).toHaveLength(3)

    const socket = accept()
    await headOf(client.createConnection(storeDoc.docId))
    socket.drop()
    await vi.advanceTimersByTimeAsync(100)
    expect(FakeWebSocket.created).toHaveLength(4)
  })

  it("counts them from one again once a socket has stayed open, with nothing said", async () => {
    await setup({ retry: ({ attempt }) => attempt * 100, heartbeatMs: 0 })
    lastSocket().drop()
    await vi.advanceTimersByTimeAsync(100)
    lastSocket().open()
    await vi.advanceTimersByTimeAsync(5000)
    lastSocket().drop()
    await vi.advanceTimersByTimeAsync(100)
    expect(FakeWebSocket.created).toHaveLength(3)
  })

  it("goes on waiting longer when the server accepts the socket and closes it", async () => {
    const calls: number[] = []
    await setup({
      retry: ({ attempt }) => {
        calls.push(attempt)
        return attempt * 100
      },
    })
    for (const wait of [100, 200, 300]) {
      const count = FakeWebSocket.created.length
      // accepted, and closed before a word
      lastSocket().open()
      lastSocket().drop()
      await vi.advanceTimersByTimeAsync(wait - 1)
      expect(FakeWebSocket.created).toHaveLength(count)
      await vi.advanceTimersByTimeAsync(1)
      expect(FakeWebSocket.created).toHaveLength(count + 1)
    }
    expect(calls).toEqual([1, 2, 3])
  })

  it("waits 500 ms at first by default, and 30 s at most, less a random part", async () => {
    const random = vi.spyOn(Math, "random").mockReturnValue(0)
    await setup()
    let wait = 500
    for (let i = 0; i < 8; i++) {
      const count = FakeWebSocket.created.length
      lastSocket().drop()
      await vi.advanceTimersByTimeAsync(wait - 1)
      expect(FakeWebSocket.created).toHaveLength(count)
      await vi.advanceTimersByTimeAsync(1)
      expect(FakeWebSocket.created).toHaveLength(count + 1)
      wait = Math.min(wait * 2, 30_000)
    }
    expect(wait).toBe(30_000)

    // half of the wait at most is taken away
    random.mockReturnValue(0.5)
    const count = FakeWebSocket.created.length
    lastSocket().drop()
    await vi.advanceTimersByTimeAsync(22_499)
    expect(FakeWebSocket.created).toHaveLength(count)
    await vi.advanceTimersByTimeAsync(1)
    expect(FakeWebSocket.created).toHaveLength(count + 1)
    random.mockRestore()
  })

  it("tells the documents about a dropped socket and subscribes again on the next", async () => {
    const { client, storeDoc, accept } = await setup({ retry: () => 100 })
    const connection = client.createConnection(storeDoc.docId)
    const pushes: StateSyncLogPush[] = []
    connection.subscribe((push) => pushes.push(push))
    const first = accept()
    await flush()

    const inFlight = headOf(connection)
    first.drop()
    expect(await codeOf(inFlight)).toBe("unavailable")
    expect(pushes).toEqual([{ kind: "behind" }, { kind: "disconnected" }])

    await vi.advanceTimersByTimeAsync(100)
    accept()
    await flush()
    await storeDoc.createConnection().append(await appendArgs(storeDoc, [bytes(1)]))
    await flush()
    expect(pushes.map((push) => push.kind)).toEqual(["behind", "disconnected", "behind", "entries"])
    expect(FakeWebSocket.created).toHaveLength(2)
  })

  it("asks for the url on every attempt", async () => {
    let token = 0
    const { accept, client, storeDoc } = await setup({
      url: async () => `ws://test/sync?token=${++token}`,
      retry: () => 100,
    })
    expect(lastSocket().url).toBe("ws://test/sync?token=1")
    lastSocket().drop()
    await vi.advanceTimersByTimeAsync(100)
    expect(lastSocket().url).toBe("ws://test/sync?token=2")
    accept()
    expect((await headOf(client.createConnection(storeDoc.docId)))?.headVersion).toBe(1)
  })

  it("retries when the url or the socket cannot be made", async () => {
    let fail = true
    const { client, storeDoc, accept } = await setup({
      url: () => {
        if (fail) throw new Error("no token")
        return "ws://test/sync"
      },
      retry: () => 100,
    })
    expect(FakeWebSocket.created).toHaveLength(0)
    expect(await codeOf(headOf(client.createConnection(storeDoc.docId)))).toBe("unavailable")

    fail = false
    FakeWebSocket.failToConstruct = true
    await vi.advanceTimersByTimeAsync(100)
    expect(FakeWebSocket.created).toHaveLength(0)

    FakeWebSocket.failToConstruct = false
    await vi.advanceTimersByTimeAsync(100)
    expect(FakeWebSocket.created).toHaveLength(1)
    accept()
    expect((await headOf(client.createConnection(storeDoc.docId)))?.headVersion).toBe(1)
  })

  describe("heartbeat", () => {
    async function connected(options: Parameters<typeof setup>[0] = {}) {
      const context = await setup(options)
      const connection = context.client.createConnection(context.storeDoc.docId)
      const pushes: StateSyncLogPush[] = []
      connection.subscribe((push) => pushes.push(push))
      const socket = context.accept()
      await flush()
      return { ...context, connection, pushes, socket }
    }

    it("replaces a socket that died without a close event", async () => {
      const { pushes, socket, accept, storeDoc } = await connected()
      // half open: what is sent goes nowhere, nothing comes, and no event says so
      socket.peer = undefined
      // and closing it does not end at once either: the close handshake gets no answer
      socket.close = () => {
        socket.readyState = 3
      }
      const sent = socket.sent.length

      await vi.advanceTimersByTimeAsync(20_000)
      expect(socket.sent.length).toBe(sent + 1) // the ping
      expect(socket.readyState).toBe(1)
      await vi.advanceTimersByTimeAsync(20_000)
      expect(socket.readyState).toBe(3)
      expect(pushes).toEqual([{ kind: "behind" }, { kind: "disconnected" }])

      // one new socket, without waiting for the "close" event of the dead one, which is not
      // a second failure when it comes
      await vi.advanceTimersByTimeAsync(1000)
      expect(FakeWebSocket.created).toHaveLength(2)
      socket.dispatch("close")
      await vi.advanceTimersByTimeAsync(1000)
      expect(FakeWebSocket.created).toHaveLength(2)
      await storeDoc.createConnection().append(await appendArgs(storeDoc, [bytes(1)]))
      accept()
      await flush()
      // the document is told to read what it missed
      expect(pushes).toEqual([{ kind: "behind" }, { kind: "disconnected" }, { kind: "behind" }])
    })

    it("leaves alone a socket whose server answers", async () => {
      const { pushes, socket } = await connected()
      await vi.advanceTimersByTimeAsync(10 * 60_000)
      expect(socket.readyState).toBe(1)
      expect(FakeWebSocket.created).toHaveLength(1)
      expect(pushes).toEqual([{ kind: "behind" }])
    })

    it("sends a ping at every beat while a document listens, also while messages come", async () => {
      // its answer says how many pushes the server sent: one that was lost is found out
      const { socket, storeDoc } = await connected()
      const sent = socket.sent.length
      const writer = storeDoc.createConnection()
      for (let i = 0; i < 12; i++) {
        await vi.advanceTimersByTimeAsync(10_000)
        await writer.append(await appendArgs(storeDoc, [bytes(i)]))
        await flush()
      }
      expect(socket.sent.length).toBe(sent + 6)
      expect(socket.readyState).toBe(1)
    })

    it("fails the calls in flight on the dead socket, so that they are tried again", async () => {
      const { connection, socket } = await connected({ callTimeoutMs: 10 * 60_000 })
      socket.peer = undefined
      const code = codeOf(headOf(connection))
      await vi.advanceTimersByTimeAsync(40_000)
      expect(await code).toBe("unavailable")
    })

    it("can be turned off", async () => {
      const { socket } = await connected({ heartbeatMs: 0 })
      expect(vi.getTimerCount()).toBe(0)
      socket.peer = undefined
      await vi.advanceTimersByTimeAsync(10 * 60_000)
      expect(socket.readyState).toBe(1)
    })

    it("takes the interval it is given", async () => {
      const { socket } = await connected({ heartbeatMs: 1000 })
      socket.peer = undefined
      await vi.advanceTimersByTimeAsync(1999)
      expect(socket.readyState).toBe(1)
      await vi.advanceTimersByTimeAsync(1)
      expect(socket.readyState).toBe(3)
    })
  })

  it("stops for good when it is closed", async () => {
    const { client, storeDoc, accept } = await setup()
    const connection = client.createConnection(storeDoc.docId)
    const pushes: StateSyncLogPush[] = []
    connection.subscribe((push) => pushes.push(push))
    const socket = accept()
    const inFlight = connection.getBlobs(["key"])

    client.close()
    client.close()
    expect(socket.readyState).toBe(3)
    expect(await codeOf(inFlight)).toBe("unavailable")
    expect(await codeOf(headOf(connection))).toBe("unavailable")
    expect(pushes).toEqual([{ kind: "behind" }, { kind: "disconnected" }])

    await vi.advanceTimersByTimeAsync(120_000)
    expect(FakeWebSocket.created).toHaveLength(1)
    expect(vi.getTimerCount()).toBe(0)
    expect(pushes).toHaveLength(2)
  })

  it("does not reconnect when it is closed while waiting to retry or for the url", async () => {
    const waiting = await setup()
    lastSocket().drop()
    waiting.client.close()
    await vi.advanceTimersByTimeAsync(120_000)
    expect(FakeWebSocket.created).toHaveLength(1)

    FakeWebSocket.created = []
    let giveUrl = (_url: string) => {}
    const asking = await setup({ url: () => new Promise<string>((resolve) => (giveUrl = resolve)) })
    const call = headOf(asking.client.createConnection("x"))
    asking.client.close()
    expect(await codeOf(call)).toBe("unavailable")
    giveUrl("ws://test/sync")
    await vi.advanceTimersByTimeAsync(120_000)
    expect(FakeWebSocket.created).toHaveLength(0)
  })

  it("passes the timeout on to the link", async () => {
    const { client } = await setup({ callTimeoutMs: 1000 })
    let code: string | undefined
    void codeOf(headOf(client.createConnection("x"))).then((result) => {
      code = result
    })
    await vi.advanceTimersByTimeAsync(999)
    expect(code).toBeUndefined()
    await vi.advanceTimersByTimeAsync(1)
    expect(code).toBe("unavailable")
  })

  it("uses the global WebSocket by default, and says so when there is none", async () => {
    vi.stubGlobal("WebSocket", FakeWebSocket)
    const client = new StateSyncLogWebSocketClient({ url: "ws://global" })
    await flush()
    expect(lastSocket().url).toBe("ws://global")
    client.close()

    vi.stubGlobal("WebSocket", undefined)
    expect(() => new StateSyncLogWebSocketClient({ url: "ws://global" })).toThrow(/WebSocket/)
  })
})
