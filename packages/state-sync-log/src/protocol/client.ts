import {
  checkEphemeralJoin,
  type StateSyncLogConnection,
  type StateSyncLogEphemeralMembership,
  type StateSyncLogEphemeralPush,
  type StateSyncLogPush,
} from "../contracts/connection"
import { StateSyncLogError } from "../contracts/error"
import { isBytes } from "../utils/bytes"
import { callLogging } from "../utils/callLogging"
import type { StateSyncLogMessageChannel } from "./channel"
import {
  DEFAULT_MAX_MESSAGE_BYTES,
  MAX_INCOMING_MESSAGE_BYTES,
  MessageJoiner,
  splitMessage,
} from "./pieces"
import {
  type ClientWireMessage,
  decodeMessage,
  encodeMessage,
  joinKey,
  type RpcMethod,
} from "./wire"

export type StateSyncLogProtocolClientOptions = {
  channel: StateSyncLogMessageChannel
  /**
   * The state of the channel right now. While "connecting", calls wait until `notifyOpen` (then
   * they are sent) or `notifyClose` (then they fail with "unavailable"). Default "open".
   */
  initialState?: "open" | "connecting" | "closed"
  /**
   * A call to the server (reading, appending, committing...) with no answer after this long fails
   * with "unavailable", and the document retries it. Default 30_000.
   */
  callTimeoutMs?: number
  /**
   * Called when the channel is open and has stopped carrying messages: nothing came from the
   * server for `heartbeatMs`, a ping was sent, and nothing came for as long again.
   */
  onUnresponsive?: () => void
  /**
   * How often the channel is looked at. Default 20_000. 0 turns both heartbeat and push-count
   * checking off.
   */
  heartbeatMs?: number
  /**
   * A message longer than this is sent in pieces, which the other side puts back together.
   * Default 16_384.
   */
  maxMessageBytes?: number
}

type PendingCall = {
  resolve(value: unknown): void
  reject(error: StateSyncLogError): void
  timer: ReturnType<typeof setTimeout>
  /** Set while the call waits for the channel to open. */
  unsent?: Uint8Array
  /** What an append carries: the server does not send it back. */
  append?: Appended
  /** Of a sync: the document it reads. */
  syncOf?: string
}

type Appended = {
  docId: string
  client: string
  firstSeq: number
  entries: Uint8Array[]
  /** The incarnation the append was made for: the one its entries landed in, if they did. */
  incarnation: string
}

type PushListener = (push: StateSyncLogPush) => void

/** A session that joined the ephemeral state of a document through this client. */
type EphemeralJoin = {
  /** Its `joinKey`. */
  readonly key: string
  readonly docId: string
  readonly sessionId: string
  readonly listener: (push: StateSyncLogEphemeralPush) => void
}

/**
 * How often a client that joined the ephemeral state of a document sends a ping at least,
 * whatever it sent: the server gives up on a session after three of its checks, 30 s apart,
 * without hearing anything.
 */
const LIFE_SIGNAL_MS = 30_000

type MessageQueue = { items: Uint8Array[]; head: number }

/**
 * Client side. One channel that carries any number of documents: its connections are
 * `StateSyncLogConnection`s whose calls travel over the channel.
 */
export class StateSyncLogProtocolClient {
  private readonly channel: StateSyncLogMessageChannel
  private readonly timeoutMs: number
  private readonly maxMessageBytes: number
  private readonly joiner = new MessageJoiner(MAX_INCOMING_MESSAGE_BYTES)
  private readonly unsubscribeFromChannel: () => void
  /** Where the channel is, as the application says it, or "disposed" for good. */
  private state: "open" | "connecting" | "closed" | "disposed"
  private lastId = 0
  /** In call order, which is the order the waiting calls are sent in. */
  private readonly pending = new Map<number, PendingCall>()
  /**
   * What came and waits its turn, in the order it came, or null when nothing has to wait.
   * It waits while a call is being sent, until whoever makes it has its promise, and after an
   * answer, until whoever made that call has heard it: so answers and pushes are heard in the
   * order they came.
   */
  private waiting: MessageQueue | null = null
  /** Only the documents that have listeners: the ones the server is subscribed to. */
  private readonly listenersByDoc = new Map<string, Set<PushListener>>()
  /**
   * The attempt of the last subscribe sent for each of those documents (see `sendSubscribe`),
   * while the server has not refused it. While the channel is open, one with listeners and
   * none here was refused.
   */
  private readonly attempts = new Map<string, number>()
  private lastAttempt = 0
  private readonly onUnresponsive: (() => void) | undefined
  private readonly heartbeatMs: number
  private heartbeat: ReturnType<typeof setInterval> | undefined
  /**
   * Since the last beat: something came from the server ("heard"), or nothing did, and a ping
   * was sent at that beat ("pinged") or none was ("quiet").
   */
  private beat: "quiet" | "pinged" | "heard" = "quiet"
  /** The pushes, and the echoes that stand for one, that came on the channel. */
  private pushCount = 0
  /** The sessions that joined the ephemeral state of a document, by `joinKey`. */
  private readonly joins = new Map<string, EphemeralJoin>()
  /**
   * The keys of the sessions joined again since the last ping because another channel took
   * them: two clients that join with the same session id would take it from each other without
   * end, and do so once per ping.
   */
  private readonly rejoined = new Set<string>()
  /** A session left since the last ping: the next one, which says it is gone, is still owed. */
  private leftSincePing = false
  /** The timer of `startLifeSignal`. */
  private lifeSignal: ReturnType<typeof setInterval> | undefined

  constructor(options: StateSyncLogProtocolClientOptions) {
    this.channel = options.channel
    this.timeoutMs = options.callTimeoutMs ?? 30_000
    this.maxMessageBytes = options.maxMessageBytes ?? DEFAULT_MAX_MESSAGE_BYTES
    this.state = options.initialState ?? "open"
    this.onUnresponsive = options.onUnresponsive
    this.heartbeatMs = options.heartbeatMs ?? 20_000
    if (this.state === "open") this.startHeartbeat()

    this.unsubscribeFromChannel = this.channel.onMessage((received) => {
      if (this.state === "disposed" || !isBytes(received)) return
      if (this.waiting !== null) this.waiting.items.push(received.slice())
      else if (this.receive(received)) this.drainLater((this.waiting = { items: [], head: 0 }))
    })
  }

  /**
   * Disposes of this client for good: stops the heartbeat, rejects pending calls, unsubscribes
   * from the underlying channel, and drops any buffered message pieces and listeners. The
   * channel itself is not closed: it is whoever made it that closes it.
   */
  dispose(): void {
    if (this.state === "disposed") return
    this.unsubscribeFromChannel()
    this.close("disposed")
    this.listenersByDoc.clear()
    this.attempts.clear()
    this.joins.clear()
  }

  /** Takes what waits in `waiting`, in a microtask, unless the channel closed meanwhile. */
  private drainLater(waiting: MessageQueue): void {
    queueMicrotask(() => {
      if (this.waiting !== waiting) return
      while (waiting.head < waiting.items.length) {
        const next = waiting.items[waiting.head++]
        const answered = this.receive(next)
        if (this.waiting !== waiting) return
        if (answered) {
          // an answer: the rest goes once it has been heard
          this.drainLater(waiting)
          return
        }
      }
      this.waiting = null
    })
  }

  /** Whether it was an answer: whoever made the call hears it in a microtask. */
  private receive(received: Uint8Array): boolean {
    if (this.state !== "open") return false
    // whatever it is: the channel carries messages
    this.beat = "heard"
    const bytes = this.joiner.take(received)
    if (bytes === undefined) return false
    const message = decodeMessage(bytes)
    switch (message?.type) {
      case "result": {
        const call = this.settle(message.id)
        call?.resolve(message.value)
        return true
      }
      case "error": {
        const call = this.settle(message.id)
        call?.reject(
          new StateSyncLogError(message.code, message.message, {
            requiredVersion: message.requiredVersion,
            maxEntryBytes: message.maxEntryBytes,
            history: message.history,
          })
        )
        return true
      }
      case "pong":
        // one of another protocol only says that the channel works
        if (
          this.heartbeatMs > 0 &&
          "pushCount" in message &&
          message.pushCount !== this.pushCount
        ) {
          // a push was lost on the way: every document reads, and the count starts again
          this.pushCount = message.pushCount
          this.emitToAll({ kind: "behind" })
        }
        break
      case "push":
        this.pushCount++
        this.emit(message.docId, message.push)
        break
      case "ephemeral": {
        const join = this.joins.get(joinKey(message.docId, message.sessionId))
        if (join !== undefined) this.tellJoin(join, message.push)
        break
      }
      case "unjoined": {
        const join = this.joins.get(joinKey(message.docId, message.sessionId))
        if (join === undefined || this.rejoined.has(join.key)) break
        this.rejoined.add(join.key)
        this.sendJoin(join)
        break
      }
      case "refused": {
        const { docId } = message
        // of a subscribe the client took back, or sent again, since: not of the one there is
        if (this.attempts.get(docId) !== message.attempt) break
        this.attempts.delete(docId)
        // The pushes of the document will not come. A read of it in course was sent after
        // the subscribe, and its answer comes after this: it fails instead, so that nobody
        // takes for up to date a document that will not be kept so. One that loads fails to
        // load, and one that is loaded is told it is not live
        for (const [id, call] of [...this.pending]) {
          if (call.syncOf === docId) {
            this.settle(id)?.reject(new StateSyncLogError(message.code, message.message))
          }
        }
        this.emit(docId, { kind: "disconnected" })
        break
      }
      case "echo": {
        this.pushCount++
        // the push of what this client is appending, which comes without the bytes it has
        const { firstIndex, headVersion, skipped } = message
        const append = this.pending.get(message.id)?.append
        const matches =
          append !== undefined && append.docId === message.docId && skipped < append.entries.length
        this.emit(
          message.docId,
          matches
            ? {
                kind: "entries",
                entries: append.entries.slice(skipped).map((bytes, i) => ({
                  index: firstIndex + i,
                  client: append.client,
                  seq: append.firstSeq + skipped + i,
                  bytes,
                })),
                headVersion,
                incarnation: append.incarnation,
              }
            : // the call was given up on (or did not match): a read repairs it
              { kind: "behind" }
        )
        break
      }
    }
    return false
  }

  /** A connection to one document. Cheap; the same docId may be connected more than once. */
  createConnection(docId: string): StateSyncLogConnection {
    return {
      docId,

      sync: (args) => {
        // A read of a document whose subscription was refused is a new attempt at it: the
        // subscribe goes first, so a refusal of it comes before the answer of the read
        if (this.state === "open" && this.listenersByDoc.has(docId) && !this.attempts.has(docId)) {
          this.sendSubscribe(docId)
        }
        return this.call(docId, "sync", [args])
      },
      // a copy: what the echo is made with is what went, whatever becomes of the array
      append: (args) =>
        this.call(
          docId,
          "append",
          [args],
          Array.isArray(args?.entries)
            ? {
                docId,
                client: args.client,
                firstSeq: args.firstSeq,
                entries: [...args.entries],
                incarnation: args.incarnation,
              }
            : undefined
        ),
      commit: (args) => this.call(docId, "commit", [args]),
      putBlobs: (args) => this.call(docId, "putBlobs", [args]),
      touchBlobs: (args) => this.call(docId, "touchBlobs", [args]),
      getBlobs: (keys) => this.call(docId, "getBlobs", [keys]),

      subscribe: (listener) => this.subscribe(docId, listener),
      joinEphemeral: (sessionId, listener) => this.joinEphemeral(docId, sessionId, listener),
    }
  }

  /** The application calls this when its channel goes up. */
  notifyOpen(): void {
    if (this.state === "disposed" || this.state === "open") return
    this.state = "open"
    // the server of a channel that opens has sent nothing on it
    this.pushCount = 0
    this.leftSincePing = false
    this.startHeartbeat()
    // the server side of a new channel starts with no subscriptions
    for (const docId of [...this.listenersByDoc.keys()]) {
      if (this.state !== "open") return
      if (this.listenersByDoc.has(docId)) this.sendSubscribe(docId)
    }
    // and with no sessions: the ping says which there are, and each is joined again and given
    // the list
    if (this.joins.size > 0) this.ping()
    if (this.state !== "open") return
    this.startLifeSignal()
    for (const [id, pendingCall] of [...this.pending]) {
      if (this.state !== "open") return
      if (this.pending.get(id) !== pendingCall) continue
      const message = pendingCall.unsent
      if (message === undefined) continue
      pendingCall.unsent = undefined
      this.sendCall(id, message)
    }
    if (this.state === "open") this.emitToAll({ kind: "behind" })
  }

  /** The application calls this when its channel goes down. */
  notifyClose(): void {
    if (this.state === "closed" || this.state === "disposed") return
    this.close("closed")
  }

  /** The channel goes down, or the client is disposed of: what was of the channel is dropped. */
  private close(to: "closed" | "disposed"): void {
    const was = this.state
    this.state = to
    if (was === "closed") return
    this.stopHeartbeat()
    this.stopLifeSignal()
    // nothing of this channel is for the one that opens next: what waited, and a message
    // that came in part
    this.waiting = null
    this.joiner.reset()
    for (const id of [...this.pending.keys()]) {
      this.settle(id)?.reject(new StateSyncLogError("unavailable"))
    }
    this.emitToAll({ kind: "disconnected" })
    for (const join of [...this.joins.values()]) this.tellJoin(join, { kind: "disconnected" })
  }

  private sendJoin(join: EphemeralJoin): void {
    this.sendQuietly({ type: "join", docId: join.docId, sessionId: join.sessionId })
  }

  /**
   * With the sessions there are: the server, which reads the channel in order, joins those it
   * lacks and leaves those it has and the client does not, whichever join or leave was lost.
   */
  private ping(): void {
    this.rejoined.clear()
    this.leftSincePing = false
    const joins: string[] = []
    for (const { docId, sessionId } of this.joins.values()) joins.push(docId, sessionId)
    this.sendQuietly({ type: "ping", joins })
  }

  /** The beat pings whatever it heard: it has subscriptions or sessions, or a leave to repeat. */
  private beatPings(): boolean {
    return this.listenersByDoc.size > 0 || this.joins.size > 0 || this.leftSincePing
  }

  /** Whether the beat has nothing to do: no ping to send and no `onUnresponsive` to call. */
  private beatIdle(): boolean {
    return this.onUnresponsive === undefined && !this.beatPings()
  }

  private startHeartbeat(): void {
    this.stopHeartbeat()
    if (!(this.heartbeatMs > 0)) return
    if (this.beatIdle()) return
    this.beat = "quiet"
    this.heartbeat = setInterval(() => {
      if (this.beat === "pinged" && this.onUnresponsive !== undefined) {
        this.stopHeartbeat()
        this.onUnresponsive()
        return
      }
      const quiet = this.beat !== "heard"
      const ping = this.beatPings() || (quiet && this.onUnresponsive !== undefined)
      this.beat = ping ? "pinged" : "quiet"
      if (ping) this.ping()
      // after the last session left, one ping more: it repairs a leave that was lost
      if (this.beatIdle()) this.stopHeartbeat()
    }, this.heartbeatMs)
  }

  private stopHeartbeat(): void {
    clearInterval(this.heartbeat)
    this.heartbeat = undefined
  }

  /**
   * While a session is joined and the channel is open, a ping every `LIFE_SIGNAL_MS` if the beat
   * does not send one as often (in a hidden tab, skipping one would leave the server 90 s of
   * silence), and one more after the last session leaves.
   */
  private startLifeSignal(): void {
    if (this.lifeSignal !== undefined || this.state !== "open" || this.joins.size === 0) return
    if (this.heartbeatMs > 0 && this.heartbeatMs <= LIFE_SIGNAL_MS) return
    this.lifeSignal = setInterval(() => {
      this.ping()
      // the last one says there are none: a last leave that was lost is repaired by it
      if (this.joins.size === 0) this.stopLifeSignal()
    }, LIFE_SIGNAL_MS)
  }

  private stopLifeSignal(): void {
    clearInterval(this.lifeSignal)
    this.lifeSignal = undefined
  }

  /** It has not left, nor been replaced by another join of the same session. */
  private joined(join: EphemeralJoin): boolean {
    return this.joins.get(join.key) === join
  }

  private tellJoin(join: EphemeralJoin, push: StateSyncLogEphemeralPush): void {
    if (this.joined(join)) callLogging(join.listener, push)
  }

  private joinEphemeral(
    docId: string,
    sessionId: string,
    listener: (push: StateSyncLogEphemeralPush) => void
  ): StateSyncLogEphemeralMembership {
    // the server would refuse it without a word, and the client would join it again at each beat
    checkEphemeralJoin(sessionId, listener)
    if (this.state === "disposed") return { show: () => {}, leave: () => {} }
    const join: EphemeralJoin = { key: joinKey(docId, sessionId), docId, sessionId, listener }
    const replaced = this.joins.get(join.key)
    this.joins.set(join.key, join)
    if (this.state === "open") {
      this.sendJoin(join)
      if (this.heartbeat === undefined) this.startHeartbeat()
      this.startLifeSignal()
    }
    if (replaced !== undefined) callLogging(replaced.listener, { kind: "replaced" })
    return {
      show: (showKey, bytes) => {
        if (!this.joined(join) || this.state !== "open") return
        this.sendQuietly({ type: "show", docId, sessionId, key: showKey, bytes })
      },
      leave: (lost) => {
        if (!this.joined(join)) return
        this.joins.delete(join.key)
        if (this.state === "open") {
          this.sendQuietly({ type: "leave", docId, sessionId, lost: lost === true })
          // the beat and the life signal stop by themselves, after one last ping
          this.leftSincePing = true
        }
      },
    }
  }

  private emit(docId: string, push: StateSyncLogPush): void {
    const listeners = this.listenersByDoc.get(docId)
    if (!listeners) return
    for (const listener of [...listeners]) {
      if (listeners.has(listener)) callLogging(listener, push)
    }
  }

  private emitToAll(push: StateSyncLogPush): void {
    for (const docId of [...this.listenersByDoc.keys()]) this.emit(docId, push)
  }

  /**
   * Asks the server for the pushes of a document that has listeners. Each subscribe has a
   * number of its own, and the last one sent for a document is the one that counts: a refusal
   * of an earlier one (the client unsubscribed and subscribed again before it came) is not of
   * the subscription there is now.
   */
  private sendSubscribe(docId: string): void {
    const attempt = ++this.lastAttempt
    this.attempts.set(docId, attempt)
    this.sendQuietly({ type: "subscribe", docId, attempt })
  }

  /** For what has no answer: if it is lost, the next `notifyOpen` sends it again. */
  private sendQuietly(message: ClientWireMessage): void {
    try {
      this.sendBytes(encodeMessage(message))
    } catch {
      // the channel is down
    }
  }

  /** Throws if the channel does, with the pieces that were left unsent. */
  private sendBytes(message: Uint8Array): void {
    // A channel that delivers before `send` returns: whoever makes the call does not have its
    // promise yet. What comes meanwhile waits until it does
    const waiting = this.waiting === null ? { items: [], head: 0 } : null
    if (waiting !== null) this.waiting = waiting
    try {
      for (const piece of splitMessage(message, this.maxMessageBytes)) this.channel.send(piece)
    } finally {
      if (waiting !== null && this.waiting === waiting) {
        if (waiting.items.length > 0) this.drainLater(waiting)
        else this.waiting = null
      }
    }
  }

  private settle(id: number): PendingCall | undefined {
    const call = this.pending.get(id)
    if (!call) return undefined
    this.pending.delete(id)
    call.unsent = undefined
    clearTimeout(call.timer)
    return call
  }

  private sendCall(id: number, message: Uint8Array): void {
    try {
      this.sendBytes(message)
    } catch {
      this.settle(id)?.reject(new StateSyncLogError("unavailable"))
    }
  }

  private call<Result>(
    docId: string,
    method: RpcMethod,
    args: unknown[],
    append?: Appended
  ): Promise<Result> {
    if (this.state === "disposed" || this.state === "closed") {
      return Promise.reject(new StateSyncLogError("unavailable"))
    }

    let message: Uint8Array
    const id = ++this.lastId
    try {
      message = encodeMessage({ type: "request", id, docId, method, args })
    } catch {
      return Promise.reject(
        new StateSyncLogError("invalidValue", `invalid arguments for ${method}`)
      )
    }

    return new Promise<Result>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.settle(id)?.reject(new StateSyncLogError("unavailable", `${method} timed out`))
      }, this.timeoutMs)
      const pendingCall: PendingCall = {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
        ...(append ? { append } : null),
        ...(method === "sync" ? { syncOf: docId } : null),
      }
      this.pending.set(id, pendingCall)

      if (this.state === "open") this.sendCall(id, message)
      else pendingCall.unsent = message
    })
  }

  private subscribe(docId: string, listener: PushListener): () => void {
    if (this.state === "disposed") return () => {}
    let listeners = this.listenersByDoc.get(docId)
    if (!listeners) {
      listeners = new Set()
      this.listenersByDoc.set(docId, listeners)
      if (this.state === "open") {
        this.sendSubscribe(docId)
        if (this.heartbeat === undefined) this.startHeartbeat()
      }
    }
    const ownListeners = listeners
    const wrapped: PushListener = (push) => listener(push)
    ownListeners.add(wrapped)

    return () => {
      if (!ownListeners.delete(wrapped) || ownListeners.size > 0) return
      if (this.listenersByDoc.get(docId) !== ownListeners) return
      this.listenersByDoc.delete(docId)
      this.attempts.delete(docId)
      if (this.state === "open") this.sendQuietly({ type: "unsubscribe", docId })
      if (this.beatIdle()) this.stopHeartbeat()
    }
  }
}
