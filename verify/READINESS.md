# Signal392 Verify 0.3 readiness checks

## Upgrade from 0.2

Existing CSV runs need no policy changes. Database-to-database configurations must add a watermark relation to **each** endpoint. See [database-policy.json](examples/database-policy.json). The relation must return exactly one nonblank batch identifier up to 256 characters long. The two strings must agree exactly. Give the Verify role SELECT on the marker, data and parent relations.

The migration owner must publish the identifier alongside the completed, frozen dataset in one atomic operation per system. A constant label, a timestamp sampled at query time, or a marker updated independently of the data is insufficient evidence. Verify compares the markers inside the transactions. It cannot prove how the operator populated them. Mixed CSV/database runs do not prove cross-engine alignment.

Every database run checks the active transaction before and after the scan. SQL Server requires a single committable SNAPSHOT transaction. PostgreSQL requires REPEATABLE READ with transaction_read_only enabled. Snapshot isolation must already be available. Verify never enables it on customer systems. Each engine has its own snapshot and commits on the two systems are independent.

## What blocks a run

| Condition | Result |
| --- | --- |
| Invalid or missing required policy fields | Input error |
| Permission proof fails on a projected relation, parent or marker | SELECT_ONLY_REQUIRED |
| Isolation is off or differs from the requested mode | SNAPSHOT_REQUIRED |
| Missing, empty or ambiguous marker value | INVALID_WATERMARK |
| Different batch identifiers | WATERMARK_MISMATCH |
| Successful execution with reconciliation exceptions | BLOCK and an exception report |
| All evaluated rules pass | MATCH and an assurance summary |

An unreadable relation, driver failure or unclassified database error may return the generic sanitized input error. All errors stop the run without a valid completion report. CLI exit codes are 2 for errors, 1 for BLOCK and 0 for MATCH. Only use a report from a successful execution with the matching run ID and final summary. Inspect assurance.databases and assurance.watermark along with the counts.

## Access boundary

The tests target the **effective privileges on relations used for the scan**. On SQL Server Verify checks object and column permissions, rejects non-SELECT object grants, and checks for sysadmin, database owner, database control and schema alteration. PostgreSQL checks SELECT, table and column write permissions, references, triggers, schema creation, effective ownership, SELECT grant option and active row filtering. A principal with unrelated rights elsewhere is outside the scope of this check. Review all grants, role switching, stored routines, views, row filters and tenant boundaries with the DBA. Use a dedicated identity and trusted projections.

Verify accepts a fixed local policy. No SQL or database credentials are accepted in MCP tool arguments. Live acceptance tests use separate administrative connections only for creating, changing and cleaning up synthetic fixtures. Never give those credentials to the application.

## Storage boundary

Each reconciliation generates independent in-memory keys for AES-256-GCM and HMAC-SHA-256. Equality joins use per-run keyed tokens. Projected rows and pending report entries use authenticated encryption with a distinct counter nonce per record and context binding to the row or report position. SQLite temporary operations are configured to use memory. Key buffers are cleared on ordinary cleanup. There is no persistent key file or recovery mechanism for interrupted work.

SQLite metadata, sizes, duplicate counts and equality patterns remain observable. This is application-layer encryption of sensitive scratch data. It does not encrypt a host volume, swap, original exports, process memory, crash dumps or final reports. Protect those separately. The final JSON Lines file is written directly with exclusive creation after evaluation, with POSIX mode 0600. An abrupt process termination can leave a partial final report. Discard incomplete output. Raw values are off by default. Only enable them on approved private storage.

## Repeat the live acceptance suite

Use disposable, licensed SQL Server Developer and PostgreSQL instances bound to loopback. The SQL Server admin is sa and the PostgreSQL admin is postgres in the postgres database. The test creates randomly named fixtures, roles and a disposable SQL Server database. It changes isolation and grants only in those fixtures. It removes them on normal exit. Destroy the disposable instances after interrupted runs. Never point the suite at shared, forwarded or production endpoints.

From verify/ install the locked dependencies and rebuild. Supply SIGNAL392_TEST_SQL_PASSWORD and, for password-authenticated PostgreSQL, SIGNAL392_TEST_PG_PASSWORD through a local secret manager. Set SIGNAL392_TEST_SQL_PORT and SIGNAL392_TEST_PG_PORT to the actual loopback ports. Run:

```sh
npm ci --ignore-scripts
npm run build
npm run test:live
```

The live command fails if either port or the SQL Server test password is missing. Ordinary npm test can skip live fixtures and is insufficient for a release decision. To include the full website regression suite, set SIGNAL392_REQUIRE_LIVE=1 along with those variables and run the following from verify/ in a shell with glob expansion:

```sh
node --test test/*.mjs ../tests/*.mjs
```

## Evaluation evidence · December 13, 2026

SQL Server 2022 Developer 16.0.4205.1 and PostgreSQL 16.16 ran on loopback with Node 24.24.0. The combined suite passed 54 tests with zero skips. In a separate run the Verify and Migration Lab suite passed 45 tests using SQL Server 2022 and PostgreSQL 19.0.

- A fixture migration preserved large decimals, negative values, Unicode and nulls. Modified rows yielded exactly one missing key, extra key, orphan and field mismatch. A one-cent difference was tolerated.
- Concurrent commits on both engines left the in-flight marker unchanged. A new read saw the changed marker and rejected the pair. Duplicate markers and disabled SQL Server snapshot isolation blocked execution.
- A SQL Server UPDATE grant on one column and a PostgreSQL DELETE grant on a parent caused rejection.
- An on-disk test inspected the scratch database for fixture plaintext. Cryptographic tests rejected altered ciphertext, wrong row context, wrong run keys and disposed keys.

Local test mode trusts a loopback SQL Server certificate and omits PostgreSQL TLS. Before deployment, repeat acceptance in an approved staging environment with actual identity provisioning, trusted certificates, representative data widths, private disk capacity, retention controls and realistic concurrency. Keep localTest disabled there.

The encrypted CSV benchmark compared one million rows per side in 55.3 seconds with about 216 MiB peak process memory and a 96 MiB JavaScript old-space limit. It found one two-cent exception and tolerated 999,999 one-cent differences. The earlier 0.2 run on the same synthetic shape took 13.9 seconds. These are single local observations, not an SLA or database throughput estimate.
