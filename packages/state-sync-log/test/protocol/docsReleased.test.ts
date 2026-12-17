import { expect, it } from "vitest"
import { StateSyncLogDoc, StateSyncLogStore } from "../../src/index"
import { StateSyncLogProtocolClient, StateSyncLogProtocolServer } from "../../src/protocol"
import { wrappedStore } from "../utils"
import { createLink } from "./testLink"

it("a channel that opened and closed 1000 documents serves no other one", async () => {
  const store = new StateSyncLogStore()
  store.dispose()
  const link = createLink()
  let open = 0
  let subscribed = 0
  const server = new StateSyncLogProtocolServer({
    channel: link.server,
    store: wrappedStore(store, (inner) => {
      open++
      return {
        ...inner,
        subscribe: (listener) => {
          subscribed++
          const unsubscribe = inner.subscribe(listener)
          return () => {
            subscribed--
            unsubscribe()
          }
        },
      }
    }),
  })
  const client = new StateSyncLogProtocolClient({ channel: link.client })

  // one document at a time is open: each is closed before the next one is loaded
  let failure: unknown
  let loaded = 0
  for (let i = 0; i < 1001; i++) {
    const storeDoc = await store.createDoc<{ n: number }>({ initialState: { n: i } })
    try {
      const doc = await StateSyncLogDoc.load<{ n: number }>({
        connection: client.createConnection(storeDoc.docId),
        autoCommit: false,
      })
      expect(doc.getState().n).toBe(i)
      loaded++
      doc.dispose()
      await new Promise((resolve) => setImmediate(resolve))
    } catch (error) {
      failure = error
      break
    }
  }
  // nothing is subscribed any more, but every store connection is still held by the channel
  expect(subscribed).toBe(0)
  expect(open).toBe(loaded)
  // expected by docs/07-server.md ("Documents open over one channel: 1000"): none is open now
  expect(failure).toBeUndefined()
  server.dispose()
}, 120_000)

it("a document let go of while it was being opened is not subscribed to behind the client's back", async () => {
  const store = new StateSyncLogStore()
  store.dispose()
  const link = createLink()
  const settle = async () => {
    for (let i = 0; i < 20; i++) {
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
  }
  const gates: (() => void)[] = []
  let held = false
  let subscribed = 0
  const server = new StateSyncLogProtocolServer({
    channel: link.server,
    store: wrappedStore(store, (inner) => ({
      ...inner,
      subscribe: (listener) => {
        subscribed++
        const unsubscribe = inner.subscribe(listener)
        return () => {
          subscribed--
          unsubscribe()
        }
      },
    })),
    access: async () => {
      if (held) {
        await new Promise<void>((resolve) => gates.push(resolve))
      }
      return {}
    },
  })
  const client = new StateSyncLogProtocolClient({ channel: link.client })
  const others: (() => void)[] = []
  for (let i = 0; i < 999; i++) {
    others.push(client.createConnection(`doc-${i}`).subscribe(() => {}))
  }
  await settle()
  expect(subscribed).toBe(999)

  held = true
  // subscribed to and left before it is open: nobody uses it
  client.createConnection("late").subscribe(() => {})()
  await settle()
  // the server is full, and a call for another document takes its place
  const call = client.createConnection("other").getBlobs(["k"])
  await settle()
  // room for one more, and the client wants the first one again
  others[0]()
  await settle()
  const unsubscribe = client.createConnection("late").subscribe(() => {})
  await settle()
  held = false
  for (const open of gates.splice(0)) {
    open()
  }
  // there is no document under it: nothing is read
  await expect(call).rejects.toMatchObject({ code: "historyMismatch" })
  await settle()
  // 998 of the first ones, and "late" once
  expect(subscribed).toBe(999)
  unsubscribe()
  await settle()
  expect(subscribed).toBe(998)
  server.dispose()
})
