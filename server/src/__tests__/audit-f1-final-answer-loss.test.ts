import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, agentWakeupRequests, authUsers, companies, companyMemberships, createDb,
  heartbeatRuns, issueComments, issues } from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { heartbeatService } from "../services/heartbeat.ts";
import { logger } from "../middleware/logger.js";
import { runningProcesses } from "../adapters/index.ts";

const ANSWER = "The final answer to your question is 42.";
const fault = vi.hoisted(() => ({ failAnswer: 0, attempts: 0, onExecute: null as null | (() => Promise<void>) }));
const execute = vi.hoisted(() => vi.fn(async () => {
  await fault.onExecute?.();
  return { exitCode: 0, signal: null, timedOut: false, errorMessage: null,
    summary: "The final answer to your question is 42.", provider: "test", model: "test-model" };
}));

vi.mock("../adapters/index.ts", async () => {
  const actual = await vi.importActual<typeof import("../adapters/index.ts")>("../adapters/index.ts");
  return { ...actual, getServerAdapter: vi.fn(() => ({ supportsLocalAgentJwt: false, execute })) };
});
// Stand-in for a brief database outage exactly while the answer is being published.
vi.mock("../services/issues.ts", async () => {
  const actual = await vi.importActual<typeof import("../services/issues.ts")>("../services/issues.ts");
  return { ...actual, issueService: (...args: Parameters<typeof actual.issueService>) => {
    const service = actual.issueService(...args);
    return { ...service, addComment: async (...call: Parameters<typeof service.addComment>) => {
      if (String(call[1]).includes("The final answer")) {
        fault.attempts += 1;
        if (fault.failAnswer > 0) { fault.failAnswer -= 1; throw new Error("Connection terminated unexpectedly"); }
      }
      return service.addComment(...call);
    } };
  } };
});

describe("AUDIT F1: final answer publication", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let heartbeat!: ReturnType<typeof heartbeatService>;
  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("audit-f1-");
    db = createDb(tempDb.connectionString);
    heartbeat = heartbeatService(db);
  }, 60_000);
  afterEach(async () => {
    await heartbeat.drainActiveRunExecutions();
    execute.mockClear(); runningProcesses.clear(); fault.failAnswer = 0; fault.attempts = 0; fault.onExecute = null;
    vi.restoreAllMocks();
    await db.execute(sql`truncate table ${companies} cascade`);
  });
  afterAll(async () => { await tempDb?.cleanup(); });

  async function runWake(wakeReason: string, agentClosesTask = false) {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID(), userId = `u-${randomUUID()}`;
    await db.insert(companies).values({ id: companyId, name: "Audit", status: "active",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`, requireBoardApprovalForNewAgents: false });
    await db.insert(authUsers).values({ id: userId, name: "Owner", email: `${userId}@paperclip.test`,
      createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: userId,
      status: "active", membershipRole: "owner" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Agent", role: "engineer", status: "idle",
      adapterType: "codex_local", adapterConfig: {}, permissions: {},
      runtimeConfig: { heartbeat: { enabled: true, intervalSec: 3600, wakeOnDemand: true, maxConcurrentRuns: 1 } } });
    await db.insert(issues).values({ id: issueId, companyId, title: "Question", status: "in_progress",
      assigneeAgentId: agentId, responsibleUserId: userId });
    const [question] = await db.insert(issueComments).values({ companyId, issueId, authorType: "user",
      authorUserId: userId, body: "What is the answer?" }).returning();
    // A well-behaved agent sets the task disposition during its run.
    if (agentClosesTask) fault.onExecute = async () => {
      await db.update(issues).set({ status: "done", completedAt: new Date() }).where(eq(issues.id, issueId));
    };
    const run = await heartbeat.wakeup(agentId, { source: "automation", triggerDetail: "system", reason: wakeReason,
      requestedByActorType: "user", requestedByActorId: userId,
      payload: { issueId, commentId: question!.id },
      contextSnapshot: { issueId, taskId: issueId, wakeReason, wakeCommentId: question!.id } });
    expect(run).toBeTruthy();
    await heartbeat.drainActiveRunExecutions();
    return { companyId, agentId, issueId, runId: run!.id };
  }
  const answers = async (issueId: string) => (await db.select().from(issueComments)
    .where(eq(issueComments.issueId, issueId))).filter((c) => c.body.includes("The final answer"));
  const firstRun = async (id: string) => (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, id)))[0]!;

  const settle = async () => {
    for (let i = 0; i < 3; i += 1) { await heartbeat.resumeQueuedRuns(); await heartbeat.drainActiveRunExecutions(); }
  };
  const fromRun = async (issueId: string, runId: string) => (await answers(issueId)).filter((c) => c.createdByRunId === runId);
  const summary = async (label: string, f: { agentId: string; issueId: string; runId: string }) => {
    const all = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, f.agentId));
    console.log(label, JSON.stringify({ firstRun: (await firstRun(f.runId)).status, publishAttempts: fault.attempts,
      executions: execute.mock.calls.length, answersFromFirstRun: (await fromRun(f.issueId, f.runId)).length,
      answersTotal: (await answers(f.issueId)).length,
      followUps: all.filter((r) => r.id !== f.runId).map((r) => `${(r.contextSnapshot as any)?.wakeReason}:${r.status}`) }));
  };

  for (const closes of [false, true]) {
    const state = closes ? "agent closed the task" : "task left in_progress";
    it(`control: without a fault the answer reaches the task (${state})`, async () => {
      const f = await runWake("issue_commented", closes);
      expect((await firstRun(f.runId)).status).toBe("succeeded");
      expect(await fromRun(f.issueId, f.runId)).toHaveLength(1);
    });

    it(`defect: a transient publication failure must not lose the answer (${state})`, async () => {
      fault.failAnswer = 1;
      const f = await runWake("issue_commented", closes);
      await settle();
      await summary(`F1 comment wake, ${state}:`, f);
      expect(await fromRun(f.issueId, f.runId)).toHaveLength(1);
    });
  }

  it("defect: a publication failure must reach the server log", async () => {
    const warn = vi.spyOn(logger, "warn"), error = vi.spyOn(logger, "error");
    fault.failAnswer = 1;
    await runWake("issue_commented", true);
    const logged = [...warn.mock.calls, ...error.mock.calls].map((c) =>
      c.map((v: unknown) => v && typeof v === "object"
        ? JSON.stringify(v) + String((v as { err?: unknown }).err ?? "") : String(v)).join(" "));
    expect(logged.filter((line) => line.includes("Connection terminated"))).not.toHaveLength(0);
  });

  it("probe: what follows an assignment wake", async () => {
    fault.failAnswer = 1;
    const f = await runWake("issue_assigned", true);
    await settle();
    await summary("F1 assignment wake, agent closed the task:", f);
  });
});
