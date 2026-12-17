import { describe, expect, it } from "vitest"
import {
  draft,
  type StateSyncLogConnection,
  StateSyncLogDoc,
  type StateSyncLogSchema,
  update,
} from "../../src/index"
import {
  type StateSyncLogMessageChannel,
  StateSyncLogProtocolClient,
  StateSyncLogProtocolServer,
} from "../../src/protocol"
import { appendArgs, createTestStore, settle, wrappedStore, writerOf } from "../utils"

type State = { n: number }
type Listener = (message: Uint8Array) => void

function channelPair(): [StateSyncLogMessageChannel, StateSyncLogMessageChannel] {
  const make = (own: Set<Listener>, peer: Set<Listener>): StateSyncLogMessageChannel => ({
    send(message) {
      const copy = message.slice()
      queueMicrotask(() => {
        for (const listener of [...peer]) listener(copy)
      })
    },
    onMessage(listener) {
      own.add(listener)
      return () => {
        own.delete(listener)
      }
    },
  })
  const a = new Set<Listener>()
  const b = new Set<Listener>()
  return [make(a, b), make(b, a)]
}

async function setup() {
  const { store } = createTestStore()
  const storeDoc = await store.createDoc<State>({ initialState: { n: 0 } })
  const opened: StateSyncLogConnection[] = []
  const serve = () => {
    const [clientChannel, serverChannel] = channelPair()
    const server = new StateSyncLogProtocolServer({
      channel: serverChannel,
      store: wrappedStore(store, (connection) => {
        opened.push(connection)
        return connection
      }),
    })
    return { client: new StateSyncLogProtocolClient({ channel: clientChannel }), server }
  }
  const { client, server } = serve()
  const load = (schema: StateSyncLogSchema<State>, from = client) =>
    StateSyncLogDoc.load<State>({
      ...schema,
      connection: from.createConnection(storeDoc.docId),
      autoCommit: false,
    })
  return { store, storeDoc, client, server, serve, load, opened }
}

const set = (doc: StateSyncLogDoc<State>, n: number) =>
  update(() => {
    draft(doc).n = n
  })

describe("connections of one channel to one document, on different versions", () => {
  it("does not stop the newer one when an older one tries to load", async () => {
    const { load, server } = await setup()
    const newer = await load({ version: 2 })
    await expect(load({})).rejects.toMatchObject({ code: "versionRequired" })

    set(newer, 1)
    await newer.whenSynced()
    expect(newer.getStatus().stopped).toBeNull()
    expect(newer.getSyncedState()).toEqual({ n: 1 })
    newer.dispose()
    server.dispose()
  })

  it("stops the older one when a newer one loads, and the newer one goes on", async () => {
    const { load, server } = await setup()
    const older = await load({})
    set(older, 1)
    await older.whenSynced()

    const newer = await load({ version: 2 })
    await settle()
    expect(older.getStatus().stopped?.reason).toBe("versionRequired")
    set(newer, 2)
    await newer.whenSynced()
    expect(newer.getSyncedState()).toEqual({ n: 2 })
    // what the older one writes from here on is refused, not taken as of the newer version
    expect(() => set(older, 3)).toThrow(expect.objectContaining({ code: "stopped" }))
    older.dispose()
    newer.dispose()
    server.dispose()
  })

  it("refuses an append of the older connection after the newer one declared", async () => {
    const { client, storeDoc, server } = await setup()
    const older = client.createConnection(storeDoc.docId)
    const newer = client.createConnection(storeDoc.docId)
    await older.sync({ version: 1, write: true, at: "head", clients: [], limit: 1 })
    const opened = await newer.sync({ version: 2, write: true, at: "head", clients: [], limit: 1 })
    await expect(
      older.append(await appendArgs(storeDoc, [new Uint8Array([1])], 1))
    ).rejects.toMatchObject({ code: "versionRequired" })
    // the newer one writes once the head is of its version: until then nobody does
    await expect(
      newer.append(await appendArgs(storeDoc, [new Uint8Array([2])], 2))
    ).rejects.toMatchObject({ code: "unavailable" })
    if (opened.kind !== "ok" || !opened.head) {
      throw new Error("expected a head")
    }
    const upgrade = await newer.commit({
      ...(await writerOf(storeDoc, 2)),
      expectedHeadVersion: opened.head.headVersion,
      root: opened.head.root,
      through: opened.lastIndex,
      keep: [],
      drop: [],
    })
    expect(upgrade).toMatchObject({ ok: true, head: { version: 2 } })
    expect(await newer.append(await appendArgs(storeDoc, [new Uint8Array([2])], 2))).toMatchObject({
      kind: "ok",
      receipt: { seq: 1, index: 1 },
    })
    server.dispose()
  })

  it("opens one connection for all the connections of the client, whatever their versions", async () => {
    const { load, opened, server } = await setup()
    const a = await load({ version: 2 })
    const b = await load({ version: 2 })
    expect(opened).toHaveLength(1)
    await expect(load({})).rejects.toMatchObject({ code: "versionRequired" })
    expect(opened).toHaveLength(1)
    a.dispose()
    b.dispose()
    server.dispose()
  })

  it("holds a connection to its version on a new channel, whatever it declares there", async () => {
    const { store, storeDoc, client, serve, server } = await setup()
    const older = client.createConnection(storeDoc.docId)
    await older.sync({ version: 1, write: true, at: "head", clients: [], limit: 1 })
    server.dispose()
    // the document moves on, and the client reaches another server over the same client object
    await store.doc(storeDoc.docId).setRequiredVersion(2)
    const next = serve()
    const moved = next.client.createConnection(storeDoc.docId)
    // nothing is declared on this channel: the write says which version makes it
    await expect(
      moved.append(await appendArgs(store, [new Uint8Array([1])], 1))
    ).rejects.toMatchObject({ code: "versionRequired" })
    next.server.dispose()
  })
})
