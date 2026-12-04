# Signal392 Migration Assurance Lab

The public lab demonstrates how Signal392 reconciles a migration, investigates discrepancies and records a cutover decision. Every run uses synthetic data and simulated approvals. No account, upload, API key, third-party script or backend is needed.

## Five-minute client walkthrough

1. Select **Data migration** and run **The cutover window**.
2. Show that both snapshots have four rows. The target contains a duplicate payable and omits another payable. The reconciled variance is $489.75.
3. Review and approve the corrections. Explain why AP-1044 must be held even though the legacy job posted it.
4. Run verification again. The corrected fixture should have six passing checks and a $0.00 variance.
5. Record the simulated approval. Download the evidence package and show the before/after findings, versioned rules, fingerprints and the recovery checkpoint.

Use the walkthrough as a reproducible demonstration of technical capability. Outcome evidence from a paid engagement requires the client’s approval and measured delivery results before it can be used as a reference.

## Running and testing

Serve the repository root with any static file server and visit /migration-lab/. The Site’s navigation uses relative paths, so the lab also works from a GitHub Pages project subpath. Use HTTPS or localhost for the browser SHA-256 operation.

Run the automated checks from the repository root with Node 22 or newer.

    node --test tests/migration-lab.test.mjs

The deterministic evaluator is isolated from UI state and available to the tests. Approval does not change test outputs until verification runs at the current revision. The evidence file can be replayed with the matching evaluator version. Its SHA-256 fingerprints support integrity comparisons and do not authenticate an approver.

## Architecture for a paid engagement

The production starting point is one workflow and an outcome contract. Use a narrowly scoped read-only connector, a versioned canonical model, a deterministic evaluation worker, a human review queue, and an evidence store. Attach a release checkpoint and append decision events on state changes. Keep raw customer records inside the approved customer environment. Persist manifest hashes, policy version, adapter version, replay keys and storage pointers in the evidence record. An independent reviewer has access to enough information to rerun a test without access to unrelated records.

| Contract | Lab and production responsibility |
| --- | --- |
| OutcomeContract | Scope, accepted output and owner. Add client acceptance criteria and authorized data boundaries for a real engagement. |
| CapabilitySourcingDecision | Record alternatives and rationale. A deterministic script, existing SaaS or specialist can perform the job if permissions, cost and acceptance evidence support it. |
| IntegrationAssuranceRecord | Track source, target and synthetic access mode. In production add tested connector entitlement, data window, health and ownership. |
| BusinessRuleContract | Store approved expected behavior and tolerances. Execute comparisons using independent rules. Route rule changes to the business owner. |
| CanonicalTransactionEvent | The lab uses normalized record IDs and typed fields. Production events add source keys, occurrence time, transformation version and idempotency key. |
| ReconciliationResult | Store expected and observed results with legacy correlation and severity. Preserve run and snapshot identifiers. |
| EvaluationContract | Define versions, fixture coverage and explicit pass criteria. Maintain separate suites for migration, agent evaluation, accessibility and release regression. |
| HumanWorkPackage | Production assignment with scoped access, authority, deadline and payment terms. The lab simulates a reviewer without creating real tasks. |
| AssuranceDecision | Record GO, CONDITIONAL or NO-GO with exceptions and effective snapshot revision. |
| OutcomeRealizationRecord | Measure operational results after the customer accepts delivery. The lab reports synthetic results only. |
| DeliveryCostLedger | Production record of actual labor, provider cost and rework. The lab has no cost or savings claims. |
| OutcomeReceipt | Export reproducible evidence. A production receipt adds authenticated approval, retention controls and a signed or independently notarized manifest where needed. |

### Orchestration and commercial scope

- **Capture.** Read consistent SQL snapshots, authorized SSIS/ADF/Fabric output and .NET API fixtures. Verify record windows, expected keys and connector entitlements before beginning comparisons.
- **Evaluate.** Normalize keys, dates, null semantics, units and currency. Reconcile count, identity, relationships, aggregates and workflow outputs. Verify business rules against the accepted version. An exact copy can still carry a legacy defect.
- **Investigate.** Partition findings by severity. Optionally let an authorized AI tool summarize discrepancies against cited inputs. Keep access read-only, store the investigation trace and route every proposed rule or source change to a human. The public lab uses deterministic investigation evidence.
- **Approve and replay.** Scope corrections to a registered rule and input version. Authorize writeback separately in the delivery environment. Use idempotent jobs and compare reruns against named cutover and rollback criteria. Scope client integrations for either one assessment or continuous release verification.
- **Accept and measure.** Deliver the exception register, tested correction plan and evidence package. Record delivery acceptance, actual rework and operational outcome after launch.
- **Specialist lanes.** Customs work reconciles data and assembles lineage for an authorized specialist. Accessibility combines requested automated checks with documented human evaluation. Procurement work validates documented requirements and versions. Agent evaluation tests approved policies independently from execution.

Reference material:

- [Azure Data Factory copy consistency checks](https://learn.microsoft.com/en-us/azure/data-factory/copy-activity-data-consistency)
- [W3C accessibility evaluation](https://www.w3.org/WAI/test-evaluate/)
