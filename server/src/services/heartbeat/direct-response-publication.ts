import { and, asc, eq, gt, sql } from "drizzle-orm";
import { heartbeatRuns, type Db } from "@paperclipai/db";
import type { createDeliveryWorkCoordinator } from "../delivery-work-coordinator.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "../delivery-work-notifications.js";
import { registerScopedDeadlineWork } from "../scoped-deadline-work.js";
import { logActivity } from "../activity-log.js";
import { appendHeartbeatRunEvent } from "../heartbeat-run-events.js";
import { logger } from "../../middleware/logger.js";

/**
 * Durable publication of a direct-adapter run's final reply to its task.
 *
 * The run turns `succeeded` before the reply comment is written. A receipt is
 * saved in that same status write and removed by the write that records the
 * presentation decision, so a failed write or a stopped process leaves durable
 * evidence that a reply is still owed. Native runs have their own receipt
 * (`native-response-publication-receipt.ts`).
 */
export const DIRECT_RESPONSE_PUBLICATION_KEY = "directResponsePublication";
export const DIRECT_RESPONSE_PUBLICATION_FAILED = "direct_response_publication_failed";
export const DIRECT_RESPONSE_PUBLICATION_MAX_ATTEMPTS = 6;
/** Time the finalizing process has before the worker treats the reply as orphaned. */
const FINALIZATION_GRACE_MS = 60_000;
const RETRY_DELAYS_MS = [2_000, 30_000, 60_000, 120_000, 240_000];

type Receipt = { state: "pending" | "retrying" | "failed"; attempts: number; nextAttemptAt: string | null; lastError?: string | null };
export type DirectResponsePublicationScope = { companyId: string; runId?: string };

export function pendingDirectResponsePublication(now = Date.now()): Receipt {
  return { state: "pending", attempts: 0, nextAttemptAt: new Date(now + FINALIZATION_GRACE_MS).toISOString() };
}

export function readOwedDirectResponsePublication(resultJson: unknown): Receipt | null {
  if (!resultJson || typeof resultJson !== "object") return null;
  const receipt = (resultJson as Record<string, unknown>)[DIRECT_RESPONSE_PUBLICATION_KEY] as Receipt | undefined;
  return receipt?.state === "pending" || receipt?.state === "retrying" ? receipt : null;
}

export async function notifyDirectResponsePublication(db: Db, scope: DirectResponsePublicationScope) {
  await db.transaction(async tx => {
    await notifyDeliveryWork(tx, DELIVERY_QUEUES.directResponsePublication, JSON.stringify(scope));
  });
}

/** Count one failed attempt. Returns the next due time, or null when nothing more will be tried. */
export async function recordDirectResponsePublicationFailure(db: Db, input: {
  companyId: string; runId: string; issueId: string; error: unknown;
}): Promise<number | null> {
  const lastError = (input.error instanceof Error ? input.error.message : String(input.error)).slice(0, 500);
  return db.transaction(async transaction => {
    const tx = transaction as unknown as Db;
    const [run] = await tx.select({ agentId: heartbeatRuns.agentId, resultJson: heartbeatRuns.resultJson })
      .from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.id, input.runId), eq(heartbeatRuns.companyId, input.companyId)))
      .for("update");
    const owed = readOwedDirectResponsePublication(run?.resultJson);
    if (!run || !owed) return null;
    const attempts = owed.attempts + 1;
    const exhausted = attempts >= DIRECT_RESPONSE_PUBLICATION_MAX_ATTEMPTS;
    const nextAttemptAt = exhausted ? null : Date.now() + RETRY_DELAYS_MS[attempts - 1]!;
    const receipt: Receipt = { state: exhausted ? "failed" : "retrying", attempts, lastError,
      nextAttemptAt: nextAttemptAt === null ? null : new Date(nextAttemptAt).toISOString() };
    await tx.update(heartbeatRuns).set({
      resultJson: sql`coalesce(${heartbeatRuns.resultJson}, '{}'::jsonb)
        || jsonb_build_object(${DIRECT_RESPONSE_PUBLICATION_KEY}::text, ${JSON.stringify(receipt)}::jsonb)`,
      updatedAt: new Date(),
    }).where(eq(heartbeatRuns.id, input.runId));
    await appendHeartbeatRunEvent(tx, {
      companyId: input.companyId, runId: input.runId, agentId: run.agentId,
      eventType: exhausted ? "run.response_publication.failed" : "run.response_publication.retrying",
      stream: "system", level: exhausted ? "error" : "warn",
      message: exhausted
        ? `The final reply could not be published to the task after ${attempts} attempts`
        : `Final reply publication failed; retry ${attempts + 1} of ${DIRECT_RESPONSE_PUBLICATION_MAX_ATTEMPTS} is scheduled`,
      payload: { attempts, ...(exhausted ? { reasonCode: DIRECT_RESPONSE_PUBLICATION_FAILED } : {}) },
    });
    if (exhausted) {
      await logActivity(tx, {
        companyId: input.companyId, actorType: "system", actorId: "direct-response-publication",
        action: "issue.response_publication_failed", entityType: "issue", entityId: input.issueId,
        agentId: run.agentId, runId: input.runId,
        details: { runId: input.runId, reasonCode: DIRECT_RESPONSE_PUBLICATION_FAILED, attempts, lastError },
      });
    }
    return nextAttemptAt;
  });
}

export function registerDirectResponsePublicationWork(db: Db,
  coordinator: ReturnType<typeof createDeliveryWorkCoordinator>, canRun: () => boolean,
  publish: (runId: string) => Promise<void>) {
  type Entry = { id: string; companyId: string; dueAt: number };
  // Matches the partial index predicate on heartbeat_runs.
  const owed = sql`${heartbeatRuns.resultJson} #>> '{directResponsePublication,state}' in ('pending', 'retrying')`;
  const select = (where: ReturnType<typeof and>) => db.select({
    id: heartbeatRuns.id, companyId: heartbeatRuns.companyId,
    issueId: sql<string>`${heartbeatRuns.contextSnapshot} ->> 'issueId'`,
    nextAttemptAt: sql<string | null>`${heartbeatRuns.resultJson} #>> '{directResponsePublication,nextAttemptAt}'`,
  }).from(heartbeatRuns).where(where).orderBy(asc(heartbeatRuns.id)).limit(100);
  const dueAt = (value: string | null) => (value ? Date.parse(value) : 0) || 0;

  async function load(scope?: DirectResponsePublicationScope, signal?: AbortSignal): Promise<Entry[]> {
    const entries: Entry[] = [];
    let after: string | undefined;
    while (canRun() && !signal?.aborted) {
      const rows = await select(and(owed,
        scope ? eq(heartbeatRuns.companyId, scope.companyId) : undefined,
        scope?.runId ? eq(heartbeatRuns.id, scope.runId) : undefined,
        after ? gt(heartbeatRuns.id, after) : undefined));
      for (const row of rows) entries.push({ id: row.id, companyId: row.companyId, dueAt: dueAt(row.nextAttemptAt) });
      if (rows.length < 100) return entries;
      after = rows[rows.length - 1]!.id;
    }
    throw new Error("Direct response publication discovery stopped");
  }

  async function check(entry: Entry): Promise<Entry | null> {
    const [row] = await select(and(owed, eq(heartbeatRuns.id, entry.id)));
    if (!row) return null;
    if (dueAt(row.nextAttemptAt) > Date.now()) return { ...entry, dueAt: dueAt(row.nextAttemptAt) };
    try {
      await publish(entry.id);
      return null;
    } catch (error) {
      logger.warn({ err: error, runId: entry.id, issueId: row.issueId }, "failed to republish a run's final reply");
      const next = await recordDirectResponsePublicationFailure(db,
        { companyId: entry.companyId, runId: entry.id, issueId: row.issueId, error });
      return next === null ? null : { ...entry, dueAt: next };
    }
  }

  return registerScopedDeadlineWork(coordinator, {
    queue: DELIVERY_QUEUES.directResponsePublication,
    decodeScope: (hint: string): DirectResponsePublicationScope | undefined => hint === "*" ? undefined : JSON.parse(hint),
    matches: (entry: Entry, scope?: DirectResponsePublicationScope) =>
      !scope || entry.companyId === scope.companyId && (!scope.runId || entry.id === scope.runId),
    load,
    check: (entry: Entry) => {
      if (!canRun()) throw new Error("Direct response publication paused");
      return check(entry);
    },
  }, canRun);
}
