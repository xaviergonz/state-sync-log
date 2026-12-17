import { StateSyncLogError } from "../contracts/error"
import { startRecording } from "../createOps/createOps"
import type { StateSyncLogDraft } from "../createOps/interface"
import type { StateSyncLogTx } from "../doc/types"
import type { StateSyncLogOp } from "../ops/ops"
import { noteWholeRead } from "../validation/reads"
import {
  placeOf,
  type StateSyncLogLens,
  type StateSyncLogLensDoc,
  type StateSyncLogLensValue,
} from "./lens"

/** What a recipe edits: a document or a lens. */
// biome-ignore lint/suspicious/noExplicitAny: any document, any lens
export type StateSyncLogDraftTarget = StateSyncLogLensDoc<any> | StateSyncLogLens<any>

/** The draft of what each of a list of targets is on, in its order. */
export type StateSyncLogDraftsOf<Targets extends readonly StateSyncLogDraftTarget[]> = {
  -readonly [Index in keyof Targets]: Targets[Index] extends StateSyncLogLens<infer Value>
    ? StateSyncLogDraft<NonNullable<Value>>
    : Targets[Index] extends StateSyncLogLensDoc<infer State>
      ? StateSyncLogDraft<State>
      : never
}

/** A recipe that is running: its document, once it asked for a draft, and the draft of it. */
type Edit = {
  doc: StateSyncLogLensDoc<object> | undefined
  recording: ReturnType<typeof startRecording<object>> | undefined
}

/** The recipes that are running, the innermost last. */
const edits: Edit[] = []

/**
 * Inside the recipe of an `update` or a `check`, the draft of a document or of what a lens is
 * on, to change: found in the draft as the recipe has left it, so asking again after a change
 * gives what is there then. With a list, a draft for each.
 *
 * ```ts
 * update(() => {
 *   const [board, task] = draft([doc, taskLens])
 *   board.moves++
 *   task.status = "done"
 * })
 * ```
 *
 * A recipe edits one document: the one it asks a draft of first. Throws a `StateSyncLogError`
 * with the code "opError" if what a lens is on is not there, and a `TypeError` outside a
 * recipe or for another document.
 */
export function draft<State extends object>(
  doc: StateSyncLogLensDoc<State>
): StateSyncLogDraft<State>
export function draft<Value extends StateSyncLogLensValue>(
  on: StateSyncLogLens<Value>
): StateSyncLogDraft<NonNullable<Value>>
export function draft<const Targets extends readonly StateSyncLogDraftTarget[]>(
  targets: Targets
): StateSyncLogDraftsOf<Targets>
export function draft(
  targets: StateSyncLogDraftTarget | readonly StateSyncLogDraftTarget[]
): unknown {
  const edit = edits.at(-1)
  if (edit === undefined) {
    throw new TypeError("draft() is for inside the recipe of an update() or a check()")
  }
  return Array.isArray(targets)
    ? targets.map((target) => draftIn(edit, target))
    : draftIn(edit, targets as StateSyncLogDraftTarget)
}

function draftIn(edit: Edit, target: StateSyncLogDraftTarget): object {
  const place = typeof target === "function" ? placeOf(target) : undefined
  const doc: StateSyncLogLensDoc<object> = place?.doc ?? (target as StateSyncLogLensDoc<object>)
  if (edit.doc === undefined) {
    edit.doc = doc
    edit.recording = startRecording(doc.getState())
  } else if (edit.doc !== doc) {
    throw new TypeError("a recipe edits one document: this is of another one")
  }
  let found: StateSyncLogLensValue = edit.recording!.draft
  if (place === undefined) return found
  for (const step of place.steps) found = step(found)
  if (found === undefined || found === null) {
    throw new StateSyncLogError("opError", "what the lens is on is not there any more")
  }
  return found
}

/**
 * The return of a function that has to be synchronous (a recipe, the function of an undo scope):
 * anything but a promise. Such a function runs at once and what it opened is closed when it
 * returns, so what an async one would do after an `await` would be left out. At run time, one
 * that returns a thenable throws a `TypeError` once it has returned.
 */
export type StateSyncLogSynchronous<Returned> =
  Returned extends PromiseLike<unknown> ? never : Returned

/**
 * Runs a recipe, and gives the document it edited with the ops of what it did, if any. Throws a
 * `TypeError` for a recipe that returned a thenable (an async one), once its drafts are gone.
 */
function record(
  recipe: () => unknown,
  onDone?: (doc: StateSyncLogLensDoc<object>) => void
): { doc: StateSyncLogLensDoc<object>; ops: StateSyncLogOp[] } | undefined {
  const edit: Edit = { doc: undefined, recording: undefined }
  edits.push(edit)
  let async = false
  try {
    // asked before the drafts are gone: the recipe may have returned one of them
    async = isThenable(recipe())
  } finally {
    edits.pop()
    edit.recording?.finish()
    if (edit.doc !== undefined) onDone?.(edit.doc)
  }
  if (async) {
    throw new TypeError(
      "a recipe has to be synchronous: it returned a promise, and what it does after an await could not be recorded. Nothing was done"
    )
  }
  const { doc, recording } = edit
  return doc === undefined || recording!.ops.length === 0 ? undefined : { doc, ops: recording!.ops }
}

/**
 * Edits a document: the recipe asks for the drafts of what it changes with `draft`, of the
 * document or of lenses on it, and all it does to them is one transaction. Returns null if it
 * changed nothing.
 *
 * ```ts
 * update(() => {
 *   draft(doc).tasks.push(task)
 * })
 *
 * update(() => {
 *   const [board, first] = draft([doc, firstTask])
 *   first.position = board.tasks.length
 * })
 * ```
 *
 * Throws what `doc.emit` throws for the same changes, and what the recipe throws. The recipe has
 * to be synchronous: one that returns a promise throws a `TypeError`, and nothing is emitted.
 */
export function update<Returned>(
  recipe: () => StateSyncLogSynchronous<Returned>
): StateSyncLogTx | null {
  const done = record(recipe)
  return done === undefined ? null : done.doc.emit(done.ops)
}

/**
 * What `update` would throw now for the same recipe, or null if the edit would go through.
 * Nothing changes and nothing is sent. What is not a `StateSyncLogError` (the recipe threw, a
 * bug in the rules, a recipe that returns a promise) is thrown, as `update` would.
 */
export function check<Returned>(
  recipe: () => StateSyncLogSynchronous<Returned>
): StateSyncLogError | null {
  try {
    // the answer is for the state as it is: a computed value that asks depends on all of it
    const done = record(recipe, noteWholeRead)
    return done === undefined ? null : done.doc.check(done.ops)
  } catch (error) {
    if (error instanceof StateSyncLogError) return error
    throw error
  }
}

function isThenable(value: unknown): boolean {
  return (
    ((typeof value === "object" && value !== null) || typeof value === "function") &&
    typeof (value as { then?: unknown }).then === "function"
  )
}
