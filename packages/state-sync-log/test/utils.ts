import { expect } from "vitest"
import type { StateSyncLogJSONValue } from "../src/contracts/json"
import {
  decodeLocalRecords,
  type LocalData,
  localHeadKey,
  localHistory,
  parseLocalKey,
} from "../src/doc/localRecords"
import { encodeMissingChunks } from "../src/encoding/chunks"
import { type Group, infoOf, type Leaf, merkleRoot } from "../src/encoding/chunkTree"
import { encodeTx, type Tx } from "../src/encoding/codec"
import {
  type StateSyncLogAppendArgs,
  type StateSyncLogConnection,
  StateSyncLogDoc,
  type StateSyncLogDocLoader,
  type StateSyncLogDocOptions,
  StateSyncLogError,
  type StateSyncLogHead,
  type StateSyncLogHeadInfo,
  type StateSyncLogHistory,
  type StateSyncLogLocalPersistence,
  type StateSyncLogLocalRecord,
  type StateSyncLogLocalWrite,
  type StateSyncLogLocalWriteRequest,
  type StateSyncLogPush,
  type StateSyncLogSchema,
  type StateSyncLogStop,
  StateSyncLogStore,
  type StateSyncLogStoreDoc,
  type StateSyncLogSyncResult,
} from "../src/index"
import type { StateSyncLogProtocolServerStore } from "../src/protocol/server"

/**
 * The store a protocol server is given, with each connection it makes to a document of `store`
 * passed through `wrap` first: to watch, hold or change what the server does through it.
 */
export function wrappedStore(
  store: StateSyncLogProtocolServerStore,
  wrap: (
    connection: StateSyncLogConnection,
    docId: string,
    options: { readOnly?: boolean }
  ) => StateSyncLogConnection
): StateSyncLogProtocolServerStore {
  return {
    incarnationOf: (docId) => store.incarnationOf(docId),
    doc: (docId) => ({
      createConnection: (options) =>
        wrap(store.doc(docId).createConnection(options), docId, options),
    }),
  }
}

/** The options of a load, with what a test subscribes to the document while it loads. */
export type LoadOptions<State extends object> = StateSyncLogDocOptions<State> & {
  whileLoading?: (loader: StateSyncLogDocLoader<State>) => void
}

/** `StateSyncLogDoc.loader`, the subscriptions of the test, and the document it loads. */
export function loadDoc<State extends object>({
  whileLoading,
  ...options
}: LoadOptions<State>): Promise<StateSyncLogDoc<State>> {
  const loader = StateSyncLogDoc.loader<State>(options)
  whileLoading?.(loader)
  return loader.load()
}

/** What a backup of the database of a store holds, on the storage in memory: its documents. */
export type StoreBackup = { docs: Map<string, MemoryDoc> }

export function backupOf(store: StateSyncLogStore): StoreBackup {
  return { docs: structuredClone(memoryInternals(store).docs) }
}

/**
 * Restores a backup the way a deployment has to: with the servers stopped (the caller cuts the
 * connections first), the data goes back and the store is given a new generation.
 */
export async function restoreBackup(
  store: StateSyncLogStore,
  backup: StoreBackup,
  options: { reset?: boolean } = {}
): Promise<void> {
  const internals = memoryInternals(store)
  internals.docs.clear()
  // the blobs that expire are the ones put back, not the ones there were
  internals.expiring.clear()
  internals.earliestExpiry = Number.POSITIVE_INFINITY
  for (const docId of backup.docs.keys()) putDocBack(internals, docId, backup)
  if (options.reset !== false) await store.resetGeneration()
}

/**
 * The data of one document goes back, the way a deployment restores a single document: the
 * servers keep running, and the document is given a new incarnation.
 */
export async function restoreDocBackup(
  storeDoc: StateSyncLogStoreDoc,
  backup: StoreBackup
): Promise<void> {
  const { store, docId } = storeDoc as unknown as Internals & { docId: string }
  const internals = memoryInternals(store)
  // the blobs the document had leave the expiry queue; the ones put back that expire are
  // deleted by the new incarnation
  for (const blob of internals.docs.get(docId)?.blobs.values() ?? []) {
    internals.expiring.delete(blob)
  }
  putDocBack(internals, docId, backup)
  await storeDoc.resetIncarnation()
}

/** A copy of the document of the backup goes in, its blobs that expire in the expiry queue. */
function putDocBack(internals: MemoryInternals, docId: string, backup: StoreBackup): void {
  const doc = structuredClone(backup.docs.get(docId)!)
  internals.docs.set(docId, doc)
  for (const blob of doc.blobs.values()) {
    if (blob.expiresAt === null) continue
    internals.expiring.add(blob)
    internals.earliestExpiry = Math.min(internals.earliestExpiry, blob.expiresAt)
  }
}

type MemoryBlob = { expiresAt: number | null }
type MemoryDoc = { blobs: Map<string, MemoryBlob> }

/** The documents and the expiry queue of the storage in memory of a store. */
type MemoryInternals = {
  docs: Map<string, MemoryDoc>
  expiring: Set<MemoryBlob>
  earliestExpiry: number
}

function memoryInternals(store: StateSyncLogStore): MemoryInternals {
  return store.storage as unknown as MemoryInternals
}

/** Lets pending promise chains and the pushes they cause run to completion. */
export async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise<void>((resolve) => setImmediate(resolve))
}

/** A generator of numbers that gives the same ones each run. */
export function seededRandom(seed: number) {
  let state = seed
  return (below: number) => {
    state = (state * 1664525 + 1013904223) >>> 0
    return state % below
  }
}

/** A deep copy through JSON: for expectations, as a state's structuredClone keeps the subtrees it shares. */
export function jsonCopy<T>(value: T): T {
  return JSON.parse(JSON.stringify(value))
}

/**
 * That `value` has the root and the chunks of the same value hashed from nothing: a JSON copy,
 * which no copy origin is known of.
 */
export function expectSameAsFresh(value: StateSyncLogJSONValue): void {
  const copy = jsonCopy(value)
  expect(merkleRoot(value)).toBe(merkleRoot(copy))
  expect(encodeMissingChunks(value, () => false)).toEqual(encodeMissingChunks(copy, () => false))
}

/** The leaf groups of `array`, in order, if it is a wide array. */
export function leafGroupsOf(array: StateSyncLogJSONValue[]): Leaf[] {
  const wide = infoOf(array).wide
  if (wide?.kind !== "group") return []
  const leaves: Leaf[] = []
  const walk = (group: Group) => {
    if (group.kind === "leaf") {
      leaves.push(group)
    } else {
      for (const child of group.children) walk(child)
    }
  }
  walk(wide.group)
  return leaves
}

/** How many levels of groups of groups the wide array `array` has, its top one included. */
export function groupLevels(array: StateSyncLogJSONValue[]): number {
  const wide = infoOf(array).wide
  if (wide?.kind !== "group") return 0
  let depth = 0
  for (let group: Group = wide.group; group.kind === "branch"; group = group.children[0]) depth++
  return depth
}

export function createTestStore(offlineWindowMs?: number): {
  store: StateSyncLogStore
  clock: { now: number }
} {
  const clock = { now: 1_000 }
  return { store: new StateSyncLogStore({ now: () => clock.now, offlineWindowMs }), clock }
}

export type FlakyConnection = StateSyncLogConnection & {
  /** While offline every call fails with "unavailable" and pushes are lost. */
  setOnline(online: boolean): void
  /** The next append reaches the store, but its answer and its push are lost. */
  loseNextAppendAnswer(): void
  /** Gives the listeners a push the store did not send, as a late one would come. */
  push(push: StateSyncLogPush): void
}

/** A connection to a store document through a transport that can be cut. */
export function flakyConnection(storeDoc: StateSyncLogStoreDoc): FlakyConnection {
  const inner = storeDoc.createConnection()
  const listeners = new Set<(push: StateSyncLogPush) => void>()
  let online = true
  let loseAnswer = false
  let droppingPushes = false

  inner.subscribe((push) => {
    if (online && !droppingPushes) for (const listener of [...listeners]) listener(push)
  })

  const guard = <Args extends unknown[], Result>(call: (...args: Args) => Promise<Result>) => {
    return async (...args: Args): Promise<Result> => {
      if (!online) throw new StateSyncLogError("unavailable")
      const result = await call(...args)
      if (!online) throw new StateSyncLogError("unavailable")
      return result
    }
  }

  return {
    docId: inner.docId,
    sync: guard(inner.sync),
    commit: guard(inner.commit),
    putBlobs: guard(inner.putBlobs),
    touchBlobs: guard(inner.touchBlobs),
    getBlobs: guard(inner.getBlobs),
    joinEphemeral: inner.joinEphemeral,
    append: guard(async (entries) => {
      if (!loseAnswer) return inner.append(entries)
      loseAnswer = false
      droppingPushes = true
      try {
        await inner.append(entries)
      } finally {
        droppingPushes = false
      }
      throw new StateSyncLogError("unavailable")
    }),
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    setOnline(value) {
      if (online === value) return
      online = value
      for (const listener of [...listeners]) listener({ kind: value ? "behind" : "disconnected" })
    },
    loseNextAppendAnswer() {
      loseAnswer = true
    },
    push(push) {
      for (const listener of [...listeners]) listener(push)
    },
  }
}

/**
 * `sync`, saying in its answers that the client may only read while `denied()`: the connection
 * contract asks one that refuses writes to say so in its reads.
 */
export function readOnlyWhile(
  sync: StateSyncLogConnection["sync"],
  denied: () => boolean
): StateSyncLogConnection["sync"] {
  return async (args) => {
    const answer = await sync(args)
    return answer.kind === "ok" && denied() ? { ...answer, readOnly: true } : answer
  }
}

/** Local persistence in memory, with the semantics an adapter must have. */
export class MemoryLocalPersistence implements StateSyncLogLocalPersistence {
  /** docId -> key -> bytes. */
  readonly docs = new Map<string, Map<string, Uint8Array>>()
  writes = 0
  failWrites = false
  chunkBytesWritten = 0

  async load(docId: string): Promise<StateSyncLogLocalRecord[]> {
    return [...(this.docs.get(docId) ?? [])].map(([key, bytes]) => ({ key, bytes }))
  }

  /** The keys stored for the document, sorted. */
  keys(docId: string): string[] {
    return [...(this.docs.get(docId)?.keys() ?? [])].sort()
  }

  /** The histories the records of the document are of (`historyOf`). */
  histories(docId: string): string[] {
    const found = new Set<string>()
    for (const key of this.keys(docId)) {
      const parsed = parseLocalKey(key)
      if (parsed !== null && parsed.kind !== "chunk") found.add(parsed.history)
    }
    return [...found]
  }

  /** Adds the record of a head of another history of the document, copied from the one stored. */
  addHeadOfHistory(docId: string, history: string): void {
    const records = this.docs.get(docId) ?? new Map<string, Uint8Array>()
    for (const [key, bytes] of records) {
      const parsed = parseLocalKey(key)
      if (parsed?.kind === "head") {
        records.set(localHeadKey(history, parsed.version), bytes)
        return
      }
    }
    throw new Error("there is no record of the head")
  }

  /** What is stored for the document, as the library reads it. */
  data(docId: string): LocalData | null {
    const records = [...(this.docs.get(docId) ?? [])].map(([key, bytes]) => ({ key, bytes }))
    return decodeLocalRecords(records)
  }

  async write(docId: string, request: StateSyncLogLocalWriteRequest): Promise<void> {
    if (this.failWrites) throw new Error("disk full")
    this.writes++
    const records = new Map(this.docs.get(docId))
    const writes =
      request.read === "keys"
        ? request.plan([...records.keys()])
        : request.read === "records"
          ? request.plan([...records].map(([key, bytes]) => ({ key, bytes })))
          : request.plan()
    for (const write of writes) {
      if (write.kind === "put") {
        records.set(write.key, write.bytes)
        if (write.key.startsWith("c/")) this.chunkBytesWritten += write.bytes.length
      } else {
        records.delete(write.key)
      }
    }
    if (records.size > 0) this.docs.set(docId, records)
    else this.docs.delete(docId)
  }
}

/** The same request, with what its plan writes passed through `change` first. */
export function changePlan(
  request: StateSyncLogLocalWriteRequest,
  change: (writes: StateSyncLogLocalWrite[]) => StateSyncLogLocalWrite[]
): StateSyncLogLocalWriteRequest {
  switch (request.read) {
    case "nothing":
      return { read: "nothing", plan: () => change(request.plan()) }
    case "keys":
      return { read: "keys", plan: (keys) => change(request.plan(keys)) }
    case "records":
      return { read: "records", plan: (records) => change(request.plan(records)) }
  }
}

/** What `assembleChunks` asks through, from a function that gives one chunk. */
export const fetchEach =
  (one: (key: string) => Promise<string | null>) =>
  (keys: string[]): Promise<(string | null)[]> =>
    Promise.all(keys.map(one))

/**
 * The entries of the log after `after`, as the store gives them to a client that is based on
 * the head it has now.
 */
export async function readLog(
  connection: StateSyncLogConnection,
  after: number,
  limit: number,
  version = 1,
  /** The version of the head, for a test that knows it and counts what the store is asked. */
  headVersion?: number
): Promise<Extract<StateSyncLogSyncResult, { kind: "ok" }>> {
  const first = await connection.sync({
    version,
    write: false,
    at: "head",
    clients: [],
    limit: 1,
  })
  if (first.kind === "notFound") throw new StateSyncLogError("notFound")
  const { generation, incarnation } = first
  headVersion ??= (await headOf(connection, version)).headVersion
  const answer = await connection.sync({
    version,
    write: false,
    at: { generation, incarnation, headVersion, after },
    clients: [],
    limit,
  })
  if (answer.kind === "notFound") throw new StateSyncLogError("notFound")
  if (answer.kind !== "ok") throw new StateSyncLogError("versionRequired")
  return answer
}

/** The head of a document as a connection is given it, with what `sync` says along with it. */
export type SeenHead = StateSyncLogHead & { lastIndex: number; readOnly?: boolean }

/** The head as it is now, asked the way a client that has nothing asks: with `sync`. */
export async function headOf(connection: StateSyncLogConnection, version = 1): Promise<SeenHead> {
  const answer = await connection.sync({ version, write: false, at: "head", clients: [], limit: 1 })
  if (answer.kind === "notFound") throw new StateSyncLogError("notFound")
  if (answer.kind !== "ok") {
    throw new StateSyncLogError("versionRequired", undefined, {
      requiredVersion: answer.requiredVersion,
    })
  }
  if (!answer.head) throw new Error("sync from the head gave no head")
  return {
    ...answer.head,
    lastIndex: answer.lastIndex,
    ...(answer.readOnly ? { readOnly: true } : null),
  }
}

/** The head as the storage has it, or null if the document does not exist. */
export async function storedHead(
  storeDoc: StateSyncLogStoreDoc
): Promise<StateSyncLogHeadInfo | null> {
  const { store } = storeDoc as unknown as { store: StateSyncLogStore }
  const head = await store.storage.getHead(storeDoc.docId)
  if (head === null) return null
  const { incarnation: _, ...info } = head
  return info
}

/**
 * The history a document is on, as the keys of a local copy say it: the generation of the
 * store and the incarnation of the document.
 */
export async function historyOf(storeDoc: StateSyncLogStoreDoc): Promise<string> {
  return localHistory(await writeHistoryOf(storeDoc))
}

/** What a write to the document says it is for: the generation of its store and its incarnation. */
export async function writeHistoryOf(storeDoc: StateSyncLogStoreDoc): Promise<StateSyncLogHistory> {
  const { generation, incarnation } = await writerOf(storeDoc)
  return { generation, incarnation }
}

/**
 * The incarnation of the only document of a store in memory, for a test that writes by hand
 * and gives the store: one that has more documents gives the one it writes to.
 */
function incarnationOfOnlyDoc(store: StateSyncLogStore): string {
  const { docs } = store.storage as unknown as { docs?: Map<string, { incarnation: string }> }
  if (docs?.size !== 1) {
    throw new Error("a store with more than one document: give the document that is written to")
  }
  return [...docs.values()][0].incarnation
}

/**
 * What a write says of its client, for a test that writes through a connection by hand: the
 * generation the store is of and the incarnation of the document, which a document learns
 * from its `sync`, and the version the document requires (1 when only the store is given),
 * unless the test gives one.
 */
export async function writerOf(
  from: StateSyncLogStore | StateSyncLogStoreDoc,
  version?: number
): Promise<StateSyncLogHistory & { version: number }> {
  const store = from instanceof StateSyncLogStore ? from : (from as unknown as Internals).store
  const head = from instanceof StateSyncLogStore ? null : await store.storage.getHead(from.docId)
  version ??= head?.requiredVersion ?? 1
  const incarnation =
    from instanceof StateSyncLogStore ? incarnationOfOnlyDoc(from) : (head?.incarnation ?? "")
  return { version, generation: await store.generation(), incarnation }
}

type Internals = { store: StateSyncLogStore }

/**
 * Makes the store forget the sessions that have not written for longer than its window, as
 * the next commit does: one is made, by a session that opens for it. An edit made before
 * those sessions wrote, by one the store does not know, expires from then on.
 */
export async function forgetIdleWriters(
  storeDoc: StateSyncLogStoreDoc,
  schema: StateSyncLogSchema<any> = {}
): Promise<void> {
  const doc = await loadDoc<any>({
    connection: storeDoc.createConnection(),
    ...schema,
    autoCommit: false,
  })
  await doc.commit()
  doc.dispose()
}

let handWriters = 0

/** Who wrote the txs made by hand, which their bytes do not say: the store is told apart. */
const handTxs = new WeakMap<Uint8Array, { client: string; seq: number }>()

/** A tx made by hand: `appendArgs` sends it as that session, with that number. */
export function handTx(tx: {
  client: string
  seq: number
  ops: Tx["ops"]
  ver: number
}): Uint8Array {
  const bytes = encodeTx({ ops: tx.ops, ver: tx.ver })
  handTxs.set(bytes, { client: tx.client, seq: tx.seq })
  return bytes
}

/**
 * The arguments of an `append` made by hand: as a session that has written nothing before,
 * unless the test says which one writes and from which number.
 */
export async function appendArgs(
  from: StateSyncLogStore | StateSyncLogStoreDoc,
  entries: Uint8Array[],
  version?: number,
  as: { client?: string; firstSeq?: number; baseIndex?: number } = {}
): Promise<StateSyncLogAppendArgs> {
  const made = entries.map((bytes) => handTxs.get(bytes))
  const [first] = made
  made.forEach((one, i) => {
    if (one?.client !== first?.client || (one && first && one.seq !== first.seq + i)) {
      throw new Error("an append made by hand carries txs of one session, with numbers that follow")
    }
  })
  return {
    ...(await writerOf(from, version)),
    client: as.client ?? first?.client ?? `hand-${++handWriters}`,
    firstSeq: as.firstSeq ?? first?.seq ?? 1,
    baseIndex: as.baseIndex ?? Number.MAX_SAFE_INTEGER,
    entries,
  }
}

/** Puts in `stops` each stop the listeners of the status of `doc` hear, once. */
export function recordStops(
  doc: Pick<StateSyncLogDocLoader<any>, "subscribeStatus">,
  stops: StateSyncLogStop[]
): () => void {
  return doc.subscribeStatus(({ stopped }) => {
    if (stopped !== null && stops.at(-1) !== stopped) stops.push(stopped)
  })
}

/**
 * Puts in `heard` the kind of each fault the document reports and the reason of the stop the
 * listeners of its status hear, in the order they are told.
 */
export function recordHeard(
  doc: Pick<StateSyncLogDocLoader<any>, "subscribeStatus" | "subscribeFault">,
  heard: string[]
): void {
  doc.subscribeFault((fault) => heard.push(fault.kind))
  let told: StateSyncLogStop | null = null
  doc.subscribeStatus(({ stopped }) => {
    if (stopped === told) return
    told = stopped
    if (stopped !== null) heard.push(stopped.reason)
  })
}

/** The code of the `StateSyncLogError` `run` throws, or "no error" if it does not throw. */
export function codeOfCall(run: () => unknown): string {
  try {
    run()
  } catch (error) {
    if (error instanceof StateSyncLogError) return error.code
    throw error
  }
  return "no error"
}

/** The code of the `StateSyncLogError` the promise fails with, or "no error" if it does not fail. */
export async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise
  } catch (error) {
    if (error instanceof StateSyncLogError) return error.code
    throw error
  }
  return "no error"
}

/**
 * The bytes of an entry with `ops` as a writer that is not this library could put them in the
 * log: encoded as this library encodes them, with each string `"$raw<i>"` in them replaced by
 * the JSON text `raw[i]` (what JSON can hold and the value domain cannot, such as `1e400`).
 */
export function rawEntry(ops: readonly object[], raw: readonly string[] = []): Uint8Array {
  const encoded = encodeTx({ ops: ops as Tx["ops"], ver: 1 })
  let body = new TextDecoder().decode(encoded.subarray(1))
  raw.forEach((text, i) => {
    body = body.replace(JSON.stringify(`$raw${i}`), text)
  })
  const bodyBytes = new TextEncoder().encode(body)
  const bytes = new Uint8Array(bodyBytes.length + 1)
  bytes[0] = encoded[0]
  bytes.set(bodyBytes, 1)
  return bytes
}
