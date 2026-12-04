import assert from "node:assert/strict";
import test from "node:test";
import { approveCorrection, buildReceipt, canonicalJson, evaluate, gate, newRun, recordDecision, totals, verify } from "../migration-lab/engine.mjs";
import { scenarios } from "../migration-lab/scenarios.mjs";

function correct(scenario, run, severity = null) {
  for (const original of run.results.filter(result => !result.pass)) {
    const current = evaluate(scenario, run.draft).find(result => result.id === original.id);
    if (!current.pass && (!severity || current.severity === severity)) {
      run = approveCorrection(scenario, run, current.id);
    }
  }
  return run;
}

for (const scenario of scenarios) {
  test(scenario.category + " reproduces failure and accepted recovery", async () => {
    const sourceSnapshot = canonicalJson(scenario.targetRows);
    let run = verify(scenario, newRun(scenario));
    assert.equal(gate(run.results), "NO-GO");
    assert.throws(() => recordDecision(scenario, run), /blocking/);
    const failed = await buildReceipt(scenario, run);
    assert.equal(failed.assuranceDecision.approval, "pending");
    run = correct(scenario, run);
    assert.throws(() => recordDecision(scenario, run), /Rerun/);
    await assert.rejects(buildReceipt(scenario, run), /verification/);
    run = recordDecision(scenario, verify(scenario, run));
    const receipt = await buildReceipt(scenario, run);
    assert.equal(gate(run.results), "GO");
    assert.equal(receipt.assuranceDecision.verdict, "GO");
    assert.equal(receipt.recoveryCheckpoint.verifiedGate, "NO-GO");
    assert.equal(receipt.regressionResult.resolvedRules.length, failed.initialResults.filter(rule => !rule.pass).length);
    assert.equal(receipt.fingerprints.initialTarget, failed.fingerprints.initialTarget);
    assert.equal(receipt.fingerprints.approved, failed.fingerprints.approved);
    assert.notEqual(receipt.fingerprints.verifiedTarget, failed.fingerprints.verifiedTarget);
    assert.equal(canonicalJson(scenario.targetRows), sourceSnapshot);
    assert.equal(receipt.decisionLog.at(-1).type, "decision.recorded");
    assert.deepEqual(evaluate(scenario, receipt.snapshots.verifiedTarget), receipt.reconciliationResults);
  });
}

test("ledger catches duplicate/missing offsets and preserves a legitimate policy difference", () => {
  const scenario = scenarios[0];
  const initial = verify(scenario, newRun(scenario));
  assert.equal(initial.draft.length, scenario.expected.length);
  assert.equal(totals(scenario, initial).variance, 48975);
  assert.deepEqual(initial.results.filter(rule => !rule.pass).map(rule => rule.id),
    ["coverage", "unique", "relationship", "precision", "policy"]);
  const targetMatchesLegacy = evaluate(scenario, scenario.legacy).find(rule => rule.id === "policy");
  assert.equal(targetMatchesLegacy.repeatedLegacyDefect, true);
  const corrected = verify(scenario, correct(scenario, initial));
  assert.equal(totals(scenario, corrected).variance, 0);
  assert.equal(corrected.draft.find(row => row.id === "AP-1044").state, "held");
  assert.equal(scenario.legacy.find(row => row.id === "AP-1044").state, "posted");
});

test("conditional acceptance requires a review reason and identifies deferred exceptions", async () => {
  const scenario = scenarios.find(item => item.id === "agent");
  const run = verify(scenario, correct(scenario, verify(scenario, newRun(scenario)), "critical"));
  assert.equal(gate(run.results), "CONDITIONAL");
  assert.throws(() => recordDecision(scenario, run), /reason/);
  const accepted = recordDecision(scenario, run, "Reviewer will verify the approved policy reference.");
  const result = await buildReceipt(scenario, accepted);
  assert.deepEqual(result.assuranceDecision.acceptedExceptions, ["evidence"]);
});

test("conflicting duplicate records are held for a separate source decision", () => {
  const scenario = structuredClone(scenarios[0]);
  scenario.targetRows[1].cents += 1;
  const run = verify(scenario, newRun(scenario));
  assert.throws(() => approveCorrection(scenario, run, "unique"), /Conflicting duplicate/);
});
