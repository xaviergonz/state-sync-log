import { EventEmitter } from "node:events"
import { expect, it } from "vitest"
import {
  draft,
  type StateSyncLogConnection,
  StateSyncLogDoc,
  StateSyncLogStore,
  update,
} from "../../src/index"
import { StateSyncLogProtocolClient } from "../../src/protocol/client"
import { StateSyncLogProtocolServer } from "../../src/protocol/server"

// The server end of a channel has one connection of the store for every document of the
// client: the documents that share the channel are all told of a head by the one push the
// store gives that connection, the one that committed it too.

const tick = () => new Promise<void>((resolve) => setImmediate(resolve))
const load = (connection: StateSyncLogConnection) =>
  StateSyncLogDoc.load<{ n: number }>({ connection, autoCommit: false })

function channel(input: EventEmitter, output: EventEmitter) {
  return {
    send: (bytes: Uint8Array) => queueMicrotask(() => output.emit("data", bytes)),
    onMessage(fn: (bytes: Uint8Array) => void) {
      input.on("data", fn)
      return () => {
        input.off("data", fn)
      }
    },
  }
}

it("another document on the same channel learns of the head one of them committed", async () => {
  const store = new StateSyncLogStore({ now: () => 1000 })
  const a = new EventEmitter()
  const b = new EventEmitter()
  new StateSyncLogProtocolServer({
    channel: channel(a, b),
    store,
  })
  const client = new StateSyncLogProtocolClient({ channel: channel(b, a) })
  const { docId } = await store.createDoc({ initialState: { n: 0 } })
  const author = await load(client.createConnection(docId))
  const sibling = await load(client.createConnection(docId))

  update(() => {
    draft(author).n = 1
  })
  await Promise.all([author.whenSynced(), sibling.whenSynced()])
  await tick()
  expect(sibling.getStatus().uncommittedEntries).toBe(1)
  await author.commit()
  for (let i = 0; i < 5; i++) {
    await tick()
  }
  expect(author.getStatus().uncommittedEntries).toBe(0)
  expect(sibling.getStatus().uncommittedEntries).toBe(0)

  author.dispose()
  sibling.dispose()
  client.notifyClose()
  store.dispose()
})
