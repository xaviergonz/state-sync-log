import { expect, it } from "vitest"
import { decodeMessage, encodeMessage, type SentWireMessage } from "../../src/protocol/wire"

const bytes = (...values: number[]) => new Uint8Array(values)

it("carries every message of the ephemeral state as it was sent", () => {
  const messages: SentWireMessage[] = [
    { type: "join", docId: "d", sessionId: "s" },
    { type: "show", docId: "d", sessionId: "s", key: "k", bytes: bytes(1, 2) },
    { type: "show", docId: "d", sessionId: "s", key: "k", bytes: null },
    { type: "leave", docId: "d", sessionId: "s", lost: true },
    { type: "leave", docId: "d", sessionId: "s", lost: false },
    {
      type: "ephemeral",
      docId: "d",
      sessionId: "s",
      push: {
        kind: "all",
        values: [
          { sessionId: "a", key: "k", bytes: bytes(1) },
          { sessionId: "b", key: "j", bytes: bytes() },
        ],
      },
    },
    {
      type: "ephemeral",
      docId: "d",
      sessionId: "s",
      push: { kind: "value", sessionId: "a", key: "k", bytes: bytes(3) },
    },
    {
      type: "ephemeral",
      docId: "d",
      sessionId: "s",
      push: { kind: "value", sessionId: "a", key: "k", bytes: null },
    },
    {
      type: "ephemeral",
      docId: "d",
      sessionId: "s",
      push: { kind: "left", sessionId: "a", lost: true },
    },
    { type: "unjoined", docId: "d", sessionId: "s" },
    { type: "pong", pushCount: 3 },
    { type: "ping", joins: ["d", "s", "e", "t"] },
    { type: "ping", joins: [] },
  ]
  for (const message of messages) {
    expect(decodeMessage(encodeMessage(message))).toEqual(message)
  }
})
