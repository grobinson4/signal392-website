# Signal392 Verify · 0.4.3

A local MCP server with read-only source connectors and CLI for snapshot parity and independent replay of the Signal392 Migration Lab. This evaluation release includes the runtime bundle. It requires Node.js 22.14 or later and includes the CSV and receipt runtime. SQL Server and PostgreSQL require a separate driver installation. Use approved synthetic or de-identified exports.

## New in 0.4

Open [the portable dashboard](dashboard/offline.html) in a browser and import the JSONL file printed by the demo below. The [release and billing guide](MARKETPLACE.md) covers signature verification, subscriptions, the hosted service and CI deployment gates. The [hosted dashboard](https://grobinson4.github.io/signal392-website/verify/dashboard/) offers a live $29 USD monthly subscription. Local CSV comparison is free.

## Use Pro in Claude Code

Choose Subscription on the hosted dashboard, generate and save your key, then subscribe. Always start from the dashboard so Stripe receives the matching key hash. Allow a few minutes for activation. Keep your key in a password manager. For billing or lost-key help, contact gary@signal392.com with your invoice number. Never send a key or card details.

After registering the local server below, set SIGNAL392_VERIFY_LICENSE through a secret manager in the session launching Claude Code. On Windows with PowerShell 7 you can enter it without echoing the key or storing it in shell history.

```powershell
$env:SIGNAL392_VERIFY_LICENSE = Read-Host "Verify Pro key" -MaskInput
try {
  node .\verify\plugin\verify.cjs subscription
  if ($LASTEXITCODE -eq 0) { claude }
} finally {
  Remove-Item Env:SIGNAL392_VERIFY_LICENSE
}
```

Ask Claude to run verify_suite on the two example pairs with id as the key. Use a trusted workspace. Processes in that session may inherit the key.

## Database checks

Database pairs now require matching batch markers. Verify checks effective access and transaction isolation and encrypts sensitive scratch data. Read the [upgrade instructions and live acceptance results](READINESS.md) before reusing a 0.2 policy.

## Streaming reconciliation

Run `node verify/examples/demo.mjs` from the repository root for a synthetic reconciliation with monetary and foreign-key exceptions. See [streaming setup and reports](STREAMING.md) for SQL Server, PostgreSQL, CSV, the reconcile_migration MCP tool and local JSON Lines reports.

## Try the bundled server on Windows

Open PowerShell in the extracted repository. Confirm that Node and Claude Code are available. The following commands register the server for the current project only.

```powershell
node --version
claude --version
$server = (Resolve-Path .\verify\plugin\verify.cjs).Path
$env:SIGNAL392_VERIFY_ROOT = (Resolve-Path .\verify\examples).Path
node $server compare source.csv target.csv id
node $server compare source.csv corrected.csv id
claude mcp add --scope local signal392-verify -e "SIGNAL392_VERIFY_ROOT=$env:SIGNAL392_VERIFY_ROOT" -- node "$server"
claude mcp get signal392-verify
```

On macOS or Linux, from the repository root:

```sh
export SIGNAL392_VERIFY_ROOT="$PWD/verify/examples"
node "$PWD/verify/plugin/verify.cjs" compare source.csv target.csv id
node "$PWD/verify/plugin/verify.cjs" compare source.csv corrected.csv id
claude mcp add --scope local signal392-verify -e "SIGNAL392_VERIFY_ROOT=$SIGNAL392_VERIFY_ROOT" -- node "$PWD/verify/plugin/verify.cjs"
claude mcp get signal392-verify
```

Restart Claude Code in that project and check /mcp. Ask:

> Use only Signal392 Verify compare_snapshots. Compare source.csv against target.csv with keys ["id"]. Then compare source.csv against corrected.csv with the same key. Show the counts and explain the difference.

Expect BLOCK with one missing key, one extra key and one changed row, then MATCH. The first CLI invocation deliberately exits 1. Exit 0 means MATCH or simulated GO, 1 means a difference or non-GO gate, 2 means an input or runtime error. Do not permit release on error.

To switch folders or projects, remove the registration with `claude mcp remove signal392-verify -s local` in the original project. Register again from the desired project with absolute paths for the server and a dedicated export folder. Use a directory outside source control for customer data. Keep file and field names non-sensitive.

## Marketplace installation

Choose either direct registration or the plugin to avoid duplicate tools. From the repository root, set SIGNAL392_VERIFY_ROOT in your shell as above, then run:

```sh
claude plugin marketplace add .
claude plugin install signal392-verify@signal392
```

Start Claude Code with SIGNAL392_VERIFY_ROOT set every session. Review the folder trust and tool prompts. Without the variable the plugin refuses file access. After publication on the default branch replace the local marketplace path with grobinson4/signal392-website. To uninstall, run `claude plugin uninstall signal392-verify@signal392` and then `claude plugin marketplace remove signal392`.

## Replay the Migration Lab

Run `python -m http.server 8000 --bind 127.0.0.1` from the repository root. Open http://127.0.0.1:8000/migration-lab/ and select Run reconciliation. Download failing evidence, move the JSON into the configured directory and use the prompt under Replay this run. Or run:

```sh
node verify/plugin/verify.cjs replay signal392-migration-evidence.json
```

The initial migration scenario produces NO-GO with five failures. After correcting and rerunning, download a fresh file and use its actual basename. The evaluator reconstructs the event log against bundled fixtures, checks the entire receipt for consistency and reports its SHA-256. Dates and reviewer statements are supplied by the receipt. Replay cannot establish authenticity, origin, authorization or production readiness.

## Small snapshot and receipt input contract

- compare_snapshots takes source and target basenames and 1–8 unique key column names. Both exports must have the same format. Lowercase extensions only. Use alphanumerics followed by letters, numbers, dots, hyphens or underscores. No paths, links or nested directories.
- Export consistent, immutable snapshots separately. Maximum 2 MiB per file, 50,000 data rows, 128 columns, 250,000 cells. UTF-8 CSV uses comma separators, one header row, a 65,536 parser record limit and exact string values. JSON uses a nonempty array of uniform flat objects with scalar values. Numeric lexemes are significant, including trailing zeros. Null or blank keys, ambiguous headers, nested values and malformed records fail validation.
- Column order and row order do not matter. Schema match means equal field names only. The small compare_snapshots tool has no tolerances or database access. Use reconcile_migration for these capabilities. Duplicate counts are excess occurrences. Missing/extra counts use distinct keys. Changed rows count mismatched shared keys and are unavailable if headers differ or duplicates exist.
- The server never writes to input files. Keep the folder private and immutable during runs. The MCP client can see arguments, aggregate findings and hashes, and may send them to its model provider. Other client tools have independent permissions. Do not assume this server sandboxes the client.
- replay_lab_receipt takes a receipt basename. verify_suite takes pairs of 1–10 comparison requests and requires online Pro validation. The license and a random challenge are sent to the Verify service. This build accepts only signed live entitlements from the configured Verify service.

## Maintenance and release

From verify/ run `npm ci --ignore-scripts`, `npm run build`, `npm test` and `npm audit --omit=dev`. Rebuild after changing the Lab evaluator, scenarios or offer. Review the bundle and third-party notices against a clean build. Validate the marketplace with `claude plugin validate ..` and the plugin with `claude plugin validate ./plugin --profile directory`. Bump both the plugin and server versions on releases and retain matching evaluator versions for old receipts.

See [commercial rollout](MARKETPLACE.md) and [evaluation terms](plugin/LICENSE).
