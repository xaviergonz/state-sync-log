import {
  type StateSyncLogConnection,
  type StateSyncLogDiscardInfo,
  StateSyncLogError,
  type StateSyncLogLocalPersistence,
  type StateSyncLogPush,
} from "../src/index"
import {
  type StateSyncLogMessageChannel,
  StateSyncLogProtocolClient,
  StateSyncLogProtocolServer,
  type StateSyncLogProtocolServerStore,
} from "../src/protocol"

/**
 * Tests that decide the order in which things happen to a document. Every event from outside
 * is a gate that waits until the test opens it: a call reaching the store, its answer, a push,
 * a disk transaction, a timer, the return of the discard hook. A push can be opened before the
 * answer to the call that caused it.
 *
 *     const scheduler = new Scheduler()
 *     const connection = scheduler.connection("a", storeDoc.createConnection())
 *     const loading = StateSyncLogDoc.load({ connection, ... })
 *     await scheduler.open("a call sync")
 *     await scheduler.run() // opens whatever is waiting, the oldest first, until nothing is
 */

/** "message": one of the protocol, on its way along one direction of a channel. */
export type GateKind = "call" | "reply" | "push" | "message" | "disk" | "timer" | "hook"

export type Gate = {
  readonly id: number
  readonly kind: GateKind
  /** "<owner> <kind> <what>": "a call sync", "a push entries", "disk write", "timer 500". */
  readonly label: string
  /** A timer: when it is due, in the time of the scheduler. */
  readonly due?: number
  /** A timer: whether the document set it. */
  readonly ofDoc?: boolean
  /** Not opened: of a connection that was cut, or a timer that was cleared. */
  cancel?: () => void
  /** A call or its answer: fails with this error where it would have gone through. */
  fail?: (error: unknown) => void
  open(): void
}

const realSetImmediate = setImmediate

/** A chooser for {@link Scheduler.run}: which of the gates that can be opened goes next. */
export type Choose = (gates: readonly Gate[]) => number

export class Scheduler {
  /** The gates that wait, in the order they were made. */
  readonly waiting: Gate[] = []
  /** Every gate that was opened and every note of the test, in order: what a failure prints. */
  readonly trace: string[] = []
  /** Advances as timers are opened. */
  now = 0
  private nextId = 1
  private restore: (() => void) | null = null
  private readonly checks: (() => void)[] = []

  /** Runs after every gate that is opened: throws if something that must hold does not. */
  invariant(check: () => void): void {
    this.checks.push(check)
  }

  note(text: string): void {
    this.trace.push(`# ${text}`)
  }

  private gate(
    kind: GateKind,
    label: string,
    extra: Partial<Gate> = {}
  ): { gate: Gate; opened: Promise<void> } {
    const { promise, resolve } = Promise.withResolvers<void>()
    const gate: Gate = {
      id: this.nextId++,
      kind,
      label,
      ...extra,
      open: resolve,
    }
    this.waiting.push(gate)
    return { gate, opened: promise }
  }

  private remove(gate: Gate): void {
    const at = this.waiting.indexOf(gate)
    if (at >= 0) this.waiting.splice(at, 1)
  }

  /**
   * The gates that can be opened now. Pushes of one connection go in order, and so do the messages
   * of one way of a channel, and timers: only the one that is due first, of those the document set (the others are not the
   * document's to wait for, and are opened only by name).
   */
  openable(): Gate[] {
    const firstPush = new Set<string>()
    let timer: Gate | null = null
    const gates: Gate[] = []
    for (const gate of this.waiting) {
      if (gate.kind === "push" || gate.kind === "message") {
        // "<name> push <kind>" goes in the order of <name>, "<name> message up" in that of the way up
        const owner = gate.label
          .split(" ")
          .slice(0, gate.kind === "push" ? 1 : 3)
          .join(" ")
        if (firstPush.has(owner)) continue
        firstPush.add(owner)
      } else if (gate.kind === "timer") {
        if (!gate.ofDoc) continue
        if (timer === null || (gate.due as number) < (timer.due as number)) timer = gate
        continue
      }
      gates.push(gate)
    }
    if (timer !== null) gates.push(timer)
    return gates
  }

  /** Lets everything that can run without a gate run. */
  async flush(): Promise<void> {
    for (let i = 0; i < 4; i++) await new Promise<void>((resolve) => realSetImmediate(resolve))
  }

  private async openGate(gate: Gate): Promise<void> {
    this.remove(gate)
    if (gate.kind === "timer") this.now = Math.max(this.now, gate.due as number)
    this.trace.push(gate.label)
    gate.open()
    await this.flush()
    for (const check of this.checks) check()
  }

  /** A push that never arrives: its gate goes without opening. */
  async dropExact(gate: Gate): Promise<void> {
    this.remove(gate)
    this.trace.push(`${gate.label} lost`)
    await this.flush()
    for (const check of this.checks) check()
  }

  /**
   * Opens the oldest waiting gate whose label starts with `label`, waiting for it to be there
   * if it is not yet (it throws if nothing else is going to bring it).
   */
  async open(label: string): Promise<void> {
    await this.flush()
    const gate = this.waiting.find((gate) => gate.label.startsWith(label))
    if (gate === undefined) {
      throw new Error(`no gate "${label}" among: ${this.describe()}`)
    }
    await this.openGate(gate)
  }

  /**
   * Fails the oldest waiting call or answer whose label starts with `label`: the document gets
   * that error ("unavailable" if none is given). Failing a "call" gate, the store never sees it.
   */
  async fail(label: string, error: unknown = new StateSyncLogError("unavailable")): Promise<void> {
    await this.flush()
    const gate = this.waiting.find((gate) => gate.label.startsWith(label) && gate.fail)
    if (gate === undefined) {
      throw new Error(`no gate "${label}" to fail among: ${this.describe()}`)
    }
    this.remove(gate)
    this.trace.push(`${gate.label} fails`)
    gate.fail?.(error)
    await this.flush()
    for (const check of this.checks) check()
  }

  /** Opens that gate, one {@link openable} gave. */
  async openExact(gate: Gate): Promise<void> {
    await this.openGate(gate)
  }

  /** Fails that call or answer, as {@link fail} does. */
  async failExact(
    gate: Gate,
    error: unknown = new StateSyncLogError("unavailable")
  ): Promise<void> {
    if (!gate.fail) throw new Error(`gate "${gate.label}" cannot fail`)
    this.remove(gate)
    this.trace.push(`${gate.label} fails`)
    gate.fail(error)
    await this.flush()
    for (const check of this.checks) check()
  }

  /** Whether a gate with that label waits. */
  async has(label: string): Promise<boolean> {
    await this.flush()
    return this.waiting.some((gate) => gate.label.startsWith(label))
  }

  /**
   * Opens gates until none can be opened, or `until` says so, or `maxSteps` have been opened
   * (which throws: a document with a working connection comes to rest). Which gate goes next is
   * the oldest, or the one `choose` picks. Timers of the document are opened too, unless
   * `timers` is false.
   */
  async run(
    options: {
      choose?: Choose
      until?: () => boolean
      except?: (gate: Gate) => boolean
      timers?: boolean
      maxSteps?: number
    } = {}
  ): Promise<number> {
    const { choose, until, except, timers = true, maxSteps = 500 } = options
    await this.flush()
    let steps = 0
    for (;;) {
      if (until?.()) return steps
      const gates = this.openable().filter(
        (gate) => (timers || gate.kind !== "timer") && !except?.(gate)
      )
      if (gates.length === 0) return steps
      if (steps++ >= maxSteps) {
        throw new Error(`still going after ${maxSteps} gates:\n${this.trace.slice(-40).join("\n")}`)
      }
      await this.openGate(gates[choose ? choose(gates) : 0])
    }
  }

  describe(): string {
    return this.waiting.map((gate) => gate.label).join(", ") || "(none)"
  }

  /**
   * A connection whose calls and pushes wait at gates: "<name> call <method>" lets the call
   * reach the store, "<name> reply <method>" lets its answer (or its failure) back, and
   * "<name> push <kind>" delivers a push.
   */
  connection(name: string, inner: StateSyncLogConnection): GatedConnection {
    const listeners = new Set<(push: StateSyncLogPush) => void>()
    /** Goes up when the connection is cut: what was in flight fails. */
    let life = 0
    /** The lives whose calls were left on their way when they ended: they are answered. */
    const held = new Set<number>()
    let online = true
    const cut = new Map<() => void, "push" | "call">()
    const unavailable = () => new StateSyncLogError("unavailable")
    const inFlight: Record<string, number> = {}
    const late = { count: 0 }

    inner.subscribe((push) => {
      if (!online) return
      const { gate, opened } = this.gate("push", `${name} push ${push.kind}`)
      const mine = life
      const cancel = () => this.remove(gate)
      cut.set(cancel, "push")
      opened.then(() => {
        cut.delete(cancel)
        if (mine !== life) return
        for (const listener of [...listeners]) listener(push)
      })
    })

    const wait = async (kind: "call" | "reply", method: string, mine: number): Promise<void> => {
      if ((mine !== life && !held.has(mine)) || !online) throw unavailable()
      const { gate, opened } = this.gate(kind, `${name} ${kind} ${method}`)
      const { promise, reject } = Promise.withResolvers<never>()
      promise.catch(() => {})
      const cancel = () => {
        this.remove(gate)
        reject(unavailable())
      }
      gate.fail = reject
      cut.set(cancel, "call")
      try {
        await Promise.race([opened, promise])
      } finally {
        cut.delete(cancel)
      }
    }

    const gated = <Args extends unknown[], Result>(
      method: string,
      call: (...args: Args) => Promise<Result>
    ) => {
      return async (...args: Args): Promise<Result> => {
        const mine = life
        inFlight[method] = (inFlight[method] ?? 0) + 1
        try {
          await wait("call", method, mine)
          let result: { value: Result } | { error: unknown }
          try {
            result = { value: await call(...args) }
          } catch (error) {
            result = { error }
          }
          await wait("reply", method, mine)
          if (mine !== life) late.count++
          if ("error" in result) throw result.error
          return result.value
        } finally {
          inFlight[method]--
        }
      }
    }

    const emit = (push: StateSyncLogPush) => {
      for (const listener of [...listeners]) listener(push)
    }

    return {
      docId: inner.docId,
      sync: gated("sync", inner.sync),
      append: gated("append", inner.append),
      commit: gated("commit", inner.commit),
      putBlobs: gated("putBlobs", inner.putBlobs),
      touchBlobs: gated("touchBlobs", inner.touchBlobs),
      getBlobs: gated("getBlobs", inner.getBlobs),
      joinEphemeral: inner.joinEphemeral,
      subscribe(listener) {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
      disconnect: (options = {}) => {
        if (!online) return
        this.trace.push(`${name} disconnect${options.hold ? ", its calls still on their way" : ""}`)
        online = false
        if (options.hold) held.add(life)
        life++
        for (const [cancel, kind] of [...cut]) {
          if (options.hold && kind === "call") continue
          cancel()
          cut.delete(cancel)
        }
        emit({ kind: "disconnected" })
      },
      reconnect: () => {
        if (online) return
        this.trace.push(`${name} reconnect`)
        online = true
        emit({ kind: "behind" })
      },
      push: emit,
      inFlight,
      get late() {
        return late.count
      },
      get online() {
        return online
      },
    }
  }

  /**
   * A connection over the protocol: a client and a server on a channel whose messages wait at
   * gates, "<name> message up" and "<name> message down", each way in order, as a socket
   * carries them. The server serves the document of `store`. Cutting it closes the channel:
   * what was on its way is lost, the client fails its calls and the server stops; bringing it
   * back opens another channel, with a new server. The calls of a cut channel never come back,
   * so `hold` does nothing here.
   */
  protocolConnection(
    name: string,
    docId: string,
    store: StateSyncLogProtocolServerStore
  ): GatedConnection {
    let life = 0
    let online = true
    const toServer = new Set<(message: Uint8Array) => void>()
    const toClient = new Set<(message: Uint8Array) => void>()
    const cut = new Set<() => void>()
    const seen: Record<string, number> = {}
    const count = (what: string) => {
      seen[what] = (seen[what] ?? 0) + 1
    }
    const carry = (way: "up" | "down", to: Set<(message: Uint8Array) => void>) => {
      return (message: Uint8Array) => {
        if (!online) return
        // the sender may write over its buffer once it is sent
        const copy = message.slice()
        const { gate, opened } = this.gate("message", `${name} message ${way}`)
        const mine = life
        const cancel = () => this.remove(gate)
        cut.add(cancel)
        opened.then(() => {
          cut.delete(cancel)
          if (mine !== life) return
          for (const listener of [...to]) listener(copy)
        })
      }
    }
    const end =
      (listeners: Set<(message: Uint8Array) => void>) =>
      (listener: (message: Uint8Array) => void) => {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      }
    const clientChannel: StateSyncLogMessageChannel = {
      send: carry("up", toServer),
      onMessage: end(toClient),
    }
    const serverChannel: StateSyncLogMessageChannel = {
      send: carry("down", toClient),
      onMessage: end(toServer),
    }
    const serve = () => new StateSyncLogProtocolServer({ channel: serverChannel, store })
    let server = serve()
    // no heartbeat: nothing is lost on a channel that is up, and its interval is not a gate
    const client = new StateSyncLogProtocolClient({ channel: clientChannel, heartbeatMs: 0 })
    const inner = client.createConnection(docId)

    const listeners = new Set<(push: StateSyncLogPush) => void>()
    const inFlight: Record<string, number> = {}
    const emit = (push: StateSyncLogPush) => {
      for (const listener of [...listeners]) listener(push)
    }
    let unsubscribe: (() => void) | null = null
    const counted = <Args extends unknown[], Result>(
      method: string,
      call: (...args: Args) => Promise<Result>
    ) => {
      return async (...args: Args): Promise<Result> => {
        inFlight[method] = (inFlight[method] ?? 0) + 1
        try {
          return await call(...args)
        } finally {
          inFlight[method]--
        }
      }
    }

    return {
      docId,
      sync: counted("sync", inner.sync),
      append: counted("append", inner.append),
      commit: counted("commit", inner.commit),
      putBlobs: counted("putBlobs", inner.putBlobs),
      touchBlobs: counted("touchBlobs", inner.touchBlobs),
      getBlobs: counted("getBlobs", inner.getBlobs),
      joinEphemeral: inner.joinEphemeral,
      subscribe(listener) {
        listeners.add(listener)
        unsubscribe ??= inner.subscribe((push) => {
          if (push.kind === "behind") count("protocol: behind")
          if (push.kind === "entries" && (inFlight.append ?? 0) > 0) {
            count("protocol: entries before the answer to the append")
          }
          emit(push)
        })
        return () => {
          listeners.delete(listener)
          if (listeners.size > 0) return
          unsubscribe?.()
          unsubscribe = null
        }
      },
      disconnect: () => {
        if (!online) return
        this.trace.push(`${name} disconnect`)
        online = false
        life++
        for (const cancel of cut) cancel()
        cut.clear()
        server.dispose()
        client.notifyClose()
      },
      reconnect: () => {
        if (online) return
        this.trace.push(`${name} reconnect`)
        online = true
        server = serve()
        if (listeners.size > 0) count("protocol: subscribes again")
        client.notifyOpen()
      },
      push: emit,
      inFlight,
      late: 0,
      seen,
      get online() {
        return online
      },
    }
  }

  /** A persistence whose transactions wait at gates: "<name> disk load" and "<name> disk write". */
  persistence(name: string, inner: StateSyncLogLocalPersistence): StateSyncLogLocalPersistence {
    return {
      load: async (docId) => {
        await this.gate("disk", `${name} disk load`).opened
        return inner.load(docId)
      },
      write: async (docId, request) => {
        await this.gate("disk", `${name} disk write`).opened
        return inner.write(docId, request)
      },
    }
  }

  /**
   * A discard hook that keeps what it is told in `calls` and starts work that ends when
   * "<name> hook <reason>" is opened, which nothing waits for.
   */
  hook<State>(name: string): GatedHook<State> {
    const calls: StateSyncLogDiscardInfo<State>[] = []
    const hook = (info: StateSyncLogDiscardInfo<State>) => {
      calls.push(info)
      void this.gate("hook", `${name} hook ${info.reason}`).opened
    }
    return Object.assign(hook, { calls })
  }

  /**
   * Takes over `setTimeout` and `clearTimeout`: each timer is a gate, "timer <ms>" ("store
   * timer <ms>" for one the store sets), and the
   * scheduler's `now` goes on as they are opened, and `Date.now` with it. Also `Math.random`,
   * which gives what `random` gives. Undone by {@link uninstall}.
   */
  install(random: () => number = () => 0.5): void {
    if (this.restore !== null) return
    const { setTimeout: realSet, clearTimeout: realClear } = globalThis
    const realRandom = Math.random
    const timers = new Map<object, Gate>()
    const set = (callback: () => void, ms = 0) => {
      // a timer of the document, or of what it is made of: not one of a driver, a test or a store
      const stack = new Error().stack ?? ""
      const ofDoc = /src\/doc\/(?!drivers\.)/.test(stack)
      // the store's are named, so that a test can open them
      const of = /src\/store\//.test(stack) ? "store " : ""
      const { gate, opened } = this.gate("timer", `${of}timer ${Math.round(ms)}`, {
        due: this.now + ms,
        ofDoc,
      })
      const handle = { gate, unref() {}, ref() {} }
      timers.set(handle, gate)
      let cleared = false
      gate.cancel = () => {
        cleared = true
        this.remove(gate)
      }
      opened.then(() => {
        timers.delete(handle)
        if (!cleared) callback()
      })
      return handle
    }
    const clear = (handle: unknown) => {
      const gate = timers.get(handle as object)
      if (gate === undefined) return
      timers.delete(handle as object)
      gate.cancel?.()
    }
    globalThis.setTimeout = set as unknown as typeof setTimeout
    globalThis.clearTimeout = clear as unknown as typeof clearTimeout
    Math.random = random
    // the clock goes with the timers: what a document counts with it is the same in every run
    const realNow = Date.now
    const startedAt = realNow()
    Date.now = () => startedAt + this.now
    this.restore = () => {
      globalThis.setTimeout = realSet
      globalThis.clearTimeout = realClear
      Math.random = realRandom
      Date.now = realNow
    }
  }

  uninstall(): void {
    this.restore?.()
    this.restore = null
  }

  /** The timers the document set that still wait. */
  docTimers(): Gate[] {
    return this.waiting.filter((gate) => gate.kind === "timer" && gate.ofDoc)
  }
}

export type GatedConnection = StateSyncLogConnection & {
  /**
   * Cuts the connection: calls in flight and later ones fail, pushes are lost. With `hold`,
   * the calls in flight stay on their way, as requests a network still carries: one that is
   * answered once the connection is back gives its answer.
   */
  disconnect(options?: { hold?: boolean }): void
  /** Brings it back, with the "behind" push a transport gives. */
  reconnect(): void
  /** Gives a push to the document at once, as the transport would. */
  push(push: StateSyncLogPush): void
  readonly online: boolean
  /** The answers given after the connection was cut and brought back, of calls it held. */
  readonly late: number
  /** The calls of each method the document is waiting for now. */
  inFlight: Record<string, number>
  /** What the connection went through that a test counts, by name. */
  readonly seen?: Record<string, number>
}

export type GatedHook<State> = ((info: StateSyncLogDiscardInfo<State>) => void) & {
  calls: StateSyncLogDiscardInfo<State>[]
}

/** A seeded generator: the same seed gives the same run. */
export function seeded(seed: number): () => number {
  let state = seed >>> 0 || 1
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 0x1_0000_0000
  }
}

/**
 * Every order in which the gates of a scenario can be opened, each one played from the start.
 * `play` builds the scenario from nothing and returns the check to make once it has come to
 * rest. Stops at `maxRuns` (the number of runs it made is returned with whether it saw them
 * all).
 */
export async function explore(
  play: (scheduler: Scheduler) => Promise<() => void | Promise<void>>,
  options: { maxRuns?: number; maxSteps?: number; timers?: boolean } = {}
): Promise<{ runs: number; complete: boolean }> {
  const { maxRuns = 2000, maxSteps = 200, timers = true } = options
  /** The choice made at each step of the run in course, and how many there were. */
  let prefix: number[] = []
  let runs = 0
  for (;;) {
    const scheduler = new Scheduler()
    const taken: { choice: number; of: number }[] = []
    const choose: Choose = (gates) => {
      const choice = prefix[taken.length] ?? 0
      taken.push({ choice, of: gates.length })
      return choice
    }
    try {
      const check = await play(scheduler)
      await scheduler.run({ choose, maxSteps, timers })
      await check()
    } catch (error) {
      const order = taken.map(({ choice }) => choice).join(",")
      const message = error instanceof Error ? error.message : String(error)
      throw new Error(`${message}\norder [${order}]:\n${scheduler.trace.join("\n")}`, {
        cause: error,
      })
    } finally {
      scheduler.uninstall()
    }
    runs++
    // the next order: the last step that had another choice takes it
    let at = taken.length - 1
    while (at >= 0 && taken[at].choice + 1 >= taken[at].of) at--
    if (at < 0) return { runs, complete: true }
    if (runs >= maxRuns) return { runs, complete: false }
    prefix = [...taken.slice(0, at).map(({ choice }) => choice), taken[at].choice + 1]
  }
}
