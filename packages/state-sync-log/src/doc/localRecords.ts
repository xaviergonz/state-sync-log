import {
  STORE_LIMIT_KEYS,
  type StateSyncLogEntry,
  type StateSyncLogHistory,
  type StateSyncLogReceipt,
  type StoreLimits,
} from "../contracts/connection"
import { utf8Decoder, utf8Encoder } from "../encoding/utf8"
import { isCount } from "../utils/isCount"
import { CANONICAL_ARRAY_INDEX } from "../utils/object"
import type {
  StateSyncLogLocalRecord,
  StateSyncLogLocalWrite,
} from "./StateSyncLogLocalPersistence"

/**
 * How the local copy of a document is laid out in the records of a
 * `StateSyncLogLocalPersistence`. It holds only what the store said, and what this device has
 * not sent yet. A `<history>` is `<generation>/<incarnation>`: the generation of the store and
 * the incarnation of the document the record is of (`localHistory`), neither of which has a
 * "/".
 *
 * - `h/<history>/<head version>`: a head of the store (`LocalHead`).
 * - `c/<chunk key>`: one chunk of the state of a head. Shared: a chunk is named by its hash.
 * - `e/<history>/<index>`: a log entry. Its seq and its client, then its bytes.
 * - `o/<history>/<client>/<seq>`: a tx of the outbox of a session, emitted under that
 *   history. When it was stored and the index the log had been read to when it was emitted,
 *   then its bytes.
 *
 * Whatever session writes a head or an entry writes the same bytes under the same key, so the
 * copy is nobody's: no tab owns it, whatever version of the code it runs. What a write may
 * touch is planned from the keys alone, so the keys say whose a record is: a history that the
 * store no longer has (another generation of the store, or another incarnation of the
 * document) never mixes with the one it has.
 *
 * No record carries a checksum, on purpose: the storage is trusted to return what it was given
 * (algorithm.md, sections 6 and 11). A record that comes back changed is an accepted limit.
 */
export type LocalData = {
  /**
   * The head, when there is exactly one. With more than one there are records of a history the
   * store no longer has, and which one it has is not known: none is used.
   */
  head: { history: string; version: number; bytes: Uint8Array } | null
  chunks: StateSyncLogLocalRecord[]
  /** The entries of the history of `head`, in order. */
  entries: StateSyncLogEntry[]
  /** One per session, by their oldest stored tx. Txs in seq order. */
  outboxes: LocalOutbox[]
  /** The histories there are records of. */
  histories: ReadonlySet<string>
}

export type LocalOutbox = {
  history: string
  client: string
  txs: { key: string; seq: number; baseIndex: number; bytes: Uint8Array }[]
}

/** What the key of a record says it is. */
export type LocalKey =
  | { kind: "head"; history: string; version: number }
  | { kind: "chunk"; key: string }
  | { kind: "entry"; history: string; index: number }
  | { kind: "outbox"; history: string; client: string; seq: number }

/**
 * What the store said of the authors it was asked about in the `sync` answer that brought a
 * head: the receipt of each one, null for one it has nothing of, and up to where its log may
 * hold txs of authors it has forgotten. Of that answer only: a receipt of an earlier one says
 * nothing of what got in since, which the head may cover (algorithm.md section 6).
 */
export type LocalHeadReceipts = {
  sweptIndex: number
  clients: [client: string, receipt: StateSyncLogReceipt | null][]
}

/**
 * What the record of a head in the local copy holds, besides the version of the head, which is
 * in its key: the head as the store announced it, and what the server let the session that
 * wrote it do, so that the next open knows without the network. The limits of the store are
 * there when they are not the default.
 */
export type LocalHead = Partial<StoreLimits> & {
  codecId: string
  /** The key of the chunk the state of the head hangs from. */
  root: string
  /** The version of the code that committed the head. */
  version: number
  through: number
  /** The server said this client may not write. */
  readOnly?: true
  /** Nothing when the head did not come in a `sync` answer. */
  receipts?: LocalHeadReceipts
  /**
   * The authors the session that wrote the record knew the head not to cover from a tx on,
   * with the number of that tx: the ones of the txs it was showing as pending, which it had
   * read the log past the head without finding.
   */
  uncovered?: [client: string, fromSeq: number][]
}

const HEAD_FORMAT = 13
const HEAD = "h/"
const CHUNK = "c/"
const ENTRY = "e/"
const OUTBOX = "o/"
const NUMBER_BYTES = 8
/** Of an entry: its seq and the length of its client, which comes after. */
const ENTRY_HEADER_BYTES = NUMBER_BYTES + 4

function parseCount(text: string): number | null {
  if (!CANONICAL_ARRAY_INDEX.test(text)) return null
  const value = Number(text)
  return isCount(value) ? value : null
}

/**
 * The history a record of the local copy is of: the generation of the store and the
 * incarnation of the document, neither of which has a "/" (the store checks it).
 */
export function localHistory({ generation, incarnation }: StateSyncLogHistory): string {
  return `${generation}/${incarnation}`
}

/** The history a `localHistory` says. */
export function historyOf(local: string): StateSyncLogHistory {
  const slash = local.indexOf("/")
  return { generation: local.slice(0, slash), incarnation: local.slice(slash + 1) }
}

/** Null if the key is not of this layout. */
export function parseLocalKey(recordKey: string): LocalKey | null {
  if (recordKey.startsWith(CHUNK)) return { kind: "chunk", key: recordKey.slice(CHUNK.length) }
  const prefix = recordKey.slice(0, 2)
  if (prefix !== HEAD && prefix !== ENTRY && prefix !== OUTBOX) return null
  // neither a generation nor an incarnation has a "/"
  const first = recordKey.indexOf("/", 2)
  if (first <= 2) return null
  const slash = recordKey.indexOf("/", first + 1)
  if (slash <= first + 1) return null
  const history = recordKey.slice(2, slash)
  const rest = recordKey.slice(slash + 1)
  if (prefix !== OUTBOX) {
    const number = parseCount(rest)
    if (number === null) return null
    return prefix === HEAD
      ? { kind: "head", history, version: number }
      : { kind: "entry", history, index: number }
  }
  // a client id may have one
  const last = rest.lastIndexOf("/")
  if (last <= 0) return null
  const seq = parseCount(rest.slice(last + 1))
  return seq === null ? null : { kind: "outbox", history, client: rest.slice(0, last), seq }
}

export function localHeadKey(history: string, version: number): string {
  return `${HEAD}${history}/${version}`
}

export function localEntryKey(history: string, index: number): string {
  return `${ENTRY}${history}/${index}`
}

export function localOutboxKey(history: string, client: string, seq: number): string {
  return `${OUTBOX}${history}/${client}/${seq}`
}

export function encodeLocalHead(head: LocalHead): Uint8Array {
  return utf8Encoder.encode(JSON.stringify({ format: HEAD_FORMAT, ...head }))
}

function isReceipts(value: unknown): value is LocalHeadReceipts {
  if (typeof value !== "object" || value === null) return false
  const { sweptIndex, clients } = value as { [K in keyof LocalHeadReceipts]?: unknown }
  if (!isCount(sweptIndex) || !Array.isArray(clients)) return false
  return clients.every((one: unknown) => {
    if (!Array.isArray(one) || one.length !== 2 || typeof one[0] !== "string") return false
    const receipt = one[1] as Partial<StateSyncLogReceipt> | null
    if (receipt === null) return true
    return typeof receipt === "object" && isCount(receipt.seq, 1) && isCount(receipt.index, 1)
  })
}

function isUncovered(value: unknown): value is NonNullable<LocalHead["uncovered"]> {
  if (!Array.isArray(value)) return false
  return value.every(
    (one: unknown) =>
      Array.isArray(one) && one.length === 2 && typeof one[0] === "string" && isCount(one[1], 1)
  )
}

/** A shape check: the fields the load reads are of the type it takes them for. */
function isLocalHead(value: unknown): value is LocalHead {
  if (typeof value !== "object" || value === null) return false
  const head = value as { [K in keyof LocalHead]?: unknown }
  if (typeof head.codecId !== "string" || typeof head.root !== "string") return false
  if (!isCount(head.version) || !isCount(head.through)) return false
  if (head.readOnly !== undefined && head.readOnly !== true) return false
  for (const key of STORE_LIMIT_KEYS) {
    if (head[key] !== undefined && !isCount(head[key], 1)) return false
  }
  if (head.receipts !== undefined && !isReceipts(head.receipts)) return false
  if (head.uncovered !== undefined && !isUncovered(head.uncovered)) return false
  return true
}

/**
 * Null if the bytes are not a head this library can read: another format, or fields that are
 * not what the load takes them for. It checks the shape, not the content: a head with a wrong
 * number that is still a number is read as it is.
 */
export function decodeLocalHead(bytes: Uint8Array): LocalHead | null {
  try {
    const parsed = JSON.parse(utf8Decoder.decode(bytes)) as { format?: unknown }
    return parsed?.format === HEAD_FORMAT && isLocalHead(parsed) ? parsed : null
  } catch {
    return null
  }
}

export function putLocalHead(
  history: string,
  version: number,
  bytes: Uint8Array
): StateSyncLogLocalWrite {
  return { kind: "put", key: localHeadKey(history, version), bytes }
}

export function putLocalChunk(key: string, bytes: Uint8Array): StateSyncLogLocalWrite {
  return { kind: "put", key: CHUNK + key, bytes }
}

export function deleteLocalChunk(key: string): StateSyncLogLocalWrite {
  return { kind: "delete", key: CHUNK + key }
}

export function putLocalEntry(
  history: string,
  { index, client, seq, bytes }: StateSyncLogEntry
): StateSyncLogLocalWrite {
  const name = utf8Encoder.encode(client)
  const out = new Uint8Array(ENTRY_HEADER_BYTES + name.length + bytes.length)
  const view = new DataView(out.buffer)
  view.setFloat64(0, seq)
  view.setUint32(NUMBER_BYTES, name.length)
  out.set(name, ENTRY_HEADER_BYTES)
  out.set(bytes, ENTRY_HEADER_BYTES + name.length)
  return { kind: "put", key: localEntryKey(history, index), bytes: out }
}

/** Null for a record that is not an entry as `putLocalEntry` writes it. */
function readLocalEntry(index: number, record: Uint8Array): StateSyncLogEntry | null {
  if (record.length < ENTRY_HEADER_BYTES) return null
  const view = new DataView(record.buffer, record.byteOffset, record.byteLength)
  const end = ENTRY_HEADER_BYTES + view.getUint32(NUMBER_BYTES)
  if (end > record.length) return null
  let client: string
  try {
    client = utf8Decoder.decode(record.subarray(ENTRY_HEADER_BYTES, end))
  } catch {
    return null
  }
  return {
    index,
    client,
    seq: view.getFloat64(0),
    bytes: record.subarray(end),
  }
}

export function putLocalOutboxTx(
  history: string,
  client: string,
  seq: number,
  stamp: number,
  baseIndex: number,
  bytes: Uint8Array
): StateSyncLogLocalWrite {
  return {
    kind: "put",
    key: localOutboxKey(history, client, seq),
    bytes: withNumber(stamp, withNumber(baseIndex, bytes)),
  }
}

/**
 * The record of an unsent tx, as it is now, with nothing known of the log it was written on:
 * its base goes to 0, which no head a session opens on is before. Null if it is not one.
 *
 * @param txBytes The tx as the session that writes holds it, if it holds it: its ops may have
 *   changed since the record was written (a revisable tx). The record keeps its stamp.
 */
export function rebaseLocalOutboxTx(
  key: string,
  bytes: Uint8Array,
  txBytes?: Uint8Array
): StateSyncLogLocalWrite | null {
  if (bytes.length < 2 * NUMBER_BYTES) return null
  const [stamp, tx] = splitNumber(bytes)
  const [, rest] = splitNumber(tx)
  return { kind: "put", key, bytes: withNumber(stamp, withNumber(0, txBytes ?? rest)) }
}

/**
 * Monotonic timestamp clock for ordering outbox records of a document, remaining strictly above
 * any stamp previously issued or observed in its local copy even if the wall clock moves back.
 */
export class StampClock {
  private last = 0

  next(): number {
    const now = Date.now()
    this.last = now > this.last ? now : this.last + 0.001
    return this.last
  }

  observe(stamp: number): void {
    if (stamp > this.last) this.last = stamp
  }
}

const defaultClock = new StampClock()

/** Orders the txs stored in the outboxes of a device (default clock for standalone helpers/tests). */
export function localOutboxStamp(): number {
  return defaultClock.next()
}

/** Null when there is neither a head, nor entries, nor txs to send. */
export function decodeLocalRecords(
  records: StateSyncLogLocalRecord[],
  onStamp: (stamp: number) => void = (stamp) => defaultClock.observe(stamp)
): LocalData | null {
  const heads: NonNullable<LocalData["head"]>[] = []
  const chunks: StateSyncLogLocalRecord[] = []
  const entries: { history: string; entry: StateSyncLogEntry }[] = []
  const outboxes = new Map<string, LocalOutbox & { stamp: number }>()
  const histories = new Set<string>()

  for (const { key, bytes } of records) {
    const parsed = parseLocalKey(key)
    if (parsed === null) continue
    if (parsed.kind === "chunk") {
      chunks.push({ key: parsed.key, bytes })
      continue
    }
    const { history } = parsed
    if (parsed.kind === "head") {
      heads.push({ history, version: parsed.version, bytes })
    } else if (parsed.kind === "entry") {
      const entry = readLocalEntry(parsed.index, bytes)
      if (entry === null) continue
      entries.push({ history, entry })
    } else if (bytes.length < 2 * NUMBER_BYTES) {
      continue
    } else {
      const { client, seq } = parsed
      const [stamp, tx] = splitNumber(bytes)
      const [baseIndex, rest] = splitNumber(tx)
      onStamp(stamp)
      const id = `${history}/${client}`
      let outbox = outboxes.get(id)
      if (!outbox) {
        outbox = { history, client, stamp, txs: [] }
        outboxes.set(id, outbox)
      }
      outbox.stamp = Math.min(outbox.stamp, stamp)
      outbox.txs.push({ key, seq, baseIndex, bytes: rest })
    }
    histories.add(history)
  }
  if (histories.size === 0) return null

  const head = heads.length === 1 ? heads[0] : null
  return {
    head,
    chunks,
    // the records come in no order: only what is replayed or sent in one is sorted
    entries: entries
      .filter(({ history }) => history === head?.history)
      .map(({ entry }) => entry)
      .sort((a, b) => a.index - b.index),
    outboxes: [...outboxes.values()]
      .sort((a, b) => a.stamp - b.stamp || (a.client < b.client ? -1 : 1))
      .map(({ history, client, txs }) => ({
        history,
        client,
        txs: txs.sort((a, b) => a.seq - b.seq),
      })),
    histories,
  }
}

function withNumber(value: number, bytes: Uint8Array): Uint8Array {
  const out = new Uint8Array(NUMBER_BYTES + bytes.length)
  new DataView(out.buffer).setFloat64(0, value)
  out.set(bytes, NUMBER_BYTES)
  return out
}

function splitNumber(bytes: Uint8Array): [number, Uint8Array] {
  const value = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getFloat64(0)
  return [value, bytes.subarray(NUMBER_BYTES)]
}
