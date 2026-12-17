import type {
  StateSyncLogChange,
  StateSyncLogFault,
  StateSyncLogStatus,
  StateSyncLogTxId,
  StateSyncLogTxRejected,
} from "./types"

/** Own rejections remembered as told, so that one read again is not told twice. */
const REPORTED_REJECTIONS_KEPT = 1000

function sameStatus(a: StateSyncLogStatus, b: StateSyncLogStatus): boolean {
  return (
    a.connection === b.connection &&
    a.pendingTxs === b.pendingTxs &&
    a.hiddenTxs === b.hiddenTxs &&
    a.uncommittedEntries === b.uncommittedEntries &&
    a.stopped === b.stopped &&
    a.readOnly === b.readOnly
  )
}

/** A listener or hook that throws must not break the document: its error surfaces as uncaught. */
export function callSafely<Args extends unknown[]>(
  listener: (...args: Args) => void,
  ...args: Args
): void {
  try {
    listener(...args)
  } catch (error) {
    queueMicrotask(() => {
      throw error
    })
  }
}

export function subscribeTo<Listener>(listeners: Set<Listener>, listener: Listener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/**
 * Whoever the application subscribed to the document, and what each is told: one thing at a
 * time, in the order it happened, also when a listener makes something else happen.
 */
export class Listeners<State extends object> {
  private readonly change = new Set<(state: State, change: StateSyncLogChange) => void>()
  private readonly status = new Set<(status: StateSyncLogStatus) => void>()
  private readonly rejection = new Set<(event: StateSyncLogTxRejected) => void>()
  private readonly fault = new Set<(fault: StateSyncLogFault) => void>()

  private readonly changes: [State, StateSyncLogChange][] = []
  private tellingChanges = false
  /**
   * The txs of this client whose rejection was told, or read while restoring: an entry is read
   * again after starting from a head before it, and a tx can be in the log twice (two sessions
   * that send the same inherited one). Not pruned by index for that reason. The oldest go past
   * {@link REPORTED_REJECTIONS_KEPT}: at worst, one of those is told again.
   */
  private readonly reportedRejections = new Set<StateSyncLogTxId>()
  /** The status its listeners were told last. */
  private lastStatus: StateSyncLogStatus
  /** The one `getStatus` gave last: the same object while nothing of it changes. */
  private givenStatus: StateSyncLogStatus
  private tellingStatus = false
  private statusOwed = false
  /** The document was disposed of: nobody is told anything more, also mid-way through a call. */
  private closed = false

  /** @param computeStatus The status of the document as it is now. */
  constructor(private readonly computeStatus: () => StateSyncLogStatus) {
    this.lastStatus = computeStatus()
    this.givenStatus = this.lastStatus
  }

  onChange(listener: (state: State, change: StateSyncLogChange) => void): () => void {
    return subscribeTo(this.change, listener)
  }

  onStatus(listener: (status: StateSyncLogStatus) => void): () => void {
    return subscribeTo(this.status, listener)
  }

  onTxRejected(listener: (event: StateSyncLogTxRejected) => void): () => void {
    return subscribeTo(this.rejection, listener)
  }

  onFault(listener: (fault: StateSyncLogFault) => void): () => void {
    return subscribeTo(this.fault, listener)
  }

  /**
   * The document was disposed of: whatever is being told stops after the listener in course,
   * and what is waiting to be told is dropped.
   */
  close(): void {
    this.closed = true
    this.changes.length = 0
    this.statusOwed = false
  }

  /** A change made while listeners are being called is told after the one in course. */
  changed(state: State, change: StateSyncLogChange): void {
    if (this.closed) return
    this.changes.push([state, change])
    if (this.tellingChanges) return
    this.tellingChanges = true
    try {
      let next = this.changes.shift()
      while (next) {
        for (const listener of [...this.change]) {
          if (this.closed) break
          callSafely(listener, next[0], next[1])
        }
        next = this.changes.shift()
      }
    } finally {
      this.tellingChanges = false
    }
  }

  faulted(fault: StateSyncLogFault): void {
    for (const listener of [...this.fault]) {
      if (this.closed) return
      callSafely(listener, fault)
    }
  }

  /**
   * Txs of this client were rejected: each is told once, however many times it is read.
   *
   * @param silent Asked before each one: it is noted as told, and nobody is told.
   */
  rejected(rejections: readonly StateSyncLogTxRejected[], silent: () => boolean): void {
    for (const rejection of rejections) {
      if (this.reportedRejections.has(rejection.txId)) continue
      this.reportedRejections.add(rejection.txId)
      if (this.reportedRejections.size > REPORTED_REJECTIONS_KEPT) {
        // a set keeps the order of insertion: the first is the oldest
        for (const oldest of this.reportedRejections) {
          this.reportedRejections.delete(oldest)
          break
        }
      }
      if (silent()) continue
      for (const listener of [...this.rejection]) {
        if (this.closed) return
        callSafely(listener, rejection)
      }
    }
  }

  /** As the document is now, also inside a listener that is told of something else. */
  getStatus(): StateSyncLogStatus {
    const status = this.computeStatus()
    if (!sameStatus(status, this.givenStatus)) this.givenStatus = status
    return this.givenStatus
  }

  /**
   * Tells the listeners of the status, if it is not the one they were told last. False when
   * it is asked from inside one of them: every listener hears the one before first, and the
   * call that is telling them goes on with this one.
   */
  statusMayHaveChanged(): boolean {
    if (this.closed) return true
    if (this.tellingStatus) {
      this.statusOwed = true
      return false
    }
    this.tellingStatus = true
    try {
      do {
        this.statusOwed = false
        const status = this.getStatus()
        if (sameStatus(status, this.lastStatus)) continue
        this.lastStatus = status
        for (const listener of [...this.status]) {
          if (this.closed) return true
          callSafely(listener, status)
        }
      } while (this.statusOwed)
    } finally {
      this.tellingStatus = false
    }
    return true
  }
}
