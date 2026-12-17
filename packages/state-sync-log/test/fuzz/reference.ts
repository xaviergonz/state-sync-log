import { decodeEntry } from "../../src/encoding/codec"
import { applyOps, isStateSyncLogError, type StateSyncLogEntry } from "../../src/index"

/**
 * What the document must be at each index of the log, made apart from the client: every entry
 * the storage took, in order, folded from the state the document was created with. A tx that
 * does not apply, or that the rules reject, leaves the state as it was. One log per generation
 * of the store: a restored one starts as the copy of the log the backup had.
 *
 * After a deploy with a migration (algorithm.md section 7), a client of the newer code based on
 * a head of the older one decides each entry after that head in the older shape, by the newer
 * rules on what the migration makes of it; the head that upgrades the document holds the
 * migrated state of that, decided from the last head of the older code; and every entry after
 * it is of the newer shape and rules.
 *
 * It shares the semantics of the ops with the client (`applyOps`), not its code for replay,
 * heads, chunks, migrations, the local copy or the outbox.
 */

/** What the log made of an entry: it applied, or the rules or its ops rejected it. */
export type Verdict = "accepted" | "validation" | "opError"

type Validate<State> = (state: State, context: { previous: State }) => void

/** A head the store took: through which index, and of which version of the code. */
export type Head = { through: number; version: number }

/** The states from one index on, decided by one set of rules. */
type Chain<State> = {
  from: number
  /** `states[i]`: at `from + i`. */
  states: State[]
  /** `verdicts[i]`: of the entry at `from + i + 1`. */
  verdicts: Verdict[]
  step: (previous: State, entry: StateSyncLogEntry) => { state: State; verdict: Verdict }
}

type Log<State> = {
  entries: StateSyncLogEntry[]
  /** The index of each tx in the log, by its id. */
  ids: Map<string, number>
  heads: Head[]
  chains: Map<string, Chain<State>>
}

export class Reference<State extends object> {
  private readonly logs = new Map<string, Log<State>>()
  /** Every tx that was ever in a log, by its id: `${client}:${seq}`. */
  readonly logged = new Set<string>()
  /** The rules and the migration of the newer code, once it is deployed with a migration. */
  private upgrade: { validate: Validate<State>; migrate: (state: State) => State } | null = null

  /**
   * @param recorded told of each tx as the storage takes it, before anything else sees it.
   */
  constructor(
    private readonly validate: Validate<State>,
    private readonly recorded: (id: string) => void = () => {}
  ) {}

  /** The log of a generation, which starts empty from the state the document was created with. */
  begin(generation: string, initial: State): void {
    const log: Log<State> = {
      entries: [],
      ids: new Map(),
      heads: [{ through: 0, version: 1 }],
      chains: new Map(),
    }
    log.chains.set(
      "1",
      this.chain(0, initial, (previous, entry) => this.decide(previous, entry))
    )
    this.logs.set(generation, log)
  }

  /** Newer code that migrates is deployed: what a client of it decides from here on. */
  deployUpgrade(validate: Validate<State>, migrate: (state: State) => State): void {
    this.upgrade = { validate, migrate }
  }

  /**
   * Entries the storage took, in the log of the generation the append was made in. A tx is in
   * a log once: one sent again, because its answer was lost, is one the storage already has.
   */
  record(generation: string, entries: readonly StateSyncLogEntry[]): void {
    const log = this.log(generation)
    for (const entry of entries) {
      if (entry.index !== log.entries.length + 1) {
        throw new Error(`the storage took entry ${entry.index} after ${log.entries.length}`)
      }
      const id = `${entry.client}:${entry.seq}`
      if (log.ids.has(id)) {
        throw new Error(`the storage took ${id} again, as entry ${entry.index}`)
      }
      log.entries.push({ ...entry })
      log.ids.set(id, entry.index)
      this.logged.add(id)
      this.recorded(id)
    }
  }

  /** A commit the storage took. */
  committed(generation: string, head: Head): void {
    const { heads } = this.log(generation)
    const last = heads[heads.length - 1]
    if (head.through < last.through) {
      throw new Error(`a head through ${head.through} after one through ${last.through}`)
    }
    heads.push({ ...head })
  }

  /** The heads the store took in a generation, in order: what a backup has of them. */
  headsOf(generation: string): Head[] {
    return this.log(generation).heads.map((head) => ({ ...head }))
  }

  /** A backup of the log of `from` up to `lastIndex`, with its heads, is restored: `to`. */
  fork(from: string, to: string, lastIndex: number, heads: Head[]): void {
    const log = this.log(from)
    this.stateAt(from, lastIndex)
    const entries = log.entries.slice(0, lastIndex)
    const first = log.chains.get("1") as Chain<State>
    const chains = new Map<string, Chain<State>>()
    chains.set("1", {
      ...first,
      states: first.states.slice(0, lastIndex + 1),
      verdicts: first.verdicts.slice(0, lastIndex),
    })
    this.logs.set(to, {
      entries,
      ids: new Map(entries.map((entry) => [`${entry.client}:${entry.seq}`, entry.index])),
      heads: heads.map((head) => ({ ...head })),
      chains,
    })
  }

  lastIndex(generation: string): number {
    return this.log(generation).entries.length
  }

  has(generation: string): boolean {
    return this.logs.has(generation)
  }

  /** The index of a tx in the log of a generation, if it is in it. */
  indexOf(generation: string, id: string): number | undefined {
    return this.log(generation).ids.get(id)
  }

  /**
   * What the log of a generation made of a tx: by the newer rules after the head that upgraded
   * the document, by the older ones before it.
   */
  verdictOf(generation: string, id: string): Verdict | undefined {
    const index = this.indexOf(generation, id)
    if (index === undefined) return undefined
    const upgraded = this.upgradeOf(generation)
    if (upgraded !== null && index > upgraded.upgrade.through) {
      return this.verdictIn(generation, this.upgradedChain(generation), index)
    }
    return this.verdictIn(generation, this.first(generation), index)
  }

  /** The verdict a client of the newer code based on a head of the older one gives a tx. */
  windowVerdictOf(generation: string, base: Head, id: string): Verdict | undefined {
    const index = this.indexOf(generation, id)
    if (index === undefined || base.version !== 1 || index <= base.through) return undefined
    return this.verdictIn(generation, this.window(generation, base.through), index)
  }

  /**
   * How many entries the head that upgraded the document decided otherwise than the older code
   * did, between the last head of that code and itself.
   */
  decidedAgainOtherwise(generation: string): number {
    const upgraded = this.upgradeOf(generation)
    if (upgraded === null) return 0
    const { from, upgrade } = upgraded
    const window = this.window(generation, from.through)
    let count = 0
    for (let index = from.through + 1; index <= upgrade.through; index++) {
      if (
        this.verdictIn(generation, window, index) !==
        this.verdictIn(generation, this.first(generation), index)
      ) {
        count++
      }
    }
    return count
  }

  /** What the document is once the entries up to `index` are applied, by the older rules. */
  stateAt(generation: string, index: number): State {
    return this.at(generation, this.first(generation), index)
  }

  /**
   * What a client of the newer code that migrates holds at `index`, based on `base`: the state
   * of the head that upgraded the document and what follows it, or, based on a head of the
   * older code, the migrated state of the entries after it decided by the newer rules.
   */
  migratedAt(generation: string, base: Head, index: number): State {
    const { migrate } = this.upgradeRules()
    if (base.version === 1) {
      return migrate(this.at(generation, this.window(generation, base.through), index))
    }
    return this.at(generation, this.upgradedChain(generation), index)
  }

  /** What the state of a head the store took is, in the shape of its code. */
  headState(generation: string, head: Head): State {
    if (head.version === 1 || this.upgrade === null) return this.stateAt(generation, head.through)
    return this.at(generation, this.upgradedChain(generation), head.through)
  }

  /** The head that upgraded the document, and the last one of the older code before it. */
  private upgradeOf(generation: string): { upgrade: Head; from: Head } | null {
    if (this.upgrade === null) return null
    const { heads } = this.log(generation)
    const at = heads.findIndex((head) => head.version === 2)
    if (at === -1) return null
    const from = heads
      .slice(0, at)
      .reverse()
      .find((head) => head.version === 1) as Head
    return { upgrade: heads[at], from }
  }

  private first(generation: string): Chain<State> {
    return this.log(generation).chains.get("1") as Chain<State>
  }

  /**
   * The entries after the head through `from`, in the older shape, by the newer rules on what
   * the migration makes of them.
   */
  private window(generation: string, from: number): Chain<State> {
    const log = this.log(generation)
    const key = `window ${from}`
    let chain = log.chains.get(key)
    if (chain === undefined) {
      const { validate, migrate } = this.upgradeRules()
      chain = this.chain(from, this.stateAt(generation, from), (previous, entry) =>
        this.decide(previous, entry, (candidate) =>
          validate(migrate(candidate), { previous: migrate(previous) })
        )
      )
      log.chains.set(key, chain)
    }
    return chain
  }

  /** From the head that upgraded the document on, by the newer rules. */
  private upgradedChain(generation: string): Chain<State> {
    const log = this.log(generation)
    let chain = log.chains.get("2")
    if (chain === undefined) {
      const upgraded = this.upgradeOf(generation)
      if (upgraded === null) throw new Error(`nothing upgraded the document in ${generation}`)
      const { validate, migrate } = this.upgradeRules()
      const { upgrade, from } = upgraded
      const window = this.window(generation, from.through)
      const start = migrate(this.at(generation, window, upgrade.through))
      chain = this.chain(upgrade.through, start, (previous, entry) =>
        this.decide(previous, entry, (candidate) => validate(candidate, { previous }))
      )
      log.chains.set("2", chain)
    }
    return chain
  }

  private upgradeRules() {
    if (this.upgrade === null) throw new Error("no code with a migration was deployed")
    return this.upgrade
  }

  private chain(from: number, initial: State, step: Chain<State>["step"]): Chain<State> {
    return { from, states: [initial], verdicts: [], step }
  }

  private at(generation: string, chain: Chain<State>, index: number): State {
    const { entries } = this.log(generation)
    if (index > entries.length) {
      throw new Error(`index ${index} is past the log, which ends at ${entries.length}`)
    }
    if (index < chain.from) throw new Error(`index ${index} is before ${chain.from}`)
    const { states, verdicts } = chain
    while (chain.from + states.length - 1 < index) {
      const previous = states[states.length - 1]
      const { state, verdict } = chain.step(previous, entries[chain.from + states.length - 1])
      states.push(state)
      verdicts.push(verdict)
    }
    return states[index - chain.from]
  }

  private verdictIn(generation: string, chain: Chain<State>, index: number): Verdict | undefined {
    if (index <= chain.from) return undefined
    this.at(generation, chain, index)
    return chain.verdicts[index - chain.from - 1]
  }

  private decide(
    previous: State,
    entry: StateSyncLogEntry,
    validate: (candidate: State) => void = (candidate) => this.validate(candidate, { previous })
  ): { state: State; verdict: Verdict } {
    const tx = decodeEntry(entry)
    if (tx === null) return { state: previous, verdict: "accepted" }
    if (tx === "newerFormat") throw new Error(`entry ${entry.index} is of a newer format`)
    try {
      const candidate = applyOps(previous, tx.ops)
      validate(candidate)
      return { state: candidate, verdict: "accepted" }
    } catch (error) {
      if (isStateSyncLogError(error) && (error.code === "opError" || error.code === "validation")) {
        return { state: previous, verdict: error.code }
      }
      throw error
    }
  }

  private log(generation: string) {
    const log = this.logs.get(generation)
    if (log === undefined) throw new Error(`no log of generation ${generation}`)
    return log
  }
}
