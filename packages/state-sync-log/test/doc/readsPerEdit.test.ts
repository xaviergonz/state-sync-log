import { describe, expect, it } from "vitest"
import {
  draft,
  type StateSyncLogConnection,
  StateSyncLogDoc,
  type StateSyncLogStore,
  update,
} from "../../src/index"
import {
  type StateSyncLogMessageChannel,
  StateSyncLogProtocolClient,
  StateSyncLogProtocolServer,
} from "../../src/protocol"
import { createTestStore, settle } from "../utils"

// Clients that write at the same time hear of each other, and of what they wrote themselves,
// without reading the log: a read per edit would be the price of any gap between what is
// pushed and what is answered.

type State = { values: Record<string, number> }
type Listener = (message: Uint8Array) => void

const CLIENTS = 3
const EDITS = 30

function channelPair(
  delayMs: number | null
): [StateSyncLogMessageChannel, StateSyncLogMessageChannel] {
  const make = (own: Set<Listener>, peer: Set<Listener>): StateSyncLogMessageChannel => {
    // in order, whatever the delay
    let last = Promise.resolve()
    return {
      send(message) {
        const copy = message.slice()
        const deliver = () => {
          for (const listener of [...peer]) {
            listener(copy)
          }
        }
        if (delayMs === null) {
          queueMicrotask(deliver)
        } else {
          last = last
            .then(() => new Promise((resolve) => setTimeout(resolve, delayMs)))
            .then(deliver)
        }
      },
      onMessage(listener) {
        own.add(listener)
        return () => {
          own.delete(listener)
        }
      },
    }
  }
  const a = new Set<Listener>()
  const b = new Set<Listener>()
  return [make(a, b), make(b, a)]
}

async function measure(
  connect: (
    direct: () => StateSyncLogConnection,
    docId: string,
    store: StateSyncLogStore
  ) => StateSyncLogConnection
) {
  const { store } = createTestStore()
  const storeDoc = await store.createDoc<State>({ initialState: { values: {} } })
  let reads = 0
  const docs: StateSyncLogDoc<State>[] = []
  for (let i = 0; i < CLIENTS; i++) {
    const connection = connect(() => storeDoc.createConnection(), storeDoc.docId, store)
    const { sync } = connection
    connection.sync = (args) => {
      reads++
      return sync(args)
    }
    docs.push(await StateSyncLogDoc.load<State>({ connection, autoCommit: false }))
  }
  await settle()
  const loading = reads
  for (let edit = 0; edit < EDITS; edit++) {
    docs.forEach((doc, i) => {
      update(() => {
        draft(doc).values[`${i}-${edit}`] = edit
      })
    })
    // some of them in one turn, some apart
    if (edit % 3 === 0) {
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
  }
  await Promise.all(docs.map((doc) => doc.whenSynced()))
  await new Promise((resolve) => setTimeout(resolve, 50))
  await settle()
  for (const doc of docs) {
    expect(Object.keys(doc.getState().values)).toHaveLength(CLIENTS * EDITS)
    expect(doc.getState()).toStrictEqual(docs[0].getState())
    doc.dispose()
  }
  if (process.env.SEEN) {
    console.log(`reads while editing: ${reads - loading}`)
  }
  return reads - loading
}

const overChannel =
  (delayMs: number | null) =>
  (_direct: () => StateSyncLogConnection, docId: string, store: StateSyncLogStore) => {
    const [clientChannel, serverChannel] = channelPair(delayMs)
    new StateSyncLogProtocolServer({ channel: serverChannel, store })
    return new StateSyncLogProtocolClient({
      channel: clientChannel,
      heartbeatMs: 0,
    }).createConnection(docId)
  }

describe("reads of the log while several clients write", () => {
  it("are none over direct connections", async () => {
    expect(await measure((direct) => direct())).toBe(0)
  })

  it("are none over a channel that delivers in a microtask", async () => {
    expect(await measure(overChannel(null))).toBe(0)
  })

  it("are none over a channel with some delay", async () => {
    expect(await measure(overChannel(1))).toBe(0)
  }, 30_000)

  it("are one for each commit a client makes, which is pushed the head it registered", async () => {
    const { store } = createTestStore()
    const storeDoc = await store.createDoc<State>({ initialState: { values: {} } })
    const connection = storeDoc.createConnection()
    let reads = 0
    let blobs = 0
    const { sync, getBlobs } = connection
    connection.sync = (args) => {
      reads++
      return sync(args)
    }
    connection.getBlobs = (keys) => {
      blobs += keys.length
      return getBlobs(keys)
    }
    const doc = await StateSyncLogDoc.load<State>({
      connection,
      autoCommit: false,
    })
    await settle()
    const before = { reads, blobs }
    for (let i = 0; i < 20; i++) {
      update(() => {
        draft(doc).values[`${i}`] = i
      })
      await doc.commit()
      await settle()
    }
    // the read finds the head it has already: nothing of it is fetched
    expect({ reads, blobs }).toEqual({ reads: before.reads + 20, blobs: before.blobs })
    expect(doc.getStatus().uncommittedEntries).toBe(0)
    doc.dispose()
  })
})
