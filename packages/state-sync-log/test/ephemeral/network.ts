import { vi } from "vitest"
import { ephemeralState } from "../../src/ephemeral"
import {
  type StateSyncLogConnection,
  StateSyncLogDoc,
  type StateSyncLogEphemeralValue,
  StateSyncLogMemoryStoreStorage,
  StateSyncLogStore,
  type StateSyncLogStoreOptions,
} from "../../src/index"
import {
  StateSyncLogProtocolClient,
  type StateSyncLogProtocolClientOptions,
  StateSyncLogProtocolServer,
} from "../../src/protocol"
import type {
  StateSyncLogProtocolServerOptions,
  StateSyncLogProtocolServerStore,
} from "../../src/protocol/server"
import { type ClientWireMessage, decodeMessage } from "../../src/protocol/wire"
import { wrappedStore } from "../utils"

// Clients of one store, each over its own socket to its own protocol server, as with
// WebSockets: a socket can be cut (both ends are told), go quiet (nobody is told, nothing
// arrives), or lag (the server sees its queue full). Messages arrive in a later microtask.
// Meant for fake timers.

export const DOC_ID = "board"

/** One socket: the server that serves it, and whether it carries messages. */
type Socket = {
  server: StateSyncLogProtocolServer
  up: boolean
  toServer: (message: Uint8Array) => void
  /** What came for the server while it was blocked, or null if it is not. */
  held: Uint8Array[] | null
}

export type TestClient = Awaited<ReturnType<Network["connect"]>>

export type Network = Awaited<ReturnType<typeof createNetwork>>

export type NetworkOptions = {
  /** What the protocol servers are given instead of the store: made once for each store. */
  serverStore?: (store: StateSyncLogStore) => StateSyncLogProtocolServerStore
  /** The `access` of the protocol servers. */
  access?: StateSyncLogProtocolServerOptions["access"]
}

export async function createNetwork(
  options: StateSyncLogStoreOptions = {},
  { serverStore = (store) => store, access }: NetworkOptions = {}
) {
  const storeOptions = { storage: new StateSyncLogMemoryStoreStorage(), ...options }
  let store = new StateSyncLogStore(storeOptions)
  let served = serverStore(store)
  await store.createDoc({ initialState: {}, docId: DOC_ID })
  const clients: ReturnType<typeof makeClient>[] = []

  function makeClient(clientOptions: Partial<StateSyncLogProtocolClientOptions>) {
    let socket: Socket | null = null
    let toClient: (message: Uint8Array) => void = () => {}
    /** What the server of this client thinks is queued for it. */
    let unsentBytes = 0
    /** Every message the client sent, decoded. */
    const sent: ClientWireMessage[] = []
    const client = new StateSyncLogProtocolClient({
      channel: {
        send(message) {
          const decoded = decodeMessage(message)
          if (decoded !== undefined) sent.push(decoded as ClientWireMessage)
          const through = socket
          if (through === null || !through.up) return
          queueMicrotask(() => {
            if (!through.up) return
            if (through.held !== null) through.held.push(message)
            else through.toServer(message)
          })
        },
        onMessage(listener) {
          toClient = listener
          return () => {}
        },
      },
      initialState: "closed",
      ...clientOptions,
    })

    /** Opens a new socket to a new protocol server of the store there is now. */
    function open(): void {
      const opened: Socket = {
        server: undefined as unknown as StateSyncLogProtocolServer,
        up: true,
        toServer: () => {},
        held: null,
      }
      opened.server = new StateSyncLogProtocolServer({
        channel: {
          send(message) {
            if (!opened.up) return
            queueMicrotask(() => {
              if (opened.up && socket === opened) toClient(message)
            })
          },
          onMessage(listener) {
            opened.toServer = listener
            return () => {}
          },
          get unsentBytes() {
            return unsentBytes
          },
        },
        store: served,
        access,
      })
      socket = opened
      client.notifyOpen()
    }

    /** The socket closes, and both ends are told. */
    function cut(): void {
      if (socket === null) return
      const closed = socket
      socket = null
      closed.up = false
      client.notifyClose()
      closed.server.dispose()
    }

    /**
     * The socket stops carrying messages and nobody is told, as with a laptop that sleeps. Its
     * server stays, and what it is sent is lost. A new socket can be opened meanwhile.
     */
    function quiet(): Socket | null {
      const quieted = socket
      if (quieted === null) return null
      socket = null
      quieted.up = false
      return quieted
    }

    /** The quiet socket carries messages again, and is the one of the client. */
    function wake(quieted: Socket): void {
      quieted.up = true
      socket = quieted
    }

    /** The join messages the client sent. */
    function joins() {
      return sent.filter(
        (message): message is Extract<ClientWireMessage, { type: "join" }> =>
          message.type === "join"
      )
    }

    return {
      client,
      sent,
      open,
      cut,
      quiet,
      wake,
      /** The server stops reading what the client sends: it waits, as in a blocked process. */
      block() {
        if (socket !== null) socket.held ??= []
      },
      /** What the client sends is lost on the way, until the returned function is called. */
      loseWhatItSends(): () => void {
        const losing = socket
        if (losing === null) throw new Error("no socket")
        const toServer = losing.toServer
        losing.toServer = () => {}
        return () => {
          losing.toServer = toServer
        }
      },
      /** The server reads all that waited, and from then on as it comes. */
      unblock() {
        const held = socket?.held ?? []
        if (socket !== null) socket.held = null
        for (const message of held) socket?.toServer(message)
      },
      /** The server sees this much queued for the client: over its cap, it holds back. */
      setUnsentBytes(bytes: number) {
        unsentBytes = bytes
      },
      get server() {
        return socket?.server ?? null
      },
      /** The session the client shows things as. */
      sessionId(): string {
        const join = joins()[0]
        if (join === undefined) throw new Error("not joined")
        return join.sessionId
      },
      joins,
      /** The ephemeral messages the client sent, from the one at `from` on. */
      shows(from = 0) {
        return sent
          .filter(
            (message) =>
              message.type === "show" || message.type === "join" || message.type === "leave"
          )
          .slice(from)
      },
    }
  }

  return {
    get store() {
      return store
    },
    /** A client with a document open over its own socket. */
    async connect(
      options: {
        client?: Partial<StateSyncLogProtocolClientOptions>
        doc?: { readOnly?: boolean }
      } = {}
    ) {
      const made = makeClient(options.client ?? {})
      clients.push(made)
      made.open()
      const loading = StateSyncLogDoc.load<object>({
        connection: made.client.createConnection(DOC_ID),
        ...options.doc,
      })
      await vi.advanceTimersByTimeAsync(0)
      const doc = await loading
      // assigned, not spread: `server` stays a getter
      return Object.assign(made, {
        doc,
        state: <Value extends NonNullable<unknown>>(key: string) => ephemeralState<Value>(doc, key),
        /** Subscribes to these keys, so that their peers are kept up to date. */
        listen(...keys: string[]) {
          for (const key of keys) ephemeralState(doc, key).subscribe(() => {})
        },
      })
    },
    /**
     * The server process restarts: every socket is cut, and the store is another one on the same
     * storage (what it kept in memory of the ephemeral state is gone).
     */
    restart(options: StateSyncLogStoreOptions = {}) {
      for (const made of clients) made.cut()
      store.dispose()
      store = new StateSyncLogStore({ ...storeOptions, ...options })
      served = serverStore(store)
    },
  }
}

/** Lets messages and timers run for `ms`. */
export async function pass(ms = 0): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms)
}

/** What the store has of a document's ephemeral state, read through a join of its own. */
export async function storeValues(
  store: StateSyncLogStore,
  docId: string
): Promise<readonly StateSyncLogEphemeralValue[]> {
  let all: readonly StateSyncLogEphemeralValue[] = []
  const membership = store
    .doc(docId)
    .createConnection()
    .joinEphemeral("checker", (push) => {
      if (push.kind === "all") all = push.values
    })
  await pass()
  membership.leave(false)
  return all
}

/** The sessions the store has values of in a document. */
export async function sessionsInStore(store: StateSyncLogStore, docId: string): Promise<string[]> {
  return (await storeValues(store, docId)).map(({ sessionId }) => sessionId)
}

/** Makes the joins of a session throw while `fails` says so, as when the store is busy. */
export function failingJoins(fails: () => boolean) {
  return (connection: StateSyncLogConnection): StateSyncLogConnection => ({
    ...connection,
    joinEphemeral: (sessionId, listener) => {
      if (fails()) throw new Error("the store is busy")
      return connection.joinEphemeral(sessionId, listener)
    },
  })
}

/** The store, but its first join of a session throws. */
export function failingFirstJoin(store: StateSyncLogStore): StateSyncLogProtocolServerStore {
  let joins = 0
  return wrappedStore(
    store,
    failingJoins(() => joins++ === 0)
  )
}

/** The values of the peers under a key, by session. */
export function peersOf(client: TestClient, key: string): Record<string, unknown> {
  return Object.fromEntries(
    client
      .state(key)
      .getState()
      .peers.map(({ sessionId, value }) => [sessionId, value])
  )
}

/** The values of the peers under a key, in order. */
export function valuesOf(client: TestClient, key: string): unknown[] {
  return client
    .state(key)
    .getState()
    .peers.map(({ value }) => value)
}
