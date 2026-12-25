# State Machines & Transition Audit

This document catalogs every explicit and implicit state machine in `turso-introspect`, including their states, invariants, transition tables, and confirmed reachable invalid states/transitions (with code evidence, including retry and concurrency interactions).

---

## Inventory

| ID  | State Machine                                   | Kind                | Primary Files                                                                             |
| --- | ----------------------------------------------- | ------------------- | ----------------------------------------------------------------------------------------- |
| SM1 | Database Connection & Auth Token Resolution     | Implicit            | `src/lib/db.ts`                                                                           |
| SM2 | Retry & Exponential Backoff Loop                | Explicit            | `src/lib/retry.ts`, `src/lib/db.ts`                                                       |
| SM3 | Schema Introspection & PRAGMA Fallback Pipeline | Explicit / Implicit | `src/lib/schema.ts`                                                                       |
| SM4 | Topological Sort & SQL Emission                 | Explicit            | `src/lib/formatter.ts`                                                                    |
| SM5 | TypeScript Interface Name Allocation            | Implicit            | `src/lib/formatter-ts.ts`                                                                 |
| SM6 | Diff Source Classification & Concurrent Fetch   | Implicit            | `src/commands/diff.ts`                                                                    |
| SM7 | CLI Command Lifecycle & Argument Validation     | Implicit            | `src/index.ts`, `src/commands/introspect.ts`, `src/commands/diff.ts`, `src/lib/errors.ts` |

---

## SM1: Database Connection & Auth Token Resolution

**Files**: `src/lib/db.ts` (`createDbClient`, `resolveDatabaseUrl`, `getAuthToken`, `createDatabaseToken`, `extractTursoDatabaseName`, `looksLikeLocalDatabasePath`, `ensureLocalDbFileExists`).

### States

1. `InputReceived`: Raw `ConnectionConfig` (`database`, `org`, `token`, `retries`, `retryDelayMs`).
2. `LocalPathCheck`: `looksLikeLocalDatabasePath(database)` decides whether input is a local filesystem path.
3. `LocalFileValidated`: `~` expanded, path resolved, `fs.stat` confirms a regular file exists, `url = pathToFileURL(fullPath)`.
4. `UrlResolved`: `resolveDatabaseUrl` accepts `file:`, `libsql://`, `http://`, `https://`, or constructs `libsql://${database}-${org}.turso.io` from a bare database name + `org`.
5. `AuthResolved`: For non-`file:` URLs, selects credential in priority order `--token` > `TURSO_AUTH_TOKEN` > Turso CLI `settings.json`. `RS256` platform tokens require `org` and are exchanged via `POST https://api.turso.tech/v1/organizations/{org}/databases/{db}/auth/tokens` using `extractTursoDatabaseName(database, org)` and `withRetry` (retrying only network/408/429/5xx failures).
6. `ClientReady`: `@libsql/client` created and wrapped in a retry + abort `Proxy`.
7. `Failed`: Throws `CliError` (exit 2 or 3) or `Error` (exit 1).

### Invariants

- **I1.1**: Local `file:` URLs never perform remote token lookup or token exchange.
- **I1.2**: An `RS256` platform token is **never** passed directly as `authToken` to `@libsql/client` (per `GLOSSARY.md`: it cannot query a database directly).
- **I1.3**: Platform-token exchange always targets the extracted Turso database name (never a raw URL like `libsql://...`).
- **I1.4**: Missing required CLI arguments (`--org` for a bare database name or platform token) fail with `CliError` exit code `2`, not exit code `1`.
- **I1.5**: Transient network/408/429/5xx errors during token exchange honor the configured retry policy; 4xx errors fail immediately.

### Transition Table

| From                                 | Event / Guard                                               | To                                         | Notes                                                                                            |
| ------------------------------------ | ----------------------------------------------------------- | ------------------------------------------ | ------------------------------------------------------------------------------------------------ |
| `InputReceived`                      | `looksLikeLocalDatabasePath(database) === true`             | `LocalPathCheck`                           | Expands `~`, resolves path                                                                       |
| `LocalPathCheck`                     | `fs.stat` succeeds & `isFile()`                             | `LocalFileValidated`                       | `url = file://...`                                                                               |
| `LocalPathCheck`                     | `fs.stat` fails or not a file                               | `Failed(exit 3)`                           | `notFoundError`                                                                                  |
| `InputReceived`                      | `looksLikeLocalDatabasePath(database) === false`            | `UrlResolved`                              | Calls `resolveDatabaseUrl`                                                                       |
| `UrlResolved`                        | Bare name & `!org`                                          | `Failed(exit 2)`                           | `invalidArgsError` (fixed B6)                                                                    |
| `LocalFileValidated` / `UrlResolved` | `url.startsWith("file:")`                                   | `ClientReady`                              | `authToken = undefined`                                                                          |
| `UrlResolved`                        | `!url.startsWith("file:")`                                  | `AuthResolved`                             | Runs `getAuthToken`                                                                              |
| `AuthResolved`                       | `tokenFlag` / `TURSO_AUTH_TOKEN` is `RS256` & `org` present | `ClientReady`                              | Exchanges via `createDatabaseToken` with `extractTursoDatabaseName` + `withRetry` (fixed B5, B6) |
| `AuthResolved`                       | `tokenFlag` / `TURSO_AUTH_TOKEN` is `RS256` & `!org`        | `Failed(exit 2)`                           | `invalidArgsError` (fixed B4)                                                                    |
| `AuthResolved`                       | Non-`RS256` token or CLI settings token                     | `ClientReady`                              | Direct DB token or exchanged CLI token                                                           |
| `AuthResolved`                       | `createDatabaseToken` 4xx error                             | `Failed(exit 1)`                           | Fails immediately without retry (fixed B6)                                                       |
| `AuthResolved`                       | `createDatabaseToken` 5xx/429/network error                 | Retry -> `ClientReady` or `Failed(exit 1)` | Retried via `withRetry` (fixed B6)                                                               |

---

## SM2: Retry & Exponential Backoff Loop

**Files**: `src/lib/retry.ts` (`withRetry`, `RetryError`), `src/lib/db.ts` (`isRetryableDbError`, client `Proxy`).

### States

1. `Idle`: Call to `withRetry(fn, { retries, baseDelayMs, shouldRetry, signal })` begins; non-finite/fractional values are normalized to non-negative integers.
2. `Attempting(attempt)`: Checks `signal?.aborted`, then executes `await fn()` for `attempt` in `0..retries`.
3. `WaitingBackoff(attempt, delayMs)`: Sleeps `baseDelayMs * 2 ** attempt` ms with `AbortSignal` listener.
4. `Succeeded(value)`: Returns resolved value of `fn()`.
5. `NonRetryableFailed(error)`: Rethrows original error immediately when `shouldRetry(error)` is `false`.
6. `Aborted(reason)`: Cancels timer immediately and rejects when `signal` aborts (e.g., on `client.close()`).
7. `Exhausted(lastError)`: Throws `RetryError` with `cause: lastError`.

### Invariants

- **I2.1**: `fn()` is invoked at least once (`attempt = 0`) unless already aborted, and at most `Math.trunc(retries) + 1` times for finite `retries >= 0` (`NaN` normalizes to `0`).
- **I2.2**: Only transient / retryable errors transition from `Attempting` to `WaitingBackoff`; permanent errors (`isRetryableDbError === false`) fail immediately on attempt 0.
- **I2.3**: Calling `client.close()` aborts the proxy's `AbortController`, cancelling any queued backoff timers so no late `execute` / `batch` runs on a closed client. `cancelPendingRetries(client)` does the same for queries already issued while leaving the client open: it aborts the current controller and installs a fresh one for later queries.

### Transition Table

| From                         | Event / Guard                                                        | To                           | Notes                                   |
| ---------------------------- | -------------------------------------------------------------------- | ---------------------------- | --------------------------------------- |
| `Idle`                       | Start (`retries` normalized to int >= 0)                             | `Attempting(0)`              | `NaN` -> `0`, `1.5` -> `1` (fixed B3)   |
| `Attempting(k)`              | `signal?.aborted`                                                    | `Aborted`                    | Prevents post-close calls (fixed B2)    |
| `Attempting(k)`              | `fn()` resolves                                                      | `Succeeded(value)`           | Terminal                                |
| `Attempting(k)`              | `fn()` rejects & `shouldRetry(err) === false`                        | `NonRetryableFailed(err)`    | Immediate rethrow, 0 backoff (fixed B1) |
| `Attempting(k)`              | `fn()` rejects & retryable & `k < retries`                           | `WaitingBackoff(k, delayMs)` | Cancellable sleep                       |
| `WaitingBackoff(k, delayMs)` | `signal` aborts (`client.close()` or `cancelPendingRetries(client)`) | `Aborted`                    | Clears timer immediately (fixed B2)     |
| `WaitingBackoff(k, delayMs)` | Timer fires                                                          | `Attempting(k + 1)`          | Next attempt                            |
| `Attempting(k)`              | `fn()` rejects & `k >= retries`                                      | `Exhausted(lastError)`       | Throws `RetryError`                     |

---

## SM3: Schema Introspection & PRAGMA Fallback Pipeline

**Files**: `src/lib/schema.ts` (`introspectSchema`, `introspectTablesBatch`, `introspectTablesWithPragmas`, `getIndexes`, `shouldSkip`).

### States

1. `QueryMaster`: Reads `sqlite_master WHERE sql IS NOT NULL ORDER BY name`.
2. `IndexAndFilter`: Pass 1 records `indexSqlMap` and `viewNames`; Pass 2 filters tables/views/triggers via `shouldSkip`.
3. `BatchIntrospect`: Runs 4 concurrent `pragma_*` table-valued function queries via `Promise.all` (`pragma_table_info`, `pragma_foreign_key_list`, `pragma_index_list`, `pragma_index_info`).
4. `FallbackDecision`: On error from `BatchIntrospect`, checks `isPragmaTableValuedFunctionUnavailable(error)`.
5. `PragmaFallback`: Runs chunked per-table `PRAGMA` queries (`PRAGMA_INTROSPECT_CONCURRENCY = 16`), each running `table_info` + `foreign_key_list` in parallel and then `getIndexes` (`index_list` -> parallel `index_info`).
6. `Assembled`: Sorts `tables` by `name.localeCompare` and returns `Schema`.
7. `Failed`: Propagates non-compatibility error.

### Invariants

- **I3.1**: System objects (`sqlite_*`, `_litestream_*`, `_cf_*`) and triggers on them are excluded unless `includeSystem: true`.
- **I3.2**: Views and `INSTEAD OF` triggers on views are exempt from `--tables` allow-lists, but obey `--exclude-tables` and system filtering.
- **I3.3**: Falling back from `BatchIntrospect` to `PragmaFallback` happens immediately on PRAGMA TVF unavailability without retrying a permanent incompatibility (enforced by `isRetryableDbError` in SM2). Before the fallback starts, `cancelPendingRetries(client)` aborts the retry loops of sibling batch queries, so none of them issues a further attempt; a sibling request already on the wire cannot be recalled and is left to settle unobserved.

### Transition Table

| From               | Event / Guard                                 | To                 | Notes                                                                  |
| ------------------ | --------------------------------------------- | ------------------ | ---------------------------------------------------------------------- |
| `QueryMaster`      | Rows returned                                 | `IndexAndFilter`   | Two linear passes                                                      |
| `IndexAndFilter`   | `tableNames.length === 0`                     | `Assembled`        | Skips PRAGMA queries                                                   |
| `IndexAndFilter`   | `tableNames.length > 0`                       | `BatchIntrospect`  | 4 concurrent `client.execute` calls                                    |
| `BatchIntrospect`  | All 4 resolve                                 | `Assembled`        | Groups rows by table/index                                             |
| `BatchIntrospect`  | Any rejects                                   | `FallbackDecision` | PRAGMA TVF errors are non-retryable (fixed B1, B2)                     |
| `FallbackDecision` | `isPragmaTableValuedFunctionUnavailable(err)` | `PragmaFallback`   | Calls `cancelPendingRetries(client)`, then runs chunked `PRAGMA` calls |
| `FallbackDecision` | Other error                                   | `Failed`           | Rethrows error                                                         |
| `PragmaFallback`   | All chunks resolve                            | `Assembled`        | Returns `Table[]`                                                      |

---

## SM4: Topological Sort & SQL Emission

**Files**: `src/lib/formatter.ts` (`formatSql`, `sortTablesTopologically`, `isVirtualTableSql`).

### States (per table in DFS)

1. `Unvisited`: Lowercase table key not in `visited` and not in `visiting`.
2. `Visiting`: Currently on the DFS recursion stack (`visiting.has(tableKey)`).
3. `Visited`: Dependencies resolved and table appended to `sorted` (`visited.has(tableKey)`).

### Invariants

- **I4.1**: Every table in `schema.tables` is emitted exactly once.
- **I4.2**: For every non-cyclic foreign key `child -> parent` (matching SQLite's ASCII case-insensitive table names), `parent` is emitted before `child`.
- **I4.3**: Cycles break deterministically without infinite recursion.
- **I4.4**: Virtual tables are commented out and emit no standalone indexes; regular tables emit only `origin === "c"` indexes with SQL.

### Transition Table

| From        | Event / Guard                                                  | To                      | Notes                                                                                      |
| ----------- | -------------------------------------------------------------- | ----------------------- | ------------------------------------------------------------------------------------------ |
| `Unvisited` | `visit(tableKey)`                                              | `Visiting`              | Iterates `table.foreignKeys`                                                               |
| `Visiting`  | `asciiLower(fk.table)` resolves to another table in `tableMap` | Recurse `visit(depKey)` | ASCII-only case-insensitive lookup (fixed B12); non-ASCII case variants stay distinct keys |
| `Visiting`  | Re-entered while `visiting.has(tableKey)`                      | Return (cycle broken)   | Continues caller                                                                           |
| `Visiting`  | All dependencies visited                                       | `Visited`               | Appends table to `sorted`                                                                  |
| `Visited`   | `visit(tableKey)`                                              | No-op                   | Already emitted                                                                            |

---

## SM5: TypeScript Interface Name Allocation

**Files**: `src/lib/formatter-ts.ts` (`createInterfaceNames`, `toInterfaceName`, `formatTypescript`).

### States (per table)

1. `BaseCandidate`: `toInterfaceName(tableName)` (PascalCase, digits prefixed with `T`, empty -> `Table`).
2. `CollisionSearch`: If candidate is in `usedNames` (initialized with `{"Tables", "Uint8Array"}`), tries `${base}Row`, `${base}Row2`, `${base}Row3`, ...
3. `Allocated`: Added to `usedNames` and stored in `interfaceNames`.

### Invariants

- **I5.1**: Every table receives a unique, valid TypeScript identifier that does not collide with `Tables`, `Uint8Array`, or another table's interface.
- **I5.2**: Emitted TypeScript compiles without errors.

No confirmed invalid states found in SM5.

---

## SM6: Diff Source Classification & Concurrent Fetch

**Files**: `src/commands/diff.ts` (`diff`, `getSchemaSql`, `isSqliteDatabaseFile`, `stripGeneratedHeader`).

### States (per source `db1` / `db2`)

1. `SourceReceived`: Raw string argument; `expandedSource = expandHome(source)`.
2. `FilesystemProbe`: Checks `existsSync(expandedSource)` and `fs.stat(expandedSource)`.
3. `SqliteMagicCheck`: Reads first 16 bytes for `"SQLite format 3\0"`.
4. `SchemaFileRead`: Reads UTF-8 SQL text from disk (propagating read errors directly).
5. `DatabaseIntrospect`: Opens via `createDbClient` (using explicit `file://` URL when `isSqliteDatabaseFile` matched), introspects, and formats SQL.
6. `HeaderStrip`: Strips leading `turso-introspect` banner if and only if the first non-blank line starts with `-- Schema generated by turso-introspect`.
7. `Compared`: Emits `"Schemas are identical."` or unified diff.

### Invariants

- **I6.1**: Tilde paths (`~/...`) are expanded before filesystem probing and classified consistently whether they point to a `.sql` schema file or a SQLite database.
- **I6.2**: A local file verified as a SQLite database by magic bytes is always opened via an explicit `file://` URL, never misrouted as a remote Turso database name.
- **I6.3**: Filesystem read errors on an existing regular schema file fail directly rather than falling through to database connection.
- **I6.4**: Directories are rejected with `invalidArgsError` (exit 2).

### Transition Table

| From                                    | Event / Guard                               | To                          | Notes                                                      |
| --------------------------------------- | ------------------------------------------- | --------------------------- | ---------------------------------------------------------- |
| `SourceReceived`                        | `existsSync(expandHome(source))` is `true`  | `FilesystemProbe`           | `~` expanded first (fixed B9)                              |
| `SourceReceived`                        | `existsSync(expandHome(source))` is `false` | `DatabaseIntrospect`        | Passes `source` to `createDbClient`                        |
| `FilesystemProbe`                       | `stats.isDirectory()`                       | `Failed(exit 2)`            | `invalidArgsError`                                         |
| `FilesystemProbe`                       | `stats.isFile()`                            | `SqliteMagicCheck`          | Reads 16-byte header                                       |
| `SqliteMagicCheck`                      | Header matches `"SQLite format 3\0"`        | `DatabaseIntrospect`        | Passes `pathToFileURL(resolve(expandedSource))` (fixed B7) |
| `SqliteMagicCheck`                      | Header does not match                       | `SchemaFileRead`            | `fs.readFile(expandedSource, "utf-8")`                     |
| `SchemaFileRead`                        | Read fails (e.g. `EACCES`)                  | `Failed(exit 1)`            | Propagates error directly (fixed B8)                       |
| `SchemaFileRead` / `DatabaseIntrospect` | Both `Promise.all` branches resolve         | `HeaderStrip` -> `Compared` | Client proxy aborts pending retries on close (fixed B2)    |

---

## SM7: CLI Command Lifecycle & Argument Validation

**Files**: `src/index.ts`, `src/commands/introspect.ts`, `src/commands/diff.ts`, `src/lib/errors.ts`.

### States

1. `ParseArgv`: Commander (with `enablePositionalOptions()`) parses positional args and flags; `--retries` and `--retry-delay` use strict `parseNonNegativeIntOption`.
2. `ValidateOptions`: Checks required args, format, integer `retries`/`retryDelay`, non-empty table filter lists, and overlap.
3. `Connected`: `client` created via `createDbClient`.
4. `Running`: Either `--check` (`SELECT 1`) or `introspectSchema` / `diff`.
5. `Closing`: `finally { client.close(); }` (aborts any pending retry backoff).
6. `Exited(code)`: `0` (success), `1` (connection/unknown), `2` (invalid args), `3` (not found).

### Invariants

- **I7.1**: Invalid numeric CLI options (`--retries 2.5`, `--retries 3abc`, `--retry-delay 500ms`) and empty filter strings (`--tables ""`, `--exclude-tables ""`) fail in `ValidateOptions` with exit code `2`.
- **I7.2**: Options passed after `diff` (`--quiet`, `--verbose`, `--org`, `--token`, `--retries`, `--retry-delay`) bind to the `diff` subcommand rather than being absorbed by the root program.
- **I7.3**: Every opened `Client` is closed in `finally` before exit, and closing aborts any pending retries.

---

## Confirmed Reachable Invalid States & Bugs (Prioritized by Impact)

### Priority 0 (High — Concurrency, Retry Correctness, Resource Leaks) — Issue #36

- **B1 — Retry proxy blindly retries permanent errors, breaking PRAGMA fallback**
  - **Evidence**: Previously `src/lib/db.ts:189-197` wrapped `client.execute` and `client.batch` in `withRetry` with no error classifier, causing `introspectTablesBatch` (`src/lib/schema.ts`) to retry `no such table: pragma_table_info` 16 times across 4 concurrent queries (~3.5s delay) before falling back.
  - **Status**: Fixed (`src/lib/retry.ts`, `src/lib/db.ts`; tests in `src/lib/retry.test.ts`, `src/lib/db.test.ts`).

- **B2 — Dangling background retry loops after `Promise.all` rejection or `client.close()`**
  - **Evidence**: Previously `src/lib/retry.ts` had no `AbortSignal` and `src/lib/db.ts` did not cancel pending retries on `client.close()`, allowing sibling queries from `Promise.all` to wake up and invoke `execute` on a closed `Client`.
  - **Status**: Fixed (`src/lib/retry.ts`, `src/lib/db.ts`; tests in `src/lib/retry.test.ts`, `src/lib/db.test.ts`).

- **B3 — `withRetry` executes 0 attempts on `retries: NaN` and misreports fractional retries**
  - **Evidence**: Previously `Math.max(0, NaN)` yielded `NaN`, skipping the loop (`attempt <= NaN` is `false`) and throwing `"Operation failed after NaN attempts: undefined"`.
  - **Status**: Fixed (`src/lib/retry.ts`; tests in `src/lib/retry.test.ts`).

### Priority 1 (High — Auth State Corruption & Diff Source Misrouting) — Issues #38 & #37

- **B4 — Raw `RS256` platform token silently used as database `authToken` when `--org` is omitted** _(Issue #38)_
  - **Evidence**: Previously `getAuthToken` in `src/lib/db.ts` returned the raw `RS256` token when `org` was undefined, violating I1.2.
  - **Status**: Fixed (`src/lib/db.ts`; tests in `src/lib/db.test.ts`).

- **B5 — Platform token exchange interpolates full `libsql://` / `https://` URL as database name** _(Issue #38)_
  - **Evidence**: Previously `createDbClient` passed `config.database` verbatim to `createDatabaseToken`, producing `.../databases/libsql://mydb-myorg.turso.io/auth/tokens`.
  - **Status**: Fixed (`src/lib/db.ts`; tests in `src/lib/db.test.ts`).

- **B6 — Token exchange skips retry policy & missing `--org` exits with code 1 instead of 2** _(Issue #38)_
  - **Evidence**: Previously `createDatabaseToken` called `fetch` without `withRetry`, and `resolveDatabaseUrl` threw a plain `Error` (exit 1) instead of `invalidArgsError` (exit 2).
  - **Status**: Fixed (`src/lib/db.ts`; tests in `src/lib/db.test.ts`, `src/cli.test.ts`).

- **B7 — Local SQLite file without path separator or `.db`/`.sqlite` extension misrouted to remote Turso URL in `diff`** _(Issue #37)_
  - **Evidence**: Previously `src/commands/diff.ts` passed raw `source` to `createDbClient` after `isSqliteDatabaseFile` matched, causing `looksLikeLocalDatabasePath` to return `false` for bare CWD filenames.
  - **Status**: Fixed (`src/commands/diff.ts`; tests in `src/commands/diff.test.ts`).

- **B8 — Swallowed `fs.readFile` error in `diff` falls through to `createDbClient`** _(Issue #37)_
  - **Evidence**: Previously `getSchemaSql` caught and ignored non-`CliError` exceptions during `fs.stat`/`fs.readFile`, misrouting unreadable schema files to `createDbClient`.
  - **Status**: Fixed (`src/commands/diff.ts`; tests in `src/commands/diff.test.ts`).

- **B9 — Tilde-prefixed schema file (`~/schema.sql`) misclassified as SQLite database in `diff`** _(Issue #37)_
  - **Evidence**: Previously `existsSync(source)` ran without expanding `~`, falling through to `createDbClient` which expanded `~` and opened the `.sql` text file as a SQLite database.
  - **Status**: Fixed (`src/commands/diff.ts`; tests in `src/commands/diff.test.ts`).

### Priority 2 (Medium — CLI Validation, Subcommand Option Routing & FK Ordering) — Issue #39

- **B10 — `--retries` and `--retry-delay` silently truncate invalid strings and accept non-integers**
  - **Evidence**: Previously `src/index.ts` used `Number.parseInt(value, 10)` and `introspect.ts`/`diff.ts` checked `Number.isFinite` instead of `Number.isInteger`.
  - **Status**: Fixed (`src/index.ts`, `src/commands/introspect.ts`, `src/commands/diff.ts`; tests in `src/cli.test.ts`).

- **B11 — Empty `--tables ""` / `--exclude-tables ""` bypasses validation**
  - **Evidence**: Previously `src/commands/introspect.ts` checked `if (options.tables && ...)` instead of `options.tables !== undefined`.
  - **Status**: Fixed (`src/commands/introspect.ts`; tests in `src/cli.test.ts`).

- **B12 — `sortTablesTopologically` drops FK dependency edges when table name casing differs**
  - **Evidence**: Previously `src/lib/formatter.ts` matched `fk.table` case-sensitively against `tableMap`.
  - **Status**: Fixed (`src/lib/formatter.ts`; tests in `src/lib/formatter.test.ts`).

- **B13 — `diff` subcommand options shadowed by root `program` options**
  - **Evidence**: Previously `src/index.ts` defined `--org`, `--token`, `--retries`, `--retry-delay`, `-q/--quiet`, and `-v/--verbose` on both root `program` and `diff` without `enablePositionalOptions()`, causing Commander to bind flags passed after `diff` onto the root program instead of `diff`'s `options` object.
  - **Status**: Fixed (`src/index.ts`; regression test in `src/cli.test.ts`).

---

## Issue Grouping

| Issue | Priority | Bugs               | Scope                                                                                                                                                                                    | Status                              |
| ----- | -------- | ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- |
| #36   | P0       | B1, B2, B3         | Retry error classification, `AbortSignal` / `client.close()` cancellation, and `withRetry` numeric guards                                                                                | Fixed locally (open until PR merge) |
| #38   | P1       | B4, B5, B6         | Platform token exchange validation, Turso URL database-name extraction, token-exchange retries, and exit code 2 for missing `--org`                                                      | Fixed locally (open until PR merge) |
| #37   | P1       | B7, B8, B9         | `diff` source classification: `~` expansion, explicit `file://` URL for detected SQLite files, and surfacing `fs.readFile` errors                                                        | Fixed locally (open until PR merge) |
| #39   | P2       | B10, B11, B12, B13 | Strict integer parsing for `--retries`/`--retry-delay`, empty `--tables`/`--exclude-tables` validation, case-insensitive FK topological sort, and `enablePositionalOptions()` for `diff` | Fixed locally (open until PR merge) |
