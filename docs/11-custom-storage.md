# 11. Your own storage

[Index](./README.md) · Previous: [Errors](./10-errors.md) · Next: [Undo and redo](./12-undo.md)

## Overview

There are two storage interfaces, one on each side. Both store bytes and understand nothing:

| Interface | Side | Holds | Provided |
| --- | --- | --- | --- |
| `StateSyncLogStoreStorage` | Server | The log, the writers, the head and the blobs of every document | Memory, SQLite |
| `StateSyncLogLocalPersistence` | Client | One device's copy of a document, and its outbox | IndexedDB, SQLite |

The logic stays in the library on both sides: the store decides order, times and expiry, and
the document decides what to write and when. An adapter only has to be atomic.

<a id="store-storage"></a>

## Store storage

### `StateSyncLogStoreStorage`

What to implement to keep documents in another database (Postgres, DynamoDB, S3 for the
blobs...).

```ts
interface StateSyncLogStoreStorage {
  /**
   * Creates the document with its blobs, which are permanent, in one atomic step. Fails with
   * "alreadyExists", or with "missingBlob" if `root` is not among `blobs`.
   */
  createDoc(docId: string, args: StateSyncLogStorageCreateDocArgs): Promise<void>
  /**
   * The head as it is kept, field by field, with `lastIndex`, `requiredVersion` and the
   * incarnation of the document.
   */
  getHead(docId: string): Promise<StateSyncLogStorageHead | null>

  /**
   * Appends the transactions `firstSeq`, `firstSeq + 1`... of the session `client` that the
   * log does not have, in one atomic step:
   *
   * - The document remembers that session, with `seq` as its last one. If `firstSeq` is more
   *   than `seq + 1`, nothing is written (out of sequence). Otherwise the first
   *   `seq + 1 - firstSeq` entries are skipped (the log has them) and the rest appended.
   * - It does not remember it. If `baseIndex` is lower than `sweptIndex`, nothing is written
   *   (expired). Otherwise all of them are appended.
   *
   * The ones appended get consecutive indexes, all or none, and the writer is then remembered
   * with the seq and the index of the last one, written at `now`. With none to append nothing changes.
   * Every case answers with the entries appended, the receipt of the session after the call
   * (null if the document does not remember it), `sweptIndex` and the head version.
   *
   * Fails with "versionRequired" if `version` is lower than the one the document requires (the
   * error says which one that is, `requiredVersion`), with "unavailable" if it is higher or
   * if the document requires a version higher than the `version` of its head (it is being
   * upgraded), and with "historyMismatch" if `generation` is not the one of the storage or
   * `incarnation` the one of the document.
   */
  append(docId: string, args: StateSyncLogStorageAppendArgs): Promise<StateSyncLogStorageAppendResult>

  /**
   * Sets the version the document requires, also to a lower one, and resolves with whether
   * it was another one and with the incarnation of the document, read in the same step. Never
   * lower than the `version` of the head: fails with "invalidValue". Raising it as clients open
   * the document is `sync`'s to do.
   */
  setRequiredVersion(
    docId: string,
    version: number
  ): Promise<{ changed: boolean; incarnation: string }>

  /**
   * What a client needs to catch up, in one atomic step.
   *
   * With `write`, raises the version the document requires to `version` if that one is higher:
   * `raised` says whether it did. If the document requires a higher one afterwards, nothing
   * else is read and `log` is null. A `version` of null reads whatever version the document
   * requires, without `write`: nothing is raised, and `log` is there.
   *
   * Otherwise `log` has the last index of the log and a gapless run of entries from
   * `entriesAfter + 1` (`limit` is 1 at least). The run ends at the entry with which its bytes
   * reach `maxBytes` (so it has one entry at least), or has `limit` entries if the log has that
   * many. A reader knows where the log ends from its last index, not from the length of a run.
   * `at` is where the client is. It counts only if it is of the incarnation of the document:
   * otherwise, or if it is null, the client is answered from the head. `entriesAfter` is
   * `at.after` if `at` counts and the head covers no more than `at.after`, and the index the
   * head covers through otherwise. `head` is there unless it is the one the client has: when
   * `at` does not count, its version is not `at.headVersion`, or the run is not from
   * `at.after`. `receipts` has what the document remembers of each session of `clients` (null
   * for one it does not), and `sweptIndex` is the one of the document. `incarnation` is the
   * one of the document, read in the same step.
   *
   * `at` of another incarnation raises nothing. With `expected`, the sync is for that
   * incarnation (null: for no document): under another one it fails with "historyMismatch",
   * before anything is read or raised.
   */
  sync(docId: string, args: StateSyncLogStorageSyncArgs): Promise<StateSyncLogStorageSyncResult>

  /**
   * If `expectedHeadVersion` is the current one: replaces the head, deletes the entries up to
   * `through`, makes the blobs in `keep` permanent and leaves those in `drop` expiring at
   * `dropAt`. It also forgets the writers last written before `forgetWritersBefore`, and
   * leaves `sweptIndex` at the highest index among them if that is more than it was. With
   * `forgetWritersBefore` null (a store whose window is `Infinity`) it forgets none.
   *
   * The new head has the `root`, the `through` and the `version` of the call, and a
   * `headVersion` one more than the one before. While the document requires a version higher
   * than the `version` of its head, a commit is taken only if `through` is the last index of the log: any other
   * resolves with `ok: false` and the head there is.
   *
   * Fails with "missingBlob" if a key in `keep` is missing or if `root` is not a permanent
   * blob once `keep` is applied, with "versionRequired" if `version` is lower than the one
   * the document requires, with "unavailable" if it is higher, and with "historyMismatch" if
   * `generation` is not the one of the storage, or if `incarnation` is not the one of the
   * document.
   */
  commit(docId: string, args: StateSyncLogStorageCommitArgs): Promise<StateSyncLogCommitResult>

  /** Deletes the document, its log, its writers and its blobs. Resolves with its incarnation. */
  deleteDoc(docId: string): Promise<{ incarnation: string }>

  /**
   * In one atomic step, gives the document the incarnation `incarnation`, and deletes the blobs
   * of the document that are not permanent: what went up for the one it had, and no head keeps.
   */
  resetIncarnation(docId: string, incarnation: string): Promise<void>

  /**
   * All of them in one atomic step. Never overwrites: of a blob that exists and is not
   * permanent, only the expiry is renewed. Fails with "historyMismatch", and puts nothing, if
   * `generation` is not the one of the storage or `incarnation` the one of the document.
   */
  putBlobs(docId: string, args: StateSyncLogStoragePutBlobsArgs): Promise<void>
  /**
   * In one atomic step: of the blobs under `keys` that exist and are not permanent, the expiry
   * becomes `expiresAt`. Resolves with the keys that have no blob, in their order. Fails as
   * `putBlobs` does for its `generation` and its `incarnation`.
   */
  touchBlobs(docId: string, args: StateSyncLogStorageTouchBlobsArgs): Promise<StateSyncLogBlobKey[]>
  /** A document that does not exist has no blobs. */
  getBlob(docId: string, key: StateSyncLogBlobKey): Promise<Uint8Array | null>
  /** Deletes the blobs whose expiry is not after `now`, of every document. */
  deleteExpiredBlobs(now: number): Promise<void>

  /**
   * The generation of the store: one id for the whole storage, not per document. Stores
   * `candidate` if there is none, or if `replace` is set, and resolves with the one stored.
   * Atomic: two servers that ask at once over an empty storage get the same id.
   */
  generation(args: { candidate: string; replace: boolean }): Promise<string>
}

type StateSyncLogStorageCreateDocArgs = {
  root: StateSyncLogBlobKey // the chunk the initial state hangs from: one of `blobs`
  codecId: string // kept as it is for the life of the document
  version: number // the version of the code that creates it, which it also requires
  incarnation: string // an id the document never had, nor any document of that id
  blobs: readonly StateSyncLogBlob[] // the chunks of the initial state
}

type StateSyncLogStorageHead = StateSyncLogHeadInfo & { incarnation: string }

type StateSyncLogStorageSyncArgs = {
  version: number | null
  write: boolean
  at: { incarnation: string; headVersion: number; after: number } | null
  expected?: string | null
  limit: number
  maxBytes: number
  clients: string[]
}

type StateSyncLogStorageSyncResult = {
  incarnation: string
  requiredVersion: number
  raised: boolean
  log: {
    lastIndex: number
    head: StateSyncLogHeadInfo | null
    entriesAfter: number
    entries: StateSyncLogEntry[]
    receipts: (StateSyncLogReceipt | null)[]
    sweptIndex: number
  } | null
}

type StateSyncLogStorageAppendArgs = StateSyncLogAppendArgs & { now: number }

// `entries` are the ones it appended (maybe none), and the rest what the document has of the
// session afterwards (`receipt`: null if nothing), its `sweptIndex` and its head version
type StateSyncLogStorageAppendResult = StateSyncLogAppendResult & { entries: StateSyncLogEntry[] }

type StateSyncLogStorageCommitArgs = StateSyncLogCommitArgs & {
  dropAt: number
  // null: forget no writer (a store whose offlineWindowMs is Infinity)
  forgetWritersBefore: number | null
}

type StateSyncLogStoragePutBlobsArgs = StateSyncLogPutBlobsArgs & { expiresAt: number }

type StateSyncLogStorageTouchBlobsArgs = StateSyncLogTouchBlobsArgs & { expiresAt: number }
```

Each call takes a `StateSyncLogStorage<Call>Args` and, where it answers more than the head or
the keys, resolves with a `StateSyncLogStorage<Call>Result`. `StateSyncLogAppendArgs`,
`StateSyncLogCommitArgs`, `StateSyncLogPutBlobsArgs`, `StateSyncLogTouchBlobsArgs`,
`StateSyncLogEntry` and
`StateSyncLogReceipt` are the ones of
[the connection contract](./08-connections-and-transports.md#the-connection-contract).

**The head.** A document keeps its head as fields, not as bytes:

| Kept | What it is |
| --- | --- |
| `headVersion` | Which head it is (1 at `createDoc`, one more with each commit) |
| `root` | The key of the blob its state hangs from. Always a permanent blob |
| `codecId` | Given at `createDoc`, never changed |
| `version` | The version of the code that made the head: the `version` of `createDoc`, then the `version` of each commit |
| `through` | The index the head covers the log up to |
| `requiredVersion` | The version a write has to say. The `version` of `createDoc` at first; raised by a `sync` with `write`, set by `setRequiredVersion`. Never below the `version` of the head |
| `incarnation` | An id of the document, not of the head: given at `createDoc`, replaced by `resetIncarnation`, never changed otherwise. A write says the one it is for |

The storage compares the two versions and nothing else: while `requiredVersion` is above
the `version` of the head, it appends nothing and takes only a commit through the last index.

**The writers.** Next to its log, a document keeps one row for each session that wrote, and
one number:

| Kept | What it is |
| --- | --- |
| Writer row, by `client` | `seq`: the number of the last transaction of that session in the log. `index`: where that entry is. `time`: the `now` of the append that wrote it |
| `sweptIndex` | The highest `index` among the rows a commit has forgotten. 0 in a new document |

`append` reads and writes the row of its session, `sync` reads the rows it is asked about,
`commit` forgets the old ones, and `deleteDoc` deletes them with the document. They outlive
the entries a commit deletes: a row is the proof that a transaction is in the document after
its entry is gone. A store whose `offlineWindowMs` is `Infinity` gives `commit` a
`forgetWritersBefore` of `null`: it forgets no row, and `sweptIndex` does not move, so the rows
of every session that ever wrote stay.

The contract:

- **Every call is atomic for its document.** `append` reads the writer row, gives consecutive
  indexes to all the entries it appends or to none, and writes the row, in one step: two
  calls with the same transactions append them once. `commit` is a compare-and-swap on the
  version of the head, and forgets the writers in the same step. The checks of `version`
  against the required one, and of the required one against the `version` of the head, are part
  of it too, so that nothing written by older code lands after the version went up, and
  nothing at all lands behind the commit that upgrades the document.
- **The generation and the incarnation are checked in the transaction that writes.**
  `append`, `commit`, `putBlobs` and `touchBlobs` say the generation and the incarnation they
  are for, and fail with `"historyMismatch"` and write nothing if they are not the ones the
  storage holds, read in that same transaction. The error says the ones it holds (`history`:
  the generation, and the incarnation of the document, null for none), so that the client ends
  at once instead of waiting to read. Checked before it, a write for the history
  before a restore could land in the one after, and the chunks a client uploads for a document
  that was deleted could land in the one created again under its id.
- **So is the incarnation a `sync` is for.** A `sync` with `expected` looks at the incarnation
  in the step that reads, before it raises the required version. The protocol server syncs
  through what `access` decided for one document: checked apart, a sync could answer for, or
  raise the version of, the document created again under its id. A `getBlob` needs no such
  step: a blob is the one its key asks for, and the protocol server reads the incarnation (`getHead`) once the
  blobs are read to tell whether they were of the document it serves.
- **A reset incarnation leaves nothing of the one before that no head keeps.**
  `resetIncarnation` deletes the blobs of the document that are not permanent in the step
  that changes the id: chunks that went up for the old incarnation are not kept by a commit of
  the new one.
- **An append that writes nothing is answered.** It resolves, with no entries. Only
  `"notFound"`, `"versionRequired"`, `"historyMismatch"`, `"missingBlob"`, `"invalidValue"` and
  `"unavailable"` are thrown.
- **Calls on a document that does not exist fail with `"notFound"`**, except `getHead` (which
  returns `null`), `getBlob` and `deleteExpiredBlobs`. Blobs go up for a document that exists:
  the ones of its first state go in with `createDoc`. A database whose transactions are too
  small for all of them (DynamoDB takes 100 items, or 4 MB, in one) writes them in stages
  inside its own `createDoc`: first each batch with an expiry, as `putBlobs` would, then the
  document in one transaction that makes them permanent. A `createDoc` that fails half way
  leaves blobs that expire, and no document.
- **An `append` that fails with anything but a refusal may have been written.** A database
  whose answer is lost does that. The store takes it so for any error that is not a
  `StateSyncLogError` with a code other than `"unavailable"`: it tells the connections of the
  document to read, at the first such failure, and once more when a read is answered again if
  others failed meanwhile. The same goes for a `commit`, a `deleteDoc`, a `setRequiredVersion`
  and a `sync` that writes. So throw `"notFound"` or `"versionRequired"` only when nothing was
  written.
- **An error of the database can be thrown as it is.** A connection of the store gives its
  caller anything that is not a `StateSyncLogError` as `"unavailable"`, with what the storage
  threw as its `cause`: the client retries, and the server can log why.
- **Times come from the store** (`now`), never from the storage's own clock.
- **`append` resolves with the entries it appended**, which may be fewer than it was given, or
  none, each with the bytes it was given (the same objects and not copies of them), the
  `client` of the call and its `seq`. It is how the protocol server knows the entries a client has just sent,
  so as not to send them back to it: with copies everything works, and those bytes travel
  twice.
- **Bytes are never written to once they are handed over**, in either direction. A storage
  may keep the buffer it is given without copying it, and may return the one it holds: the
  store, the transports and the documents only read them. Code that calls a connection or a
  storage directly keeps to the same rule: a buffer passed to `append` or `putBlobs` is not
  used again for something else.
- **Forgetting writers costs what it forgets.** Give the rows an index on `time`, so that a
  commit does not read every writer of the document.
- **The sweep is of the whole storage.** `deleteExpiredBlobs` takes no document: the store
  calls it after each commit, and from a timer when the blobs it was given are due to expire
  ([`store.dispose`](./07-server.md#storedispose-void)). Give it an index on the expiry, so
  that it costs what expires and not what there is.
- **The generation lives with the data.** It is in what a backup copies, and it is the same
  for every server over the storage. In SQL: a table of one row, `INSERT ... ON CONFLICT DO
  NOTHING` (or an upsert with `replace`) and a `SELECT`, in one transaction.

```ts
class PostgresStoreStorage implements StateSyncLogStoreStorage {
  async append(
    docId: string,
    { generation, incarnation, client, firstSeq, baseIndex, entries, now }: StateSyncLogStorageAppendArgs
  ): Promise<StateSyncLogStorageAppendResult> {
    return this.transaction(async (sql) => {
      const [store] = await sql`SELECT generation FROM store`
      const [doc] = await sql`
        SELECT last_index, head_version, swept_index, incarnation
        FROM docs WHERE id = ${docId} FOR UPDATE`
      // the refusal says the history the storage is on
      const history = { generation: store.generation, incarnation: doc?.incarnation ?? null }
      if (store.generation !== generation) {
        throw new StateSyncLogError("historyMismatch", undefined, { history })
      }
      if (!doc) {
        throw new StateSyncLogError("notFound")
      }
      if (doc.incarnation !== incarnation) {
        throw new StateSyncLogError("historyMismatch", undefined, { history })
      }
      // ... "versionRequired" if the document requires a higher version, "unavailable" if it
      // requires a lower one, or one higher than the `version` of its head
      const headVersion = doc.head_version
      const sweptIndex = doc.swept_index
      const [writer] = await sql`
        SELECT seq, index FROM writers WHERE doc_id = ${docId} AND client = ${client}`

      let skip = 0
      if (writer) {
        skip = writer.seq + 1 - firstSeq
        if (firstSeq > writer.seq + 1 || skip >= entries.length) {
          // one before them is missing, or the log has them all: nothing changes
          return { entries: [], receipt: writer, sweptIndex, headVersion }
        }
      } else if (baseIndex < sweptIndex) {
        // it cannot tell whether it has them
        return { entries: [], receipt: null, sweptIndex, headVersion }
      }

      const appended = entries.slice(skip).map((bytes, i) => ({
        index: doc.last_index + 1 + i,
        client,
        seq: firstSeq + skip + i,
        bytes,
      }))
      const last = appended[appended.length - 1]
      const receipt = { seq: last.seq, index: last.index }
      // insert `appended`, update last_index, and upsert the writer row with `receipt` and
      // `time: now` ...
      return { entries: appended, receipt, sweptIndex, headVersion }
    })
  }
  // ...
}

const store = new StateSyncLogStore({ storage: new PostgresStoreStorage(pool) })
```

### Testing a storage

The provided storages (memory, and SQLite in memory and on a file) pass one suite,
[storeStorageContract.ts](../packages/state-sync-log/test/storeStorageContract.ts). Run yours
through it:

```ts
import { describeStoreStorage } from "./storeStorageContract"

describeStoreStorage("postgres", async () => {
  const storage = new PostgresStoreStorage(testPool)
  return {
    storage,
    reopen: async () => new PostgresStoreStorage(testPool), // optional: tests that data survives
    cleanup: async () => truncateAll(testPool),
  }
})
```

### What a storage does not solve

The pushes. The store pushes new entries to the connections **of its own process**. With
several server processes over one database, each process must also learn about the entries the
others appended (a `LISTEN/NOTIFY`, a pub/sub channel). That part is not included.

<a id="local-persistence"></a>

## Local persistence

### `StateSyncLogLocalPersistence`

What to implement to keep the local copy somewhere else (SQLite in a mobile app, the storage of
a browser extension...). It is a store of bytes under a key, per document: what the keys and the
bytes mean (the state, the log entries, the outbox) is the library's business, and it can change
without touching an adapter. Any key-value store with transactions will do: the keys need no
order.

```ts
interface StateSyncLogLocalPersistence {
  /** Every record of the document, in any order, each with the bytes it was stored with. */
  load(docId: string): Promise<StateSyncLogLocalRecord[]>
  /**
   * One transaction, all or nothing: reads what `request.read` says, calls `request.plan`
   * with it and applies the writes it returns, in order. `plan` is given, in any order, every
   * record of the document with "records", the key of every record with "keys", and nothing
   * with "nothing".
   */
  write(docId: string, request: StateSyncLogLocalWriteRequest): Promise<void>
}

type StateSyncLogLocalWriteRequest =
  | { read: "nothing"; plan: () => StateSyncLogLocalWrite[] }
  | { read: "keys"; plan: (keys: string[]) => StateSyncLogLocalWrite[] }
  | { read: "records"; plan: (records: StateSyncLogLocalRecord[]) => StateSyncLogLocalWrite[] }

type StateSyncLogLocalRecord = { key: string; bytes: Uint8Array }

type StateSyncLogLocalWrite =
  /** Stores the record, in place of the one under that key if there is one. */
  | { kind: "put"; key: string; bytes: Uint8Array }
  /** Deletes the record under that key, if there is one. */
  | { kind: "delete"; key: string }
```

The contract:

- **A `write` is atomic: all of its writes are stored, or none is.** Also when `plan` throws,
  when the quota runs out half way, and when the tab or the process ends in the middle. If it
  cannot store them all it rejects and leaves the storage as it was; the document repeats a
  `write` that failed. This is what a transaction of IndexedDB or SQLite gives. A storage without
  transactions (`localStorage` key by key, one file per record, a remote key-value service) is
  not enough as it is: the state is kept as many records that only make sense together, and half
  a batch is a copy that cannot be opened.
- **What is stored is what comes back.** `load` returns each record with exactly the bytes it was
  given, and only records that a finished `write` stored. The document does not check it: the
  records carry no checksum, and the storage is trusted as the memory of the process is. An
  adapter that returns other bytes may make the document show a wrong state.
- **What `plan` is given is read in the transaction that writes.** Two tabs share the storage,
  and what one writes depends on what the other left: with the keys read beforehand, each could
  delete a piece the other counts on, and with the records read beforehand, an edit another tab
  stored in between would be deleted without anybody having seen it. `plan` is synchronous so
  that it fits in a transaction of IndexedDB. Most writes ask for "nothing"; "keys" is for the
  cleanup after a snapshot, and "records" for the rare cleanup after a deleted document or a
  restored backup, so the cheap read is worth having.
- **Keys are short ASCII strings**, different in upper and lower case.
- **`load` gives its own copy of the bytes**, and `write` keeps a copy of the ones it is given.
- **The document never calls `write` while another `write` of its own is in flight.**

A complete adapter in memory, which is also a good start for a real one:

```ts
class MemoryLocalPersistence implements StateSyncLogLocalPersistence {
  private readonly docs = new Map<string, Map<string, Uint8Array>>()

  async load(docId: string) {
    return [...(this.docs.get(docId) ?? [])].map(([key, bytes]) => ({ key, bytes: bytes.slice() }))
  }

  async write(docId: string, request: StateSyncLogLocalWriteRequest) {
    // a copy that replaces the stored one at the end: all or nothing
    const records = new Map(this.docs.get(docId))
    let writes: StateSyncLogLocalWrite[]
    if (request.read === "keys") {
      writes = request.plan([...records.keys()])
    } else if (request.read === "records") {
      writes = request.plan([...records].map(([key, bytes]) => ({ key, bytes: bytes.slice() })))
    } else {
      writes = request.plan()
    }
    for (const write of writes) {
      if (write.kind === "put") {
        records.set(write.key, write.bytes.slice())
      } else {
        records.delete(write.key)
      }
    }
    this.docs.set(docId, records)
  }
}
```

In SQLite it is one table, `(doc_id, key, bytes)` with the first two as primary key, and each
write is one statement: see `StateSyncLogSqliteLocalPersistence`.

The interface is only what a document calls. The two persistences of the library also have
`clear(docId)`, which deletes the local copy of a document, and `close()`, which lets go of the
database: they are for the application, which holds the concrete class, and an adapter of your
own needs neither.

What the document does with it, so the adapter does not have to:

- **It writes little.** A snapshot goes in chunks, and only the chunks that changed are written:
  on a board of 3000 cards (1.3 MB), editing one rewrites about 30 KB.
- **It does not count on what it has not checked.** A copy written by other code, one it could
  not read, or one a failed write may have left half done is written whole the next time, so a
  missing piece does not stay missing.
- **It keeps what belongs together apart.** The keys carry the generation of the store and the
  incarnation of the document, and the ones of a head its number too, so a tab that was
  offline while a backup was restored, or while the document was deleted and created again
  under its id, does not mix its records with the ones of the document there is now. The tabs of a device share
  the copy: none owns it.
- **It batches.** Edits return before they are on disk; `doc.whenPersisted()` waits for them.
- **It survives a failing disk**: it goes on in memory, reports `{ kind: "persistence" }` through
  `subscribeFault`, and retries with a growing wait.
