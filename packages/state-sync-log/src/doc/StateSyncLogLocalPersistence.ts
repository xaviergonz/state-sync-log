/**
 * Optional storage for a document's state and outbox between runs: records of bytes under a
 * key, per document. What the keys and the bytes mean is the library's business. The adapter
 * needs no order among the keys, which are short ASCII strings.
 *
 * The document relies on two things and checks neither. A `write` is atomic: what it reads and
 * what it writes are one step, and all of its writes are stored or none is, also if the process
 * ends in the middle. And `load` returns each record
 * with exactly the bytes it was stored with. An adapter that stores half a batch, or returns
 * other bytes, gives a local copy that cannot be opened, or a wrong state.
 */
export interface StateSyncLogLocalPersistence {
  /** Every record of the document, in any order, each with the bytes it was stored with. */
  load(docId: string): Promise<StateSyncLogLocalRecord[]>
  /**
   * One transaction, all or nothing: reads what `request.read` says, calls `request.plan` with
   * it and applies the writes it returns, in order. `plan` is given, in any order, every record
   * of the document with "records", the key of every record with "keys", and nothing with
   * "nothing". `plan` is synchronous and may throw, which leaves the storage as it was. It must
   * reject, and leave the storage as it was, if it cannot store every write: a storage that
   * cannot do that (no transactions, one file per record) is not enough.
   *
   * What `plan` is given must be read in the same transaction that writes: another tab on the
   * same storage may write in between otherwise.
   */
  write(docId: string, request: StateSyncLogLocalWriteRequest): Promise<void>
}

/** What a `write` reads, and the plan that makes its writes of what was read. */
export type StateSyncLogLocalWriteRequest =
  | { read: "nothing"; plan: () => StateSyncLogLocalWrite[] }
  | { read: "keys"; plan: (keys: string[]) => StateSyncLogLocalWrite[] }
  | { read: "records"; plan: (records: StateSyncLogLocalRecord[]) => StateSyncLogLocalWrite[] }

export type StateSyncLogLocalRecord = { key: string; bytes: Uint8Array }

export type StateSyncLogLocalWrite =
  /** Stores the record, in place of the one under that key if there is one. */
  | { kind: "put"; key: string; bytes: Uint8Array }
  /** Deletes the record under that key, if there is one. */
  | { kind: "delete"; key: string }
