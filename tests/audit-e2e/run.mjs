// E2E + smoke against a throwaway server started by tests/e2e/start-e2e-server.ts.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
const root = path.resolve(import.meta.dirname, "../..");
const postgres = createRequire(path.join(root, "packages/db/package.json"))("postgres");
const BASE = process.env.BASE_URL;
const config = JSON.parse(fs.readFileSync(process.env.PAPERCLIP_CONFIG, "utf8"));
const sql = postgres(config.database.connectionString, { max: 3, onnotice: () => {} });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const api = async (method, url, body) => {
  const res = await fetch(`${BASE}${url}`, { method, headers: { "content-type": "application/json", origin: BASE },
    body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${url} -> ${res.status} ${text.slice(0, 400)}`);
  return text.startsWith("{") || text.startsWith("[") ? JSON.parse(text) : text;
};
let failures = 0;
const check = (kind, name, ok, extra = {}) => { if (!ok && kind !== "defect") failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"} [${kind}] ${name} ${JSON.stringify(extra)}`); };
const until = async (fn, ms = 45_000) => { const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) return null; await sleep(500); } };
// A real database failure, injected with a trigger. `once` fails only the first matching statement.
async function fault(name, table, event, when, once) {
  await sql.unsafe(`create sequence if not exists ${name}_seq`);
  await sql.unsafe(`create or replace function ${name}_fn() returns trigger language plpgsql as $$ begin
    if (${when}) then if nextval('${name}_seq') = 1 or ${once ? "false" : "true"} then raise exception 'injected ${name}'; end if; end if;
    return new; end $$`);
  await sql.unsafe(`create trigger ${name} before ${event} on ${table} for each row execute function ${name}_fn()`);
  return async () => { await sql.unsafe(`drop trigger ${name} on ${table}`); };
}

const health = await api("GET", "/api/health");
check("smoke", "health is ok", health.status === "ok", { status: health.status });
const page = await api("GET", "/");
check("smoke", "UI index is served", typeof page === "string" && /<div id="root"/.test(page));
const company = await api("POST", "/api/companies", { name: "Audit E2E" });
const agentBody = (name) => ({ name, role: "engineer", adapterType: "claude_local", runner: "legacy",
  adapterConfig: { command: "claude", cwd: root, engine: "cli" },
  runtimeConfig: { heartbeat: { enabled: false, wakeOnDemand: true, maxConcurrentRuns: 1 } } });
const newAgent = async (name) => { const a = await api("POST", `/api/companies/${company.id}/agents`, agentBody(name));
  await until(async () => (await api("GET", `/api/agents/${a.id}`)).status === "idle", 60_000);
  const got = await api("GET", `/api/agents/${a.id}`); check("control", `agent ${name} is ready on the direct adapter`, got.status === "idle" && got.adapterType === "claude_local", { status: got.status, adapter: got.adapterType });
  return a; };
const newIssue = (agentId, title) => api("POST", `/api/companies/${company.id}/issues`,
  { title, assigneeAgentId: agentId, status: "todo" });
const answers = (issueId) => sql`select body from issue_comments where issue_id = ${issueId} and author_type = 'agent' and body like 'E2E-ANSWER%'`;
const runsFor = (issueId) => sql`select status, context_snapshot->>'wakeReason' as reason, error from heartbeat_runs
  where context_snapshot->>'issueId' = ${issueId} order by created_at`;

// Smoke + F1
const a1 = await newAgent("f1");
const ok = await newIssue(a1.id, "control [close]");
check("control", "F1: answer reaches a closed task", !!(await until(async () => (await answers(ok.id)).length)),
  { runs: await runsFor(ok.id) });
let drop = await fault("audit_f1", "issue_comments", "insert", "new.author_type = 'agent' and new.body like '%E2E-ANSWER for lost%'", true);
const lost = await newIssue(a1.id, "lost [close]");
await until(async () => (await runsFor(lost.id)).some((r) => r.status === "succeeded"));
await sleep(20_000);
check("defect", "F1: answer survives one publication failure", (await answers(lost.id)).length === 1,
  { answers: (await answers(lost.id)).length, issue: (await sql`select status from issues where id = ${lost.id}`)[0].status, runs: await runsFor(lost.id) });
await drop();

// F3: one run cannot be claimed because of a database error, the next one waits behind it.
const a3 = await newAgent("f3");
await api("POST", `/api/agents/${a3.id}/pause`);
drop = await fault("audit_f3", "heartbeat_runs", "update",
  `old.status = 'queued' and new.status = 'running' and old.context_snapshot->>'issueId' in (select id::text from issues where title = 'poisoned [close]')`, false);
await api("POST", `/api/agents/${a3.id}/resume`);
const poisoned = await newIssue(a3.id, "poisoned [close]");
await until(async () => (await runsFor(poisoned.id)).length, 20_000);
const healthy = await newIssue(a3.id, "healthy [close]");
const served = await until(async () => (await answers(healthy.id)).length, 45_000);
check("defect", "F3: the run behind a failing claim executes", !!served,
  { poisoned: await runsFor(poisoned.id), healthy: await runsFor(healthy.id) });
await drop();
check("control", "F3: both runs execute once the fault is gone",
  !!(await until(async () => (await answers(healthy.id)).length && (await answers(poisoned.id)).length, 60_000)));

// F3 with a backlog: both runs are already queued when the scheduler's queue pass meets the broken one.
const a5 = await newAgent("f3b");
const inTitles = (t) => `old.status = 'queued' and new.status = 'running' and old.context_snapshot->>'issueId' in (select id::text from issues where title in (${t}))`;
drop = await fault("audit_f3b", "heartbeat_runs", "update", inTitles("'b-poisoned [close]', 'b-healthy [close]'"), false);
const bp = await newIssue(a5.id, "b-poisoned [close]");
await until(async () => (await runsFor(bp.id)).length, 20_000);
const bh = await newIssue(a5.id, "b-healthy [close]");
await until(async () => (await runsFor(bh.id)).length, 20_000);
await sleep(3_000);
const before = [...await runsFor(bp.id), ...await runsFor(bh.id)].map((r) => r.status);
await sql.unsafe(`create or replace function audit_f3b_fn() returns trigger language plpgsql as $$ begin
  if (${inTitles("'b-poisoned [close]'").replaceAll("old.", "old.")}) then raise exception 'injected audit_f3b'; end if; return new; end $$`);
const drained = await until(async () => (await answers(bh.id)).length, 90_000);
check("defect", "F3: a queued backlog behind a failing claim is drained by the scheduler", !!drained,
  { before, poisoned: await runsFor(bp.id), healthy: await runsFor(bh.id) });
await drop();

// F4: a real every-minute schedule, so the scheduler learns the deadline through the API.
const a4 = await newAgent("f4");
const project = await api("POST", `/api/companies/${company.id}/projects`, { name: "Routines" });
async function everyMinute(title) {
  const routine = await api("POST", `/api/companies/${company.id}/routines`, { title, projectId: project.id,
    assigneeAgentId: a4.id, concurrencyPolicy: "always_enqueue", catchUpPolicy: "skip_missed" });
  const created = await api("POST", `/api/routines/${routine.id}/triggers`,
    { kind: "schedule", cronExpression: "* * * * *", timezone: "UTC" });
  return { routine, trigger: created.trigger ?? created };
}
const runsOf = (id) => sql`select status, failure_reason from routine_runs where routine_id = ${id}`;
const state = async (id) => (await sql`select next_run_at from routine_triggers where id = ${id}`)[0].next_run_at;
const good = await everyMinute("routine control [close]");
check("control", "F4: the scheduler fires a due routine", !!(await until(async () => (await runsOf(good.routine.id)).length, 100_000)),
  { runs: await runsOf(good.routine.id) });
await api("PATCH", `/api/routines/${good.routine.id}`, { status: "paused" });
drop = await fault("audit_f4", "routine_runs", "insert", "true", true);
const unlucky = await everyMinute("routine unlucky [close]");
const firstDue = new Date(unlucky.trigger.nextRunAt);
const advanced = await until(async () => new Date(await state(unlucky.trigger.id)) > firstDue, 100_000);
await sleep(5_000);
const records = (await runsOf(unlucky.routine.id)).length;
check("defect", "F4: a failed firing is retried or recorded", records > 0,
  { scheduleAdvanced: !!advanced, firstDue, nextRunAt: await state(unlucky.trigger.id), records });
await drop();

check("smoke", "server still healthy afterwards", (await api("GET", "/api/health")).status === "ok");
await sql.end();
console.log(`control/smoke failures: ${failures}`);
process.exit(failures ? 1 : 0);
