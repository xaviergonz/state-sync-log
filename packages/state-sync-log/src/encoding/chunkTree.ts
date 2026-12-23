import type { StateSyncLogJSONRecord, StateSyncLogJSONValue } from "../contracts/json"
import { copyOriginOf, markWideOrigin } from "../ops/copyOrigin"
import { splitsPair } from "../ops/text"
import { fmix, hash128 } from "../utils/hash"

/**
 * The canonical encoding, the hash and the chunking rules below. Every head of a document
 * carries it (algorithm.md, Definition).
 */
export const CODEC_ID = "json-murmur128-5"

/** A subtree or a string whose chunk text is longer than this is stored as its own chunk. */
const INLINE_MAX = 4096
/**
 * The same limit for a group or a bucket of a wide node. Much lower: a wide node exists to be
 * edited in pieces, and pieces left inline would make its chunk as large as the node.
 */
const PIECE_INLINE_MAX = 256
/** Arrays and objects with more children than this are split into groups. */
const ARRAY_WIDE = 64
const OBJECT_WIDE = 64
/** An element closes its group when its hash is a multiple of this: groups average this size. */
const GROUP_MODULUS = 8
const GROUP_MAX = 32
/**
 * A bucket of a wide object with more keys than this is split again. Few ways and not many: a
 * split in 16 leaves most buckets almost empty at some sizes, and each costs memory.
 */
const BUCKET_MAX = 16
/** The bits of the hash of a key that each level takes: a divisor of the 4 of a hex digit. */
const BUCKET_BITS = 2
const BUCKETS = 1 << BUCKET_BITS
const MAX_BUCKET_DEPTH = 128 / BUCKET_BITS
const REF_SIZE = 38
/** The most keys that may differ from the origin, as a part of all of them, to start from it. */
const ORIGIN_CHANGED_PART = 8

// A string whose chunk text is longer than INLINE_MAX is cut into pieces where its content
// says (algorithm.md, Long strings), so that an edit of it changes one piece and not the whole.
/** No piece is shorter than this, in UTF-16 code units, but the last one. */
const TEXT_MIN = 2048
/** No piece is longer than this, but by the one unit that keeps a surrogate pair whole. */
const TEXT_MAX = 16384
/**
 * A piece ends past TEXT_MIN where these high bits of the rolling hash are all zero: after one
 * unit in 2048, so pieces average TEXT_MIN + 2048 = 4096 units.
 */
const TEXT_MASK = 0xffe00000
/** The rolling hash at a unit depends on this many units: the unit and the 31 before it. */
const TEXT_WINDOW = 32

// Chunk text is JSON. An array in it always starts with one of these tags.
export const TAG_ARRAY = 0
export const TAG_REF = 1
/** A run of elements of a wide array. */
export const TAG_GROUP = 2
/** A run of groups: a wide array, or one level of a very wide one. */
export const TAG_GROUPS = 3
/** The buckets of a wide object, or of a bucket with too many keys. */
export const TAG_BUCKETS = 4
/** A long string: its pieces, or groups of them, to be joined in order. */
export const TAG_TEXT = 5

/** What a parent needs to know about a child: its Merkle hash and the size of its chunk text. */
export type Part = {
  hash: string
  size: number
  hasRefs: boolean
  /** A group or a bucket of a wide node. */
  piece?: true
  /** A wide node: always its own chunk, so that one that did not change is held as a whole. */
  wide?: WideNode | null
  /**
   * Of a string that is its own chunk, or a piece of one: the string. It is its own chunk
   * whatever its size: a piece may be short.
   */
  string?: string
  /**
   * Of a long string in pieces: the pieces, and the group of them, or of the groups of them,
   * which counts them from the first.
   */
  text?: { group: Group; pieces: readonly string[] }
  /**
   * The part of each string directly under this one that is its own chunk. Kept so that a
   * string is hashed once for as long as what holds it does not change.
   */
  strings?: Map<string, Part>
}

/**
 * It does not say which array it is of, nor where in it: as a bucket, it may be shared by a
 * copy of the array, and whoever reads a group knows the array it got to it from and where the
 * group starts, adding up the counts of the groups before it.
 */
export type Group = Part & {
  /** How many elements there are in it, and in the groups under it. */
  count: number
} & (
    | {
        kind: "leaf"
        /**
         * Whether it ended because of its own elements (one that closes, or the largest size),
         * and not because the sequence did: only then is it the same group wherever its
         * elements are.
         */
        closed: boolean
      }
    | { kind: "branch"; children: Group[] }
  )

export type Leaf = Extract<Group, { kind: "leaf" }>

/**
 * It does not say which object it is of: a copy of an object shares the buckets whose keys it
 * did not change, and whoever reads a bucket knows the object it got to it from.
 */
export type Bucket =
  | (Part & {
      kind: "leaf"
      /** Sorted. */
      keys: string[]
      count: number
    })
  | (Part & {
      kind: "branch"
      children: Bucket[]
      /** How many keys there are in it, and in the buckets under it. */
      count: number
    })

export type WideNode = { kind: "group"; group: Group } | { kind: "bucket"; bucket: Bucket }

export type Info = Part & { wide: WideNode | null }

const infos = new WeakMap<object, Info>()

export const isContainer = (
  value: StateSyncLogJSONValue
): value is StateSyncLogJSONValue[] | StateSyncLogJSONRecord =>
  value !== null && typeof value === "object"

export const isRef = (part: Part) =>
  !!part.wide ||
  part.string !== undefined ||
  part.size > (part.piece ? PIECE_INLINE_MAX : INLINE_MAX)

const sizeInParent = (part: Part) => (isRef(part) ? REF_SIZE : part.size)

export function partOf(value: StateSyncLogJSONValue): Part {
  if (isContainer(value)) return infoOf(value)
  if (typeof value === "string") return stringPart(value)
  const text = JSON.stringify(value)
  return { hash: hash128(text), size: text.length, hasRefs: false }
}

/**
 * A string whose chunk text is at most INLINE_MAX is written inside what holds it. A longer
 * one is its own chunk: in pieces if its content cuts it in more than one, else whole.
 */
function stringPart(value: string): Part {
  // the chunk text of a string is never shorter than the string and its two quotes
  const json = value.length + 2 > INLINE_MAX ? undefined : JSON.stringify(value)
  if (json === undefined || json.length > INLINE_MAX) {
    const cuts = textCuts(value)
    if (cuts.length > 1) return textPart(value, cuts)
  }
  const text = json ?? JSON.stringify(value)
  const part: Part = { hash: hash128(text), size: text.length, hasRefs: false }
  if (text.length > INLINE_MAX) part.string = value
  return part
}

function textPart(value: string, cuts: readonly number[]): Part {
  const pieces: string[] = []
  let start = 0
  for (const end of cuts) {
    pieces.push(value.slice(start, end))
    start = end
  }
  const parts = pieces.map((piece): Part => {
    const text = JSON.stringify(piece)
    return { hash: hash128(text), size: text.length, hasRefs: false, string: piece }
  })
  // as the elements of an array: one group of them, and past 64 pieces groups of groups, with
  // tags of their own
  const top =
    parts.length <= ARRAY_WIDE
      ? leafOf("s", parts, false)
      : groupOf("s", groupLevel(parts, "p", "P"))
  return {
    hash: top.hash,
    size: top.size,
    hasRefs: true,
    string: value,
    text: { group: top, pieces },
  }
}

/** A fixed pseudo-random 32-bit number for each UTF-16 code unit. */
const gear = (unit: number) => fmix(Math.imul(unit + 1, 0x9e3779b1))

/**
 * Where a string is cut into pieces: the end of each one, the last being the length. A gear
 * rolling hash (h = 2h + gear(unit), 32 bits) runs over each piece from 32 units before its
 * minimum length: past the minimum, the first unit where its high bits are zero ends the
 * piece. The hash there depends only on the last 32 units, so where a piece ends depends on
 * the text around it and on where the piece started, and an edit moves the ends after it only
 * until one falls where it fell before. If no unit up to the maximum length meets it, the
 * piece ends after the first unit where the hash was lowest: a place the content picks too, so
 * that a text that repeats itself is cut at the same places of what it repeats, and an edit
 * does not move every cut after it. If the text ends before the maximum and no unit meets it,
 * what is left is the last piece, whole: only a cut that stays where it is however the text
 * goes on is made before the maximum. A cut between the two halves of a surrogate pair moves
 * one unit on. Only integer arithmetic of 32 bits: the same cuts in every engine.
 */
export function textCuts(text: string): number[] {
  const cuts: number[] = []
  let start = 0
  while (text.length - start > TEXT_MIN) {
    const most = start + TEXT_MAX
    let end = Math.min(most, text.length)
    let h = 0
    let met = false
    let lowest = -1
    let lowestEnd = end
    for (let i = start + TEXT_MIN - TEXT_WINDOW; i < end; i++) {
      h = ((h << 1) + gear(text.charCodeAt(i))) >>> 0
      if (i + 1 - start < TEXT_MIN) continue
      if ((h & TEXT_MASK) === 0) {
        end = i + 1
        met = true
        break
      }
      if (lowest < 0 || h < lowest) {
        lowest = h
        lowestEnd = i + 1
      }
    }
    // with no unit that meets it: at the maximum, where the hash was lowest; before it, the
    // text ends here, and what is left of it is the last piece
    if (!met && end === most) end = lowestEnd
    if (splitsPair(text, end)) end++
    cuts.push(end)
    start = end
  }
  if (start < text.length) cuts.push(text.length)
  return cuts
}

function noteString(strings: Map<string, Part> | undefined, part: Part) {
  if (part.string === undefined) return strings
  return (strings ?? new Map<string, Part>()).set(part.string, part)
}

/** The part of `value`, if it is a string held by `owner` that is its own chunk. */
export const stringPartIn = (owner: Part, value: StateSyncLogJSONValue): Part | undefined =>
  typeof value === "string" ? owner.strings?.get(value) : undefined

export function infoOf(value: StateSyncLogJSONValue[] | StateSyncLogJSONRecord): Info {
  let info = infos.get(value)
  if (!info) {
    info = Array.isArray(value) ? arrayInfo(value) : objectInfo(value)
    infos.set(value, info)
    if (info.wide) markWideOrigin(value)
  }
  return info
}

function listPart(tag: string, parts: readonly Part[]): Part {
  let text = tag
  let size = 3
  let hasRefs = false
  let strings: Map<string, Part> | undefined
  for (const part of parts) {
    text += part.hash
    size += 1 + sizeInParent(part)
    hasRefs ||= isRef(part) || part.hasRefs
    strings = noteString(strings, part)
  }
  return { hash: hash128(text), size, hasRefs, strings }
}

function arrayInfo(array: readonly StateSyncLogJSONValue[]): Info {
  if (array.length <= ARRAY_WIDE) return { ...listPart("a", array.map(partOf)), wide: null }
  const leaves = groupsFromOrigin(array)
  const top = groupOf(
    "G",
    leaves ? upperLevels(leaves, "G") : groupLevel(array.map(partOf), "g", "G")
  )
  return {
    hash: top.hash,
    size: top.size,
    hasRefs: top.hasRefs,
    wide: { kind: "group", group: top },
  }
}

/**
 * `parts`, the parts of the elements of an array, in groups, and those in groups, until there
 * are 64 at most: the top level.
 */
function groupLevel(parts: readonly Part[], leafTag: string, branchTag: string): Group[] {
  return upperLevels(
    splitRuns(parts).map(([start, end, closed]) =>
      leafOf(leafTag, parts.slice(start, end), closed)
    ),
    branchTag
  )
}

/**
 * How many leaves of the origin are looked at before and after the one at the same place, and
 * the one as far from it as the array grew: about 256 elements each way. A look at a wrong one
 * mostly ends at its first element.
 */
const NEAR_LEAVES = 32

/**
 * The leaf groups of a wide array, from the ones of the wide array it is a copy of: a leaf of
 * the origin is taken as it is where the same elements (the same values, or of a state that is
 * never mutated the same objects) start a group, and the rest are made again. The upper levels
 * are always made from the leaves. Null if it is not known to be a copy.
 *
 * The groups are made from the start, as from nothing: a group depends only on the elements
 * from where it starts to the one that closes it, so a leaf of the origin with the same elements
 * is the group made there if it closed by itself, or if it ends where the array does. Where to
 * look for one is a hint: the leaf after the last one taken, the one at the same place, the one
 * as far from it as the array grew, and the few near either, as the elements between two edits
 * may have moved by neither. One that is wrong costs time, never a different group.
 */
function groupsFromOrigin(array: readonly StateSyncLogJSONValue[]): Group[] | null {
  const origin = copyOriginOf(array)
  if (origin === undefined || !Array.isArray(origin)) return null
  const wide = infos.get(origin)?.wide
  if (wide?.kind !== "group") return null
  const before = origin as readonly StateSyncLogJSONValue[]
  const old: Leaf[] = []
  const starts: number[] = []
  leavesOf(wide.group, 0, old, starts)

  const length = array.length
  const grown = length - before.length
  /** Whether there is a leaf `i` of the origin, and it is the group that starts at `at`. */
  const fits = (i: number, at: number) => {
    if (i < 0 || i >= old.length) return false
    const leaf = old[i]
    const end = at + leaf.count
    // one that ended with the origin is that group only where the array ends too
    if (leaf.closed ? end > length : end !== length) return false
    const from = starts[i]
    for (let k = 0; k < leaf.count; k++) {
      if (array[at + k] !== before[from + k]) return false
    }
    return true
  }

  const leaves: Group[] = []
  // the first leaf of the origin that starts at `at` or after it, and at `at - grown` or after
  let same = 0
  let moved = 0
  /** The leaf after the last one taken. */
  let following = 0
  for (let at = 0; at < length; ) {
    while (same < old.length && starts[same] < at) same++
    while (moved < old.length && starts[moved] < at - grown) moved++
    let found = [following, same, moved].find((i) => fits(i, at)) ?? -1
    for (let d = 1; found < 0 && d <= NEAR_LEAVES; d++) {
      if (fits(same - d, at)) found = same - d
      else if (fits(same + d, at)) found = same + d
      else if (moved !== same && fits(moved - d, at)) found = moved - d
      else if (moved !== same && fits(moved + d, at)) found = moved + d
    }
    if (found >= 0) {
      leaves.push(old[found])
      at += old[found].count
      following = found + 1
      continue
    }
    // a group made again, as from nothing
    const parts: Part[] = []
    let closed = false
    while (at < length && !closed) {
      const part = partOf(array[at++])
      parts.push(part)
      closed = endsGroup(part, parts.length)
    }
    leaves.push(leafOf("g", parts, closed))
  }
  return leaves
}

/** The leaves under `group`, which starts at `at`, and where each starts. */
function leavesOf(group: Group, at: number, leaves: Leaf[], starts: number[]): void {
  if (group.kind === "leaf") {
    leaves.push(group)
    starts.push(at)
    return
  }
  let start = at
  for (const child of group.children) {
    leavesOf(child, start, leaves, starts)
    start += child.count
  }
}

function leafOf(tag: string, parts: readonly Part[], closed: boolean): Leaf {
  return { kind: "leaf", ...listPart(tag, parts), piece: true, count: parts.length, closed }
}

/** The groups of `leaves`, and those in groups, until there are 64 at most: the top level. */
function upperLevels(leaves: Group[], branchTag: string): Group[] {
  let level = leaves
  while (level.length > ARRAY_WIDE) {
    const groups = level
    level = splitRuns(groups).map(([start, end]) => groupOf(branchTag, groups.slice(start, end)))
  }
  return level
}

function groupOf(tag: string, children: Group[]): Group {
  let count = 0
  for (const child of children) count += child.count
  return { kind: "branch", ...listPart(tag, children), piece: true, count, children }
}

/** The value of the hex digit with this character code: a hash is in lowercase hex. */
const hexDigit = (code: number) => (code <= 57 ? code - 48 : code - 87)

/**
 * Whether an element, or a group, with this part ends the group it is in: when the number the
 * first six hex digits of its hash write is a multiple of GROUP_MODULUS. That divides 16, so
 * the last of the six tells.
 */
export const closes = (part: Part) => hexDigit(part.hash.charCodeAt(5)) % GROUP_MODULUS === 0

/** Whether the run that `part` makes `size` long ends with it: it closes, or it is the largest. */
const endsGroup = (part: Part, size: number) => closes(part) || size === GROUP_MAX

/**
 * Content-defined boundaries: they move with the elements, so an insert changes one run. Each
 * run says whether it closed (by an element that closes, or by its size) or the parts ended.
 */
function splitRuns(parts: readonly Part[]): [number, number, boolean][] {
  const runs: [number, number, boolean][] = []
  let start = 0
  for (let i = 0; i < parts.length; i++) {
    const closed = endsGroup(parts[i], i + 1 - start)
    if (closed || i === parts.length - 1) {
      runs.push([start, i + 1, closed])
      start = i + 1
    }
  }
  return runs
}

function objectInfo(object: StateSyncLogJSONRecord): Info {
  const keys = Object.keys(object)
  if (keys.length <= OBJECT_WIDE) return { ...leafBucketPart("o", object, keys.sort()), wide: null }
  const top = bucketsFromOrigin(object, keys) ?? bucketsOf(object, keys)
  return {
    hash: top.hash,
    size: top.size,
    hasRefs: top.hasRefs,
    wide: { kind: "bucket", bucket: top },
  }
}

/**
 * The buckets of a wide object, from the ones of the object it is a copy of: only the buckets
 * with a key that was added, removed or given another value are made again. Null if it is not
 * known to be a copy, or too much of it changed.
 */
function bucketsFromOrigin(object: StateSyncLogJSONRecord, keys: string[]): Bucket | null {
  const origin = copyOriginOf(object)
  if (origin === undefined || Array.isArray(origin)) return null
  const wide = infos.get(origin)?.wide
  if (wide?.kind !== "bucket") return null
  const before = wide.bucket
  const originRecord = origin as StateSyncLogJSONRecord

  const most = keys.length / ORIGIN_CHANGED_PART
  const changed: string[] = []
  let kept = 0
  for (const key of keys) {
    if (Object.hasOwn(originRecord, key)) {
      kept++
      // what did not change is the same value or, of a state that is never mutated, the same object
      if (object[key] !== originRecord[key]) changed.push(key)
    } else {
      changed.push(key)
    }
    if (changed.length > most) return null
  }
  const removedCount = before.count - kept
  if (removedCount > 0) {
    if (changed.length + removedCount > most) return null
    for (const key of Object.keys(originRecord)) {
      if (!Object.hasOwn(object, key)) changed.push(key)
    }
  }
  return bucketFrom(
    before,
    originRecord,
    object,
    changed.map((key) => ({ key, hash: hash128(key) })),
    0
  )
}

type HashedKey = { key: string; hash: string }

/** The bucket of a key at this depth: the next bits of its hash, the high ones of a digit first. */
function bucketAt(keyHash: string, depth: number): number {
  const bit = depth * BUCKET_BITS
  const digit = hexDigit(keyHash.charCodeAt(bit >> 2))
  return (digit >> (4 - BUCKET_BITS - (bit & 3))) & (BUCKETS - 1)
}

/** The keys that go in each bucket at this depth. */
function splitKeys(keys: readonly HashedKey[], depth: number): HashedKey[][] {
  const lists: HashedKey[][] = Array.from({ length: BUCKETS }, () => [])
  for (const entry of keys) lists[bucketAt(entry.hash, depth)].push(entry)
  return lists
}

/** `before` with `changed` taken into account: the keys of it that differ in `object`. */
function bucketFrom(
  before: Bucket,
  origin: StateSyncLogJSONRecord,
  object: StateSyncLogJSONRecord,
  changed: HashedKey[],
  depth: number
): Bucket {
  // the same in both: it is the one of both
  if (changed.length === 0) return before
  let count = before.count
  for (const { key } of changed) {
    count += Number(Object.hasOwn(object, key)) - Number(Object.hasOwn(origin, key))
  }
  const split = count > BUCKET_MAX && depth < MAX_BUCKET_DEPTH
  if (before.kind === "leaf" || !split) {
    // a bucket of keys, before or now: made from its keys
    const keys = new Set(bucketKeys(before, []))
    for (const { key } of changed) {
      if (Object.hasOwn(object, key)) keys.add(key)
      else keys.delete(key)
    }
    if (!split) return leafBucketOf(object, [...keys])
    return branchBucketOf(
      object,
      [...keys].map((key) => ({ key, hash: hash128(key) })),
      depth
    )
  }
  const lists = splitKeys(changed, depth)
  const children = before.children.map((child, i) =>
    bucketFrom(child, origin, object, lists[i], depth + 1)
  )
  return { kind: "branch", ...listPart("B", children), piece: true, children, count }
}

function bucketsOf(object: StateSyncLogJSONRecord, keys: string[]): Bucket {
  // not sorted here: each bucket sorts the few keys it ends up with
  return branchBucketOf(
    object,
    keys.map((key) => ({ key, hash: hash128(key) })),
    0
  )
}

function leafBucketPart(tag: string, object: StateSyncLogJSONRecord, keys: string[]): Part {
  let text = tag
  let size = keys.length === 0 ? 2 : 1
  let hasRefs = false
  let strings: Map<string, Part> | undefined
  for (const key of keys) {
    const part = partOf(object[key])
    const keyText = JSON.stringify(key)
    text += keyText + part.hash
    size += keyText.length + 2 + sizeInParent(part)
    hasRefs ||= isRef(part) || part.hasRefs
    strings = noteString(strings, part)
  }
  return { hash: hash128(text), size, hasRefs, strings }
}

function leafBucketOf(object: StateSyncLogJSONRecord, keys: string[]): Bucket {
  const sorted = keys.sort()
  return {
    kind: "leaf",
    ...leafBucketPart("b", object, sorted),
    piece: true,
    keys: sorted,
    count: sorted.length,
  }
}

function branchBucketOf(object: StateSyncLogJSONRecord, keys: HashedKey[], depth: number): Bucket {
  const children = splitKeys(keys, depth).map((list) =>
    list.length > BUCKET_MAX && depth + 1 < MAX_BUCKET_DEPTH
      ? branchBucketOf(object, list, depth + 1)
      : leafBucketOf(
          object,
          list.map((entry) => entry.key)
        )
  )
  return {
    kind: "branch",
    ...listPart("B", children),
    piece: true,
    children,
    count: keys.length,
  }
}

export function bucketKeys(bucket: Bucket, into: string[]): string[] {
  if (bucket.kind === "leaf") into.push(...bucket.keys)
  else for (const child of bucket.children) bucketKeys(child, into)
  return into
}

/** The Merkle root of a value, which is also the key of its root chunk. */
export function merkleRoot(value: StateSyncLogJSONValue): string {
  return partOf(value).hash
}
