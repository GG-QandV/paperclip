import { describe, expect, it } from "vitest";
import { createGateHandlers, type GateApiRequestInput, type GateCtx } from "../src/handlers.js";

// GET overdue must answer before the host's 30 s limit however many closed
// issues and runs there are. The fake clock advances on every host call.
const COMPANY = "c";
const HOUR = 60 * 60_000;
const NOW = Date.now();
const ago = (min: number) => new Date(NOW - min * 60_000).toISOString();
const stage = (min: number) => ({ at: ago(min), by: "x", thresholdMin: 30 });
const CLOSED = Object.fromEntries(
  ["initiated", "started", "executed", "recorded", "report_read", "decided", "closed"].map((s) => [s, stage(600)]),
);
const LATE = { initiated: stage(600) };

function setup(input: { closed: number; runs?: number; msPerCall?: number }) {
  const state = new Map<string, unknown>();
  const issues = new Map<string, { id: string; status: string; updatedAt: string }>();
  const calls: Record<string, number> = {};
  let time = NOW;
  let refuse = false;
  let listFails = false;
  let onQuery: (() => Promise<void>) | null = null;
  const call = (name: string) => {
    calls[name] = (calls[name] ?? 0) + 1;
    time += input.msPerCall ?? 0;
  };
  const add = (id: string, status: string, stages: unknown) => {
    issues.set(id, { id, status, updatedAt: ago(60) });
    state.set(`${id}:gate.stages`, stages);
  };
  for (let i = 0; i < input.closed; i++) add(`done-${i}`, "done", CLOSED);
  add("open", "todo", LATE);
  state.set(":gate.knownIssues", [...issues.keys()].map((issueId) => ({ issueId, companyId: COMPANY })));
  const runs = Array.from({ length: input.runs ?? 0 }, (_, i) => ({
    id: `run-${i}`,
    company_id: COMPANY,
    status: "succeeded",
    started_at: ago(80),
    finished_at: ago(70),
    context_snapshot: { issueId: `done-${i}` },
  }));

  const ctx = {
    state: {
      get: async (k: { scopeId?: string; stateKey: string }) => {
        call("state.get");
        return state.get(`${k.scopeId ?? ""}:${k.stateKey}`) ?? null;
      },
      set: async (k: { scopeId?: string; stateKey: string }, value: unknown) => {
        call("state.set");
        state.set(`${k.scopeId ?? ""}:${k.stateKey}`, value);
      },
    },
    config: { get: async () => ({}) },
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    issues: {
      get: async (id: string) => (call("issues.get"), issues.get(id) ?? null),
      list: async (q: { status?: string; limit: number; offset: number }) => {
        call("issues.list");
        if (listFails) throw new Error("list down");
        return [...issues.values()]
          .filter((i) => !q.status || q.status.split(",").includes(i.status))
          .slice(q.offset, q.offset + q.limit);
      },
      createComment: async () => ({}),
      documents: { get: async () => (call("doc.get"), null) },
    },
    db: {
      query: async () => {
        call("db");
        if (refuse) throw new Error("Missing or unknown invocation scope");
        const hook = onQuery;
        onQuery = null;
        await hook?.();
        return runs;
      },
    },
  } as unknown as GateCtx;

  const handlers = createGateHandlers(ctx, { clock: () => time });
  const request = async (routeKey: string) => {
    const before = { ...calls };
    const startedAt = time;
    const res = await handlers.handleApiRequest({
      routeKey, companyId: COMPANY, query: {}, headers: {}, actor: {},
    } as unknown as GateApiRequestInput);
    const delta = (k: string) => (calls[k] ?? 0) - (before[k] ?? 0);
    return { res, ms: time - startedAt, delta, late: (res.body as Array<{ issueId: string }>).map((b) => b.issueId) };
  };
  return {
    handlers, state, issues, request, calls,
    failList: () => void (listFails = true),
    advance: (ms: number) => void (time += ms),
    refuseJob: async () => {
      refuse = true;
      await handlers.handleJob();
      refuse = false;
    },
    onQuery: (fn: () => Promise<void>) => void (onQuery = fn),
    event: (eventType: string, issueId: string, payload: Record<string, unknown> = {}) =>
      handlers.handleEvent({
        eventId: "e", eventType, occurredAt: ago(0), entityId: issueId, entityType: "issue", companyId: COMPANY, payload,
      } as unknown as Parameters<typeof handlers.handleEvent>[0]),
    trapKinds: (id: string) => ((state.get(`${id}:gate.traps`) ?? []) as Array<{ kind: string }>).map((t) => t.kind),
  };
}

describe("GET overdue fits the host's request limit", () => {
  it("answers in time with a missed reconcile, always reports open issues, and catches up", async () => {
    const s = setup({ closed: 500, runs: 300, msPerCall: 20 });
    await s.refuseJob();
    for (let i = 0; i < 12; i++) {
      const { res, ms, late } = await s.request("overdue");
      expect(res.status).toBe(200);
      expect(ms).toBeLessThan(25_000);
      expect(late).toEqual(["open"]);
    }
    // Every run was reached although no single request had time for all.
    for (let i = 0; i < 300; i++) expect(s.trapKinds(`done-${i}`), `done-${i}`).toEqual(["no_report"]);
    // The pass is complete: nothing is read from heartbeat_runs any more.
    expect((await s.request("overdue")).delta("db")).toBe(0);
  });

  it("does not read settled closed issues again", async () => {
    const s = setup({ closed: 300 });
    expect((await s.request("overdue")).delta("issues.get")).toBe(301);
    const second = await s.request("overdue");
    expect(second.delta("issues.get")).toBe(1);
    expect(second.delta("state.get")).toBeLessThan(10);
  });

  it("one pass at a time: events during a pass do not start another", async () => {
    const s = setup({ closed: 1, runs: 1 });
    await s.refuseJob();
    s.onQuery(() => s.event("issue.created", "open"));
    await s.request("overdue");
    expect(s.calls.db).toBe(2);
  });
});

describe("a settled issue is checked again when it may have changed", () => {
  const reopen = (s: ReturnType<typeof setup>, status: string) => {
    s.issues.set("done-0", { id: "done-0", status, updatedAt: ago(0) });
    s.state.set("done-0:gate.stages", LATE);
  };

  it("reopened without any event: found through the open list", async () => {
    const s = setup({ closed: 2 });
    await s.request("overdue");
    reopen(s, "in_progress");
    expect((await s.request("overdue")).late.sort()).toEqual(["done-0", "open"]);
  });

  it("any event for the issue makes it unsettled", async () => {
    const s = setup({ closed: 2 });
    await s.request("overdue");
    await s.event("issue.checked_out", "done-0");
    expect((await s.request("overdue")).delta("issues.get")).toBe(2);
  });

  it("checked again after an hour", async () => {
    const s = setup({ closed: 2 });
    await s.request("overdue");
    s.advance(HOUR);
    expect((await s.request("overdue")).delta("issues.get")).toBe(3);
  });
});

describe("GET traps with settled issues", () => {
  it("reads their traps once and still shows a new one", async () => {
    const s = setup({ closed: 100 });
    await s.request("overdue");
    await s.request("traps");
    expect((await s.request("traps")).delta("state.get")).toBeLessThan(5);

    // A denied stage call writes a trap without any event for the issue.
    const denied = await s.handlers.handleApiRequest({
      routeKey: "stage", companyId: COMPANY, query: {}, headers: {},
      body: { issueId: "done-0", stage: "closed" },
      actor: { actorType: "agent", actorId: "a", agentId: "a" },
    } as unknown as GateApiRequestInput);
    expect(denied.status).toBe(403);
    const { res } = await s.request("traps");
    // GET overdue records the late open issue itself.
    expect((res.body as Array<{ kind: string; issueId: string }>).map((t) => [t.kind, t.issueId])).toEqual([
      ["overdue", "open"],
      ["stage_auth_denied", "done-0"],
    ]);
  });
});

describe("every issue is seen, however many there are", () => {
  it("shows a trap of the oldest of 1500 issues", async () => {
    const s = setup({ closed: 1500 });
    s.state.set(":gate.knownIssues", []);
    s.state.set("done-0:gate.traps", [{ kind: "no_report", at: ago(5), detail: "x" }]);
    s.state.set("done-1499:gate.traps", [{ kind: "no_report", at: ago(4), detail: "x" }]);
    const { res } = await s.request("traps");
    expect((res.body as Array<{ issueId: string }>).map((t) => t.issueId)).toEqual(["done-0", "done-1499"]);
  });

  it("checks each issue once when a missed reconcile is caught up", async () => {
    const s = setup({ closed: 50 });
    await s.refuseJob();
    expect((await s.request("overdue")).delta("issues.get")).toBe(51);
  });

  it.each(["overdue", "traps"])("GET %s fails instead of answering from a partial list", async (route) => {
    const s = setup({ closed: 3 });
    s.failList();
    const res = await s.handlers.handleApiRequest({
      routeKey: route, companyId: COMPANY, query: {}, headers: {}, actor: {},
    } as unknown as GateApiRequestInput);
    expect(res.status).toBe(503);
  });
});
