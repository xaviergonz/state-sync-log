import { StateSyncLogError } from "../contracts/error"
import type { StateSyncLogJSONRecord, StateSyncLogJSONValue } from "../contracts/json"
import { isPlainObject } from "../utils/object"
import type {
  StateSyncLogItemKey,
  StateSyncLogOp,
  StateSyncLogOpPath,
  StateSyncLogSetIfCondition,
  StateSyncLogSpliceIndex,
} from "./ops"

function invalid(message: string): never {
  throw new StateSyncLogError("invalidValue", message)
}

/**
 * How deep a document may nest: the root is level 1, what is in it level 2, and so on. Every
 * client refuses the same txs for it, so it is part of the value domain and not of an engine:
 * past some depth, hashing, copying or parsing overflow the stack, each engine at its own.
 */
export const MAX_DEPTH = 1024

/** How many levels of nesting a value put in the container at `path` may have. */
export const roomIn = (path: readonly unknown[]) => MAX_DEPTH - path.length - 1

/**
 * How long the key of an object may be, in characters. A key is written whole in the chunk of
 * its object, 64 of them at most, and in the path of every op under it: this is what keeps a
 * chunk far below what the store takes as a blob.
 */
export const MAX_KEY_LENGTH = 4096

/**
 * Whether a string may be the key of an object of a document. Every string of up to
 * `MAX_KEY_LENGTH` characters may, but `"__proto__"`: JavaScript reads and assigns that one as
 * the prototype of the object, not as a property, so a copy that forgets it loses the value
 * without an error. What is not a valid key is refused by every client alike: in a value, as
 * the key of an op and as a segment of a path.
 */
export const isValidKey = (key: string) => key !== "__proto__" && key.length <= MAX_KEY_LENGTH

/** A key in an error message: a long one is cut. */
export const shownKey = (key: string) => (key.length > 64 ? `${key.slice(0, 64)}...` : key)

/** A valid key, or throws "invalidValue". */
export function checkKey(key: string): void {
  if (!isValidKey(key)) invalid(`"${shownKey(key)}" is not a valid key`)
}

/** Whether a number is of the value domain. */
export const isValidNumber = (value: number) =>
  Number.isFinite(value) &&
  !Object.is(value, -0) &&
  (!Number.isInteger(value) || Number.isSafeInteger(value))

function checkNumber(value: number): number {
  if (!Number.isFinite(value)) invalid(`${value} is not a valid number`)
  if (Object.is(value, -0)) invalid("-0 is not a valid number")
  if (Number.isInteger(value) && !Number.isSafeInteger(value)) {
    invalid(`${value} is not a safe integer`)
  }
  return value
}

/**
 * Whether `value` is of the value domain and nests no more than `room` levels. It is what
 * `cloneValue` checks, for values that are not copied: the ones read from the log, which another
 * program may have written, and the ones a migration writes.
 */
export function isValidValue(value: unknown, room: number): value is StateSyncLogJSONValue {
  switch (typeof value) {
    case "string":
    case "boolean":
      return true
    case "number":
      return isValidNumber(value)
    case "object": {
      if (value === null) return true
      if (room <= 0) return false
      if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i++) {
          if (!(i in value) || !isValidValue(value[i], room - 1)) return false
        }
        return true
      }
      if (!isPlainObject(value)) return false
      for (const key of Object.keys(value)) {
        if (!isValidKey(key) || !isValidValue(value[key], room - 1)) return false
      }
      return true
    }
    default:
      return false
  }
}

/**
 * A deep copy of a value, checked against the value domain: strict JSON, without `undefined`,
 * array holes, non-finite numbers, `-0`, unsafe integers or a key that is not valid, nested no
 * more than `room` levels.
 */
export function cloneValue(value: unknown, room = MAX_DEPTH): StateSyncLogJSONValue {
  switch (typeof value) {
    case "string":
    case "boolean":
      return value
    case "number":
      return checkNumber(value)
    case "object": {
      if (value === null) return null
      if (room <= 0) invalid(`a document cannot nest more than ${MAX_DEPTH} levels`)
      if (Array.isArray(value)) {
        const result: StateSyncLogJSONValue[] = new Array(value.length)
        // a plain loop, so that holes are visited too
        for (let i = 0; i < value.length; i++) {
          if (!(i in value)) invalid("arrays cannot have holes")
          result[i] = cloneValue(value[i], room - 1)
        }
        return result
      }
      if (!isPlainObject(value)) invalid("only plain objects are supported")
      const result: StateSyncLogJSONRecord = {}
      for (const key of Object.keys(value)) {
        checkKey(key)
        result[key] = cloneValue(value[key], room - 1)
      }
      return result
    }
    default:
      return invalid(`${typeof value} is not a valid value`)
  }
}

function cloneOperand<T>(value: T, room = MAX_DEPTH): T {
  return typeof value === "object" ? (cloneValue(value, room) as T) : value
}

/** Copies of the ops whose values are checked and no longer shared with the caller. */
export function cloneOps(ops: readonly StateSyncLogOp[]): StateSyncLogOp[] {
  if (!Array.isArray(ops)) invalid("ops must be an array")
  // Preserve the element union type (`Array.isArray` widens `readonly T[]` to `any[]`).
  const list: readonly StateSyncLogOp[] = ops
  return list.map((op): StateSyncLogOp => {
    if (op === null || typeof op !== "object" || !Array.isArray(op.path)) invalid("invalid op")
    // item keys are objects: copied too, so that nothing is shared with the caller
    const path: StateSyncLogOpPath = op.path.map((segment) => {
      if (typeof segment === "string") checkKey(segment)
      return typeof segment === "object" ? (cloneValue(segment, 1) as StateSyncLogItemKey) : segment
    })
    const room = roomIn(path)
    switch (op.kind) {
      case "set":
        if (typeof op.key === "string") checkKey(op.key)
        return { kind: "set", path, key: op.key, value: cloneValue(op.value, room) }
      case "delete":
        if (typeof op.key === "string") checkKey(op.key)
        return { kind: "delete", path, key: op.key }
      case "splice":
        if (!Array.isArray(op.inserts)) invalid("splice requires inserts")
        if (op.keyField !== undefined) {
          if (typeof op.keyField !== "string") invalid("the keyField of a splice must be a string")
          // "" names the item itself
          checkKey(op.keyField)
        }
        return {
          kind: "splice",
          path,
          index: cloneOperand<StateSyncLogSpliceIndex>(op.index, 2),
          deleteCount: op.deleteCount,
          // the list of inserts is not a level of the document: its items are
          inserts: cloneValue(op.inserts, room + 1) as StateSyncLogJSONValue[],
          ...(op.keyField === undefined ? {} : { keyField: op.keyField }),
        }
      case "addToSet":
      case "deleteFromSet":
        return { kind: op.kind, path, value: cloneValue(op.value, room) }
      case "expect":
        // compared with what is at the path, not put inside it
        return { kind: op.kind, path, value: cloneValue(op.value, room + 1) }
      case "expectMissing":
      case "expectPresent":
        if (typeof op.key === "string") checkKey(op.key)
        return {
          kind: op.kind,
          path,
          key: cloneOperand<string | StateSyncLogItemKey>(op.key, 1),
        }
      case "move":
        return {
          kind: "move",
          path,
          from: cloneOperand<number | StateSyncLogItemKey>(op.from, 1),
          to: cloneOperand<StateSyncLogSpliceIndex>(op.to, 2),
        }
      case "setIf":
        if (typeof op.key === "string") checkKey(op.key)
        return {
          kind: "setIf",
          path,
          key: op.key,
          if: cloneOperand<StateSyncLogSetIfCondition>(op.if, room + 1),
          value: cloneValue(op.value, room),
        }
      case "add":
        if (typeof op.key === "string") checkKey(op.key)
        return { kind: "add", path, key: op.key, by: op.by }
      case "sort":
        // what the keys are is checked where the op is applied, as for every client
        return { kind: "sort", path, by: cloneOperand(op.by) }
      case "reverse":
        return { kind: "reverse", path }
      case "text":
        if (typeof op.key === "string") checkKey(op.key)
        if (!Array.isArray(op.edits)) invalid("text requires a list of edits")
        // a list of objects, which is what encoding it needs: what the edits and the guard are
        // is checked where the op is applied, as for every client
        return {
          kind: "text",
          path,
          key: op.key,
          edits: op.edits.map((edit) => {
            if (typeof edit !== "object" || edit === null) invalid("invalid text edit")
            return { at: edit.at, del: edit.del, insert: edit.insert }
          }),
          guard: op.guard,
        }
      default: {
        const unexpected: never = op
        return invalid(`unknown operation kind: ${String((unexpected as { kind?: unknown }).kind)}`)
      }
    }
  })
}
