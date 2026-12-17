import { DatabaseSync, type StatementSync } from "node:sqlite"

/** What a SQLite persistence or storage is given: a file to open, or a database open already. */
export type SqliteDatabaseOptions =
  /** A file, or ":memory:". It is opened here, and `close` closes it. */
  | { path: string }
  /** An open database. Its owner sets it up (journal mode, timeout) and closes it. */
  | { database: DatabaseSync }

/** How long a call waits for another process that holds the lock on the file. */
const BUSY_TIMEOUT_MS = 5000

const TRANSACTION = {
  begin: "BEGIN",
  beginWrite: "BEGIN IMMEDIATE",
  commit: "COMMIT",
  rollback: "ROLLBACK",
} as const

export type Prepared<Sql extends Record<string, string>> = Record<keyof Sql, StatementSync>

/**
 * A database with a schema and the statements run on it, which every call reaches in one
 * transaction: what the SQLite persistence and storage share.
 */
export class SqliteDatabase<Sql extends Record<string, string>> {
  private readonly database: DatabaseSync
  private readonly owned: boolean
  /** Prepared on first use, once the schema exists. */
  private prepared: {
    statements: Prepared<Sql>
    transaction: Prepared<typeof TRANSACTION>
  } | null = null

  constructor(
    options: SqliteDatabaseOptions,
    private readonly schema: string,
    private readonly sql: Sql
  ) {
    if ("database" in options) {
      this.database = options.database
      this.owned = false
    } else {
      this.database = new DatabaseSync(options.path, { timeout: BUSY_TIMEOUT_MS })
      this.owned = true
      // a no-op for databases that are not files
      this.database.exec("PRAGMA journal_mode = WAL")
    }
  }

  /** The statements, outside a transaction: for a call that runs one only. */
  statements(): Prepared<Sql> {
    return this.prepare().statements
  }

  /** `body` in a transaction that reads. */
  read<Result>(body: (statements: Prepared<Sql>) => Result): Result {
    return this.transaction("begin", body)
  }

  /** `body` in a transaction that takes the write lock up front, so what it reads cannot change under it. */
  write<Result>(body: (statements: Prepared<Sql>) => Result): Result {
    return this.transaction("beginWrite", body)
  }

  /**
   * Closes the database if it was opened here, and calls made afterwards fail. One that was
   * given stays open, and usable: closing it is up to whoever opened it.
   */
  close(): void {
    this.prepared = null
    if (this.owned && this.database.isOpen) this.database.close()
  }

  private prepare(): NonNullable<SqliteDatabase<Sql>["prepared"]> {
    if (this.prepared) return this.prepared
    this.database.exec(this.schema)
    this.prepared = {
      statements: prepareAll(this.database, this.sql),
      transaction: prepareAll(this.database, TRANSACTION),
    }
    return this.prepared
  }

  private transaction<Result>(
    begin: "begin" | "beginWrite",
    body: (statements: Prepared<Sql>) => Result
  ): Result {
    const { statements, transaction } = this.prepare()
    transaction[begin].run()
    let result: Result
    try {
      result = body(statements)
      transaction.commit.run()
    } catch (error) {
      // a failed commit may have rolled back already; keep the original error if rollback throws
      if (this.database.isTransaction) {
        try {
          transaction.rollback.run()
        } catch {
          // ignore secondary rollback failure
        }
      }
      throw error
    }
    return result
  }
}

function prepareAll<Sql extends Record<string, string>>(
  database: DatabaseSync,
  sql: Sql
): Prepared<Sql> {
  const statements = {} as Prepared<Sql>
  for (const name of Object.keys(sql) as (keyof Sql)[]) {
    statements[name] = database.prepare(sql[name] as string)
  }
  return statements
}
