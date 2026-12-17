import { isBytes } from "../utils/bytes"
import { isCount } from "../utils/isCount"
import { isObject } from "../utils/object"
import { utf8Decoder, utf8Encoder } from "./utf8"

/** The key that marks where a binary part goes in the header. */
const PART_REF = "$b"

/**
 * The key that marks a run of entries in the header: `[first index, first part, how many]`.
 * Their bytes are the parts from `first part` on, one each, in order.
 */
const ENTRIES_REF = "$e"
/**
 * Next to it, who wrote the entries of the run: `[client, seq of its first, how many]`, one
 * after another, for each stretch of txs of one session that follow one another.
 */
const WRITERS_REF = "$w"

const HEADER_LENGTH_BYTES = 4

/**
 * `[u32 big endian: header length][header: JSON in utf-8][parts]`. The header is
 * `{ v: version, p: part lengths, m: payload }` and each `Uint8Array` of the payload is replaced by
 * `{ $b: part index }`. A list of log entries, one after another, is replaced by one
 * `{ $e: run }`: an entry costs a few bytes over its own.
 */
export function encodeFrame(payload: unknown, version: number): Uint8Array {
  const parts: Uint8Array[] = []
  const m = extractParts(payload, parts)
  const header = utf8Encoder.encode(
    JSON.stringify({ v: version, p: parts.map((part) => part.length), m })
  )

  let length = HEADER_LENGTH_BYTES + header.length
  for (const part of parts) length += part.length

  const frame = new Uint8Array(length)
  new DataView(frame.buffer).setUint32(0, header.length)
  frame.set(header, HEADER_LENGTH_BYTES)
  let offset = HEADER_LENGTH_BYTES + header.length
  for (const part of parts) {
    frame.set(part, offset)
    offset += part.length
  }
  return frame
}

/** The payload of a frame, with its parts copied out of it. Throws if the frame is malformed. */
export function decodeFrame(frame: Uint8Array): unknown {
  const { payload, parts } = openFrame(frame)
  return frameValue(payload, parts)
}

/**
 * The payload of an opened frame with its parts put back. Throws if they do not fit or if any
 * binary part is unreferenced. Works in place on `payload`.
 */
export function frameValue(payload: unknown, parts: Uint8Array[]): unknown {
  const used = new Set<number>()
  const value = insertParts(payload, parts, used)
  if (used.size !== parts.length) throw new Error("unused part")
  return value
}

/** A frame split up: its version, its payload with the parts left out, and the parts. */
export type OpenedFrame = { version: number; payload: unknown; parts: Uint8Array[] }

/** Throws if the frame is malformed. */
export function openFrame(frame: Uint8Array): OpenedFrame {
  if (frame.length < HEADER_LENGTH_BYTES) throw new Error("frame too short")
  const headerLength = new DataView(frame.buffer, frame.byteOffset, frame.byteLength).getUint32(0)
  const headerEnd = HEADER_LENGTH_BYTES + headerLength
  if (headerEnd > frame.length) throw new Error("header out of bounds")

  const header: unknown = JSON.parse(
    utf8Decoder.decode(frame.subarray(HEADER_LENGTH_BYTES, headerEnd))
  )
  if (header === null || typeof header !== "object") throw new Error("invalid header")
  const { v, p: lengths, m: payload } = header as { v?: unknown; p?: unknown; m?: unknown }
  if (!Array.isArray(lengths)) throw new Error("invalid part lengths")

  const parts: Uint8Array[] = []
  let offset = headerEnd
  for (const length of lengths) {
    if (!isCount(length) || offset + length > frame.length) throw new Error("part out of bounds")
    // a copy, so the receiver can keep it whatever the channel does with the frame
    parts.push(frame.slice(offset, offset + length))
    offset += length
  }
  if (offset !== frame.length) throw new Error("trailing bytes")

  // a frame with no version is from before there was one
  return { version: isCount(v) ? v : 0, payload, parts }
}

function extractParts(value: unknown, parts: Uint8Array[]): unknown {
  if (isBytes(value)) {
    parts.push(value)
    return { [PART_REF]: parts.length - 1 }
  }
  if (Array.isArray(value)) {
    return entriesRun(value, parts) ?? value.map((item) => extractParts(item, parts))
  }
  if (value !== null && typeof value === "object") {
    const result: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value)) {
      if (item !== undefined) result[key] = extractParts(item, parts)
    }
    return result
  }
  return value
}

type Entry = { index: number; client: string; seq: number; bytes: Uint8Array }

/** Whether it has the fields of a log entry. */
export function isEntry(value: unknown): value is Entry {
  if (!isObject(value)) return false
  const { index, client, seq, bytes } = value as Record<string, unknown>
  return isCount(index) && typeof client === "string" && isCount(seq) && isBytes(bytes)
}

/** The run that stands for `list`, if it is a list of entries one after another. */
function entriesRun(list: unknown[], parts: Uint8Array[]): unknown {
  if (list.length === 0) return undefined
  let index = -1
  for (const item of list) {
    if (!isEntry(item) || Object.keys(item).length !== 4) return undefined
    // a list that is not a run is sent as any other list
    if (index !== -1 && item.index !== index + 1) return undefined
    index = item.index
  }
  const entries = list as Entry[]
  const run = [entries[0].index, parts.length, entries.length]
  const writers: (string | number)[] = []
  for (let i = 0; i < entries.length; i++) {
    const { client, seq } = entries[i]
    const before = entries[i - 1]
    if (i > 0 && before.client === client && before.seq + 1 === seq) {
      ;(writers[writers.length - 1] as number)++
    } else {
      writers.push(client, seq, 1)
    }
  }
  for (const entry of entries) parts.push(entry.bytes)
  return { [ENTRIES_REF]: run, [WRITERS_REF]: writers }
}

function entriesOf(
  run: unknown,
  writers: unknown,
  parts: Uint8Array[],
  used: Set<number>
): unknown[] {
  if (!Array.isArray(run) || run.length !== 3 || !run.every((n) => isCount(n))) {
    throw new Error("invalid run")
  }
  if (!Array.isArray(writers) || writers.length % 3 !== 0) throw new Error("invalid run")
  const [firstIndex, firstPart, length] = run as number[]
  if (
    length < 1 ||
    firstPart + length > parts.length ||
    !Number.isSafeInteger(firstIndex + length - 1)
  ) {
    throw new Error("invalid part index")
  }
  const entries: Entry[] = []
  for (let i = 0; i < length; i++) {
    const part = firstPart + i
    if (used.has(part)) throw new Error("part used twice")
    used.add(part)
    entries.push({ index: firstIndex + i, client: "", seq: 0, bytes: parts[part] })
  }
  let next = 0
  for (let i = 0; i < writers.length; i += 3) {
    const client: unknown = writers[i]
    const seq: unknown = writers[i + 1]
    const count: unknown = writers[i + 2]
    if (
      typeof client !== "string" ||
      !isCount(seq) ||
      !isCount(count, 1) ||
      !Number.isSafeInteger(seq + count - 1)
    ) {
      throw new Error("invalid run")
    }
    if (next + count > entries.length) throw new Error("invalid run")
    for (let k = 0; k < count; k++, next++) {
      entries[next].client = client
      entries[next].seq = seq + k
    }
  }
  if (next !== entries.length) throw new Error("invalid run")
  return entries
}

/**
 * Works in place: `value` comes from `JSON.parse` and belongs to nobody else. A part is put in
 * one place only: a frame is as large as what it says, and never stands for more.
 */
function insertParts(value: unknown, parts: Uint8Array[], used: Set<number>): unknown {
  if (value === null || typeof value !== "object") return value
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) value[i] = insertParts(value[i], parts, used)
    return value
  }
  const record = value as Record<string, unknown>
  const keys = Object.keys(record)
  if (keys.length === 1 && keys[0] === PART_REF) {
    const index = record[PART_REF]
    if (!isCount(index) || index >= parts.length) throw new Error("invalid part index")
    if (used.has(index)) throw new Error("part used twice")
    used.add(index)
    return parts[index]
  }
  if (keys.length === 2 && ENTRIES_REF in record && WRITERS_REF in record) {
    return entriesOf(record[ENTRIES_REF], record[WRITERS_REF], parts, used)
  }
  for (const key of keys) record[key] = insertParts(record[key], parts, used)
  return record
}
