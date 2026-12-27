# State Sync Log algorithm

Status: implemented by `packages/state-sync-log`, which this document describes. No
compatibility with the implementation published before it is required or attempted: wire format,
storage layout, and public API all changed.

Clients always synchronize through a server, and that server is as dumb as possible: it stores
and returns opaque bytes and knows nothing about the data model, operations, or validation
rules. All interpretation happens in clients.

**Conventions.** "MUST" marks a correctness requirement. "Default" marks a tunable policy.
Paragraphs marked **Why** explain a rule and impose none of their own.

## How it works

Read this section first. Everything after it is detail.

### The shape of the system

| Part | Job | Never does |
| --- | --- | --- |
| **Client** | Edits optimistically, replays the log, validates, proposes commits | Decide ordering |
| **Store (server)** | Appends opaque entries in arrival order, each of them once, holds one head pointer, keeps blobs | Parse, decode, validate, or materialize anything |

The store holds three things per document:

```txt
log    append-only list of opaque entries; position in the list IS the canonical order
head   one small opaque record, replaced by compare-and-swap
blobs  opaque bytes by key (the state, in chunks)
```

Every client derives the same state from them:

```txt
canonicalState(i) = replay( state named by head , log entries after head.through up to i )
optimisticState   = replay( canonicalState(i) , own transactions not yet decided by the log )
```

### One edit, end to end

```txt
1. emit(ops)   client stamps (client, seq), persists the tx locally, updates its optimistic view
2. append      client sends the tx bytes, saying whose they are and their number; the store
               appends the ones it does not have, gives each its index, pushes the
               entries to every subscriber and answers the author with what it has of it
3. replay      every client, author included, processes entries in index order through
               applyAndValidate. The outcome is FINAL: nothing can be ordered before it later
               (one exception: an upgrade to a newer version, section 7)
4. commit      when the log since the head is long enough, editing pauses, or the user saves, a
               client uploads the changed state chunks and swaps the head; the store then drops
               the covered log entries
```

### What this buys, and what it costs

Buys:

- A server that needs no application code and no schema. What it keeps of a session is one
  small row (the number of its last transaction in the log), forgotten when the session has not
  written for longer than the window.
- Permanent order on arrival, so an outcome is final as soon as a client replays it. No suffix
  reordering, no rebases, no forks.
- Arbitrary deterministic validation with optimistic, offline edits.
- A transaction is in the log once, and after the ones its author wrote before it: the store
  sees to it when it appends, so replay never meets a duplicate or a gap.
- No client clocks in any decision. All timestamps are stamped by the store.
- Commits upload only the state chunks that changed; a lagging client downloads only the chunks
  it lacks.

Costs:

- Shared editing needs the store. A document that is never shared uses an in-process store.
- The store trusts authorized clients: a buggy client can register a wrong head. Other clients
  detect it by hash, after the fact.
- A session that stays offline for longer than the window `W` while others write may lose its
  unsent work (with a backup hook): the store has forgotten enough to no longer tell whether it
  has it.
- Stale edits win if they validate, unless the author guarded them (`expect`, `expectMissing`,
  `expectPresent`, `setIf`, or a `text` operation). List items are named by position, or by an
  item key that finds the item wherever it is when the edit is applied. This is not a text CRDT:
  two authors editing one string at once reject each other.

### Vocabulary

| Term | Meaning |
| --- | --- |
| **Entry** | One appended record: `{ index, client, seq, bytes }`. `index` comes from the store. |
| **Transaction (tx)** | An atomic group of ops, identified by `(client, seq)`. Its ops are what a client puts in `bytes`. |
| **Receipt** | What the store has of a session: `{ seq, index }`, the number of its last transaction in the log and the index of that entry. |
| **Head** | The current commit record. Names a state (the key of its root chunk), the version of the code that committed it and the log index it covers through. |
| **Suffix** | Log entries after `head.through`. |
| **Cursor** | The highest index a client has processed, with every index before it. |
| **Chunk** | One blob holding part of the state tree, keyed by its hash. |
| **Window `W`** | How long the store remembers a session that does not write. A store setting. |

## 1. The store

The whole server contract. Everything it accepts as `bytes` is opaque to it, and so is what a
blob key names.

A client does not hold the store. It reaches it through a **connection** that carries these calls
over whatever transport the application chooses; the transport, and authentication, are outside
this design. `create`, `delete` and `getHead` are not part of that connection: the application
invokes the first two on the store itself, on behalf of whoever it decides may create or delete a
document, and `getHead` is what a reader on the server uses (section 5). A client learns the head
with `sync`.

| Call | Effect |
| --- | --- |
| `create(doc, root, codecId, version, incarnation, blobs[])` | Creates the document: head version 1, an empty log, the incarnation it is given, and `blobs`, permanent, in one step. Fails if it exists. |
| `append(doc, version, generation, incarnation, client, firstSeq, baseIndex, bytes[])` | Appends the transactions of one session that the log does not have, and pushes them. |
| `sync(doc, version, write, at, limit, clients[])` | The one call a client catches up with: the store says what the client is missing from where it is. |
| `subscribe(doc)` | Push of new entries and of head changes. Hints only: `sync` repairs anything missed. |
| `getHead(doc)` | `{ headVersion, root, codecId, version, through, lastIndex, requiredVersion, incarnation }`. |
| `commit(doc, version, generation, incarnation, expectedHeadVersion, root, through, keep[], drop[])` | Replaces the head, by compare-and-swap on its version. |
| `delete(doc)` | Removes the head, the log, and every blob of the document, and tells subscribers which incarnation was deleted. The id may be given to a new document afterwards, which has another incarnation (below). |
| `resetIncarnation(doc)` | Gives the document an incarnation it never had, after its data alone was taken back, and deletes the blobs that went up for it and no head keeps (section 5). |
| `putBlobs(doc, generation, incarnation, blobs[])` / `getBlobs(doc, keys[])` | Store several blobs, all or none, and fetch several in one call. |
| `touchBlobs(doc, generation, incarnation, keys[])` | Renews the expiry of the blobs under `keys` that no head keeps, as a `putBlobs` of them would, says which keys have no blob, and how long an unkept blob is kept (`keptForMs`). |
| `setRequiredVersion(doc, version)` | Sets the version the document requires, from the server, also to a lower one (section 7). |
| `resetGeneration()` | Gives the store a generation it never had, after its data was taken back (below). |

**`create`.** Returns the document. `root` is the key of the root chunk of the initial state, `codecId` says how
chunks are encoded (kept for the life of the document) and `version` is the version of the code
that created it, which is also the version the document requires. `blobs` are the chunks of the
initial state, `root` among them; they go in with the document, in the same step, so a `create`
that fails leaves nothing behind. `incarnation` is a random id (below).

**`append`.** The transactions `firstSeq`, `firstSeq + 1`... of the session `client`. The
ones the log does not have (Writers, below) are appended at consecutive indexes, all or none,
made durable, and then pushed to every subscriber, the ones of the connection that appended
them too. The answer has one shape whatever became of them: what the store has of the
session after the call (its receipt, or none), `sweptIndex` and the head version, as a `sync`
would say them: enough for an author that missed the push to know that it has to read. A call
that is refused writes nothing: for its `version`, or because the document is being upgraded
([section 7](#7-versions)), or for its `generation` or its `incarnation` (below).

**`sync`.** It says the version of the code that makes it and whether the client means to
write: the store raises the version the document requires with it, or answers only that a
newer one is required ([section 7](#7-versions)). Otherwise it answers, in one atomic step:
the generation of the store and the incarnation of the document (below), the last index of the log, the head if it is not the one
the client says it is based on, a gapless run of entries, the receipt of each session of
`clients` (the ones the client has transactions to send of; null for one the store knows
nothing of), and `sweptIndex` (below). The connection adds what the client may do through
it: whether it is read-only, and the largest entry the store takes. The run starts after the index the client has, or
after what the head covers when the client asks from the head, was on another generation or
another incarnation, or is behind what the head covers. Never a run with a hole, even when a commit lands during the
call. A client that knows no history of the document (below, "The incarnation") is also told the
keys of its permanent blobs, up to 4096 and to 256 KiB with the entries: those are the chunks of the
head, and the store knows them without reading any.

**`subscribe`.** Every push of entries and every `append` answer carries the current head
version (a number), so a client that missed a head change notices on the next message and
asks with `sync`, which brings the head when it is another one.

**`getHead`.** `through` and `lastIndex` are the numbers the store already tracks: what the
head covers and the last log index. Their difference is the number of uncommitted entries.

**`commit`.** If `expectedHeadVersion` is the current head version: replace the head (its `root`
and `through` are the ones given, its `version` is the one of the call), increment the head
version, mark
entries `<= through` prunable, make blobs in `keep` permanent, mark blobs in `drop`
deletable, forget the writers that have not written for longer than the window (below).
Otherwise refuse. Either answer carries the current head, so the client that committed adopts
its own head, or learns the one that won, without another read. Every subscriber is told of the new head (its head version and its
incarnation, not the head itself, which a `sync` gives), the ones of the connection that committed
it too. Refused, as `append` is, for its `version`,
its `generation` or its `incarnation`; while the document is being upgraded, the only commit taken is one that
covers the whole log ([section 7](#7-versions)).

**Blobs.** `getBlobs` gives one result for each key, in order, and only the first ones when
they add up to a lot (the caller asks again for the rest). `putBlobs` takes as many blobs at
most, all of them or none, and a single blob of any legal size. It is write-once: a put to
an existing key leaves the stored bytes untouched and, if the blob is not permanent,
restarts its expiry. A blob expires unless a commit (or `create`) keeps it. `putBlobs` and
`touchBlobs` are for a document that exists, and are refused, as `append` is, for their
`generation` or their `incarnation`: what went up for a document that is gone never lands in
the one that took its id.

The store checks only authentication, size limits, that `expectedHeadVersion` matches, that
`previous through <= through <= last index`, that every key in `keep` exists, that the root
of a head is a permanent blob once `keep` is applied, and that a write says the generation of
the store, the incarnation of the document and the version the document requires. The structure it understands is a handful
of integers and one key: `through`, the version a document requires, the version of the code
that made its head, the key of its root chunk, and what it remembers of each writer.

**Writers.** Next to the log, a document remembers its writers: for each session that wrote,
`{ seq, index, time }`, the number of its last transaction in the log, the index of that entry
and when it was written. And one number, `sweptIndex`, 0 in a new document: the highest index
among the writers it has forgotten. With them `append` keeps every transaction in the log
once, and in the order its author wrote them:

```txt
the store remembers the session, with seq as its last tx:
    firstSeq >  seq + 1     -> one before these is missing (out of sequence): nothing written
    otherwise               -> the first (seq + 1 - firstSeq) are skipped: the log has them.
                               The rest are appended
it does not:
    baseIndex <  sweptIndex -> it cannot tell whether it has them (expired): nothing written
    otherwise               -> all appended, whatever firstSeq is
```

Every one is answered `{ receipt, sweptIndex, headVersion }`: the receipt of the session,
`{ seq, index }`, as it is after the call (null when the store knows nothing of it), and
`sweptIndex`. They are answers, not failures: the call did what the log allows, and the answer
says what a `sync` would say of the session, no more. `baseIndex` is the index of the last entry the author had read when it
wrote the first transaction of the call.

A commit forgets the writers whose `time` is more than the window `W` old (a store setting,
`offlineWindowMs`, 90 days by default), and raises `sweptIndex` to the highest `index` among
them. No timer and no cap: a session costs one row while it writes and for `W` after.

`W` may be infinite (`offlineWindowMs: Infinity`): then a commit forgets nobody, `sweptIndex`
stays where it is, and no unsent transaction ever expires. The cost is that writer rows are
kept forever, one per session that ever wrote (about 57 bytes each in SQLite), so the store
grows with past sessions. It is a setting for a store that needs it, not the default.

> **Why an unknown session may start at any number, and when it may not.** If the log held a
> transaction of a session at index `J`, the store either remembers the session, or forgot it
> and `sweptIndex >= J`. A transaction written with `baseIndex` behind it is not in the log
> at an index `<= baseIndex` either way (its author would have read its own entry). So with no
> row and `baseIndex >= sweptIndex`, nothing of that session is in the log after `baseIndex`:
> the transactions are new and are taken. With `baseIndex < sweptIndex` the store cannot tell,
> and refuses.

**The generation.** A store has a generation: a random id, made the first time the store is
opened over its storage and kept in it, so every server over the same data reports the same
one. It answers one question for a client: "is what you hold a continuation of what I knew?".
Taking stored data back (restoring a backup of the storage, or of the blobs alone) is done with
every server stopped, and the store MUST come back with a generation it never had
(`resetGeneration`). Nothing else changes it. Taking one document back can instead give that
document a new incarnation (below). This is a contract of the deployment,
as the atomic batch is a contract of the client storage: the store does not check it, and
cannot notice that the data went back and the id did not. A deployment that breaks it is not
supported: a client that had read further than the store is at now stops, as a best effort,
and the others cannot tell (section 5). A connection SHOULD NOT live through
a stop of its server in silence: the calls in flight fail and the client is told it was
disconnected. One that does is not a way to write into the wrong history: every `append` and
`commit` says the generation it is for and is refused under another one ("historyMismatch"),
in the same atomic step that would have written, so
the client reads at once, and the `sync` it reads with says which generation the store is of. A store
whose generation is reset while it runs tells every subscriber to read.

**The incarnation.** A document has an incarnation too: a random id given to it by `create`.
It answers the same question for one document, where the generation answers it for the whole
store. A document deleted and created again under the same id has another one, so the clients
of the old one cannot take the new one for theirs, even when the version numbers of its head
and the indexes of its log repeat. Taking the data of one document back (restoring its head,
its log, its writers and its blobs alone from a backup) MUST be followed by `resetIncarnation`
(or done as a restore of the whole store is), which gives it one it never had, with nothing written to the document and nothing read of it in between (in one
transaction of the storage, so that the restored records and the new incarnation become visible
together, or with the document held from writes and reads until the call returns). That
is enough: the generation of the store, and the clients of its other documents, are left alone,
and the store goes on running. As the generation, it is a contract of the deployment that the
store cannot check. Every write (`append`, `commit`, `putBlobs`, `touchBlobs`) says the
incarnation it is for and is refused under another one ("historyMismatch"), in the same atomic
step that would have written; a `sync` from another incarnation (or another generation) is
answered from the head, with the incarnation there is, and raises nothing (the version the
document requires is raised only by a client of the document there is). An answer that a newer
version is required carries the generation and the incarnation too, and is given also to a
`sync` from another history: the client compares the history first, and stops with
"historyReplaced" before it looks at the version. So a client that knows
the history it is on says it in every `sync`, also when it asks from the head (a head version
and an index of 0: it holds nothing of it, or loads its head again); only one that knows none
asks from `"head"` alone. A `sync` may also say the incarnation it is for (section 5, "What a server decided is for one document"). The pushes
of what was written (entries, a head, a required version) say the incarnation it was written
to: a client on another one does not take them, drops the answers in course, and reads.
`resetIncarnation` deletes, in the same step, the blobs of the document that no head keeps:
what went up for the incarnation it had. It tells every subscriber to read.

Two more guarantees, both content-agnostic:

- **`keep` wins over an earlier `drop`.** A blob marked deletable that a later commit keeps (the
  state returned to an earlier value) becomes permanent again.
- **A head never names a missing blob.** A `commit` whose `keep` lists a key the store no
  longer has, or whose `root` is not a permanent blob once `keep` is applied, or a `create`
  whose `root` is not among its `blobs`, is refused ("missingBlob"); the client uploads again what is missing and retries. This closes
  the race between a blob's expiry and the commit that meant to keep it.

Covered log entries are deleted as soon as the commit lands. A client whose cursor is behind
`through` bootstraps from the head, which costs it only the chunks that changed.

Blob deletion is delayed by a grace period (default ten minutes), so a bootstrap in flight
against the previous head can finish. A bootstrap that still loses a chunk reads the head again
and fetches only what it lacks: chunks are keyed by hash, so the ones it already downloaded are
kept and a retry never starts from zero. The exceptions are chunks that may be wrong: the ones
that name a chunk that is missing are asked for again with it, and all of them when what they
build does not hash to the root.

> **Why no grace period for the log.** Keeping covered entries a little longer would only let a
> client that reconnects just after a commit learn the individual outcome of its own
> transactions (applied or rejected) instead of just the resulting state. That is not worth
> retaining data for: after an offline spell the application shows the current state, not a
> report per edit. A store MAY still delay log deletion; nothing in the protocol depends on it
> either way.

**Slow subscribers.** The only per-connection memory that can grow is the queue of entries being
pushed to a client that reads slowly. Whatever holds the connection caps it (default 1 MB): the
server end of the channel in front of the store, which is the layer that can see how much is unsent. Above the
cap it holds back the pushes of entries, heads and "behind" hints to that connection; the pushes
that a document was deleted or requires a newer version still go out. It looks at the queue every
250 ms, and once it is at or below the cap it sends one "behind" hint for each document whose
pushes it held back; the client catches up with `sync` and pushes resume. Nothing is lost,
because pushes are hints.

**Deliver or signal.** A client never polls: it reads when it is pushed an entry or told that
it may be behind. So the transport MUST either deliver a push or tell the client, at some
point, that it may have missed one (a disconnection, a "behind" hint). A link that can die
without an event is watched by the client end, which pings it when it is silent and replaces
it when the ping is not answered. A link that stays up and loses one message is watched too:
the server end counts the pushes it has sent on the link (one number per link, whatever the
documents), the answer to a ping says the count, and a client end that has counted another
number tells every document that listens that it may be behind. So a client end pings at
every beat while a document listens, and a lost push costs one beat at most.

A subscription the server end does not take is signalled too. A channel has a limit of
documents in use (section 10), and a subscribe over it is refused with a message that names
the document and the attempt: each subscribe carries a number of the client's, and the
refusal says which one it is of, so that one that arrives after the client unsubscribed and
subscribed again is not taken for the answer to the new subscribe. A subscribe that is taken
is not answered. The server end refuses as it reads the subscribe, so the refusal goes before
the answer to any call sent after it: the client end fails the `sync` calls of that document
still waiting (a load rejects with "unavailable"), tells its listeners that the pushes have
stopped (a loaded document is not live), and subscribes again with the next `sync` of the
document and after a reconnection. The refusal is not a push: it does not wait in the queue of
a slow subscriber and is not in the count above.

A call not answered in time fails, and a slow link is not a reason to fail it: while something
arrives, the answer may be behind it. So every message the client end receives, or piece of one that
it is putting together, starts again the time of the calls that wait. A call whose answer was lost
would then never expire while others are answered or pushes come, so a call stops getting time when
the server has had it for a whole call timeout with no answer on its way. The client end knows it by
the order of the link, and pings at every beat while a call waits. The first answer to a ping sent
after the call says that the server has the call by then. The answer to one sent a call timeout
later than that says that the server had that long to answer, since an answer sent before would have
arrived before. A ping carries the time it was sent, which its answer returns: one that is lost does
not shift the others. A ping sent only for the calls does not make a silence that follows it count
as a dead link.

An answer to a call starts again the time of the others by itself, also of the calls above, but not
of the ones made a whole call timeout or more before the one it answers. With the heartbeat off that
is the only thing that does.

A call made before the link is up waits for it, and its time starts again when it is sent. When the
link comes up the client end tells every document that it may be behind, except the ones whose
`sync` was waiting: it goes after the subscribe, so they missed nothing, and a load does not read
twice.

A long message to the server gets no answer until its last piece arrives. Meanwhile the server end
says that it is receiving, once per second at most, and that is what keeps the call, and the link,
from being given up.

**A storage failure is a doubt.** An `append`, a `commit`, a `delete`, a `resetIncarnation`, a
`setRequiredVersion` or a `sync` that writes, that the storage fails with anything but a refusal,
may have been done. The store answers
with the failure and tells the subscribers of the document that they may be behind, once per
stretch of failures: the first one is told at once, the later ones are not, and the first
`sync` that starts after the doubt and is answered ends the stretch (a `commit` that lands
does not: the one that made it does not read for its own head), with one more "behind"
if a failure was kept quiet meanwhile. A storage that is down is then read once per
subscriber, not once per failure.

**Pushes do not cross processes.** A store pushes to the subscribers of its own instance, and
only what was done through it. Several processes may share one storage for the data, but every
operation that produces a push for a document (`append`, `commit`, a `sync` that
raises the version, `delete`, `setRequiredVersion`, `resetIncarnation` and `resetGeneration`)
MUST go through
the one store instance that serves the sessions of that document. A deployment with more than
one instance per document forwards the pushes between them itself; without that, the clients
of the other instances learn of a change at their next `sync`, which nothing prompts.

**Sweeping.** Expired blobs are deleted for the whole store at once, whatever document they
were uploaded for and also when there is no such document: after every commit that lands (its
answer does not wait for the sweep to end; a storage that sweeps synchronously, as the SQLite
one, has done it by then), and from a timer. The timer is the only one the store has, and it
is set only while something is to expire: an upload, a renewal, a commit that drops blobs and the start of the store each ask for one
sweep a grace period later, so what nothing kept is deleted also when nothing else happens,
and a store nobody writes to has no timer. The sweep costs what expires, not what is stored.

**Resource profile.** Per connection: a socket, one subscription, and that bounded queue. Per
document: nothing in memory is required; the head, last index and the
writers live in storage (the default in-memory storage holds all of it in memory, and a reader
on the server holds the chunks and entries it read). The row of a writer that stopped writing
stays until a commit forgets it. Per transaction: one read and one write of its writer's row, one
append and one fan-out, with no parsing or hashing. Per commit: one compare-and-swap, an
existence check per `keep` key, a range delete of entries and one of idle writers.
Blobs can go straight to object storage through presigned URLs, so state bytes need not pass
through the server process at all.

**Confidentiality.** Encryption in transit (TLS/WSS) and at rest are properties of the transport
and the storage backend, not of this protocol. Because the store never interprets bytes, an
application can add client-side encryption later without any protocol change.

> **Why the store orders transactions.** Appending to a list makes the list position a
> permanent order for free, and synchronization becomes "entries after index N".
>
> **Why the store numbers them per session.** A retry of an append whose answer was lost
> would put a transaction in the log twice. Either every client tells the copies apart at
> replay, for ever, with a memory of every session that all of them must trim alike; or the one
> party that sees every append compares two integers before writing. The second leaves replay
> with nothing to decide about an entry but what its ops do.

## 2. Data model

Everything in this section is interpreted by clients only.

### Codec

A document has one `codecId`: the canonical encoding of its chunks and the hash function. It is
given when the document is created, the store keeps it, and every head of the document carries
the same one.

A client that does not know the `codecId` of a head MUST NOT read the document: it stops as it
does for a version it does not support (section 7), since a later library is what it needs.

**Document ids** are random (for example a nanoid) unless the application has a reason to pick
them. The id of a deleted document may be given to a new one: the new document has another
incarnation (section 1), so a client of the old one, online or loading from its local copy,
stops with "historyReplaced" instead of taking the new one for its own, and what it had not
sent goes to the discard hook (section 4).

### Value domain

The document value domain is strict JSON: objects, arrays, strings, finite numbers, booleans,
and `null`. These are rejected **at emit time**, before a transaction is persisted or sent:

- `undefined` as a field value, array element, or operand. Removing a field uses `delete`.
- Any operation that would leave an array hole: `delete` on an array index, and `set` with an
  index beyond the array length. `splice` removes elements or extends an array.
- `NaN`, `Infinity`, `-Infinity`, `-0`, and unsafe integers anywhere in a value.
- A value that would nest the document more than **1024 levels** deep (the root is level 1).
- An object key named `__proto__`: in a value at any depth; as the key of a `set`, `delete`,
  `setIf`, `add`, `text`, `expectMissing` or `expectPresent`; as the `keyField` of a `splice`;
  as a segment of a path; or as the field of an item key.
- An object key longer than **4096 characters**, in the same places. A key is written whole in
  the chunk of its object and in the path of every operation under it, so its length bounds
  both. Every other string is a valid key, the empty one too.

The operands that are only read when the operation is applied are left to replay: the key paths
of a `sort`, the amount of an `add` and the edits of a `text`. One that is not valid there fails
its operation, as below.

A transaction read from the log is held to the same domain when it is replayed: an operand outside
it (a program other than this library can write `1e400`, which JSON reads as `Infinity`), one
that would nest the document deeper than the limit, or an operation that carries the key
`__proto__` or a key that is too long in its value, its key or its path, fails its operation, so the transaction is
rejected by every client alike. A migration is held to it too: one that writes such a value is a
faulty migration.

The codec pinned by `codecId` MUST be canonical as well as lossless: object keys in a fixed order
(code-unit ascending) whatever the insertion order, one representation per number, and an
encoding that is total and injective over the domain above. Two clients holding equal states
MUST produce identical bytes.

> **Why.** A state read from chunks must equal the state a replaying client holds. A client that
> replayed would hold `[1, <hole>, 3]` where one that loaded the head holds `[1, null, 3]`;
> validators and hashes would then disagree forever. Rejecting at emit turns that silent
> divergence into a local error at the call that caused it.
>
> The depth limit is in the domain for the same reason. Hashing, copying and parsing a value
> recurse, and how deep each engine can go is its own: without a limit all clients agree on, a
> value one engine accepts stops another, or stops every commit.
>
> The key `__proto__` is out of the domain because JavaScript assigns it as the prototype of an
> object and not as a property: a copy that forgets this loses the value without an error, in one
> client and not in another. Refusing the key everywhere needs no special case anywhere. An
> application that keys a map by text people type has to refuse or escape that one string.

### Transaction

```ts
type Tx = {
  client: string // fresh random id per session (per tab); never reused
  seq: number // dense per client, starts at 1
  ops: StateSyncLogOp[]
  ver: number // the version of its author's code: the shape of the state the ops are for
}
```

`client` and `seq` are not in the bytes of the entry: the author says them to `append`, the
store keeps them next to the bytes, and gives them back with every entry. The bytes are the
format tag (below) and the JSON `[ops]`, or `[ops, ver]` when `ver` is not 1.

A restarted session takes a new `client` id. The previous session's unsent transactions stay in
the local outbox under their old id and are sent by the new session.

Every entry starts with a **format tag**: the library format its bytes are written in, one
byte. The first format is tag 1; tag 0 and an empty entry are no-ops. A library release that
adds an operation or changes the entry encoding raises it, and keeps reading every earlier tag
([section 7](#7-versions)).

Inside an entry an operation is written as a tuple, `[kind, path, ...]`, with a number for its
kind: the names of its fields are not repeated in every operation of the log, of the outbox and
of the network. The `StateSyncLogOp` type that applications see is not the encoding.

A transaction always travels inline, as one log entry; there is no blob path for transactions.
Entries have a maximum size, and `emit` fails locally above it. Large binary content belongs in
application-managed storage, referenced from the document.

The operation set includes `expect(path, value)`, which fails the transaction unless the value at
`path` deep-equals `value`. It is opt-in: an author uses it to make a stale edit reject instead of
overwriting a newer value. `expectMissing(path, key)` is its opposite: it fails the transaction
if the object at `path` has the property `key`, or the list at `path` an item with the item key
`key`. An undo uses it to put back a removed property or item only if nobody added it again.
`expectPresent(path, key)` is the mirror: it fails the transaction unless the property or the
item is there. An undo uses it to take out what an edit added only while it is still there, so
that a step of several operations is undone whole or not at all.

A `splice` may carry `keyField`, the property that is the key of the items it inserts (`""`:
the item itself). Applying the splice ignores it, and the codec keeps it; it is a key all the
same, held to the value domain at emit. It lets an undo find those items by key when the
splice inserted them by position or at `"end"`, after others inserted or removed around them.

Five operations say what the author means instead of the value the author saw, so that
concurrent authors do not undo each other: `move` takes an item of a list to another place as
the item is when the operation is applied (a removal and an insertion would put back the
author's copy of it), `sort` and `reverse` sort (by keys inside the items) and reverse the
list as it is by then, `setIf` sets a property only if what is there meets a condition (it is
missing, it is there, or it compares so with a value) and does nothing otherwise, and `add`
adds to the number that is there. A `sort` compares with a stable merge sort of its own and
folds only `A` to `Z` when the case does not count, so that every engine gives the same order.

A `text` operation edits a string in place: it names the string as `set` names a property,
and carries a list of edits `{ at, del, insert }` and a **guard**, the hash `H` (below) of the
whole string the edits were made on: the author's optimistic view, its own pending edits
included. It applies only if the string at the key hashes to the guard; otherwise it fails and
rejects its transaction, as `expect` does. The edits apply in order, each `at` a position in
what the previous ones left. Positions and lengths are UTF-16 code units; an edit that reaches
past the end, or puts a boundary between the two halves of a surrogate pair, fails, as does a
target that is not a string. Two `text` operations of one string in one transaction are two
operations: the second one's guard is of the string the first one left. Applied, it is a `set`
of the new string (what listeners and bindings get), and its inverse a `set` of the old one.
The undo manager does not write that `set`: it puts the old string back with a `text` operation
of its own, guarded by the string as the edit left it.

- The guard detects a string that changed, the way a Merkle hash detects divergence: a
  collision would apply the edits to another string, identically in every client, so it can
  make an edit land where its author did not mean, never two states.
- Its hash is defined by the entry format, not by `codecId`: changing it raises the format tag.
- Its cost is one hash of the whole string per operation in every client that applies it,
  once more in the author when the operation is made (about 1 ms per MB). An edit made on a
  string somebody else changed first is rejected, not merged: it is for strings one author
  edits at a time, however long, not for concurrent typing, which takes a text CRDT beside the
  document.

**Lists and failures.** An operation fails, and rejects its transaction, or does nothing, or
clamps, by fixed rules, so that every client does the same with it:

- A path or an operation that leads through a missing value, or through one that is not an object
  or a list, fails. Inside a list a path segment is a position, or an **item key**:
  `{ field: value }`, one property whose value is a string or a number, names the first item of
  the list whose `field` is that value when the operation is applied (`""` as the field names the
  item itself, in a list of strings or numbers). An item key that matches nothing fails, except in an
  `expectMissing`, which holds exactly then.
- `set` on a list replaces the item at a position, and appends at a position equal to the
  length; one beyond fails. `delete` of a missing property does nothing; on a list it fails.
- `splice` starts at a position (clamped to the length), at `"end"`, at an item (to remove it or
  insert before it) or at `{ after: itemKey }`. One that inserts nothing does nothing if it
  also removes nothing or starts at the end; one that inserts at the end appends.
- `move` takes the item `from` (a position, which fails at or past the length, or an item key)
  to `to`, a place in the list without the item, given as a splice start is: a position past the
  end is the end. An anchor that is the item itself does nothing.
- `addToSet` appends the value unless an item deep-equals it, and does nothing otherwise.
  `deleteFromSet` removes every item that deep-equals the value, and does nothing if none does.
- `expect` fails unless the value deep-equals. `expectMissing` and `expectPresent` name a
  property of an object or an item of a list by its key, and fail when there is no object or
  list there.
- `setIf` never fails on its condition: one that is not met skips the `set`. The conditions are
  `"missing"`, `"present"`, `==` and `!=` (deep), and `<`, `<=`, `>`, `>=`, met only between two
  numbers or two strings; a comparison is not met by a missing property.
- `add` fails when what is there is not a number, or the sum is not a valid number; adding 0
  does nothing. A `text` whose result is the string there does nothing.
- `sort` takes 1 to 16 keys, each a path inside the items (on a list only a canonical position
  leads somewhere: `"length"` and `"01"` lead nowhere), an order and whether the case counts. It
  ranks `null`, then `false` and `true`, then numbers, strings (by UTF-16 code unit), lists and
  objects; lists tie with lists and objects with objects. An item with no value at the key goes
  after the rest, in either order, and items that tie on every key keep their order.

An operation is applied the same in every engine whatever its size: a `splice` with more
inserts than a function call takes arguments in some engine is not applied through one.

### Head

```ts
type Head = {
  headVersion: number // which head of the document it is: one more with each commit
  root: Hash // Merkle root of the state; also the key of the root chunk
  codecId: string // the one of the document
  version: number // version of the code that committed it: the shape of its state, and the
  //              version every entry after it was written by, but for a tx inherited from
  //              an older local copy, which keeps its author's version (section 7)
  through: number // the log index it covers through
}
```

A head has no bytes of its own: a commit gives `root` and `through`, the store adds the rest
(`version` is the version the commit says, as every write does), keeps each field once and
returns them together. The genesis head covers nothing (`through` 0), has the root of the
initial state, and its `version` is the version of the code that created the document.

**Sharing a local document.** A document in an in-process store becomes shared by creating a new
server document whose genesis head is the local canonical state: `create` with its chunks as
`blobs`. Sequence numbers, the writers, and the log start afresh.

### State chunks

The state hash is a Merkle root over the state tree:

```txt
hash(primitive) = H(canonical encoding)
hash(array)     = H("a", hash of each element in order)
hash(object)    = H("o", (key, hash of value) pairs in code-unit key order)
```

- The `"a"` and `"o"` tags, and the tags of the group nodes below, differ from the first byte of
  every primitive's canonical encoding, so a node of one kind can never hash like another.
- `H` is pinned by `codecId` and is synchronous. Trust is cooperative, so a fast
  non-cryptographic 128-bit hash is sufficient: it detects divergence, not forgery.
- Each immutable node caches its hash in memory. Transactions share structure with the previous
  state, so hashing after a change costs only the changed paths, with one exception: a wide node
  on a changed path is a new node, and its groups are found again. A wide object made from
  another one compares their keys and hashes again only the buckets with a changed key; a wide
  array made from another one compares their elements by identity, takes as they are the leaf
  groups of it whose elements are the same and that still end where they did, and hashes the
  rest and the levels above them. Either way the result is that of hashing it from nothing. The
  cache is rebuilt with one pass on load and adds nothing to disk.
- The state is stored as **chunks**: a chunk is the canonical encoding of a subtree in which any
  child subtree above a target size is replaced by a reference to its own chunk. A string above
  that size is a chunk of its own as well, so an edit beside a long text does not upload the
  text again, and one that is long enough is stored in pieces (below), so that an edit of the
  text does not upload all of it either. A chunk's key is the Merkle hash of its subtree.

A commit therefore uploads only chunks whose hash changed, and a client fetching a head downloads
only chunks it does not already hold. A client MUST check that the value it assembles from
fetched chunks hashes to the root it asked for, and treats a mismatch as a failed fetch. The
root is a Merkle hash, so that one check covers every chunk under it; a chunk is not hashed on
its own.

### Wide nodes

An array or object with many small children would be one chunk, and one small edit would
re-upload all of it. Nodes above a child-count threshold are therefore split into groups, and
the split is part of the hash definition, so a group has a hash and can be its own chunk. Both
rules depend only on content, never on edit history: equal states always split identically.

| Node | Split rule |
| --- | --- |
| Wide object | Children are bucketed by a prefix of `H(key)`. A bucket with too many keys is split again on the next prefix. |
| Wide array | Boundaries are content-defined: an element closes its group when its hash meets a fixed condition (average group around 8 elements, with a hard maximum). The list of group hashes is itself an array and is split the same way if wide. |
| Long string | Cut into pieces with content-defined boundaries (below). Each piece is a chunk; the string is the list of their hashes, split into groups as a wide array's when there are more than 64. |

> **Why content-defined boundaries for arrays.** With fixed ranges an insertion shifts every later
> boundary, so every later group changes. Boundaries that travel with the elements confine the
> change to one group and the groups above it, up to the next element that closes a group by
> its content: a group that ends at the maximum size depends on where it starts, so in an array
> of few distinct small values, where elements that close are rare, an insertion may move the
> ends of the groups after it. This is the prolly-tree technique.

### Long strings

A string whose encoding is larger than the chunk inline limit, and that the rule below cuts in
more than one piece, is stored as its pieces, in order:

```txt
hash(long string) = H("s", hash of each piece in order)   // pieces, or groups of them
hash(piece)       = hash of the piece as a string          // a chunk of its own, always
hash(group)       = H("p" | "P", hash of each child)       // leaf or branch, as a wide array's
```

The cut depends only on the string, never on how it was built, and is byte-identical in every
engine (32-bit integer arithmetic only). Positions are UTF-16 code units:

- A gear rolling hash `h = (2h + gear[unit]) mod 2^32` runs over each piece, `gear[unit]` a fixed
  pseudo-random 32-bit number for each of the 65536 units (MurmurHash3's 32-bit finalizer of
  `(unit + 1) × 0x9e3779b1`). The value at a unit depends only on it and the 31 units before it.
- From the minimum of **2048** units on, the first unit at which the top 11 bits of `h` are zero
  ends the piece (one in 2048): pieces average about 4096 units.
- If none does before the maximum of **16384**, the piece ends after the first unit where `h` was
  lowest: a place the content picks too, so that a string that repeats itself (where no unit
  may meet the condition) is cut at the same places of what it repeats, and an edit does not
  move every later cut.
- If the string ends before the maximum and no unit meets the condition, what is left is the
  last piece, whole: before the maximum, only a cut that stays where it is however the string
  goes on is made.
- A cut between the high and the low half of a surrogate pair moves one unit on. The end of the
  string ends the last piece, which may be shorter than the minimum.
- A string that this cuts in one piece is one chunk, as a string inline would be. Pieces past
  64 are split into groups by the rule of wide arrays, with their own hash tags.

An edit of a long string changes the piece it falls in, and the next one when it moves the cut
between them; the cuts after it fall where they fell before. A commit after a one-character
edit of a few hundred KB of prose uploads 3 to 6 chunks, usually 3 or 4, about 2 to 25 KB. What bounds a string is
the size of one transaction (it can be written whole only up to the max entry size, and grows
past it through `text` operations) and the memory of the clients: no chunk passes the blob
limit, since a piece is at most 16385 units.

Thresholds and the boundary conditions are pinned by `codecId`. Those of `json-murmur128-5`,
the codec this library writes:

- `H` is the MurmurHash3 x86_128 mixing with seed 0, run over the UTF-16 code units of the
  text, two per 32-bit word; the last block is filled with zeros and mixed as a whole one, and
  the length mixed in at the end is the number of units. The hash is 32 lowercase hex
  characters.
- A chunk is JSON text. A subtree or a string whose text is longer than 4096 units is a chunk of
  its own; inside a wide node, a group or bucket longer than 256 units.
- Arrays and objects with more than 64 children are wide. An element closes its array group
  when the first 6 hex characters of its hash, read as a number, are a multiple of 8, or when
  the group has 32 elements. A wide object puts each key in one of 4 buckets by the first two
  bits of `H(key)`, and splits a bucket of more than 16 keys again by the next two bits, down to
  64 levels. The bits of a hex character are read from the highest. A split has its 4 buckets in
  order, the empty ones too.
- The hash tags are `"a"` and `"o"` for arrays and objects, `"g"` and `"G"` for the leaf and
  branch groups of a wide array, `"b"` and `"B"` for the leaf and branch buckets of a wide
  object, `"s"` for a long string and `"p"` and `"P"` for its groups. In chunk text, an array
  starts with a number that says what it is: 0 a list, 1 a reference to a chunk, 2 a group of
  elements, 3 a list of groups, 4 the buckets of an object, 5 the pieces of a long string.

## 3. Replay

A client processes entries strictly in index order: it accepts only the entry at `cursor + 1`,
whether pushed or read, and fetches anything else with `sync`. For each entry:

```txt
format tag newer than the client's         -> stop, as for a newer version (section 7)
decode fails                               -> no-op

tx.ver newer than the client's             -> stop, as for a newer version (section 7)
else                                       -> state = applyAndValidate(state, tx).state
```

The transaction of an entry is `{ client, seq }` as the store gives them with it, and the ops
and `ver` of its bytes. Replay asks nothing else about who wrote it: every transaction in the
log is there once, and after the ones its author wrote before it, because the store appends
no other ([section 1](#1-the-store)). So an entry has no outcome but what its ops do: applied
or rejected by an op or by the validator.

`applyAndValidate` applies every op to a copy-on-write draft, validates the final candidate
once, and on failure returns the input state. The validator is a pure function of the state
before the transaction and the candidate after it; every client holds the same two at a given
entry. Subtrees the transaction did not touch are the same objects in both states, so a
validator, or the client on its behalf, can skip them: a client may reuse the outcome of a
validator for a transaction that touches nothing the validator read. Only a rejection thrown
by the validator (an error marked as one) or a deterministic op error is a rejection. Any
other throw, of the validator or of anything else that breaks while an entry is applied, is a
**local fault**: the client stops (`"validatorFault"`) with its cursor unmoved and surfaces
it, whether the entry came in a push, in a read or from its local copy. It is never recorded as a rejection, and never retried as a
connection failure is. The entries read before it in the same answer are decided: they are
stored, the handles of the client's own transactions among them settle with their outcome,
and so do the ones a head covers that those entries say are behind it ([section 4](#receipts)). A transaction of the client in the entry of the fault stays pending: its handle
rejects with "stopped", as for any document that stops.

The order of the keys of an object is not part of the state: a client that applied an edit and
one that assembled the same state from chunks may hold them in different orders. A validator
MUST NOT depend on it.

Every branch above is a pure function of the head and the log, so every client reaches the same
decision for every entry. That decision never changes, with one exception: an upgrade decides
the uncommitted suffix once more, under the new version, and commits the result
([section 7](#7-versions)).

### Optimistic view

Own transactions not yet decided are replayed on top of the canonical state, in emit
order. When one is decided it leaves the overlay and its canonical outcome replaces the
provisional one in a single view update. When canonical state advances, the overlay is rebuilt
once per incoming batch.

When the entry read is the first pending transaction, applied on the state it was last placed
on, the client takes the state it already computed instead of applying it again, but only if
the bytes of the entry are the bytes it holds for that transaction. The log is what counts: a
client never sends a revisable transaction before it is fixed (below), but one that another tab
sent from the local copy in an earlier form is applied as the log has it.

A pending transaction written for a version that the version in force has made outdated
(section 7) is left out of the optimistic view from its first placement on.

**Revisable transactions.** An undo or a redo of a transaction that is not decided yet is
emitted as a revisable transaction: each time the overlay is rebuilt its ops are written again
from what the transaction it undoes does by then, on the optimistic state at its own place (the
canonical state and the pending transactions before it), and its bytes and the outbox's byte
count change with them. When the transaction it undoes is decided, the undo is written once
more, at the first time it is placed after that, and **fixed** there: from then on it is an
ordinary pending transaction. Until then it is not fixed, so the send stops before it. It is
fixed with no ops when a revision is already larger than the largest entry, or its final ops
cannot be worked out, fail an op or the validator, or change nothing, or when what it undoes was
rejected, discarded or decided as unknown: it keeps its sequence number, so that the numbers
stay dense, and does nothing; what was emitted after it is still sent. One that is hidden until
the store says what it has (section 6) is neither revised nor fixed by this client. A
transaction is never sent before it is fixed. Which edits an undo takes back, how they are
grouped and guarded, and what an unknown outcome does to them is the policy of the undo manager,
in [docs/12-undo.md](docs/12-undo.md).

## 4. Sending, retrying, and expiry

### Sending

A client sends its pending transactions in `seq` order: one `append` carries transactions of
one session, with numbers that follow, and says the number of the first and the log index its
author had read when it wrote it (`baseIndex`, kept with the transaction in the outbox). One
`append` is in flight at a time. The store appends the ones it does not have
([section 1](#1-the-store)) and answers with the receipt of the session.

A send stops before the first revisable transaction that is not fixed (section 3), whether it is
shown or hidden until the store says what it has (section 6): an undo goes
out only after the log decided what it undoes, so that it is written on what the log did and
not on what its author saw. What was emitted after it waits behind it.

A pending transaction leaves the outbox when the client reads its entry: that is when it is
**decided** (applied or rejected), and the application is told. A lost acknowledgement costs
nothing: the client sends the transaction again, the store skips it and answers with the
receipt, and the entry is read as any other.

### Receipts

The client keeps the last receipt the store gave of each session it has transactions of: its
own, and the ones whose outbox it inherited ([section 6](#6-client-storage)). It learns them
from `sync` (which is asked about the sessions of the pending transactions and answers at the
tip of the log), from the answers of `append`, and from the entries of those sessions it
reads. A receipt only moves forward; a `sync` that says the store knows nothing of a session
replaces it with "nothing".

A receipt `{ seq, index }` says that every transaction of the session up to `seq` is in the
log at `index` or before (but for the ones another tab handed over as expired,
[section 11](#11-accepted-limits)). Two things follow:

- **Not sent again.** A pending transaction with a number up to `seq` is in the log: it waits
  to be read, and is not sent.
- **Landed behind the cursor.** If the cursor is at `index` or past it and the transaction is
  still pending, its entry was not read: a head covers it. It leaves the outbox, decided as
  `{ kind: "unknown" }`: it is in the document or was rejected, and the entries that said
  which are gone. What it left, if anything, is in the state.

### Expiry and the window `W`

The store forgets a session that has not written for `W` (at the next commit after that), and
`sweptIndex` is the highest log index a forgotten session wrote at. A transaction **expires**
when the store can no longer tell whether it has it: it knows nothing of its session, and the
transaction was written before that index (`baseIndex < sweptIndex`).

```txt
W = 90 days. Alice edits offline on March 1, having read the log to index 40.

Nobody else writes; she reconnects in July         sweptIndex <= 40        -> taken
Ben writes entry 41 in March and keeps writing     Ben is remembered,
  now and then; she reconnects in July               sweptIndex <= 40        -> taken
Ben writes entry 41 on March 2 and never again;
  a commit lands in July, then she reconnects      Ben forgotten,
                                                     sweptIndex = 41 > 40    -> expired
same, but an earlier transaction of her session
  got in in May (she was online for a moment)      Alice is remembered       -> taken
```

- No client clock takes part: the store stamps when a session wrote, and compares at a
  commit. An idle document expires nothing, and neither does one whose writers keep writing.
- `W` costs one row per session that wrote within it, and nothing else. It can be long
  (default 90 days), and it is a setting of the store, not of the document.

### What is never sent

Once the log has been read to the tip, and before anything is sent, the client classifies its
pending transactions. The ones certain never to get in are dropped and handed to the discard
hook (below). A hidden transaction may be in the log already (section 6), and only the receipt
of its session tells: while the store has not been asked about the session of one, the client
asks with `sync` first, and classifies after the answer; until then no transaction of that
session is dropped. A `sync` names the sessions of hidden transactions it has not asked about
before the others, so that each answer settles at least one.

| Reason | When |
| --- | --- |
| `readOnly` | The server does not let this client write. All of them, but the ones of an append still unanswered. |
| `outdatedVersion` | Written for a shape of the state that the version in force has changed (section 7). Every transaction of that session. |
| `expired` | The store said it knows nothing of the session (in `sync`, or with no receipt in the answer of an append), and the first pending transaction of the session has `baseIndex < sweptIndex`. Every transaction of that session. |
| `outOfSequence` | The first transaction of the session the store does not have is expected at `receipt.seq + 1` (at any number if the store knows nothing of the session), and each next one at the number after. One above the number expected has a gap behind it: an earlier one that is neither in the log nor here (its stored record was lost, or another session that had inherited it had to drop it). That one and the later ones of its session; the ones before the gap are sent. |
| `tooLarge` | A transaction is larger than the `maxEntryBytes` the store says in its `sync` answer: the limit was lowered after it was written (`emit` throws for one made after). The store would refuse it each time, and the later ones of its session would have a gap behind them. That one and the later ones of its session; the ones before it are sent. Not one the log may already have (it is decided by reading), nor one of an append still unanswered. |

The answer of an append is taken with one rule, whatever the store did with the call: the
client notes the receipt (or that there is none) and `sweptIndex`, settles what the receipt
says is in the log behind its cursor, and reads if a transaction of the call is still pending:
one ahead of the cursor, out of sequence or expired, which the tip of that read tells apart and
classifies. An append refused with "tooLarge" for the size of an entry says the largest the
store takes (`maxEntryBytes`). If an entry of the refused call is above it, the client takes
that limit when it is below the one it knew (a read may have learned it while the call was on
its way) and reads, and the tip of that read hands over what does not fit; if every entry of
the call fits, the store refuses what its own limit lets through, and the client stops
(`"refused"`), as it does for a "tooLarge" refusal that says no limit (too many entries in one
call, a `commit`, `putBlobs` or `touchBlobs`) and for "invalidValue".

A `sync` refused as "unauthorized" stops the client (`"unauthorized"`). An `append` or a commit
refused so makes the client read-only, and it reads again at once (the read in course, which
may have been answered before the refusal, is replaced). By the contract, a connection that
refuses writes says `readOnly: true` in its `sync` answers from then on: the read keeps the
client read-only, and at its tip the pending transactions are handed over as `readOnly`. The
same contract makes the limit a "tooLarge" refusal says the one the `sync` answers say. The
client goes by the read after either refusal, with no wait and nothing counted: a connection
that breaks the contract makes it write and read again without end.

A session that drops transactions of its own continues under a fresh client id, with its
sequence at 1. Keeping the old id would leave a hole in its sequence, and everything after it
would be out of sequence. Dropped transactions are never renumbered under the new id: a copy
still in flight from the old connection could otherwise land next to its renumbered twin and
apply twice.

### The discard hook

Whenever a client drops local work that will never reach the document, it calls
`beforeDiscardLocalChanges`, synchronously, at the moment of the drop. Nothing of the document
waits for it: not the read that found out, not what is sent next, not `whenSynced()`. The
application can save a copy, create a version, or ask the user.

The transactions leave the document **before** the hook is called: they are out of the pending
ones and of the optimistic state, their handles are decided (`rejected`, reason `discarded`),
and the hook is given, in `optimisticState`, the state they were part of. So what the document
shows and what a handle says agree at every moment, and an edit made again from inside the hook
is made on the state without them, and is in the outbox before the client is live again.

Their records in the local storage are deleted whatever the hook does: return, throw, or
dispose of the document. What it returns is ignored. When is by whose they are. The ones the
session held as pending are in memory, so their deletion is asked of the storage before the
hook is called. The ones other sessions left in the storage (after a deletion or a replaced
history) are read first, handed over, and deleted in a transaction of their own after the
call: work that is only on disk is never deleted before it was handed over. So the
call is the one chance to keep that work: an application that saves a copy with something slow
and wants it to survive a tab closed half way keeps what it was given somewhere synchronous
first.

```ts
beforeDiscardLocalChanges(info: {
  reason: "expired" | "documentDeleted" | "readOnly" | "outdatedVersion"
        | "outOfSequence" | "tooLarge" | "historyReplaced"
  optimisticState: State | null // what the user was seeing when these edits were last shown,
                                // pending edits included; null if there was no state to
                                // show them on
  syncedState: State | null    // the document now, without them; null if it was deleted, or
                               // if this code cannot read it
  transactions: { id: StateSyncLogTxId; ops: StateSyncLogOp[] }[]
                               // each dropped transaction, in order: the id its handle had,
                               // and its operations
}): void | undefined
```

The hook is called once per reason, and more than once for a reason when some of its
transactions had been taken out of the view: the ones that were hidden when a head was read
(section 6) come with the view the user had before that head, one call per such head, and
the others with the view of now. A hidden one this session never showed (it was inherited)
comes with the view of now, which does not have it.

Each session hands a transaction over once, and no transaction is dropped in silence. One call
per transaction is not promised across the sessions of a device: two tabs that find out at the
same time read the same stored records, and a session that is still open holds in memory what
another one has already handed over and deleted from the storage, and a session that ends
between the hook and the deletion of the records leaves them for the next one. The `id` is
what tells a transaction handed over twice from two edits that do the same.

The application is free to emit any of the
operations of `transactions` again as new transactions, from inside the hook or later; they are then
ordinary edits made now. Some of
the dropped transactions may in fact have been applied long ago (their acknowledgement was lost
and the store has since forgotten their session), so an application that re-emits blindly can apply
an edit a second time. Comparing `optimisticState` with `syncedState` shows what is actually
missing.

## 5. Commits

Any caught-up client may commit. Triggers (local policy):

| Trigger | Fires when | `through` |
| --- | --- | --- |
| Count | The suffix reaches an entry count | Largest multiple of the **verify stride** (default 64) at or below the cursor; the cursor itself if the suffix holds no multiple |
| Bytes | The suffix reaches a byte size | Same |
| Idle | The suffix is nonempty and no entry has arrived for a while | The cursor itself, so the log is left empty |
| Explicit | The application calls `commit()` | The cursor at the moment the client is up to date and the transactions it had emitted when `commit()` was called are decided: for a call made offline or while catching up, that covers what was read since. Transactions emitted after the call are not waited for, and neither are entries that arrive after that moment. Each try commits the cursor there is when it runs; the call gives up after 8 tries that did not register a head covering that index |
| Leaving | The application calls `commit({ force: true })` with a nonempty suffix | The cursor itself, at once: no wait for a turn or for pending transactions. Best effort: the platform may not let it finish |

Every threshold is a default and configurable per client ([section 10](#10-defaults)). The
library is platform-agnostic (browser, Node, native) and detects no lifecycle event itself: the
application MAY make the Leaving call from whatever its platform offers, such as the page
becoming hidden, the app going to the background, or a process shutdown signal. It is worth it
when something reads the document [without a validator](#reading-a-document-without-a-validator),
or when the validator is slow and a long suffix would make the next open slow. Otherwise it
uploads chunks the next commit may replace, for a suffix the next client replays in no time.

The byte size of the suffix counts the entries after the head's `through` and nothing else: after
a commit on the stride, only the entries past that multiple remain counted. A client that adopts
a head for an index it holds no snapshot of does not know the exact count; it uses the closest
one it knows below, so it can only commit early, never late.

A client runs one commit at a time. A trigger that fires while a commit is in course does not
start another: the triggers are looked at again when that commit ends.

1. Pick `through` as the table says.
2. Take the canonical state at `through`. Compute its chunks and upload those the previous head
   did not have, one batch after the other: none goes up once one failed, or once the commit
   can no longer be made. First `touchBlobs` asks which of them the store lacks (another
   commit, or an earlier try of this one, may have put the rest) and renews the others; only
   the lacking ones go up with `putBlobs`. While they go up, the client renews what is already
   there with `touchBlobs` every third of the time the store keeps an unkept blob (the
   `keptForMs` of its answer, 100 ms at least), until the uploads end. An upload may then take
   any time: what went up first does not expire before the commit that keeps it, and what
   expires anyway is missing at the commit, which uploads it again. The grace period has to be well above the time one batch, or one renewal, takes.
3. The head is its `root`: the Merkle root of that state.
4. Call `commit` with the version of the code, the generation and the incarnation, the head version the client
   based itself on, `root`, `through`, `keep` = the keys of every chunk the previous head did not have (also the ones the
   store already held), and `drop` = the chunk keys reachable from the
   previous head and not from the new one. Reachability is over the tree of a head as a whole: a
   chunk that left one place but is still referenced from another is not dropped.

A head carries nothing about who wrote what: that is in the writer rows of the store
([section 1](#1-the-store)), which outlive the entries a commit drops. The same atomic step that
swaps the head forgets the writers idle for longer than `W` and raises `sweptIndex`.

To compute `drop`, the client knows the keys of every chunk of the previous head, and drops
the ones that are not keys of the new trees. It always has them: it read or wrote that head, or
fetched its state as it took it in place ([below](#verification)).

**Whose turn.** The Count, Bytes, and Idle triggers fire in every caught-up client at about the
same moment. When one does, the client that wrote the entry at `through` SHOULD commit at once.
Every other client waits a random delay (default 5 to 30 seconds) and commits only if the head
has not changed by then. The preferred client is known to all from the log alone, was online
moments ago, and is caught up; if it has left, or the entry is not a transaction, the delay is
the whole cost. This only avoids duplicate uploads: correctness never depends on it. Explicit and
Leaving commits are requested of one client, which commits without a turn. Clients configured
with different thresholds simply fire at different times: the first one commits, and the others
find nothing left to do.

If the swap is refused because the head version moved, another client committed first. The
client reads the new head and carries on; nothing needs to be undone, and chunks it uploaded
simply expire if unused. If it is refused because a `keep` key is missing, the client uploads
that chunk again and retries the same commit, twice at most. Either answer carries the head, so
a client whose commit landed adopts its own head from the answer.

> **Why a stride.** Two clients that pick the same `through` produce byte-identical heads and
> chunks, so a lost race wastes nothing. It also lets other clients check a commit: while
> replaying, each client records its Merkle root at every stride boundary, which costs only the
> changed paths.
>
> **Why commit off the stride when idle.** A document nobody is editing then consists of a head
> and its chunks, with no log. Opening it needs no replay, and its full state can be read by
> anything that can assemble chunks, with no validator. An off-stride commit loses only the two
> benefits above: a racing client may upload chunks that go unused, and clients already past
> that index cannot check it. Both matter least exactly when the document is idle.

### Verification

A client that receives a head for a `through` at which it recorded a root compares the two. It
keeps the roots of the last 16 stride boundaries it replayed (none while it upgrades), and a
head for exactly its cursor is compared with its current state, also off the stride. A
mismatch means deterministic replay disagreed somewhere. The client reports the `divergence` fault,
and then adopts the head, because the registered head is canonical by definition.

What a client already past `through` does with a new head whose `version` is its own version:

| Case | Action |
| --- | --- |
| Root recorded and equal | Nothing. Its state already is the head's. |
| No root recorded there (off-stride commit behind the cursor, or a boundary too old) | It fetches the head's state (the chunks it does not hold, checked against the root) to know its chunks, and takes it in place: its own state and cursor stay where they are. It cannot check, and relies on replay being deterministic. If a commit retired its chunks meanwhile, the read asks for the head there is then, 4 times at most, and takes it in place too. Any other fetch that fails fails the read, as a lost connection does, and the next read does the same; it never starts again from it. If the client took a later head while it fetched (the answer of its own commit came back), the head fetched is not taken and the read asks again. |
| Root recorded and different | The `divergence` fault, then restart from the head. |

A head whose `version` is newer than the client's stops it, and one whose `version` is older is the
head of a document to upgrade; both are the subject of [section 7](#7-versions).

To **restart from the head** is to reset canonical state to it and replay the
entries after `through` again. A rejection the application was already told of is not told
again when its entry is read a second time. A client MUST therefore learn of every head change, which is why
the store reports the head version on every message.

### A restored store

**A store restored from a backup** holds a log and a head that are not a continuation of what
its clients saw, and comes back with another generation (section 1). **A document restored on
its own**, or deleted and created again under the same id, is in the same case for that
document alone, and has another incarnation. The pair of the two ids is the **history** of the
document. Every `sync` is answered with both, and a `sync` is the first thing a client does on
every connection (section 7); every write says the history it is for, and is refused under
another one. A restored store whose head, last index and last entry equal the old ones is
noticed all the same: only the ids are compared. A history other than the one it knew means
that nothing it holds is part
of what the store has now: not its state, not its cursor, not its pending transactions, whose
sequence numbers follow ones the store may never have seen. **A document is of one history
from its load to its end**: one that is answered with another history stops, as one whose
document was deleted does, and the application loads it again. In one synchronous step:

1. it settles its pending transactions as discarded, and empties its outbox;
2. it stops, with the reason `"historyReplaced"`: its timers, the read, the append and the
   commit in course end there, and the local writes still queued are dropped (the one in
   flight is waited for and never retried);
3. it calls the discard hook with the transactions it had pending and the view the user had.
   There is no state now to give: the document does not have the one of the store. They are
   **not sent**: they were made on a document that no longer exists;
4. in one transaction of the local storage, it reads the outbox records of the histories it
   knew that are not the one of the store (the one it was on, and the ones it found when it
   loaded), and deletes every record of those histories but two kinds: the outbox records of
   transactions other sessions left there, which it hands to the hook once that transaction
   is done, and records of an entry format newer than its own, which it cannot read and leaves
   for code that can. Then, in a second transaction and only if it handed something over, it
   deletes the records it handed over. Each of the two is tried twice. Chunks are of no
   history and stay for whoever writes the copy next. A history it did not know is not
   touched: a store restored twice may have another session writing under the newest one
   already;
5. it reports that the history was replaced, while the application still reads the old view.

The listeners of the status hear of it (it is not a fault) after the first transaction has
been asked of the storage, so a `load` the application starts on hearing reads the local copy
behind the cleanup, and starts from the store. Asked is not done: when a write of the
document that stopped was in course the cleanup waits for it, and a storage is not required
to serve a read behind a write that was asked before it. So the contract is that a document
loaded again may stop once more for the same reason, and the application loads again each
time: a load that reads a copy of the old history (the cleanup had not run yet, another
tab that was offline put it back, or the cleanup failed) resolves with what that copy shows,
is answered with the other history at its first `sync`, and stops in the same way, asking
for the cleanup itself. Nothing is lost by the extra round; the hook may be given the same
transactions again, with the same `id`s. Waiting for `whenPersisted()` of the document that
stopped (it does not say whether the cleanup failed: a fault does) before loading saves the round when the cause was its own write in course; it is
optional, and the load does not wait for it by itself: an open would then wait behind a write
that hangs, and no wait covers another tab or another instance of the storage adapter.

A document that is still loading when it is told that it may be behind (the connection came
back, the store was restored) applies no entry of the answer it has in hand: it asks again
first, and stops there if the history is another one. It hears pushes only once what its local
copy has is taken (at once without one): the read that a push would replace is the read of the
disk then, whose answer, the outbox included, is never dropped, also when the push comes from
inside `subscribe`. So its subscribers are shown nothing
of a history that was replaced while it loaded.

A session that was never on the old history has nothing to stop for: one that loads without
a usable local state learns the history from the store, takes the outbox records of that
history, and at the tip hands to the hook what earlier sessions left under the others, in
the same transaction as above, with the state it has now. If it stops before the tip (newer
code required, for instance) it hands them over then.

Nothing has to be decided per transaction, and no transaction is ever sent under two ids. What
this gives up: after a restore the application has to load the document again, and edits made
offline before a restore are not sent by themselves.

**A document that is not there.** A `sync` for a document the store does not have answers
`notFound` with the generation alone: there is no document to have an incarnation. Of the
same generation the client was on, the document was deleted: the client stops with
`"documentDeleted"`. Of another one, a backup from before the document existed was restored:
it stops with `"historyReplaced"`. A deletion is also pushed to the subscribers of the
document, with the incarnation that was deleted. A client on another incarnation (it already
reads the document created again under that id, and the push of the deletion of the one before
reached it late) does not stop: it drops the answers in course and reads, and its `sync` says
where things are. So a client that was connected when its document was
deleted stops with `"documentDeleted"`, and one that was not, and finds another document under
the id when it reads, with `"historyReplaced"`: which one it gets depends on timing, and an
application does the same for both (load again, or leave).

A write refused for its history ("historyMismatch") is not a failure of the network: the
refusal says the history the store is on (its generation, and the incarnation of the document
under the id, none if there is none), and a client told another one than its own ends at once,
as when a `sync` says it (`"historyReplaced"`). A refusal that says no history (a protocol
server whose decision was for another document, below), or the client's own, is handled as a
failure of the connection, with its backoff, so it never reads in a loop.

**What a server decided is for one document.** A server that serves a document over a channel
decides, once per document and channel, what that channel may do with it (`access`). The
protocol server reads which incarnation is under the id before it asks, and binds the
connection it takes from that same store to that incarnation (or to none): it says it in every
`sync` (`expected`, none for a document that is not there), which the store refuses under
another incarnation ("historyMismatch") in the step that reads, before anything is raised; it
reads the incarnation again once the blobs of a `getBlobs` are read, and refuses the answer
("historyMismatch") if it is another one (and refuses one bound to no document without
reading); it passes on no write stated for another one, and forwards no push of another one
(it sends a "behind" instead). When the document under the id is another one (its deletion is
pushed, a call is refused for its history, a push or an answer is of another incarnation) it
lets that decision go, and the next call asks `access` again: a `sync` is asked again through
the new one, a write or a `getBlobs` is answered "historyMismatch". A client subscribed to the
id is subscribed again through that next call (any call for the id), and is sent a "behind" so
that it makes it (not after a deletion it was pushed, nor for an id with no document, which a
client answering "behind" with a `sync` would read in a loop). A refusal of `access` is not
kept: the next call asks again. Nor is a decision kept once the channel is not subscribed to the
id, has no call for it unanswered and has no session joined to its ephemeral state: the next
call asks again. So rights given for a document never serve the one created again under its id.

A change of the rights to a document that stays is not seen this way: the application says it
(`recheckAccess`, on the protocol server of each channel of that user). The decision is let go
of at once, and `access` asked again:

- The client, if subscribed, is sent a "behind".
- A call that had not reached the store, and a `sync` or a `getBlobs` that had not been answered,
  are asked again with the new rights, without waiting for what `access` was asked before. A
  `getBlobs` whose document stopped being under the id while it was read is answered
  "historyMismatch". A write already in the store finishes.
- The sessions joined to its ephemeral state are paused, not taken out: nothing goes through them
  until `access` answers, and the others go on seeing them. If it fails, those of a client that
  is subscribed wait for it to read again, and the others leave as lost until the next ping. Once
  it answers they join again, which brings the whole list, or leave if it refuses or the
  document is of another incarnation.

When a document is deleted, restored or created, the store takes every session out of its
ephemeral state and pushes each one "ended", so none passes to another document under the id. The
protocol server then asks `access` again, also if it was being asked: what it was going to answer
may be for the document that ended. The sessions of a client that is subscribed wait for it to
read and know; the others join again at the next ping, if `access` allows it. A session that joins
for the first time was in no document that could tell it, so the server reads the incarnation
again before it joins.

**Restoring one document** is done as section 1 says ("The incarnation"). Its clients stop as
above, at the `sync` that `resetIncarnation` asks them for. A commit that was uploading for the
old incarnation lands none of its chunks in the restored document: what it uploaded and no head
keeps is deleted with the reset, and the rest of its uploads and the commit are refused.

**A store that went back and kept its generation is not supported.** That is a mistake of
the operator, the store cannot tell, and nothing below is a guarantee: what a client does
then is best effort, and the document may end up wrong (below). A client that had read
further can sometimes tell: every `sync` answer is compared
with where the client was when it asked, and one of the same generation whose last index is
behind the cursor, or whose head is of a lower version or covers less than the one the
client holds, says that the data went back. The same holds for a document taken back on its own
and not given a new incarnation. That client stops with `"historyReplaced"` too,
and what it does with its unsent work depends on whether it has somewhere to keep it:

- **With a local copy**, nothing is handed over. In one transaction of the local storage the
  head and the entries of the history are deleted, the outbox records of transactions
  that were already decided are deleted, and every other outbox record (with the ones still
  in memory) is written with `baseIndex` 0: nothing is known any longer of the log it was
  written on. They stay undecided: their `whenDecided()` rejects with "stopped", as for any
  document that stops. The document that is loaded next starts from the
  store, and sends them as any inherited outbox, or hands them to the hook as expired when
  the store has forgotten any writer (`sweptIndex` above 0, section 4).
- **Without one**, or when that write fails, the transactions are handed to the hook as in a
  replaced history.

Two things follow. An inherited transaction whose `baseIndex` is ahead of where the local
copy (or the store, at a load without one) gets to was written by a session that has not
found out yet: it is unresolved (section 6) until a `sync` has said. And a transaction whose
author had, after the backup, an earlier one that the store took and then lost, follows a
sequence number the store no longer has: the document that is loaded next hands it to the
hook as `outOfSequence`, and does not send it.

What is not noticed:

- A store that went back while no client had read past the point it went back to, and a
  client that loads afterwards from nothing. They are on the history there is.
- A store that went back and whose log has grown past the cursor of the client again before
  it reads. Nothing looks behind, so the client applies the new entries on a state made of
  the old ones, in silence:

  ```txt
  head through 64. Alice reads to 100 and goes offline.
  The store is taken back to 80, same generation. Others, who never read past 80, append to 110.
  Alice reads from 100: last index 110, same head. She applies the new 101..110 on the old 81..100.
  If another client commits, she finds out at that head (the `divergence` fault) and starts again from it.
  If she commits, her state is the head: the others report the `divergence` fault and adopt it.
  ```

The way to restore is `resetGeneration`, or `resetIncarnation` for one document; a deployment
that cannot guarantee one of them is called does not restore under clients.

### Trust

Transactions are never trusted: every client validates every entry, and an invalid or garbage
entry is a no-op for all of them. Two acts are trusted:

- **Registering a head.** A wrong head, or a wrong `drop` list, damages the document for everyone
  who loads it afterwards.
- **Requiring a version.** A `sync` of a client that writes and says a version no released
  code has, or an entry with such a format tag, stops every client until such code exists or,
  for the version, until the deployment lowers it on the store.

Both are accepted. The store keeps nothing extra to guard against it: no retained history of old
heads or covered entries, and no confirmation round before a swap. Divergence is detected, not
prevented or automatically resolved. A connection is either read-only or may do
both: whoever may append may commit, so write access is given only to principals the deployment
trusts. A client whose connection becomes read-only drops what it has pending, but
only after it has read the log to its end: some of it may have got in before. What is in an
append that has not been answered is not dropped with the rest: it may get in still, and its
answer says.

### Catching up

| Situation | Action |
| --- | --- |
| Cursor at or after `head.through`, on the head the client is based on | `sync` answers with the entries after the cursor. |
| Cursor at or after `head.through`, and the head is another one | `sync` answers with the head and the entries after the cursor: the client checks the head against what it has, keeps its cursor and replays the entries. |
| First open, or a cursor behind `head.through` | `sync` answers with the head and the entries after `through`: fetch the chunks not held locally, set the cursor to `through`, replay the entries. |
| The chunks of the head it was answered are not there, or their read is refused for its history | A commit retired them while they were read, or another document is under the id now. The client asks again from the head, with the same `sync`, and the answer goes through the same checks as any other (the history, the version, what the client may do): there is no second way to read a head. After 4 reads of a head that failed so, the read fails as one that the connection lost, also when the answers were the same head each time. |

It is one call either way: the client says where it is, and the store says what it is missing
from there. A run cut short (the client asks for 500 entries at a time; the store gives 1000 at most, and
4 MB) is followed by another `sync` from its end.

**The chunks are not discovered level by level.** A chunk names its children, so a client that
followed only that would wait for one answer per level of the tree, whatever the size of the
document. The keys that come with the `sync` are asked for from the start, together with the
root. They are a hint and nothing rests on them: the client still goes from the root to every
chunk it names, asks for the ones the hint left out, and checks the value against the root. A key
of the hint that the root does not reach costs its download, which the read waits for, and nothing
else, also when its blob is gone or is not a chunk. A client that knows its history gets no keys: it
has a state, or it asks again after a read that failed, with the chunks that had come, and the root
tells it which ones it lacks.

A client's own transactions covered by a head it bootstrapped past leave the outbox as
`{ kind: "unknown" }`, by their receipt ([section 4](#receipts)). Per-transaction outcomes
are therefore a best-effort signal, available when the client replayed the entry itself, and
an application MUST NOT depend on receiving one for every transaction.

### Reading a document without a validator

The state named by a head can be turned into plain JSON by anything that knows the chunk format:
fetch the root chunk, decode it, and replace each chunk reference by the decoded chunk it names,
recursively. No operation is applied, so no validator and no application code is involved. A
server-side reader (an export endpoint, a search indexer, a backup job) needs only this.

What such a reader returns is the state as of the last commit. `getHead` also returns `through`
and `lastIndex`, so the reader can report how many entries its answer does not include:

| Document | Reader gets |
| --- | --- |
| Idle, just after `commit()`, or after the last client left and its Leaving commit finished | The exact current state; zero entries behind. |
| Being edited | The last commit, some entries behind. |
| The last client left before committing (closed, crash, lost network) | The last commit, until a client opens the document again and commits. The entries are safe in the log; only this reader cannot apply them. |

So a reader always has the document as of the last commit. Like a bootstrap, a reader that loses a
chunk to a commit made meanwhile reads the head again and goes on against the new one.

### Reading the current state without being a client

The tail needs the application's code, but not a client. Everything replay takes is in the
store, and replay is a pure function of it (section 3):

```txt
snapshot = head info  +  the chunks the head names  +  the log after `through`
state    = replay( snapshot, the schema of the reader: version, migrations, rules )
```

The store builds the snapshot as opaque bytes. The head info it reads first is the cut: the
snapshot carries the head (its `version` included), the required version and the `lastIndex` of
that read, and the log up to that
index and no further, so the pair it returns is one the store actually had. It starts again
only if a commit lands in between. Whoever holds the application's code (another service, a client over plain HTTP)
turns it into the state with no connection, synchronously, and by the same replay a client
runs: migrations and validator included.

Such a reader **makes no `sync`** (section 7): it requires nothing of the document and
stops nobody. It refuses a snapshot whose required version, head `version` or any `tx.ver` is
above its own. When it is newer than the head of the snapshot, it does in memory what a
client that upgrades the document does (section 7), and commits nothing: what it returns is
the document as its version decides it, which is what every client will show once a client
of that version has upgraded it, and may differ until then from what the older clients show
for uncommitted entries.

It writes nothing: it does not commit, so each read replays the suffix again. The result can be
cached by (`generation`, `incarnation`, `headVersion`, `lastIndex`, `requiredVersion`).

The assembled JSON can be cached by head version. Clients never upload a full snapshot: the
chunks already are one, stored without repeating the parts that did not change.

## 6. Client storage

| Part | Contents |
| --- | --- |
| State | Only what the store said: a head (its state, as the chunks the store has) and the log entries after it, under the history of the document (the generation of the store and the incarnation of the document). Nothing a client worked out is stored, so any version of the code reads it: on load the client starts from that head and replays the entries, exactly as it does with what a `sync` answers. |
| Outbox | Own transactions not yet decided, under the history they were made on. Grows while offline, with no limit by default; should be capped by the application. |
| Cursor | Not stored: it is the head's `through` plus the entries that follow it without a gap. |

The storage is a set of records written in batches, and a batch MUST be atomic: every record of
it is stored, or none is, also when the process ends half way. The state is kept as many records
that only make sense together, so a storage that can keep half a batch is not a conforming one.
A client survives what it can of a copy that does not hold together (below), but does not
promise to.

Several sessions of one device (tabs) may share that storage. The head is stored as its
chunks, and a session writing one MUST work out which chunks to add and which to delete from
what the storage holds, read in the transaction that writes, never from what it remembers
having written: another session may have deleted a chunk since.

**The records.** A record is bytes under a key, and a write is planned from the keys alone, so
everything a write has to know about what is stored is in the keys:

| Key | Record |
| --- | --- |
| `h/<generation>/<incarnation>/<head version>` | A head of the store: its root, `through`, the version of the code that committed it and the codec id; and the pending transactions it does not cover (below) |
| `e/<generation>/<incarnation>/<index>` | A log entry |
| `o/<generation>/<incarnation>/<client>/<seq>` | An outbox transaction |
| `c/<hash>` | A chunk of the state of a head, shared by whatever head uses it |

`<generation>/<incarnation>` is the **history** the record is of, and it is compared whole:
two histories are the same only when both ids are. Neither id has a `/` in it (the store
refuses to give one that has).

A load uses the local state only if there is exactly one head record; then it puts the state
of that head together from its chunks, replays the entries of that history that follow
`through` without a gap, and takes the outbox records of that history. A head of an older
version of the code is a document to upgrade (section 7), as it is when the store answers
with it; a head this code cannot read is not used. Outbox records of another history are neither
applied nor deleted while offline: the session cannot know which history is current until
the store says it. Without a usable head the client starts from the server, and learns
the history there before it writes anything.

**The outboxes.** Each session writes its unsent transactions under its own client id, and a
session that loads takes as its own the ones earlier sessions left under its history: it
**inherits** them. They keep the client id and the sequence number they were made with, so a
transaction that two sessions both send is still one transaction to the store: the writer row of that id takes it once. A
session opened with the `readOnly` option inherits nothing and leaves them for one that can.
A record written in a newer entry format, or by a newer version of the code (`ver` above its
own), is not inherited either: it is left for code that reads it. An outbox record carries,
before the bytes of the transaction, a **stamp**: the clock of the device, and never a value
that is not above every stamp the document has given or has read from the storage. The
outboxes of several sessions are taken in the order of their oldest stamp, and of their client
id when those are equal, so what an earlier session wrote is sent before what a later one did,
also when the clock went back in between.
The stamp orders records of one device and nothing else: no decision about a transaction
depends on it.

```txt
entry record   [f64 seq][u32 client length][client, UTF-8][bytes of the transaction]
outbox record  [f64 stamp][f64 baseIndex][bytes of the transaction]
```

`baseIndex` is the cursor of the session when it made the transaction, the number `append`
compares with `sweptIndex`, and it never changes. The bytes change only for a revisable
transaction (section 3): its record is written again, with the same stamp and `baseIndex`,
each time the overlay is rebuilt (the transaction is placed again, or fixed), if its ops
changed since it was last written and only if the record is still there. The head record also holds what the server let the session that
wrote it do (read only, the largest entry), so that the next open knows without the network.
A batch that
persists an entry also deletes the outbox record of that entry's client and sequence number,
so a transaction read back from the log is never both in the state and in an outbox.

**An outbox transaction the head may cover.** That deletion and the head are written by
whatever session gets to each, so a load may find a head and, in an outbox, a transaction the
head already holds: its session sent it and ended before its record was deleted, and another
session wrote a later head. Shown on top of that head it would be applied twice, and offline
nothing corrects it. Only a transaction written before the head can be in it: one whose
`baseIndex` is at or after the head's `through` was made on a log the head already covered, and
is treated as always, with one exception: an inherited one whose `baseIndex` is ahead of where
the local copy gets to (or the store, at a load without one) starts unresolved, as below
([section 5](#a-restored-store)). For the others:

**What is stored with a head** is the pending transactions it does not cover (`uncovered`):
for each author with a shown transaction written before the head's `through`, the lowest
sequence number shown. A session writes it from what it shows when it writes the head, and the
transactions it knows to be in the log behind the head (by the receipts of the answer that
brought it, or by the entries read with it) leave the disk in the batch that writes it. Those it
knows by the answer leave the outbox and the view before any listener hears of the head, so a
listener that ends the read there leaves none of them on disk.

**At load**, after the entries on disk are replayed (an author's entry among them is a
receipt, which settles what it covers), an inherited transaction written before the head is
shown when it is at or after the `uncovered` number of its author, and is **unresolved**
otherwise, until the first `sync`.

**At a jump** (a head read while the document is loaded, when the log between the cursor and
the head is not read) the receipts of the answer that brought the head decide (section 4), for
every pending transaction written before what the head covers that this session has put in an
`append` or inherited. A transaction that was never in an `append` stays shown only in a
document without a local copy: stored, another session of the device may have taken it and
sent it. The receipts are of that answer and no other: a receipt of an earlier answer says
nothing of what got in since, which the head may cover.

| What the receipts say of its author | The transaction |
| --- | --- |
| A receipt, and the transaction is later than it | Is not in the head: shown, and sent as any other. |
| The store had nothing of the author, and had forgotten no author since its `baseIndex` (`baseIndex >= sweptIndex`) | The same. |
| A receipt that covers it, with the cursor at or past the receipt's index | Is in the log behind the cursor: it leaves the outbox, decided as unknown (section 4). |
| A receipt that covers it, with its index ahead of the cursor | **Unresolved**, until the log is read up to that index. |
| The author was not asked about | Unresolved. What an earlier answer said of that author is forgotten: it says nothing of this head, and the author is asked about again. |
| The store had nothing of the author, and may have forgotten it (`baseIndex < sweptIndex`) | Unresolved: it may be in the head, and nothing can tell. It stays hidden while offline, and at the tip, live, it is handed over as expired. |

An unresolved transaction is pending and counted as such (`hiddenTxs` in the status says how
many there are), but it is not in the optimistic view and is not sent. The first `sync` asks
about the authors of unresolved transactions before any other, and its receipts settle them
by the same rules. If there are more authors than a `sync` takes, the client asks again at
the tip until none is left unasked. One that a jump took out of the view and that is still
hidden when it is handed to the hook comes with the view the user had before the jump, as
`optimisticState`: the last one that showed it, with the edit once, whether the head holds it
or not. One that a receipt made shown again is handed over, if ever, with the view of then.

The cost is of the case, not of every load: a session that wrote the head finds its own
backlog shown at once, as it showed it. What stays hidden until the first sync is what the
session that wrote the head on disk did not show: another session's, which it did not hold (or
held hidden), whether the head covers it or not. A transaction that session knew to be in the
log is not there to hide: it left the disk with the head. With one session per local copy
nothing is hidden at a load that the session did not hide. An application that lets the user
edit meanwhile lets them redo work that is about to appear; `hiddenTxs` is there to keep the
editor closed.

**Nobody keeps the copy.** A head and an entry are the same bytes under the same key whatever
session writes them, so no session owns the copy and none yields it. The rules are about the
head only:

- A session writes every head it takes, with its state at that head's `through`: it read the
  head from the store, it took it in place and the state it kept for that index has the head's
  root, or it took it in place off the commit stride, behind it, and fetched its state to know
  its chunks (section 5).
- The head on disk only goes forward. The write reads the keys in its transaction: if there
  is a head of its history of the same version or a later one, it writes nothing of the
  head's state. What the server lets the session do may change with no new head: then only the
  record of the head on disk is written again, when it is of that same version. Otherwise it writes the chunks of the head the storage lacks (a chunk that is there
  is taken to have everything under it: a head is written in one transaction, and a copy that
  does not load is deleted whole), the head record, and deletes the
  heads before it, the entries the head covers and the chunks it does not use. While there is
  a head of another history the chunks are left alone: it may be using them.
- An entry is written as it is read, whatever head is on disk. One the head covers is not
  read at load and goes with the next head.

A session on an earlier head than the one on disk needs nothing from the disk: it holds its
state in memory. Two histories cannot be ordered and do not need to be: with a head of each
on disk no load uses either, and the session that loads asks the store, which says the
history. The records of the other one go as the leftovers of a replaced history do.

**A copy that cannot be read.** What a session reads from the storage is checked for its
shape, and the chunks by their hash, as any chunk is. A head whose record is not what it
should be, or whose chunks do not make its state, is deleted with every chunk at the load
that finds it, and that client starts from the server keeping its outbox and its entries:
the next head is then written whole.

Local records carry no checksum. The content of an entry, of an outbox transaction or of the
head's numbers is taken as it was written: the storage of the device is trusted to return
what it was given, as the memory of the process is. A device that returns something else, or
an adapter whose batches are not atomic, may show a state no other client has. This is a
deliberate limit: the document on the server is not affected unless that client then commits.

**A load from the store that fails part way** (the connection is lost, between two reads
too, whatever the read on its way is answered) rejects, and the document ends in that same
step: an answer of the store or of the disk that comes afterwards is dropped, so nothing
more is asked, and nothing more is queued to write. What it read until then is in the local
copy, a head and the entries after it: it is what the store said, and loads. What another
session stored in the copy meanwhile stays.

When a client learns that its document was deleted, it calls the discard hook with every
transaction that was never decided, including the ones other sessions of the device left in the
storage (a read-only client hands those over too), and then deletes the local records it has shown. This also happens when the deletion
is found while loading, before the load is refused ("notFound"): by a client that cannot use
its local copy too, with no state to give the hook. It first waits for the write it has in
course, which is not tried again, so that nothing lands after the deletion. It deletes the
records of the histories it knew of when it found the deletion: the one it was on and the
ones it had seen in the storage. That is settled then, and not when the storage answers: a
backup may bring the document back meanwhile, and another session write under the new
history, which is not touched. It leaves only an outbox record of a newer entry format, which
it cannot read, for code that can; one of a newer version of the code it hands over and
deletes as any other.

A failed write of the local copy is tried again, with a backoff of 1 to 30 seconds, while the
writes queued meanwhile stay at 10000 or fewer. Persistence is given up when a write fails above
that, or after the document was disposed of, and when the copy could not be read at load: the
session writes nothing more, the copy on disk stays as it was, older but whole, and the
document goes on in memory. Each failure is reported as the `persistence` fault.

There is no archive of past transactions and nothing that grows per commit. Connected and
disconnected clients store the same things; a disconnected one only grows its outbox.

## 7. Versions

A document has **one version number**. It is declared by the application and identifies
everything that decides an outcome: the application's validator, the shape of the state, and
the library's handling of existing entries. A client ships exactly one version: its own. A bump
is needed only when some entry would be decided differently, not for every application release:

- the validator changed,
- the shape of the state changed (a **migration**, below), or
- the application adopted a library release marked as changing how existing operations behave.

The application declares its schema flat: `version`, a whole number from 1 (1 by default),
`migrations`, keyed by the version that made the change, from 2 to `version`, and the rules of
this version (`validate`, or `applyTx`): `{ version: 3, migrations: { 3: migrate }, validate }`.
A version with a migration changes the shape of the state. Only the rules of this version are
held: the rules of earlier versions are never run again. Every client must hold the same migrations
up to its own version: one that has shipped never changes.

A library release that only **adds** operations or changes the entry encoding needs no bump.
It raises the entry format tag instead, and keeps reading every earlier tag: an entry written
under tag `n` is decoded and applied by the rules of tag `n` by every later release, so old and
new code agree on what it did. A client that meets a tag newer than its own stops exactly as
for a newer version, rather than treating the entry as garbage. A tag raise therefore stops the
clients that do not have the new code, at the first entry they meet with that tag. The first
format is tag 1; tag 0 and an empty entry are no-ops.

**Two numbers per document.** The store keeps two version numbers next to the head, compares
them and never interprets them:

- `requiredVersion`: the newest version a client that writes has said in a `sync`. A client
  needs it to read or write the document.
- `version` of the head: the version of the code that committed it. It is the shape the state of the
  head is in, and the version of the code that appended every entry after the head. The `ver`
  of a transaction in such an entry may be lower: a transaction inherited from an older local
  copy keeps the version of its author when no migration lies between the two.

```txt
sync(version n, write):      if write, on a connection that may write:
                                 required = max(required, n), durable; if it rose, push it
                             if required > n: answers "versionRequired" with it and with the history
                                 (generation, incarnation), and nothing else
append / commit(version n):  n < required -> refused, "versionRequired"
                             n > required -> refused, "unavailable": the client reads again later
append:                      required > head.version -> refused, "unavailable"
commit:                      required > head.version -> taken only if through = last index
                             taken -> head.version = n
```

Every call says its version: the store keeps nothing about a connection. A client reads with
`sync` as the first thing it does on a connection, and again after each reconnection.

**Being upgraded.** While `requiredVersion` is above the `version` of the head the document is being upgraded. Its log is
closed: nobody appends. The client that raised the version reads the log to its end, decides
it under its own version, and commits the result as a head that covers the whole log. That
head has its `version`, and the log opens again, for that version only.

```txt
head (version 1, through 600)   601 602 603     <- written and decided under v1
v2 connects to write:        the store requires 2; v1 clients stop; the log is closed
v2 client:                   reads 601..603, decides them under v2 (migrating, if v2 migrates)
commit by v2:                head (version 2, through 603); the log is open, for v2
604 605 ...                  written and decided under v2
```

So a head and the entries after it are always of one shape: the log never holds entries of
two shapes side by side, and the only client that reads entries of an older version than its
own is the one upgrading the document, once, before its commit.

The moment code of version `n` connects to write to a document:

| Client | What happens |
| --- | --- |
| Connected, on a version below `n` | Receives the push, which is only a hint: it asks with `sync`, and stops if the answer says the document requires `n` (a notice that arrives late, after the deployment lowered the version again, stops nobody). Its pending transactions stay in the durable outbox. It stops with `{ reason: "versionRequired", requiredVersion: n }`; the application reloads with new code, reconnects, and sends the outbox. |
| On a version below `n`, that missed the push | Its next `append` or `commit` is refused. The refusal is a hint as the push is (it may have been made before the deployment lowered the version again): the client reads, and stops the same way if the answer says the document requires `n`. |
| Opening the document later with a version below `n` | Is told `n` by its first `sync`, and does not load: loading fails with "versionRequired", an error that carries `n` (`requiredVersion`); a listener subscribed on its `loader` hears the stop. The same when it finds a head or a transaction of a newer version while loading. Loading offline from a local copy shows that copy, and stops on reaching the store. |
| On version `n`, and may write | Upgrades the document (below). |
| On version `n`, and only reads (`readOnly`, or a read-only connection) | Requires nothing and stops nobody. If the head is of an older version, it loads all the same: it migrates what it reads in memory and shows the document as its code does. While older code goes on committing, it reads each such head again from the store. |

Only a client that writes raises the version. Only the deployment can lower it (on the store,
not through a connection), and never below the `version` of the head: the way back when a version
was required by mistake, while no head of that version exists. What goes around a connection
is not checked: tools of the deployment itself, which work on the store, and readers of a
snapshot (section 5), which never write.

**The upgrade.** A client on version `v` that may write and is based on a head whose `version` is
lower:

1. reads the log to its end. Nothing can be added to it meanwhile;
2. decides every entry with its own validator (and its migrations, below), whatever version
   the entries were written under;
3. commits the state that leaves, with `through` at the last index, as soon as it is caught
   up: whatever its commit policy says, and also when the log holds nothing;
4. once that head is the head of the store, is a client like any other.

Until step 4 the client shows the state it will commit and takes edits, which it keeps
pending: it sends nothing. Its local copy (section 6) holds the head and the entries of the
older version, which the next open upgrades again from. An explicit `commit()` resolves once the document is upgraded.

If the store refuses the commit because the log has entries the client has not read (it
answers with the same head), the client reads on and commits again. If two clients upgrade
at once, one commit wins. The other receives that head. When its version is the one right
after the head this client is based on, both decided the same closed log from the same head,
so it compares the root with the one it was about to commit and adopts the head in place when
they are equal; when they differ it reports the `divergence` fault and starts again from the head,
as for any other head it disagrees with ([section 5](#verification)). When older code
committed in between, the winner decided only the suffix after that later head, and this
client starts again from the head without a fault. A client that had not read the whole log
starts again from the head. So does the client that upgrades
when older code committed a head just before the version was raised: that head stands, with
its `version`, and the suffix after it is what is decided again.

Consequences:

- **A required version is not withdrawn by clients.** If release 2 is rolled back after one
  client connected with it, clients on release 1 stay stopped until the deployment lowers the
  required version, or ships a release 3 carrying the old rules. Lowering it is possible only
  while no client of release 2 has upgraded the document (its head still has `version` 1): the
  client that raised the version left before it committed, or its migration throws. After
  that, the document needs release 3 (with a migration back, if release 2 had one).
- A newer format tag stops a client the same way, with no number:
  `{ reason: "versionRequired", requiredVersion: null }`.
- **No old validators are kept.** A client on new code never needs the previous rules, because
  nothing uncommitted is decided under them any more.
- **No pending work is lost.** A transaction is not tied to the validator its author was running.
  Applying its operations and checking the result with the new validator is always well defined.
- **One exception to finality.** An outcome that was decided but not yet committed can change
  once, when the document is upgraded. Committed outcomes never change.
- **Old code cannot commit behind the upgrade.** The store refuses it (above), and a client
  that has stopped MUST NOT commit, and does not register a commit it had started.
- **A client that raises the version and leaves before it commits** leaves the document
  closed, requiring `v` with a head of an older version. The next client on `v` that may
  write upgrades it.
- **A reader does not upgrade.** A read-only client on new code waits for a client that may
  write. A reader of a snapshot (section 5) does not wait: it decides the snapshot in memory.
- Upgrading needs the store. A client on new code that is already loaded and goes offline keeps
  showing its state and its optimistic edits, and says its version when it reconnects. One
  that starts on new code opens the local copy older code left (section 6) the same way: it
  shows what it will commit, and commits it when it reaches the store.

### Migrations

A migration is a deterministic function from the state in the shape of version `n - 1` to the
state in the shape of version `n`. It runs in the client that upgrades the document, between
a head of an older shape and the commit that replaces it.

A client whose version is `v`, upgrading from a head whose `version` is `f < v` with a migration
in `(f, v]`, keeps the state in shape `f` (to apply the entries to) next to the same state
migrated to shape `v` (to show, and to validate). For each transaction of the log:

```txt
next      = apply(tx.ops, state in shape f)           op error -> rejected
candidate = migrate(next, f -> v)
valid     = validate(candidate, previous = the state migrated before this tx)
valid     -> the state in shape f becomes next
```

The validator of `v` only ever sees states in shape `v`. The state in shape `f` is dropped
when the upgrade commit is the head: from there on the log is in shape `v`.

```txt
head (version 1, through 600)   601 602                 <- shape 1
commit by v2 at 602:         head (version 2, through 602) = migrate2( state at 602 )
603 ...                      shape 2: only v2 appends
```

**Transactions carry the version of their author** (`tx.ver`). One above the client's own
version stops it, as a newer version does; any other is applied. Replay does not compare
`tx.ver` with the shape of the head: the store lets in no append from code of another version
than the one the document requires, which is the `version` of its head whenever the log is
open, and a client drops what it has unsent of the shape before (below); what it sends of an
earlier version with no migration since is of the same shape.

Entries are decided only under the head they come after: a client that is handed entries
together with a head version it does not know reads that head first.

A client reads again with `sync`, which says its version, whenever the store reports a lower
required version than its own (a restored backup, a version lowered by the deployment).

Consequences:

- **Pending work of the shape before is lost.** A transaction written for shape 1 cannot be
  applied to shape 2. A client that reloads with new code and finds such transactions in its
  outbox drops them without sending, after the discard hook (section 4) with reason
  `"outdatedVersion"`. This is the one case in which "No pending work is lost" above does not
  hold; a version without a migration keeps it.
- **Every entry in the log is of the shape the log is in.** That is on the clients, which are
  trusted: the store takes nothing from a connection of older code once newer code is
  required, and a client drops what it has unsent of the shape before instead of sending it.
  A client that sends such a transaction all the same is outside the contract: replay does
  not check (above), and its operations are run on a state they were not written for.
- **The store never migrates.** It keeps the version of the code that made the head, and
  compares it.
- **A migration that fails keeps the document closed** for writing until fixed code upgrades
  it, or the deployment lowers the required version back to the `version` of the head (above).
- A validator that looks at the operations of a transaction of an older shape sees the ones
  that take the migrated state to the migrated candidate, not the ones its author wrote.

## 8. What a client is doing at any moment

How the client of [section 4](#4-sending-retrying-and-expiry) to
[section 6](#6-client-storage) is put together: what waits, what an answer that comes late
does, and in which order an application hears things.

**The document is synchronous.** It is a set of handlers, one per thing that can happen to it:
a call of the application, a push, a timer, and the answer (or the failure) of something it
asked for. A handler runs whole, changes the state, and ends by saying what it wants next.
Where a flow is, is state that can be read, never a position in a stack, so there is no "after
the wait" in which the document may have become another one. The functions that return a promise (`load`, `commit`, `whenSynced`, `whenPersisted`, the
`whenDecided` of a handle) wait for promises that handlers settle, and for nothing else.

**Three drivers are the only code that waits.** A driver holds what the document wants of it,
does it, and gives what came of it to a handler, in a later turn. It holds the wish, not a
prepared call: what is sent is made when the call goes, from the state there is then (ten
requests to catch up are one `sync`; the batch of an append is built at that moment; the target of a commit is the tip there
is when it is asked for, and is checked again before it is registered: a client that started again from a head in between commits the state it holds now, or nothing), and a call that is no longer wanted by then is not made.

| Driver | Waits for | At most |
| --- | --- | --- |
| Log | The server, about the log | One `sync` (or the wait to try again), one `append`, one `commit`. The three may overlap: an append does not wait for a commit the server is slow to answer. |
| Chunks | The server, about content | The download of one head and the uploads of one commit, several calls at a time inside each. |
| Disk | The local storage | One transaction: the first load, a batch of writes, a cleanup that reads what it deletes. In the order they were asked for, and everything that touches the disk goes through it. |

The application is not a driver: the document calls the discard hook and waits for nothing.

A client does several things at the same time: it reads the log, sends, commits and writes its
local copy. Each of them is in exactly one phase, and the client is the combination of those
phases and nothing else:

| What | Phases |
| --- | --- |
| Reading | `reading` (a read of the log to its tip is running; loading is the first one), `live`, `offline` (a wait to read again is running), `ended` (stopped, disposed of, or both). |
| Sending | idle, or one append in flight. |
| Committing | none, counting the quiet time before the idle commit, waiting for its turn, or one commit running. |
| Local writes | idle, scheduled for the end of the turn, one write in course, waiting to try again, or given up. |

A read ends in one of three ways, and it carries which one: `live` (the client is up to date),
`again` (somebody asked for more while it ran: the log is read again at once) or `later` (the
connection was lost while it ran: the log is read again after a wait, which doubles up to
30 s). A read whose answers may be void (the connection came back, `resync()`, another
incarnation, the push of a version) does not end: another one takes its place at once, and
what comes for the first is dropped. Nothing else starts a read, arms that wait or makes a
client live. A client that is offline therefore always has a wait running, and one that is
reading always ends in one of the three, or is replaced.

**What is pushed during a read is taken after its answer.** If the entries that others write
while a client reads made it ask once more, a client with others writing all the time would
never be up to date: it would not send, and a load would not end. So a read keeps the entries
pushed since its last `sync` was made (up to 4 MiB) and, when the answer has reached its tip,
applies the ones it does not have, in order and in one replay: before any pending transaction is
discarded, since its entry may be among them, and once more if the client had to wait for its
local storage before it is live. Entries alone make it ask once more only if they do not continue
the log where it is (a gap, or another head), if they were more than it keeps, or if they came
before the first answer of a load, when nothing says yet which document under the id they are of.
What it kept is dropped each time it asks: the new answer has it. A read after the load that
fails and had kept some is made again at once, without the wait, and so is one when something is
pushed during the wait, but only after the first failure. From the second in a row on the wait is
kept: others may be writing all the time, and a store in trouble would be asked with no pause.
The failures in a row end, and the wait is short again, when a read ends `live` with nothing
pending, or when an append is answered: with something to send, a read that goes well does not
say that the next append will.

**A late answer.** Every answer comes to a handler, which first looks at whether whoever asked
is still there. What becomes of it is said per kind of answer:

| Answer | If the client has ended or moved on meanwhile |
| --- | --- |
| A `sync`, the chunks of a head | Dropped if the read that asked is no longer the one in course (the client ended, lost the connection, or started another one), and no more chunks are asked for then. Whatever makes the answers of a read void (a `behind`, a `resync()`, another incarnation, the push of a version: pushes may have been lost, or the version required changed) starts another read at once, so a void answer is only ever the answer of a read that is not in course: two `sync` may be on the wire at once, and a head that was being read for the read that was replaced is not read on. The chunks of it that came are kept, also the ones that come late, and the next read does not ask for them again. |
| The answer of an append | It says where the entries are, and no more: the entries themselves come in a push, as everyone else's. A client that has not been pushed them when the answer comes reads. From a lost connection (one a `disconnected` came for since it went): still used, in the same way, but its failure is not the word of the connection there is now: a client that is live reads again and sends, and one that is not does nothing with it. Any other failure is the word of the server, also when a `behind` or a `resync()` came meanwhile: a refusal for the version required reads (the requirement may have been lowered since), and the rest are taken as they are. From a client that ended: dropped. Either way the next append can go. |
| The uploads and the answer of a commit | Dropped if the client can no longer commit or has started again from a head, and the commit is made again from where the client is; no more chunks go up then. A commit that got in is taken also by a client that went offline, and `commit()` resolves. The failure of a call of it that was in flight when the connection was lost is taken as that of an append from a lost connection. Either way the next commit can go. |
| The first load of the disk | Dropped when the client was disposed of. |
| A local write | Finished whatever happens. One that was fenced writes nothing if it had not reached the disk, is not tried again and says nothing about the copy. |
| The cleanup of a deletion, or of a replaced history | Always goes on to its end. |

Three things change several of those at once, and each says what it does to every one:

| Event | Reading | Sending | Committing | Local writes |
| --- | --- | --- | --- | --- |
| The connection is lost | A read in course ends there, and its answer is dropped; the client starts the wait. A load with nothing to show yet fails | What was in flight is sent again once the log has been read, unless the log has it | A commit in course fails or is dropped | Go on |
| The document is of another history (the store of another generation, or the document of another incarnation) | The client stops: the answer of a read in course is dropped | The outbox is emptied into what is handed to the hook | No turn, no quiet time; the answers of a commit in course are dropped | Fenced: what was queued is dropped, and the cleanup goes behind the write in course |
| The client stops or is disposed of | The wait is dropped; the answer of a read in course is dropped | The answer in flight is dropped | No turn, no quiet time; the answers of a commit in course are dropped | Go on, except after a deletion or a replaced history, which fence them and then delete what they held |

**Application code that calls back.** A handler is synchronous, but a listener or the discard
hook it calls can edit, commit, ask to read again or dispose of the document. Three rules, the
same in every handler:

1. The state is complete before any application code is called.
2. A driver starts nothing while a handler is running: what a listener asks for is noted, and
   starts when the outermost handler returns. An edit made inside a listener is applied at
   once and sent afterwards; a `commit()` or a `resync()` made inside one starts afterwards.
3. After calling application code, a handler looks at whether the document ended before it
   goes on: a `dispose()` inside a listener stops the handler there.

The order of what an application hears: an edit made inside a listener or inside the discard
hook is applied at once and notified after the notification in course. When a history is
replaced, the handles of the dropped edits are settled, the document stops and the hook is
called with what it had pending; then, once the cleanup of the local copy has been asked of
the disk, the listeners of the status hear of the stop, with the reason `historyReplaced`,
while `getState()` is still the old view. It is not a fault: no fault listener hears of it. A listener that disposes of the
document takes nothing away from the hook. A document that is made from its local copy notifies nothing until
it is whole, with what was left unsent in it: `load` resolving is what says so.

**Everything in the log reaches a client the same way, and answers carry none of it.** The
entries a client appends and the head it commits are pushed to it as to everyone else, in the
order of the log, so a client never has to fit an answer between two pushes: nothing is kept
for an answer, and an answer that is late, lost or of a call that was given up on leaves
nothing to repair. The answer of an append says where its entries are, and a client that was
not pushed them by then reads. The answer of a commit carries the head: a client whose commit
landed, and that is still on the head it committed after, takes its own head in place from the
answer, as it holds the state that head names (if a read brings that head first, it is taken as
anybody else's, [section 5](#verification)); one whose commit lost reads, or notes the head
version it was told.
A client that is pushed the head it has just registered reads once, and is answered that it
is on it already. Over a channel the bytes of an entry do not travel back to their author:
the server sends it where they are in the place of that push (it knows them by being the
objects the call came with), and the client side of the channel makes the push of them with
the bytes it sent. That is the protocol of the channel's alone: the store and the document
know nothing of it. An author whose call was given up on has no bytes to make the push with,
and is told to read.

**The order of answers and pushes is helped, not relied on.** The store pushes before it
answers, and the protocol client gives the answer of a call to the document before a push that
came after it. With a storage that answers out of order, or a transport with two channels, an
answer can still overtake a push: it costs a `sync`, and nothing else. A channel that delivers
what the server says before `send` returns is the same case: the protocol client keeps what
comes meanwhile until the call has been made. It is one queue, taken in the order it came,
and what is left in it when the channel closes is dropped: the channel that opens next starts
with a read.

## 9. Invariants

- Every client that has processed through index `i` of one history (one generation of the store and one incarnation of the document), under
  one version and from the same head, holds byte-identical canonical state. (Across an
  upgrade two clients on the new version may differ on the suffix old code left until the
  upgrade commit is the head: section 7.)
- A committed decision never changes. An uncommitted one changes only when an upgrade lands.
- No transaction is in the log twice, whatever is sent twice.
- A cursor never skips an entry.
- The state a head names is the one replay reaches at its `through` from the head before it,
  under the version that committed it: a client that bootstraps and one that replayed hold
  the same state and the same root.
- The memory of the store process does not grow with document size or history, nor, with a
  finite window, with past sessions, when its storage is not in memory: the default in-memory
  storage holds everything, and a reader on the server holds what it read.

The scenarios that check them, and every rule of the sections above, are the tests of
`packages/state-sync-log/test`: a rule is stated once, in its section, and not again here.

## 10. Defaults

Starting values, to be tuned by measurement. "Pinned" settings must be identical for every
client of a document; the rest can differ per client or per deployment.

| Setting | Default | Where | Trade-off |
| --- | --- | --- | --- |
| `W` (offline window, `offlineWindowMs`) | 90 days | Store | Longer keeps offline work alive longer; costs one writer row per session that wrote within it. `Infinity`: no unsent work expires, and the rows of every session that ever wrote are kept forever. |
| Chunk inline limit | 4096 UTF-16 units of chunk text | Pinned (`codecId`) | A subtree or a string whose encoding is larger becomes its own chunk. Smaller re-uploads less per edit; more blobs to fetch on a cold load. |
| Piece inline limit | 256 UTF-16 units | Pinned (`codecId`) | The same limit for one group of a wide array or one bucket of a wide object, which exist to be edited in pieces. A wide node is always its own chunk. |
| Array group size | ~8 average, 32 max | Pinned (`codecId`) | Same trade-off, for wide arrays. |
| Object bucket size | 16 keys max, split in 4 | Pinned (`codecId`) | Same trade-off, for wide objects. Splitting in more leaves many buckets almost empty at some sizes, and a client holds the hash of each in memory. |
| String piece size | 2048 min, ~4096 average, 16384 max (UTF-16 units) | Pinned (`codecId`) | For a string whose encoding is over the chunk inline limit. Smaller uploads less per edit of a long text; more chunks, and a longer list of them in the string's chunk, per KB of text. The minimum also bounds how far a cut can move. |
| Verify stride | 64 entries | Convention | Count and byte commits land on multiples of it so racing clients produce identical heads. |
| Commit triggers | Count: 500 entries. Bytes: 512 KB. Idle: 120 seconds without a new entry | Client policy, configurable | Frequent commits shorten replay on open; rare ones upload less often. A shorter idle time empties the log sooner after editing stops, for readers without a validator; a longer one avoids a commit in every pause. |
| Max entry size | 1 MB | Store limit | Bounds what one append pushes to every subscriber. |
| Commit turn delay | 5 to 30 seconds, random | Client policy | How long clients other than the author of the entry at `through` wait before proposing. Shorter commits sooner when that author has left; longer avoids more duplicate uploads. |
| Push queue cap | 1 MB per connection | Channel config | Bounds store memory per slow client; lower sends slow clients to `sync` sooner. |
| Entries per `append`, and per answer to a `sync` | 1000; an answer also stops at 4 MB | Store limit, fixed | Bounds the work of one call. No client of the library comes near the 1000. One that reads large entries reaches the 4 MB, and asks for the rest. |
| Blobs per `putBlobs`, and per answer to a `getBlobs` | 256, and 256 KiB. A `putBlobs` over either is refused, except that a single larger blob goes alone; an answer to a `getBlobs` stops after the blob that reaches 256 KiB, and the client asks for the rest | Store limit, fixed | A client that loads asks for every chunk of the head, 256 in a call and four calls at a time. An answer goes in pieces of 16 KB and each of them gives time to the calls, so the size of the answers does not decide how slow a link may be. |
| Keys of chunks in the `sync` of a client that knows no history | 4096, and fewer when the entries leave no room for them in 256 KiB | Store limit, fixed | About 140 KB of an answer, for some 2 MB of document or more, up to hundreds if its values are long: with them it is no longer than one of a `getBlobs`, unless its entries are. The chunks past it are found level by level, while the others come. |
| Entries kept during a read | 4 MiB | Client limit, fixed | Bounds the memory of a client that reads while others write; over it, the log is read once more. |
| Sessions asked about in one `sync`, keys in one `touchBlobs` | 1000, 1000 | Store limit, fixed | Bounds the work of one call; a client with more asks again. |
| Max blob size | 8 MiB, or 2 × the max entry size if larger | Store limit, fixed | Bounds what one upload makes the store hold. |
| Max key length | 4096 characters | Value domain | A key is written whole in the chunk of its object (64 keys at most) and in the path of every operation under it. With it no chunk passes 3 MiB for its keys and structure. A string value has no such limit: a long one is stored in pieces of at most 16385 units (section 2, Long strings), so it can always be committed. What bounds a string is the max entry size for one written whole in one transaction (`text` operations grow it past that), and the memory of the clients. |
| Blob key length | 256 characters | Store limit, fixed | A key is a hash; anything longer is not one. |
| Client id length | 1 to 256 characters, well-formed UTF-16 | Store limit, fixed | A client id is a random id; anything longer is not one. |
| Per channel: documents in use at a time, `docId` length, calls being answered, unsent answers | 1000; 1024 characters; 1000; 64 MiB or 64 × the push queue cap | Channel limit, fixed | Bounds what one connection can make the server hold. Over any of them but the length of the id a call fails as "unavailable", which is retried: there may be room later. An id that is too long fails as "tooLarge". A document with no room, or whose id is too long, has its subscription refused with the same code, which the client end is told (section 1, "Deliver or signal"). |
| Incoming message | 128 MiB, joined from its pieces | Channel limit, fixed, per side | Bounds what one message makes a side hold; a longer one is dropped, and what waited for it times out or reads again. |
| Heartbeat, call timeout | 20 seconds, 30 seconds | Channel config, client end | A silent link is pinged at every beat and replaced when the ping is not answered; a call not answered in time fails as "unavailable" and is retried. What arrives gives more time to the calls that wait (section 1, "Deliver or signal"). Shorter finds a dead link sooner; costs more pings, and a faster link to carry a piece of 16 KB within the shorter of the two. |
| Message piece size | 16 KB | Channel config, per side | A longer message travels as pieces. Below what any WebSocket server takes unconfigured; higher sends fewer messages. |
| Entries per append | 200, and 1 MB (one entry at least, whatever its size up to the max entry size) | Client, fixed | Offline work is sent in several calls instead of one message of any size. |
| Retries | A head read 4 times; a commit refused for a missing chunk 2 more times; an explicit `commit()` 8 tries | Client, fixed | Bounds what a read or a commit does before it fails and the usual retry of the connection takes over. |
| Kept stride roots | The last 16 | Client, fixed | How far behind the cursor a head can be and still be checked ([section 5](#verification)). |
| Log deletion grace | None | Store config | A store may add one so a client just behind a commit reads the log instead of bootstrapping; nothing depends on it. |
| Blob deletion grace / unkept blob expiry | 10 minutes | Store config | A bootstrap in flight that outlasts it retries for the chunks it lacks; a commit whose upload outlasts it renews what went up as it goes, so it must be well above one call. Longer costs disk for chunks changed within it. |
| Outbox cap | None by default; an application setting | Client policy | Bounds offline work on disk. |

## 11. Accepted limits

Nothing is open at the design level. What follows is decided and deliberately left out: each
is an accepted limit, not a defect to report or to fix.

- **A revisable transaction in another session.** The undo manager is local to one session. A
  revisable transaction that another tab, or the next session, sends from the local copy goes
  as it was last written there, with nothing to write it again: an edit of somebody else on
  the same thing, ordered before what it undoes, can be lost. Every client still decides it
  the same way.
- **Outcomes after bootstrap.** A head does not record which covered transactions were no-ops.
  An author that bootstrapped past its own transactions sees them decided as unknown
  ([section 4](#receipts)).
- **An edit another tab handed over as expired, decided as unknown.** The store takes a session
  it does not know at any number. If a tab hands over the first edits of another one that is
  offline, as expired, and later edits of that one get in, their receipt covers the first too:
  the tab that made them decides them as unknown, though the log does not have them. The
  discard hook was told, in the tab that handed them over.
- **Server-side state after an abrupt cut.** If the last client is cut off before committing, a
  reader without a validator serves the last commit until a client opens the document again and
  commits. A reader with the application's code gets the tail through a snapshot
  ([section 5](#reading-the-current-state-without-being-a-client)); the store never applies it.
- **Cost of a suffix in an old shape.** In the client that upgrades a document over a
  migration, each transaction of the old shape costs one run of the migration over the whole
  state. It is bounded by the commit policy of the old code and paid once per document;
  batching them would decide them without the validator.
- **No checksum on local records.** A record the device returns changed may give a client a
  wrong state or drop an unsent edit ([section 6](#6-client-storage)). A chunk deleted from under a session, by something
  outside the library or by an adapter whose writes are not atomic, is found and repaired at
  the next load.
- **Unsent work hidden at an offline open**, when the head on disk says nothing of the author
  of an outbox ([section 6](#6-client-storage)). Showing it could apply an edit twice; waiting
  on the disk before sending, or before writing a head, would close the window at the cost of
  every send.
- **After a restore** ([section 5](#a-restored-store)): the documents that were loaded stop
  and are loaded again, and may stop once more. Edits not known to be in the restored log go
  to the discard hook and are not sent: one that was sent and whose answer never came may be
  in the backup all the same, as with `expired`. More than one tab may hand the same transaction over (its `id`). No hook is
  called when only accepted edits are gone: the stop `"historyReplaced"` is what says so.
- **A store taken back without a new generation, or a document without a new incarnation, is
  not supported.** Clients that had read
  further than the log gets to now stop, and only they; one whose cursor the log has passed
  again goes on in silence on a state the store never had, and can commit it. Unsent work
  kept through it may be handed over as expired or out of sequence at the next load
  ([section 5](#a-restored-store)).
- **A local copy of the old history beside the new one**, written back by a tab that was
  offline: no load uses the copy until the store has said which history it has
  ([section 6](#6-client-storage)).
- **Bytes written to after they were handed over.** Nothing copies bytes on their way into a
  store or out of it: a buffer given to a connection or a storage is not used again, and one
  they return is only read.
- **Several store instances for one document.** Pushes do not cross processes: the deployment
  forwards them, or routes the sessions of a document to one instance
  ([section 1](#1-the-store)).
- **More than 4 MiB written by others during every read.** Until they write less, the client
  reads again and again, is not up to date and sends nothing
  ([section 8](#8-what-a-client-is-doing-at-any-moment)).
- **A push lost on a link that stays up** is found at the next beat of the heartbeat, and not
  before ([section 1](#1-the-store)). With the heartbeat off (`heartbeatMs: 0`), or on a
  connection that is not the bundled protocol and counts nothing, a reader stays on what it
  had until the next message for that document.
- **A link under some 1 KB/s** does not carry a piece of 16 KB within a beat of the heartbeat, so it
  is taken for a dead one ([section 1](#1-the-store)). A smaller `maxMessageBytes` lowers that.
- **A call whose answer was lost takes some 70 to 90 s to fail**, and not 30, since the answers to
  the pings give it time too ([section 1](#1-the-store)). More on a link whose round trip takes
  seconds, and with a longer heartbeat: two or three beats and a call timeout, or one or two beats
  and a call timeout when a beat is longer than that timeout.
  If the server end cannot see how much is unsent and pushes more than the link carries, the answers
  to the pings come ever later, and that call may never fail. Nor does it on a link that carries the
  pushes and loses every ping, or every answer to one.
- **Two documents of one id on one client, while it connects for the first time.** If the read of
  one failed in the wait and the read of the other is waiting when the link comes up, the first is
  not told that it may be behind, and reads when its retry is due (30 s at most).
- **A storage failure that is not a refusal makes every subscriber read**, whether the
  operation was done or not ([section 1](#1-the-store)). An error the storage throws to say it
  is unavailable is taken as a doubt too.
- **A reader on newer code reads every head older code commits.** It cannot take such a head
  in place, so each one costs it the chunks that changed.
- **A deletion may hand over an edit that got in, to a tab that only reads.** The cleanup of a
  deleted document hands over what the local copy holds unsent, and a session knows an edit
  of another tab got in only if it read its entry. A tab that only reads and opened on a head
  that already covered that edit knows nothing of its author: if the tab that wrote it closed
  before its record left the disk, the hook is told about it as work that was never sent
  ([section 6](#6-client-storage)).
- **Documents with the same `validate` function share what is remembered of its runs.** A
  memoized call is reused only for identical arguments, or after comparing everything it read,
  so one document never takes the outcome of another for a state that differs.
