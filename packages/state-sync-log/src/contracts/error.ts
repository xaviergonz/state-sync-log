const ERROR_CODE_LIST = [
  // connection and store
  "unavailable",
  "unauthorized",
  "notFound",
  "alreadyExists",
  "missingBlob",
  "versionRequired",
  "historyMismatch",
  // connection, store and emit
  "tooLarge",
  "invalidValue",
  // emit
  "outboxFull",
  "stopped",
  "readOnly",
  "opError",
  "validation",
] as const

export type StateSyncLogErrorCode = (typeof ERROR_CODE_LIST)[number]

/** Valid error codes at runtime, for checking codes received over the network. */
export const STATE_SYNC_LOG_ERROR_CODES: ReadonlySet<string> = new Set(ERROR_CODE_LIST)

export function isErrorCode(value: unknown): value is StateSyncLogErrorCode {
  return typeof value === "string" && STATE_SYNC_LOG_ERROR_CODES.has(value)
}

/**
 * The history a store is on, as a refusal for another history says it: the generation of the
 * store, and the incarnation of the document under the id, null when there is none.
 */
export type StateSyncLogStoreHistory = { generation: string; incarnation: string | null }

/**
 * What the library throws for an outcome a correct program can meet: a value that is not JSON in
 * an edit, a rule that rejects it, an item somebody else removed, a server that cannot be
 * reached. A misuse that only a bug in the calling code causes (a draft helper outside a recipe,
 * options that make no sense) throws a `TypeError` instead.
 */
export class StateSyncLogError extends Error {
  readonly code: StateSyncLogErrorCode
  /**
   * With "versionRequired", from `StateSyncLogDoc.load` and `readState`: the version the
   * document requires, when it is the document that requires one. It is not there when it is
   * the server that no longer speaks to this version of the library.
   */
  readonly requiredVersion?: number
  /**
   * With "tooLarge", when a connection refuses an append because one of its entries is larger
   * than the store takes: the largest entry the store takes, in bytes.
   */
  readonly maxEntryBytes?: number
  /**
   * With "historyMismatch", when the store can say it: the history the store is on, its
   * generation and the incarnation of the document under the id (null when there is none).
   */
  readonly history?: StateSyncLogStoreHistory

  constructor(
    code: StateSyncLogErrorCode,
    message?: string,
    options?: {
      /** With "versionRequired": the version the document requires. */
      requiredVersion?: number
      /** With "tooLarge": the largest entry the store takes, in bytes. */
      maxEntryBytes?: number
      /** With "historyMismatch": the history the store is on. */
      history?: StateSyncLogStoreHistory
      /** What was thrown that this error stands for, as in any `Error`. */
      cause?: unknown
    }
  ) {
    super(message ?? code, options?.cause === undefined ? undefined : { cause: options.cause })
    this.name = "StateSyncLogError"
    this.code = code
    if (options?.requiredVersion !== undefined) this.requiredVersion = options.requiredVersion
    if (options?.maxEntryBytes !== undefined) this.maxEntryBytes = options.maxEntryBytes
    if (options?.history !== undefined) this.history = options.history
    Object.setPrototypeOf(this, new.target.prototype)
  }
}

/**
 * Whether `error` is a `StateSyncLogError`, with one of `codes` if any is given.
 *
 * ```ts
 * try { update(() => recipe(draft(doc))) } catch (error) {
 *   if (isStateSyncLogError(error, "validation")) {
 *     showMessage(error.message)
 *   } else {
 *     throw error
 *   }
 * }
 * ```
 */
export function isStateSyncLogError<Code extends StateSyncLogErrorCode>(
  error: unknown,
  ...codes: [Code, ...Code[]]
): error is StateSyncLogError & { readonly code: Code }
// a list of codes that may be empty says nothing of the code: with none, any code passes
export function isStateSyncLogError(
  error: unknown,
  ...codes: StateSyncLogErrorCode[]
): error is StateSyncLogError
export function isStateSyncLogError(
  error: unknown,
  ...codes: StateSyncLogErrorCode[]
): error is StateSyncLogError {
  return error instanceof StateSyncLogError && (codes.length === 0 || codes.includes(error.code))
}

/** The error of a document that requires newer code: `version` is the one, when it is known. */
export function newerCodeRequired(version: number | null): StateSyncLogError {
  return new StateSyncLogError("versionRequired", "the document requires newer code", {
    requiredVersion: version ?? undefined,
  })
}

export function failure(message: string): never {
  throw new Error(`[state-sync-log] ${message}`)
}
