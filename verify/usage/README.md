# Verify agent billing pilot · M1 and M2

Gary Robinson approved **pilot-1 for sandbox tests only** on December 13, 2026. No price, meter, payment, plugin entitlement or customer enrollment changes are authorized in production. This server-side library runs in a disposable PostgreSQL database. It has no public listener, Stripe client, production key, or import from the published runtime.

## M1 decision table

The product unit is an explicitly requested, new, retrievable signature over one completed report digest. One report may represent multiple comparisons. MATCH and BLOCK cost the same. A signature covers the digest and supplied outcome. It does not independently attest to the comparison. All prices are USD. The sandbox clock and billing boundaries use UTC.

| First applicable condition | Outcome | Incremental amount |
| --- | --- | --- |
| Invalid, expired, revoked or insufficient credential | Deny without revealing other agents' operations | $0 |
| Same operation in this account, different agent or changed input | Deny or conflict | $0 |
| Exact retry or receipt lookup by the original agent | Return stored state and existing receipt if issued | $0 |
| Local work, status, price check or failure before issuance | No new billable receipt | $0 |
| Suspended account or unresolved entitlement | Refuse new work, no paid fallback | $0 |
| Included Pro right | Use existing $29/month Pro benefits | $0 |
| Missing enrollment, exhausted budget or no explicit receipt request | No reservation | $0 |
| Metered team with available budget | Reserve, then count one issued receipt toward the future monthly invoice | $0.50 |
| Direct agent with available budget and mandate | Reserve, then require confirmed simulated payment before issuance. Never emit a meter event | $2.00 |

Reuse the same operation UUID through retries, including after connection loss. A deliberately new request has a new UUID. Changing only the digest or result under the old UUID is a conflict. An account has one route and one unique Stripe customer mapping. The operator supplies the simulated entitlement when enrolling an account. Before M3, refresh rights from an authoritative source and suspend new work on an unknown result. Never grant a new paid route automatically.

**Limits.** Apply the lowest remaining limit across $2 per call, $10 per agent per UTC day, $25 per account per UTC calendar month and $10 cumulative per direct pilot. Account and agent limits can be lowered at enrollment. Agent identity survives token rotation. Settled usage counts in the period of issuance. Outstanding reservations carry across boundaries. Unstarted holds expire after five minutes, checked lazily on the next account operation. Pending payment attempts never expire automatically.

**Recovery.** A definitive failure releases the hold. Unknown outcomes remain pending until a trusted operator reconciles the original provider reference. Restore delivery without a second charge. Initiate a full refund within 24 hours of payment for unrecoverable delivery. The simulation exposes a review queue with a conservative deadline measured from attempt time. No real refund runs here. For failed monthly collection, suspend new paid work, preserve historical reads and reconcile before reinstatement. Corrections to issued invoices belong in the later settlement workflow.

**Commercial boundary.** See [draft team terms](TEAM-TERMS-DRAFT.md). The existing plugin license remains unchanged. Live deployment requires approved terms, consent, provider access and a separate release decision.

## M2 private API

Use the locked development dependencies in verify and an isolated PostgreSQL 16 database. Apply [up.sql](up.sql) as a private owner on a single connection. Do not give an agent SQL access. The application must keep the operator and worker capabilities in trusted server code. Agent-facing code receives only the methods below. There are no HTTP routes in this milestone.

| Caller | Method | Contract |
| --- | --- | --- |
| Operator | `enroll({customer, route, proAccess, monthly})` | Synthetic cus_ ID, pro / metered / direct / suspended / unknown, included / excluded / unavailable, integer cents. Returns account UUID |
| Operator | `agent(account,{perCall,daily})` | Create one agent UUID under that account |
| Operator | `issue(agent,scope,seconds)` | read or issue, 1 second to 30 days. Returns token once and revocation fingerprint. Store token in a secret manager |
| Operator | `revoke(fingerprint)`, `suspend(account)`, `reviewQueue()` | Rotate by issuing to the same agent then revoking the old fingerprint. Suspension stops starts. Review unresolved direct attempts |
| Agent | `price(token)`, `read(token,operation)` | Either scope. Only the same account and agent can retrieve a receipt |
| Agent | `reserve(token,{operation,digest,result})` | issue scope. UUID, 64 lowercase SHA-256 hex characters, MATCH or BLOCK. Extra properties rejected |
| Test worker | `work(account,operation,event,reference)` | Trusted simulated transitions only. Use a fresh Ed25519 fixture key. Never accept worker events as agent input |

The agent response contains operation, route, policy version, cents, currency, deadline and state. Only issued operations include a receipt ID, JSON payload and Base64 signature. Verify the original payload bytes with the pilot public key and check the test audience. Never forward sandbox receipts to live entitlement checks.

Use `complete` for Pro and metered work. Direct work starts with `attempt` and a unique sim_ reference. Reuse that reference for `unknown`, `paid`, `failed` or `refunded`. A pending attempt has no automatic timeout. Terminal states return the original result. Do not treat a failed or refunded state as delivery. Invalid inputs fail schema validation. DENIED, NOT_FOUND, CONFLICT, BILLING_UNAVAILABLE, CALL_LIMIT, DAY_LIMIT, MONTH_LIMIT, PILOT_LIMIT, REFERENCE_MISMATCH and INVALID_TRANSITION are non-billable errors. Retry uncertain database commits only with the original operation ID.

Each transaction locks its account before checking usage. The operation row stores the immutable request, price and at most one signed receipt. The transitions table records state changes in the same commit. No report contents, plaintext credentials or card details belong in either table.

## Run and reverse

From verify, run the following against a fresh local PostgreSQL 16 test instance named postgres using the disposable credentials defined in the Verify workflow.

```sh
npm ci --ignore-scripts
VERIFY_BILLING_TEST_PORT=5432 node --test test/usage.mjs
```

The test applies the migration, exercises the service, tears down its owned objects, reapplies and reverses again. Without the port, only the pure policy test runs. The existing Verify CI job supplies the mapped port. [down.sql](down.sql) deletes the pilot data. Use only in disposable environments. Export pending records first if needed. The migration deliberately fails on a pre-existing schema.

## Evidence and dependencies

[Redacted acceptance results](ACCEPTANCE.md) and [regression suite](../test/usage.mjs). Read-only Stripe discovery on December 13 confirmed an existing business profile. Shared Payment Token test access remains unconfirmed. Node fetch and the mppx 0.22.14 validation CLI were available in a separate tooling check. No provider payment was attempted. M5 still requires an authorized compatible payment client and [Stripe MPP sandbox validation](https://docs.stripe.com/payments/machine/mpp).

## M3 sandbox metering

See the [metering runbook and acceptance evidence](M3.md) for the separate outbox migration, publisher, CSV retry and test-clock simulation.
