import type {
  StateSyncLogLocalPersistence,
  StateSyncLogLocalRecord,
  StateSyncLogLocalWrite,
  StateSyncLogLocalWriteRequest,
} from "../doc/StateSyncLogLocalPersistence"

export type StateSyncLogIndexedDbLocalPersistenceOptions = {
  /** Default "state-sync-log". One database holds every document. */
  databaseName?: string
  /** For tests and non-window environments. Default `globalThis.indexedDB`. */
  indexedDB?: IDBFactory
  /** For tests and non-window environments. Default `globalThis.IDBKeyRange`. */
  IDBKeyRange?: typeof IDBKeyRange
}

const DATABASE_VERSION = 3
/** How long an open waits for a tab on an earlier layout to let go of the database. */
const BLOCKED_GRACE_MS = 3000

/** [docId, key] -> bytes. */
const RECORDS = "records"

/**
 * Keeps the local data of the documents in one IndexedDB database. Every record is keyed by
 * docId first, and each `write` is one transaction.
 */
export class StateSyncLogIndexedDbLocalPersistence implements StateSyncLogLocalPersistence {
  private readonly databaseName: string
  private readonly factory: IDBFactory | undefined
  private readonly keyRange: typeof IDBKeyRange | undefined
  private opening: Promise<IDBDatabase> | null = null

  constructor(options: StateSyncLogIndexedDbLocalPersistenceOptions = {}) {
    this.databaseName = options.databaseName ?? "state-sync-log"
    this.factory = options.indexedDB
    this.keyRange = options.IDBKeyRange
  }

  async load(docId: string): Promise<StateSyncLogLocalRecord[]> {
    let result: StateSyncLogLocalRecord[] = []
    await this.transaction("readonly", (records, fail) => {
      this.readDocRecords(records, docId, fail, (loaded) => {
        result = loaded
      })
    })
    return result
  }

  async write(docId: string, request: StateSyncLogLocalWriteRequest): Promise<void> {
    await this.transaction("readwrite", (records, fail) => {
      const apply = (plan: () => StateSyncLogLocalWrite[]) => {
        try {
          for (const write of plan()) {
            if (write.kind === "put") {
              records.put(compact(write.bytes), [docId, write.key])
            } else {
              records.delete([docId, write.key])
            }
          }
        } catch (error) {
          fail(error)
        }
      }

      if (request.read === "nothing") {
        apply(request.plan)
        return
      }
      if (request.read === "keys") {
        const keysRequest = records.getAllKeys(this.docRange(docId))
        keysRequest.onsuccess = () => {
          const keys = keysRequest.result.map((key) => (key as [string, string])[1])
          apply(() => request.plan(keys))
        }
        return
      }
      this.readDocRecords(records, docId, fail, (loaded) => apply(() => request.plan(loaded)))
    })
  }

  /**
   * Deletes the local copy of the document, for an application that wants it gone. Not part of
   * `StateSyncLogLocalPersistence`: no document calls it.
   */
  async clear(docId: string): Promise<void> {
    await this.transaction("readwrite", (records) => {
      records.delete(this.docRange(docId))
    })
  }

  /** Closes the database handle, if open. The next call opens it again. */
  close(): void {
    const opening = this.opening
    this.opening = null
    opening?.then(
      (db) => db.close(),
      () => {}
    )
  }

  private readDocRecords(
    records: IDBObjectStore,
    docId: string,
    fail: (error: unknown) => void,
    onLoaded: (loaded: StateSyncLogLocalRecord[]) => void
  ): void {
    const range = this.docRange(docId)
    const keysRequest = records.getAllKeys(range)
    // the requests of a transaction are answered in the order they were made
    const valuesRequest = records.getAll(range)
    valuesRequest.onsuccess = () => {
      try {
        const values: Uint8Array[] = valuesRequest.result
        const loaded = keysRequest.result.map((key, i) => ({
          key: (key as [string, string])[1],
          bytes: toBytes(values[i]),
        }))
        onLoaded(loaded)
      } catch (error) {
        fail(error)
      }
    }
  }

  /** Every compound key that starts with docId: an array sorts after any other kind of key. */
  private docRange(docId: string): IDBKeyRange {
    const KeyRange = this.keyRange ?? globalThis.IDBKeyRange
    if (!KeyRange) throw new Error("IDBKeyRange is not available")
    return KeyRange.bound([docId], [docId, []])
  }

  private open(): Promise<IDBDatabase> {
    if (this.opening) return this.opening

    const opening: Promise<IDBDatabase> = new Promise<IDBDatabase>((resolve, reject) => {
      const factory = this.factory ?? globalThis.indexedDB
      if (!factory) throw new Error("IndexedDB is not available")

      const request = factory.open(this.databaseName, DATABASE_VERSION)
      request.onupgradeneeded = () => {
        const db = request.result
        for (const name of Array.from(db.objectStoreNames)) db.deleteObjectStore(name)
        db.createObjectStore(RECORDS)
      }
      let blocked: ReturnType<typeof setTimeout> | undefined
      let gaveUp = false
      request.onblocked = () => {
        blocked ??= setTimeout(() => {
          gaveUp = true
          reject(new Error("the database is held open by another tab on an older version"))
        }, BLOCKED_GRACE_MS)
      }
      request.onsuccess = () => {
        clearTimeout(blocked)
        const db = request.result
        if (gaveUp) {
          db.close()
          return
        }
        const forget = () => {
          if (this.opening === opening) this.opening = null
        }
        db.onversionchange = () => {
          forget()
          db.close()
        }
        db.onclose = forget
        resolve(db)
      }
      request.onerror = () => {
        clearTimeout(blocked)
        reject(request.error ?? new Error("could not open the database"))
      }
    })
    opening.catch(() => {
      if (this.opening === opening) this.opening = null
    })

    this.opening = opening
    return opening
  }

  /**
   * Runs `body` in one transaction and resolves when it completes. If `body` throws or calls
   * `fail`, the transaction is aborted and the promise rejects with that error.
   */
  private async transaction(
    mode: IDBTransactionMode,
    body: (records: IDBObjectStore, fail: (error: unknown) => void) => void
  ): Promise<void> {
    const db = await this.open()
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(RECORDS, mode)
      let failure: { error: unknown } | undefined

      const fail = (error: unknown) => {
        if (failure) return
        failure = { error }
        try {
          tx.abort()
        } catch {
          // already finished
        }
      }

      tx.oncomplete = () => {
        if (failure) reject(failure.error)
        else resolve()
      }
      tx.onabort = () => {
        reject(failure ? failure.error : (tx.error ?? new Error("the transaction was aborted")))
      }
      tx.onerror = () => {
        reject(failure ? failure.error : (tx.error ?? new Error("the transaction failed")))
      }

      try {
        body(tx.objectStore(RECORDS), fail)
      } catch (error) {
        fail(error)
      }
    })
  }
}

/** A structured clone copies the whole buffer of a view, so store only the viewed bytes. */
function compact(bytes: Uint8Array): Uint8Array {
  return bytes.byteLength === bytes.buffer.byteLength ? bytes : bytes.slice()
}

function toBytes(stored: Uint8Array): Uint8Array {
  return new Uint8Array(stored.buffer, stored.byteOffset, stored.byteLength)
}
