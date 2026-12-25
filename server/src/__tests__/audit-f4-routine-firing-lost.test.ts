import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb, projects, routineRuns, routines, routineTriggers } from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { routineService } from "../services/routines.ts";

describe("AUDIT F4: a failure between advancing nextRunAt and creating the run", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  const fault = { transactions: 0 };
  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("audit-f4-");
    db = createDb(tempDb.connectionString);
  }, 60_000);
  afterEach(async () => {
    fault.transactions = 0;
    await db.execute(`truncate table companies cascade` as never);
  });
  afterAll(async () => { await tempDb?.cleanup(); });

  // The connection drops when dispatch opens its transaction; everything else works.
  const flakyDb = () => new Proxy(db, { get(target, prop) {
    if (prop === "transaction" && fault.transactions > 0) {
      return async () => { fault.transactions -= 1; throw new Error("Connection terminated unexpectedly"); };
    }
    const value = Reflect.get(target, prop);
    return typeof value === "function" ? value.bind(target) : value;
  } }) as typeof db;

  async function seed(count: number, catchUpPolicy: "skip_missed" | "enqueue_missed_with_cap" = "skip_missed",
    cron = "0 0 * * *", due = new Date("2026-01-01T00:00:00Z")) {
    const companyId = randomUUID(), agentId = randomUUID(), projectId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Audit", defaultResponsibleUserId: randomUUID(),
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`, requireBoardApprovalForNewAgents: false });
    await db.insert(agents).values({ id: agentId, companyId, name: "Agent", role: "engineer", status: "active",
      adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} });
    await db.insert(projects).values({ id: projectId, companyId, name: "P", status: "in_progress" });
    const svc = routineService(flakyDb(), { runtimeEnv: {}, heartbeat: { wakeup: async () => null } });
    const triggers: string[] = [];
    for (let i = 0; i < count; i += 1) {
      const routine = await svc.create(companyId, { projectId, goalId: null, parentIssueId: null, title: `r${i}`,
        description: "d", assigneeAgentId: agentId, priority: "medium", status: "active",
        concurrencyPolicy: "always_enqueue", catchUpPolicy, variables: [] }, {});
      const { trigger } = await svc.createTrigger(routine.id,
        { kind: "schedule", enabled: true, cronExpression: cron, timezone: "UTC" }, { requester: null });
      await db.update(routineTriggers).set({ nextRunAt: new Date(due.getTime() + i) }).where(eq(routineTriggers.id, trigger.id));
      triggers.push(trigger.id);
    }
    return { svc, triggers };
  }
  const nextRunAt = async (id: string) => (await db.select().from(routineTriggers).where(eq(routineTriggers.id, id)))[0]!.nextRunAt!;
  const runs = () => db.select().from(routineRuns);
  const now = new Date("2026-01-01T00:05:00Z");

  it("control: a due schedule produces a run record", async () => {
    const { svc } = await seed(1);
    expect(await svc.tickScheduledTriggers(now)).toEqual({ triggered: 1 });
    expect(await runs()).toHaveLength(1);
  });

  it("control: missed hourly firings are all caught up", async () => {
    const { svc } = await seed(1, "enqueue_missed_with_cap", "0 * * * *", new Date("2025-12-31T21:00:00Z"));
    await svc.tickScheduledTriggers(now);
    expect(await runs()).toHaveLength(4);
  });

  it("defect: a failed firing must leave a record or stay due", async () => {
    const { svc, triggers } = await seed(1);
    fault.transactions = 1;
    await svc.tickScheduledTriggers(now).catch(() => undefined);
    const stillDue = (await nextRunAt(triggers[0]!)) <= now;
    await svc.tickScheduledTriggers(now);
    console.log("F4 single:", JSON.stringify({ records: (await runs()).length, stillDue, next: await nextRunAt(triggers[0]!) }));
    expect((await runs()).length).toBeGreaterThan(0);
  });

  it("defect: catch-up firings must survive one failure", async () => {
    const { svc } = await seed(1, "enqueue_missed_with_cap", "0 * * * *", new Date("2025-12-31T21:00:00Z"));
    fault.transactions = 1;
    await svc.tickScheduledTriggers(now).catch(() => undefined);
    await svc.tickScheduledTriggers(now);
    console.log("F4 catch-up:", JSON.stringify({ expected: 4, records: (await runs()).length }));
    expect(await runs()).toHaveLength(4);
  });

  it("probe: a failing row also aborts the rest of the tick", async () => {
    const { svc, triggers } = await seed(2);
    fault.transactions = 1;
    const error = await svc.tickScheduledTriggers(now).then(() => null, (e: Error) => e.message);
    console.log("F4 two rows:", JSON.stringify({ error, records: (await runs()).length,
      secondStillDue: (await nextRunAt(triggers[1]!)) <= now }));
  });
});
