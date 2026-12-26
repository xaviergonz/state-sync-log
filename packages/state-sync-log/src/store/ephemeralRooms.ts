import {
  checkEphemeralJoin,
  isEphemeralId,
  type StateSyncLogEphemeralMembership,
  type StateSyncLogEphemeralPush,
  type StateSyncLogEphemeralValue,
} from "../contracts/connection"
import { isBytes } from "../utils/bytes"
import { callLogging } from "../utils/callLogging"

type Listener = (push: StateSyncLogEphemeralPush) => void

/**
 * One join of a session: the one that rules it until it leaves or another replaces it. Then what
 * it does is ignored, and it is pushed nothing.
 */
type Join = {
  readonly listener: Listener
  /**
   * The pushes waiting for the first one (the "all"), which goes in a microtask, or null once
   * it went, or the join is over: then a push is given at once.
   */
  queue: StateSyncLogEphemeralPush[] | null
}

type Session = {
  join: Join
  values: Map<string, Uint8Array>
  /** It left: it is pushed nothing more. */
  gone: boolean
}

/** The sessions of a document, by id. */
type Room = Map<string, Session>

/**
 * The ephemeral state of the documents of a store: for each one, the sessions that joined, the
 * join that rules each, and what each shows under each key. In memory only, and nothing of it
 * is read: a value is bytes.
 */
export class EphemeralRooms {
  private readonly rooms = new Map<string, Room>()

  constructor(
    private readonly maxBytes: number,
    private readonly maxKeys: number
  ) {}

  /** `StateSyncLogConnection.joinEphemeral` for the document `docId`. */
  join(docId: string, sessionId: string, listener: Listener): StateSyncLogEphemeralMembership {
    checkEphemeralJoin(sessionId, listener)
    let room = this.rooms.get(docId)
    if (room === undefined) {
      room = new Map()
      this.rooms.set(docId, room)
    }
    // the list and the listener in one step: a change is in the list, or is pushed after it
    const values: StateSyncLogEphemeralValue[] = []
    for (const [id, session] of room) {
      for (const [key, bytes] of session.values) values.push({ sessionId: id, key, bytes })
    }
    const join: Join = { listener, queue: [{ kind: "all", values }] }
    const was = room.get(sessionId)
    if (was === undefined) {
      room.set(sessionId, { join, values: new Map(), gone: false })
    } else {
      const replaced = was.join
      replaced.queue = null
      was.join = join
      this.give(replaced, { kind: "replaced" })
    }
    queueMicrotask(() => this.flush(join))
    return {
      show: (key, bytes) => this.show(docId, sessionId, join, key, bytes),
      leave: (lost) => this.leave(docId, sessionId, join, lost === true),
    }
  }

  private show(
    docId: string,
    sessionId: string,
    join: Join,
    key: unknown,
    bytes: Uint8Array | null
  ): void {
    const room = this.rooms.get(docId)
    const session = room?.get(sessionId)
    if (room === undefined || session?.join !== join || !isEphemeralId(key)) return
    const { values } = session
    if (bytes === null) {
      if (!values.delete(key)) return
    } else {
      if (!isBytes(bytes) || bytes.length > this.maxBytes) return
      if (!values.has(key) && values.size >= this.maxKeys) return
      values.set(key, bytes)
    }
    this.pushToOthers(room, session, { kind: "value", sessionId, key, bytes })
  }

  private leave(docId: string, sessionId: string, join: Join, lost: boolean): void {
    const room = this.rooms.get(docId)
    const session = room?.get(sessionId)
    if (room === undefined || session?.join !== join) return
    join.queue = null
    session.gone = true
    room.delete(sessionId)
    if (room.size === 0) this.rooms.delete(docId)
    else this.pushToOthers(room, session, { kind: "left", sessionId, lost })
  }

  /** The document under the id is another one, or none: whoever joined is told, and is out. */
  end(docId: string): void {
    const room = this.rooms.get(docId)
    if (room === undefined) return
    this.rooms.delete(docId)
    for (const session of room.values()) {
      session.gone = true
      session.join.queue = null
      this.give(session.join, { kind: "ended" })
    }
  }

  private pushToOthers(room: Room, from: Session, push: StateSyncLogEphemeralPush): void {
    for (const session of Array.from(room.values())) {
      // one that left during the push is pushed nothing; one replaced, its new join
      if (session !== from && !session.gone) this.give(session.join, push)
    }
  }

  private give(join: Join, push: StateSyncLogEphemeralPush): void {
    if (join.queue !== null) {
      join.queue.push(push)
      return
    }
    // a listener that throws must not break the call that caused the push
    callLogging(join.listener, push)
  }

  /** Gives the "all" of a join, and what was pushed to it meanwhile, in order. */
  private flush(join: Join): void {
    const { queue } = join
    if (queue === null) return
    // what is pushed while the queue is given is put at its end
    for (let i = 0; i < queue.length && join.queue === queue; i++) {
      callLogging(join.listener, queue[i])
    }
    if (join.queue === queue) join.queue = null
  }
}
