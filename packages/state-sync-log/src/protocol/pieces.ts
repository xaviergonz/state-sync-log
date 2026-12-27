import { isBytes } from "../utils/bytes"

/**
 * A message longer than the channel is asked to carry travels as pieces, one after another:
 * `[0xff][flags][bytes]`. A whole message never starts with 0xff (it starts with the length of
 * its header), so the two are told apart by their first byte.
 */
const PIECE = 0xff
const FIRST = 1
const LAST = 2
const PIECE_HEADER_BYTES = 2

/** Below what any WebSocket server takes without being configured. */
export const DEFAULT_MAX_MESSAGE_BYTES = 16 * 1024

/** One reassembled message, however many pieces it arrives in. */
export const MAX_INCOMING_MESSAGE_BYTES = 128 * 1024 * 1024

/** The messages to send for one: itself if it fits, or its pieces. */
export function splitMessage(message: Uint8Array, maxBytes: number): Uint8Array[] {
  if (!(maxBytes > 0)) {
    throw new TypeError("maxMessageBytes must be positive")
  }
  if (message.length <= maxBytes) return [message]
  const room = Math.max(1, Math.floor(maxBytes) - PIECE_HEADER_BYTES)
  const pieces: Uint8Array[] = []
  for (let start = 0; start < message.length; start += room) {
    const end = Math.min(start + room, message.length)
    const piece = new Uint8Array(PIECE_HEADER_BYTES + end - start)
    piece[0] = PIECE
    piece[1] = (start === 0 ? FIRST : 0) | (end === message.length ? LAST : 0)
    piece.set(message.subarray(start, end), PIECE_HEADER_BYTES)
    pieces.push(piece)
  }
  return pieces
}

/** Puts the pieces of each message back together, in the order they arrive. */
export class MessageJoiner {
  private pieces: Uint8Array[] | null = null
  private length = 0

  /** A message longer than `maxBytes` is dropped, whatever its pieces. */
  constructor(private readonly maxBytes = MAX_INCOMING_MESSAGE_BYTES) {}

  /** Whether part of a message arrived and the rest did not yet. */
  get joining(): boolean {
    return this.pieces !== null
  }

  /** Drops any half-assembled message. */
  reset(): void {
    this.pieces = null
    this.length = 0
  }

  /** The message that `received` completes, if it completes one. */
  take(received: Uint8Array): Uint8Array | undefined {
    if (!isBytes(received)) {
      this.reset()
      return undefined
    }
    if (received[0] !== PIECE) {
      // a whole message: what was left of one in pieces lost its end
      this.reset()
      return received
    }
    if (received.length < PIECE_HEADER_BYTES) return undefined
    const flags = received[1]
    if (flags & FIRST) {
      this.pieces = []
      this.length = 0
    }
    // the first piece of this one was lost, or it was dropped for its size
    if (this.pieces === null) return undefined

    this.length += received.length - PIECE_HEADER_BYTES
    if (this.length > this.maxBytes) {
      this.reset()
      return undefined
    }
    // Copy defensively so channels reusing a backing buffer cannot corrupt buffered pieces
    this.pieces.push(received.slice(PIECE_HEADER_BYTES))
    if (!(flags & LAST)) return undefined

    const message = new Uint8Array(this.length)
    let offset = 0
    for (const piece of this.pieces) {
      message.set(piece, offset)
      offset += piece.length
    }
    this.reset()
    return message
  }
}
