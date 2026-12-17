import type { StateSyncLogError } from "../contracts/error"
import type { StateSyncLogJSONValue } from "../contracts/json"
import { recordOps } from "../createOps/createOps"
import type { Tx } from "../encoding/codec"
import { type AppliedOps, applyOpsCopyOnWrite, OpError } from "../ops/applyOps"
import type { StateSyncLogOp, StateSyncLogResolvedOp } from "../ops/ops"
import { computeReconcileOps } from "../ops/reconcile"
import { plainOf } from "../ops/wideObject"
import { deepFreeze } from "../utils/deep"
import { trackedValidatorOf } from "../validation/trackedValidator"
import {
  checkNothingReturned,
  rejectionMessage,
  rejectionOf,
  type StateSyncLogValidate,
} from "../validation/validate"
import type { StateSyncLogApplyTx, StateSyncLogSchema } from "./types"

// What the application says of its data, as its schema gives it: which shape each version of
// the code keeps the state in, and which txs the last one takes. Nothing here knows of the log.

export type TxResult<State> =
  | ({ ok: true } & AppliedOps<State>)
  | { ok: false; reason: "validation" | "opError"; message?: string }

/** Something the code of the application threw that is not a rejection. */
export class ValidatorFault {
  constructor(readonly error: unknown) {}
}

// biome-ignore lint/suspicious/noExplicitAny: each migration has the shape of its own version
type Migrate = (draft: any) => void | undefined

export class Rules<State extends object> {
  /** The version of this code. */
  readonly version: number
  readonly validate: StateSyncLogValidate<State> | undefined
  readonly applyTx: StateSyncLogApplyTx<State> | undefined
  /** The versions that change the shape of the state, in order. */
  private readonly migrations: [version: number, migrate: Migrate][] = []
  private readonly freeze: boolean

  constructor(schema: StateSyncLogSchema<State>, freezeState: boolean | undefined) {
    this.freeze = freezeState !== false
    const version = schema.version ?? 1
    if (!Number.isInteger(version) || version < 1) {
      throw new TypeError(`version is a whole number from 1: ${version} is not`)
    }
    if (schema.validate !== undefined && schema.applyTx !== undefined) {
      throw new TypeError("validate and applyTx exclude each other")
    }
    for (const [key, migrate] of Object.entries(schema.migrations ?? {})) {
      const to = Number(key)
      if (!Number.isInteger(to) || to < 2 || to > version) {
        throw new TypeError(`a migration is of a version from 2 to ${version}: ${key} is not`)
      }
      this.migrations.push([to, migrate])
    }
    this.migrations.sort(([a], [b]) => a - b)
    this.version = version
    this.validate = schema.validate
    this.applyTx = schema.applyTx
  }

  frozen(state: State): State {
    return this.freeze ? deepFreeze(state) : state
  }

  /** A state a batch left, as it is given out: plain JSON. The same one each time. */
  plain(state: State): State {
    return plainOf(state)
  }

  /** Whether a version after `from`, up to `to`, changed the shape of the state. */
  migratesBetween(from: number, to: number): boolean {
    return this.migrations.some(([version]) => version > from && version <= to)
  }

  /** A tx this code cannot place: it was written for another shape of the state. */
  isOutdated(tx: Tx): boolean {
    return tx.ver > this.version || this.migratesBetween(tx.ver, this.version)
  }

  /** Takes a state from the shape of one version to the shape of a later one. */
  migrate(state: StateSyncLogJSONValue, from: number, to: number): StateSyncLogJSONValue {
    for (const [version, migrate] of this.migrations) {
      if (version <= from || version > to) continue
      try {
        // through ops, as an edit: what a migration leaves is a state any tx could have left
        const ops = recordOps(state as object, migrate)
        state = applyOpsCopyOnWrite(state as object, ops, this.freeze)
          .state as StateSyncLogJSONValue
      } catch (error) {
        throw new ValidatorFault(error)
      }
    }
    return state
  }

  /**
   * Applies and validates a tx. A rejection is a result; a validator that breaks is thrown.
   *
   * @param options.replayed The tx is one of a batch that is being replayed: the state it leaves
   *   may hold wide objects (ops/wideObject.ts), and so may the one it is given. Whoever replays
   *   the batch gives what it leaves to `plain` before anybody else sees it.
   */
  run(
    previous: State,
    ops: readonly StateSyncLogOp[],
    source: "local" | "remote",
    options?: { probe?: boolean; replayed?: boolean }
  ): TxResult<State> {
    const probe = options?.probe ?? false
    const replayed = options?.replayed ?? false
    let applied: AppliedOps<State>
    try {
      // frozen before anybody sees it: a state changed in place is no longer what the log says
      applied = applyOpsCopyOnWrite(previous, ops, this.freeze, replayed)
    } catch (error) {
      if (error instanceof OpError) return { ok: false, reason: "opError", message: error.message }
      throw error
    }
    const { applyTx, validate } = this
    try {
      if (applyTx) {
        checkNothingReturned(
          applyTx.apply(applied.resolvedOps, {
            previous,
            candidate: applied.state,
            inverseOps: applied.inverseOps,
            txOps: ops,
            source,
          })
        )
      } else if (validate) {
        const rejection = trackedValidatorOf(validate)(applied.state, previous, ops, probe)
        if (rejection) {
          return { ok: false, reason: "validation", message: rejectionMessage(rejection) }
        }
      }
    } catch (error) {
      let rejection: StateSyncLogError | null
      try {
        rejection = rejectionOf(error)
      } catch (fault) {
        throw new ValidatorFault(fault)
      }
      if (rejection) {
        return { ok: false, reason: "validation", message: rejectionMessage(rejection) }
      }
    }
    return { ok: true, ...applied }
  }

  /**
   * A tx of a document this code is upgrading, written for the shape of version `ver`, which
   * this code has a migration ahead of. It is applied to the state in that shape (`raw`), and
   * decided on what it leaves once migrated. `raw` in the answer is that state after the tx,
   * if it was taken.
   */
  runOlder(
    canonical: State,
    raw: StateSyncLogJSONValue,
    ver: number,
    ops: readonly StateSyncLogOp[]
  ): { result: TxResult<State>; raw: StateSyncLogJSONValue } {
    let next: StateSyncLogJSONValue
    try {
      next = applyOpsCopyOnWrite(raw as object, ops, this.freeze).state as StateSyncLogJSONValue
    } catch (error) {
      if (error instanceof OpError) {
        return { result: { ok: false, reason: "opError", message: error.message }, raw }
      }
      throw error
    }
    const target = this.migrate(next, ver, this.version)
    const result = this.run(
      canonical,
      computeReconcileOps(canonical as StateSyncLogJSONValue, target),
      "remote"
    )
    return { result, raw: result.ok ? next : raw }
  }

  /** The mirror starts again from a state. */
  reset(state: State): void {
    try {
      this.applyTx?.reset(state)
    } catch (error) {
      throw new ValidatorFault(error)
    }
  }

  /** The mirror takes back a tx it had taken. */
  revert(inverseOps: readonly StateSyncLogResolvedOp[], previous: State, candidate: State): void {
    const { applyTx } = this
    if (!applyTx) return
    try {
      applyTx.revert(inverseOps, { previous, candidate })
    } catch (error) {
      throw new ValidatorFault(error)
    }
  }

  /** Runs what touches the mirror as one batch, if it has batches. */
  batch(run: () => void): void {
    const { applyTx } = this
    if (!applyTx?.batch) {
      run()
      return
    }
    let runs = 0
    try {
      applyTx.batch(() => {
        runs++
        run()
      })
    } catch (error) {
      if (error instanceof ValidatorFault) throw error
      throw new ValidatorFault(error)
    }
    if (runs !== 1) throw new ValidatorFault(new Error("applyTx.batch must call run once"))
  }
}
