import { MAX_BLOB_BATCH } from "../contracts/connection"
import { StateSyncLogError } from "../contracts/error"
import type { StateSyncLogJSONRecord, StateSyncLogJSONValue } from "../contracts/json"
import { copyArray } from "../utils/copyArray"
import {
  type Bucket,
  bucketKeys,
  type Group,
  infoOf,
  merkleRoot,
  TAG_ARRAY,
  TAG_BUCKETS,
  TAG_GROUP,
  TAG_GROUPS,
  TAG_REF,
  TAG_TEXT,
} from "./chunkTree"
import { utf8Decoder, utf8Encoder } from "./utf8"

/**
 * Anything that can be a chunk: a value, a group or bucket of a wide one, or a long string in
 * pieces (each piece is a value).
 */
export type ChunkNode =
  | { kind: "value"; value: StateSyncLogJSONValue; hash?: string }
  | { kind: "text"; value: string; group: Group; pieces: readonly string[] }
  /** `group` is of `array`, and starts at `start` of it. */
  | { kind: "group"; group: Group; array: readonly StateSyncLogJSONValue[]; start: number }
  | { kind: "bucket"; bucket: Bucket; object: StateSyncLogJSONRecord }

/** The chunks of trees held in memory, by key: what a bootstrap does not need to fetch. */
export type LocalChunks = Map<string, ChunkNode>

/**
 * Gives the text of the chunks under `keys`, one result for each key and in their order, null
 * for a chunk that is not there. It may answer for the first keys only (for one at least): the
 * rest are asked for again.
 */
type FetchChunks = (keys: string[]) => Promise<(string | null)[]>

/** The elements of a group, on their way to the array they belong to. */
class Elements {
  constructor(readonly items: StateSyncLogJSONValue[]) {}
}

/** Error for a chunk the store does not have (e.g. retired by a concurrent commit). */
class ChunkMissingError extends StateSyncLogError {
  constructor(key: string) {
    super("unavailable", `chunk ${key} is missing`)
  }
}

/**
 * Whether `error` is of a chunk the store does not have, which is what a commit leaves of the
 * head before it, and not of a fetch that failed or a corrupt chunk.
 */
export function isChunkMissing(error: unknown): boolean {
  return error instanceof ChunkMissingError
}

const corrupt = () =>
  new StateSyncLogError("unavailable", "a chunk does not have the expected shape")

function materialize(node: ChunkNode): StateSyncLogJSONValue | Elements {
  if (node.kind === "value") {
    const { value } = node
    // The text of a wide array is its top group, and that is what its key gives where a group
    // of a longer array is expected. Where a value is expected, the items are taken out again.
    return Array.isArray(value) && infoOf(value).wide !== null ? new Elements(value) : value
  }
  if (node.kind === "text") return node.value
  if (node.kind === "group") {
    return new Elements(copyArray(node.array, node.start, node.start + node.group.count))
  }
  const { object } = node
  return Object.fromEntries(bucketKeys(node.bucket, []).map((key) => [key, object[key]]))
}

/** What a key gives: a chunk held in memory, or the parsed text of one. */
type Found = { held: ChunkNode } | { raw: unknown }

function parseChunk(key: string, text: string | null): unknown {
  if (text === null) throw new ChunkMissingError(key)
  try {
    return JSON.parse(text)
  } catch {
    throw corrupt()
  }
}

/** The value `rootKey` names, built from chunks that are all at hand, and checked against it. */
function assembleFrom(rootKey: string, find: (key: string) => Found): StateSyncLogJSONValue {
  const visiting = new Set<string>()
  const memo = new Map<string, StateSyncLogJSONValue | Elements>()

  const resolve = (key: unknown): StateSyncLogJSONValue | Elements => {
    if (typeof key !== "string") throw corrupt()
    const cached = memo.get(key)
    if (cached !== undefined) return cached
    if (visiting.has(key)) throw corrupt()
    visiting.add(key)
    try {
      const found = find(key)
      const built = "held" in found ? materialize(found.held) : build(found.raw)
      memo.set(key, built)
      return built
    } finally {
      visiting.delete(key)
    }
  }

  const plainValueOf = (raw: unknown): StateSyncLogJSONValue => {
    const built = build(raw)
    return built instanceof Elements ? built.items : built
  }

  /** Adds what a bucket has, and the buckets written inside it: they are sorted once, by it all. */
  const takeBucket = (raw: unknown, entries: [string, StateSyncLogJSONValue][]): void => {
    if (Array.isArray(raw) && raw[0] === TAG_BUCKETS) {
      for (let i = 1; i < raw.length; i++) takeBucket(raw[i], entries)
      return
    }
    const bucket = build(raw)
    if (bucket === null || typeof bucket !== "object" || Array.isArray(bucket)) throw corrupt()
    if (bucket instanceof Elements) throw corrupt()
    for (const key of Object.keys(bucket)) entries.push([key, bucket[key]])
  }

  const build = (raw: unknown): StateSyncLogJSONValue | Elements => {
    if (raw === null || typeof raw !== "object") return raw as StateSyncLogJSONValue
    if (!Array.isArray(raw)) {
      const keys = Object.keys(raw)
      const values = keys.map((key) => plainValueOf((raw as StateSyncLogJSONRecord)[key]))
      return Object.fromEntries(keys.map((key, i) => [key, values[i]]))
    }
    const rest = raw.slice(1)
    switch (raw[0]) {
      case TAG_ARRAY:
        return rest.map(plainValueOf)
      case TAG_REF:
        return resolve(raw[1])
      case TAG_GROUP:
        return new Elements(rest.map(plainValueOf))
      case TAG_GROUPS: {
        const items: StateSyncLogJSONValue[] = []
        for (const part of rest) {
          const group = build(part)
          if (!(group instanceof Elements)) throw corrupt()
          for (const item of group.items) items.push(item)
        }
        return new Elements(items)
      }
      case TAG_BUCKETS: {
        const entries: [string, StateSyncLogJSONValue][] = []
        for (const part of rest) takeBucket(part, entries)
        entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
        return Object.fromEntries(entries)
      }
      case TAG_TEXT: {
        let text = ""
        for (const part of rest) {
          const piece = build(part)
          if (typeof piece === "string") {
            text += piece
          } else if (piece instanceof Elements) {
            for (const item of piece.items) {
              if (typeof item !== "string") throw corrupt()
              text += item
            }
          } else {
            throw corrupt()
          }
        }
        return text
      }
      default:
        throw corrupt()
    }
  }

  const built = resolve(rootKey)
  const value = built instanceof Elements ? built.items : built
  if (merkleRoot(value) !== rootKey) {
    throw new StateSyncLogError("unavailable", "the chunks read do not hash to their key")
  }
  return value
}

/** Tells `want` of every chunk the parsed text of a chunk refers to. Throws if one is no key. */
function refsIn(raw: unknown, want: (key: string) => void): void {
  if (raw === null || typeof raw !== "object") return
  if (!Array.isArray(raw)) {
    for (const key of Object.keys(raw)) refsIn((raw as Record<string, unknown>)[key], want)
  } else if (raw[0] === TAG_REF) {
    if (typeof raw[1] !== "string") throw corrupt()
    want(raw[1])
  } else {
    for (let i = 1; i < raw.length; i++) refsIn(raw[i], want)
  }
}

/** Takes out of `kept` the chunks that name one of `keys`. */
function dropNaming(kept: Map<string, unknown>, keys: ReadonlySet<string>): void {
  for (const [parent, raw] of kept) {
    refsIn(raw, (named) => {
      if (keys.has(named)) kept.delete(parent)
    })
  }
}

/**
 * How many calls for chunks are in course at a time. Few: they share the link, so the answers
 * of more would only wait for each other.
 */
const DOWNLOADS_AT_ONCE = 4

/**
 * Builds the value a head names from its chunks: no op is applied and no validator runs.
 * `fetchChunks` is asked once for each chunk that neither `local` nor `kept` holds, many in each
 * call and a few calls at a time. What is fetched is added to `kept` for retries, also what
 * comes once the call failed. What may be wrong is taken out of it: the chunks that name one that
 * is missing, and all of them when the value built is not the one its key names, since nothing
 * says then which chunk is wrong.
 * `hint` are keys likely to be under the root, asked for from the start: one that is wrong, or
 * whose chunk is, costs only its download.
 * Fails with "unavailable" if a chunk is missing or the result does not hash to its key.
 */
export async function assembleChunks(
  rootKey: string,
  fetchChunks: FetchChunks,
  local?: LocalChunks,
  kept?: Map<string, unknown>,
  hint: readonly string[] = []
): Promise<StateSyncLogJSONValue> {
  const find = await fetchAll(rootKey, fetchChunks, local, kept, hint)
  try {
    return assembleFrom(rootKey, find)
  } catch (error) {
    kept?.clear()
    throw error
  }
}

/**
 * Fetches every chunk the value a head names is made of, without building it: for whoever
 * hands the chunks on as they are. Nothing is hashed: whoever builds the value checks it.
 * Fails with "unavailable" if a chunk is missing.
 */
export async function fetchChunks(rootKey: string, fetchChunks: FetchChunks): Promise<void> {
  await fetchAll(rootKey, fetchChunks)
}

/**
 * Keeps a chunk of the hint that the root has not reached. One that is missing or malformed is as
 * if it had not come.
 */
function keepIfGood(kept: Map<string, unknown>, key: string, text: string | null): void {
  try {
    const raw = parseChunk(key, text)
    refsIn(raw, () => {})
    kept.set(key, raw)
  } catch {
    // asked for again if the root reaches it, and it fails then
  }
}

/** Fetches the chunks under `rootKey` that `local` does not hold. Gives where to find each. */
function fetchAll(
  rootKey: string,
  fetchChunks: FetchChunks,
  local?: LocalChunks,
  kept: Map<string, unknown> = new Map(),
  hint: readonly string[] = []
): Promise<(key: string) => Found> {
  /** The parsed text of each chunk the root reaches: undefined until it comes. */
  const fetched = new Map<string, unknown>()
  const queue: string[] = []
  /** Asked for because of the hint, and not here yet: nothing says that the root reaches them. */
  const hinted = new Set<string>()
  const want = (key: string) => {
    if (local?.has(key) || fetched.has(key)) return
    const had = kept.get(key)
    fetched.set(key, had)
    if (had !== undefined) refsIn(had, want)
    else if (!hinted.has(key)) queue.push(key)
  }
  const find = (key: string): Found => {
    const held = local?.get(key)
    if (held) return { held }
    if (!fetched.has(key)) throw corrupt()
    return { raw: fetched.get(key) }
  }

  return new Promise((resolve, reject) => {
    let next = 0
    let running = 0
    let failed = false
    const fail = (error: unknown) => {
      failed = true
      reject(error)
    }
    const pump = () => {
      if (failed) return
      while (running < DOWNLOADS_AT_ONCE && next < queue.length) {
        const keys = queue.slice(next, next + MAX_BLOB_BATCH)
        next += keys.length
        running++
        fetchChunks(keys).then((texts) => {
          running--
          // also once another call failed: what came is kept for the next time
          try {
            if (!Array.isArray(texts) || texts.length === 0 || texts.length > keys.length) {
              throw corrupt()
            }
            const missing: string[] = []
            texts.forEach((text, i) => {
              const key = keys[i]
              hinted.delete(key)
              if (!fetched.has(key)) {
                // of the hint, and it may turn out that the root reaches it
                keepIfGood(kept, key, text)
                return
              }
              if (text === null) {
                missing.push(key)
                return
              }
              const raw = parseChunk(key, text)
              fetched.set(key, raw)
              refsIn(raw, want)
              kept.set(key, raw)
            })
            if (missing.length > 0) {
              // those that name it may be wrong: they are asked for again too
              dropNaming(kept, new Set(missing))
              throw new ChunkMissingError(missing[0])
            }
            // what the answer left out is asked for again
            for (let i = texts.length; i < keys.length; i++) queue.push(keys[i])
          } catch (error) {
            fail(error)
            return
          }
          pump()
        }, fail)
      }
      if (running === 0 && next === queue.length) resolve(find)
    }
    try {
      want(rootKey)
      for (const key of hint) {
        if (local?.has(key) || fetched.has(key) || kept.has(key)) continue
        hinted.add(key)
        queue.push(key)
      }
      pump()
    } catch (error) {
      fail(error)
    }
  })
}

/** `assembleChunks` of one value when the text of every chunk is already at hand. */
export function assembleChunksSync(
  rootKey: string,
  getChunk: (key: string) => string | null
): StateSyncLogJSONValue {
  return assembleFrom(rootKey, (key) => ({ raw: parseChunk(key, getChunk(key)) }))
}

export const chunkToBytes = (text: string): Uint8Array => utf8Encoder.encode(text)

/**
 * Decodes chunk bytes as UTF-8. Returns null for missing blobs, and "" for bytes that are not
 * text: it does not parse, which only matters if the chunk is needed.
 */
export function chunkFromBytes(bytes: Uint8Array | null): string | null {
  if (bytes === null) return null
  try {
    return utf8Decoder.decode(bytes)
  } catch {
    return ""
  }
}
