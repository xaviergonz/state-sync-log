import {
  isEphemeralId,
  type StateSyncLogAppendArgs,
  type StateSyncLogCommitArgs,
  type StateSyncLogConnection,
  type StateSyncLogEphemeralMembership,
  type StateSyncLogEphemeralPush,
  type StateSyncLogEphemeralValue,
  type StateSyncLogPush,
  type StateSyncLogPutBlobsArgs,
  type StateSyncLogSyncArgs,
  type StateSyncLogTouchBlobsArgs,
} from "../contracts/connection"
import { StateSyncLogError, type StateSyncLogErrorCode } from "../contracts/error"
import { checkIncarnation, OTHER_INCARNATION } from "../store/storageRules"
import { callLogging } from "../utils/callLogging"
import type { StateSyncLogMessageChannel } from "./channel"
import {
  DEFAULT_MAX_MESSAGE_BYTES,
  MAX_INCOMING_MESSAGE_BYTES,
  MessageJoiner,
  splitMessage,
} from "./pieces"
import {
  decodeMessage,
  encodeMessage,
  joinKey,
  PROTOCOL,
  type ServerWireMessage,
  type WireEphemeralPush,
  type WireMessage,
} from "./wire"

/**
 * What a protocol server uses of the store: which document is under an id, and a connection to
 * it. A `StateSyncLogStore` is one.
 */
export type StateSyncLogProtocolServerStore = {
  /** The incarnation of the document under `docId` now, or null if there is none. */
  incarnationOf(docId: string): Promise<string | null>
  doc(docId: string): {
    createConnection(options: { readOnly?: boolean }): StateSyncLogConnection
  }
}

/** What a client may do with a document. */
export type StateSyncLogDocAccess = {
  /** It may only read. */
  readOnly?: boolean
}

/** How often a client that sends a long message is told that it is arriving, at most. */
const RECEIVING_MS = 1_000

export type StateSyncLogProtocolServerOptions = {
  channel: StateSyncLogMessageChannel
  /**
   * The store the documents are in. For each document the client uses, the server reads which
   * document is under its id, asks `access`, and serves a connection of `store` with those rights
   * to that document only: once another one is under the id (the document was deleted and another
   * created with its id, or it was restored on its own) the server asks `access` again, so that
   * what it decides is always for the document it serves.
   */
  store: StateSyncLogProtocolServerStore
  /**
   * Called once per document the client uses on this channel, after the server read which
   * document is under the id: what the client may do with it. Without it, anyone may read and
   * edit every document. Throw (or reject with) a `StateSyncLogError` (e.g. "unauthorized" or
   * "notFound") to refuse: the calls waiting for it are answered with that error ("unavailable"
   * after any other failure). A refusal is not kept: the next call for that docId asks again.
   * What it allows is kept while the document is in use: call `recheckAccess` when the rights of
   * the user change.
   */
  access?: (docId: string) => StateSyncLogDocAccess | Promise<StateSyncLogDocAccess>
  /**
   * A client with more than this queued (`channel.unsentBytes`) stops being sent new entries
   * until its queue goes down. Default 1 MB.
   */
  maxUnsentBytes?: number
  /**
   * A message longer than this is sent in pieces, which the other side puts back together.
   * Default 16_384.
   */
  maxMessageBytes?: number
}

const LAGGING_POLL_MS = 250

/**
 * While a session of the client is joined, the server looks this often at whether it heard
 * anything from the client, and gives its sessions up as lost after `SILENT_CHECKS` checks in a
 * row without. It counts checks and not time: a process that was blocked for a while would give
 * up on everybody before reading what had already come.
 */
const SILENCE_CHECK_MS = 30_000
const SILENT_CHECKS = 3

// What one client may hold of the server at most. Fixed, and far above what a client of this
// library needs: they are there for one that is not it.
const MAX_DOCS = 1000
const MAX_DOC_ID_LENGTH = 1024
const MAX_CALLS_IN_COURSE = 1000
const MIN_UNSENT_ANSWER_BYTES = 64 * 1024 * 1024

/** What a call or a subscribe that is not taken is answered with. */
type Refusal = { code: StateSyncLogErrorCode; message?: string }

const ID_TOO_LONG: Refusal = { code: "tooLarge", message: "the id of the document is too long" }
const CHANNEL_FULL: Refusal = {
  code: "unavailable",
  message: `the client has ${MAX_DOCS} documents in use on this channel already`,
}

/**
 * The encoded pieces of each push, shared across servers in the process and keyed by
 * `${maxMessageBytes}\0${docId}` so heterogeneous clients do not evict each other's cache.
 */
const encodedPushes = new WeakMap<StateSyncLogPush, Map<string, Uint8Array[]>>()

type ServedDoc = {
  /** Never rejects: a refusal is the error the calls waiting for it are answered with. */
  opened: Promise<Binding | StateSyncLogError>
  /** Ends the wait for `opened` with an error: `access` may never answer. */
  stopWaiting: () => void
  unsubscribe?: () => void
  /**
   * It was let go of because of `recheckAccess`, a deletion, or another document under the id:
   * its reads in course and its calls not made yet are asked again. A write already made is not.
   */
  voided?: true
  /** The calls for it that are being answered. */
  calls: number
  /** The entries of its appends in course, by the id of the call. */
  appending?: Map<number, unknown[]>
}

/** What could not be sent to a join while the client lagged: the latest of each thing. */
type UnsentEphemeral = {
  /** A list that came meanwhile: it goes first, and what came before it is dropped. */
  all: readonly StateSyncLogEphemeralValue[] | null
  /** The sessions that left, and whether only their connection was lost. */
  lefts: Map<string, boolean>
  /** The last value of each session and key. */
  values: Map<string, Map<string, Uint8Array | null>>
}

/** A session the client joined to the ephemeral state of a document through this channel. */
type ServedJoin = {
  /** Its `joinKey`. */
  readonly key: string
  readonly docId: string
  readonly sessionId: string
  /**
   * Its join in the store, or null while it is not there: its document is being opened, `access`
   * refused it, or it ended while `access` was asked again.
   */
  membership: StateSyncLogEphemeralMembership | null
  /** `access` is asked again: nothing goes through `membership` either way. */
  paused: boolean
  /** What it last joined through, or null before it joins. */
  binding: Binding | null
  unsent: UnsentEphemeral | null
}

/** How many times a call is made at most: again when the entry it went through was let go of. */
const CALL_ATTEMPTS = 3

/**
 * Server side of one channel: one per client. Answers the calls arriving on the channel, for
 * every document the client asks for, and forwards the pushes of the ones it subscribes to,
 * until it is closed.
 */
export class StateSyncLogProtocolServer {
  private readonly maxUnsentBytes: number
  private readonly maxMessageBytes: number
  private readonly joiner = new MessageJoiner(MAX_INCOMING_MESSAGE_BYTES)
  private stopped = false
  private callsInCourse = 0
  /** The pushes, and the echoes that stand for one, that were sent on the channel. */
  private pushCount = 0
  /**
   * While the client has more queued than it may: the poll that waits for its queue to go down,
   * and the documents that lost pushes meanwhile.
   */
  private lagging: { timer: ReturnType<typeof setInterval>; docIds: Set<string> } | null = null
  private readonly docs = new Map<string, ServedDoc>()
  /** The documents whose pushes the client wants. */
  private readonly wanted = new Set<string>()
  private readonly unsubscribeFromChannel: () => void
  private readonly channel: StateSyncLogMessageChannel
  private readonly access: StateSyncLogProtocolServerOptions["access"]
  private readonly store: StateSyncLogProtocolServerStore
  /** The sessions joined through this channel, by `joinKey`. */
  private readonly joins = new Map<string, ServedJoin>()
  private silenceTimer: ReturnType<typeof setInterval> | undefined
  /**
   * Checks in a row that heard nothing from the client. Something that comes sets it to -1:
   * the next check counts from there, and finds it 0.
   */
  private silentChecks = 0

  /** When `sayReceiving` last sent one, of `performance.now()`. */
  private saidReceivingAt = Number.NEGATIVE_INFINITY

  constructor(options: StateSyncLogProtocolServerOptions) {
    this.channel = options.channel
    this.access = options.access
    this.store = options.store
    this.maxUnsentBytes = options.maxUnsentBytes ?? 1024 * 1024
    this.maxMessageBytes = options.maxMessageBytes ?? DEFAULT_MAX_MESSAGE_BYTES

    this.unsubscribeFromChannel = this.channel.onMessage((received) => {
      if (this.stopped) return
      this.silentChecks = -1
      const bytes = this.joiner.take(received)
      if (bytes === undefined) {
        if (this.joiner.joining) this.sayReceiving()
        return
      }
      const message = decodeMessage(bytes)
      switch (message?.type) {
        case "request": {
          const refusal = this.refusalOf(message.docId)
          if (refusal !== null) {
            this.send({ type: "error", id: message.id, ...refusal })
            break
          }
          this.callsInCourse++
          void this.answer(message).finally(() => {
            this.callsInCourse--
          })
          break
        }
        case "subscribe":
        case "unsubscribe": {
          const { docId } = message
          const doc = this.docs.get(docId)
          if (message.type === "subscribe") {
            // an id stays wanted once its entry is let go of or `access` refuses it: the
            // wanted ones count too
            const refusal =
              this.noRoomFor(docId) ??
              (this.wanted.size >= MAX_DOCS && !this.wanted.has(docId) ? CHANNEL_FULL : null)
            if (refusal !== null) {
              // No room. The client is told, or it would take for live a document whose
              // pushes never come. Sent here, so before the answer to any call that came
              // after the subscribe; and not as a push, which could wait in the lagging queue
              // and would be counted
              this.send({ type: "refused", docId, attempt: message.attempt, ...refusal })
              break
            }
            this.wanted.add(docId)
            if (!doc) this.docOf(docId)
          } else {
            this.wanted.delete(docId)
            // its entry may have been let go of already, with a `behind` still waiting for
            // the client to catch up: it is for nobody now
            this.clearLaggingDoc(docId)
            // one not subscribed to yet (it is still being opened) is let go of at once
            if (doc) this.release(docId, doc)
            // its sessions waited for the client to read again: now the next ping joins them
            else this.loseSessions(docId)
          }
          if (doc) void this.syncSubscription(docId, doc)
          break
        }
        case "ping":
          this.send({ type: "pong", pushCount: this.pushCount, at: message.at })
          if (message.joins !== undefined) this.reconcile(message.joins)
          break
        case "join":
          this.join(message.docId, message.sessionId)
          break
        case "show": {
          const join = this.joins.get(joinKey(message.docId, message.sessionId))
          if (join?.paused === false) join.membership?.show(message.key, message.bytes)
          break
        }
        case "leave": {
          const join = this.joins.get(joinKey(message.docId, message.sessionId))
          if (join !== undefined) this.leave(join, message.lost)
          break
        }
        case "invalid":
          this.send({ type: "error", id: message.id, code: "invalidValue" })
          break
        case "unsupported":
          this.send(
            message.protocol < PROTOCOL
              ? { type: "error", id: message.id, code: "versionRequired" }
              : {
                  type: "error",
                  id: message.id,
                  code: "unavailable",
                  message: "the server is older than this client",
                }
          )
          break
      }
    })
  }

  /**
   * Stops serving, and unsubscribes from the documents. The channel itself is not closed: it is
   * whoever made it that closes it.
   */
  dispose(): void {
    if (this.stopped) return
    this.stopped = true
    this.stopLagging()
    // the channel is gone: its sessions may come back through another one
    for (const join of [...this.joins.values()]) this.leave(join, true)
    this.unsubscribeFromChannel()
    this.joiner.reset()
    for (const [docId, doc] of this.docs) this.unsubscribeFrom(docId, doc)
    this.docs.clear()
    this.wanted.clear()
  }

  /**
   * Asks `access` again for a document the client uses on this channel, or for all of them if
   * none is given: call it when the rights of the user change. Until `access` answers, nothing
   * of the document goes to the client or comes from it, except a write that had already
   * reached the store. It does nothing for a document that is not in use here.
   */
  recheckAccess(docId?: string): void {
    if (docId === undefined) {
      const joined = [...this.joins.values()].map((join) => join.docId)
      const inUse = new Set([...this.docs.keys(), ...this.wanted, ...joined])
      for (const id of inUse) this.recheckAccess(id)
      return
    }
    // kept in the store meanwhile: the others go on seeing what the session shows
    for (const join of this.joinsOf(docId)) {
      join.paused = join.membership !== null
      join.unsent = null
    }
    const doc = this.docs.get(docId)
    if (doc !== undefined) {
      doc.voided = true
      doc.stopWaiting()
      this.docs.delete(docId)
      this.unsubscribeFrom(docId, doc)
    }
    // at once, not when `access` answers: it may never do, and the client would seem live
    if (this.wanted.has(docId)) this.forward(docId, { kind: "behind" })
    const reopen = this.wanted.has(docId) || this.isJoined(docId)
    if (reopen && this.noRoomFor(docId) === null) this.docOf(docId)
  }

  /** To a client that sends a long message, which hears nothing else until its answer. */
  private sayReceiving(): void {
    const now = performance.now()
    if (now - this.saidReceivingAt < RECEIVING_MS) return
    this.saidReceivingAt = now
    this.send({ type: "receiving" })
  }

  private send(message: ServerWireMessage): void {
    if (this.stopped) return
    try {
      for (const piece of splitMessage(encodeMessage(message), this.maxMessageBytes)) {
        this.channel.send(piece)
      }
    } catch {
      // the channel is down: the client repairs what it missed once it is back
    }
  }

  /**
   * Why `docId` cannot be tracked, if it cannot. A document is let go of as soon as it is idle,
   * so a channel that is full may have room later.
   */
  private noRoomFor(docId: string): Refusal | null {
    if (docId.length > MAX_DOC_ID_LENGTH) return ID_TOO_LONG
    return this.docs.has(docId) || this.docs.size < MAX_DOCS ? null : CHANNEL_FULL
  }

  /** Neither subscribed to, nor wanted, nor joined, nor with a call in course. */
  private idle(docId: string, doc: ServedDoc): boolean {
    return (
      doc.calls === 0 &&
      doc.unsubscribe === undefined &&
      !this.wanted.has(docId) &&
      !this.isJoined(docId)
    )
  }

  private isJoined(docId: string): boolean {
    for (const join of this.joins.values()) if (join.docId === docId) return true
    return false
  }

  /** The sessions of a document, in a list of their own: one may leave while they are gone over. */
  private joinsOf(docId: string): ServedJoin[] {
    return [...this.joins.values()].filter((join) => join.docId === docId)
  }

  /** The sessions of a document leave as lost: the next ping joins again those the client has. */
  private loseSessions(docId: string): void {
    for (const join of this.joinsOf(docId)) this.leave(join, true)
  }

  /**
   * Lets go of a document the client is done with: `access` is asked again at the next call. A
   * document a client loads subscribes before its first call, so it stays for all its life.
   */
  private release(docId: string, doc: ServedDoc): void {
    if (this.docs.get(docId) === doc && this.idle(docId, doc)) {
      this.docs.delete(docId)
    }
  }

  /** The error a call is answered with instead of being made, if any. */
  private refusalOf(docId: string): Refusal | null {
    const refusal = this.noRoomFor(docId)
    if (refusal !== null) return refusal
    const answersCap = Math.max(MIN_UNSENT_ANSWER_BYTES, 64 * this.maxUnsentBytes)
    const full = this.callsInCourse >= MAX_CALLS_IN_COURSE || this.overCap(answersCap)
    return full ? { code: "unavailable" } : null
  }

  private overCap(cap = this.maxUnsentBytes): boolean {
    try {
      return this.channel.unsentBytes !== undefined && this.channel.unsentBytes > cap
    } catch {
      return false
    }
  }

  private stopLagging(): void {
    if (this.lagging === null) return
    clearInterval(this.lagging.timer)
    this.lagging = null
    for (const join of this.joins.values()) join.unsent = null
  }

  private clearLaggingDoc(docId: string): void {
    if (this.lagging === null) return
    this.lagging.docIds.delete(docId)
    if (this.lagging.docIds.size === 0 && !this.hasUnsent()) this.stopLagging()
  }

  private hasUnsent(): boolean {
    for (const join of this.joins.values()) if (join.unsent !== null) return true
    return false
  }

  /**
   * The client has more queued than it may, from now on: what comes is kept (`lagging.docIds`,
   * `unsent`) and sent once its queue goes down.
   */
  private startLagging(): void {
    const docIds = new Set<string>()
    const timer = setInterval(() => {
      if (this.overCap()) return
      const joins = [...this.joins.values()].flatMap((join) =>
        join.unsent === null ? [] : [{ join, unsent: join.unsent }]
      )
      this.stopLagging()
      for (const behindDocId of docIds) {
        this.pushCount++
        this.send({ type: "push", docId: behindDocId, push: { kind: "behind" } })
      }
      for (const { join, unsent } of joins) {
        if (this.joins.get(join.key) === join) {
          this.sendUnsent(join, unsent)
        }
      }
    }, LAGGING_POLL_MS)
    this.lagging = { timer, docIds }
  }

  /** A push of the document `doc` serves. */
  private receive(docId: string, doc: ServedDoc, push: StateSyncLogPush): void {
    if (this.stopped || this.docs.get(docId) !== doc) return
    this.forward(docId, push)
    if (push.kind !== "deleted") return
    // the document it was opened for is gone, and the client was told so
    doc.voided = true
    this.letGo(docId, doc, false)
  }

  /** Something was written to another document under the id of `doc`. */
  private receiveOfAnother(docId: string, doc: ServedDoc): void {
    if (this.stopped || this.docs.get(docId) !== doc) return
    this.letGo(docId, doc, true)
  }

  private forward(docId: string, push: StateSyncLogPush): void {
    if (this.stopped) return
    if (push.kind === "deleted") this.clearLaggingDoc(docId)
    if (push.kind === "entries" || push.kind === "head" || push.kind === "behind") {
      if (this.lagging === null && this.overCap()) this.startLagging()
      if (this.lagging !== null) {
        this.lagging.docIds.add(docId)
        return
      }
    }
    this.pushCount++
    if (push.kind === "entries") {
      const echo = this.echoOf(docId, push)
      if (echo) {
        this.send(echo)
        return
      }
    }
    // encoded once per (push, maxMessageBytes, docId) across every client on this server
    const { maxMessageBytes } = this
    const cacheKey = `${maxMessageBytes}\0${docId}`
    let byConfig = encodedPushes.get(push)
    let pieces = byConfig?.get(cacheKey)
    if (pieces === undefined) {
      pieces = splitMessage(encodeMessage({ type: "push", docId, push }), maxMessageBytes)
      if (!byConfig) {
        byConfig = new Map()
        encodedPushes.set(push, byConfig)
      }
      byConfig.set(cacheKey, pieces)
    }
    try {
      for (const piece of pieces) this.channel.send(piece)
    } catch {
      // as in `send`
    }
  }

  private echoOf(
    docId: string,
    push: Extract<StateSyncLogPush, { kind: "entries" }>
  ): Extract<ServerWireMessage, { type: "echo" }> | undefined {
    const doc = this.docs.get(docId)
    const appending = doc?.appending
    if (!doc || !appending || push.entries.length === 0) return undefined
    const { entries, headVersion } = push
    const [first] = entries
    for (const [id, sent] of appending) {
      const skipped = sent.length - entries.length
      if (
        skipped >= 0 &&
        entries.every(
          (entry, i) => entry.bytes === sent[skipped + i] && entry.index === first.index + i
        )
      ) {
        appending.delete(id)
        if (appending.size === 0) doc.appending = undefined
        return { type: "echo", docId, id, firstIndex: first.index, headVersion, skipped }
      }
    }
    return undefined
  }

  /**
   * The document `doc` was opened for is not the one under its id any more: it is opened again,
   * and `access` asked again, at the next call, which subscribes again a client that wants the
   * pushes of the id. `behind` tells such a client to make that call. Not after a "notFound": a
   * client that answers "behind" with a sync would loop on an id with no document.
   */
  private letGo(docId: string, doc: ServedDoc, behind: boolean): void {
    if (this.docs.get(docId) !== doc) return
    // not after a "notFound": the syncs that wait for the same answer would ask again one by one
    if (behind) doc.voided = true
    this.docs.delete(docId)
    this.unsubscribeFrom(docId, doc)
    if (behind && this.wanted.has(docId)) this.forward(docId, { kind: "behind" })
    // its sessions leave the connection of that document. The next ping joins them again,
    // through the one there is now, if the client still has them: not at once, as a document
    // that stops because another one is under its id would show its sessions there meanwhile
    this.loseSessions(docId)
  }

  /** Stops forwarding the pushes of `doc`, if it was. */
  private unsubscribeFrom(docId: string, doc: ServedDoc): void {
    this.clearLaggingDoc(docId)
    const { unsubscribe } = doc
    doc.unsubscribe = undefined
    if (unsubscribe !== undefined) callLogging(unsubscribe)
  }

  /** Read before `access` decides: what it decides is for this document, or for none. */
  private async openDoc(docId: string): Promise<Binding> {
    const { store } = this
    const incarnation = await store.incarnationOf(docId)
    const access = this.access ? await this.access(docId) : undefined
    const connection = store.doc(docId).createConnection({ readOnly: access?.readOnly === true })
    return new Binding(store, docId, connection, incarnation)
  }

  private docOf(docId: string): ServedDoc {
    let doc = this.docs.get(docId)
    if (!doc) {
      let stopWaiting = () => {}
      const opening = this.openDoc(docId).catch((error: unknown) => {
        // a failure that is not a refusal says nothing of what it was
        const refused = error instanceof StateSyncLogError && error.code !== "unavailable"
        // not kept: the calls waiting for it share this answer, and the next call opens again
        if (this.docs.get(docId) === served) {
          this.docs.delete(docId)
          if (refused) {
            // its sessions leave the store, and wait here for the next call that opens it: if
            // they were forgotten, each ping would ask `access` again
            for (const join of this.joinsOf(docId)) this.dropMembership(join, false)
          } else if (!this.wanted.has(docId)) {
            // the next ping opens it again. A client that is subscribed reads again by
            // itself: its sessions wait for that as they are
            this.loseSessions(docId)
          }
        }
        return refused ? error : new StateSyncLogError("unavailable")
      })
      const served: ServedDoc = {
        calls: 0,
        opened: new Promise((resolve) => {
          stopWaiting = () => resolve(new StateSyncLogError("unavailable"))
          void opening.then(resolve)
        }),
        stopWaiting,
      }
      doc = served
      this.docs.set(docId, doc)
      void this.syncSubscription(docId, doc)
      void this.syncJoins(docId, doc)
    }
    return doc
  }

  // --- the ephemeral state -----------------------------------------------------------------------

  /**
   * The sessions the client had joined when it sent a ping (`joins` is docId, sessionId...).
   * What it sent before was read before: one it lacks here had its join lost (or dropped, or
   * refused), and one it no longer has had its leave lost.
   */
  private reconcile(joins: readonly string[]): void {
    if (joins.length === 0 && this.joins.size === 0) return
    const wanted = new Map<string, [docId: string, sessionId: string]>()
    for (let i = 0; i < joins.length; i += 2) {
      wanted.set(joinKey(joins[i], joins[i + 1]), [joins[i], joins[i + 1]])
    }
    // the departures first: they make room for the joins
    for (const join of [...this.joins.values()]) {
      if (!wanted.has(join.key)) this.leave(join, false)
    }
    for (const [key, [docId, sessionId]] of wanted) {
      if (!this.joins.has(key)) this.join(docId, sessionId)
    }
  }

  private join(docId: string, sessionId: string): void {
    if (!isEphemeralId(sessionId)) return
    const key = joinKey(docId, sessionId)
    let join = this.joins.get(key)
    if (join === undefined && this.joins.size >= MAX_DOCS) return
    // also for one joined before: its document may have been refused, and have no slot
    if (this.noRoomFor(docId) !== null) return
    if (join === undefined) {
      join = {
        key,
        docId,
        sessionId,
        membership: null,
        paused: false,
        binding: null,
        unsent: null,
      }
      this.joins.set(key, join)
    }
    this.startSilenceChecks()
    const doc = this.docs.get(docId)
    if (doc === undefined) {
      this.docOf(docId)
    } else {
      // a new join, or one sent again on this channel: then the store replaces the join and
      // keeps its values, and the old one is kept until then, for the session to leave if it
      // does so before
      void this.syncJoins(docId, doc, join)
    }
  }

  /**
   * Once `doc` opens, joins in the store, through its connection, the sessions of `docId`, or
   * only the one given.
   */
  private async syncJoins(docId: string, doc: ServedDoc, only?: ServedJoin): Promise<void> {
    const opened = await doc.opened
    if (this.stopped || this.docs.get(docId) !== doc || opened instanceof StateSyncLogError) return
    // one that never joined was not told if the document ended while `access` was asked
    const joins = () => this.joinsOf(docId).filter((join) => only === undefined || join === only)
    if (this.access && joins().some((join) => join.binding === null)) {
      const incarnation = await this.store.incarnationOf(docId).catch(() => undefined)
      if (this.stopped || this.docs.get(docId) !== doc) return
      if (incarnation !== opened.incarnation) return this.letGo(docId, doc, true)
    }
    for (const join of joins()) {
      // not one that left meanwhile: the store may push, and so make a session leave, as it joins
      if (this.joins.get(join.key) !== join) continue
      // a session does not pass to another document under the id: the next ping joins it
      if (join.binding !== null && join.binding.incarnation !== opened.incarnation) {
        this.leave(join, true)
      } else {
        this.joinInStore(join, opened)
      }
    }
  }

  /**
   * The document that the sessions of `docId` were joined to is over, and they are out of the
   * store. Those of a subscribed client wait for it to read and know: a ping would join them to
   * the document there is now. What was decided, or is being asked, was for the one that ended.
   */
  private roomEnded(docId: string): void {
    for (const join of this.joinsOf(docId)) {
      join.membership = null
      join.unsent = null
      if (!this.wanted.has(docId)) this.leave(join, true)
    }
    this.recheckAccess(docId)
  }

  private joinInStore(join: ServedJoin, binding: Binding): void {
    // one paused missed pushes: with no new join there is no list to repair them
    const { paused } = join
    join.paused = false
    const replaced = join.membership
    // not told of its own replacement
    join.membership = null
    let membership: StateSyncLogEphemeralMembership
    try {
      membership = binding.joinEphemeral(join.sessionId, (push) => {
        if (join.membership === membership) this.forwardEphemeral(join, push)
      })
    } catch (error) {
      console.error(error)
      // a session the store never joined is forgotten: the next ping joins it again
      join.membership = replaced
      if (replaced === null || paused) this.leave(join, true)
      return
    }
    join.membership = membership
    join.binding = binding
  }

  /** Leaves the join in the store, if there is one. */
  private dropMembership(join: ServedJoin, lost: boolean): void {
    const { membership } = join
    join.membership = null
    join.unsent = null
    join.paused = false
    // a call, not the bare method: the membership may be an object of a class
    if (membership !== null) callLogging(() => membership.leave(lost))
  }

  /**
   * The session is forgotten: by the client's word, or as lost, and then the next ping of a
   * client that still has it joins it again. Whether it was still joined.
   */
  private leave(join: ServedJoin, lost: boolean): boolean {
    const { key } = join
    if (this.joins.get(key) !== join) return false
    this.joins.delete(key)
    // not joined in the store yet: another channel may still hold the session there
    if (join.membership === null && join.binding === null && !lost) void this.leaveOnceOpen(join)
    this.dropMembership(join, lost)
    if (this.joins.size === 0) this.stopSilenceChecks()
    const doc = this.docs.get(join.docId)
    if (doc) this.release(join.docId, doc)
    return true
  }

  /**
   * Once its document opens, the session joins the store and leaves it at once: the store then
   * drops it from another channel that held it (a socket of the client that died), unless the
   * client joined it again meanwhile.
   */
  private async leaveOnceOpen(join: ServedJoin, doc = this.docs.get(join.docId)): Promise<void> {
    const { key, docId, sessionId } = join
    const opened = await doc?.opened
    if (this.stopped || this.joins.has(key)) return
    if (doc?.voided) {
      if (this.noRoomFor(docId) === null) await this.leaveOnceOpen(join, this.docOf(docId))
      return
    }
    if (!(opened instanceof Binding)) return
    callLogging(() => opened.joinEphemeral(sessionId, () => {}).leave(false))
  }

  private startSilenceChecks(): void {
    if (this.silenceTimer !== undefined || this.stopped) return
    this.silentChecks = 0
    this.silenceTimer = setInterval(() => {
      if (++this.silentChecks < SILENT_CHECKS) return
      // as if the channel had closed: the sessions are lost. The next ping of the client, if it
      // is still at this channel, joins them again
      this.stopSilenceChecks()
      for (const join of [...this.joins.values()]) this.leave(join, true)
    }, SILENCE_CHECK_MS)
  }

  private stopSilenceChecks(): void {
    clearInterval(this.silenceTimer)
    this.silenceTimer = undefined
  }

  private forwardEphemeral(join: ServedJoin, push: StateSyncLogEphemeralPush): void {
    if (this.stopped || push.kind === "disconnected") return
    if (push.kind === "ended") {
      this.roomEnded(join.docId)
      return
    }
    if (push.kind === "replaced") {
      // by another connection: the client is told so, and if it is still at this one, it joins
      // again (that word may be lost on the way: then its next ping joins it)
      if (this.leave(join, true)) {
        this.send({ type: "unjoined", docId: join.docId, sessionId: join.sessionId })
      }
      return
    }
    if (join.paused) return
    if (this.lagging === null && this.overCap()) this.startLagging()
    if (this.lagging === null) {
      this.sendEphemeral(join, push)
      return
    }
    // kept: the latest of each thing, sent once the queue goes down
    let unsent = join.unsent
    if (push.kind === "all" || unsent === null) {
      unsent = { all: null, lefts: new Map(), values: new Map() }
      join.unsent = unsent
    }
    switch (push.kind) {
      case "all":
        unsent.all = push.values
        break
      case "left":
        unsent.values.delete(push.sessionId)
        // lost only if every departure merged into it was
        unsent.lefts.set(push.sessionId, (unsent.lefts.get(push.sessionId) ?? true) && push.lost)
        break
      case "value": {
        let values = unsent.values.get(push.sessionId)
        if (values === undefined) {
          values = new Map()
          unsent.values.set(push.sessionId, values)
        }
        values.set(push.key, push.bytes)
        break
      }
    }
  }

  /** What was kept for a join while the client lagged: the list, the departures, the values. */
  private sendUnsent(join: ServedJoin, unsent: UnsentEphemeral): void {
    if (unsent.all !== null) this.sendEphemeral(join, { kind: "all", values: unsent.all })
    for (const [sessionId, lost] of unsent.lefts) {
      this.sendEphemeral(join, { kind: "left", sessionId, lost })
    }
    for (const [sessionId, values] of unsent.values) {
      for (const [key, bytes] of values) {
        this.sendEphemeral(join, { kind: "value", sessionId, key, bytes })
      }
    }
  }

  private sendEphemeral(join: ServedJoin, push: WireEphemeralPush): void {
    this.send({ type: "ephemeral", docId: join.docId, sessionId: join.sessionId, push })
  }

  /** Subscribes to the document or unsubscribes from it, whichever the client asked for last. */
  private async syncSubscription(docId: string, doc: ServedDoc): Promise<void> {
    const opened = await doc.opened
    // one that failed to open was forgotten as it failed
    if (this.stopped || this.docs.get(docId) !== doc || opened instanceof StateSyncLogError) return
    if (this.wanted.has(docId) !== (doc.unsubscribe !== undefined)) {
      if (doc.unsubscribe === undefined) {
        try {
          doc.unsubscribe = opened.subscribe(
            (push) => this.receive(docId, doc, push),
            () => this.receiveOfAnother(docId, doc)
          )
        } catch (error) {
          console.error(error)
        }
      } else {
        this.unsubscribeFrom(docId, doc)
      }
    }
    this.release(docId, doc)
  }

  private async answer(
    request: Extract<WireMessage, { type: "request" }>,
    attempt = 1
  ): Promise<void> {
    if (!(await this.answerThrough(request))) return
    if (this.stopped) return
    if (attempt < CALL_ATTEMPTS) {
      // asked again through the entry there is now. Another document may have taken the place
      // of the one let go of: the call is checked for room as when it arrived
      const refusal = this.noRoomFor(request.docId)
      if (refusal !== null) {
        this.send({ type: "error", id: request.id, ...refusal })
        return
      }
      return this.answer(request, attempt + 1)
    }
    const message = "the document or the rights to it changed meanwhile"
    this.send({ type: "error", id: request.id, code: "unavailable", message })
  }

  /** Answers the call through the entry of its id. Resolves with whether to ask it again. */
  private async answerThrough(
    request: Extract<WireMessage, { type: "request" }>
  ): Promise<boolean> {
    const { id, docId, method, args } = request
    const reads = method === "sync" || method === "getBlobs"
    const doc = this.docOf(docId)
    doc.calls++
    try {
      const opened = await doc.opened
      if (this.stopped) return false
      // nothing was done yet, and what `access` answered is void
      if (doc.voided) return true
      if (opened instanceof StateSyncLogError) throw opened
      const sent = method === "append" ? (args[0] as { entries?: unknown } | null)?.entries : null
      if (Array.isArray(sent)) (doc.appending ??= new Map()).set(id, sent)
      const value = await opened.call(method, args)
      if (this.stopped) return false
      // read with the old rights
      if (doc.voided && reads) return true
      if (method === "sync" && (value as { kind?: unknown } | null)?.kind === "notFound") {
        this.letGo(docId, doc, false)
      }
      this.send({ type: "result", id, value })
    } catch (error) {
      if (this.stopped) return false
      const mismatched = error instanceof StateSyncLogError && error.code === "historyMismatch"
      // what it failed with is of the old rights too, unless its document is not there any more
      if (doc.voided && reads && !mismatched) return true
      if (error instanceof StateSyncLogError) {
        // compared with the entry the call went through, whichever is the current one now.
        // `behind` also when the sync is asked again: its answer reaches the document that
        // asked only, and another one of the client on this id would stay where it was
        if (error.code === "notFound" || mismatched) {
          this.letGo(docId, doc, mismatched)
        }
        // a sync of another document than the one the entry was opened for is asked again
        if (mismatched && method === "sync") return true
        const message = error.message === error.code ? undefined : error.message
        const { requiredVersion, maxEntryBytes, history } = error
        this.send({
          type: "error",
          id,
          code: error.code,
          message,
          requiredVersion,
          maxEntryBytes,
          history,
        })
      } else {
        this.send({ type: "error", id, code: "unavailable" })
      }
    } finally {
      if (doc.appending?.delete(id) && doc.appending.size === 0) doc.appending = undefined
      doc.calls--
      this.release(docId, doc)
    }
    return false
  }
}

const mismatch = () => new StateSyncLogError("historyMismatch", OTHER_INCARNATION)

/**
 * The connection of an entry, bound to the document that was under its id when the entry was
 * opened (`incarnation`, null for none). Nothing of another document goes through it: a call of
 * another one fails with "historyMismatch", and a push of another one is not passed on.
 */
class Binding {
  constructor(
    private readonly store: StateSyncLogProtocolServerStore,
    private readonly docId: string,
    private readonly connection: StateSyncLogConnection,
    readonly incarnation: string | null
  ) {}

  /** The arguments come from the network: the connection is the one that checks them. */
  async call(method: string, args: unknown[]): Promise<unknown> {
    const { connection, incarnation } = this
    const [arg] = args
    switch (method) {
      case "sync": {
        // the store compares the incarnation in the same step as it reads, whatever the client said
        const stamped =
          arg !== null && typeof arg === "object" ? { ...arg, expected: incarnation } : arg
        const value = await connection.sync(stamped as StateSyncLogSyncArgs)
        const answered = (value as { incarnation?: unknown } | null)?.incarnation
        if (typeof answered === "string" && answered !== incarnation) throw mismatch()
        return value
      }
      case "getBlobs": {
        // no document was there: nothing is read
        if (incarnation === null) throw mismatch()
        const blobs = await connection.getBlobs(arg as string[])
        // a blob is the one its key asks for, but one the answer lacks may be another document's
        if ((await this.store.incarnationOf(this.docId)) !== incarnation) throw mismatch()
        return blobs
      }
      case "append":
        return connection.append(this.write(arg) as StateSyncLogAppendArgs)
      case "commit":
        return connection.commit(this.write(arg) as StateSyncLogCommitArgs)
      case "putBlobs":
        return connection.putBlobs(this.write(arg) as StateSyncLogPutBlobsArgs)
      case "touchBlobs":
        return connection.touchBlobs(this.write(arg) as StateSyncLogTouchBlobsArgs)
      default:
        throw new StateSyncLogError("invalidValue", `unknown method ${method}`)
    }
  }

  /**
   * A write says the incarnation it is for: only this one goes through (one that says none is
   * malformed, and refused by the connection).
   */
  private write(arg: unknown): unknown {
    const stated = (arg as { incarnation?: unknown } | null)?.incarnation
    if (typeof stated === "string") checkIncarnation(stated, this.incarnation)
    return arg
  }

  joinEphemeral(
    sessionId: string,
    listener: (push: StateSyncLogEphemeralPush) => void
  ): StateSyncLogEphemeralMembership {
    return this.connection.joinEphemeral(sessionId, listener)
  }

  /** `onPush` gets the pushes of the document; `ofAnother` is called for one of another. */
  subscribe(onPush: (push: StateSyncLogPush) => void, ofAnother: () => void): () => void {
    return this.connection.subscribe((push) => {
      // a deletion too: a late one of an older document is not the end of this one
      const of = "incarnation" in push ? push.incarnation : undefined
      if (of === undefined || of === this.incarnation) onPush(push)
      else ofAnother()
    })
  }
}
