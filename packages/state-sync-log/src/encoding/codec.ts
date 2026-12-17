import type { StateSyncLogOp } from "../ops/ops"
import { utf8Decoder, utf8Encoder } from "./utf8"

/**
 * The entry format this library writes. Every entry starts with it. The first format is 1; a
 * library release that changes the encoding raises it (see `decodeEntry`).
 */
export const FORMAT_TAG = 1

/**
 * A tx as the log has it. Who wrote it and which of its txs it is are not in its bytes: the
 * store keeps them next to each entry, as it was given them when it checked that the log did
 * not have it.
 */
export type Tx = {
  /** Fresh random id per session; never reused. */
  client: string
  /** Dense per client, starts at 1. */
  seq: number
  ops: StateSyncLogOp[]
  /** The version of the code of its author: the shape of the state its ops were written for. */
  ver: number
}

// An op travels as a tuple, `[kind, path, ...]`: the names of its fields are not repeated in
// every op of the log, of the outbox and of the network.
const OP_KINDS = [
  "set",
  "delete",
  "splice",
  "addToSet",
  "deleteFromSet",
  "expect",
  "move",
  "setIf",
  "add",
  "sort",
  "reverse",
  "text",
  "expectMissing",
  "expectPresent",
] as const

function encodeOp(op: StateSyncLogOp): unknown[] {
  const code = OP_KINDS.indexOf(op.kind)
  // a kind that is not known keeps its name, and fails where it is applied
  const kind = code < 0 ? op.kind : code
  switch (op.kind) {
    case "set":
      return [kind, op.path, op.key, op.value]
    case "setIf":
      return [kind, op.path, op.key, op.if, op.value]
    case "move":
      return [kind, op.path, op.from, op.to]
    case "add":
      return [kind, op.path, op.key, op.by]
    case "delete":
    case "expectMissing":
    case "expectPresent":
      return [kind, op.path, op.key]
    case "splice":
      return op.keyField === undefined
        ? [kind, op.path, op.index, op.deleteCount, op.inserts]
        : [kind, op.path, op.index, op.deleteCount, op.inserts, op.keyField]
    case "sort":
      return [kind, op.path, op.by]
    case "reverse":
      return [kind, op.path]
    case "text":
      // each edit as a tuple too: `[at, del, insert]`
      return [
        kind,
        op.path,
        op.key,
        op.edits.map((edit) => [edit.at, edit.del, edit.insert]),
        op.guard,
      ]
    case "addToSet":
    case "deleteFromSet":
    case "expect":
      return [kind, op.path, op.value]
    default: {
      const unexpected: never = op
      const raw = unexpected as { path?: unknown; value?: unknown }
      return [kind, raw.path, raw.value]
    }
  }
}

/**
 * Whatever it is given: what is not an op comes out as one that fails when it is applied, as
 * an op of a kind this code does not know does. Every client decides the same about it.
 */
function decodeOp(encoded: unknown): StateSyncLogOp {
  const [code, path, a, b, c, d] = Array.isArray(encoded) ? (encoded as unknown[]) : []
  const kind =
    typeof code === "number" && Number.isInteger(code) && code >= 0 && code < OP_KINDS.length
      ? OP_KINDS[code]
      : code
  switch (kind) {
    case "set":
      return { kind, path, key: a, value: b } as StateSyncLogOp
    case "setIf":
      return { kind, path, key: a, if: b, value: c } as StateSyncLogOp
    case "move":
      return { kind, path, from: a, to: b } as StateSyncLogOp
    case "add":
      return { kind, path, key: a, by: b } as StateSyncLogOp
    case "delete":
    case "expectMissing":
    case "expectPresent":
      return { kind, path, key: a } as StateSyncLogOp
    case "splice":
      return (
        d === undefined
          ? { kind, path, index: a, deleteCount: b, inserts: c }
          : { kind, path, index: a, deleteCount: b, inserts: c, keyField: d }
      ) as StateSyncLogOp
    case "sort":
      return { kind, path, by: a } as StateSyncLogOp
    case "reverse":
      return { kind, path } as StateSyncLogOp
    case "text":
      return { kind, path, key: a, edits: decodeTextEdits(b), guard: c } as StateSyncLogOp
    default:
      return { kind, path, value: a } as StateSyncLogOp
  }
}

/** What is not a list of `[at, del, insert]` tuples comes out as edits that fail. */
function decodeTextEdits(encoded: unknown): unknown {
  if (!Array.isArray(encoded)) return encoded
  return encoded.map((edit: unknown) =>
    Array.isArray(edit) && edit.length === 3 ? { at: edit[0], del: edit[1], insert: edit[2] } : null
  )
}

/** The bytes of the entry of a tx: its ops and its version, which is left out when it is 1. */
export function encodeTx(tx: { ops: readonly StateSyncLogOp[]; ver: number }): Uint8Array {
  const fields: unknown[] = [tx.ops.map(encodeOp)]
  if (tx.ver !== 1) fields.push(tx.ver)
  const body = utf8Encoder.encode(JSON.stringify(fields))
  const bytes = new Uint8Array(body.length + 1)
  bytes[0] = FORMAT_TAG
  bytes.set(body, 1)
  return bytes
}

/**
 * `null` for bytes that are not a tx (replay treats them as a no-op), `"newerFormat"` for an
 * entry written by a newer library.
 *
 * Every tag up to `FORMAT_TAG` is read, by the rules of that tag: a release that raises the tag
 * adds a decoder and never replaces one, so that old and new code agree on what an entry did.
 * If a decoder is ever dropped, a floor comes with it, and a tag below the floor stops the
 * client as a newer one does, never a silent no-op. Only an empty entry or tag 0 is a no-op.
 */
export function decodeEntry(entry: {
  client: string
  seq: number
  bytes: Uint8Array
}): Tx | null | "newerFormat" {
  const { client, seq, bytes } = entry
  if (bytes.length === 0) return null
  const tag = bytes[0]
  if (tag > FORMAT_TAG) return "newerFormat"
  if (tag === 0) return null
  // tag 1, the only format there is so far
  try {
    const parsed: unknown = JSON.parse(utf8Decoder.decode(bytes.subarray(1)))
    if (!Array.isArray(parsed)) return null
    const [ops, ver = 1] = parsed
    if (!Array.isArray(ops) || !Number.isSafeInteger(ver) || ver < 1) return null
    return { client, seq, ops: ops.map(decodeOp), ver }
  } catch {
    return null
  }
}
