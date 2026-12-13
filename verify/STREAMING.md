# Verify 0.2 · Streaming reconciliation

## Run a local example

From the repository root with Node 22.14+ run:

```sh
node verify/examples/demo.mjs
```

The demo creates synthetic CSV files and a policy in a fresh temporary directory. It prints the report location. Payment 101 is within one cent, payment 102 differs by two cents and payment 103 points to an unknown account. The final result is BLOCK with two changed rows and three exceptions. The example explicitly enables local values. No connection or credentials are needed.

## Configure an approved run

1. Copy [database-policy.json](examples/database-policy.json) outside your repository. Replace the example endpoints with authorized snapshot tables or views. Use separate logins with SELECT only on the selected relations. Never use an administrative or application writer account. Keep the policy and driver directory writable only by the operator.
2. Supply the two password environment variables through your local secret manager. Only credential variable names beginning with SIGNAL392_DB_ are accepted. Never put passwords in the policy, the MCP request, command history or a checked-in configuration. The MCP host process must inherit these variables. Use the CLI if credentials must stay out of the AI host.
3. Allocate a private encrypted local directory with free space for both projections, parent indexes and reports. Restrict the directory ACL to the executing account. Use a separate directory for each customer. Keep the policy outside this directory.
4. From the repository root, install the pinned drivers and configure the process. Example for PowerShell, assuming the policy and report directory already exist:

```powershell
npm ci --prefix verify --omit=dev --ignore-scripts
$env:SIGNAL392_VERIFY_DRIVERS = (Resolve-Path .\verify).Path
$env:SIGNAL392_VERIFY_POLICY = (Resolve-Path "$HOME\Verify\policy.json").Path
$env:SIGNAL392_VERIFY_REPORTS = (Resolve-Path "$HOME\Verify\reports").Path
node .\verify\plugin\verify.cjs reconcile
```

On macOS/Linux use absolute paths with export for those variables. The driver path points to the directory containing the installed package.json and node_modules. The plugin bundle alone supports CSV. The database drivers are separate from the marketplace cache.

For MCP, start Claude Code from that environment with the plugin or direct registration described in [README.md](README.md). Restart the host after changing environment variables. Ask “Call reconcile_migration with no arguments. Summarize the counts, distinguish tolerated fields from exceptions and give me the report filename.” The tool accepts no connection, path, policy override or arbitrary SQL. Only one configured run can execute at once per server. The CLI avoids client timeouts for lengthy comparisons.

## Source contracts

- Either side may use `{"kind":"csv","file":"/absolute/path/payments.csv"}`. On CSV sides the corresponding parent reference is an absolute file path string. CSV must use UTF-8, comma separators and a unique header. The parser record limit is 1 MiB. Streaming is independent of the small compare_snapshots tool limits. Keep files immutable while scanning.
- Columns are an explicit comparison projection. Keys are an ordered subset of one to eight columns. Null or blank keys block, as do duplicates, missing keys, extra keys and empty inputs. Rows with duplicate keys are excluded from field comparison. A MATCH says nothing about unselected columns. Headers and identifiers are case-sensitive in the policy. Use simple ASCII identifiers up to 63 characters.
- PostgreSQL uses a read-only repeatable-read transaction and a cursor with batches of 256. SQL Server uses Tedious with read-only routing intent and a SNAPSHOT transaction requiring ALLOW_SNAPSHOT_ISOLATION already enabled. The login grants enforce read-only access on SQL Server. Both sessions roll back on success and close on failure. Use trusted certificates and DNS names. The localTest exception is restricted to 127.0.0.1 for disposable fixtures. It disables PostgreSQL TLS or SQL Server certificate validation.
- Source and target snapshots open sequentially. Use frozen extracts or views at the same business watermark. There is no distributed snapshot guarantee. Use operator-reviewed views to align names, time zones, timestamps, UUID casing, currency units and data types. Use DECIMAL/NUMERIC or canonical text for money, never FLOAT. Inspect conversions before rollout. No schema changes are performed.
- Financial tolerances are per-field absolute decimal strings in the field's currency units. The bound is inclusive. A threshold of "0" compares exact numeric values despite different scales. Signed plain decimals allow up to 64 integer and 38 fractional digits. No implicit rounding, percentages or exchange rates. Invalid non-null amounts block. Two SQL nulls match. Null versus a value differs. Other fields compare exact strings.
- Each reference checks one child field against a parent column on the same side. Missing or blank child values block unless nullable. Parent membership is checked independently on both sides, including identical orphans. Parent uniqueness and composite foreign keys are outside this check.
- timeoutSeconds is a cooperative processing deadline and driver timeout, not a wall-clock kill switch. Client cancellation is checked during processing. A database wait may last until the driver returns. The index uses Node's built-in SQLite API, experimental in Node 22.

## Reading the report

CLI exits 0 for MATCH, 1 for BLOCK and 2 for errors. Treat an error, interrupted run or missing summary as incomplete. The MCP response has counts and a generated report basename. JSON Lines reports have a policy header, exception records and a final summary with UTC timestamps, run ID and policy SHA-256. This digest identifies the parsed configuration, not the data or approver.

Exception types are INVALID_KEY, DUPLICATE_KEY, MISSING_KEY, EXTRA_KEY, INVALID_AMOUNT, FIELD_MISMATCH, ORPHAN and EMPTY_INPUT. A row can have multiple exceptions. changedRows covers shared, unique rows with field mismatches. toleratedFields counts nonzero differences within limits. maxDetails caps detail lines only. Inspect truncated before treating the report as exhaustive.

By default a random per-run keyed hash links related details without returning keys or values. Ordinals are scan positions, not stable row IDs. With includeValues enabled the local report also contains keys and relevant raw values, including exact absolute monetary deltas for mismatches. Keep this off for sensitive records unless explicitly authorized. Reports remain on disk until removed. Temporary SQLite files contain raw projections even when reports are redacted. Normal and handled error exits remove them. After a crash, check for abandoned .verify-* directories before reusing the host. Remove only after confirming the corresponding job has stopped.

## Acceptance before deployment

Use a disposable schema or trusted fixtures. Confirm the role grants, consistent watermark, TLS trust and snapshot settings with the database owner. Exercise an exact match, cent boundary, duplicate, missing parent, canceled run and permission failure. Compare aggregate counts with independent queries. Measure peak disk, CPU, memory and duration on representative row widths. Verify the actual SQL Server version and driver against a real instance before production use.

The optional PostgreSQL integration test uses a disposable local trust-authenticated instance with an administrative postgres role to create and remove a random schema and SELECT-only test user. Set SIGNAL392_TEST_PG_PORT only for a dedicated disposable test cluster. The application uses the restricted role. The SQL Server unit test uses real Tedious Request objects and a simulated connection.
