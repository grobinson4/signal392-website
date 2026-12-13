# Redacted M1 and M2 evidence

December 13, 2026 · pilot-1 · disposable PostgreSQL 16 · synthetic operations only

| Scenario | Observed result |
| --- | --- |
| Two agents, ten simultaneous requests, 100-cent account cap | 2 reserved, 100 cents held, 8 denied |
| One BLOCK operation, ten concurrent completions and 100 retries | 1 ledger row, 1 signed receipt, 50 cents issued |
| Same operation, different digest or outcome | Both rejected |
| Same organization, different agent and separate organization | Both reads denied |
| Rotation and revocation | New credential accessed original history, old credential denied, limits preserved |
| Provider outcome unknown past hold deadline | Pending balance retained until reconciliation |
| Pro inclusion and unknown entitlement | Zero incremental cents and no fallback charge |
| Migration lifecycle | Apply, reverse, apply, reverse passed |

The regression suite emits aggregate ledger snapshots as test diagnostics. No customer identifiers, hashes, credentials or payment references appear here. No Stripe meter event or payment was sent. The signed v0.4.3 release inventory verified before and after rebuilding. The two separate live connector suites were skipped.
