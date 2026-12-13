import { scenarios, scenarioById } from "./scenarios.mjs";
import { approveCorrection, buildReceipt, evaluate, gate, newRun, recordDecision, totals, verify } from "./engine.mjs";

const $ = selector => document.querySelector(selector);
const lab = $("#workspace");
const guidance = $("#story-panel");
const snapshotPanels = new Set();
let scenario = scenarios[0];
let run = newRun(scenario);
let mode = "story";
let selected = null;
let reviewReason = "";

const escape = value => String(value ?? "").replace(/[&<>"']/g, symbol =>
  ({ "&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;" })[symbol]);
const button = (action, label, variant = "secondary") =>
  "<button type=\"button\" class=\"button " + variant + "\" data-action=\"" + action + "\">" + label + "</button>";
const currency = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const money = cents => currency.format(cents / 100);
const fieldLabels = { account:"Account", cents:"Amount", state:"Posting state", date:"Date",
  thresholdCents:"Threshold", exportRef:"Export reference", source:"Source record" };

function displayValue(value, field) {
  if (value === null || value === "") return "Missing";
  if ((field === "cents" || field === "thresholdCents") && Number.isInteger(value)) return money(value);
  return String(value);
}

function statusClass(status) {
  return { "GO":"success", "NO-GO":"danger", CONDITIONAL:"warning" }[status] || "neutral";
}

function announce(message) {
  $("#live").textContent = message;
}

function factsTable(heading, rows) {
  const fields = Object.keys(rows[0] || {});
  return "<div class=\"table-scroll\" tabindex=\"0\" role=\"region\" aria-label=\"" + escape(heading) + "\"><table><caption>" +
    escape(heading) + "</caption><thead><tr>" + fields.map(field => "<th scope=\"col\">" + escape(fieldLabels[field] || field.replace(/([A-Z])/g," $1")) + "</th>").join("") +
    "</tr></thead><tbody>" + rows.map(row => "<tr>" + fields.map((field, index) => {
      const tag = index === 0 ? "th" : "td";
      return "<" + tag + (index === 0 ? " scope=\"row\"" : "") + ">" + escape(displayValue(row[field], field)) + "</" + tag + ">";
    }).join("") + "</tr>").join("") + "</tbody></table></div>";
}

function detail(label, key, body) {
  return "<details data-panel=\"" + key + "\"" + (snapshotPanels.has(key) ? " open" : "") +
    "><summary>" + label + "</summary>" + body + "</details>";
}

function compareValues(rows, field) {
  return rows.length ? "<ul>" + rows.map(row => typeof row === "object" ?
    "<li><code>" + escape(row.id) + "</code> " + escape(displayValue(row.value, field)) + "</li>" :
    "<li><code>" + escape(row) + "</code></li>").join("") + "</ul>" : "<p>None</p>";
}

function syncHeader() {
  $("#scenario-title").textContent = scenario.title;
  $("#scenario-format").textContent = scenario.format;
  for (const item of document.querySelectorAll("[data-scenario]")) {
    item.setAttribute("aria-pressed", String(item.dataset.scenario === scenario.id));
  }
  for (const item of document.querySelectorAll("[data-mode]")) {
    item.setAttribute("aria-pressed", String(item.dataset.mode === mode));
  }
}

function drawStages(current) {
  const steps = ["Briefing", "Reconciliation", "Review and repair", "Verification", "Evidence"];
  $("#stages").innerHTML = steps.map((step, i) => "<li class=\"" + (i < current ? "done" : i === current ? "current" : "") + "\"" +
    (i === current ? " aria-current=\"step\"" : "") + "><span class=\"step-number\" aria-hidden=\"true\">" +
    (i < current ? "✓" : i + 1) + "</span><span>" + step + "</span></li>").join("");
}

function renderBrief() {
  drawStages(0);
  guidance.innerHTML = '<div class="brief"><div><h3>' + (mode === "story" ? "The assignment" : "Run setup") + '</h3><p>' +
    escape(mode === "story" ? scenario.brief : scenario.goal) + '</p>' +
    button("run", "Run reconciliation", "primary") +
    '</div><dl class="inputs"><div><dt>Inputs</dt><dd>' + escape(scenario.inputLabel) + '</dd></div><div><dt>Rule set</dt><dd>' +
    escape(scenario.ruleLabel) + '</dd></div><div><dt>Expected output</dt><dd>' + escape(scenario.outputLabel) +
    '</dd></div></dl></div>' +
    detail("Inspect the input snapshots", "inputs", '<div class="snapshot-grid">' +
      factsTable("Legacy snapshot", scenario.legacy) + factsTable("Initial target", scenario.targetRows) +
      factsTable("Approved outcome", scenario.expected) + "</div>");
}

function metrics(results, verdict) {
  const count = results.filter(result => result.pass).length;
  const critical = results.filter(result => !result.pass && result.severity === "critical").length;
  const finance = totals(scenario, run);
  return '<div class="metrics"><div><span>Checks passed</span><strong>' + count + ' / ' + results.length +
    '</strong><progress max="' + results.length + '" value="' + count + '" aria-label="Checks passed"></progress></div>' +
    '<div><span>Blocking exceptions</span><strong>' + critical + '</strong></div>' +
    '<div><span>Cutover gate</span><strong class="' + statusClass(verdict) + '">' + verdict + '</strong></div>' +
    (finance ? '<div><span>Net ledger variance</span><strong>' + money(finance.variance) + '</strong><small>Initial ' +
      money(finance.initial - finance.expected) + '</small></div>' : "") + "</div>";
}

function checkList(results, draftResults) {
  return '<div class="check-list" role="group" aria-label="Reconciliation checks">' + results.map(old => {
    const squashed = draftResults.find(current => current.id === old.id);
    const status = old.pass ? "Passed" : squashed.pass ? "Retest" : old.severity === "critical" ? "Blocking" : "Review";
    const kind = { Passed:"success", Retest:"neutral", Blocking:"danger", Review:"warning" }[status];
    return '<button type="button" data-action="inspect" data-rule="' + escape(old.id) + '" aria-pressed="' +
      String(old.id === selected) + '"><span>' + escape(old.title) + '</span><span class="check-status ' + kind + '">' + status + '</span></button>';
  }).join("") + "</div>";
}

function inspector(result, draftResult) {
  if (!result) return "";
  return '<article class="inspector" aria-labelledby="inspection-title"><div class="inspection-heading"><h3 id="inspection-title">' +
    escape(result.title) + '</h3><span class="evidence-label">' + (result.pass ? "Verified" : "Rule evidence") + '</span></div>' +
    '<p>' + escape(result.evidence) + '</p>' +
    (result.comparedRecords !== null && result.comparedRecords < result.approvedRecords ?
      '<p>Compared ' + result.comparedRecords + ' of ' + result.approvedRecords + ' approved records. Record coverage tracks the missing keys.</p>' : "") +
    '<div class="comparison"><div><h4>Approved</h4>' + compareValues(result.expected, result.field) +
    '</div><div><h4>Observed</h4>' + compareValues(result.actual, result.field) + '</div></div>' +
    (!result.pass && result.repeatedLegacyDefect ? '<p class="finding">Legacy shows the same result. The approved rule establishes the expected behavior.</p>' : "") +
    (!result.pass ? '<div class="correction"><div><h4>Proposed correction</h4><p>' + escape(result.repair) + '</p></div>' +
      (draftResult.pass ? '<span class="check-status neutral">Awaiting retest</span>' :
        '<button type="button" class="button secondary" data-action="approve" data-rule="' + escape(result.id) + '">Approve correction</button>') + "</div>" : "") +
    "</article>";
}

function decisionBlock(verdict, stale) {
  if (run.decision) {
    return '<div class="decision-block"><div><h3>Decision recorded</h3><p><strong class="' + statusClass(run.decision.verdict) + '">' +
      escape(run.decision.verdict) + '</strong> · Simulated approval by ' + escape(run.decision.reviewer) +
      '. ' + escape(run.decision.reason) + '</p></div>' + button("receipt", "Download evidence", "primary") + '</div>';
  }
  if (stale || verdict === "NO-GO") {
    return '<div class="decision-block"><div><h3>' + (stale ? "Verify the corrected snapshot" : "Cutover is blocked") + '</h3><p>' +
      (stale ? "The displayed results are from the previous revision." : "Review the blocking checks before approving cutover.") +
      '</p></div>' + (stale ? button("run", "Verify corrections", "primary") : button("receipt", "Download failing evidence")) + '</div>';
  }
  return '<form id="review-form" class="decision-block"><div><h3>Review the cutover decision</h3><p>Approver in this simulation: ' +
    escape(scenario.reviewer) + '.</p>' + (verdict === "CONDITIONAL" ?
      '<label for="reason">Reason for accepting unresolved review items</label><textarea id="reason" name="reason" required minlength="8" maxlength="350">' +
      escape(reviewReason) + '</textarea>' : "") + '</div><div class="decision-actions"><button type="submit" class="button primary">' +
    (verdict === "CONDITIONAL" ? "Record conditional approval" : "Approve cutover") + '</button>' +
    button("receipt", "Download verification") + '</div></form>';
}

function renderResults() {
  const stale = run.resultRevision !== run.revision;
  const candidate = evaluate(scenario, run.draft);
  const verdict = gate(run.results);
  const stage = run.decision ? 4 : stale ? 2 : verdict === "NO-GO" && !selected ? 1 : verdict === "NO-GO" ? 2 : 3;
  drawStages(stage);
  const focused = run.results.find(result => result.id === selected);
  const current = candidate.find(result => result.id === selected);
  guidance.innerHTML = metrics(run.results, verdict) + '<div class="check-layout">' +
    checkList(run.results, candidate) + inspector(focused, current) + '</div>' + decisionBlock(verdict, stale) +
    detail("Inspect source and target snapshots", "inputs", '<div class="snapshot-grid">' + factsTable("Legacy snapshot", scenario.legacy) +
      factsTable("Current target", run.draft) + factsTable("Approved outcome", scenario.expected) + "</div>") +
    detail("Decision log and recovery", "events", '<p>The initial target is retained as an immutable simulation checkpoint. Restoring it would reproduce the original check results.</p><ol class="event-list">' +
      run.events.map(event => "<li><span>Revision " + event.revision + "</span> " + escape(({ "evaluation.completed":"Checks completed", "correction.approved":"Correction approved", "decision.recorded":"Decision recorded" })[event.type]) +
        (event.ruleId ? " · " + escape(scenario.checks.find(check => check.id === event.ruleId)?.title) : "") +
        (event.gate || event.verdict ? " · " + escape(event.gate || event.verdict) : "") + "</li>").join("") + "</ol>");
}

function rememberPanels() {
  for (const disclosure of guidance.querySelectorAll("details[data-panel]")) {
    if (disclosure.open) snapshotPanels.add(disclosure.dataset.panel);
    else snapshotPanels.delete(disclosure.dataset.panel);
  }
}

function render() {
  $("#verify-prompt").textContent = "Use Signal392 Verify’s replay_lab_receipt on signal392-" + scenario.id +
    "-evidence.json. Explain the simulated gate and how many checks failed.";
  $("#verify-status").textContent = "";
  rememberPanels();
  syncHeader();
  if (run.results) renderResults();
  else renderBrief();
}

function evaluateRun() {
  run = verify(scenario, run);
  selected = run.results.find(result => !result.pass)?.id || run.results[0]?.id;
}

function reset(nextScenario) {
  scenario = nextScenario;
  run = newRun(scenario);
  selected = null;
  reviewReason = "";
  guidance.innerHTML = "";
  snapshotPanels.clear();
  if (mode === "console") evaluateRun();
  render();
}

function focusAction(action, rule) {
  const controls = [...guidance.querySelectorAll("[data-action]")];
  const target = controls.find(item => item.dataset.action === action && (!rule || item.dataset.rule === rule));
  (target || controls[0])?.focus();
}

function reportError(error) {
  let alert = $("#lab-error");
  if (!alert) {
    alert = document.createElement("p");
    alert.id = "lab-error";
    alert.className = "error";
    alert.setAttribute("role", "alert");
    guidance.prepend(alert);
  }
  alert.textContent = error.message || "This operation could not be completed.";
}

async function downloadReceipt(control) {
  control.disabled = true;
  try {
    const receipt = await buildReceipt(scenario, run);
    const url = URL.createObjectURL(new Blob([JSON.stringify(receipt, null, 2)], { type: "application/json" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = "signal392-" + receipt.scenario.id + "-evidence.json";
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    announce("Evidence download started.");
  } finally {
    control.disabled = false;
  }
}

$("#scenario-list").innerHTML = scenarios.map((item, i) =>
  '<button type="button" class="scenario-card" data-scenario="' + item.id + '" aria-pressed="' + String(i === 0) +
  '"><span class="scenario-symbol symbol-' + item.id + '" aria-hidden="true"></span><span><strong>' + escape(item.category) +
  '</strong><small>' + escape(item.summary) + '</small></span></button>').join("");

document.addEventListener("click", async event => {
  const chosen = event.target.closest("[data-scenario]");
  if (chosen) {
    if (chosen.dataset.scenario !== scenario.id) {
      reset(scenarioById(chosen.dataset.scenario));
      announce("Scenario loaded: " + scenario.title);
    }
    return;
  }
  const modeChoice = event.target.closest("[data-mode]");
  if (modeChoice) {
    mode = modeChoice.dataset.mode;
    if (mode === "console" && !run.results) evaluateRun();
    render();
    announce(mode === "story" ? "Story mode selected." : "Console mode selected.");
    return;
  }
  if (event.target.closest("#reset")) {
    reset(scenario);
    announce("Scenario restarted.");
    focusAction("run");
    return;
  }
  const control = event.target.closest("[data-action]");
  if (!control) return;
  try {
    switch (control.dataset.action) {
      case "run": {
        evaluateRun();
        render();
        announce("Verification completed. Cutover gate: " + gate(run.results));
        if (gate(run.results) !== "NO-GO") $("#review-form button[type=submit]")?.focus();
        else focusAction("inspect", selected);
        break;
      }
      case "inspect":
        selected = control.dataset.rule;
        render();
        focusAction("inspect", selected);
        break;
      case "approve": {
        const priorRule = control.dataset.rule;
        run = approveCorrection(scenario, run, priorRule);
        const stillOpen = evaluate(scenario, run.draft).filter(result => !result.pass);
        selected = stillOpen[0]?.id || priorRule;
        render();
        announce("Correction recorded. " + stillOpen.length + " checks still differ from the approved outcome.");
        if (stillOpen.length) focusAction("inspect", selected);
        else focusAction("run");
        break;
      }
      case "receipt":
        await downloadReceipt(control);
        break;
    }
  } catch (error) {
    reportError(error);
  }
});

lab.addEventListener("input", event => {
  if (event.target.id === "reason") reviewReason = event.target.value;
});
lab.addEventListener("submit", event => {
  if (event.target.id !== "review-form") return;
  event.preventDefault();
  try {
    run = recordDecision(scenario, run, reviewReason);
    render();
    announce("Decision recorded: " + run.decision.verdict);
    focusAction("receipt");
  } catch (error) {
    reportError(error);
  }
});

render();

$("#copy-verify").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText($("#verify-prompt").textContent);
    $("#verify-status").textContent = "Copied";
  } catch {
    $("#verify-status").textContent = "Select and copy the prompt above.";
  }
});
