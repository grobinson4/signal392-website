import { config } from "./config.mjs";

const el = (id) => document.getElementById(id);
const status = (message) => { el("status").textContent = message; };
const page = document.body.dataset.frequency;
const hubUrl = new URL("../hub/", location.href);
const loginUrl = new URL("../login/", location.href);
const slugPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function checked(result) {
  if (result.error) throw result.error;
  return result.data;
}

function bindForm(form, action, fail) {
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const button = form.querySelector("button");
    const data = new FormData(form);
    button.disabled = true;
    try { await action(data); }
    catch { fail(); }
    finally { button.disabled = false; }
  });
}

function element(tag, text) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  return node;
}

function renderIssue(issue) {
  const container = el("issue");
  container.replaceChildren(element("h2", issue.title));
  for (const section of issue.sections) {
    if (section.heading) container.append(element("h3", section.heading));
    if (typeof section.text === "string") {
      for (const paragraph of section.text.split(/\n\s*\n/).filter(Boolean)) container.append(element("p", paragraph));
    }
    if (Array.isArray(section.diagram)) {
      const figure = element("figure");
      if (section.caption) figure.append(element("figcaption",section.caption));
      const flow = element("ol"); flow.className = "research-flow";
      for (const stage of section.diagram) if (typeof stage === "string") flow.append(element("li",stage));
      figure.append(flow); container.append(figure);
    }
    if (Array.isArray(section.sources)) {
      const list = element("ul");
      for (const source of section.sources) {
        if (!source || typeof source.url !== "string") continue;
        try {
          const url = new URL(source.url);
          if (!["https:", "http:"].includes(url.protocol)) continue;
          const item=element("li"), link=element("a",String(source.title||url.href));
          link.href=url.href; link.target="_blank"; link.rel="noopener noreferrer";
          item.append(link); if(source.date) item.append(document.createTextNode(" · "+String(source.date))); list.append(item);
        } catch {}
      }
      container.append(list);
    }
    if (Array.isArray(section.steps)) {
      const list = element("ol");
      for (const step of section.steps) list.append(element("li", step));
      container.append(list);
    }
    if (Array.isArray(section.chart) && section.chart.length) {
      const rows = section.chart.filter((row) => typeof row.label === "string" && Number.isFinite(row.value));
      const max = Math.max(1, ...rows.map((row) => Math.abs(row.value)));
      const figure = element("figure");
      const caption = section.caption || "Absolute magnitude with signed values";
      figure.append(element("figcaption", caption));
      const list = element("ul");
      for (const row of rows) {
        const formatted = section.unit === "USD" || !section.unit ? new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(row.value) : new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 }).format(row.value) + " " + String(section.unit);
        const label = row.label + ": " + formatted;
        const item = element("li", label);
        const meter = element("meter");
        meter.min = 0;
        meter.max = max;
        meter.value = Math.abs(row.value);
        meter.setAttribute("aria-label", label + ", absolute magnitude");
        item.append(meter);
        list.append(item);
      }
      figure.append(list);
      container.append(figure);
    }
  }
}

function renderList(id, rows, describe, emptyText) {
  const list = el(id);
  list.replaceChildren();
  if (!rows.length) list.append(element("li", emptyText));
  for (const row of rows) list.append(describe(row));
}

function startRequest(client) {
  const form = el("request-form");
  status("");
  form.hidden = false;
  bindForm(form, async (data) => {
    if (!data.get("website")) {
      checked(await client.rpc("frequency_request", {
        full_name: data.get("name"),
        applicant_email: data.get("email"),
        requested_role: data.get("role"),
        workflow_decision: data.get("decision"),
      }));
    }
    form.hidden = true;
    status("Request received. If approved, Signal392 will email you an invitation.");
  }, () => status("We couldn’t submit your request. Try again or contact Signal392."));
}

function startLogin(client) {
  const login = el("login-form");
  const code = el("code-form");
  const intended = new URL(location.href).searchParams.get("issue");
  if (intended && slugPattern.test(intended)) hubUrl.searchParams.set("issue", intended);
  let email;
  status("");
  login.hidden = false;
  bindForm(login, async (data) => {
    const requestedEmail = String(data.get("email")).trim().toLowerCase();
    const resend = email === requestedEmail;
    checked(await client.auth.signInWithOtp({ email: requestedEmail, options: { shouldCreateUser: true } }));
    email = requestedEmail;
    login.querySelector("button").textContent = "Resend code";
    status(resend ? "A new code was requested. Check your inbox or spam folder and use the latest code." : "Check your inbox or spam folder for the sign-in code.");
    code.hidden = false;
    code.elements.code.focus();
  }, () => status("We couldn’t send a code. Check the email address and try again in a minute."));
  bindForm(code, async (data) => {
    checked(await client.auth.verifyOtp({ email, token: String(data.get("code")).trim(), type: "email" }));
    location.assign(hubUrl);
  }, () => status("That code could not be verified. Try the most recent code or request another."));
}

function showApplications(client, rows) {
  const panel = el("applications");
  panel.replaceChildren();
  if (!rows.length) panel.append(element("p", "No applications yet."));
  for (const row of rows) {
    const card = element("section");
    card.append(element("h3", row.name), element("p", row.email + " · " + row.applicant_role + " · " + row.status), element("p", row.decision));
    const edits = ["pending", "waitlisted"].includes(row.status)
      ? [["Approve", "approved"], ["Waitlist", "waitlisted"]]
      : ["approved", "active"].includes(row.status) ? [["Revoke", "revoked"]] : [];
    for (const [label, nextStatus] of edits) {
      if (nextStatus === row.status) continue;
      const button = element("button", label);
      button.className = "button";
      button.addEventListener("click", async () => {
        if (nextStatus === "revoked" && !confirm("Revoke this member’s Frequency access?")) return;
        for (const control of card.querySelectorAll("button")) control.disabled = true;
        try {
          checked(await client.rpc("frequency_review", { applicant_email: row.email, next_status: nextStatus }));
          await loadApplications(client);
          status(nextStatus === "approved" ? "Approved. Use Send invitation to contact the applicant." : "Application updated.");
        } catch {
          status("The application could not be updated. Refresh and try again.");
          for (const control of card.querySelectorAll("button")) control.disabled = false;
        }
      });
      card.append(button, document.createTextNode(" "));
    }
    if (row.status === "approved") {
      const invite = element("a", "Send invitation");
      const body = "You're invited to Signal392 Frequency. Open " + loginUrl.href +
        " and sign in using this email address. Once verified, you'll be taken to the private hub.";
      invite.href = "mailto:" + encodeURIComponent(row.email) + "?subject=" + encodeURIComponent("Your Signal392 Frequency invitation") + "&body=" + encodeURIComponent(body);
      card.append(invite);
    }
    panel.append(card);
  }
}

async function loadApplications(client) {
  const rows = checked(await client.from("frequency_applications").select("email,name,applicant_role,decision,status").order("created_at", { ascending: false }).limit(100));
  showApplications(client, rows);
}

async function loadMemberHub(client) {
  const [issues, cases, events] = (await Promise.all([
    client.from("frequency_issues").select("slug,title").order("published_at", { ascending: false }),
    client.from("frequency_cases").select("title,body,published").order("created_at", { ascending: false }),
    client.from("frequency_roundtables").select("title,starts_at,details").order("starts_at"),
  ])).map(checked);
  renderList("issues", issues, (row) => {
    const item = element("li");
    const link = element("a", row.title);
    link.href = "?issue=" + encodeURIComponent(row.slug);
    item.append(link);
    return item;
  }, "No issues are available yet.");
  renderList("cases", cases, (row) => element("li", row.title + (row.published ? "" : " (awaiting review)") + "\n" + row.body), "No working cases yet.");
  renderList("events", events, (row) => element("li", row.title + " · " + new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "short", timeZone: "America/New_York" }).format(new Date(row.starts_at)) + " ET\n" + row.details), "No roundtables are scheduled yet.");
  const slug = new URL(location.href).searchParams.get("issue");
  if (slug && slugPattern.test(slug)) {
    const issue = checked(await client.from("frequency_issues").select("title,sections").eq("slug", slug).maybeSingle());
    if (!issue) status("This issue is unavailable.");
    else renderIssue(issue);
  }
  el("hub").hidden = false;
}

async function startHub(client) {
  const slug = new URL(location.href).searchParams.get("issue");
  if (slug && slugPattern.test(slug)) loginUrl.searchParams.set("issue", slug);
  el("hub-login").href = loginUrl;
  const session = checked(await client.auth.getSession()).session;
  if (!session) {
    status("Sign in to open the private hub.");
    el("access-help").hidden = false;
    return;
  }
  el("sign-out").hidden = false;
  el("sign-out").addEventListener("click", async () => {
    const result = await client.auth.signOut();
    if (result.error) status("Sign-out failed. Try again.");
    else location.replace(loginUrl);
  });
  const [membership, admin] = (await Promise.all([
    client.rpc("frequency_activate"), client.rpc("frequency_is_admin"),
  ])).map(checked);
  if (admin) {
    await loadApplications(client);
    el("admin").hidden = false;
  }
  if (membership !== "active") {
    const messages = {
      pending: "Your request is pending review.",
      waitlisted: "Your request is on the waitlist.",
      revoked: "Your membership is inactive. Contact Signal392 for help.",
      missing: "There is no application for this email address.",
      unverified: "We couldn’t verify membership for this account.",
    };
    status(admin ? "Membership administration" : messages[membership] || "This account does not have member access.");
    el("access-help").hidden = admin;
    return;
  }
  status("");
  await loadMemberHub(client);
  bindForm(el("case-form"), async (data) => {
    checked(await client.from("frequency_cases").insert({ title: data.get("title"), body: data.get("body") }));
    el("case-form").reset();
    el("case-status").textContent = "Case submitted for review.";
    await loadMemberHub(client);
  }, () => { el("case-status").textContent = "Couldn’t submit the case. Check your membership and try again."; });
  window.addEventListener("pageshow", (event) => { if (event.persisted) location.reload(); });
}

async function boot() {
  if (!config.url || !config.publishableKey) {
    status("Frequency is preparing for launch. Contact Signal392 for access updates.");
    return;
  }
  const { createClient } = await import("https://esm.sh/@supabase/supabase-js@2.49.4");
  const client = createClient(config.url, config.publishableKey, {
    auth: { detectSessionInUrl: false, storageKey: "signal392-frequency-auth" },
  });
  if (page === "request") startRequest(client);
  if (page === "login") startLogin(client);
  if (page === "hub") await startHub(client);
}

boot().catch(() => status("Frequency is temporarily unavailable. Try again or contact Signal392."));
