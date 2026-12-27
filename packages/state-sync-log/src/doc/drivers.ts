import {
  MAX_BLOB_BATCH,
  MAX_BLOB_BATCH_BYTES,
  MAX_TOUCH_KEYS,
  type StateSyncLogBlob,
  type StateSyncLogConnection,
  type StateSyncLogHistory,
} from "../contracts/connection"
import { failure, StateSyncLogError } from "../contracts/error"
import type { StateSyncLogJSONValue } from "../contracts/json"
import { assembleChunks, chunkFromBytes, chunkToBytes } from "../encoding/chunkAssembly"
import type { indexLocalChunks } from "../encoding/chunks"
import type {
  StateSyncLogLocalPersistence,
  StateSyncLogLocalRecord,
  StateSyncLogLocalWrite,
  StateSyncLogLocalWriteRequest,
} from "./StateSyncLogLocalPersistence"

// The only code of the document that waits. The document itself is synchronous: a set of
// handlers, one per thing that can happen to it. It asks a driver for something, and the
// driver calls one of its handlers with what came of it, in a later turn.
//
// A driver holds what the document wants of it, not a call that is ready: what is sent is made
// when the call goes (`make`), from the state there is then, and a `make` that gives null
// means that it is no longer wanted: nothing is called and nothing is answered.

/** Renewals of an upload no closer than this, whatever the store says it keeps them for. */
const MIN_RENEW_MS = 100

/** What a call ended with. */
export type Outcome<T> = { value: T } | { error: unknown }

/**
 * The inputs of a document: a call of the application, a push, a timer, an answer of a driver.
 * Each one is handled whole before anything it asked the drivers for starts, also when a
 * listener it calls makes another one from inside it.
 */
export class Inputs {
  private depth = 0
  private starting = false
  private readonly asked: (() => void)[] = []

  /** Handles an input. What it asks the drivers for starts when the outermost one returns. */
  handle<T>(input: () => T): T {
    this.depth++
    try {
      return input()
    } finally {
      if (--this.depth === 0) this.start()
    }
  }

  /** Runs `start` now, or when the input that is being handled returns. */
  after(start: () => void): void {
    this.asked.push(start)
    if (this.depth === 0) this.start()
  }

  /**
   * One at a time and in the order they were asked: a call is made and sent before the next
   * one is looked at, also when making it, or sending it, is an input of its own.
   */
  private start(): void {
    if (this.starting) return
    this.starting = true
    try {
      for (let next = this.asked.shift(); next; next = this.asked.shift()) next()
    } finally {
      this.starting = false
    }
  }

  /**
   * Makes a call when no input is being handled, if it is still wanted then, and gives what it
   * ends with to `done` as an input. A `make` or a `run` that throws is a call that failed.
   */
  call<Args, T>(
    make: () => Args | null,
    run: (args: Args) => PromiseLike<T> | T,
    done: (outcome: Outcome<T>) => void
  ): void {
    this.after(() => {
      let called: Promise<T>
      try {
        const args = this.handle(make)
        if (args === null) return
        called = Promise.resolve(run(args))
      } catch (error) {
        called = Promise.reject(error)
      }
      called.then(
        (value) => this.handle(() => done({ value })),
        (error: unknown) => this.handle(() => done({ error }))
      )
    })
  }
}

/** The server, about content: the chunks of a head that are read, and the ones that go up. */
export class ChunksDriver {
  constructor(
    private readonly connection: StateSyncLogConnection,
    private readonly inputs: Inputs
  ) {}

  private readonly fetch = (keys: string[]) =>
    this.connection.getBlobs(keys).then((blobs) => blobs.map(chunkFromBytes))

  /**
   * The value under `root`, built from its chunks: only the ones that neither `local` nor
   * `kept` holds are asked for, several calls at a time, and what comes is added to `kept`.
   */
  download(
    make: () => {
      root: string
      local?: ReturnType<typeof indexLocalChunks>
      kept?: Map<string, unknown>
      hint?: readonly string[]
    } | null,
    stop: () => boolean,
    done: (outcome: Outcome<StateSyncLogJSONValue>) => void
  ): void {
    // no more are asked for once they are no longer wanted: it fails then
    const fetch = (keys: string[]) =>
      stop() ? Promise.reject(new StateSyncLogError("stopped")) : this.fetch(keys)
    this.inputs.call(
      make,
      ({ root, local, kept, hint }) => assembleChunks(root, fetch, local, kept, hint),
      done
    )
  }

  /**
   * Puts chunks in the store, in batches of the most one call takes, one batch after the other:
   * only the ones it does not have, which it is asked first. The store keeps what goes up only
   * for a while (`keptForMs`) until a head keeps it, and an upload can take longer than that:
   * what it has is renewed every third of that while the rest go up, so that the commit that
   * follows finds it all. No more go up once a call failed, or once `stop` says that they are
   * no longer wanted: it ends then, without an error of its own. Every call says the history of
   * the document they are for: the store refuses them for another one.
   */
  upload(
    make: () => {
      history: StateSyncLogHistory
      chunks: [key: string, text: string][]
    } | null,
    stop: () => boolean,
    done: (outcome: Outcome<void>) => void
  ): void {
    this.inputs.call(
      make,
      async ({ history, chunks }) => {
        const { connection } = this
        const { generation, incarnation } = history
        let keptForMs = 0
        /** Asks the store for `keys`, which renews them: resolves with the ones it lacks. */
        const touch = async (keys: readonly string[]) => {
          const missing: string[] = []
          for (let i = 0; i < keys.length && !stop(); i += MAX_TOUCH_KEYS) {
            const answer = await connection.touchBlobs({
              generation,
              incarnation,
              keys: keys.slice(i, i + MAX_TOUCH_KEYS),
            })
            missing.push(...answer.missing)
            keptForMs = answer.keptForMs
          }
          return missing
        }
        /** The keys the store holds, as far as this upload knows. */
        let held: string[] = []
        let over = false
        let renewing = false
        let renewal: ReturnType<typeof setTimeout> | undefined
        const renewLater = () => {
          renewal = setTimeout(
            () => {
              if (over || stop()) return
              renewLater()
              // one renewal at a time: a slow one makes the next wait, not pile up
              if (renewing) return
              renewing = true
              // what it lost is missing at the commit, which asks again and puts it back
              void touch([...held])
                .catch(() => {})
                .finally(() => {
                  renewing = false
                })
            },
            Math.max(keptForMs / 3, MIN_RENEW_MS)
          )
        }
        try {
          const keys = chunks.map(([key]) => key)
          const lacking = new Set(await touch(keys))
          if (lacking.size === 0 || stop()) return
          held = keys.filter((key) => !lacking.has(key))
          renewLater()
          await this.put(
            history,
            chunks.filter(([key]) => lacking.has(key)),
            stop,
            (batch) => held.push(...batch.map((blob) => blob.key))
          )
        } finally {
          over = true
          clearTimeout(renewal)
        }
      },
      done
    )
  }

  /** `chunks` in batches, one after the other: `sent` is told of each batch the store took. */
  private async put(
    { generation, incarnation }: StateSyncLogHistory,
    chunks: readonly [key: string, text: string][],
    stop: () => boolean,
    sent: (batch: StateSyncLogBlob[]) => void
  ): Promise<void> {
    let next = 0
    /** Encoded, and left for the next batch: it did not fit in the one before. */
    let held: StateSyncLogBlob | undefined
    while ((held !== undefined || next < chunks.length) && !stop()) {
      // each one is encoded when its batch is made. One larger than a batch goes alone
      const batch: StateSyncLogBlob[] = []
      let bytes = 0
      while (batch.length < MAX_BLOB_BATCH) {
        let blob = held
        held = undefined
        if (blob === undefined) {
          if (next === chunks.length) break
          const [key, text] = chunks[next++]
          blob = { key, bytes: chunkToBytes(text) }
        }
        if (batch.length > 0 && bytes + blob.bytes.length > MAX_BLOB_BATCH_BYTES) {
          held = blob
          break
        }
        batch.push(blob)
        bytes += blob.bytes.length
      }
      await this.connection.putBlobs({ generation, incarnation, blobs: batch })
      sent(batch)
    }
  }
}

/**
 * The disk: one transaction at a time, in the order they were asked for. Everything that
 * touches the disk goes through here, so whatever is asked goes behind what is in course, and
 * behind what was waiting when the handler of the one before asked for it.
 */
export class DiskDriver {
  private busy = false
  private readonly waiting: (() => void)[] = []
  private readonly idle: (() => void)[] = []

  constructor(
    private readonly persistence: StateSyncLogLocalPersistence | undefined,
    private readonly docId: string,
    private readonly inputs: Inputs
  ) {}

  /** Calls `then` once nothing that was asked of the disk is left to do: now, if nothing is. */
  whenIdle(then: () => void): void {
    if (this.busy) this.idle.push(then)
    else then()
  }

  /** Every record of the document. */
  load(done: (outcome: Outcome<StateSyncLogLocalRecord[]>) => void): void {
    this.job((disk) => disk.load(this.docId), done)
  }

  /** One transaction. Its plan is the document's, and synchronous: it runs inside it. */
  write(request: StateSyncLogLocalWriteRequest, done: (outcome: Outcome<void>) => void): void {
    this.job((disk) => disk.write(this.docId, request), done)
  }

  /**
   * One transaction that reads every record of the document and writes what `plan` makes of
   * them: nobody else writes in between. The storage may run `plan` again, so it starts from
   * nothing each time.
   */
  readWrite(
    plan: (records: StateSyncLogLocalRecord[]) => StateSyncLogLocalWrite[],
    done: (outcome: Outcome<void>) => void
  ): void {
    this.write({ read: "records", plan }, done)
  }

  private job<T>(
    run: (disk: StateSyncLogLocalPersistence) => PromiseLike<T>,
    done: (outcome: Outcome<T>) => void
  ): void {
    const go = () => {
      this.busy = true
      this.inputs.call(
        () => true,
        () => {
          const disk = this.persistence
          if (!disk) failure("no local persistence")
          return run(disk)
        },
        (outcome) => {
          try {
            done(outcome)
          } finally {
            this.busy = false
            const next = this.waiting.shift()
            if (next) next()
            else for (const then of this.idle.splice(0)) then()
          }
        }
      )
    }
    if (this.busy) this.waiting.push(go)
    else go()
  }
}
