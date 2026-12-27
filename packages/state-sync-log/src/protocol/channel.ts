/**
 * One link that carries binary messages in both directions, and keeps the order of each. The
 * application implements it.
 */
export interface StateSyncLogMessageChannel {
  /** May throw or drop the message if the link is down. */
  send(message: Uint8Array): void
  onMessage(listener: (message: Uint8Array) => void): () => void
  /**
   * Bytes queued and not yet sent (e.g. `WebSocket.bufferedAmount`). Used by the server to cap
   * slow clients: its side needs it if the channel can be slower than the pushes.
   */
  readonly unsentBytes?: number
}
