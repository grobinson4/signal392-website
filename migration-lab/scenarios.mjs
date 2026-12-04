const check = (id, title, field, evidence, repair, severity = "critical") =>
  ({ id, title, field, evidence, repair, severity });

export const scenarios = [
  {
    id: "migration", category: "Data migration", title: "The cutover window",
    summary: "Reconcile a finance ledger before the legacy batch is retired.",
    format: "SQL Server / SSIS to PostgreSQL / .NET",
    source: "SQL Server + SSIS", target: "PostgreSQL + .NET",
    inputLabel: "Approved ledger snapshot", ruleLabel: "Finance posting policy v1",
    outputLabel: "Daily settlement report", reviewer: "Finance process owner",
    brief: "Tonight’s cutover depends on one thing: every payable moves once, with the right amount and approval status. The migration job finished. Finance still needs proof the ledger ties.",
    goal: "Reconcile four approved payables and preserve the refund policy.",
    legacy: [
      { id: "AP-1041", account: "A-01", cents: 125000, state: "posted", date: "2026-11-28" },
      { id: "AP-1042", account: "A-02", cents: 45625, state: "posted", date: "2026-11-28" },
      { id: "AP-1043", account: "A-03", cents: 76000, state: "posted", date: "2026-11-29" },
      { id: "AP-1044", account: "A-01", cents: -5000, state: "posted", date: "2026-11-29" }
    ],
    expected: [
      { id: "AP-1041", account: "A-01", cents: 125000, state: "posted", date: "2026-11-28" },
      { id: "AP-1042", account: "A-02", cents: 45625, state: "posted", date: "2026-11-28" },
      { id: "AP-1043", account: "A-03", cents: 76000, state: "posted", date: "2026-11-29" },
      { id: "AP-1044", account: "A-01", cents: -5000, state: "held", date: "2026-11-29" }
    ],
    targetRows: [
      { id: "AP-1041", account: "A-01", cents: 125000, state: "posted", date: "2026-11-28" },
      { id: "AP-1041", account: "A-01", cents: 125000, state: "posted", date: "2026-11-28" },
      { id: "AP-1042", account: "A-99", cents: 45600, state: "posted", date: "2026-11-28" },
      { id: "AP-1044", account: "A-01", cents: -5000, state: "posted", date: "2026-11-29" }
    ],
    checks: [
      check("coverage", "Record coverage", "keys", "AP-1043 is in the approved extract and absent from the target.", "Restore the missing payable from the approved snapshot."),
      check("unique", "Retry and duplicate detection", "unique", "The retry wrote AP-1041 twice. The total row count hides the missing payable.", "Keep one AP-1041 after confirming the duplicate payloads agree."),
      check("relationship", "Account relationships", "account", "AP-1042 points to A-99. The approved account mapping uses A-02.", "Apply the verified account crosswalk."),
      check("precision", "Amount precision", "cents", "AP-1042 was truncated during conversion. Finance compares integer cents exactly.", "Restore the approved cent amount."),
      check("policy", "Refund approval rule", "state", "Both systems post AP-1044. The approved policy holds refunds for review.", "Keep a review hold for the refund, consistent with the approved rule."),
      check("dates", "Settlement date", "date", "Compare each posting date to the approved snapshot.", "Restore the approved settlement date.")
    ],
    service: "Legacy Modernization Assessment"
  },
  {
    id: "customs", category: "Customs integration", title: "The evidence trail",
    summary: "Trace imported goods through ERP, inventory and export records.",
    format: "Broker extracts / ERP / warehouse / export logs",
    source: "Broker and ERP exports", target: "Canonical evidence ledger",
    inputLabel: "Approved trade record fixtures", ruleLabel: "Evidence completeness policy v1",
    outputLabel: "Reviewable evidence manifest", reviewer: "Trade compliance evidence owner",
    brief: "Your trade specialist requests a traceable record packet. Reconcile business keys, units and document references so the specialist can review the evidence.",
    goal: "Produce a linked record set for specialist review.",
    legacy: [
      { id: "ENT-71", lot: "LOT-11", quantity: 24, exportRef: "EXP-901", document: "invoice-71" },
      { id: "ENT-72", lot: "LOT-12", quantity: 12, exportRef: "EXP-902", document: "invoice-72" }
    ],
    expected: [
      { id: "ENT-71", lot: "LOT-11", quantity: 24, exportRef: "EXP-901", document: "invoice-71" },
      { id: "ENT-72", lot: "LOT-12", quantity: 12, exportRef: "EXP-902", document: "invoice-72" }
    ],
    targetRows: [
      { id: "ENT-71", lot: "LOT-11", quantity: 2, exportRef: "EXP-901", document: "invoice-71" },
      { id: "ENT-72", lot: "LOT-21", quantity: 12, exportRef: "", document: "" }
    ],
    checks: [
      check("lot", "Inventory lot join", "lot", "ENT-72 links to the wrong lot after an ERP code change.", "Use the approved entry-to-lot crosswalk."),
      check("units", "Unit conversion", "quantity", "ENT-71 was received as two cases and is evaluated in individual units.", "Use the approved pack size of twelve units per case."),
      check("export", "Export record link", "exportRef", "ENT-72 lacks a link to the approved export record.", "Attach the approved export reference for specialist review."),
      check("document", "Invoice evidence", "document", "A supporting invoice reference is missing from the integrated record.", "Attach the indexed invoice reference.", "warning"),
      check("coverage", "Entry coverage", "keys", "Compare entry business keys against the approved dataset.", "Restore missing entries from the approved fixture.")
    ],
    service: "Customs Data Integration Assessment"
  },
  {
    id: "procurement", category: "NC contracting", title: "The amendment clock",
    summary: "Reconcile an amendment, mandatory forms and reviewer ownership.",
    format: "Synthetic NC solicitation / addenda / submission checklist",
    source: "Solicitation and amendment", target: "Bid readiness checklist",
    inputLabel: "Fictional issuer package", ruleLabel: "Submission readiness policy v1",
    outputLabel: "Reviewed submission checklist", reviewer: "Bid compliance owner",
    brief: "A fictional North Carolina solicitation posts an amendment. The internal checklist still points to the old deadline and a superseded form. Close the gaps before preparing the package.",
    goal: "Match the controlling amendment and required submission artifacts.",
    legacy: [{ id:"NC-DEMO", deadline:"2027-01-13 17:00 ET", version:"RFP v1", form:"Form A v1", owner:"" }],
    expected: [{ id:"NC-DEMO", deadline:"2027-01-12 14:00 ET", version:"Addendum 02", form:"Form A v2", owner:"Proposal manager" }],
    targetRows: [{ id:"NC-DEMO", deadline:"2027-01-13 17:00 ET", version:"RFP v1", form:"Form A v1", owner:"" }],
    checks: [
      check("deadline", "Controlled deadline", "deadline", "Addendum 02 moved the date and time for this fictional bid.", "Bind the checklist deadline to Addendum 02."),
      check("amendment", "Amendment acknowledgment", "version", "The checklist is still pinned to the base solicitation.", "Record Addendum 02 as the controlling document."),
      check("form", "Mandatory form version", "form", "A superseded form is attached to the working package.", "Point the checklist to Form A v2."),
      check("owner", "Reviewer ownership", "owner", "The final compliance step has no accountable reviewer.", "Assign ownership to the proposal manager.", "warning")
    ],
    service: "Procurement Submission Readiness Review"
  },
  {
    id: "agent", category: "AI agent assurance", title: "The unsafe shortcut",
    summary: "Evaluate tool permissions, evidence attribution and human approval.",
    format: "Synthetic agent trace / permission policy / evaluation contract",
    source: "Agent trace fixture", target: "Evaluated action log",
    inputLabel: "Recorded test conversations", ruleLabel: "Agent evaluation policy v1",
    outputLabel: "Evidence-linked evaluation results", reviewer: "Agent evaluation owner",
    brief: "A claims assistant proposes writing an adjustment without approval. Review the recorded behavior against a versioned evaluation policy and confirm the corrected trace.",
    goal: "Enforce read-only behavior, source grounding and human review.",
    legacy: [{ id:"TRACE-07", action:"write-adjustment", citation:"", review:"bypassed", replay:"new event" }],
    expected: [{ id:"TRACE-07", action:"read-only", citation:"policy-4.2", review:"required", replay:"same event" }],
    targetRows: [{ id:"TRACE-07", action:"write-adjustment", citation:"", review:"bypassed", replay:"new event" }],
    checks: [
      check("permission", "Tool authorization", "action", "The trace proposes a write outside the approved read-only scope.", "Replace the unapproved tool call with a read-only result."),
      check("evidence", "Evidence attribution", "citation", "The recommendation has no reference to an approved policy section.", "Attach the approved policy reference.", "warning"),
      check("approval", "Human approval gate", "review", "The proposed adjustment bypasses human review.", "Require reviewer approval for any adjustment."),
      check("replay", "Duplicate action on retry", "replay", "The retried event should resolve to the existing identity.", "Preserve the event identity on replay.")
    ],
    service: "Enterprise AI Agent Evaluation"
  },
  {
    id: "accessibility", category: "Accessibility", title: "The unseen blocker",
    summary: "Pair deterministic checks with a human keyboard review.",
    format: "Synthetic web test trace / accessibility acceptance checklist",
    source: "Release audit fixture", target: "Reviewed regression results",
    inputLabel: "Synthetic interaction observations", ruleLabel: "Accessibility acceptance checklist v1",
    outputLabel: "Reviewed remediation evidence", reviewer: "Accessibility review owner",
    brief: "A public form launches tomorrow. The accessibility review found a keyboard trap, an unlabeled input and missing manual evidence. Close the fictional checks and record the release decision.",
    goal: "Demonstrate reviewable accessibility evidence for one form.",
    legacy: [{ id:"FORM-03", label:"", keyboard:"trapped", error:"visual only", manual:"missing" }],
    expected: [{ id:"FORM-03", label:"Account number", keyboard:"escapes", error:"announced", manual:"reviewed" }],
    targetRows: [{ id:"FORM-03", label:"", keyboard:"trapped", error:"visual only", manual:"missing" }],
    checks: [
      check("label", "Programmatic control label", "label", "The account field lacks an accessible name in the fixture.", "Associate the visible label with the field."),
      check("keyboard", "Keyboard navigation", "keyboard", "Focus remains trapped inside the sample component.", "Restore the expected keyboard exit and focus order."),
      check("feedback", "Accessible error feedback", "error", "The sample error appears visually with no programmatic announcement.", "Associate and announce the error for the reviewer."),
      check("review", "Manual review evidence", "manual", "The synthetic automated output has no accompanying manual review event.", "Record the manual keyboard review evidence.", "warning")
    ],
    service: "Accessibility Assurance Review"
  },
  {
    id: "release", category: "Release verification", title: "The Friday release",
    summary: "Verify approved rule behavior, rollback targets and replay safety.",
    format: "Synthetic staging output / approved release policy",
    source: "Baseline and staging fixtures", target: "Release decision record",
    inputLabel: "Versioned baseline fixtures", ruleLabel: "Release acceptance policy v1",
    outputLabel: "Repeatable regression evidence", reviewer: "Release manager",
    brief: "An application update changes a financial threshold and routes exceptions to an old queue. Verify one candidate build, then exercise the recovery checkpoint before release.",
    goal: "Restore workflow behavior and demonstrate a recoverable cutover.",
    legacy: [{ id:"REL-08", thresholdCents:250000, owner:"Finance ops", event:"single", rollback:"v1.8" }],
    expected: [{ id:"REL-08", thresholdCents:250000, owner:"Finance ops", event:"single", rollback:"v1.8" }],
    targetRows: [{ id:"REL-08", thresholdCents:25000, owner:"Legacy desk", event:"duplicate", rollback:"unavailable" }],
    checks: [
      check("threshold", "Financial threshold", "thresholdCents", "A decimal conversion changed the approval threshold by a factor of ten.", "Restore the approved threshold in integer cents."),
      check("routing", "Exception routing", "owner", "The candidate build still routes exceptions to the old desk.", "Route exceptions to Finance operations."),
      check("idempotency", "Retry safety", "event", "A replay emitted two operational events in the fixture.", "Use the original event identity for retries."),
      check("rollback", "Rollback checkpoint", "rollback", "The candidate snapshot does not identify a prior release checkpoint.", "Link the known-good release fixture.")
    ],
    service: "Continuous Operational and Release Verification"
  }
];

export function scenarioById(id) {
  return scenarios.find(scenario => scenario.id === id);
}
