import type {
  StateSyncLogConnection,
  StateSyncLogEphemeralPush,
  StateSyncLogEphemeralValue,
  StateSyncLogPush,
} from "../contracts/connection"
import {
  isErrorCode,
  type StateSyncLogErrorCode,
  type StateSyncLogStoreHistory,
} from "../contracts/error"
import { encodeFrame, frameValue, isEntry, type OpenedFrame, openFrame } from "../encoding/frame"
import { isBytes } from "../utils/bytes"
import { isCount } from "../utils/isCount"

export type RpcMethod = Exclude<
  keyof StateSyncLogConnection,
  "docId" | "subscribe" | "joinEphemeral"
>

/**
 * What the server pushes to a join of the ephemeral state. "disconnected" and
 * "ended" never travel, and "replaced" travels as `unjoined`.
 */
export type WireEphemeralPush = Exclude<
  StateSyncLogEphemeralPush,
  { kind: "disconnected" | "replaced" | "ended" }
>

/** Messages sent from client to server. */
export type ClientWireMessage =
  | {
      type: "request"
      id: number
      docId: string
      method: string
      args: unknown[]
    }
  /**
   * The client wants the pushes of that document. `attempt` is a number the client gives each
   * subscribe it sends, another one each time: a refusal says which one it is of.
   */
  | { type: "subscribe"; docId: string; attempt: number }
  /** The client no longer wants them. */
  | { type: "unsubscribe"; docId: string }
  /**
   * The client asks whether the channel still carries messages, and says which sessions it has
   * joined: `joins` is docId, sessionId, docId, sessionId... Without it (a ping decoded from a
   * peer speaking a different protocol version) it says nothing of them. `at` is when it was sent,
   * by a clock of the client's: the pong returns it.
   */
  | { type: "ping"; joins?: readonly string[]; at?: number }
  /** The session joins the ephemeral state of the document, until it leaves. */
  | { type: "join"; docId: string; sessionId: string }
  /** What the session shows under a key now, or nothing (null). */
  | { type: "show"; docId: string; sessionId: string; key: string; bytes: Uint8Array | null }
  /** The session leaves the ephemeral state of the document. */
  | { type: "leave"; docId: string; sessionId: string; lost: boolean }

/** Messages sent from server to client. */
export type ServerWireMessage =
  | { type: "result"; id: number; value: unknown }
  | {
      type: "error"
      id: number
      code: StateSyncLogErrorCode
      message?: string
      /** With "versionRequired": the version the document requires, when it is the document. */
      requiredVersion?: number
      /** With "tooLarge": the largest entry the store takes. */
      maxEntryBytes?: number
      /** With "historyMismatch": the history the store is on. */
      history?: StateSyncLogStoreHistory
    }
  | { type: "push"; docId: string; push: StateSyncLogPush }
  /**
   * The push of the entries the client appended with the call `id`, without their bytes, which
   * it has: where they are in the log is all it is missing.
   */
  | {
      type: "echo"
      docId: string
      id: number
      firstIndex: number
      headVersion: number
      skipped: number
    }
  /**
   * Answer to "ping", with its `at` and how many pushes (and echoes) the server has sent on the
   * channel (not when decoded from a peer speaking a different protocol version).
   */
  | { type: "pong" }
  | { type: "pong"; pushCount: number; at?: number }
  /**
   * The subscribe `attempt` of that document was not taken, and why: the pushes of the document
   * will not come. A subscribe that is taken is not answered. Not a push: it is not counted as
   * one.
   */
  | {
      type: "refused"
      docId: string
      attempt: number
      code: StateSyncLogErrorCode
      message?: string
    }
  /**
   * A push of the ephemeral state of the document, for the join of the session `sessionId`. Not
   * a push of the document: it is not counted as one.
   */
  | { type: "ephemeral"; docId: string; sessionId: string; push: WireEphemeralPush }
  /** A session of the client is not joined any more: the client joins it again if it has it. */
  | { type: "unjoined"; docId: string; sessionId: string }
  /** A long message of the client is arriving: its pieces are not lost, nor is the link. */
  | { type: "receiving" }

export type SentWireMessage = ClientWireMessage | ServerWireMessage

/**
 * What decoding a frame produces. `invalid` and `unsupported` never travel on the wire: they
 * represent requests that cannot be served but whose `id` can still be answered with an error.
 */
export type WireMessage =
  | SentWireMessage
  | { type: "invalid"; id: number }
  | { type: "unsupported"; id: number; protocol: number }

/**
 * The version of the messages. It travels in the header of every frame, and goes up when the
 * messages change in a way the other side would not understand. Two things never change, so that
 * a side can always tell the other that it does not speak its protocol: the frame, and the first
 * elements of a request (`[REQUEST, id]`) and of an error (`[ERROR, id, code, message]`).
 */
export const PROTOCOL = 22

const REQUEST = 0
const RESULT = 1
const ERROR = 2
const PUSH = 3
const SUBSCRIBE = 4
const UNSUBSCRIBE = 5
const PING = 6
const PONG = 7
const ECHO = 8
const REFUSED = 9
const JOIN = 10
const SHOW = 11
const LEAVE = 12
const EPHEMERAL = 13
const UNJOINED = 14
const RECEIVING = 15

// the kinds of an ephemeral push, in the place of their names
const ALL = 0
const VALUE = 1
const LEFT = 2

/** The key of a join of the ephemeral state: a session of a document. */
export const joinKey = (docId: string, sessionId: string) => `${docId}\0${sessionId}`

/** A frame of the protocol: one of this version. */
export const encodeProtocolFrame = (payload: unknown): Uint8Array => encodeFrame(payload, PROTOCOL)

export function encodeMessage(message: SentWireMessage): Uint8Array {
  switch (message.type) {
    case "request":
      return encodeProtocolFrame([REQUEST, message.id, message.docId, message.method, message.args])
    case "result":
      return encodeProtocolFrame(
        message.value === undefined ? [RESULT, message.id] : [RESULT, message.id, message.value]
      )
    case "error": {
      const { history } = message
      const frame: unknown[] = [
        ERROR,
        message.id,
        message.code,
        message.message ?? null,
        message.requiredVersion ?? null,
        message.maxEntryBytes ?? null,
        history === undefined ? null : [history.generation, history.incarnation],
      ]
      // what is not said is left out at the end
      while (frame.length > 3 && frame[frame.length - 1] === null) frame.pop()
      return encodeProtocolFrame(frame)
    }
    case "push":
      // the one that is sent the most, without the names of its properties
      return encodeProtocolFrame(
        message.push.kind === "entries"
          ? [
              PUSH,
              message.docId,
              message.push.entries,
              message.push.headVersion,
              message.push.incarnation,
            ]
          : [PUSH, message.docId, message.push]
      )
    case "echo":
      return encodeProtocolFrame([
        ECHO,
        message.docId,
        message.id,
        message.firstIndex,
        message.headVersion,
        message.skipped,
      ])
    case "subscribe":
      return encodeProtocolFrame([SUBSCRIBE, message.docId, message.attempt])
    case "unsubscribe":
      return encodeProtocolFrame([UNSUBSCRIBE, message.docId])
    case "ping":
      return encodeProtocolFrame(
        message.joins === undefined ? [PING] : [PING, message.joins, message.at]
      )
    case "pong":
      return encodeProtocolFrame(
        "pushCount" in message ? [PONG, message.pushCount, message.at] : [PONG]
      )
    case "refused":
      return encodeProtocolFrame([
        REFUSED,
        message.docId,
        message.attempt,
        message.code,
        message.message ?? null,
      ])
    case "join":
      return encodeProtocolFrame([JOIN, message.docId, message.sessionId])
    case "show":
      return encodeProtocolFrame([
        SHOW,
        message.docId,
        message.sessionId,
        message.key,
        message.bytes,
      ])
    case "leave":
      return encodeProtocolFrame([LEAVE, message.docId, message.sessionId, message.lost])
    case "unjoined":
      return encodeProtocolFrame([UNJOINED, message.docId, message.sessionId])
    case "receiving":
      return encodeProtocolFrame([RECEIVING])
    case "ephemeral":
      return encodeProtocolFrame([
        EPHEMERAL,
        message.docId,
        message.sessionId,
        ...ephemeralPayloadOf(message.push),
      ])
  }
}

/** The elements of an ephemeral push, from the fourth on: the inverse of `ephemeralPushOf`. */
function ephemeralPayloadOf(push: WireEphemeralPush): unknown[] {
  switch (push.kind) {
    case "all":
      return [ALL, push.values.map((value) => [value.sessionId, value.key, value.bytes])]
    case "value":
      return [VALUE, push.sessionId, push.key, push.bytes]
    case "left":
      return [LEFT, push.sessionId, push.lost]
  }
}

/** `undefined` for whatever is not a message and cannot be answered. Never throws. */
export function decodeMessage(frame: unknown): WireMessage | undefined {
  if (!isBytes(frame)) return undefined

  let opened: OpenedFrame
  try {
    opened = openFrame(frame)
  } catch {
    return undefined
  }

  const raw = opened.payload
  const requestId =
    Array.isArray(raw) && raw[0] === REQUEST && isId(raw[1]) ? (raw[1] as number) : undefined
  const invalid: WireMessage | undefined =
    requestId === undefined ? undefined : { type: "invalid", id: requestId }

  if (opened.version !== PROTOCOL) {
    if (requestId !== undefined) {
      return { type: "unsupported", id: requestId, protocol: opened.version }
    }
    // an error is read from another protocol: it is how the other side says so. So are a ping
    // and its answer: they say that the channel works, whatever is spoken over it
    if (!Array.isArray(raw) || (raw[0] !== ERROR && raw[0] !== PING && raw[0] !== PONG)) {
      return undefined
    }
  }

  let payload: unknown
  try {
    payload = frameValue(raw, opened.parts)
  } catch {
    return invalid
  }
  if (!Array.isArray(payload)) return undefined

  switch (payload[0]) {
    case REQUEST: {
      const [, id, docId, method, args] = payload
      if (!isId(id)) return undefined
      if (typeof docId !== "string" || typeof method !== "string" || !Array.isArray(args)) {
        return invalid
      }
      return { type: "request", id, docId, method, args }
    }
    case RESULT: {
      const [, id, value] = payload
      return isId(id) ? { type: "result", id, value } : undefined
    }
    case ERROR: {
      const [, id, code, message, requiredVersion, maxEntryBytes, history] = payload
      if (!isId(id) || typeof code !== "string") return undefined
      return {
        type: "error",
        id,
        code: isErrorCode(code) ? code : "unavailable",
        message: typeof message === "string" ? message : undefined,
        ...(isCount(requiredVersion) ? { requiredVersion } : null),
        ...(isCount(maxEntryBytes, 1) ? { maxEntryBytes } : null),
        ...(isStoreHistory(history)
          ? { history: { generation: history[0], incarnation: history[1] } }
          : null),
      }
    }
    case PUSH: {
      const [, docId, body, headVersion, incarnation] = payload
      if (typeof docId !== "string") return undefined
      const push = Array.isArray(body)
        ? { kind: "entries", entries: body, headVersion, incarnation }
        : body
      return isPush(push) ? { type: "push", docId, push } : undefined
    }
    case ECHO: {
      const [, docId, id, firstIndex, headVersion, skipped] = payload
      if (typeof docId !== "string" || !isId(id)) return undefined
      if (!isCount(firstIndex) || !isCount(headVersion)) return undefined
      if (!isCount(skipped)) return undefined
      return { type: "echo", docId, id, firstIndex, headVersion, skipped }
    }
    case SUBSCRIBE: {
      const [, docId, attempt] = payload
      if (typeof docId !== "string" || !isId(attempt)) return undefined
      return { type: "subscribe", docId, attempt }
    }
    case UNSUBSCRIBE: {
      const docId = payload[1]
      if (typeof docId !== "string") return undefined
      return { type: "unsubscribe", docId }
    }
    case REFUSED: {
      const [, docId, attempt, code, message] = payload
      if (typeof docId !== "string" || !isId(attempt) || typeof code !== "string") return undefined
      return {
        type: "refused",
        docId,
        attempt,
        code: isErrorCode(code) ? code : "unavailable",
        message: typeof message === "string" ? message : undefined,
      }
    }
    case JOIN: {
      const [, docId, sessionId] = payload
      if (typeof docId !== "string" || typeof sessionId !== "string") return undefined
      return { type: "join", docId, sessionId }
    }
    case SHOW: {
      const [, docId, sessionId, key, bytes] = payload
      if (typeof docId !== "string" || typeof sessionId !== "string") return undefined
      if (typeof key !== "string" || !(bytes === null || isBytes(bytes))) {
        return undefined
      }
      return { type: "show", docId, sessionId, key, bytes }
    }
    case LEAVE: {
      const [, docId, sessionId, lost] = payload
      if (typeof docId !== "string" || typeof sessionId !== "string") return undefined
      if (typeof lost !== "boolean") return undefined
      return { type: "leave", docId, sessionId, lost }
    }
    case EPHEMERAL: {
      const [, docId, sessionId] = payload
      if (typeof docId !== "string" || typeof sessionId !== "string") return undefined
      const push = ephemeralPushOf(payload)
      return push === undefined ? undefined : { type: "ephemeral", docId, sessionId, push }
    }
    case UNJOINED: {
      const [, docId, sessionId] = payload
      if (typeof docId !== "string" || typeof sessionId !== "string") return undefined
      return { type: "unjoined", docId, sessionId }
    }
    case RECEIVING:
      return { type: "receiving" }
    case PING: {
      // one of another protocol, or a list that is not one, says nothing of the sessions
      const joins = payload[1]
      const isList =
        opened.version === PROTOCOL &&
        Array.isArray(joins) &&
        joins.length % 2 === 0 &&
        joins.every((part) => typeof part === "string")
      return isList
        ? { type: "ping", at: typeof payload[2] === "number" ? payload[2] : undefined, joins }
        : { type: "ping" }
    }
    case PONG:
      // one of another protocol says that the channel works, and nothing else
      if (opened.version !== PROTOCOL) return { type: "pong" }
      if (!isCount(payload[1])) return undefined
      return {
        type: "pong",
        pushCount: payload[1],
        at: typeof payload[2] === "number" ? payload[2] : undefined,
      }
    default:
      return undefined
  }
}

/** The push an ephemeral message carries, from its fourth element on. */
function ephemeralPushOf(payload: unknown[]): WireEphemeralPush | undefined {
  const [, , , kind, first, second, third] = payload
  switch (kind) {
    case ALL: {
      if (!Array.isArray(first)) return undefined
      const values: StateSyncLogEphemeralValue[] = []
      for (const value of first) {
        if (!Array.isArray(value)) return undefined
        const [sessionId, key, bytes] = value
        if (typeof sessionId !== "string" || typeof key !== "string") return undefined
        if (!isBytes(bytes)) return undefined
        values.push({ sessionId, key, bytes })
      }
      return { kind: "all", values }
    }
    case VALUE:
      if (typeof first !== "string" || typeof second !== "string") return undefined
      if (!(third === null || isBytes(third))) return undefined
      return { kind: "value", sessionId: first, key: second, bytes: third }
    case LEFT:
      if (typeof first !== "string" || typeof second !== "boolean") return undefined
      return { kind: "left", sessionId: first, lost: second }
    default:
      return undefined
  }
}

function isId(value: unknown): value is number {
  return isCount(value)
}

function isPush(value: unknown): value is StateSyncLogPush {
  if (value === null || typeof value !== "object") return false
  const push = value as Record<string, unknown>
  switch (push.kind) {
    case "entries":
      return (
        Array.isArray(push.entries) &&
        isCount(push.headVersion) &&
        typeof push.incarnation === "string" &&
        push.entries.every(isEntry)
      )
    case "head":
      return isCount(push.headVersion) && typeof push.incarnation === "string"
    case "versionRequired":
      return isCount(push.requiredVersion, 1) && typeof push.incarnation === "string"
    case "deleted":
      return typeof push.incarnation === "string"
    case "behind":
    case "disconnected":
      return true
    default:
      return false
  }
}

/** A history in an error: `[generation, incarnation]`, the incarnation null for no document. */
function isStoreHistory(value: unknown): value is [string, string | null] {
  return (
    Array.isArray(value) &&
    value.length === 2 &&
    typeof value[0] === "string" &&
    (typeof value[1] === "string" || value[1] === null)
  )
}
