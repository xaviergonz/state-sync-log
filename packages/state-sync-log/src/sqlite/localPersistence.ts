import type {
  StateSyncLogLocalPersistence,
  StateSyncLogLocalRecord,
  StateSyncLogLocalWrite,
  StateSyncLogLocalWriteRequest,
} from "../doc/StateSyncLogLocalPersistence"
import { SqliteDatabase, type SqliteDatabaseOptions } from "./sqliteDatabase"

export type StateSyncLogSqliteLocalPersistenceOptions = SqliteDatabaseOptions

const SCHEMA = `
CREATE TABLE IF NOT EXISTS state_sync_local_records (
  doc_id TEXT NOT NULL,
  key TEXT NOT NULL,
  bytes BLOB NOT NULL,
  PRIMARY KEY (doc_id, key)
);
`

const STATEMENTS = {
  selectAll: "SELECT key, bytes FROM state_sync_local_records WHERE doc_id = ?",
  selectKeys: "SELECT key FROM state_sync_local_records WHERE doc_id = ?",
  put: "INSERT OR REPLACE INTO state_sync_local_records (doc_id, key, bytes) VALUES (?, ?, ?)",
  delete: "DELETE FROM state_sync_local_records WHERE doc_id = ? AND key = ?",
  deleteAll: "DELETE FROM state_sync_local_records WHERE doc_id = ?",
} as const

/**
 * Keeps the local data of the documents in one SQLite database, through the `node:sqlite` module
 * of Node. Each `write` is one transaction, so several processes can share a file.
 */
export class StateSyncLogSqliteLocalPersistence implements StateSyncLogLocalPersistence {
  private readonly database: SqliteDatabase<typeof STATEMENTS>

  constructor(options: StateSyncLogSqliteLocalPersistenceOptions) {
    this.database = new SqliteDatabase(options, SCHEMA, STATEMENTS)
  }

  async load(docId: string): Promise<StateSyncLogLocalRecord[]> {
    return this.database.read((s) =>
      (s.selectAll.all(docId) as StateSyncLogLocalRecord[]).map(({ key, bytes }) => ({
        key,
        bytes,
      }))
    )
  }

  async write(docId: string, request: StateSyncLogLocalWriteRequest): Promise<void> {
    this.database.write((s) => {
      let writes: StateSyncLogLocalWrite[]
      if (request.read === "keys") {
        writes = request.plan((s.selectKeys.all(docId) as { key: string }[]).map(({ key }) => key))
      } else if (request.read === "records") {
        writes = request.plan(
          (s.selectAll.all(docId) as StateSyncLogLocalRecord[]).map(({ key, bytes }) => ({
            key,
            bytes,
          }))
        )
      } else {
        writes = request.plan()
      }
      for (const write of writes) {
        if (write.kind === "put") {
          s.put.run(docId, write.key, write.bytes)
        } else {
          s.delete.run(docId, write.key)
        }
      }
    })
  }

  /**
   * Deletes the local copy of the document, for an application that wants it gone. Not part of
   * `StateSyncLogLocalPersistence`: no document calls it.
   */
  async clear(docId: string): Promise<void> {
    this.database.write((s) => {
      s.deleteAll.run(docId)
    })
  }

  /**
   * Closes the database if this persistence opened it, and calls made afterwards fail. One that
   * was given stays open, and usable: closing it is up to whoever opened it.
   */
  close(): void {
    this.database.close()
  }
}
