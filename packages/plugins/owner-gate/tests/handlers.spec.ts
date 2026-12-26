import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { createGateHandlers, type GateCtx, type GateApiRequestInput } from "../src/handlers.js";
import { sha256Hex } from "../src/logic/auth.js";
import { GATE_LINE } from "../src/logic/task.js";
import manifest from "../src/manifest.js";

const COMPANY = "company-1";
const ISSUE = "issue-1";
const OBSERVER = "observer-agent-1";
const EXECUTOR = "executor-agent-1";
// Fixture credential for tests only (not a real deployment token).
const FIXTURE_TOKEN = "fixture-stage-token-for-tests";

interface FakeDoc {
  body: string;
  updatedAt: string;
}

function makeFakeCtx(options?: {
  stageTokenSha256?: string | null;
  /** Per-company threshold overrides (TASK-012 P3), keyed by GateThresholds field. */
  thresholdsByCompany?: Record<string, Partial<Record<string, number>>>;
}) {
  const state = new Map<string, unknown>();
  const docs = new Map<string, FakeDoc>();
  const issues = new Map<string, { id: string; companyId: string; status: string; updatedAt?: string }>();
  let issueGetCount = 0;
  const comments: Array<{ issueId: string; body: string; companyId: string }> = [];
  let dbRows: Array<Record<string, unknown>> = [];

  const key = (s: { scopeKind: string; scopeId?: string; stateKey: string }) =>
    `${s.scopeKind}:${s.scopeId ?? ""}:${s.stateKey}`;

  const ctx = {
    state: {
      async get(input: { scopeKind: string; scopeId?: string; stateKey: string }) {
        return state.get(key(input)) ?? null;
      },
      async set(input: { scopeKind: string; scopeId?: string; stateKey: string }, value: unknown) {
        state.set(key(input), value);
      },
      async delete(input: { scopeKind: string; scopeId?: string; stateKey: string }) {
        state.delete(key(input));
      },
    },
    config: {
      async get(companyId?: string) {
        const t = companyId ? options?.thresholdsByCompany?.[companyId] : undefined;
        return {
          observerAgentIds: [OBSERVER],
          stageTokenSha256:
            options && "stageTokenSha256" in options ? options.stageTokenSha256 : sha256Hex(FIXTURE_TOKEN),
          ...(t?.started != null ? { thresholdStartedMin: t.started } : {}),
          ...(t?.executed != null ? { thresholdExecutedMin: t.executed } : {}),
          ...(t?.recorded != null ? { thresholdRecordedMin: t.recorded } : {}),
          ...(t?.report_read != null ? { thresholdReportReadMin: t.report_read } : {}),
          ...(t?.decided != null ? { thresholdDecidedMin: t.decided } : {}),
          ...(t?.closed != null ? { thresholdClosedMin: t.closed } : {}),
        };
      },
    },
    logger: {
      info() {},
      warn() {},
      error() {},
      debug() {},
    },
    issues: {
      async get(issueId: string) {
        issueGetCount++;
        return issues.get(issueId) ?? null;
      },
      async list(input: { companyId: string }) {
        return [...issues.values()].filter((i) => i.companyId === input.companyId);
      },
      async createComment(issueId: string, body: string, companyId: string) {
        comments.push({ issueId, body, companyId });
        return { id: `comment-${comments.length}` };
      },
      documents: {
        async get(issueId: string, docKey: string) {
          const doc = docs.get(`${issueId}:${docKey}`);
          if (!doc) return null;
          return {
            id: `doc-${docKey}`,
            companyId: COMPANY,
            issueId,
            key: docKey,
            body: doc.body,
            updatedAt: new Date(doc.updatedAt),
          };
        },
      },
    },
    db: {
      namespace: "plugin_owner_gate_test",
      async query() {
        return dbRows;
      },
      async execute() {
        return { rowCount: 0 };
      },
    },
  };

  return {
    ctx: ctx as unknown as GateCtx,
    state,
    docs,
    issues,
    comments,
    setDbRows(rows: Array<Record<string, unknown>>) {
      dbRows = rows;
    },
    putIssue(status = "in_progress", updatedAt?: string) {
      issues.set(ISSUE, { id: ISSUE, companyId: COMPANY, status, updatedAt });
    },
    putIssueFor(issueId: string, companyId: string, status = "in_progress", updatedAt?: string) {
      issues.set(issueId, { id: issueId, companyId, status, updatedAt });
    },
    trapsFor(issueId: string): Array<{ kind: string; at: string; eventAt?: string; detail: string }> {
      const value = state.get(`issue:${issueId}:gate.traps`);
      return Array.isArray(value)
        ? (value as Array<{ kind: string; at: string; eventAt?: string; detail: string }>)
        : [];
    },
    stagesFor(issueId: string): Record<string, unknown> {
      const value = state.get(`issue:${issueId}:gate.stages`);
      return (value as Record<string, unknown>) ?? {};
    },
    issueGetCount() {
      return issueGetCount;
    },
    putTask(body: string) {
      docs.set(`${ISSUE}:task`, { body, updatedAt: "2026-12-20T09:00:00.000Z" });
    },
    putReport(body: string, updatedAt: string) {
      docs.set(`${ISSUE}:report`, { body, updatedAt });
    },
    traps(): Array<{ kind: string; at: string; eventAt?: string; detail: string; runId?: string }> {
      const value = state.get(`issue:${ISSUE}:gate.traps`);
      return Array.isArray(value)
        ? (value as Array<{ kind: string; at: string; eventAt?: string; detail: string; runId?: string }>)
        : [];
    },
    stages(): Record<string, unknown> {
      const value = state.get(`issue:${ISSUE}:gate.stages`);
      return (value as Record<string, unknown>) ?? {};
    },
  };
}

function event(eventType: string, occurredAt: string, payload: Record<string, unknown>, entityId: string = ISSUE) {
  return {
    eventId: `evt-${eventType}-${occurredAt}`,
    eventType: eventType as never,
    occurredAt,
    entityId,
    entityType: "issue",
    companyId: COMPANY,
    payload,
  } as Parameters<ReturnType<typeof createGateHandlers>["handleEvent"]>[0];
}

function stageRequest(overrides: Partial<GateApiRequestInput>): GateApiRequestInput {
  return {
    routeKey: "stage",
    method: "POST",
    path: "/gate/stage",
    params: {},
    query: {},
    body: { issueId: ISSUE, companyId: COMPANY, stage: "report_read", by: "controller" },
    actor: { actorType: "agent", actorId: EXECUTOR, agentId: EXECUTOR },
    companyId: COMPANY,
    headers: {},
    ...overrides,
  };
}

const VALID_REPORT = `---\ncompletion: 100\nstatus_after: done\nblockers: []\nopen_questions: []\nescalate: none\nevidence: [x]\n---\nDone.\n`;

describe("run-end traps (SPEC-001 §3.4)", () => {
  it("run finished without report update -> no_report", async () => {
    const fake = makeFakeCtx();
    fake.putIssue();
    const handlers = createGateHandlers(fake.ctx);

    await handlers.handleEvent(
      event("agent.run.started", "2026-12-20T10:00:00.000Z", { runId: "run-1", issueId: ISSUE, agentId: EXECUTOR }),
    );
    await handlers.handleEvent(
      event("agent.run.finished", "2026-12-20T10:30:00.000Z", {
        runId: "run-1",
        issueId: ISSUE,
        agentId: EXECUTOR,
        status: "succeeded",
        startedAt: "2026-12-20T10:00:00.000Z",
      }),
    );

    expect(fake.traps().map((t) => t.kind)).toContain("no_report");
    expect(fake.stages().executed).toBeTruthy();
  });

  it("report written but issue stays in_progress -> report_without_disposition", async () => {
    const fake = makeFakeCtx();
    fake.putIssue("in_progress");
    fake.putReport(VALID_REPORT, "2026-12-20T10:20:00.000Z");
    const handlers = createGateHandlers(fake.ctx);

    await handlers.handleEvent(
      event("agent.run.started", "2026-12-20T10:00:00.000Z", { runId: "run-2", issueId: ISSUE, agentId: EXECUTOR }),
    );
    await handlers.handleEvent(
      event("agent.run.finished", "2026-12-20T10:30:00.000Z", {
        runId: "run-2",
        issueId: ISSUE,
        agentId: EXECUTOR,
        status: "succeeded",
        startedAt: "2026-12-20T10:00:00.000Z",
      }),
    );

    expect(fake.traps().map((t) => t.kind)).toContain("report_without_disposition");
    expect(fake.traps().map((t) => t.kind)).not.toContain("no_report");
  });

  it("invalid report at run end -> report_contract trap", async () => {
    const fake = makeFakeCtx();
    fake.putIssue("in_review");
    fake.putReport(
      "---\ncompletion: 95\nstatus_after: done\nblockers: []\nopen_questions: []\nescalate: none\nevidence: []\n---\nBad.\n",
      "2026-12-20T10:20:00.000Z",
    );
    const handlers = createGateHandlers(fake.ctx);

    await handlers.handleEvent(
      event("agent.run.started", "2026-12-20T10:00:00.000Z", { runId: "run-3", issueId: ISSUE, agentId: EXECUTOR }),
    );
    await handlers.handleEvent(
      event("agent.run.finished", "2026-12-20T10:30:00.000Z", {
        runId: "run-3",
        issueId: ISSUE,
        agentId: EXECUTOR,
        status: "succeeded",
        startedAt: "2026-12-20T10:00:00.000Z",
      }),
    );

    expect(fake.traps().map((t) => t.kind)).toContain("report_contract");
  });

  it("checked_out with empty task doc -> handoff_empty; without GATE line -> no_gate_line", async () => {
    const fake = makeFakeCtx();
    fake.putIssue();
    const handlers = createGateHandlers(fake.ctx);

    await handlers.handleEvent(
      event("issue.checked_out", "2026-12-20T10:00:00.000Z", { runId: "run-4" }),
    );
    expect(fake.traps().map((t) => t.kind)).toContain("handoff_empty");

    fake.putTask("no gate line here\nthresholdMin: 60\n");
    await handlers.handleEvent(
      event("issue.checked_out", "2026-12-20T10:05:00.000Z", { runId: "run-5" }),
    );
    expect(fake.traps().map((t) => t.kind)).toContain("no_gate_line");
    expect(fake.traps().map((t) => t.kind)).not.toContain("handoff_mismatch");
  });
});

describe("stage route authorization (SPEC-001 §3.5, D-08)", () => {
  it("executor agent outside observerAgentIds -> 403 + stage_auth_denied", async () => {
    const fake = makeFakeCtx();
    fake.putIssue();
    const handlers = createGateHandlers(fake.ctx);

    const res = await handlers.handleApiRequest(stageRequest({}));
    expect(res.status).toBe(403);
    expect(fake.traps().map((t) => t.kind)).toContain("stage_auth_denied");
    expect(fake.stages().report_read).toBeUndefined();
  });

  it("bad stage token -> 403 (negative control for token check)", async () => {
    const fake = makeFakeCtx();
    fake.putIssue();
    const handlers = createGateHandlers(fake.ctx);

    const res = await handlers.handleApiRequest(
      stageRequest({ headers: { "x-gate-stage-token": "definitely-wrong" } }),
    );
    expect(res.status).toBe(403);
    expect(fake.stages().report_read).toBeUndefined();
  });

  it("empty stageTokenSha256 + any presented token -> 403 (F2)", async () => {
    const fake = makeFakeCtx({ stageTokenSha256: null });
    fake.putIssue();
    const handlers = createGateHandlers(fake.ctx);

    const res = await handlers.handleApiRequest(
      stageRequest({ headers: { "x-gate-stage-token": FIXTURE_TOKEN } }),
    );
    expect(res.status).toBe(403);
    expect(fake.stages().report_read).toBeUndefined();
  });

  it("repeated stage_auth_denied from same actor dedups to one trap (F3)", async () => {
    const fake = makeFakeCtx();
    fake.putIssue();
    const handlers = createGateHandlers(fake.ctx);

    await handlers.handleApiRequest(stageRequest({}));
    await handlers.handleApiRequest(stageRequest({}));
    await handlers.handleApiRequest(stageRequest({}));

    expect(fake.traps().filter((t) => t.kind === "stage_auth_denied")).toHaveLength(1);
  });

  it("observer agent -> 200 and stage recorded", async () => {
    const fake = makeFakeCtx();
    fake.putIssue();
    const handlers = createGateHandlers(fake.ctx);

    const res = await handlers.handleApiRequest(
      stageRequest({ actor: { actorType: "agent", actorId: OBSERVER, agentId: OBSERVER } }),
    );
    expect(res.status).toBe(200);
    expect(fake.stages().report_read).toBeTruthy();
  });

  it("correct stage token from non-observer agent -> 200", async () => {
    const fake = makeFakeCtx();
    fake.putIssue();
    const handlers = createGateHandlers(fake.ctx);

    const res = await handlers.handleApiRequest(
      stageRequest({ headers: { "x-gate-stage-token": FIXTURE_TOKEN } }),
    );
    expect(res.status).toBe(200);
    expect(fake.stages().report_read).toBeTruthy();
  });

  it("missing companyId on stage route -> 400", async () => {
    const fake = makeFakeCtx();
    fake.putIssue();
    const handlers = createGateHandlers(fake.ctx);

    const res = await handlers.handleApiRequest(
      stageRequest({
        companyId: "",
        body: { issueId: ISSUE, stage: "report_read", by: "controller" },
        actor: { actorType: "agent", actorId: OBSERVER, agentId: OBSERVER },
      }),
    );
    expect(res.status).toBe(400);
  });
});

describe("manifest route declarations (SPEC-001 §3.5)", () => {
  it("all routes: auth agent, checkoutPolicy none, companyResolution present", () => {
    const routes = manifest.apiRoutes ?? [];
    expect(routes.map((r) => r.routeKey).sort()).toEqual(["overdue", "stage", "task-hash", "traps"]);
    for (const route of routes) {
      expect(route.auth).toBe("agent");
      expect(route.checkoutPolicy).toBe("none");
      expect(route.companyResolution).toBeTruthy();
    }
    const stage = routes.find((r) => r.routeKey === "stage");
    expect(stage?.companyResolution).toEqual({ from: "body", key: "companyId" });
    const overdueRoute = routes.find((r) => r.routeKey === "overdue");
    expect(overdueRoute?.companyResolution).toEqual({ from: "query", key: "companyId" });
  });

  it("capabilities include SPEC-001 §3.6 minimum and exclude forbidden ones", () => {
    const required = [
      "issues.read",
      "issue.documents.read",
      "issue.comments.create",
      "events.subscribe",
      "plugin.state.read",
      "plugin.state.write",
      "api.routes.register",
      "jobs.schedule",
      "database.namespace.read",
    ];
    for (const cap of required) expect(manifest.capabilities).toContain(cap);
    expect(manifest.capabilities).not.toContain("issues.update");
    expect(manifest.capabilities).not.toContain("http.outbound");
    expect(manifest.database?.coreReadTables).toContain("heartbeat_runs");
    expect(manifest.jobs?.some((j) => j.jobKey === "gate-reconcile")).toBe(true);
  });

  it("fixture token hash helper is stable", () => {
    expect(sha256Hex(FIXTURE_TOKEN)).toBe(createHash("sha256").update(FIXTURE_TOKEN, "utf8").digest("hex"));
    expect(GATE_LINE.startsWith("GATE:")).toBe(true);
  });
});

describe("trap dedup across restarts (ACCEPT-004 F1/F4)", () => {
  it("overdue dedups by (stage, sinceStage) despite growing minutes (F1)", async () => {
    const fake = makeFakeCtx();
    fake.putIssue();
    const handlers = createGateHandlers(fake.ctx);
    await handlers.handleEvent(
      event("issue.created", "2026-12-20T09:00:00.000Z", {}),
    );
    fake.state.set("issue:issue-1:gate.stages", {
      initiated: { at: "2026-12-20T09:00:00.000Z", by: "system", thresholdMin: 0 },
      started: { at: "2026-12-20T09:00:00.000Z", by: EXECUTOR, thresholdMin: 30 },
    });
    fake.state.set("issue:issue-1:gate.traps", [
      {
        kind: "overdue",
        at: "2026-12-20T11:10:00.000Z",
        detail: "stage executed overdue by 5 min (since started)",
      },
    ]);

    await handlers.handleJob();

    expect(fake.traps().filter((t) => t.kind === "overdue")).toHaveLength(1);
  });

  it("new handler instance on same state does not resend comment (F4)", async () => {
    const fake = makeFakeCtx();
    fake.putIssue();
    const handlers1 = createGateHandlers(fake.ctx);
    await handlers1.handleEvent(event("issue.checked_out", "2026-12-20T10:00:00.000Z", {}));
    expect(fake.comments).toHaveLength(1);

    const handlers2 = createGateHandlers(fake.ctx);
    await handlers2.handleEvent(event("issue.checked_out", "2026-12-20T10:05:00.000Z", {}));
    expect(fake.comments).toHaveLength(1);
  });
});

describe("auto controller stages on issue.updated (TASK-010)", () => {
  const DONE_AT = "2026-12-20T12:00:00.000Z";

  it("done -> report_read/decided/closed with by=auto:status:done", async () => {
    const fake = makeFakeCtx();
    fake.putIssue("done");
    // recorded present so no closed_without_report trap interferes
    fake.state.set("issue:issue-1:gate.stages", {
      recorded: { at: "2026-12-20T11:00:00.000Z", by: EXECUTOR, thresholdMin: 15 },
    });
    const handlers = createGateHandlers(fake.ctx);

    await handlers.handleEvent(event("issue.updated", DONE_AT, { status: "done" }));

    for (const stage of ["report_read", "decided", "closed"] as const) {
      const rec = fake.stages()[stage] as { at: string; by: string } | undefined;
      expect(rec?.by, stage).toBe("auto:status:done");
      expect(rec?.at, stage).toBe(DONE_AT);
    }
    expect(fake.traps().filter((t) => t.kind === "closed_without_report")).toHaveLength(0);
  });

  it("in_review -> no controller stages (negative control for the status filter)", async () => {
    const fake = makeFakeCtx();
    fake.putIssue("in_review");
    const handlers = createGateHandlers(fake.ctx);

    await handlers.handleEvent(event("issue.updated", DONE_AT, { status: "in_review" }));

    expect(fake.stages().report_read).toBeUndefined();
    expect(fake.stages().decided).toBeUndefined();
    expect(fake.stages().closed).toBeUndefined();
  });

  it("cancelled -> three stages by=auto:status:cancelled, no closed_without_report", async () => {
    const fake = makeFakeCtx();
    fake.putIssue("cancelled");
    const handlers = createGateHandlers(fake.ctx);

    await handlers.handleEvent(event("issue.updated", DONE_AT, { status: "cancelled" }));

    for (const stage of ["report_read", "decided", "closed"] as const) {
      expect((fake.stages()[stage] as { by: string }).by).toBe("auto:status:cancelled");
    }
    expect(fake.traps().filter((t) => t.kind === "closed_without_report")).toHaveLength(0);
  });

  it("status via changes.status.to only (no direct status field) -> stages set", async () => {
    const fake = makeFakeCtx();
    fake.putIssue("todo");
    fake.state.set("issue:issue-1:gate.stages", {
      recorded: { at: "2026-12-20T11:00:00.000Z", by: EXECUTOR, thresholdMin: 15 },
    });
    const handlers = createGateHandlers(fake.ctx);

    await handlers.handleEvent(
      event("issue.updated", DONE_AT, { changes: { status: { from: "in_progress", to: "done" } } }),
    );

    expect((fake.stages().report_read as { by: string }).by).toBe("auto:status:done");
  });

  it("manual report_read before done is not overwritten (first write wins)", async () => {
    const fake = makeFakeCtx();
    fake.putIssue("done");
    fake.state.set("issue:issue-1:gate.stages", {
      recorded: { at: "2026-12-20T11:00:00.000Z", by: EXECUTOR, thresholdMin: 15 },
    });
    const handlers = createGateHandlers(fake.ctx);

    const res = await handlers.handleApiRequest(
      stageRequest({
        actor: { actorType: "agent", actorId: OBSERVER, agentId: OBSERVER },
        body: {
          issueId: ISSUE,
          companyId: COMPANY,
          stage: "report_read",
          by: "controller",
          at: "2026-12-20T11:30:00.000Z",
        },
      }),
    );
    expect(res.status).toBe(200);

    await handlers.handleEvent(event("issue.updated", DONE_AT, { status: "done" }));

    const rec = fake.stages().report_read as { at: string; by: string };
    expect(rec.by).toBe("controller");
    expect(rec.at).toBe("2026-12-20T11:30:00.000Z");
    expect((fake.stages().closed as { by: string }).by).toBe("auto:status:done");
  });

  it("done without recorded -> closed_without_report exactly once across two events, with issueId", async () => {
    const fake = makeFakeCtx();
    fake.putIssue("done");
    const handlers = createGateHandlers(fake.ctx);

    await handlers.handleEvent(event("issue.updated", DONE_AT, { status: "done" }));
    await handlers.handleEvent(event("issue.updated", "2026-12-20T12:05:00.000Z", { status: "done" }));

    const traps = fake.traps().filter((t) => t.kind === "closed_without_report");
    expect(traps).toHaveLength(1);
    expect((traps[0] as { issueId?: string }).issueId).toBe(ISSUE);
    // controller stages still closed despite missing report
    expect((fake.stages().closed as { by: string }).by).toBe("auto:status:done");
  });

  it("every trap carries issueId and GET traps exposes it", async () => {
    const fake = makeFakeCtx();
    fake.putIssue();
    const handlers = createGateHandlers(fake.ctx);
    await handlers.handleEvent(
      event("agent.run.started", "2026-12-20T10:00:00.000Z", { runId: "run-x", issueId: ISSUE, agentId: EXECUTOR }),
    );
    await handlers.handleEvent(
      event("agent.run.finished", "2026-12-20T10:30:00.000Z", {
        runId: "run-x",
        issueId: ISSUE,
        agentId: EXECUTOR,
        status: "succeeded",
        startedAt: "2026-12-20T10:00:00.000Z",
      }),
    );
    expect(fake.traps().length).toBeGreaterThan(0);
    for (const t of fake.traps()) {
      expect((t as { issueId?: string }).issueId).toBe(ISSUE);
    }

    const res = await handlers.handleApiRequest({
      routeKey: "traps",
      method: "GET",
      path: "/traps",
      params: {},
      query: { companyId: COMPANY },
      body: {},
      actor: { actorType: "agent", actorId: OBSERVER, agentId: OBSERVER },
      companyId: COMPANY,
      headers: {},
    });
    expect(res.status).toBe(200);
    const body = res.body as Array<{ issueId?: string }>;
    expect(body.length).toBeGreaterThan(0);
    for (const t of body) expect(t.issueId).toBe(ISSUE);
  });
});

describe("return for rework on issue.updated", () => {
  const stored = {
    initiated: { at: "2026-12-20T09:00:00.000Z", by: "system", thresholdMin: 0 },
    executed: { at: "2026-12-20T10:00:00.000Z", by: EXECUTOR, thresholdMin: 120 },
    recorded: { at: "2026-12-20T10:00:00.000Z", by: EXECUTOR, thresholdMin: 15 },
  };
  const RETURN_AT = "2026-12-20T11:00:00.000Z";

  it("status todo with _previous in_review -> only a new initiated stage remains", async () => {
    const fake = makeFakeCtx();
    fake.putIssue("todo");
    fake.state.set("issue:issue-1:gate.stages", stored);
    const handlers = createGateHandlers(fake.ctx);
    await handlers.handleEvent(event("issue.updated", RETURN_AT, { status: "todo", _previous: { status: "in_review" } }));
    expect(Object.keys(fake.stages())).toEqual(["initiated"]);
    expect((fake.stages().initiated as { by: string }).by).toBe("auto:return");
  });

  it("issue.updated without a status keeps the stages (negative control)", async () => {
    const fake = makeFakeCtx();
    fake.putIssue("todo");
    fake.state.set("issue:issue-1:gate.stages", stored);
    const handlers = createGateHandlers(fake.ctx);
    await handlers.handleEvent(event("issue.updated", RETURN_AT, { title: "x" }));
    expect(fake.stages().recorded).toBeTruthy();
  });

  it("the same overdue stage raises one more trap in the second cycle", async () => {
    const fake = makeFakeCtx();
    fake.putIssue("todo");
    fake.state.set("issue:issue-1:gate.stages", {
      initiated: { at: "2026-12-20T09:00:00.000Z", by: "system", thresholdMin: 0 },
    });
    fake.setDbRows([]);
    const handlers = createGateHandlers(fake.ctx);
    await handlers.handleEvent(event("issue.created", "2026-12-20T09:00:00.000Z", {}));
    await handlers.handleJob();
    await handlers.handleJob();
    const overdueTraps = () => fake.traps().filter((t) => t.kind === "overdue").length;
    expect(overdueTraps()).toBe(1);
    // The new cycle begins after the first trap was detected.
    const later = new Date(Date.now() + 1).toISOString();
    fake.state.set("issue:issue-1:gate.stages", {
      initiated: { at: later, by: "auto:return", thresholdMin: 0 },
    });
    vi.useFakeTimers({ now: Date.now() + 60 * 60_000 });
    try {
      await handlers.handleJob();
      await handlers.handleJob();
    } finally {
      vi.useRealTimers();
    }
    expect(overdueTraps()).toBe(2);
  });
});

describe("reconcile job (SPEC-001 §3.1 P3)", () => {
  it("interrupted run row -> executed stage + run_interrupted trap", async () => {
    const fake = makeFakeCtx();
    fake.putIssue();
    fake.setDbRows([
      {
        id: "run-9",
        company_id: COMPANY,
        agent_id: EXECUTOR,
        status: "interrupted",
        started_at: new Date("2026-12-20T09:00:00.000Z"),
        finished_at: null,
        context_snapshot: { issueId: ISSUE },
      },
    ]);
    const handlers = createGateHandlers(fake.ctx);
    await handlers.handleJob();

    expect(fake.stages().executed).toBeTruthy();
    expect(fake.traps().map((t) => t.kind)).toContain("run_interrupted");
  });
});

describe("reconcile survives the host's rules for job calls", () => {
  const row = {
    id: "run-10",
    company_id: COMPANY,
    agent_id: EXECUTOR,
    status: "succeeded",
    started_at: new Date("2026-12-20T09:00:00.000Z"),
    finished_at: new Date("2026-12-20T09:10:00.000Z"),
    context_snapshot: { issueId: ISSUE },
  };

  function setup(query: (sql: string, call: number) => unknown) {
    const fake = makeFakeCtx();
    fake.putIssue();
    let calls = 0;
    fake.ctx.db.query = (async (sql: string) => query(sql, ++calls)) as typeof fake.ctx.db.query;
    return { fake, handlers: createGateHandlers(fake.ctx), calls: () => calls };
  }
  const overdueRequest = () => stageRequest({ routeKey: "overdue", method: "GET", path: "/overdue", body: null });

  it("reads heartbeat_runs with its schema name", async () => {
    let seen = "";
    const { handlers } = setup((sql) => ((seen = sql), []));
    await handlers.handleJob();
    expect(seen).toMatch(/FROM public\.heartbeat_runs/);
  });

  it("a refused pass runs inside the next overdue request, once", async () => {
    const { fake, handlers, calls } = setup((_sql, call) => {
      if (call === 1) throw new Error("Missing or unknown invocation scope");
      return [row];
    });
    await handlers.handleJob();
    expect(fake.stages().executed).toBeUndefined();
    expect((await handlers.handleApiRequest(overdueRequest())).status).toBe(200);
    expect(fake.stages().executed).toBeTruthy();
    await handlers.handleApiRequest(overdueRequest());
    expect(calls()).toBe(2);
  });

  it("a refused pass also runs after the next event, without the watchdog", async () => {
    const { fake, handlers, calls } = setup((_sql, call) => {
      if (call === 1) throw new Error("Missing or unknown invocation scope");
      return [row];
    });
    await handlers.handleJob();
    await handlers.handleEvent(event("issue.created", "2026-12-20T09:00:00.000Z", {}));
    expect(calls()).toBe(2);
    expect(fake.stages().executed).toBeTruthy();
  });

  it("another error or a good pass defers nothing (negative control)", async () => {
    for (const query of [() => { throw new Error("boom"); }, () => []]) {
      const { handlers, calls } = setup(query);
      await handlers.handleJob();
      await handlers.handleApiRequest(overdueRequest());
      expect(calls()).toBe(1);
    }
  });
});

describe("one no_report per run", () => {
  const START = "2026-12-20T09:00:00.000Z";
  const END = "2026-12-20T09:10:00.000Z";
  const row = (id: string) => ({
    id,
    company_id: COMPANY,
    agent_id: EXECUTOR,
    status: "succeeded",
    started_at: new Date(START),
    finished_at: new Date(END),
    context_snapshot: { issueId: ISSUE },
  });
  const finished = (runId: string) =>
    event("agent.run.finished", END, { runId, issueId: ISSUE, agentId: EXECUTOR, status: "succeeded", startedAt: START });
  const noReportRuns = (fake: ReturnType<typeof makeFakeCtx>) =>
    fake.traps().filter((t) => t.kind === "no_report").map((t) => t.runId);

  it.each(["event first", "reconcile first"])("%s: the other one adds nothing", async (order) => {
    const fake = makeFakeCtx();
    fake.putIssue();
    fake.setDbRows([row("run-a")]);
    const handlers = createGateHandlers(fake.ctx);
    const steps = [() => handlers.handleEvent(finished("run-a")), () => handlers.handleJob()];
    if (order === "reconcile first") steps.reverse();
    for (const step of steps) {
      await step();
      expect(noReportRuns(fake)).toEqual(["run-a"]);
    }
  });

  describe("at the same time", () => {
    /** Holds every trap read, so that concurrent writers all see the same old value. */
    const slowTrapReads = () => {
      const fake = makeFakeCtx();
      fake.putIssue();
      const get = fake.ctx.state.get.bind(fake.ctx.state);
      fake.ctx.state.get = (async (input: Parameters<typeof get>[0]) => {
        const value = await get(input);
        if (input.stateKey === "gate.traps") await new Promise((resolve) => setTimeout(resolve, 20));
        return value;
      }) as typeof fake.ctx.state.get;
      return { fake, handlers: createGateHandlers(fake.ctx) };
    };

    it("one event delivered twice adds one trap and one comment", async () => {
      const { fake, handlers } = slowTrapReads();
      await Promise.all([handlers.handleEvent(finished("run-a")), handlers.handleEvent(finished("run-a"))]);
      expect(noReportRuns(fake)).toEqual(["run-a"]);
      expect(fake.comments.filter((c) => c.body.includes("no_report"))).toHaveLength(1);
    });

    it("two runs of one issue both keep their trap", async () => {
      const { fake, handlers } = slowTrapReads();
      await Promise.all([handlers.handleEvent(finished("run-a")), handlers.handleEvent(finished("run-b"))]);
      expect(noReportRuns(fake).sort()).toEqual(["run-a", "run-b"]);
    });

    it("a failed trap write does not block the next one", async () => {
      const { fake, handlers } = slowTrapReads();
      const set = fake.ctx.state.set.bind(fake.ctx.state);
      let failures = 1;
      fake.ctx.state.set = (async (input: Parameters<typeof set>[0], value: unknown) => {
        if (input.stateKey === "gate.traps" && failures-- > 0) throw new Error("state refused");
        return set(input, value);
      }) as typeof fake.ctx.state.set;
      await Promise.allSettled([handlers.handleEvent(finished("run-a")), handlers.handleEvent(finished("run-b"))]);
      expect(noReportRuns(fake)).toContain("run-b");
    });
  });

  it("another run of the same issue gets its own (negative control)", async () => {
    const fake = makeFakeCtx();
    fake.putIssue();
    fake.setDbRows([row("run-a"), row("run-b")]);
    const handlers = createGateHandlers(fake.ctx);
    await handlers.handleEvent(finished("run-a"));
    await handlers.handleJob();
    expect(noReportRuns(fake)).toEqual(["run-a", "run-b"]);
  });

  it("different contract violations of one run are still both kept (negative control)", async () => {
    const fake = makeFakeCtx();
    fake.putIssue();
    const handlers = createGateHandlers(fake.ctx);
    const details = new Set<string>();
    for (const [i, completion] of ["80", "bad"].entries()) {
      fake.putReport(VALID_REPORT.replace("completion: 100", `completion: ${completion}`), `2026-12-20T09:0${i + 1}:00.000Z`);
      await handlers.handleEvent(finished("run-a"));
    }
    for (const t of fake.traps()) if (t.kind === "report_contract" && t.runId === "run-a") details.add(t.detail);
    expect(details.size).toBe(2);
  });
});

describe("no false traps when events were lost", () => {
  const run = {
    id: "run-11",
    company_id: COMPANY,
    agent_id: EXECUTOR,
    status: "succeeded",
    started_at: new Date("2026-12-20T09:00:00.000Z"),
    finished_at: new Date("2026-12-20T09:10:00.000Z"),
    context_snapshot: { issueId: ISSUE },
  };
  const kinds = async (issueStatus: string, reportAt: string | null) => {
    const fake = makeFakeCtx();
    fake.putIssue(issueStatus, "2026-12-20T09:20:00.000Z");
    if (reportAt) {
      (fake.ctx.issues.documents as { get: unknown }).get = async (_id: string, key: string) =>
        key === "report" ? { body: VALID_REPORT, updatedAt: new Date(reportAt) } : null;
    }
    fake.setDbRows([run]);
    await createGateHandlers(fake.ctx).handleJob();
    // A pass that crashes records no traps either, so prove it got through.
    expect(Boolean(fake.stages().recorded)).toBe(reportAt != null);
    return fake.traps().map((t) => t.kind);
  };

  it("a report only in the document: no no_report, no closed_without_report", async () => {
    expect(await kinds("done", "2026-12-20T09:05:00.000Z")).toEqual([]);
  });
  it("no document at all -> both traps (negative control)", async () => {
    expect((await kinds("done", null)).sort()).toEqual(["closed_without_report", "no_report"]);
  });
  it("backlog is never overdue, todo is", async () => {
    for (const [status, expected] of [["backlog", 0], ["todo", 1]] as const) {
      const fake = makeFakeCtx();
      fake.putIssue(status);
      fake.setDbRows([]);
      const handlers = createGateHandlers(fake.ctx);
      await handlers.handleEvent(event("issue.created", "2026-12-20T09:00:00.000Z", {}));
      await handlers.handleJob();
      expect(fake.traps().filter((t) => t.kind === "overdue"), status).toHaveLength(expected);
    }
  });
});

describe("closed issues are never overdue (TASK-011)", () => {
  const UPDATED_AT = "2026-12-20T11:00:00.000Z";

  function overdueRequest(): GateApiRequestInput {
    return {
      routeKey: "overdue",
      method: "GET",
      path: "/overdue",
      params: {},
      query: { companyId: COMPANY },
      body: {},
      actor: { actorType: "agent", actorId: OBSERVER, agentId: OBSERVER },
      companyId: COMPANY,
      headers: {},
    };
  }

  it("done with overdue report_read -> absent from GET overdue, stages auto:reconcile:done at updatedAt", async () => {
    const fake = makeFakeCtx();
    fake.putIssue("done", UPDATED_AT);
    fake.state.set("issue:issue-1:gate.stages", {
      executed: { at: "2026-12-20T08:00:00.000Z", by: EXECUTOR, thresholdMin: 120 },
      recorded: { at: "2026-12-20T08:30:00.000Z", by: EXECUTOR, thresholdMin: 15 },
    });
    const handlers = createGateHandlers(fake.ctx);

    const res = await handlers.handleApiRequest(overdueRequest());

    expect(res.status).toBe(200);
    expect(res.body).toEqual([]);
    for (const stage of ["report_read", "decided", "closed"] as const) {
      const rec = fake.stages()[stage] as { at: string; by: string } | undefined;
      expect(rec?.by, stage).toBe("auto:reconcile:done");
      expect(rec?.at, stage).toBe(UPDATED_AT);
    }
    expect(fake.traps().filter((t) => t.kind === "closed_without_report")).toHaveLength(0);
  });

  it("in_review -> report_read overdue remains (negative control for the closed check)", async () => {
    const fake = makeFakeCtx();
    fake.putIssue("in_review", UPDATED_AT);
    fake.state.set("issue:issue-1:gate.stages", {
      executed: { at: "2026-12-20T08:00:00.000Z", by: EXECUTOR, thresholdMin: 120 },
      recorded: { at: "2026-12-20T08:30:00.000Z", by: EXECUTOR, thresholdMin: 15 },
    });
    const handlers = createGateHandlers(fake.ctx);

    const res = await handlers.handleApiRequest(overdueRequest());

    expect(res.status).toBe(200);
    const body = res.body as Array<{ issueId: string; stage: string }>;
    expect(body).toHaveLength(1);
    expect(body[0]?.issueId).toBe(ISSUE);
    expect(body[0]?.stage).toBe("report_read");
    expect(fake.stages().report_read).toBeUndefined();
  });

  it("done without recorded -> closed_without_report exactly once across two reconcile passes, no overdue traps", async () => {
    const fake = makeFakeCtx();
    fake.putIssue("done", UPDATED_AT);
    const handlers = createGateHandlers(fake.ctx);
    await handlers.handleEvent(event("issue.created", "2026-12-20T09:00:00.000Z", {}));
    fake.state.set("issue:issue-1:gate.stages", {
      initiated: { at: "2026-12-20T09:00:00.000Z", by: "system", thresholdMin: 0 },
      started: { at: "2026-12-20T09:05:00.000Z", by: EXECUTOR, thresholdMin: 30 },
      executed: { at: "2026-12-20T09:30:00.000Z", by: EXECUTOR, thresholdMin: 120 },
    });

    const testStart = new Date().toISOString();
    await handlers.handleJob();
    await handlers.handleJob();

    const traps = fake.traps().filter((t) => t.kind === "closed_without_report");
    expect(traps).toHaveLength(1);
    expect((traps[0] as { issueId?: string }).issueId).toBe(ISSUE);
    // TASK-012 P1: trap at = detection time (>= test start, watchdog cursor),
    // the issue event time is kept separately in eventAt = updatedAt;
    // stage times below keep updatedAt.
    expect(Date.parse(traps[0]!.at)).toBeGreaterThanOrEqual(Date.parse(testStart));
    expect(traps[0]?.eventAt).toBe(UPDATED_AT);
    expect(fake.traps().filter((t) => t.kind === "overdue")).toHaveLength(0);
    expect((fake.stages().report_read as { by: string }).by).toBe("auto:reconcile:done");
    expect((fake.stages().report_read as { at: string }).at).toBe(UPDATED_AT);
  });

  it("status cache: duplicate known entries cause one issues.get per reconcile pass", async () => {
    const fake = makeFakeCtx();
    fake.putIssue("done", UPDATED_AT);
    fake.state.set("issue:issue-1:gate.stages", {
      recorded: { at: "2026-12-20T08:30:00.000Z", by: EXECUTOR, thresholdMin: 15 },
    });
    fake.state.set("instance::gate.knownIssues", [
      { issueId: ISSUE, companyId: COMPANY },
      { issueId: ISSUE, companyId: COMPANY },
    ]);
    const handlers = createGateHandlers(fake.ctx);

    const before = fake.issueGetCount();
    await handlers.handleJob();

    expect(fake.issueGetCount() - before).toBe(1);
    expect(fake.traps().filter((t) => t.kind === "closed_without_report")).toHaveLength(0);
  });
});

describe("trap detection time vs event time (TASK-012 P1)", () => {
  it("report_contract trap from an old doc: at >= test start, eventAt = doc updatedAt", async () => {
    const fake = makeFakeCtx();
    fake.putIssue("in_review");
    const docAt = "2026-12-20T10:20:00.000Z";
    fake.putReport(
      "---\ncompletion: 95\nstatus_after: done\nblockers: []\nopen_questions: []\nescalate: judge\nevidence: []\n---\nBad.\n",
      docAt,
    );
    const handlers = createGateHandlers(fake.ctx);

    await handlers.handleEvent(
      event("agent.run.started", "2026-12-20T10:00:00.000Z", { runId: "run-p1", issueId: ISSUE, agentId: EXECUTOR }),
    );
    const testStart = new Date().toISOString();
    await handlers.handleEvent(
      event("agent.run.finished", "2026-12-20T10:30:00.000Z", {
        runId: "run-p1",
        issueId: ISSUE,
        agentId: EXECUTOR,
        status: "succeeded",
        startedAt: "2026-12-20T10:00:00.000Z",
      }),
    );

    for (const kind of ["report_contract", "escalate_judge"] as const) {
      const traps = fake.traps().filter((t) => t.kind === kind);
      expect(traps, kind).toHaveLength(1);
      expect(Date.parse(traps[0]!.at), kind).toBeGreaterThanOrEqual(Date.parse(testStart));
      expect(traps[0]?.eventAt, kind).toBe(docAt);
    }
  });
});

describe("per-company thresholds in reconcile (TASK-012 P3)", () => {
  const BIG = "company-big";
  const SMALL = "company-small";
  const INITIATED = "2026-12-20T09:00:00.000Z";

  it("overdue sweep uses each issue's own company thresholds, not known[0]'s", async () => {
    const fake = makeFakeCtx({
      thresholdsByCompany: {
        [BIG]: { started: 1_000_000 },
        [SMALL]: { started: 1 },
      },
    });
    fake.putIssueFor("issue-big", BIG, "in_progress", INITIATED);
    fake.putIssueFor("issue-small", SMALL, "in_progress", INITIATED);
    for (const issueId of ["issue-big", "issue-small"]) {
      fake.state.set(`issue:${issueId}:gate.stages`, {
        initiated: { at: INITIATED, by: "system", thresholdMin: 0 },
      });
    }
    // Big company first: the old known[0] bug would apply its huge threshold
    // to the small company's issue too and hide its overdue trap.
    fake.state.set("instance::gate.knownIssues", [
      { issueId: "issue-big", companyId: BIG },
      { issueId: "issue-small", companyId: SMALL },
    ]);
    const handlers = createGateHandlers(fake.ctx);

    await handlers.handleJob();

    expect(fake.trapsFor("issue-big").filter((t) => t.kind === "overdue")).toHaveLength(0);
    const smallOverdue = fake.trapsFor("issue-small").filter((t) => t.kind === "overdue");
    expect(smallOverdue).toHaveLength(1);
    expect(smallOverdue[0]?.detail).toContain("stage started overdue");
  });

  it("heartbeat-row reconcile records each company's own executed thresholdMin", async () => {
    const fake = makeFakeCtx({
      thresholdsByCompany: {
        [BIG]: { executed: 9999 },
        [SMALL]: { executed: 7 },
      },
    });
    fake.putIssueFor("issue-big", BIG, "in_progress", INITIATED);
    fake.putIssueFor("issue-small", SMALL, "in_progress", INITIATED);
    fake.setDbRows([
      {
        id: "run-big",
        company_id: BIG,
        agent_id: EXECUTOR,
        status: "succeeded",
        started_at: new Date("2026-12-20T09:00:00.000Z"),
        finished_at: new Date("2026-12-20T09:10:00.000Z"),
        context_snapshot: { issueId: "issue-big" },
      },
      {
        id: "run-small",
        company_id: SMALL,
        agent_id: EXECUTOR,
        status: "succeeded",
        started_at: new Date("2026-12-20T09:00:00.000Z"),
        finished_at: new Date("2026-12-20T09:10:00.000Z"),
        context_snapshot: { issueId: "issue-small" },
      },
    ]);
    const handlers = createGateHandlers(fake.ctx);

    await handlers.handleJob();

    expect((fake.stagesFor("issue-big").executed as { thresholdMin: number }).thresholdMin).toBe(9999);
    expect((fake.stagesFor("issue-small").executed as { thresholdMin: number }).thresholdMin).toBe(7);
  });
});
