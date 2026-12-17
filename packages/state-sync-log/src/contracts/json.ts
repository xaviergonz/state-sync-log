/** A path to a value within the document. */
export type StateSyncLogPath = readonly (string | number)[]

export type StateSyncLogJSONPrimitive = null | boolean | number | string

export type StateSyncLogJSONRecord = { [k: string]: StateSyncLogJSONValue }

export type StateSyncLogJSONObject = StateSyncLogJSONRecord | StateSyncLogJSONValue[]

/**
 * Strict JSON: no `undefined`, no array holes, no `NaN`, `Infinity`, `-0` or unsafe integers.
 */
export type StateSyncLogJSONValue = StateSyncLogJSONPrimitive | StateSyncLogJSONObject
