export type StateSyncLogRetryInfo = {
  /** Attempts failed in a row since the last one that worked: 1 the first time. */
  attempt: number
  /** Milliseconds since the first of those failures. */
  elapsedMs: number
  /**
   * The code and the reason the socket was closed with, if it was a "close" event that ended
   * the attempt and it had them.
   */
  closeCode?: number
  closeReason?: string
}

/** Returns the milliseconds to wait before the next attempt, or false to give up. */
export type StateSyncLogRetry = (info: StateSyncLogRetryInfo) => number | false

export type StateSyncLogBackoffOptions = {
  /** The wait after the first failure. Default 500. */
  minMs?: number
  /** The longest wait. Default 30_000. */
  maxMs?: number
  /** What the wait is multiplied by after each failure. 1 is a constant wait. Default 2. */
  factor?: number
  /**
   * The part of each wait that is random, from 0 (none) to 1 (all of it): with 0.5, a wait of
   * 8 seconds becomes one between 4 and 8. Default 0.5.
   */
  jitter?: number
  /** How many times in a row it tries again: 0 gives up at the first failure. Default: no limit. */
  maxRetries?: number
  /** Gives up when it has been failing for this long. Default: never. */
  maxElapsedMs?: number
}

/**
 * A `retry` function that waits longer after each failure.
 *
 * ```ts
 * new StateSyncLogWebSocketClient({ url, retry: backoff({ maxMs: 10_000 }) })
 * ```
 */
export function backoff(options: StateSyncLogBackoffOptions = {}): StateSyncLogRetry {
  const minMs = Math.max(0, options.minMs ?? 500)
  const maxMs = Math.max(0, options.maxMs ?? 30_000)
  const factor = Math.max(0, options.factor ?? 2)
  const jitter = Math.min(1, Math.max(0, options.jitter ?? 0.5))
  const maxRetries = options.maxRetries ?? Number.POSITIVE_INFINITY
  const maxElapsedMs = options.maxElapsedMs ?? Number.POSITIVE_INFINITY

  return ({ attempt, elapsedMs }) => {
    if (attempt > maxRetries || elapsedMs >= maxElapsedMs) return false
    if (minMs === 0 || maxMs === 0) return 0
    const raw = minMs * factor ** Math.max(0, attempt - 1)
    const waitMs = Number.isFinite(raw) ? Math.min(raw, maxMs) : maxMs
    return jitter > 0 ? waitMs * (1 - jitter * Math.random()) : waitMs
  }
}
