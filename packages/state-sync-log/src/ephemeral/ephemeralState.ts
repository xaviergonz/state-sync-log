import {
  isEphemeralId,
  type StateSyncLogEphemeralMembership,
  type StateSyncLogEphemeralPush,
  type StoreLimits,
} from "../contracts/connection"
import { StateSyncLogError } from "../contracts/error"
import type { StateSyncLogDoc } from "../doc/StateSyncLogDoc"
import { type DocInternals, docInternals } from "../doc/txObserver"
import { utf8Decoder, utf8Encoder } from "../encoding/utf8"
import { cloneValue, isValidValue, MAX_DEPTH } from "../ops/valueDomain"
import { sameBytes } from "../utils/bytes"
import { callLogging } from "../utils/callLogging"
import { deepFreeze } from "../utils/deep"
import { generateID } from "../utils/id"
import { isObject } from "../utils/object"

/** Another client that is showing something under a key. */
export type StateSyncLogEphemeralPeer<Value extends NonNullable<unknown>> = {
  /**
   * Random, one per open document, kept across reconnections and the same under every key. Two
   * tabs of a user are two sessions: who the user is goes in the value.
   */
  readonly sessionId: string
  /** What it shows, frozen. The parts that did not change are the same objects. */
  readonly value: Value
}

/** Frozen, and the same object while nothing in it changes. */
export type StateSyncLogEphemeralValues<Value extends NonNullable<unknown>> = {
  /** What this client shows, or null if it shows nothing. */
  readonly local: Value | null
  /** The others, without this client, in the order they were first heard. */
  readonly peers: readonly StateSyncLogEphemeralPeer<Value>[]
}

/**
 * What each client shows to the others under one key while it is here, such as its cursor.
 * Nothing of it is saved. It ends with the document: `local` is null and `peers` empty, and
 * `setLocal` does nothing from then on. Every method works detached.
 */
export interface StateSyncLogEphemeralState<Value extends NonNullable<unknown>> {
  /** What this client and the others show now. */
  readonly getState: () => StateSyncLogEphemeralValues<Value>
  /** Called after each change of `getState()`. Returns what unsubscribes. */
  readonly subscribe: (listener: () => void) => () => void
  /**
   * Replaces what this client shows, never what the others do, or with null leaves their lists
   * under this key. Does nothing if `value` is equal to what it shows. A JSON value: throws
   * "invalidValue", or "tooLarge" above the `maxEphemeralStateBytes` (8 KB by default) or the
   * `maxEphemeralStateKeys` (64 by default) of the store, having changed nothing. It can be
   * called on every pointer move.
   */
  readonly setLocal: (value: Value | null) => void
}

/** After the first, one value of a key goes out every this often at most. */
const SEND_EVERY_MS = 50
/** How long a peer whose connection was lost is kept, for it to come back. */
const LOST_FOR_MS = 5000

/** The time in ms, by a clock that setting the one of the computer does not move. */
const now = (): number => performance.now()

/** The state of every key nobody shows anything under: one object. */
const EMPTY: StateSyncLogEphemeralValues<never> = Object.freeze({
  local: null,
  peers: Object.freeze([]),
})

/** What could not be decoded: it is not shown. */
const INVALID = Symbol("invalid")

/** What a peer shows under a key, as it came, and decoded once a key in use needs it. */
type Peer = {
  bytes: Uint8Array
  /** Whether its connection was lost, and when it is taken away if it does not show it again. */
  doubt: number | null
  /** The bytes `shown` was decoded from. */
  decoded: Uint8Array | null
  /** The peer as the lists give it, or INVALID. */
  shown: StateSyncLogEphemeralPeer<NonNullable<unknown>> | typeof INVALID
}

/** What this client shows under a key. */
type Local = {
  value: NonNullable<unknown>
  bytes: Uint8Array
  /** When the last value of the key went out, also one shown before it was taken back. */
  sentAt: number
  /** The send that waits for `SEND_EVERY_MS`, if one does. */
  timer: ReturnType<typeof setTimeout> | null
}

/** A key in use: it has a listener, a value of this client or a peer. */
type InUse = {
  facade: StateSyncLogEphemeralState<NonNullable<unknown>>
  listeners: Set<() => void>
  state: StateSyncLogEphemeralValues<NonNullable<unknown>>
  /** The state its listeners were last told of, or found when the first subscribed. */
  told: StateSyncLogEphemeralValues<NonNullable<unknown>>
  /** Something of the key changed since `state` was made. */
  stale: boolean
  /** Its peers changed since `state` was made. */
  peersStale: boolean
}

/** `next`, with the parts that are equal to those of `previous` taken from it. */
function share(previous: unknown, next: unknown): unknown {
  if (previous === next) return previous
  if (!isObject(previous) || !isObject(next)) return next
  if (Array.isArray(next)) {
    if (!Array.isArray(previous)) return next
    let same = next.length === previous.length
    for (let i = 0; i < next.length; i++) {
      next[i] = share(previous[i], next[i])
      if (next[i] !== previous[i]) same = false
    }
    return same ? previous : next
  }
  if (Array.isArray(previous)) return next
  const before = previous as Record<string, unknown>
  const after = next as Record<string, unknown>
  const keys = Object.keys(after)
  let same = keys.length === Object.keys(before).length
  for (const key of keys) {
    if (Object.hasOwn(before, key)) after[key] = share(before[key], after[key])
    if (!Object.hasOwn(before, key) || after[key] !== before[key]) same = false
  }
  return same ? previous : next
}

/** The ephemeral state of one document: one join, whatever keys are used. */
class DocEphemeral {
  /** Not the id of the session of the txs: that one is renewed when own edits are discarded. */
  private readonly sessionId = generateID()
  private membership: StateSyncLogEphemeralMembership | null = null
  private ended: boolean
  /** In the order they were shown. */
  private readonly local = new Map<string, Local>()
  /** The keys taken back, whose retraction goes out in a microtask. */
  private readonly retracting = new Set<string>()
  /**
   * When the last value went out, of keys taken back soon after it (pruned at each take-back, so
   * some may be older): shown again, the next value waits for it too.
   */
  private readonly takenBackSentAt = new Map<string, number>()
  /** What the others show, of every key, by key and session, in the order first heard. */
  private readonly peers = new Map<string, Map<string, Peer>>()
  readonly inUse = new Map<string, InUse>()
  private doubtTimer: ReturnType<typeof setTimeout> | null = null
  private doubtAt = Number.POSITIVE_INFINITY
  private limits: StoreLimits
  /** How deep in a step: the listeners are told as the outermost one ends. */
  private depth = 0
  private readonly changed = new Set<string>()

  constructor(private readonly internals: DocInternals<object>["ephemeral"]) {
    this.ended = internals.ended()
    this.limits = internals.limits()
    if (!this.ended) {
      internals.watch({
        limitsChanged: () => this.step(() => this.limitsChanged()),
        ending: () => this.step(() => this.end()),
      })
    }
  }

  // --- keys --------------------------------------------------------------------------------------

  facadeOf(key: string): StateSyncLogEphemeralState<NonNullable<unknown>> {
    const used = this.inUse.get(key)
    if (used !== undefined) return used.facade
    const facade: StateSyncLogEphemeralState<NonNullable<unknown>> = Object.freeze({
      getState: () => this.stateOf(key, facade),
      subscribe: (listener: () => void) => this.subscribe(key, facade, listener),
      setLocal: (value: NonNullable<unknown> | null) =>
        this.step(() => this.setLocal(key, facade, value)),
    })
    if (this.isUsed(key)) this.use(key, facade)
    return facade
  }

  private isUsed(key: string): boolean {
    return (
      (this.inUse.get(key)?.listeners.size ?? 0) > 0 || this.local.has(key) || this.peers.has(key)
    )
  }

  /** The key in use, with `facade` as its face if it had none. */
  private use(key: string, facade: InUse["facade"]): InUse {
    let used = this.inUse.get(key)
    if (used === undefined) {
      used = {
        facade,
        listeners: new Set(),
        state: EMPTY,
        told: EMPTY,
        stale: true,
        peersStale: true,
      }
      this.inUse.set(key, used)
    }
    return used
  }

  private stateOf(key: string, facade: InUse["facade"]): StateSyncLogEphemeralValues<never> {
    if (this.ended || !this.isUsed(key)) return EMPTY
    const used = this.use(key, facade)
    if (used.stale) {
      used.stale = false
      used.state = this.build(key, used.state, used.peersStale)
      used.peersStale = false
    }
    return used.state as StateSyncLogEphemeralValues<never>
  }

  /**
   * The state of a key now, `previous` (or parts of it) if nothing (or that) changed. The peers
   * are looked at only if `peersChanged`.
   */
  private build(
    key: string,
    previous: InUse["state"],
    peersChanged: boolean
  ): StateSyncLogEphemeralValues<NonNullable<unknown>> {
    const local = this.local.get(key)?.value ?? null
    const before = previous.peers
    let peers = before
    if (peersChanged) {
      const shown: StateSyncLogEphemeralPeer<NonNullable<unknown>>[] = []
      for (const [sessionId, peer] of this.peers.get(key) ?? []) {
        if (peer.decoded !== peer.bytes) {
          peer.decoded = peer.bytes
          peer.shown = this.decode(sessionId, peer.bytes, peer.shown)
        }
        if (peer.shown !== INVALID) shown.push(peer.shown)
      }
      if (shown.length !== before.length || shown.some((peer, i) => peer !== before[i])) {
        peers = Object.freeze(shown)
      }
    }
    if (local === previous.local && peers === before) return previous
    if (local === null && peers.length === 0) return EMPTY
    return Object.freeze({ local, peers })
  }

  private decode(
    sessionId: string,
    bytes: Uint8Array,
    was: Peer["shown"]
  ): StateSyncLogEphemeralPeer<NonNullable<unknown>> | typeof INVALID {
    let value: unknown
    try {
      value = JSON.parse(utf8Decoder.decode(bytes))
    } catch {
      return INVALID
    }
    if (value === null || !isValidValue(value, MAX_DEPTH)) return INVALID
    const previous = was === INVALID ? undefined : was.value
    const shared = deepFreeze(share(previous, value)) as NonNullable<unknown>
    if (was !== INVALID && shared === was.value) return was
    return Object.freeze({ sessionId, value: shared })
  }

  private subscribe(key: string, facade: InUse["facade"], listener: () => void): () => void {
    if (typeof listener !== "function") throw new TypeError("a listener is a function")
    if (this.ended) return () => {}
    this.join()
    const used = this.use(key, facade)
    // a wrapper, so that the same function subscribed twice counts as two listeners
    const wrapped = () => listener()
    // the first is told what changes from here on; a later one also what the others were not
    // told yet
    if (used.listeners.size === 0) used.told = this.stateOf(key, facade)
    used.listeners.add(wrapped)
    return () => {
      if (!used.listeners.delete(wrapped)) return
      this.release(key)
    }
  }

  /** Forgets a key that is not in use any more. */
  private release(key: string): void {
    if (!this.isUsed(key)) this.inUse.delete(key)
  }

  // --- steps and listeners -------------------------------------------------------------------------

  /** Runs `run`, and tells the listeners of what it changed once the outermost step ends. */
  private step<T>(run: () => T): T {
    this.depth++
    try {
      return run()
    } finally {
      this.depth--
      if (this.depth === 0) this.tell()
    }
  }

  private touched(key: string): void {
    this.changed.add(key)
    const used = this.inUse.get(key)
    if (used !== undefined) used.stale = true
  }

  /** Its peers changed too. */
  private peersTouched(key: string): void {
    this.touched(key)
    const used = this.inUse.get(key)
    if (used !== undefined) used.peersStale = true
  }

  /** Every key changed is brought up to date before any listener is called. */
  private tell(): void {
    if (this.changed.size === 0) return
    const keys = [...this.changed]
    this.changed.clear()
    const toTell: [InUse, () => void][] = []
    for (const key of keys) {
      const used = this.inUse.get(key)
      if (used === undefined) continue
      if (used.listeners.size > 0) {
        // against what the listeners were told: one may have read the state since
        const state = this.stateOf(key, used.facade)
        if (state !== used.told) {
          used.told = state
          for (const listener of used.listeners) toTell.push([used, listener])
        }
      }
      this.release(key)
    }
    this.step(() => {
      for (const [used, listener] of toTell) {
        // one taken off by an earlier listener of the round is not called
        if (!used.listeners.has(listener)) continue
        callLogging(listener)
      }
    })
  }

  // --- what this client shows ----------------------------------------------------------------------

  private join(): void {
    if (this.membership !== null || this.ended) return
    this.membership = this.internals.connection.joinEphemeral(this.sessionId, (push) =>
      this.step(() => this.receive(push))
    )
  }

  private show(key: string, bytes: Uint8Array | null): void {
    this.membership?.show(key, bytes)
  }

  private setLocal(key: string, facade: InUse["facade"], value: NonNullable<unknown> | null): void {
    if (this.ended) return
    const was = this.local.get(key)
    if (value === null) {
      if (was !== undefined) this.takeBack(key, was)
      return
    }
    // the clone takes the parts equal to those shown: all of them if the value is the same
    const shared = share(was?.value, cloneValue(value)) as NonNullable<unknown>
    if (was !== undefined && shared === was.value) return
    const bytes = utf8Encoder.encode(JSON.stringify(shared))
    if (bytes.length > this.limits.maxEphemeralStateBytes) {
      throw new StateSyncLogError("tooLarge", "the value is larger than the store takes")
    }
    if (was === undefined && this.local.size >= this.limits.maxEphemeralStateKeys) {
      throw new StateSyncLogError("tooLarge", "this client shows something under too many keys")
    }
    this.join()
    deepFreeze(shared)
    this.use(key, facade)
    this.touched(key)
    if (was !== undefined) {
      was.value = shared
      was.bytes = bytes
      this.sendSoon(key, was)
      return
    }
    // if the key was taken back in this task, its retraction has not gone out: this value
    // replaces the one the store has, and no retraction is needed
    this.retracting.delete(key)
    // the ones taken back go first: the store counts the keys of the session
    this.sendRetractions()
    const sentAt = this.takenBackSentAt.get(key) ?? Number.NEGATIVE_INFINITY
    this.takenBackSentAt.delete(key)
    const local: Local = { value: shared, bytes, sentAt, timer: null }
    this.local.set(key, local)
    this.sendSoon(key, local)
  }

  /** Stops showing `local` under `key`: the retraction goes out in a microtask. */
  private takeBack(key: string, local: Local): void {
    if (local.timer !== null) clearTimeout(local.timer)
    this.local.delete(key)
    const at = now()
    for (const [taken, sentAt] of this.takenBackSentAt) {
      if (at - sentAt >= SEND_EVERY_MS) this.takenBackSentAt.delete(taken)
    }
    if (at - local.sentAt < SEND_EVERY_MS) this.takenBackSentAt.set(key, local.sentAt)
    this.touched(key)
    // in a microtask: a value given in the same task takes its place
    if (this.retracting.size === 0) queueMicrotask(() => this.step(() => this.sendRetractions()))
    this.retracting.add(key)
  }

  private sendRetractions(): void {
    const keys = [...this.retracting]
    this.retracting.clear()
    for (const key of keys) this.show(key, null)
  }

  /** Now, or once `SEND_EVERY_MS` have gone by since the last value of the key went. */
  private sendSoon(key: string, local: Local): void {
    if (local.timer !== null) return
    const wait = local.sentAt + SEND_EVERY_MS - now()
    if (!(wait > 0)) {
      this.sendNow(key, local)
      return
    }
    // taking the key back and the end clear the timer
    local.timer = setTimeout(() => this.sendNow(key, local), wait)
  }

  private sendNow(key: string, local: Local): void {
    if (local.timer !== null) {
      clearTimeout(local.timer)
      local.timer = null
    }
    local.sentAt = now()
    this.show(key, local.bytes)
  }

  /** The store may take less: what does not fit is not shown, and what is left is sent again. */
  private limitsChanged(): void {
    const was = this.limits
    this.limits = this.internals.limits()
    const { maxEphemeralStateBytes: maxBytes, maxEphemeralStateKeys: maxKeys } = this.limits
    if (
      this.ended ||
      (maxBytes >= was.maxEphemeralStateBytes && maxKeys >= was.maxEphemeralStateKeys)
    ) {
      return
    }
    let kept = 0
    for (const [key, local] of this.local) {
      if (local.bytes.length <= maxBytes && kept < maxKeys) kept++
      else this.takeBack(key, local)
    }
    this.sendRetractions()
    for (const [key, local] of this.local) this.sendNow(key, local)
  }

  // --- what the others show ------------------------------------------------------------------------

  private receive(push: StateSyncLogEphemeralPush): void {
    if (this.ended) return
    switch (push.kind) {
      case "all":
        this.receiveAll(push.values)
        break
      case "value":
        if (push.sessionId === this.sessionId) break
        if (push.bytes === null) this.removePeer(push.key, push.sessionId)
        else this.setPeer(push.key, push.sessionId, push.bytes)
        break
      case "left":
        if (push.lost) {
          this.doubt((_key, sessionId) => sessionId === push.sessionId, true)
        } else {
          for (const key of [...this.peers.keys()]) this.removePeer(key, push.sessionId)
        }
        break
      case "disconnected":
        this.doubt(() => true, false)
        break
      case "ended":
        // only without a protocol server. The document may be the same one still (a deletion
        // told late): it joins again, and leaves when it knows that it ended
        this.membership = null
        this.join()
        break
    }
  }

  private receiveAll(values: readonly { sessionId: string; key: string; bytes: Uint8Array }[]) {
    const own = new Map<string, Uint8Array>()
    /** The sessions listed, by key. */
    const listed = new Map<string, Set<string>>()
    for (const { sessionId, key, bytes } of values) {
      if (sessionId === this.sessionId) {
        own.set(key, bytes)
        continue
      }
      let sessions = listed.get(key)
      if (sessions === undefined) {
        sessions = new Set()
        listed.set(key, sessions)
      }
      sessions.add(sessionId)
      this.setPeer(key, sessionId, bytes)
    }
    // the ones not in the list go, unless they show something again soon
    this.doubt((key, sessionId) => listed.get(key)?.has(sessionId) !== true, false)
    // what this client shows and the store does not have, or has otherwise: what it took back
    // first, then the rest in the order it was shown
    for (const key of own.keys()) {
      if (!this.local.has(key)) this.retracting.add(key)
    }
    this.sendRetractions()
    for (const [key, local] of this.local) {
      const stored = own.get(key)
      if (stored === undefined || !sameBytes(stored, local.bytes)) this.sendNow(key, local)
    }
  }

  private setPeer(key: string, sessionId: string, bytes: Uint8Array): void {
    let peers = this.peers.get(key)
    if (peers === undefined) {
      peers = new Map()
      this.peers.set(key, peers)
    }
    const peer = peers.get(sessionId)
    if (peer === undefined) {
      peers.set(sessionId, { bytes, doubt: null, decoded: null, shown: INVALID })
      this.peersTouched(key)
      return
    }
    // shown again, also with the same value: it stays
    peer.doubt = null
    if (sameBytes(peer.bytes, bytes)) return
    peer.bytes = bytes
    this.peersTouched(key)
  }

  private removePeer(key: string, sessionId: string): void {
    const peers = this.peers.get(key)
    if (peers === undefined || !peers.delete(sessionId)) return
    if (peers.size === 0) this.peers.delete(key)
    this.peersTouched(key)
  }

  /**
   * The peers of the sessions `of` picks may be gone: each is taken away `LOST_FOR_MS` from now
   * unless it shows something again. `renew`: also the ones that were in doubt already.
   */
  private doubt(of: (key: string, sessionId: string) => boolean, renew: boolean): void {
    const at = now() + LOST_FOR_MS
    for (const [key, peers] of this.peers) {
      for (const [sessionId, peer] of peers) {
        if (of(key, sessionId) && (peer.doubt === null || renew)) peer.doubt = at
      }
    }
    this.watchDoubts()
  }

  /** One timer, for the first peer in doubt to go. */
  private watchDoubts(): void {
    let first = Number.POSITIVE_INFINITY
    for (const peers of this.peers.values()) {
      for (const peer of peers.values()) {
        if (peer.doubt !== null && peer.doubt < first) first = peer.doubt
      }
    }
    if (first === this.doubtAt) return
    if (this.doubtTimer !== null) clearTimeout(this.doubtTimer)
    this.doubtTimer = null
    this.doubtAt = first
    if (first === Number.POSITIVE_INFINITY) return
    this.doubtTimer = setTimeout(
      () => {
        this.doubtTimer = null
        this.doubtAt = Number.POSITIVE_INFINITY
        this.step(() => this.dropDoubts())
      },
      Math.max(0, first - now())
    )
  }

  private dropDoubts(): void {
    const at = now()
    // a Map may lose entries while it is walked
    for (const [key, peers] of this.peers) {
      for (const [sessionId, peer] of peers) {
        if (peer.doubt !== null && peer.doubt <= at) this.removePeer(key, sessionId)
      }
    }
    this.watchDoubts()
  }

  // --- the end -------------------------------------------------------------------------------------

  /** The document ends: this session says goodbye while it still has a connection. */
  private end(): void {
    if (this.ended) return
    this.ended = true
    const { membership } = this
    this.membership = null
    if (membership !== null) callLogging(() => membership.leave(false))
    for (const local of this.local.values()) if (local.timer !== null) clearTimeout(local.timer)
    if (this.doubtTimer !== null) clearTimeout(this.doubtTimer)
    this.doubtTimer = null
    // as the step ends, the listeners of the keys that were not empty are told they are, and
    // nothing else from here on: only the keys in use have listeners to tell
    for (const key of this.inUse.keys()) this.touched(key)
    this.local.clear()
    this.takenBackSentAt.clear()
    this.peers.clear()
    this.retracting.clear()
  }
}

const ofDocs = new WeakMap<object, DocEphemeral>()

/**
 * The ephemeral state of a document under a key, which is never saved. Keys are independent of
 * each other. It is the same object each time while the key is in use (it has a listener, a local
 * value or a peer); otherwise, any two for one key show and change the same. A document sends and
 * receives nothing of this until `setLocal` or `subscribe` is called. Throws a TypeError if `key`
 * is not a well-formed string (no lone surrogates) of 1 to 256 characters.
 *
 * ```ts
 * const cursors = ephemeralState<Cursor>(doc, "cursors")
 * board.onpointermove = (event) => cursors.setLocal({ user: me, ...toBoard(event) })
 * reaction(cursors, ({ peers }) => peers, drawCursors, { fireImmediately: true })
 * ```
 */
export function ephemeralState<Value extends NonNullable<unknown>>(
  // biome-ignore lint/suspicious/noExplicitAny: any document
  doc: StateSyncLogDoc<any>,
  key: string
): StateSyncLogEphemeralState<Value> {
  if (!isEphemeralId(key)) {
    throw new TypeError("a key is a well-formed string of 1 to 256 characters")
  }
  let ephemeral = ofDocs.get(doc)
  if (ephemeral === undefined) {
    ephemeral = new DocEphemeral(docInternals<object>(doc).ephemeral)
    ofDocs.set(doc, ephemeral)
  }
  return ephemeral.facadeOf(key) as unknown as StateSyncLogEphemeralState<Value>
}
