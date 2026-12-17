import { expect, it } from "vitest"
import {
  StateSyncLogDoc,
  StateSyncLogError,
  StateSyncLogStore,
  type StateSyncLogSyncArgs,
} from "../../src/index"
import { StateSyncLogProtocolClient, StateSyncLogProtocolServer } from "../../src/protocol"
import { createLink } from "./testLink"

it("a document refused is asked about again at the next load", async () => {
  const store = new StateSyncLogStore()
  store.dispose()
  const link = createLink()
  let allow = false
  let opens = 0
  const server = new StateSyncLogProtocolServer({
    channel: link.server,
    store,
    access: () => {
      opens++
      if (!allow) throw new StateSyncLogError("unauthorized")
      return {}
    },
  })
  const client = new StateSyncLogProtocolClient({ channel: link.client })
  const storeDoc = await store.createDoc<{ n: number }>({ initialState: { n: 1 } })
  const load = () =>
    StateSyncLogDoc.load<{ n: number }>({
      connection: client.createConnection(storeDoc.docId),
      autoCommit: false,
    })
  await expect(load()).rejects.toMatchObject({ code: "unauthorized" })
  await new Promise((resolve) => setTimeout(resolve, 20))
  allow = true
  const doc = await load()
  expect(doc.getState().n).toBe(1)
  expect(opens).toBe(2)
  server.dispose()
})

const head: StateSyncLogSyncArgs = { version: 1, write: false, at: "head", clients: [], limit: 10 }

it("a socket that only calls is served the document created under an id once `access` allows it", async () => {
  const store = new StateSyncLogStore()
  const first = await store.createDoc<{ n: number }>({ docId: "board", initialState: { n: 1 } })
  const link = createLink()
  // only the document created later may be used
  let allowed: string | null = null
  const server = new StateSyncLogProtocolServer({
    channel: link.server,
    store,
    access: async (docId) => {
      if ((await store.incarnationOf(docId)) !== allowed) {
        throw new StateSyncLogError("unauthorized")
      }
      return {}
    },
  })
  const client = new StateSyncLogProtocolClient({ channel: link.client, heartbeatMs: 0 })
  const connection = client.createConnection("board")
  await expect(connection.sync(head)).rejects.toMatchObject({ code: "unauthorized" })

  await first.delete()
  await store.createDoc<{ n: number }>({ docId: "board", initialState: { n: 2 } })
  allowed = await store.incarnationOf("board")
  expect(await connection.sync(head)).toMatchObject({ kind: "ok" })
  server.dispose()
  client.dispose()
  store.dispose()
})

it("a socket that only calls sees rights granted after a refusal at its next call", async () => {
  const store = new StateSyncLogStore()
  await store.createDoc<{ n: number }>({ docId: "board", initialState: { n: 1 } })
  const link = createLink()
  let allow = false
  const server = new StateSyncLogProtocolServer({
    channel: link.server,
    store,
    access: () => {
      if (!allow) {
        throw new StateSyncLogError("unauthorized")
      }
      return {}
    },
  })
  const client = new StateSyncLogProtocolClient({ channel: link.client, heartbeatMs: 0 })
  const connection = client.createConnection("board")
  await expect(connection.sync(head)).rejects.toMatchObject({ code: "unauthorized" })

  allow = true
  expect(await connection.sync(head)).toMatchObject({ kind: "ok" })
  server.dispose()
  client.dispose()
  store.dispose()
})
