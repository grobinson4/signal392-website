export const EVALUATOR_VERSION = "signal392-evaluator/1";
const clone = value => structuredClone(value);
const recordOrder = (a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
const sorted = rows => [...rows].sort(recordOrder);
const ids = rows => [...new Set(rows.map(row => row.id))].sort();
const duplicates = rows => {
  const seen = new Set();
  return [...new Set(rows.filter(row => {
    const present = seen.has(row.id);
    seen.add(row.id);
    return present;
  }).map(row => row.id))].sort();
};

export function canonicalJson(value) {
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  if (value !== null && typeof value === "object") {
    return "{" + Object.keys(value).sort().map(key => JSON.stringify(key) + ":" + canonicalJson(value[key])).join(",") + "}";
  }
  return JSON.stringify(value);
}

function observedValue(rows, field, expected) {
  if (field === "keys") return ids(rows);
  if (field === "unique") return duplicates(rows);
  const byId = new Map(rows.map(row => [row.id, row]));
  return sorted(expected).map(row => ({ id: row.id, value: byId.get(row.id)?.[field] ?? null }));
}

export function evaluate(scenario, rows) {
  return scenario.checks.map(rule => {
    const structural = rule.field === "keys" || rule.field === "unique";
    const present = new Set(ids(rows));
    const scope = structural ? scenario.expected : scenario.expected.filter(row => present.has(row.id));
    const expected = observedValue(scenario.expected, rule.field, scope);
    const actual = observedValue(rows, rule.field, scope);
    const legacy = observedValue(scenario.legacy, rule.field, scope);
    const pass = (structural || scope.length > 0) && canonicalJson(expected) === canonicalJson(actual);
    return { ...rule, expected, actual, legacy, pass,
      comparedRecords: structural ? null : scope.length, approvedRecords: scenario.expected.length,
      repeatedLegacyDefect: !pass && canonicalJson(actual) === canonicalJson(legacy) };
  });
}

export function gate(results) {
  if (results.some(result => !result.pass && result.severity === "critical")) return "NO-GO";
  if (results.some(result => !result.pass)) return "CONDITIONAL";
  return "GO";
}

export function newRun(scenario) {
  return { revision: 0, draft: clone(scenario.targetRows), results: null, resultRevision: null,
    decision: null, events: [] };
}

function append(run, type, payload = {}) {
  return [...run.events, { sequence: run.events.length + 1, type, revision: run.revision, ...payload }];
}

export function verify(scenario, run) {
  const results = evaluate(scenario, run.draft);
  return { ...run, results, resultRevision: run.revision, decision: null,
    events: append(run, "evaluation.completed", { gate: gate(results), failedRules: results.filter(result => !result.pass).map(result => result.id) }) };
}

function fixRows(scenario, rows, field) {
  const approved = new Map(scenario.expected.map(row => [row.id, row]));
  if (field === "keys") {
    const present = new Set(rows.map(row => row.id));
    return sorted([...rows.filter(row => approved.has(row.id)), ...scenario.expected.filter(row => !present.has(row.id)).map(clone)]);
  }
  if (field === "unique") {
    const first = new Map();
    for (const row of rows) {
      const previous = first.get(row.id);
      if (previous && canonicalJson(previous) !== canonicalJson(row)) {
        throw new Error("Conflicting duplicate payloads require a separate source decision.");
      }
      if (!previous) first.set(row.id, row);
    }
    return [...first.values()];
  }
  return rows.map(row => {
    const reference = approved.get(row.id);
    return reference ? { ...row, [field]: reference[field] } : row;
  });
}

export function approveCorrection(scenario, run, ruleId) {
  if (!run.results || run.decision) throw new Error("Run the checks before approving a correction.");
  const rule = scenario.checks.find(candidate => candidate.id === ruleId);
  if (!rule) throw new Error("Unknown rule.");
  const before = evaluate(scenario, run.draft).find(candidate => candidate.id === ruleId);
  if (before.pass) throw new Error("This check no longer needs a correction.");
  const draft = fixRows(scenario, run.draft, rule.field);
  if (canonicalJson(run.draft) === canonicalJson(draft)) throw new Error("Resolve missing records before editing their fields.");
  const next = { ...run, draft, revision: run.revision + 1, decision: null };
  const after = evaluate(scenario, draft).find(candidate => candidate.id === ruleId);
  return { ...next, events: append(next, "correction.approved", { ruleId, reviewer: scenario.reviewer,
    reason: rule.repair, before: before.actual, after: after.actual }) };
}

export function recordDecision(scenario, run, reason = "") {
  if (!run.results || run.resultRevision !== run.revision) throw new Error("Rerun the checks on the latest correction before deciding.");
  if (run.decision) throw new Error("A decision is already recorded for this revision.");
  const verdict = gate(run.results);
  if (verdict === "NO-GO") throw new Error("Resolve the blocking exceptions before approving cutover.");
  if (verdict === "CONDITIONAL" && reason.trim().length < 8) throw new Error("Record a reason for accepting the remaining review items.");
  const decision = { verdict, reviewer: scenario.reviewer, reason: reason.trim() || "All checks passed on the reviewed snapshot.",
    acceptedExceptions: run.results.filter(result => !result.pass).map(result => result.id), revision: run.revision };
  return { ...run, decision, events: append(run, "decision.recorded", { ...decision }) };
}

export function totals(scenario, run) {
  if (scenario.id !== "migration") return null;
  const sum = rows => rows.reduce((total, row) => total + row.cents, 0);
  const expected = sum(scenario.expected);
  return { expected, initial: sum(scenario.targetRows), current: sum(run.draft), variance: sum(run.draft) - expected };
}

async function sha256(value) {
  const bytes = new TextEncoder().encode(canonicalJson(value));
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

export async function buildReceipt(scenario, run) {
  if (!run.results || run.resultRevision !== run.revision) throw new Error("Run verification to export evidence for this revision.");
  const policy = scenario.checks.map(({ id, title, field, severity }) => ({ id, title, field, severity }));
  const initialResults = evaluate(scenario, scenario.targetRows);
  const rollback = { snapshot: clone(scenario.targetRows), expectedGate: gate(initialResults) };
  const verifiedSnapshot = clone(run.draft);
  const fingerprints = {
    legacy: await sha256(scenario.legacy), approved: await sha256(scenario.expected),
    initialTarget: await sha256(scenario.targetRows), verifiedTarget: await sha256(verifiedSnapshot),
    evaluation: await sha256({ version: EVALUATOR_VERSION, rules: policy, expected: scenario.expected })
  };
  return {
    schemaVersion: 1, evaluatorVersion: EVALUATOR_VERSION, environment: "synthetic-demo",
    generatedAt: new Date().toISOString(), scenario: { id: scenario.id, title: scenario.title, service: scenario.service },
    outcomeContract: { objective: scenario.goal, acceptedOutput: scenario.outputLabel, reviewer: scenario.reviewer },
    capabilitySourcingDecision: { selection: "Deterministic browser checks plus simulated human review",
      considered: ["Existing validator", "Independent specialist", "Deterministic script"],
      rationale: "Fixtures and rules are local and reproducible. Live access and specialist judgment require a scoped engagement." },
    integrationAssuranceRecord: { source: scenario.source, target: scenario.target, mode: "synthetic fixtures", liveAccess: false },
    evaluationContract: { policyName: scenario.ruleLabel, rules: policy, criteria: "Any critical failure blocks cutover. Warnings require documented acceptance." },
    snapshots: { legacy: clone(scenario.legacy), approved: clone(scenario.expected), initialTarget: clone(scenario.targetRows), verifiedTarget: verifiedSnapshot },
    fingerprints, initialResults, reconciliationResults: clone(run.results), totals: totals(scenario, run),
    regressionResult: { before: gate(initialResults), after: gate(run.results),
      resolvedRules: initialResults.filter(result => !result.pass && run.results.find(current => current.id === result.id)?.pass).map(result => result.id) },
    assuranceDecision: run.decision || { verdict: gate(run.results), reviewer: null, approval: "pending" },
    recoveryCheckpoint: { ...rollback, verifiedGate: gate(evaluate(scenario, rollback.snapshot)), fingerprint: fingerprints.initialTarget },
    decisionLog: clone(run.events),
    evidenceNote: "Synthetic data and simulated approvals. Fingerprints support reproducibility and are not digital signatures."
  };
}
