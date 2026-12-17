/** One link that carries binary messages in both directions. The application implements it. */
export interface StateSyncLogMessageChannel {
  /** May throw or drop the message if the link is down. */
  send(message: Uint8Array): void
  onMessage(listener: (message: Uint8Array) => void): () => void
  /**
   * Bytes queued and not yet sent (e.g. `WebSocket.bufferedAmount`). Used by the server to cap
   * slow clients.
   */
  readonly unsentBytes?: number
}
