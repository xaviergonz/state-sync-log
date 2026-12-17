import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import {
  isStateSyncLogError,
  StateSyncLogError,
  StateSyncLogMemoryStoreStorage,
  StateSyncLogStore,
  type StateSyncLogStoreStorage,
} from "state-sync-log"
import { StateSyncLogWebSocketServer } from "state-sync-log/websocket"
import { type WebSocket, WebSocketServer } from "ws"

export type Access = "none" | "read" | "write"

/**
 * What the server keeps when it stops, as a database would: the documents, and who owns each.
 * In memory here; a real server gives the store a storage on disk (`state-sync-log/sqlite`).
 */
export type ServerData = {
  storage: StateSyncLogStoreStorage
  /** docId -> the user who created it */
  owners: Map<string, string>
}

/**
 * The whole server of the example. The store knows nothing about users or sockets: the server
 * decides who gets in, and gives each document of a socket a connection with the permissions
 * of its user.
 * Who creates a document may write to it; any other user with a session may only read it.
 */
export async function startServer(
  port: number,
  data: ServerData = { storage: new StateSyncLogMemoryStoreStorage(), owners: new Map() },
  pingEveryMs = 30_000
) {
  const store = new StateSyncLogStore({ storage: data.storage })

  // --- the application's own: who is calling and what they may do ---------------------------

  const sessions = new Map([
    ["token-of-alice", "alice"],
    ["token-of-bob", "bob"],
  ])
  const { owners } = data

  function userOf(request: IncomingMessage): string | null {
    const url = new URL(request.url ?? "/", "http://localhost")
    return sessions.get(url.searchParams.get("token") ?? "") ?? null
  }

  function accessOf(user: string | null, docId: string | undefined): Access {
    const owner = docId === undefined ? undefined : owners.get(docId)
    return user === null || owner === undefined ? "none" : owner === user ? "write" : "read"
  }

  // --- HTTP: create, export and delete ------------------------------------------------------

  const http = createServer(async (request, response) => {
    const path = new URL(request.url ?? "/", "http://localhost").pathname
    const docId = path.match(/^\/docs\/([\w-]+)$/)?.[1]
    const user = userOf(request)
    const access = accessOf(user, docId)
    try {
      if (request.method === "OPTIONS") {
        return reply(response, 204, null)
      }
      if (request.method === "POST" && path === "/docs" && user !== null) {
        const { initialState } = JSON.parse(await bodyOf(request))
        const storeDoc = await store.createDoc({ initialState })
        owners.set(storeDoc.docId, user)
        return reply(response, 201, { docId: storeDoc.docId })
      }
      if (request.method === "GET" && docId !== undefined && access !== "none") {
        // the state of the last commit, with no client and no validator: to export or index
        const { state, uncommittedEntries } = await store.doc(docId).readCommittedState()
        return reply(response, 200, { state, entriesBehind: uncommittedEntries })
      }
      if (request.method === "DELETE" && docId !== undefined && access === "write") {
        await store.doc(docId).delete() // tells the connected clients
        owners.delete(docId)
        return reply(response, 200, {})
      }
      reply(response, 403, { error: "forbidden" })
    } catch (error) {
      reply(response, isStateSyncLogError(error, "notFound") ? 404 : 500, { error: String(error) })
    }
  })

  // listening first: a port already in use fails the start, with nothing left running
  try {
    await new Promise<void>((resolve, reject) => {
      http.once("error", reject)
      http.listen(port, () => {
        http.off("error", reject)
        resolve()
      })
    })
  } catch (error) {
    store.dispose()
    throw error
  }

  // --- WebSocket: one socket per client, with all its documents ---------------------------

  const sockets = new WebSocketServer({ server: http, path: "/sync" })
  sockets.on("connection", (socket, request) => {
    const user = userOf(request)
    socket.on("pong", () => unanswered.delete(socket))
    // answers the calls of the client and forwards the pushes, until the socket closes; a slow
    // reader gets one "behind"
    new StateSyncLogWebSocketServer({
      socket,
      store,
      access: (docId) => {
        // once per document the client asks for: what is thrown here stops that document there
        if (user === null) {
          throw new StateSyncLogError("unauthorized")
        }
        // a document that does not exist is the store's to say, with its generation: a client
        // that had it tells a deletion from a backup from before it existed
        return { readOnly: accessOf(user, docId) !== "write" }
      },
    })
  })

  // A client that dies without closing its socket (a laptop that loses its network) leaves it open
  // here, with its subscriptions, until TCP gives up, which may take hours. Every browser answers
  // a ping by itself: who did not answer the last one is gone.
  const unanswered = new WeakSet<WebSocket>()
  const pings = setInterval(() => {
    for (const socket of sockets.clients) {
      if (unanswered.has(socket)) {
        socket.terminate()
      } else {
        unanswered.add(socket)
        socket.ping()
      }
    }
  }, pingEveryMs)

  return {
    port: (http.address() as AddressInfo).port,
    store,
    /** To start it again where it was: `startServer(port, data)`. */
    data,
    socketCount: () => sockets.clients.size,
    /** Cuts every socket, as a network failure would. */
    dropSockets() {
      for (const socket of sockets.clients) socket.terminate()
    },
    async close() {
      clearInterval(pings)
      store.dispose()
      for (const socket of sockets.clients) socket.terminate()
      sockets.close()
      await new Promise((resolve) => http.close(resolve))
    },
  }
}

async function bodyOf(request: IncomingMessage): Promise<string> {
  let body = ""
  for await (const chunk of request) body += chunk
  return body
}

function reply(response: ServerResponse, status: number, body: unknown): void {
  response
    .writeHead(status, {
      "content-type": "application/json",
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "GET, POST, DELETE",
    })
    .end(body === null ? undefined : JSON.stringify(body))
}
