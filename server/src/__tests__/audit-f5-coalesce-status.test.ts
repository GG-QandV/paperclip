import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { agents, agentWakeupRequests, authUsers, companies, companyMemberships, createDb, heartbeatRuns } from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { heartbeatService } from "../services/heartbeat.ts";

describe("AUDIT F5: coalescing an unscoped wake into a run that changes meanwhile", () => {
  let db!: ReturnType<typeof createDb>;
  let locker!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let heartbeat!: ReturnType<typeof heartbeatService>;
  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("audit-f5-");
    db = createDb(tempDb.connectionString);
    locker = createDb(tempDb.connectionString);
    heartbeat = heartbeatService(db);
  }, 60_000);
  afterEach(async () => { await db.execute(sql`truncate table ${companies} cascade`); });
  afterAll(async () => { await tempDb?.cleanup(); });

  async function seed() {
    const companyId = randomUUID(), agentId = randomUUID(), runId = randomUUID(), userId = `u-${randomUUID()}`;
    await db.insert(companies).values({ id: companyId, name: "Audit", status: "active", defaultResponsibleUserId: userId,
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`, requireBoardApprovalForNewAgents: false });
    await db.insert(authUsers).values({ id: userId, name: "Owner", email: `${userId}@paperclip.test`,
      createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: userId,
      status: "active", membershipRole: "owner" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Agent", role: "engineer", status: "idle",
      adapterType: "codex_local", adapterConfig: {}, permissions: {},
      runtimeConfig: { heartbeat: { enabled: true, intervalSec: 3600, wakeOnDemand: true, maxConcurrentRuns: 1 } } });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, invocationSource: "automation",
      status: "scheduled_retry", scheduledRetryAt: new Date(Date.now() + 3_600_000), responsibleUserId: userId,
      contextSnapshot: {} });
    const wake = (marker: string) => heartbeat.wakeup(agentId, { source: "automation", triggerDetail: "system",
      reason: "audit_signal", requestedByActorType: "system", requestedByActorId: "audit",
      contextSnapshot: { [marker]: true } });
    return { runId, agentId, wake };
  }
  const row = async (id: string) => (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, id)))[0]!;
  const receipts = (agentId: string) => db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, agentId));
  async function blockedWriters(min: number) {
    for (let i = 0; i < 200; i += 1) {
      const result = await db.execute(sql`select count(*)::int as n from pg_stat_activity
        where wait_event_type = 'Lock' and datname = current_database()`);
      if (Number((Array.from(result as unknown as Iterable<{ n: number }>))[0]!.n) >= min) return true;
      await new Promise((r) => setTimeout(r, 50));
    }
    return false;
  }

  it("control: the wake is merged into the waiting run", async () => {
    const f = await seed();
    await f.wake("first");
    expect((await row(f.runId)).contextSnapshot).toMatchObject({ first: true });
    expect((await receipts(f.agentId)).map((r) => [r.status, r.runId])).toEqual([["coalesced", f.runId]]);
  });

  it("defect: a wake must not be absorbed by a run that finished meanwhile", async () => {
    const f = await seed();
    let pending!: Promise<unknown>;
    let blocked = false;
    await locker.transaction(async (tx) => {
      await tx.execute(sql`select 1 from heartbeat_runs where id = ${f.runId} for update`);
      pending = f.wake("late");
      blocked = await blockedWriters(1);
      await tx.update(heartbeatRuns).set({ status: "cancelled", finishedAt: new Date() }).where(eq(heartbeatRuns.id, f.runId));
    });
    await pending;
    const all = await receipts(f.agentId);
    console.log("F5 finished:", JSON.stringify({ blocked, run: (await row(f.runId)).status,
      receipts: all.map((r) => ({ status: r.status, sameRun: r.runId === f.runId })) }));
    expect(blocked).toBe(true);
    expect(all.filter((r) => r.status === "coalesced" && r.runId === f.runId)).toEqual([]);
  });

  it("defect: two concurrent merges must keep both payloads", async () => {
    const f = await seed();
    let pending!: Promise<unknown>;
    let blocked = false;
    await locker.transaction(async (tx) => {
      await tx.execute(sql`select 1 from heartbeat_runs where id = ${f.runId} for update`);
      pending = Promise.all([f.wake("alpha"), f.wake("beta")]);
      blocked = await blockedWriters(2);
    });
    await pending;
    const snapshot = (await row(f.runId)).contextSnapshot as Record<string, unknown>;
    console.log("F5 concurrent:", JSON.stringify({ blocked, alpha: snapshot.alpha, beta: snapshot.beta }));
    expect(snapshot).toMatchObject({ alpha: true, beta: true });
  });
});
