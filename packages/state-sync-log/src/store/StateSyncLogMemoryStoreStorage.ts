import type {
  StateSyncLogBlobKey,
  StateSyncLogCommitResult,
  StateSyncLogEntry,
  StateSyncLogHeadInfo,
} from "../contracts/connection"
import { StateSyncLogError } from "../contracts/error"
import type {
  StateSyncLogStorageAppendArgs,
  StateSyncLogStorageAppendResult,
  StateSyncLogStorageCommitArgs,
  StateSyncLogStorageCreateDocArgs,
  StateSyncLogStorageHead,
  StateSyncLogStoragePutBlobsArgs,
  StateSyncLogStorageSyncArgs,
  StateSyncLogStorageSyncResult,
  StateSyncLogStorageTouchBlobsArgs,
  StateSyncLogStoreStorage,
} from "./StateSyncLogStoreStorage"
import {
  checkCreateBlobs,
  checkHistory,
  checkNotBelowHead,
  planAppend,
  planCommit,
  planSync,
  type StoredDoc,
} from "./storageRules"

type MemoryDoc = {
  incarnation: string
  headVersion: number
  root: string
  codecId: string
  /** The version of the code that made the head. */
  version: number
  through: number
  /** Entries after `through`, in index order: the last index is `through + entries.length`. */
  entries: StateSyncLogEntry[]
  requiredVersion: number
  /** What it remembers of each session that wrote: its last tx, where it is and when it was. */
  writers: Map<string, { seq: number; index: number; time: number }>
  /** The highest index among the writers it has forgotten. */
  sweptIndex: number
  /** Its blobs, by their key. */
  blobs: Map<StateSyncLogBlobKey, MemoryBlob>
}

/** `expiresAt: null` is a permanent blob, which a head keeps. */
type MemoryBlob = { docId: string; key: string; bytes: Uint8Array; expiresAt: number | null }

export class StateSyncLogMemoryStoreStorage implements StateSyncLogStoreStorage {
  private readonly docs = new Map<string, MemoryDoc>()
  /** The blobs that are not permanent, of every document: all a sweep has to look at. */
  private readonly expiring = new Set<MemoryBlob>()
  /** No blob expires before this: it may be earlier than the first one that does. */
  private earliestExpiry = Number.POSITIVE_INFINITY
  private storedGeneration: string | null = null

  async generation(args: { candidate: string; replace: boolean }): Promise<string> {
    if (this.storedGeneration === null || args.replace) this.storedGeneration = args.candidate
    return this.storedGeneration
  }

  async createDoc(docId: string, args: StateSyncLogStorageCreateDocArgs): Promise<void> {
    if (this.docs.has(docId)) throw new StateSyncLogError("alreadyExists")
    checkCreateBlobs(args.root, args.blobs)
    const blobs = new Map<StateSyncLogBlobKey, MemoryBlob>()
    for (const { key, bytes } of args.blobs) {
      if (!blobs.has(key)) blobs.set(key, { docId, key, bytes, expiresAt: null })
    }
    this.docs.set(docId, {
      incarnation: args.incarnation,
      headVersion: 1,
      root: args.root,
      codecId: args.codecId,
      version: args.version,
      through: 0,
      entries: [],
      requiredVersion: args.version,
      writers: new Map(),
      sweptIndex: 0,
      blobs,
    })
  }

  async getHead(docId: string): Promise<StateSyncLogStorageHead | null> {
    const doc = this.docs.get(docId)
    return doc ? headOf(doc) : null
  }

  async append(
    docId: string,
    args: StateSyncLogStorageAppendArgs
  ): Promise<StateSyncLogStorageAppendResult> {
    const doc = checkHistory(this.storedGeneration, this.docs.get(docId), args)
    const answer = planAppend(storedOf(doc), args, doc.writers.get(args.client))
    const { entries, receipt } = answer
    if (receipt === null || entries.length === 0) return answer
    for (const entry of entries) doc.entries.push({ ...entry })
    doc.writers.set(args.client, { ...receipt, time: args.now })
    return answer
  }

  async sync(
    docId: string,
    args: StateSyncLogStorageSyncArgs
  ): Promise<StateSyncLogStorageSyncResult> {
    const doc = this.doc(docId)
    const { raised, requiredVersion, read } = planSync(storedOf(doc), args)
    doc.requiredVersion = requiredVersion
    const { incarnation } = doc
    if (read === null) return { incarnation, requiredVersion, raised, log: null }
    const lastIndex = lastIndexOf(doc)
    const { entriesAfter } = read
    const head = read.withHead ? headInfoOf(doc) : null
    // without awaiting: the head, the entries and the receipts are of one moment
    const entries = entriesFrom(doc, entriesAfter, args.limit, args.maxBytes)
    const receipts = args.clients.map((client) => {
      const writer = doc.writers.get(client)
      return writer === undefined ? null : { seq: writer.seq, index: writer.index }
    })
    const { sweptIndex } = doc
    const blobKeys: StateSyncLogBlobKey[] = []
    for (const { key, expiresAt } of doc.blobs.values()) {
      if (blobKeys.length >= args.maxBlobKeys) break
      if (expiresAt === null) blobKeys.push(key)
    }
    return {
      incarnation,
      requiredVersion,
      raised,
      log: { lastIndex, head, entriesAfter, entries, receipts, sweptIndex, blobKeys },
    }
  }

  async setRequiredVersion(
    docId: string,
    version: number
  ): Promise<{ changed: boolean; incarnation: string }> {
    const doc = this.doc(docId)
    checkNotBelowHead(version, doc.version)
    const changed = version !== doc.requiredVersion
    doc.requiredVersion = version
    return { changed, incarnation: doc.incarnation }
  }

  async commit(
    docId: string,
    args: StateSyncLogStorageCommitArgs
  ): Promise<StateSyncLogCommitResult> {
    const doc = checkHistory(this.storedGeneration, this.docs.get(docId), args)
    const planned = planCommit(storedOf(doc), args)
    if (planned === null) return { ok: false, head: headInfoOf(doc) }
    this.keepBlobs(doc, args.keep, args.root)
    for (const key of planned.drop) {
      const blob = doc.blobs.get(key)
      if (blob) this.setExpiry(blob, args.dropAt)
    }
    const { forgetWritersBefore } = args
    if (forgetWritersBefore !== null) {
      for (const [client, writer] of doc.writers) {
        if (writer.time >= forgetWritersBefore) continue
        doc.writers.delete(client)
        if (writer.index > doc.sweptIndex) doc.sweptIndex = writer.index
      }
    }
    doc.entries.splice(0, args.through - doc.through)
    doc.through = planned.nextHead.through
    doc.headVersion = planned.nextHead.headVersion
    doc.root = planned.nextHead.root
    doc.version = planned.nextHead.version
    return { ok: true, head: planned.nextHead }
  }

  async deleteDoc(docId: string): Promise<{ incarnation: string }> {
    const { incarnation, blobs } = this.doc(docId)
    this.docs.delete(docId)
    for (const blob of blobs.values()) this.expiring.delete(blob)
    return { incarnation }
  }

  async resetIncarnation(docId: string, incarnation: string): Promise<void> {
    const doc = this.doc(docId)
    doc.incarnation = incarnation
    for (const blob of doc.blobs.values()) {
      if (blob.expiresAt === null) continue
      this.expiring.delete(blob)
      doc.blobs.delete(blob.key)
    }
  }

  async putBlobs(docId: string, args: StateSyncLogStoragePutBlobsArgs): Promise<void> {
    const { blobs, expiresAt } = args
    const held = checkHistory(this.storedGeneration, this.docs.get(docId), args).blobs
    for (const { key, bytes } of blobs) {
      let blob = held.get(key)
      if (!blob) {
        blob = { docId, key, bytes, expiresAt }
        held.set(key, blob)
      } else if (blob.expiresAt === null) {
        continue
      }
      this.setExpiry(blob, expiresAt)
    }
  }

  async touchBlobs(
    docId: string,
    args: StateSyncLogStorageTouchBlobsArgs
  ): Promise<StateSyncLogBlobKey[]> {
    const { keys, expiresAt } = args
    const held = checkHistory(this.storedGeneration, this.docs.get(docId), args).blobs
    const missing: StateSyncLogBlobKey[] = []
    for (const key of keys) {
      const blob = held.get(key)
      if (!blob) missing.push(key)
      else if (blob.expiresAt !== null) this.setExpiry(blob, expiresAt)
    }
    return missing
  }

  async getBlob(docId: string, key: StateSyncLogBlobKey): Promise<Uint8Array | null> {
    return this.docs.get(docId)?.blobs.get(key)?.bytes ?? null
  }

  async deleteExpiredBlobs(now: number): Promise<void> {
    if (now < this.earliestExpiry) return
    let earliest = Number.POSITIVE_INFINITY
    for (const blob of this.expiring) {
      const expiresAt = blob.expiresAt as number
      if (expiresAt > now) {
        if (expiresAt < earliest) earliest = expiresAt
        continue
      }
      this.expiring.delete(blob)
      // a deleted document took its blobs out of `expiring`: this one's document is there
      this.docs.get(blob.docId)!.blobs.delete(blob.key)
    }
    this.earliestExpiry = earliest
  }

  private setExpiry(blob: MemoryBlob, expiresAt: number | null): void {
    blob.expiresAt = expiresAt
    if (expiresAt === null) {
      this.expiring.delete(blob)
    } else {
      this.expiring.add(blob)
      if (expiresAt < this.earliestExpiry) this.earliestExpiry = expiresAt
    }
  }

  private doc(docId: string): MemoryDoc {
    const doc = this.docs.get(docId)
    if (!doc) throw new StateSyncLogError("notFound")
    return doc
  }

  /** All or none: a head never names a missing blob, and hangs from a permanent one. */
  private keepBlobs(doc: MemoryDoc, keep: StateSyncLogBlobKey[], root: string): void {
    const { blobs } = doc
    const keepSet = new Set(keep)
    for (const key of keepSet) {
      if (!blobs.has(key)) throw new StateSyncLogError("missingBlob", key)
    }
    if (!keepSet.has(root) && blobs.get(root)?.expiresAt !== null) {
      throw new StateSyncLogError("missingBlob", root)
    }
    for (const key of keepSet) this.setExpiry(blobs.get(key)!, null)
  }
}

function headInfoOf(doc: MemoryDoc): StateSyncLogHeadInfo {
  return {
    headVersion: doc.headVersion,
    root: doc.root,
    codecId: doc.codecId,
    version: doc.version,
    through: doc.through,
    lastIndex: lastIndexOf(doc),
    requiredVersion: doc.requiredVersion,
  }
}

function lastIndexOf(doc: MemoryDoc): number {
  return doc.through + doc.entries.length
}

function headOf(doc: MemoryDoc): StateSyncLogStorageHead {
  return { ...headInfoOf(doc), incarnation: doc.incarnation }
}

function storedOf(doc: MemoryDoc): StoredDoc {
  return { ...headOf(doc), sweptIndex: doc.sweptIndex }
}

/** A gapless run from `after + 1`, as `sync` gives it: `after` is not before the head. */
function entriesFrom(
  doc: MemoryDoc,
  after: number,
  limit: number,
  maxBytes: number
): StateSyncLogEntry[] {
  const start = after - doc.through
  const end = Math.min(start + limit, doc.entries.length)
  const entries: StateSyncLogEntry[] = []
  let bytes = 0
  for (let i = start; i < end; i++) {
    if (entries.length > 0 && bytes >= maxBytes) break
    entries.push({ ...doc.entries[i] })
    bytes += doc.entries[i].bytes.length
  }
  return entries
}
