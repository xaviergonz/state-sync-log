import type {
  StateSyncLogCommitResult,
  StateSyncLogConnection,
  StateSyncLogHistory,
} from "../contracts/connection"
import { StateSyncLogError } from "../contracts/error"
import type { StateSyncLogJSONValue } from "../contracts/json"
import { collectChunkKeys, encodeMissingChunks } from "../encoding/chunks"
import { merkleRoot } from "../encoding/chunkTree"
import type { Adopted, Canon, OwnCommit, Snapshot } from "./canon"
import type { ChunksDriver, Inputs, Outcome } from "./drivers"
import type { StateSyncLogDocOptions } from "./types"

const DEFAULT_AUTO_COMMIT = {
  maxEntries: 500,
  maxBytes: 512 * 1024,
  idleMs: 120_000,
  turnDelayMs: { min: 5_000, max: 30_000 },
}

type Timer = ReturnType<typeof setTimeout>

/**
 * Nobody is committing, the quiet time after which the log is left empty is being counted,
 * this client waits for its turn to commit, or it is doing it.
 */
type CommitPhase =
  | { kind: "none" }
  | { kind: "quiet"; timer: Timer }
  | { kind: "turn"; timer: Timer }
  | {
      kind: "running"
      /**
       * The connection was lost since what it is waiting for was asked (its uploads, or the
       * call that registers it): a failure of that is not the word of the connection there is now.
       */
      lost: boolean
    }

/** What a write says of its client: the version of its code, and the history it is on. */
export type Writer = StateSyncLogHistory & { version: number }

type CommitRun = Extract<CommitPhase, { kind: "running" }>

type CommitAttempt<State> = {
  run: CommitRun
  at: Snapshot<State>
  attempt: number
  expectedHeadVersion: number
  writer: Writer
  headKeys: Set<string>
  own: OwnCommit
  chunks: Map<string, string>
}

/** What the commits ask of the document they are of. */
type Host = {
  /** Whether the document has ended. */
  ended(): boolean
  /** The document has not ended, may write, and is up to date. */
  canCommit(): boolean
  /** Whether a client is this session, or one whose outbox it inherited. */
  isMine(client: string): boolean
  /**
   * A commit failed, in a document that has not ended.
   *
   * @param lost The connection was lost since what failed was asked.
   */
  failed(error: unknown, lost: boolean): void
  /** A message of the store said which version its head is of. */
  headVersionIs(version: number): void
  /** The head this client registered is the head now: whether it was taken in place. */
  adopted(how: Adopted): boolean
  /** The log is to be read. */
  catchUp(): void
  /**
   * What a write says of this client: the version of its code and the history of the document
   * it is on (the generation of the store and the incarnation of the document).
   */
  writer(): Writer
}

/**
 * Who commits, and when (algorithm.md section 5): the triggers that ask for a commit, the turn
 * a client waits for before making one somebody else may be making, and the commit itself,
 * from the chunks it uploads to the call that registers its head. One at a time.
 */
export class Commits<State extends object> {
  /** When the triggers fire, or null in a document that only commits when it is asked to. */
  private readonly policy: typeof DEFAULT_AUTO_COMMIT | null
  /**
   * When somebody last wrote, by this client's clock, which only says how long the quiet time
   * before the idle commit has left. Null until there is something to count from.
   */
  private quietSince: number | null = null
  /** Whoever waits for the commit in course to end. */
  private readonly waiters: (() => void)[] = []
  /** Nobody is committing, a quiet time or a turn is counted, or this client is committing. */
  private phase: CommitPhase = { kind: "none" }

  constructor(
    options: Pick<StateSyncLogDocOptions<State>, "autoCommit" | "readOnly">,
    private readonly canon: Canon<State>,
    private readonly connection: StateSyncLogConnection,
    private readonly inputs: Inputs,
    private readonly chunks: ChunksDriver,
    private readonly host: Host
  ) {
    this.policy =
      options.autoCommit === false || options.readOnly
        ? null
        : { ...DEFAULT_AUTO_COMMIT, ...options.autoCommit }
  }

  private get ended(): boolean {
    return this.host.ended()
  }

  // --- when ---

  /** The document is up to date with the log. */
  whenLive(): void {
    if (this.ended) return
    if (this.phase.kind !== "running" && !this.canon.upgraded) {
      // the document is of an older version of the code, and nobody writes to it until a head
      // of this one covers its log: this client makes it, whatever it commits by itself
      if (this.host.canCommit()) this.run(this.canon.commitTip())
    }
    this.look()
  }

  /**
   * Looks at whether a commit is due.
   *
   * @param wrote Somebody wrote just now: the quiet time starts again.
   */
  look(wrote = false): void {
    this.checkCountAndBytes()
    this.countQuiet(wrote)
  }

  /** The count and byte triggers. */
  private checkCountAndBytes(): void {
    const { canon } = this
    const policy = this.policy
    if (policy === null || !this.host.canCommit()) return
    const uncommitted = canon.cursor - canon.through
    if (uncommitted < policy.maxEntries && canon.entryBytes - canon.baseBytes < policy.maxBytes) {
      return
    }
    if (uncommitted === 0) return
    if (!this.mayRequest()) return
    this.request(canon.strideAfterHead() ?? canon.commitTip())
  }

  /** No commit and no turn to: one can be asked for. The quiet time gives way to it. */
  private mayRequest(): boolean {
    const kind = this.phase.kind
    return kind === "none" || kind === "quiet"
  }

  private countQuiet(wrote: boolean): void {
    const { policy, canon, host } = this
    if (policy === null || this.ended) return
    const now = Date.now()
    if (wrote || this.quietSince === null) this.quietSince = now
    if (canon.cursor <= canon.through) return
    const committing = this.phase
    if (committing.kind === "quiet") {
      if (!wrote) return
      clearTimeout(committing.timer)
      this.phase = { kind: "none" }
    } else if (committing.kind !== "none") {
      return
    }
    // a clock that went back does not make the wait longer than the quiet time
    const left = Math.min(policy.idleMs, this.quietSince + policy.idleMs - now)
    if (left <= 0) {
      if (host.canCommit()) this.request(canon.commitTip())
      return
    }
    const quiet: CommitPhase = {
      kind: "quiet",
      timer: setTimeout(
        () =>
          this.inputs.handle(() => {
            if (this.phase !== quiet) return
            this.phase = { kind: "none" }
            if (host.canCommit() && canon.cursor > canon.through) {
              this.request(canon.commitTip())
            }
          }),
        left
      ),
    }
    this.phase = quiet
  }

  /**
   * Triggers fire in every caught-up client at about the same moment. The one that wrote the
   * last covered entry commits at once; the others wait, and commit only if nobody has.
   */
  private request(target: Snapshot<State>): void {
    const { policy, canon, host } = this
    if (policy === null || this.ended || !this.mayRequest()) return
    if (target.author !== null && host.isMine(target.author)) {
      this.run(target)
      return
    }
    const { min, max } = policy.turnDelayMs
    const { headVersion } = canon
    if (this.phase.kind === "quiet") clearTimeout(this.phase.timer)
    const turn: CommitPhase = {
      kind: "turn",
      timer: setTimeout(
        () =>
          this.inputs.handle(() => {
            if (this.phase !== turn) return
            this.phase = { kind: "none" }
            if (!host.canCommit()) return
            if (canon.headVersion === headVersion && target.index > canon.through) {
              this.run(target)
            } else {
              this.look()
            }
          }),
        min + Math.random() * (max - min)
      ),
    }
    this.phase = turn
  }

  // --- the commit ---

  /**
   * Commits the tip, or takes the commit in course, and calls `then` when it has ended,
   * however it did.
   */
  runTip(then: () => void): void {
    this.run(this.canon.commitTip())
    if (this.phase.kind === "running") this.waiters.push(then)
    else then()
  }

  /**
   * The document ended: no turn to commit and no quiet time counted, and whoever waited for a
   * commit waits no more. A commit in course ends at its next answer.
   */
  stop(): void {
    if (this.phase.kind === "turn" || this.phase.kind === "quiet") {
      clearTimeout(this.phase.timer)
      this.phase = { kind: "none" }
    }
    this.release()
  }

  /** The connection was lost (a `disconnected` push), with what a commit in course asked of it. */
  connectionLost(): void {
    if (this.phase.kind === "running") this.phase.lost = true
  }

  /** Whether a commit is in course. */
  get inCourse(): boolean {
    return this.phase.kind === "running"
  }

  private release(): void {
    for (const then of this.waiters.splice(0)) then()
  }

  /** One commit at a time: while one runs, whoever asks for another gets that one. */
  private run(target: Snapshot<State>): void {
    if (this.ended) return
    const committing = this.phase
    if (committing.kind === "running") return
    if (committing.kind === "turn" || committing.kind === "quiet") clearTimeout(committing.timer)
    const run: CommitRun = { kind: "running", lost: false }
    this.phase = run
    this.inCommit(run, () => this.step(run, target, 0))
  }

  /**
   * A step of a commit: the handler of something it asked for. What the step throws ends the
   * commit, as a failure of it.
   */
  private inCommit(run: CommitRun, step: () => void): void {
    if (this.phase !== run) return
    try {
      step()
    } catch (error) {
      this.end(run, error)
    }
  }

  /** A commit ended: registered, given up, or with `error`. The next one can go. */
  private end(run: CommitRun, error?: unknown): void {
    if (this.phase !== run) return
    if (error !== undefined && !this.ended) this.host.failed(error, run.lost)
    this.phase = { kind: "none" }
    this.release()
    this.look()
  }

  /**
   * A commit, from what it takes to make it to the call that registers it. It starts again from
   * here when a chunk expired between its upload and the commit.
   */
  private step(run: CommitRun, target: Snapshot<State>, attempt: number): void {
    const { canon, host } = this
    // what was taken to commit may be of before this client started again from a head
    // and the head that upgrades a document is the tip, whatever was taken
    if (target.index === canon.cursor || !canon.upgraded) target = canon.commitTip()
    if (target.epoch !== canon.epoch || !host.canCommit() || !canon.isCommittable(target.index)) {
      this.end(run)
      return
    }
    const headKeys = canon.headChunks.keys
    const state = target.state as StateSyncLogJSONValue
    const keys = collectChunkKeys(state)
    const chunks = encodeMissingChunks(state, (key) => headKeys.has(key))
    const root = merkleRoot(state)
    const own: OwnCommit = { root, through: target.index, keys, state, bytes: target.bytes }

    this.uploadAndRegister({
      run,
      at: target,
      attempt,
      expectedHeadVersion: canon.headVersion,
      writer: host.writer(),
      headKeys,
      own,
      chunks,
    })
  }

  private hasGivenUp(job: CommitAttempt<State>): boolean {
    return (
      !this.host.canCommit() ||
      job.at.epoch !== this.canon.epoch ||
      this.canon.headVersion !== job.expectedHeadVersion
    )
  }

  private handleStepFailure(job: CommitAttempt<State>, error: unknown): void {
    // a chunk expired between its upload and the commit: upload again
    const missing = error instanceof StateSyncLogError && error.code === "missingBlob"
    if (!missing || job.attempt >= 2) throw error
    this.step(job.run, job.at, job.attempt + 1)
  }

  private uploadAndRegister(job: CommitAttempt<State>): void {
    const givenUp = () => this.hasGivenUp(job)
    this.chunks.upload(
      () => {
        if (this.ended) return null
        job.run.lost = false
        return { history: job.writer, chunks: [...job.chunks] }
      },
      givenUp,
      (uploaded) =>
        this.inCommit(job.run, () => {
          if (givenUp()) {
            this.end(job.run)
            return
          }
          if ("error" in uploaded) {
            this.handleStepFailure(job, uploaded.error)
            return
          }
          this.registerCommit(job)
        })
    )
  }

  private registerCommit(job: CommitAttempt<State>): void {
    this.inputs.call(
      () => {
        if (this.ended) return null
        job.run.lost = false
        return {
          ...job.writer,
          expectedHeadVersion: job.expectedHeadVersion,
          root: job.own.root,
          through: job.at.index,
          keep: [...job.chunks.keys()],
          drop: [...job.headKeys].filter((key) => !job.own.keys.has(key)),
        }
      },
      (args) => this.connection.commit(args),
      (registered) => this.inCommit(job.run, () => this.onRegistered(job, registered))
    )
  }

  private onRegistered(
    job: CommitAttempt<State>,
    registered: Outcome<StateSyncLogCommitResult>
  ): void {
    // a commit that got in is taken also by a client that has lost the connection since,
    // but not by one that has ended
    if (this.ended) {
      this.end(job.run)
      return
    }
    if (job.at.epoch !== this.canon.epoch) {
      // this client has started again from a head since, maybe of a store that was restored
      this.end(job.run)
      this.host.catchUp()
      return
    }
    if ("error" in registered) {
      this.handleStepFailure(job, registered.error)
      return
    }
    const result = registered.value
    if (!result.ok) {
      if (result.head.headVersion === job.expectedHeadVersion) this.host.catchUp()
      else this.host.headVersionIs(result.head.headVersion)
    } else if (
      this.canon.headVersion === job.expectedHeadVersion &&
      !this.host.adopted(this.canon.adoptOwnCommit(result.head, job.own))
    ) {
      this.host.catchUp()
    }
    this.end(job.run)
  }
}
