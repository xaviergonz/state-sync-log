import type { StateSyncLogConnection } from "../contracts/connection"
import type { StateSyncLogMessageChannel } from "../protocol/channel"
import { StateSyncLogProtocolClient } from "../protocol/client"
import {
  StateSyncLogProtocolServer,
  type StateSyncLogProtocolServerOptions,
} from "../protocol/server"
import { isArrayBuffer } from "../utils/bytes"
import { backoff, type StateSyncLogRetry } from "./backoff"

export type StateSyncLogWebSocketServerOptions = Omit<
  StateSyncLogProtocolServerOptions,
  "channel"
> & {
  socket: StateSyncLogWebSocketLike
}

/**
 * The part of the standard WebSocket interface that is used here. The WebSocket of browsers,
 * Node, Deno and Bun and the socket of the "ws" package all fit. Of "error" only that it is
 * heard matters: the "close" that follows it is what is acted on.
 */
export interface StateSyncLogWebSocketLike {
  binaryType: string
  readonly readyState: number
  readonly bufferedAmount: number
  send(data: Uint8Array): void
  close(code?: number, reason?: string): void
  addEventListener(
    type: "open" | "message" | "close" | "error",
    listener: (event: StateSyncLogWebSocketEvent) => void
  ): void
  removeEventListener(
    type: "open" | "message" | "close" | "error",
    listener: (event: StateSyncLogWebSocketEvent) => void
  ): void
}

/** What is used of the events: the `data` of a "message", the `code` and `reason` of a "close". */
export type StateSyncLogWebSocketEvent = {
  readonly type: string
  readonly data?: unknown
  readonly code?: number
  readonly reason?: string
}

export type StateSyncLogWebSocketClientOptions = {
  /** A function is called on every attempt, e.g. to put a fresh token in the url. */
  url: string | (() => string | Promise<string>)
  /** Default `globalThis.WebSocket`. */
  WebSocket?: new (
    url: string
  ) => StateSyncLogWebSocketLike
  /**
   * Called after each failed attempt to connect. Returns the milliseconds to wait before the
   * next one, or false to give up until `reconnect` is called.
   */
  retry?: StateSyncLogRetry
  /**
   * A call to the server with no answer after this long fails with "unavailable". While something
   * arrives the time starts again, until the server has had the call for this long. It also starts
   * again when the first socket opens, for a call made before. Default 30_000.
   */
  callTimeoutMs?: number
  /**
   * How long the server may be silent before ping/close. Default 20_000; 0 for no heartbeat, and
   * then only the answer to another call gives more time to a call.
   */
  heartbeatMs?: number
  /** A message longer than this is sent in pieces. Default 16_384. */
  maxMessageBytes?: number
  /**
   * Called when the server closed the socket saying not to come back
   * (`refuseWebSocket`), with the reason it gave.
   */
  onRefused?: (reason: string | undefined) => void
}

/**
 * The code a socket is closed with to tell the client not to connect again by itself.
 */
export const REFUSED_CLOSE_CODE = 4000

/**
 * Server side: closes the socket of a client telling it not to connect again by itself.
 */
export function refuseWebSocket(
  socket: Pick<StateSyncLogWebSocketLike, "close">,
  reason?: string
): void {
  socket.close(REFUSED_CLOSE_CODE, reason)
}

/** `WebSocket.OPEN` */
const OPEN = 1
/** A socket that carried nothing has worked if it stayed open for this long. */
const PROVEN_AFTER_MS = 5000
/** Maximum safe `setTimeout` delay (signed 32-bit int). */
const MAX_TIMER_MS = 2 ** 31 - 1

function closeQuietly(socket: Pick<StateSyncLogWebSocketLike, "close">): void {
  try {
    socket.close()
  } catch {
    // already closed or broken
  }
}

/**
 * A channel over anything shaped like a standard WebSocket. Sets its `binaryType` to
 * "arraybuffer". Text messages are ignored.
 */
export function webSocketChannel(socket: StateSyncLogWebSocketLike): StateSyncLogMessageChannel {
  socket.binaryType = "arraybuffer"
  // Heard for as long as the socket lives, also once nobody uses it: an "error" that nobody
  // hears is thrown by the socket of "ws", and ends the process.
  socket.addEventListener("error", ignoreError)
  return {
    send(message) {
      if (socket.readyState !== OPEN) throw new Error("the socket is not open")
      socket.send(message)
    },
    onMessage(listener) {
      const onMessage = ({ data }: StateSyncLogWebSocketEvent) => {
        if (ArrayBuffer.isView(data)) {
          listener(new Uint8Array(data.buffer, data.byteOffset, data.byteLength))
        } else if (isArrayBuffer(data)) {
          listener(new Uint8Array(data))
        }
      }
      socket.addEventListener("message", onMessage)
      return () => socket.removeEventListener("message", onMessage)
    },
    get unsentBytes() {
      return socket.bufferedAmount
    },
  }
}

function ignoreError(): void {}

/**
 * Server side of one socket: one per client that connects. Serves the documents that client asks
 * for over its socket, until the socket closes or `dispose` is called. It does not close the
 * socket.
 */
export class StateSyncLogWebSocketServer extends StateSyncLogProtocolServer {
  private readonly socket: StateSyncLogWebSocketLike
  private readonly onSocketClose: () => void

  constructor(options: StateSyncLogWebSocketServerOptions) {
    const { socket, ...rest } = options
    super({ ...rest, channel: webSocketChannel(socket) })
    this.socket = socket
    this.onSocketClose = () => this.dispose()
    socket.addEventListener("close", this.onSocketClose)
  }

  override dispose(): void {
    this.socket.removeEventListener("close", this.onSocketClose)
    super.dispose()
  }
}

type WebSocketClass = NonNullable<StateSyncLogWebSocketClientOptions["WebSocket"]>

type SocketPhase = {
  readonly socket: StateSyncLogWebSocketLike
  readonly channel: StateSyncLogMessageChannel
  readonly detach: () => void
}

/** Where the client is between attempts to connect, and in each. */
type Phase =
  /** Getting the url of the next attempt. */
  | { readonly kind: "starting" }
  | ({ readonly kind: "connecting" } & SocketPhase)
  | ({
      readonly kind: "open"
      /** When it opened, until it shows that it works. */
      unprovenSince: number | undefined
    } & SocketPhase)
  /** Reporting a failed attempt to listeners before deciding refusal vs retry. */
  | { readonly kind: "failing" }
  /** Waiting for the next attempt. */
  | { readonly kind: "waiting"; readonly timer: ReturnType<typeof setTimeout> }
  /** `retry` gave up or the server refused: until `reconnect` is called. */
  | { readonly kind: "givenUp" }
  | { readonly kind: "closed" }

/**
 * Client side. One WebSocket that carries any number of documents and reconnects by itself.
 */
export class StateSyncLogWebSocketClient {
  private readonly url: StateSyncLogWebSocketClientOptions["url"]
  private readonly WebSocketClass: WebSocketClass
  private readonly retry: StateSyncLogRetry
  private readonly onRefused: StateSyncLogWebSocketClientOptions["onRefused"]
  /** One client for the channel, whatever socket is behind it. */
  private readonly client: StateSyncLogProtocolClient
  private messageListener: ((message: Uint8Array) => void) | null = null
  private phase: Phase = { kind: "starting" }
  private failures = 0
  private failingSince = 0

  constructor(options: StateSyncLogWebSocketClientOptions) {
    const WebSocketClass =
      options.WebSocket ?? (globalThis as { WebSocket?: WebSocketClass }).WebSocket
    if (!WebSocketClass)
      throw new TypeError("[state-sync-log] there is no global WebSocket: pass one")
    this.url = options.url
    this.WebSocketClass = WebSocketClass
    this.retry = options.retry ?? backoff()
    this.onRefused = options.onRefused

    this.client = new StateSyncLogProtocolClient({
      channel: {
        send: (message) => {
          const { phase } = this
          if (phase.kind !== "open") throw new Error("the socket is not open")
          phase.channel.send(message)
        },
        onMessage: (listener) => {
          this.messageListener = listener
          return () => {
            if (this.messageListener === listener) this.messageListener = null
          }
        },
      },
      initialState: "connecting",
      callTimeoutMs: options.callTimeoutMs,
      heartbeatMs: options.heartbeatMs,
      maxMessageBytes: options.maxMessageBytes,
      onUnresponsive: () => {
        const { phase } = this
        if (phase.kind !== "open") return
        // first, so that its "close" event, whenever it comes, is not taken for a second failure
        this.attemptFailed()
        closeQuietly(phase.socket)
      },
    })

    void this.attempt()
  }

  /** A connection to one document. Cheap; the same docId may be connected more than once. */
  createConnection(docId: string): StateSyncLogConnection {
    return this.client.createConnection(docId)
  }

  /**
   * Tries to connect now, if it is waiting for the next attempt or `retry` gave up.
   */
  reconnect(): void {
    const { phase } = this
    if (phase.kind !== "waiting" && phase.kind !== "givenUp") return
    if (phase.kind === "waiting") clearTimeout(phase.timer)
    this.failures = 0
    void this.attempt()
  }

  /** No more reconnections: from here on calls fail with "unavailable". */
  close(): void {
    const { phase } = this
    if (phase.kind === "closed") return
    this.phase = { kind: "closed" }
    if (phase.kind === "waiting") clearTimeout(phase.timer)
    if (phase.kind === "connecting" || phase.kind === "open") phase.detach()
    this.client.dispose()
    if (phase.kind === "connecting" || phase.kind === "open") closeQuietly(phase.socket)
  }

  private attemptFailed(closed?: StateSyncLogWebSocketEvent): void {
    const { phase } = this
    if (phase.kind === "connecting" || phase.kind === "open") phase.detach()
    // one that stayed open counts as having worked, whatever came through it
    if (
      phase.kind === "open" &&
      phase.unprovenSince !== undefined &&
      Date.now() - phase.unprovenSince >= PROVEN_AFTER_MS
    ) {
      this.failures = 0
    }
    // Hold in "failing" while notifying close so a listener calling `reconnect()` cannot
    // pre-empt `onRefused` or corrupt backoff state before `retry` runs.
    const failing: Phase = { kind: "failing" }
    this.phase = failing
    this.client.notifyClose()
    if (this.phase !== failing) return

    const failed: Phase = { kind: "givenUp" }
    this.phase = failed
    const reason =
      typeof closed?.reason === "string" && closed.reason !== "" ? closed.reason : undefined
    if (closed?.code === REFUSED_CLOSE_CODE) {
      this.onRefused?.(reason)
      return
    }
    if (this.failures === 0) this.failingSince = Date.now()
    this.failures++
    const waitMs = this.retry({
      attempt: this.failures,
      elapsedMs: Date.now() - this.failingSince,
      ...(typeof closed?.code === "number" ? { closeCode: closed.code } : null),
      ...(reason === undefined ? null : { closeReason: reason }),
    })
    if (waitMs !== false && this.phase === failed) {
      const clamped = Number.isFinite(waitMs)
        ? Math.min(Math.max(0, waitMs), MAX_TIMER_MS)
        : MAX_TIMER_MS
      this.phase = { kind: "waiting", timer: setTimeout(() => void this.attempt(), clamped) }
    }
  }

  private async attempt(): Promise<void> {
    const starting: Phase = { kind: "starting" }
    this.phase = starting
    let current: StateSyncLogWebSocketLike
    try {
      const url = typeof this.url === "function" ? await this.url() : this.url
      if (this.phase !== starting) return
      current = new this.WebSocketClass(url)
    } catch {
      if (this.phase === starting) this.attemptFailed()
      return
    }

    const channel = webSocketChannel(current)
    const isCurrent = () =>
      (this.phase.kind === "connecting" || this.phase.kind === "open") &&
      this.phase.socket === current
    const stopMessages = channel.onMessage((message) => {
      if (!isCurrent()) return
      const { phase } = this
      if (phase.kind === "open" && phase.unprovenSince !== undefined) {
        phase.unprovenSince = undefined
        this.failures = 0
      }
      this.messageListener?.(message)
    })
    const onOpen = () => {
      const { phase } = this
      if (phase.kind !== "connecting" || phase.socket !== current) return
      this.phase = {
        kind: "open",
        socket: current,
        channel,
        detach,
        unprovenSince: Date.now(),
      }
      this.client.notifyOpen()
    }
    const onClose = (event: StateSyncLogWebSocketEvent) => {
      if (isCurrent()) this.attemptFailed(event)
    }
    const detach = () => {
      stopMessages()
      current.removeEventListener("open", onOpen)
      current.removeEventListener("close", onClose)
    }
    this.phase = { kind: "connecting", socket: current, channel, detach }
    current.addEventListener("open", onOpen)
    current.addEventListener("close", onClose)
  }
}
