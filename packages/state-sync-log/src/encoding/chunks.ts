import type { StateSyncLogJSONRecord, StateSyncLogJSONValue } from "../contracts/json"
import type { ChunkNode, LocalChunks } from "./chunkAssembly"
import {
  type Bucket,
  type Group,
  infoOf,
  isContainer,
  isRef,
  type Part,
  partOf,
  stringPartIn,
  TAG_ARRAY,
  TAG_BUCKETS,
  TAG_GROUP,
  TAG_GROUPS,
  TAG_REF,
  TAG_TEXT,
} from "./chunkTree"

const refText = (hash: string) => `[${TAG_REF},"${hash}"]`

// --- chunk text --------------------------------------------------------------------------------

function inlineText(value: StateSyncLogJSONValue): string {
  if (!isContainer(value)) return JSON.stringify(value)
  const info = infoOf(value)
  if (info.wide) {
    return info.wide.kind === "group"
      ? groupText(info.wide.group, value as StateSyncLogJSONValue[], 0)
      : bucketText(info.wide.bucket, value as StateSyncLogJSONRecord)
  }
  if (Array.isArray(value)) {
    let text = `[${TAG_ARRAY}`
    for (const item of value) text += `,${childText(info, item)}`
    return `${text}]`
  }
  return objectText(info, value, Object.keys(value).sort())
}

/** The text of a value inside the chunk of `owner`, which holds it directly. */
function childText(owner: Part, value: StateSyncLogJSONValue): string {
  if (isContainer(value)) {
    const info = infoOf(value)
    if (isRef(info)) return refText(info.hash)
  } else {
    const part = stringPartIn(owner, value)
    if (part !== undefined) return refText(part.hash)
  }
  return inlineText(value)
}

/** The chunk of a string that is its own chunk, or of a piece of one. */
function stringNode(value: string, part: Part): ChunkNode {
  return part.text
    ? { kind: "text", value, ...part.text }
    : { kind: "value", value, hash: part.hash }
}

function objectText(owner: Part, object: StateSyncLogJSONRecord, keys: string[]): string {
  return `{${keys
    .map((key) => `${JSON.stringify(key)}:${childText(owner, object[key])}`)
    .join(",")}}`
}

/**
 * The chunk text of a group of `array` that starts at `start`. With `TAG_TEXT`, of the top
 * group of a long string in pieces: a ref to each piece, or group of them.
 */
function groupText(
  group: Group,
  array: readonly StateSyncLogJSONValue[],
  start: number,
  tag: number = group.kind === "leaf" ? TAG_GROUP : TAG_GROUPS
): string {
  let text = `[${tag}`
  if (group.kind === "leaf") {
    const end = start + group.count
    for (let i = start; i < end; i++) text += `,${childText(group, array[i])}`
    return `${text}]`
  }
  let at = start
  for (const child of group.children) {
    text += `,${isRef(child) ? refText(child.hash) : groupText(child, array, at)}`
    at += child.count
  }
  return `${text}]`
}

function bucketText(bucket: Bucket, object: StateSyncLogJSONRecord): string {
  if (bucket.kind === "leaf") return objectText(bucket, object, bucket.keys)
  let text = `[${TAG_BUCKETS}`
  for (const child of bucket.children) {
    text += `,${isRef(child) ? refText(child.hash) : bucketText(child, object)}`
  }
  return `${text}]`
}

function nodeHash(node: ChunkNode): string {
  if (node.kind === "value") return node.hash ?? partOf(node.value).hash
  return node.kind === "bucket" ? node.bucket.hash : node.group.hash
}

function nodeText(node: ChunkNode): string {
  if (node.kind === "value") return inlineText(node.value)
  if (node.kind === "text") return groupText(node.group, node.pieces, 0, TAG_TEXT)
  return node.kind === "group"
    ? groupText(node.group, node.array, node.start)
    : bucketText(node.bucket, node.object)
}

// --- walking the chunks of a tree --------------------------------------------------------------

/** Calls `emit` with every chunk the chunk of `node` refers to. */
function refsOf(node: ChunkNode, emit: (node: ChunkNode) => void): void {
  const scanValue = (value: StateSyncLogJSONValue) => {
    if (!isContainer(value)) return
    const info = infoOf(value)
    if (!info.hasRefs) return
    if (info.wide) {
      if (info.wide.kind === "group")
        scanGroup(info.wide.group, value as StateSyncLogJSONValue[], 0)
      else scanBucket(info.wide.bucket, value as StateSyncLogJSONRecord)
    } else if (Array.isArray(value)) {
      for (const item of value) scanChild(info, item)
    } else {
      for (const key of Object.keys(value)) scanChild(info, value[key])
    }
  }
  const scanChild = (owner: Part, value: StateSyncLogJSONValue) => {
    if (!isContainer(value)) {
      const part = stringPartIn(owner, value)
      if (part !== undefined) emit(stringNode(value as string, part))
    } else if (isRef(infoOf(value))) {
      emit({ kind: "value", value })
    } else {
      scanValue(value)
    }
  }
  const scanGroup = (group: Group, array: readonly StateSyncLogJSONValue[], start: number) => {
    if (!group.hasRefs) return
    if (group.kind === "leaf") {
      const end = start + group.count
      for (let i = start; i < end; i++) scanChild(group, array[i])
    } else {
      let at = start
      for (const child of group.children) {
        if (isRef(child)) emit({ kind: "group", group: child, array, start: at })
        else scanGroup(child, array, at)
        at += child.count
      }
    }
  }
  const scanBucket = (bucket: Bucket, object: StateSyncLogJSONRecord) => {
    if (!bucket.hasRefs) return
    if (bucket.kind === "leaf") {
      for (const key of bucket.keys) scanChild(bucket, object[key])
    } else {
      for (const child of bucket.children) {
        if (isRef(child)) emit({ kind: "bucket", bucket: child, object })
        else scanBucket(child, object)
      }
    }
  }

  if (node.kind === "value") scanValue(node.value)
  else if (node.kind === "text") scanGroup(node.group, node.pieces, 0)
  else if (node.kind === "group") scanGroup(node.group, node.array, node.start)
  else scanBucket(node.bucket, node.object)
}

/**
 * Visits the chunks reachable from the roots, each key once. `visit` returns whether to go on
 * into the chunks it refers to.
 */
function walkChunks(
  roots: readonly StateSyncLogJSONValue[],
  visit: (key: string, node: ChunkNode) => boolean
): void {
  const seen = new Set<string>()
  const stack: ChunkNode[] = roots.map((value) =>
    typeof value === "string" ? stringNode(value, partOf(value)) : { kind: "value", value }
  )
  for (let node = stack.pop(); node; node = stack.pop()) {
    const key = nodeHash(node)
    if (seen.has(key)) continue
    seen.add(key)
    if (visit(key, node)) refsOf(node, (child) => stack.push(child))
  }
}

/** The keys of every chunk of `root`. */
export function collectChunkKeys(root: StateSyncLogJSONValue): Set<string> {
  const keys = new Set<string>()
  walkChunks([root], (key) => {
    keys.add(key)
    return true
  })
  return keys
}

/**
 * The text of the chunks of `root` that `has` does not report. A key that is reported is
 * taken to have its whole subtree stored too.
 */
export function encodeMissingChunks(
  root: StateSyncLogJSONValue,
  has: (key: string) => boolean
): Map<string, string> {
  const chunks = new Map<string, string>()
  walkChunks([root], (key, node) => {
    if (has(key)) return false
    chunks.set(key, nodeText(node))
    return true
  })
  return chunks
}

/** Indexes every chunk reachable from `roots` (e.g. current + raw state during a migration). */
export function indexLocalChunks(roots: readonly StateSyncLogJSONValue[]): LocalChunks {
  const local: LocalChunks = new Map()
  walkChunks(roots, (key, node) => {
    local.set(key, node)
    return true
  })
  return local
}
