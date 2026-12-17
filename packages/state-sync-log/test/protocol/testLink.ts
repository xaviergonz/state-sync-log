import type { StateSyncLogMessageChannel } from "../../src/protocol"
import { decodeMessage } from "../../src/protocol/wire"

/** One end of a link: what it sent, and a way to hand it a message from the other end. */
export type TestChannel = StateSyncLogMessageChannel & {
  sent: Uint8Array[]
  receive(message: Uint8Array): void
}

/** What a channel sent, decoded: undefined for a message that does not decode. */
export function sentMessages(channel: TestChannel) {
  return channel.sent.map((message) => decodeMessage(message))
}

/** Two channels joined in memory. Messages arrive in a later microtask. */
export function createLink(): { client: TestChannel; server: TestChannel } {
  const link = {
    client: undefined as unknown as TestChannel,
    server: undefined as unknown as TestChannel,
  }
  function createEnd(peer: () => TestChannel): TestChannel {
    const listeners = new Set<(message: Uint8Array) => void>()
    const sent: Uint8Array[] = []
    return {
      sent,
      send(message) {
        sent.push(message)
        queueMicrotask(() => peer().receive(message))
      },
      onMessage(listener) {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
      receive(message) {
        for (const listener of [...listeners]) listener(message)
      },
    }
  }
  link.client = createEnd(() => link.server)
  link.server = createEnd(() => link.client)
  return link
}
