import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, agentWakeupRequests, authUsers, companies, companyMemberships, createDb, heartbeatRuns, issues } from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { heartbeatService } from "../services/heartbeat.ts";
import { runningProcesses } from "../adapters/index.ts";
import { HttpError } from "../errors.js";

const poison = vi.hoisted(() => ({ issueId: null as string | null, error: null as Error | null }));
const execute = vi.hoisted(() => vi.fn(async () => ({
  exitCode: 0, signal: null, timedOut: false, errorMessage: null, summary: "ok", provider: "test", model: "test-model",
})));
vi.mock("../adapters/index.ts", async () => {
  const actual = await vi.importActual<typeof import("../adapters/index.ts")>("../adapters/index.ts");
  return { ...actual, getServerAdapter: vi.fn(() => ({ supportsLocalAgentJwt: false, execute })) };
});
// One claim gate throws for one task only: a stand-in for a run whose own data breaks its claim.
vi.mock("../services/budgets.ts", async () => {
  const actual = await vi.importActual<typeof import("../services/budgets.ts")>("../services/budgets.ts");
  return { ...actual, budgetService: (...args: Parameters<typeof actual.budgetService>) => {
    const service = actual.budgetService(...args);
    return { ...service, getInvocationBlock: async (...call: Parameters<typeof service.getInvocationBlock>) => {
      if (poison.error && call[2]?.issueId === poison.issueId) throw poison.error;
      return service.getInvocationBlock(...call);
    } };
  } };
});

describe("AUDIT F3: one failing claim and the rest of the queue", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let heartbeat!: ReturnType<typeof heartbeatService>;
  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("audit-f3-");
    db = createDb(tempDb.connectionString);
    heartbeat = heartbeatService(db);
  }, 60_000);
  afterEach(async () => {
    poison.error = null;
    await heartbeat.drainActiveRunExecutions();
    execute.mockClear(); runningProcesses.clear();
    await db.execute(sql`truncate table ${companies} cascade`);
  });
  afterAll(async () => { await tempDb?.cleanup(); });

  async function seed() {
    const companyId = randomUUID(), agentId = randomUUID(), userId = `u-${randomUUID()}`;
    await db.insert(companies).values({ id: companyId, name: "Audit", status: "active",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`, requireBoardApprovalForNewAgents: false });
    await db.insert(authUsers).values({ id: userId, name: "Owner", email: `${userId}@paperclip.test`,
      createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: userId,
      status: "active", membershipRole: "owner" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Agent", role: "engineer", status: "idle",
      adapterType: "codex_local", adapterConfig: {}, permissions: {},
      runtimeConfig: { heartbeat: { enabled: true, intervalSec: 3600, wakeOnDemand: true, maxConcurrentRuns: 1 } } });
    const queue = async (ageMs: number) => {
      const issueId = randomUUID(), runId = randomUUID(), wakeupRequestId = randomUUID();
      await db.insert(issues).values({ id: issueId, companyId, title: "Task", status: "todo",
        assigneeAgentId: agentId, responsibleUserId: userId });
      await db.insert(agentWakeupRequests).values({ id: wakeupRequestId, companyId, agentId, source: "on_demand",
        triggerDetail: "manual", status: "queued", runId, requestedByActorType: "user", requestedByActorId: userId,
        payload: { manualUserWake: true, issueId } });
      await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, invocationSource: "on_demand",
        triggerDetail: "manual", status: "queued", wakeupRequestId, contextSnapshot: { issueId },
        createdAt: new Date(Date.now() - ageMs) });
      return { issueId, runId };
    };
    return { queue };
  }
  const status = async (id: string) => (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, id)))[0]!.status;
  async function passes(n: number) {
    const errors: string[] = [];
    for (let i = 0; i < n; i += 1) {
      await heartbeat.resumeQueuedRuns().catch((e: Error) => errors.push(e.message));
      await heartbeat.drainActiveRunExecutions();
    }
    return errors;
  }

  it("control: both queued runs execute when nothing fails", async () => {
    const { queue } = await seed();
    const a = await queue(60_000), b = await queue(30_000);
    expect(await passes(2)).toEqual([]);
    expect([await status(a.runId), await status(b.runId)]).toEqual(["succeeded", "succeeded"]);
  });

  it("control: a 4xx rejection leaves the run queued and runs the one behind it", async () => {
    const { queue } = await seed();
    const a = await queue(60_000), b = await queue(30_000);
    poison.issueId = a.issueId; poison.error = new HttpError(409, "conflicting claim");
    expect(await passes(3)).toEqual([]);
    expect([await status(a.runId), await status(b.runId)]).toEqual(["queued", "succeeded"]);
  });

  it("defect: an unexpected claim error must not stall the run behind it", async () => {
    const { queue } = await seed();
    const a = await queue(60_000), b = await queue(30_000);
    poison.issueId = a.issueId; poison.error = new Error("unexpected claim failure");
    const errors = await passes(5);
    console.log("F3:", JSON.stringify({ errors: errors.length, first: errors[0], executions: execute.mock.calls.length,
      poisoned: await status(a.runId), healthy: await status(b.runId) }));
    expect(await status(b.runId)).toBe("succeeded");
  });
});
