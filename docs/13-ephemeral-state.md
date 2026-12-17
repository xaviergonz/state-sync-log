# 13. Ephemeral state

[Index](./README.md) · Previous: [Undo and redo](./12-undo.md) · Next: [MobX and mobx-keystone](./14-mobx.md)

## Overview

Some things are shared but never saved: who is looking at the document, where each one has
the cursor, "Luis is typing…". Putting them in the document would be a tx per pointer move, in
the log, in the outbox and on everybody's disk. `state-sync-log/ephemeral` carries them over
the connection the document already has: the same socket, the same heartbeat.

**`setLocal` changes what you show, and what the others show is in `peers`.** Each subject
(cursors, avatars, "typing…") has its key, and under each key every client shows one value of
its own. A key does not hold one shared object: each client writes only its own value, so two
that move their cursors at once never overwrite each other.

```ts
import { reaction } from "state-sync-log"
import { ephemeralState } from "state-sync-log/ephemeral"

type Cursor = { user: User; x: number; y: number }

const cursors = ephemeralState<Cursor>(doc, "cursors")
board.onpointermove = (event) => cursors.setLocal({ user: me, ...toBoard(event) })
board.onpointerleave = () => cursors.setLocal(null) // still in the avatars

// not called for its own moves
reaction(cursors, ({ peers }) => peers, drawCursors, { fireImmediately: true })
```

```ts
cursors.getState()
// {
//   local: { user: { id: "ana", ... }, x: 10, y: 20 },
//   peers: [{ sessionId: "V1StGXR8_Z5jdHi6B-myT", value: { user: { id: "luis", ... }, x: 3, y: 4 } }],
// }
```

Nothing of it is saved, and nothing of it goes through your rules: it is not part of the
state, and an edit never sees it. It has no options, no React hook and nothing for MobX:
`getState` and `subscribe` are enough for [`computed`](./02-reading-state.md),
[`reaction`](./02-reading-state.md) and [`useStateSyncLogState`](./15-react.md#the-ephemeral-state)
to work as they are.

## `ephemeralState<Value>(doc, key): StateSyncLogEphemeralState<Value>`

```ts
interface StateSyncLogEphemeralState<Value> {
  // what this client and the others show now
  getState(): StateSyncLogEphemeralValues<Value>
  // called after each change of getState(). Returns what unsubscribes
  subscribe(listener: () => void): () => void
  // replaces what this client shows, never what the others do; null takes it back
  setLocal(value: Value | null): void
}

// frozen, and the same object while nothing in it changes
type StateSyncLogEphemeralValues<Value> = {
  local: Value | null // what this client shows, or null
  peers: readonly StateSyncLogEphemeralPeer<Value>[] // the others, in the order first heard
}

type StateSyncLogEphemeralPeer<Value> = {
  // random, one per open document, kept across reconnections and the same under every key.
  // Two tabs of a user are two sessions: who the user is goes in the value
  sessionId: string
  value: Value // frozen. The parts that did not change are the same objects
}
```

- **Keys are independent.** A listener is told only of the key it subscribed to: a cursor that
  moves does not wake the avatars.
- **The same object while the key is in use** (it has a listener, a value of this client or a
  peer). Otherwise any two for one key show and change the same, so calling `ephemeralState` in
  each render is fine. A key that is not in use takes no memory.
- **Every method works detached**: `const { setLocal } = ephemeralState(doc, "users")`.
- **Nothing is sent or received until `setLocal` or `subscribe` is first called** on a
  document. A document that never uses it costs nothing.
- **A key** is a well-formed string (no lone surrogates) of 1 to 256 characters:
  `ephemeralState` throws a `TypeError` for any other.
- **A value** is a JSON value, as in the state. `setLocal` throws `"invalidValue"` for one that
  is not, and `"tooLarge"` for one over `maxEphemeralStateBytes` (8 KB by default) or when this
  client already shows something under `maxEphemeralStateKeys` keys (64 by default), having
  changed nothing. Taking a key back with `setLocal(null)` always makes room for another.
- **It ends with the document**: when it is disposed or stops, `local` is null, `peers` empty,
  and `setLocal` does nothing from then on.

### One place per subject

The type of the value is not checked between two calls with the same key, nor between clients
with different versions of the application. Say each key and its type once:

```ts
// ephemeral.ts
type User = { id: string; name: string; color: string }
type Cursor = { user: User; x: number; y: number }
type BoardDoc = StateSyncLogDoc<Board>

export const usersOf = (doc: BoardDoc) => ephemeralState<User>(doc, "users")
export const cursorsOf = (doc: BoardDoc) => ephemeralState<Cursor>(doc, "cursors")
export const typingOf = (doc: BoardDoc) => ephemeralState<boolean>(doc, "typing")
export const clapsOf = (doc: BoardDoc) => ephemeralState<number>(doc, "claps")
```

**Each key should have one component that calls `setLocal`.** If two share it, the last one
wins, and the `setLocal(null)` of one takes away what the other showed.

A key may carry data when whoever reads it knows it: `"editing:" + fieldId` gives each field
of a form its own. When the reader cannot know it (`"cursor:page-3"`), the data goes in the
value.

## Examples

```ts
// "is typing"
const typing = typingOf(doc)
let idle: ReturnType<typeof setTimeout>
input.oninput = () => {
  typing.setLocal(true)
  clearTimeout(idle)
  idle = setTimeout(() => typing.setLocal(null), 3000)
}

// who is typing: two keys crossed by the session
const whoTypes = computed([usersOf(doc), typing], (users, typers) =>
  users.peers
    .filter(({ sessionId }) => typers.peers.some((peer) => peer.sessionId === sessionId))
    .map(({ value }) => value.name)
)
```

```ts
// something that happens once (a clap): a counter. Two in a row count two, a lost one is made
// up for by the next, and whoever just came does not see the old ones
const claps = clapsOf(doc)
// on joining: without it, the others could not tell the first clap from an old one
claps.setLocal(0)
clapButton.onclick = () => claps.setLocal((claps.getState().local ?? 0) + 1)

reaction(claps, ({ peers }) => peers, (peers, previous = []) => {
  for (const { sessionId, value } of peers) {
    const before = previous.find((peer) => peer.sessionId === sessionId)
    if (before && value > before.value) {
      animateClaps(value - before.value)
    }
  }
})
```

Who is here, with one avatar per user, is in [React and Vite](./15-react.md#the-ephemeral-state).
These examples are run between clients in
[examples.test.ts](../packages/state-sync-log/test/ephemeral/examples.test.ts).

## How it behaves

| Situation | What happens |
| --- | --- |
| Somebody comes | The server gives it the list of what everybody shows, and the others what it shows |
| Several `setLocal` in a row | The first goes out at once; after it, one every 50 ms at most per key, and the last one always goes out |
| `setLocal` with a value equal to the one shown | Nothing: nothing is sent and no listener is told. The contents are compared |
| Nobody changes anything | No value is sent |
| `setLocal(null)` | The others take it away at once. It goes out in a microtask, which a `setLocal(value)` in the same task cancels: then only the value goes out |
| The document ends (`dispose`, or it stops) | It says goodbye before it lets go of the connection, and the others take it away at once, from every key |
| The tab is closed or the socket is cut | The server tells the others, who take it away after 5 s, **key by key**: each key it shows again before then stays, also with the same value, and the others go. The 5 s count from when each one is told |
| A client dies without closing its socket (a laptop that loses power) | The others take it away within about 2 minutes, as after a cut ([how](./08-connections-and-transports.md#the-heartbeat)). If it talks again, it shows again |
| Its own connection is cut | `peers` empties after 5 s. Its own values are kept, can still change, and are sent when it comes back. What is not in the list it gets when it comes back goes 5 s after the cut, or after the list if no cut was noticed (a laptop that wakes up) |
| The server restarts | Each client sends what it shows again when it reconnects. Nothing is lost |
| A session with several keys leaves | All of them are updated before any listener is told: whoever crosses two keys never sees half a departure |
| The store lowers a limit | The client remembers the last ones it was told, in its local copy. The values that no longer fit are taken back and, if there are too many keys, the ones shown first stay. Under those taken back `local` turns null, and the listeners are told once all are |
| The document is read only | `setLocal` works the same: whoever only reads has a cursor too |
| The client lags (its socket queue is full) | It gets the last values and the departures once it catches up, not each step between. The document is not affected ([how](./08-connections-and-transports.md#the-ephemeral-state)) |

Why the wait is per key and not per session:

```txt
Ana shows "users" and "typing", and her socket is cut. The store forgets both.
She stops typing without a connection, and comes back: she sends only "users"; she has no
"typing" to take back. If "users" ended the wait of the whole session, "typing" would stay
forever.
```

## Trust

**A value does not prove who sent it**: anybody who can open the document can show anything,
also a `user` that is not theirs. The server checks only the limits; what is in a value is
yours, as in the state. Show nothing that matters on the strength of it alone.

## On the server

The store keeps, in the memory of its process, the last value of each session and key, while
its connection is there. Never in the storage of the document. The server knows sessions and
keys, which are protocol, and nothing of what is inside a value.

```ts
const store = new StateSyncLogStore({
  maxEphemeralStateBytes: 8 * 1024, // the bytes of a value, as JSON (the default)
  maxEphemeralStateKeys: 64, // the keys a session shows something under at once (the default)
})
```

The clients learn them when they connect, as `maxEntryBytes`. With 500 people and 3 keys of
200 bytes each that is about 300 KB; the worst case is 512 KB per session (64 keys of 8 KB).
A client takes no message over 128 MiB, and the whole list goes in one message: it takes 256
sessions with 64 full keys to reach it, so a very large room lowers the limits.

All the clients of a document have to reach the same process, as for the edits: a process
tells only its own connections ([The server](./07-server.md#several-processes)).

The contract a connection of your own has to fulfill is `joinEphemeral`, in
[Connections and transports](./08-connections-and-transports.md#the-ephemeral-state).

## Limits

- **A client that dies without closing its socket** stays in the others' lists for up to
  about 2 minutes, or less if the WebSocket server pings its sockets
  ([The server](./07-server.md#serving-connections-over-a-websocket)). A tab the browser freezes
  leaves the lists until it wakes up.
- **Putting two keys together is up to the application**, by `sessionId` or by repeating the
  data (`user` in the cursors). Changing several keys at once sends one message for each.
- **The traffic grows with the square** of those who move at once. A room of hundreds would
  need values sent less often.
- **Anchoring a cursor is up to the application**:

  ```txt
  Ana sends "cursor at character 20" having read the log up to index 50.
  Luis is already at 51, which inserted three characters before it: for him it is 23.
  ```
