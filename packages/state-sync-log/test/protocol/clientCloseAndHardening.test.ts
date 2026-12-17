import { describe, expect, test, vi } from "vitest"
import { encodeFrame } from "../../src/encoding/frame"
import { StateSyncLogError, StateSyncLogStore } from "../../src/index"
import type { StateSyncLogMessageChannel } from "../../src/protocol/channel"
import { StateSyncLogProtocolClient } from "../../src/protocol/client"
import { MessageJoiner, splitMessage } from "../../src/protocol/pieces"
import { StateSyncLogProtocolServer } from "../../src/protocol/server"
import { decodeMessage, PROTOCOL } from "../../src/protocol/wire"
import { backoff } from "../../src/websocket/backoff"
import {
  REFUSED_CLOSE_CODE,
  StateSyncLogWebSocketClient,
  type StateSyncLogWebSocketEvent,
  type StateSyncLogWebSocketLike,
  StateSyncLogWebSocketServer,
} from "../../src/websocket/websocket"
import { wrappedStore } from "../utils"

describe("Phase 5 protocol and websocket hardening regressions", () => {
  test("StateSyncLogProtocolClient.close unsubscribes from channel, drops pieces, and ignores notifyOpen", async () => {
    let channelUnsubscribed = false
    let deliver: (msg: Uint8Array) => void = () => {}
    const sent: Uint8Array[] = []
    const channel: StateSyncLogMessageChannel = {
      send: (msg) => sent.push(msg),
      onMessage: (listener) => {
        deliver = listener
        return () => {
          channelUnsubscribed = true
        }
      },
    }

    const client = new StateSyncLogProtocolClient({ channel, heartbeatMs: 0 })
    const conn = client.createConnection("doc-1")
    const received: unknown[] = []
    conn.subscribe((push) => received.push(push))

    // Feed an incomplete piece, then close
    deliver(new Uint8Array([0xff, 1, 1, 2, 3]))
    const pending = conn.getBlobs(["k"])
    client.dispose()

    expect(channelUnsubscribed).toBe(true)
    await expect(pending).rejects.toMatchObject({ code: "unavailable" })
    // notifyOpen after close is a no-op
    const sentBefore = sent.length
    client.notifyOpen()
    expect(sent.length).toBe(sentBefore)
    await expect(conn.getBlobs(["k"])).rejects.toMatchObject({ code: "unavailable" })
  })

  test("splitMessage rejects non-positive/NaN maxBytes and MessageJoiner copies pieces defensively", () => {
    expect(() => splitMessage(new Uint8Array([1, 2, 3]), 0)).toThrow(TypeError)
    expect(() => splitMessage(new Uint8Array([1, 2, 3]), Number.NaN)).toThrow(TypeError)

    const payload = new Uint8Array([10, 20, 30, 40, 50, 60])
    const pieces = splitMessage(payload, 4)
    expect(pieces.length).toBeGreaterThan(1)

    const joiner = new MessageJoiner()
    // Simulate a channel reusing the same buffer across deliveries
    const shared = new Uint8Array(10)
    let result: Uint8Array | undefined
    for (const piece of pieces) {
      shared.set(piece, 0)
      result = joiner.take(shared.subarray(0, piece.length))
      shared.fill(0xff)
    }
    expect(result).toEqual(payload)
    // Non-Uint8Array resets joiner and returns undefined
    expect(joiner.take("bad" as unknown as Uint8Array)).toBeUndefined()
  })

  test("cross-protocol PONG omits pushCount and does not trigger spurious behind push", () => {
    const foreignPong = encodeFrame([7, 999], PROTOCOL + 1)
    expect(decodeMessage(foreignPong)).toEqual({ type: "pong" })
  })

  test("StateSyncLogProtocolServer skips RPC invoke if closed while open() is pending", async () => {
    let resolveAccess: ((access: { readOnly?: boolean }) => void) | undefined
    let syncCalled = false
    const store = new StateSyncLogStore()
    try {
      const storeDoc = await store.createDoc({ initialState: {} })
      let toServer: (msg: Uint8Array) => void = () => {}
      const server = new StateSyncLogProtocolServer({
        channel: {
          send: () => {},
          onMessage: (listener) => {
            toServer = listener
            return () => {}
          },
        },
        store: wrappedStore(store, (baseConn) => ({
          ...baseConn,
          sync(args) {
            syncCalled = true
            return baseConn.sync(args)
          },
        })),
        access: () =>
          new Promise((resolve) => {
            resolveAccess = resolve
          }),
      })
      const client = new StateSyncLogProtocolClient({
        channel: {
          send: (msg) => toServer(msg),
          onMessage: () => () => {},
        },
        heartbeatMs: 0,
      })

      const call = client
        .createConnection(storeDoc.docId)
        .sync({ version: 1, write: false, at: "head", clients: [], limit: 1 })
      // `access` is asked once the server has read the document
      await vi.waitFor(() => expect(resolveAccess).toBeDefined())
      server.dispose()
      resolveAccess?.({})
      await new Promise((r) => setTimeout(r, 10))
      expect(syncCalled).toBe(false)
      client.dispose()
      await expect(call).rejects.toMatchObject({ code: "unavailable" })
    } finally {
      store.dispose()
    }
  })

  test("WebSocketServer.close detaches close listener and WebSocketClient preserves onRefused on re-entrant reconnect", async () => {
    const listeners = new Map<string, Set<(e: StateSyncLogWebSocketEvent) => void>>()
    const makeSocket = (): StateSyncLogWebSocketLike & {
      emit(type: "open" | "message" | "close", event?: Partial<StateSyncLogWebSocketEvent>): void
    } => {
      const own = new Map<string, Set<(e: StateSyncLogWebSocketEvent) => void>>()
      const socket: StateSyncLogWebSocketLike & {
        emit(type: "open" | "message" | "close", event?: Partial<StateSyncLogWebSocketEvent>): void
      } = {
        binaryType: "blob",
        readyState: 0,
        bufferedAmount: 0,
        send() {},
        close() {},
        addEventListener(type, fn) {
          let set = own.get(type)
          if (!set) {
            set = new Set()
            own.set(type, set)
          }
          set.add(fn)
          listeners.set(type, set)
        },
        removeEventListener(type, fn) {
          own.get(type)?.delete(fn)
        },
        emit(type, event = {}) {
          for (const fn of [...(own.get(type) ?? [])]) fn({ type, ...event })
        },
      }
      return socket
    }

    const serverSocket = makeSocket()
    const wsServer = new StateSyncLogWebSocketServer({
      socket: serverSocket,
      store: {
        incarnationOf: async () => null,
        doc: () => {
          throw new StateSyncLogError("notFound")
        },
      },
    })
    expect(listeners.get("close")?.size).toBe(1)
    wsServer.dispose()
    expect(listeners.get("close")?.size).toBe(0)

    const sockets: ReturnType<typeof makeSocket>[] = []
    const refused: (string | undefined)[] = []
    function MockWS(_url: string) {
      const s = makeSocket()
      sockets.push(s)
      return s
    }
    const client = new StateSyncLogWebSocketClient({
      url: "ws://example.test",
      WebSocket: MockWS as unknown as new (url: string) => StateSyncLogWebSocketLike,
      heartbeatMs: 0,
      onRefused: (reason) => refused.push(reason),
    })
    const conn = client.createConnection("d1")
    // A listener that eagerly calls reconnect() on disconnect must NOT swallow onRefused
    conn.subscribe((push) => {
      if (push.kind === "disconnected") client.reconnect()
    })
    await Promise.resolve()
    sockets[0].emit("open")
    sockets[0].emit("close", { code: REFUSED_CLOSE_CODE, reason: "forbidden" })

    expect(refused).toEqual(["forbidden"])
    expect(sockets).toHaveLength(1)
    client.close()
  })

  test("backoff handles minMs: 0 and extreme attempts without NaN", () => {
    const zero = backoff({ minMs: 0, factor: 2 })
    expect(zero({ attempt: 2000, elapsedMs: 0 })).toBe(0)

    const huge = backoff({ minMs: 500, maxMs: 10_000, factor: 2, jitter: 0 })
    expect(huge({ attempt: 5000, elapsedMs: 0 })).toBe(10_000)
  })
})
