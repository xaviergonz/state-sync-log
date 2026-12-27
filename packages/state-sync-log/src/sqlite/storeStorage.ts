import type {
  StateSyncLogBlobKey,
  StateSyncLogCommitResult,
  StateSyncLogEntry,
  StateSyncLogHeadInfo,
  StateSyncLogReceipt,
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
} from "../store/StateSyncLogStoreStorage"
import {
  checkCreateBlobs,
  checkHistory,
  checkNotBelowHead,
  planAppend,
  planCommit,
  planSync,
  type StoredDoc,
} from "../store/storageRules"
import { type Prepared, SqliteDatabase, type SqliteDatabaseOptions } from "./sqliteDatabase"

export type StateSyncLogSqliteStoreStorageOptions = SqliteDatabaseOptions

/**
 * A blob with no row in `state_sync_blob_expiries` is permanent. The expiry is not in the row of
 * the blob: SQLite writes a whole row again when one of its columns changes size, bytes included.
 */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS state_sync_docs (
  doc_id TEXT NOT NULL PRIMARY KEY,
  incarnation TEXT NOT NULL,
  head_version INTEGER NOT NULL,
  root TEXT NOT NULL,
  codec_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  through INTEGER NOT NULL,
  last_index INTEGER NOT NULL,
  required_version INTEGER NOT NULL,
  swept_index INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS state_sync_entries (
  doc_id TEXT NOT NULL,
  idx INTEGER NOT NULL,
  client TEXT NOT NULL,
  seq INTEGER NOT NULL,
  bytes BLOB NOT NULL,
  PRIMARY KEY (doc_id, idx)
);
CREATE TABLE IF NOT EXISTS state_sync_writers (
  doc_id TEXT NOT NULL,
  client TEXT NOT NULL,
  seq INTEGER NOT NULL,
  idx INTEGER NOT NULL,
  time INTEGER NOT NULL,
  PRIMARY KEY (doc_id, client)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS state_sync_writers_at ON state_sync_writers (doc_id, time);
CREATE TABLE IF NOT EXISTS state_sync_blobs (
  doc_id TEXT NOT NULL,
  key TEXT NOT NULL,
  bytes BLOB NOT NULL,
  PRIMARY KEY (doc_id, key)
);
CREATE TABLE IF NOT EXISTS state_sync_blob_expiries (
  doc_id TEXT NOT NULL,
  key TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (doc_id, key)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS state_sync_store (
  id INTEGER NOT NULL PRIMARY KEY CHECK (id = 1),
  generation TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS state_sync_blob_expiries_at
  ON state_sync_blob_expiries (expires_at);
`

const STATEMENTS = {
  selectDoc: `SELECT incarnation, head_version, root, codec_id, version, through, last_index,
    required_version, swept_index
    FROM state_sync_docs WHERE doc_id = ?`,
  selectIncarnation: "SELECT incarnation FROM state_sync_docs WHERE doc_id = ?",
  insertDoc: `INSERT INTO state_sync_docs
    (doc_id, incarnation, head_version, root, codec_id, version, through, last_index,
    required_version, swept_index)
    VALUES (?, ?, 1, ?, ?, ?, 0, 0, ?, 0)`,
  updateIncarnation: "UPDATE state_sync_docs SET incarnation = ? WHERE doc_id = ?",
  updateRequiredVersion: "UPDATE state_sync_docs SET required_version = ? WHERE doc_id = ?",
  updateTip: "UPDATE state_sync_docs SET last_index = ? WHERE doc_id = ?",
  updateHead: `UPDATE state_sync_docs
    SET head_version = ?, root = ?, version = ?, through = ?
    WHERE doc_id = ?`,
  deleteDoc: "DELETE FROM state_sync_docs WHERE doc_id = ?",

  updateSweptIndex: "UPDATE state_sync_docs SET swept_index = ? WHERE doc_id = ?",

  insertEntry: `INSERT INTO state_sync_entries (doc_id, idx, client, seq, bytes)
    VALUES (?, ?, ?, ?, ?)`,
  selectEntries: `SELECT idx, client, seq, bytes FROM state_sync_entries
    WHERE doc_id = ? AND idx > ? ORDER BY idx LIMIT ?`,
  deleteEntriesThrough: "DELETE FROM state_sync_entries WHERE doc_id = ? AND idx <= ?",
  deleteEntries: "DELETE FROM state_sync_entries WHERE doc_id = ?",

  selectWriter: "SELECT seq, idx FROM state_sync_writers WHERE doc_id = ? AND client = ?",
  setWriter: `INSERT INTO state_sync_writers (doc_id, client, seq, idx, time)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (doc_id, client) DO UPDATE
    SET seq = excluded.seq, idx = excluded.idx, time = excluded.time`,
  /** Through the index on when they were written: only the ones that go are looked at. */
  selectOldWriters: `SELECT MAX(idx) AS idx FROM state_sync_writers
    WHERE doc_id = ? AND time < ?`,
  deleteOldWriters: "DELETE FROM state_sync_writers WHERE doc_id = ? AND time < ?",
  deleteWriters: "DELETE FROM state_sync_writers WHERE doc_id = ?",

  /** Never overwrites the bytes. */
  insertBlob: `INSERT INTO state_sync_blobs (doc_id, key, bytes) VALUES (?, ?, ?)
    ON CONFLICT (doc_id, key) DO NOTHING`,
  selectBlob: "SELECT bytes FROM state_sync_blobs WHERE doc_id = ? AND key = ?",
  /** Not with EXCEPT: an older SQLite reads every key of the document for it, whatever the limit. */
  selectPermanentKeys: `SELECT key FROM state_sync_blobs AS b WHERE doc_id = ? AND NOT EXISTS
    (SELECT 1 FROM state_sync_blob_expiries WHERE doc_id = b.doc_id AND key = b.key) LIMIT ?`,
  blobExists: "SELECT 1 FROM state_sync_blobs WHERE doc_id = ? AND key = ?",
  blobExpires: "SELECT 1 FROM state_sync_blob_expiries WHERE doc_id = ? AND key = ?",
  /** Of a new blob. */
  insertBlobExpiry: `INSERT INTO state_sync_blob_expiries (doc_id, key, expires_at)
    VALUES (?, ?, ?)
    ON CONFLICT (doc_id, key) DO UPDATE SET expires_at = excluded.expires_at`,
  /** Of a blob that was there: a permanent one has no row, and gets none. */
  renewBlobExpiry: `UPDATE state_sync_blob_expiries SET expires_at = ?
    WHERE doc_id = ? AND key = ?`,
  /** Makes a blob permanent. Changes nothing for the ones a head already keeps. */
  keepBlob: "DELETE FROM state_sync_blob_expiries WHERE doc_id = ? AND key = ?",
  /** Of a blob that may be permanent, and only if there is such a blob. */
  setBlobExpiry: `INSERT INTO state_sync_blob_expiries (doc_id, key, expires_at)
    SELECT doc_id, key, ? FROM state_sync_blobs WHERE doc_id = ? AND key = ?
    ON CONFLICT (doc_id, key) DO UPDATE SET expires_at = excluded.expires_at`,
  /** Of every document: through the index of the expiries, whatever the number of documents. */
  deleteExpiredBlobs: `DELETE FROM state_sync_blobs WHERE (doc_id, key) IN
    (SELECT doc_id, key FROM state_sync_blob_expiries WHERE expires_at <= ?)`,
  deleteExpiries: "DELETE FROM state_sync_blob_expiries WHERE expires_at <= ?",
  deleteBlobs: "DELETE FROM state_sync_blobs WHERE doc_id = ?",
  deleteBlobExpiries: "DELETE FROM state_sync_blob_expiries WHERE doc_id = ?",
  /** Of one document: the ones that are not permanent. */
  deleteExpiringBlobs: `DELETE FROM state_sync_blobs WHERE doc_id = ? AND key IN
    (SELECT key FROM state_sync_blob_expiries WHERE doc_id = ?)`,

  insertGeneration: "INSERT OR IGNORE INTO state_sync_store (id, generation) VALUES (1, ?)",
  replaceGeneration: "INSERT OR REPLACE INTO state_sync_store (id, generation) VALUES (1, ?)",
  selectGeneration: "SELECT generation FROM state_sync_store WHERE id = 1",
} as const

type Statements = Prepared<typeof STATEMENTS>

type DocRow = {
  incarnation: string
  head_version: number
  root: string
  codec_id: string
  version: number
  through: number
  last_index: number
  required_version: number
  swept_index: number
}

type EntryRow = { idx: number; client: string; seq: number; bytes: Uint8Array }
type WriterRow = { seq: number; idx: number }

/**
 * Keeps the documents of a store in one SQLite database, blobs included, through the `node:sqlite`
 * module of Node. Every call is one transaction, so several processes can share a file for the
 * data. Pushes are not shared: a store pushes to its own connections only, so the sessions of a
 * document go through one store, or the deployment forwards the pushes between processes.
 */
export class StateSyncLogSqliteStoreStorage implements StateSyncLogStoreStorage {
  private readonly database: SqliteDatabase<typeof STATEMENTS>

  constructor(options: StateSyncLogSqliteStoreStorageOptions) {
    this.database = new SqliteDatabase(options, SCHEMA, STATEMENTS)
  }

  async createDoc(docId: string, args: StateSyncLogStorageCreateDocArgs): Promise<void> {
    this.database.write((s) => {
      if (s.selectDoc.get(docId)) throw new StateSyncLogError("alreadyExists")
      checkCreateBlobs(args.root, args.blobs)
      for (const { key, bytes } of args.blobs) s.insertBlob.run(docId, key, bytes)
      s.insertDoc.run(docId, args.incarnation, args.root, args.codecId, args.version, args.version)
    })
  }

  async getHead(docId: string): Promise<StateSyncLogStorageHead | null> {
    const row = this.database.statements().selectDoc.get(docId) as DocRow | undefined
    return row ? headOf(row) : null
  }

  async append(
    docId: string,
    args: StateSyncLogStorageAppendArgs
  ): Promise<StateSyncLogStorageAppendResult> {
    return this.database.write((s): StateSyncLogStorageAppendResult => {
      const row = s.selectDoc.get(docId) as DocRow | undefined
      const doc = checkHistory(storedGeneration(s), row, args)
      const { client } = args
      const answer = planAppend(storedOf(doc), args, writerOf(s, docId, client))
      const { entries, receipt } = answer
      if (receipt === null || entries.length === 0) return answer
      for (const entry of entries) {
        s.insertEntry.run(docId, entry.index, client, entry.seq, entry.bytes)
      }
      s.updateTip.run(receipt.index, docId)
      s.setWriter.run(docId, client, receipt.seq, receipt.index, args.now)
      return answer
    })
  }

  async sync(
    docId: string,
    args: StateSyncLogStorageSyncArgs
  ): Promise<StateSyncLogStorageSyncResult> {
    const readInTx = (s: Statements, allowWrite: boolean): StateSyncLogStorageSyncResult | null => {
      const doc = docRow(s, docId)
      const { raised, requiredVersion, read } = planSync(storedOf(doc), args)
      if (raised) {
        if (!allowWrite) return null
        s.updateRequiredVersion.run(requiredVersion, docId)
      }
      const { incarnation } = doc
      if (read === null) return { incarnation, requiredVersion, raised, log: null }
      const lastIndex = doc.last_index
      const { entriesAfter } = read
      const head = read.withHead ? { ...headInfoOf(doc), requiredVersion } : null
      const entries = entriesFrom(s, docId, entriesAfter, args.limit, args.maxBytes)
      const receipts = args.clients.map((client) => writerOf(s, docId, client) ?? null)
      const sweptIndex = doc.swept_index
      const { maxBlobKeys } = args
      const rows = maxBlobKeys > 0 ? s.selectPermanentKeys.all(docId, maxBlobKeys) : []
      const blobKeys = (rows as { key: string }[]).map((row) => row.key)
      return {
        incarnation,
        requiredVersion,
        raised,
        log: { lastIndex, head, entriesAfter, entries, receipts, sweptIndex, blobKeys },
      }
    }
    // Almost always nothing is written: avoid a write transaction unless requiredVersion rises
    const readOnly = this.database.read((s) => readInTx(s, false))
    if (readOnly !== null) return readOnly
    return this.database.write((s) => readInTx(s, true)!)
  }

  async generation(args: { candidate: string; replace: boolean }): Promise<string> {
    return this.database.write((s) => {
      ;(args.replace ? s.replaceGeneration : s.insertGeneration).run(args.candidate)
      return (s.selectGeneration.get() as { generation: string }).generation
    })
  }

  async setRequiredVersion(
    docId: string,
    version: number
  ): Promise<{ changed: boolean; incarnation: string }> {
    return this.database.write((s) => {
      const doc = docRow(s, docId)
      checkNotBelowHead(version, doc.version)
      const changed = version !== doc.required_version
      if (changed) s.updateRequiredVersion.run(version, docId)
      return { changed, incarnation: doc.incarnation }
    })
  }

  async commit(
    docId: string,
    args: StateSyncLogStorageCommitArgs
  ): Promise<StateSyncLogCommitResult> {
    return this.database.write((s) => {
      const row = s.selectDoc.get(docId) as DocRow | undefined
      const doc = checkHistory(storedGeneration(s), row, args)
      const planned = planCommit(storedOf(doc), args)
      if (planned === null) return { ok: false, head: headInfoOf(doc) }
      this.keepBlobs(s, docId, args.keep, args.root)
      for (const key of planned.drop) {
        s.setBlobExpiry.run(args.dropAt, docId, key)
      }
      const { forgetWritersBefore } = args
      if (forgetWritersBefore !== null) {
        const old = s.selectOldWriters.get(docId, forgetWritersBefore) as { idx: number | null }
        if (old.idx !== null) {
          s.deleteOldWriters.run(docId, forgetWritersBefore)
          if (old.idx > doc.swept_index) s.updateSweptIndex.run(old.idx, docId)
        }
      }
      s.deleteEntriesThrough.run(docId, args.through)
      const { nextHead } = planned
      s.updateHead.run(
        nextHead.headVersion,
        nextHead.root,
        nextHead.version,
        nextHead.through,
        docId
      )
      return { ok: true, head: nextHead }
    })
  }

  async deleteDoc(docId: string): Promise<{ incarnation: string }> {
    return this.database.write((s) => {
      const { incarnation } = docRow(s, docId)
      s.deleteDoc.run(docId)
      s.deleteEntries.run(docId)
      s.deleteWriters.run(docId)
      s.deleteBlobs.run(docId)
      s.deleteBlobExpiries.run(docId)
      return { incarnation }
    })
  }

  async resetIncarnation(docId: string, incarnation: string): Promise<void> {
    this.database.write((s) => {
      if (s.updateIncarnation.run(incarnation, docId).changes === 0) {
        throw new StateSyncLogError("notFound")
      }
      s.deleteExpiringBlobs.run(docId, docId)
      s.deleteBlobExpiries.run(docId)
    })
  }

  async putBlobs(docId: string, args: StateSyncLogStoragePutBlobsArgs): Promise<void> {
    const { blobs, expiresAt } = args
    this.database.write((s) => {
      const row = s.selectIncarnation.get(docId) as { incarnation: string } | undefined
      checkHistory(storedGeneration(s), row, args)
      for (const { key, bytes } of blobs) {
        if (s.insertBlob.run(docId, key, bytes).changes > 0) {
          s.insertBlobExpiry.run(docId, key, expiresAt)
        } else {
          s.renewBlobExpiry.run(expiresAt, docId, key)
        }
      }
    })
  }

  async touchBlobs(
    docId: string,
    args: StateSyncLogStorageTouchBlobsArgs
  ): Promise<StateSyncLogBlobKey[]> {
    const { keys, expiresAt } = args
    return this.database.write((s) => {
      const row = s.selectIncarnation.get(docId) as { incarnation: string } | undefined
      checkHistory(storedGeneration(s), row, args)
      const missing: StateSyncLogBlobKey[] = []
      for (const key of keys) {
        if (s.renewBlobExpiry.run(expiresAt, docId, key).changes === 0) {
          if (!s.blobExists.get(docId, key)) missing.push(key)
        }
      }
      return missing
    })
  }

  async getBlob(docId: string, key: StateSyncLogBlobKey): Promise<Uint8Array | null> {
    const row = this.database.statements().selectBlob.get(docId, key) as
      | { bytes: Uint8Array }
      | undefined
    return row ? row.bytes : null
  }

  async deleteExpiredBlobs(now: number): Promise<void> {
    this.database.write((s) => {
      s.deleteExpiredBlobs.run(now)
      s.deleteExpiries.run(now)
    })
  }

  /**
   * Closes the database if this storage opened it, and calls made afterwards fail. One that was
   * given stays open, and usable: closing it is up to whoever opened it.
   */
  close(): void {
    this.database.close()
  }

  /** All or none: a head never names a missing blob, and hangs from a permanent one. */
  private keepBlobs(
    s: Statements,
    docId: string,
    keep: StateSyncLogBlobKey[],
    root: StateSyncLogBlobKey
  ): void {
    for (const key of keep) {
      if (s.keepBlob.run(docId, key).changes === 0) {
        if (!s.blobExists.get(docId, key)) throw new StateSyncLogError("missingBlob", key)
      }
    }
    if (!s.blobExists.get(docId, root) || s.blobExpires.get(docId, root)) {
      throw new StateSyncLogError("missingBlob", root)
    }
  }
}

function docRow(s: Statements, docId: string): DocRow {
  const row = s.selectDoc.get(docId) as DocRow | undefined
  if (!row) throw new StateSyncLogError("notFound")
  return row
}

/** A gapless run from `after + 1`, as `sync` gives it. Within a transaction. */
function entriesFrom(
  s: Statements,
  docId: string,
  after: number,
  limit: number,
  maxBytes: number
): StateSyncLogEntry[] {
  const entries: StateSyncLogEntry[] = []
  let size = 0
  // row by row: the rows after the one that fills the answer are not loaded
  // a negative limit is no limit for SQLite
  for (const row of s.selectEntries.iterate(docId, after, Math.max(limit, 0))) {
    const { idx, client, seq, bytes } = row as EntryRow
    entries.push({ index: idx, client, seq, bytes })
    size += bytes.length
    if (size >= maxBytes) break
  }
  return entries
}

function headInfoOf(row: DocRow): StateSyncLogHeadInfo {
  return {
    headVersion: row.head_version,
    root: row.root,
    codecId: row.codec_id,
    version: row.version,
    through: row.through,
    lastIndex: row.last_index,
    requiredVersion: row.required_version,
  }
}

function headOf(row: DocRow): StateSyncLogStorageHead {
  return { ...headInfoOf(row), incarnation: row.incarnation }
}

function storedOf(row: DocRow): StoredDoc {
  return { ...headOf(row), sweptIndex: row.swept_index }
}

/** The generation the storage holds, if any. Within a transaction. */
function storedGeneration(s: Statements): string | undefined {
  return (s.selectGeneration.get() as { generation: string } | undefined)?.generation
}

/** What the document remembers of a session, if it does. */
function writerOf(s: Statements, docId: string, client: string): StateSyncLogReceipt | undefined {
  const writer = s.selectWriter.get(docId, client) as WriterRow | undefined
  return writer === undefined ? undefined : { seq: writer.seq, index: writer.idx }
}
