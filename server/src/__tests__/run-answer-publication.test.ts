import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, agentWakeupRequests, authUsers, companies, companyMemberships, createDb,
  heartbeatRuns, issueComments, issues } from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { heartbeatService } from "../services/heartbeat.ts";
import { logger } from "../middleware/logger.js";
import { createDeliveryWorkCoordinator } from "../services/delivery-work-coordinator.js";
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

describe("final answer publication", () => {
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

  // The durable worker, registered the way server startup does it.
  async function withWorker<T>(body: () => Promise<T>) {
    const coordinator = createDeliveryWorkCoordinator({ owner: db, canRun: () => true, onError: (error) => logger.warn({ error }, "worker") });
    try {
      await heartbeatService(db).registerDirectResponsePublicationWork(coordinator, () => true).ready;
      return await body();
    } finally { await coordinator.stop(); }
  }
  const eventually = async (check: () => Promise<boolean>, ms = 15_000) => {
    const end = Date.now() + ms;
    while (!(await check())) { if (Date.now() > end) return false; await new Promise((r) => setTimeout(r, 100)); }
    return true;
  };
  const receipt = async (runId: string) => ((await firstRun(runId)).resultJson as any)?.directResponsePublication ?? null;

  const settle = async () => {
    for (let i = 0; i < 3; i += 1) { await heartbeat.resumeQueuedRuns(); await heartbeat.drainActiveRunExecutions(); }
  };
  const fromRun = async (issueId: string, runId: string) => (await answers(issueId)).filter((c) => c.createdByRunId === runId);
  for (const closes of [false, true]) {
    const state = closes ? "agent closed the task" : "task left in_progress";
    it(`control: without a fault the answer reaches the task (${state})`, async () => {
      const f = await runWake("issue_commented", closes);
      expect((await firstRun(f.runId)).status).toBe("succeeded");
      expect(await fromRun(f.issueId, f.runId)).toHaveLength(1);
    });

    it(`retries a failed publication (${state})`, async () => {
      fault.failAnswer = 1;
      await withWorker(async () => {
        const f = await runWake("issue_commented", closes);
        expect(await eventually(async () => await receipt(f.runId) === null
          && (await firstRun(f.runId)).issueCommentStatus === "satisfied")).toBe(true);
        expect(await fromRun(f.issueId, f.runId)).toHaveLength(1);
        await settle();
        expect(await fromRun(f.issueId, f.runId)).toHaveLength(1);
      });
    });
  }

  it("reports a publication failure in the server log", async () => {
    const warn = vi.spyOn(logger, "warn"), error = vi.spyOn(logger, "error");
    fault.failAnswer = 1;
    await runWake("issue_commented", true);
    const logged = [...warn.mock.calls, ...error.mock.calls].map((c) =>
      c.map((v: unknown) => v && typeof v === "object"
        ? JSON.stringify(v) + String((v as { err?: unknown }).err ?? "") : String(v)).join(" "));
    expect(logged.filter((line) => line.includes("Connection terminated"))).not.toHaveLength(0);
  });

  it("publishes a reply left owed by a stopped process", async () => {
    fault.failAnswer = 1;
    const f = await runWake("issue_commented", true);
    // What the database holds when the process dies right after the status write.
    await db.execute(sql`update heartbeat_runs set result_json = result_json || jsonb_build_object('directResponsePublication',
      jsonb_build_object('state', 'pending', 'attempts', 0, 'nextAttemptAt', ${new Date(0).toISOString()}::text)) where id = ${f.runId}`);
    expect(await fromRun(f.issueId, f.runId)).toHaveLength(0);
    await withWorker(async () => {
      expect(await eventually(async () => await receipt(f.runId) === null)).toBe(true);
      expect(await fromRun(f.issueId, f.runId)).toHaveLength(1);
    });
  });

  it("records a named failure on the run and the task when every attempt fails", async () => {
    fault.failAnswer = 100;
    const f = await runWake("issue_commented", true);
    expect(await receipt(f.runId)).toMatchObject({ state: "retrying", attempts: 1 });
    for (let attempt = 2; attempt <= 6; attempt += 1) {
      await db.execute(sql`update heartbeat_runs set result_json = jsonb_set(result_json,
        '{directResponsePublication,nextAttemptAt}', to_jsonb(${new Date(0).toISOString()}::text)) where id = ${f.runId}`);
      await withWorker(async () => {
        expect(await eventually(async () => (await receipt(f.runId))?.attempts === attempt)).toBe(true);
      });
    }
    expect(await receipt(f.runId)).toMatchObject({ state: "failed", attempts: 6, nextAttemptAt: null });
    const actions = await db.execute(sql`select action from activity_log where entity_id = ${f.issueId} and action = 'issue.response_publication_failed'`);
    expect(Array.from(actions as any)).toHaveLength(1);
    expect(fault.attempts).toBe(6);
  });

  it("does not wake the agent to rewrite a reply that is still being retried", async () => {
    fault.failAnswer = 1;
    const f = await runWake("issue_assigned", true);
    await settle();
    const wakes = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, f.agentId));
    expect(wakes.map((w) => w.reason)).not.toContain("missing_issue_comment");
  });

  // The outage covers both the reply and the bookkeeping of its failure, so only
  // the receipt saved with the run status and its wake are left. Waits out the grace period.
  it("publishes after an outage that also loses the failure record", { timeout: 120_000 }, async () => {
    await db.execute(sql`create or replace function block_retry_record() returns trigger language plpgsql as $$ begin
      if new.result_json #>> '{directResponsePublication,state}' = 'retrying' then raise exception 'database unavailable'; end if;
      return new; end $$`);
    await db.execute(sql`create trigger block_retry_record before update on heartbeat_runs for each row execute function block_retry_record()`);
    try {
      fault.failAnswer = 1;
      await withWorker(async () => {
        const f = await runWake("issue_commented", true);
        expect(await receipt(f.runId)).toMatchObject({ state: "pending", attempts: 0 });
        expect(await eventually(async () => await receipt(f.runId) === null, 90_000)).toBe(true);
        expect(await fromRun(f.issueId, f.runId)).toHaveLength(1);
      });
    } finally {
      await db.execute(sql`drop trigger block_retry_record on heartbeat_runs`);
    }
  });
});
