import { onTestFinished } from "vitest"
import { decodeEntry } from "../../src/encoding/codec"
import {
  type StateSyncLogAppendResult,
  StateSyncLogDoc,
  type StateSyncLogDocOptions,
  type StateSyncLogOp,
  type StateSyncLogStoreDoc,
  type StateSyncLogTxRejected,
} from "../../src/index"
import { createTestStore, type FlakyConnection, flakyConnection, settle } from "../utils"

export type Task = { id: string; title: string }
export type Tasks = { tasks: Task[]; title: string; count: number; meta: Record<string, unknown> }

export const initialTasks = (): Tasks => ({
  tasks: [
    { id: "a", title: "A" },
    { id: "b", title: "B" },
  ],
  title: "B",
  count: 0,
  meta: {},
})

/** An append as the store got it: the seqs of the txs it carried, and their ops. */
export type SeenAppend = { client: string; seqs: number[]; ops: StateSyncLogOp[][] }

export type Client<State extends object> = {
  doc: StateSyncLogDoc<State>
  line: FlakyConnection
  /** The appends this client made, in order. */
  appends: SeenAppend[]
  /** The txs of this client the log rejected. */
  rejected: StateSyncLogTxRejected[]
  /** The edits this client handed over as discarded. */
  discarded: unknown[]
  /** While set, each read gives at most this many entries. */
  pageLimit: number | null
}

/**
 * A store with one document, and a function that opens clients on it through a cuttable line.
 * The store and every client opened on it are disposed when the test finishes.
 */
export async function openStore<State extends object>(initialState: State) {
  const { store } = createTestStore()
  const storeDoc: StateSyncLogStoreDoc = await store.createDoc<State>({ initialState })
  const docs: StateSyncLogDoc<State>[] = []
  const open = async (
    options: Partial<StateSyncLogDocOptions<State>> = {}
  ): Promise<Client<State>> => {
    const line = flakyConnection(storeDoc)
    const client = {
      line,
      appends: [] as SeenAppend[],
      rejected: [] as StateSyncLogTxRejected[],
      discarded: [] as unknown[],
      pageLimit: null as number | null,
    }
    const append = line.append
    line.append = (args) => {
      const seqs = args.entries.map((_, i) => args.firstSeq + i)
      const ops = args.entries.flatMap((bytes, i) => {
        const tx = decodeEntry({ client: args.client, seq: seqs[i], bytes })
        return tx === null || tx === "newerFormat" ? [] : [tx.ops]
      })
      client.appends.push({ client: args.client, seqs, ops })
      return append(args)
    }
    const sync = line.sync
    line.sync = (args) =>
      sync(client.pageLimit === null ? args : { ...args, limit: client.pageLimit })
    const doc = await StateSyncLogDoc.load<State>({
      connection: line,
      autoCommit: false,
      beforeDiscardLocalChanges: (info) => {
        client.discarded.push(info)
      },
      ...options,
    } as StateSyncLogDocOptions<State>)
    doc.subscribeTxRejected((rejected) => {
      client.rejected.push(rejected)
    })
    docs.push(doc)
    await settle()
    return Object.assign(client, { doc })
  }
  onTestFinished(() => {
    for (const doc of docs) doc.dispose()
    store.dispose()
  })
  return { store, storeDoc, open }
}

/** Every append of the client from here on waits forever: nothing it sends gets anywhere. */
export function holdAppends<State extends object>(client: Client<State>) {
  client.line.append = () => new Promise<StateSyncLogAppendResult>(() => {})
}

/**
 * Two clients, Ana and Luis, on a new store. Ana is opened with `anaOptions`; Luis gets only
 * Ana's `validate`, so both judge edits alike. `docs` holds their two documents.
 */
export async function twoClients(
  anaOptions: Partial<StateSyncLogDocOptions<Tasks>> = {},
  initial: Tasks = initialTasks()
) {
  const env = await openStore<Tasks>(initial)
  const ana = await env.open(anaOptions)
  const luis = await env.open(anaOptions.validate ? { validate: anaOptions.validate } : {})
  return { env, ana, luis, docs: { ana: ana.doc, luis: luis.doc } }
}

/** The ids of the tasks this client sees, in order. */
export const ids = (doc: StateSyncLogDoc<Tasks>) => doc.getState().tasks.map((task) => task.id)

/** Every client sees what the log says, and has nothing pending. */
export async function converged<State extends object>(...docs: StateSyncLogDoc<State>[]) {
  await settle()
  const states = docs.map((doc) => JSON.stringify(doc.getState()))
  const synced = docs.map((doc) => JSON.stringify(doc.getSyncedState()))
  const pending = docs.map((doc) => doc.getStatus().pendingTxs)
  return { same: new Set([...states, ...synced]).size === 1, pending }
}
