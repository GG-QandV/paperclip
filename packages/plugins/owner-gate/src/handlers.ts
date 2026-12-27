// Owner-gate event/route/job handlers (SPEC-001 §3.1, §3.5).
// Pure logic lives in ./logic/*; this module wires it to the plugin SDK ctx
// and is exercised directly by tests with a fake ctx.
import type { PluginContext, PluginEvent } from "@paperclipai/plugin-sdk";
import { authorizeStagePost } from "./logic/auth.js";
import { parseGateConfig, type GateConfig } from "./logic/config.js";
import {
  parseReport,
  validateReport,
  type ReportData,
} from "./logic/report.js";
import {
  applyStage,
  autoControllerStages,
  beginReturnCycle,
  RETURN_BY,
  isPreviousCycleRun,
  isGateStage,
  overdue,
  reconcileRunRow,
  stageForEvent,
  type GateStage,
  type GateThresholds,
  type StageMap,
  stageThreshold,
  type HeartbeatRunRow,
} from "./logic/stages.js";
import {
  classifyTaskDoc,
  hasGateLine,
  parseThresholdMin,
  type TaskHashRecord,
} from "./logic/task.js";
import { appendTrap, makeTrap, trapsSince, type Trap } from "./logic/traps.js";

export type GateCtx = Pick<PluginContext, "state" | "issues" | "config" | "logger" | "db">;

interface KnownIssue {
  issueId: string;
  companyId: string;
}

interface IssueMeta {
  taskThresholdMin: number | null;
}

interface ReportMeta {
  at: string;
  runId: string | null;
  completion: number | null;
  statusAfter: string | null;
  violations: string[];
}

interface RunRecord {
  startedAt: string;
  finishedAt?: string;
  status?: string;
}

const STAGES_KEY = "gate.stages";
const TRAPS_KEY = "gate.traps";
const TASK_HASH_KEY = "gate.taskHash";
const REPORT_META_KEY = "gate.reportMeta";
const META_KEY = "gate.meta";
const RUNS_KEY = "gate.runs";
const KNOWN_ISSUES_KEY = "gate.knownIssues";
const COMMENTED_KEY = "gate.commented";

// The host cuts an API request off after 30 s. GET overdue does its optional
// work (missed reconcile, closed issues) within these limits and carries on
// from the same place in the next request.
const RECONCILE_BUDGET_MS = 8_000;
const OVERDUE_BUDGET_MS = 18_000;
/** A settled closed issue is read again after this long, in case its events were lost. */
const SETTLED_TTL_MS = 60 * 60_000;
const OPEN_STATUSES = "todo,in_progress,in_review,blocked";
const ISSUE_PAGE = 200;
/** The full issue list is read again after this long; events add new issues in between. */
const ISSUE_INDEX_TTL_MS = 60 * 60_000;
const TRAP_READS_AT_ONCE = 20;
const TERMINAL_RUN_STATUSES = new Set(["succeeded", "failed", "cancelled", "timed_out"]);

function isInvocationScopeError(err: unknown): boolean {
  return err instanceof Error && err.message.includes("Missing or unknown invocation scope");
}
const COMMENT_EXEMPT_KINDS = new Set<Trap["kind"]>(["overdue", "stage_auth_denied"]);
const CLOSED_WITHOUT_REPORT_DETAIL = "issue reached done without a recorded report stage";

/** Per-pass cache of issue status/updatedAt (TASK-011): one ctx.issues.get per issue per pass. */
type IssueStatusCache = Map<string, Promise<{ status: string | null; updatedAt: string | null }>>;

function asRecord(value: unknown): Record<string, unknown> {
  return value != null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

function toIso(value: unknown): string | null {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : new Date(parsed).toISOString();
  }
  return null;
}

export interface GateApiRequestInput {
  routeKey: string;
  method: string;
  path: string;
  params: Record<string, string>;
  query: Record<string, string | string[]>;
  body: unknown;
  actor: {
    actorType: "user" | "agent";
    actorId: string;
    agentId?: string | null;
    userId?: string | null;
    runId?: string | null;
  };
  companyId: string;
  headers: Record<string, string>;
}

export interface GateApiResponse {
  status?: number;
  body?: unknown;
}

/** Dedup key for an overdue trap detail, ignoring the growing minute count. */
function overdueKey(detail: string): string {
  const m = detail.match(/^stage (\S+) overdue by .*\(since (\S+)\)/);
  return m ? `${m[1]}|${m[2]}` : detail;
}

export function createGateHandlers(ctx: GateCtx, options?: { clock?: () => number }) {
  const clock = options?.clock ?? Date.now;
  const configCache = new Map<string, GateConfig>();

  // Closed issues with everything recorded -> when that was checked. In memory
  // only: a restarted worker checks them once more. Any event for the issue,
  // or its presence among the open ones, removes it.
  const settled = new Map<string, number>();
  /** Traps of settled issues, so that GET traps does not read them every time. */
  const settledTraps = new Map<string, Trap[]>();
  let trapWrites = 0;
  /** Last pending trap write per issue. See withTrapLock. */
  const trapLocks = new Map<string, Promise<unknown>>();

  /**
   * Traps are one stored list per issue, read and then written back. Events and
   * the reconcile run concurrently, so without a queue one write drops the other.
   */
  async function withTrapLock<T>(issueId: string, fn: () => Promise<T>): Promise<T> {
    const previous = trapLocks.get(issueId) ?? Promise.resolve();
    const current = previous.then(fn, fn);
    trapLocks.set(issueId, current);
    try {
      return await current;
    } finally {
      if (trapLocks.get(issueId) === current) trapLocks.delete(issueId);
    }
  }

  function isSettled(issueId: string): boolean {
    const at = settled.get(issueId);
    return at != null && clock() - at < SETTLED_TTL_MS;
  }

  function unsettle(issueId: string | null | undefined): void {
    if (!issueId) return;
    settled.delete(issueId);
    settledTraps.delete(issueId);
  }

  const nowIso = () => new Date().toISOString();

  async function getConfig(companyId?: string): Promise<GateConfig> {
    const key = companyId ?? "";
    const cached = configCache.get(key);
    if (cached) return cached;
    let parsed: GateConfig;
    try {
      parsed = parseGateConfig(await ctx.config.get(companyId));
    } catch (err) {
      ctx.logger.warn("owner-gate: failed to read config, using defaults", {
        error: err instanceof Error ? err.message : String(err),
      });
      // Not cached: a refused read must not pin the defaults.
      return parseGateConfig(null);
    }
    configCache.set(key, parsed);
    return parsed;
  }

  function clearConfigCache(): void {
    configCache.clear();
  }

  function issueState(issueId: string, stateKey: string) {
    return { scopeKind: "issue" as const, scopeId: issueId, stateKey };
  }

  async function getStages(issueId: string): Promise<StageMap> {
    const value = await ctx.state.get(issueState(issueId, STAGES_KEY));
    return asRecord(value) as StageMap;
  }

  async function setStages(issueId: string, stages: StageMap): Promise<void> {
    await ctx.state.set(issueState(issueId, STAGES_KEY), stages);
  }

  async function getTraps(issueId: string): Promise<Trap[]> {
    const value = await ctx.state.get(issueState(issueId, TRAPS_KEY));
    return Array.isArray(value) ? (value as Trap[]) : [];
  }

  async function getTrapsCached(issueId: string): Promise<Trap[]> {
    if (!isSettled(issueId)) return getTraps(issueId);
    const cached = settledTraps.get(issueId);
    if (cached) return cached;
    const writesBefore = trapWrites;
    const traps = await getTraps(issueId);
    // A trap written during the read may be missing from it.
    if (trapWrites === writesBefore && isSettled(issueId)) settledTraps.set(issueId, traps);
    return traps;
  }

  async function getMeta(issueId: string): Promise<IssueMeta> {
    const value = await ctx.state.get(issueState(issueId, META_KEY));
    const rec = asRecord(value);
    const t = rec.taskThresholdMin;
    return { taskThresholdMin: typeof t === "number" && Number.isFinite(t) ? t : null };
  }

  async function setMeta(issueId: string, meta: IssueMeta): Promise<void> {
    await ctx.state.set(issueState(issueId, META_KEY), meta);
  }

  /** Every issue of a company, read page by page. In memory: a restart reads it again. */
  interface IssueIndex {
    ids: Set<string>;
    readAt: number | null;
  }
  const issueIndexes = new Map<string, IssueIndex>();
  let companiesSeeded = false;

  function indexOf(companyId: string): IssueIndex {
    let index = issueIndexes.get(companyId);
    if (!index) {
      index = { ids: new Set(), readAt: null };
      issueIndexes.set(companyId, index);
    }
    return index;
  }

  function rememberIssue(issueId: string, companyId: string): void {
    if (issueId && companyId) indexOf(companyId).ids.add(issueId);
  }

  /** Companies to reconcile when no request names one. The old registry only seeds them. */
  async function knownCompanyIds(): Promise<string[]> {
    if (!companiesSeeded) {
      const stored = await ctx.state.get({ scopeKind: "instance", stateKey: KNOWN_ISSUES_KEY });
      for (const entry of Array.isArray(stored) ? (stored as KnownIssue[]) : []) {
        if (entry.companyId) indexOf(entry.companyId);
      }
      companiesSeeded = true;
    }
    return [...issueIndexes.keys()];
  }

  async function listIssueIds(companyId: string, statuses?: string): Promise<string[]> {
    const ids: string[] = [];
    for (let offset = 0; ; offset += ISSUE_PAGE) {
      // The host accepts comma-separated statuses; the SDK type names only one.
      const page = await ctx.issues.list({
        companyId,
        ...(statuses ? { status: statuses as "todo" } : {}),
        limit: ISSUE_PAGE,
        offset,
      });
      for (const issue of page) ids.push(issue.id);
      if (page.length < ISSUE_PAGE) return ids;
    }
  }

  /** Throws when the list cannot be read: a partial list must not look complete. */
  async function companyIssueIds(companyId: string): Promise<string[]> {
    const index = indexOf(companyId);
    if (index.readAt == null || clock() - index.readAt >= ISSUE_INDEX_TTL_MS) {
      const startedAt = clock();
      const before = new Set(index.ids);
      const listed = new Set(await listIssueIds(companyId));
      // Drop deleted issues, but keep those an event added during the read.
      for (const id of before) if (!listed.has(id)) index.ids.delete(id);
      for (const id of listed) index.ids.add(id);
      index.readAt = startedAt;
    }
    return [...index.ids];
  }

  async function recordTrap(
    issueId: string,
    companyId: string,
    trap: Trap,
    options?: { comment?: boolean },
  ): Promise<boolean> {
    const result = await withTrapLock(issueId, () => storeTrap(issueId, companyId, trap, options));
    // Outside the lock: a slow comment must not hold up the issue's other traps.
    if (result.comment) {
      try {
        await ctx.issues.createComment(issueId, `owner-gate trap \`${trap.kind}\`: ${trap.detail}`, companyId);
      } catch (err) {
        ctx.logger.warn(`owner-gate: failed to comment trap ${trap.kind} on ${issueId}`, {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return result.stored;
  }

  /** Call only through recordTrap, which holds the issue's trap lock. */
  async function storeTrap(
    issueId: string,
    companyId: string,
    trap: Trap,
    options?: { comment?: boolean },
  ): Promise<{ stored: boolean; comment: boolean }> {
    // Every persisted trap carries its issueId (TASK-010).
    const trapWithIssue: Trap = { ...trap, issueId: trap.issueId ?? issueId };
    trap = trapWithIssue;
    const traps = await getTraps(issueId);
    // Idempotent per (kind, runId): repeated events/jobs must not duplicate.
    if (
      trap.runId &&
      traps.some(
        (t) =>
          t.kind === trap.kind &&
          t.runId === trap.runId &&
          // The run-end event and the reconcile word the same missing report differently.
          (trap.kind === "no_report" || t.detail === trap.detail),
      )
    ) {
      return { stored: false, comment: false };
    }
    // Traps without a runId (stage_auth_denied, overdue, handoff_*, plugin_error)
    // dedup on (kind, detail) so a flooding caller cannot evict real traps.
    if (
      !trap.runId &&
      traps.some((t) => t.kind === trap.kind && !t.runId && t.detail === trap.detail)
    ) {
      return { stored: false, comment: false };
    }
    // Overdue detail embeds a growing minute count; dedup on (stage, sinceStage).
    if (
      trap.kind === "overdue" &&
      traps.some(
        (t) =>
          t.kind === "overdue" &&
          overdueKey(t.detail) === overdueKey(trap.detail) &&
          // A trap detected before this cycle's stage began is from an earlier cycle.
          (!trap.eventAt || Date.parse(t.at) >= Date.parse(trap.eventAt)),
      )
    ) {
      return { stored: false, comment: false };
    }
    await ctx.state.set(issueState(issueId, TRAPS_KEY), appendTrap(traps, trap));
    trapWrites++;
    settledTraps.delete(issueId);

    const wantComment = options?.comment ?? !COMMENT_EXEMPT_KINDS.has(trap.kind);
    if (wantComment && companyId) {
      // Comment-sent flags live in persisted state, not memory: a worker
      // restart / new handler instance must not resend the same comment.
      const dedupKey = `${trap.runId ?? "-"}:${trap.kind}`;
      const commentedRaw = asRecord(await ctx.state.get(issueState(issueId, COMMENTED_KEY)));
      const sent = Array.isArray(commentedRaw[dedupKey])
        ? new Set<string>(commentedRaw[dedupKey] as string[])
        : new Set<string>();
      if (!sent.has(dedupKey)) {
        sent.add(dedupKey);
        await ctx.state.set(issueState(issueId, COMMENTED_KEY), {
          ...commentedRaw,
          [dedupKey]: [...sent],
        });
        return { stored: true, comment: true };
      }
    }
    return { stored: true, comment: false };
  }

  async function applyStageToIssue(
    issueId: string,
    companyId: string,
    stage: GateStage,
    at: string,
    by: string,
  ): Promise<void> {
    const config = await getConfig(companyId);
    const stages = await getStages(issueId);
    const next = applyStage(stages, stage, at, by, stageThreshold(stage, config.thresholds));
    if (next !== stages) await setStages(issueId, next);
  }

  async function cachedIssueStatus(
    issueId: string,
    companyId: string,
    cache?: IssueStatusCache,
  ): Promise<{ status: string | null; updatedAt: string | null }> {
    const load = async () => {
      try {
        const issue = await ctx.issues.get(issueId, companyId);
        return {
          status: issue?.status ?? null,
          updatedAt: issue ? toIso(issue.updatedAt as unknown) : null,
        };
      } catch {
        return { status: null, updatedAt: null };
      }
    };
    if (!cache) return load();
    let pending = cache.get(issueId);
    if (!pending) {
      pending = load();
      cache.set(issueId, pending);
    }
    return pending;
  }

  /**
   * Plugin events can be lost, so before saying "no report" look at the document
   * itself. A report written in this cycle counts as the `recorded` stage.
   */
  async function syncReport(issueId: string, companyId: string): Promise<void> {
    const doc = await ctx.issues.documents.get(issueId, "report", companyId);
    const docAt = doc?.body ? toIso(doc.updatedAt as unknown) : null;
    if (!docAt) return;
    await processReportDoc(issueId, companyId, docAt, null);
    const start = (await getStages(issueId)).initiated;
    if (start?.by === RETURN_BY && Date.parse(docAt) < Date.parse(start.at)) return;
    await applyStageToIssue(issueId, companyId, "recorded", docAt, "reconcile");
  }

  /**
   * TASK-011: a done/cancelled issue is never overdue (executor or controller
   * stages). Backfills missing controller stages with by=auto:reconcile:<status>
   * at the issue's updatedAt, and raises closed_without_report once (recordTrap
   * dedup on kind+detail) when done without a recorded stage.
   */
  async function reconcileClosedIssue(
    issueId: string,
    companyId: string,
    stages: StageMap,
    thresholds: GateThresholds,
    cache?: IssueStatusCache,
  ): Promise<{ stages: StageMap; closed: boolean }> {
    const info = await cachedIssueStatus(issueId, companyId, cache);
    if (info.status !== "done" && info.status !== "cancelled") {
      return { stages, closed: false };
    }
    const at = info.updatedAt ?? nowIso();
    let current = stages;
    if (info.status === "done" && !current.recorded) {
      await syncReport(issueId, companyId);
      current = await getStages(issueId);
    }
    const result = autoControllerStages(current, info.status, at, thresholds, {
      byPrefix: "auto:reconcile",
    });
    if (result.stages !== stages) await setStages(issueId, result.stages);
    if (result.closedWithoutReport) {
      // Trap time is detection time (TASK-012 P1): watchdog's traps_since
      // cursor only sees traps with at = now. The issue event time is kept
      // separately in eventAt. Stage times above use the issue's updatedAt.
      await recordTrap(
        issueId,
        companyId,
        makeTrap(
          "closed_without_report",
          nowIso(),
          CLOSED_WITHOUT_REPORT_DETAIL,
          undefined,
          issueId,
          info.updatedAt ?? undefined,
        ),
      );
    }
    settled.set(issueId, clock());
    return { stages: result.stages, closed: true };
  }

  async function fetchTaskDocBody(issueId: string, companyId: string): Promise<string | null> {
    const doc = await ctx.issues.documents.get(issueId, "task", companyId);
    return doc?.body ?? null;
  }

  /** Handoff check (SPEC-001 §2/§3.2). `explicit` = POST task-hash re-baseline. */
  async function checkTaskDoc(
    issueId: string,
    companyId: string,
    at: string,
    runId?: string,
    options?: { explicit?: boolean; trapOnMismatch?: boolean },
  ): Promise<TaskHashRecord | null> {
    const body = await fetchTaskDocBody(issueId, companyId);
    const storedRaw = await ctx.state.get(issueState(issueId, TASK_HASH_KEY));
    const stored = (asRecord(storedRaw) as unknown as TaskHashRecord).sha256 ? (storedRaw as TaskHashRecord) : null;
    const verdict = classifyTaskDoc(options?.explicit ? null : stored, body, at);

    if (verdict.kind === "empty") {
      await recordTrap(issueId, companyId, makeTrap("handoff_empty", at, "task document is missing or empty", runId));
      return null;
    }

    if (body != null && !hasGateLine(body)) {
      await recordTrap(issueId, companyId, makeTrap("no_gate_line", at, "task document first line is not the GATE reminder", runId));
    }

    const thresholdMin = body != null ? parseThresholdMin(body) : null;
    if (thresholdMin != null) {
      await setMeta(issueId, { taskThresholdMin: thresholdMin });
    }

    if (verdict.kind === "mismatch" && options?.trapOnMismatch !== false) {
      await recordTrap(
        issueId,
        companyId,
        makeTrap(
          "handoff_mismatch",
          at,
          `task hash mismatch: stored ${verdict.stored.sha256.slice(0, 12)}…/${verdict.stored.bytes}B, current ${verdict.record.sha256.slice(0, 12)}…/${verdict.record.bytes}B`,
          runId,
        ),
      );
      return verdict.record;
    }

    if (verdict.kind === "stored_new" || options?.explicit) {
      await ctx.state.set(issueState(issueId, TASK_HASH_KEY), verdict.record);
    }
    return verdict.record;
  }

  async function processReportDoc(
    issueId: string,
    companyId: string,
    at: string,
    runId: string | null,
  ): Promise<{ data: ReportData | null; violations: string[] } | null> {
    const doc = await ctx.issues.documents.get(issueId, "report", companyId);
    if (!doc?.body) return null;
    const { data } = parseReport(doc.body);
    const violations = validateReport(data);
    const docAt = toIso(doc.updatedAt as unknown);
    const meta: ReportMeta = {
      at: docAt ?? at,
      runId,
      completion: data?.completion ?? null,
      statusAfter: data?.status_after ?? null,
      violations,
    };
    await ctx.state.set(issueState(issueId, REPORT_META_KEY), meta);

    // TASK-012 P1: trap at = detection time; the doc's own updatedAt (which
    // meta.at carries for run/report correlation) goes to eventAt.
    const detectedAt = nowIso();
    if (violations.length > 0) {
      await recordTrap(
        issueId,
        companyId,
        makeTrap(
          "report_contract",
          detectedAt,
          `report contract violations: ${violations.join(", ")}`,
          runId ?? undefined,
          undefined,
          docAt ?? undefined,
        ),
      );
    }
    if (data?.escalate === "judge") {
      await recordTrap(
        issueId,
        companyId,
        makeTrap("escalate_judge", detectedAt, "report escalates to judge", runId ?? undefined, undefined, docAt ?? undefined),
      );
    }
    return { data, violations };
  }

  async function getRuns(issueId: string): Promise<Record<string, RunRecord>> {
    const value = await ctx.state.get(issueState(issueId, RUNS_KEY));
    return asRecord(value) as Record<string, RunRecord>;
  }

  async function upsertRun(issueId: string, runId: string, patch: Partial<RunRecord>): Promise<RunRecord> {
    const runs = await getRuns(issueId);
    const current: RunRecord = runs[runId] ?? { startedAt: patch.startedAt ?? nowIso() };
    const next = { ...current, ...patch };
    runs[runId] = next;
    await ctx.state.set(issueState(issueId, RUNS_KEY), runs);
    return next;
  }

  async function pluginErrorTrap(issueId: string | null, companyId: string | null, err: unknown, at: string): Promise<void> {
    ctx.logger.error("owner-gate handler error", {
      error: err instanceof Error ? err.message : String(err),
    });
    if (issueId && companyId) {
      try {
        await recordTrap(
          issueId,
          companyId,
          makeTrap("plugin_error", at, err instanceof Error ? err.message : String(err)),
          { comment: false },
        );
      } catch {
        // Logging already happened; a failed trap write must not mask the original error.
      }
    }
  }

  // -------------------------------------------------------------------------
  // Events
  // -------------------------------------------------------------------------

  async function handleEvent(event: PluginEvent): Promise<void> {
    const at = event.occurredAt || nowIso();
    const payload = asRecord(event.payload);
    const companyId = event.companyId;
    let issueId: string | null = null;
    try {
      switch (event.eventType) {
        case "issue.created": {
          issueId = asString(event.entityId);
          if (!issueId) return;
          rememberIssue(issueId, companyId);
          await applyStageToIssue(issueId, companyId, "initiated", at, asString(event.actorId) ?? "system");
          // Baseline the task hash when the doc already exists; traps are left
          // to checked_out / explicit task-hash (controller may write task later).
          const body = await fetchTaskDocBody(issueId, companyId);
          if (body && body.trim() !== "") {
            const storedRaw = await ctx.state.get(issueState(issueId, TASK_HASH_KEY));
            if (!asRecord(storedRaw).sha256) {
              await checkTaskDoc(issueId, companyId, at, undefined, { trapOnMismatch: false });
            }
          }
          return;
        }

        case "issue.checked_out": {
          issueId = asString(event.entityId);
          if (!issueId) return;
          rememberIssue(issueId, companyId);
          await applyStageToIssue(issueId, companyId, "started", at, asString(event.actorId) ?? "executor");
          const runId = asString(payload.runId) ?? undefined;
          await checkTaskDoc(issueId, companyId, at, runId);
          return;
        }

        case "issue.document.created":
        case "issue.document.updated": {
          issueId = asString(event.entityId);
          if (!issueId) return;
          const key = asString(payload.key);
          const runId = asString(payload.runId);
          rememberIssue(issueId, companyId);
          if (key === "task") {
            const storedRaw = await ctx.state.get(issueState(issueId, TASK_HASH_KEY));
            if (!asRecord(storedRaw).sha256) {
              await checkTaskDoc(issueId, companyId, at, runId ?? undefined);
            }
            return;
          }
          if (key === "report") {
            await applyStageToIssue(issueId, companyId, "recorded", at, asString(event.actorId) ?? "executor");
            await processReportDoc(issueId, companyId, at, runId);
          }
          return;
        }

        case "agent.run.started": {
          const runId = asString(payload.runId) ?? asString(event.entityId);
          issueId = asString(payload.issueId);
          if (!issueId || !runId) return;
          rememberIssue(issueId, companyId);
          await applyStageToIssue(issueId, companyId, "started", at, asString(payload.agentId) ?? "executor");
          await upsertRun(issueId, runId, { startedAt: at, status: "running" });
          return;
        }

        case "agent.run.finished":
        case "agent.run.failed":
        case "agent.run.cancelled": {
          const runId = asString(payload.runId) ?? asString(event.entityId);
          issueId = asString(payload.issueId);
          if (!issueId || !runId) return;
          rememberIssue(issueId, companyId);
          const by = asString(payload.agentId) ?? "executor";
          const run = await upsertRun(issueId, runId, {
            startedAt: asString(payload.startedAt) ?? at,
            finishedAt: at,
            status: asString(payload.status) ?? event.eventType,
          });
          // A run that outlives a return must not close the new cycle's stage.
          if (!isPreviousCycleRun(await getStages(issueId), run.startedAt)) {
            await applyStageToIssue(issueId, companyId, "executed", at, by);
          }

          if (event.eventType === "agent.run.failed") {
            const errorText = asString(payload.error) ?? "run failed";
            const errorCode = asString(payload.errorCode);
            await recordTrap(
              issueId,
              companyId,
              makeTrap("run_failed", at, errorCode ? `${errorCode}: ${errorText}` : errorText, runId),
            );
          }

          // Authoritative report check at run end (avoids event-order races).
          await processReportDoc(issueId, companyId, at, runId);
          const metaRaw = await ctx.state.get(issueState(issueId, REPORT_META_KEY));
          const reportMeta = asRecord(metaRaw) as unknown as ReportMeta;
          const runStartedAt = Date.parse(run.startedAt);
          const reportAt = reportMeta.at ? Date.parse(reportMeta.at) : NaN;

          if (Number.isNaN(reportAt) || reportAt < runStartedAt) {
            await recordTrap(
              issueId,
              companyId,
              makeTrap("no_report", at, `run ${runId} ended without a report update`, runId),
            );
          } else {
            // Report exists for this run: disposition check.
            const issue = await ctx.issues.get(issueId, companyId);
            if (issue && issue.status === "in_progress") {
              await recordTrap(
                issueId,
                companyId,
                makeTrap(
                  "report_without_disposition",
                  at,
                  "report updated but issue is still in_progress after run end",
                  runId,
                ),
              );
            }
          }
          return;
        }

        case "issue.updated": {
          // TASK-010: terminal status (done/cancelled) implies the controller
          // stages; in_review means we still wait for the controller.
          issueId = asString(event.entityId) ?? asString(payload.issueId);
          if (!issueId) return;
          rememberIssue(issueId, companyId);
          const changes = asRecord(payload.changes);
          const statusChange = asRecord(changes.status);
          let status =
            asString(payload.status) ?? asString(statusChange.to) ?? asString(statusChange.status);
          if (!status) {
            // Payload without status fields: fall back to the issue lookup.
            const issue = await ctx.issues.get(issueId, companyId).catch(() => null);
            status = issue?.status ?? null;
          }
          const config = await getConfig(companyId);
          if (status === "done" && !(await getStages(issueId)).recorded) {
            await syncReport(issueId, companyId);
          }
          const storedStages = await getStages(issueId);
          // Only an explicit status change is a return; a comment on a todo
          // issue also arrives as issue.updated.
          const explicitStatus =
            asString(payload.status) ?? asString(statusChange.to) ?? asString(statusChange.status);
          const previousStatus =
            asString(asRecord(payload._previous).status) ?? asString(statusChange.from);
          const currentStages = beginReturnCycle(storedStages, explicitStatus, previousStatus, at);
          if (currentStages !== storedStages) await setStages(issueId, currentStages);
          const result = autoControllerStages(currentStages, status, at, config.thresholds);
          if (result.stages !== currentStages) await setStages(issueId, result.stages);
          if (result.closedWithoutReport) {
            // TASK-012 P1: at = detection time; the event time goes to eventAt.
            await recordTrap(
              issueId,
              companyId,
              makeTrap(
                "closed_without_report",
                nowIso(),
                CLOSED_WITHOUT_REPORT_DETAIL,
                undefined,
                issueId,
                at,
              ),
            );
          }
          return;
        }

        default: {
          const stage = stageForEvent(event.eventType);
          if (stage && event.entityId) {
            issueId = event.entityId;
            rememberIssue(issueId, companyId);
            await applyStageToIssue(issueId, companyId, stage, at, asString(event.actorId) ?? "system");
          }
          return;
        }
      }
    } catch (err) {
      await pluginErrorTrap(issueId, companyId || null, err, at);
    }
  }

  // -------------------------------------------------------------------------
  // Reconcile job (SPEC-001 §3.1 P3)
  // -------------------------------------------------------------------------

  // The host refuses a job's calls for up to 15 minutes after any event (event
  // invocations expire by TTL), so on a busy company the scheduled pass is
  // refused. The missed pass then runs inside the watchdog's next GET overdue,
  // which carries a company scope of its own.
  let reconcileMissed = false;
  let reconcileRunning = false;
  /** Finished runs already reconciled; a pass that ran out of time skips them. */
  let handledRuns = new Set<string>();

  /**
   * A refused pass also runs right after the next event, inside that event's
   * company scope, so it does not depend on the watchdog being alive.
   */
  async function handleEventThenMissed(event: PluginEvent): Promise<void> {
    const eventIssues = [event.entityId, asString(asRecord(event.payload).issueId)];
    eventIssues.forEach(unsettle);
    await handleEvent(event);
    // Again: a pass running meanwhile may have settled it on the old status.
    eventIssues.forEach(unsettle);
    if (reconcileMissed) await handleJob();
  }

  /** GET overdue passes scan = false, because it scans its own company right after. */
  async function handleJob(scan = true): Promise<void> {
    // One pass at a time: events arriving during a pass must not start more.
    if (reconcileRunning) return;
    reconcileRunning = true;
    try {
      // An unfinished pass continues in the next event or overdue request.
      const deadline = clock() + RECONCILE_BUDGET_MS;
      let complete = await reconcileRuns(deadline);
      if (scan) {
        for (const companyId of await knownCompanyIds()) {
          if (complete) complete = (await scanIssues(companyId, deadline)).complete;
        }
      }
      reconcileMissed = !complete;
    } catch (err) {
      if (isInvocationScopeError(err)) {
        reconcileMissed = true;
        ctx.logger.info("owner-gate: reconcile deferred to the next overdue request");
        return;
      }
      ctx.logger.error("owner-gate: reconcile job failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      reconcileRunning = false;
    }
  }

  /** Returns false when the deadline came before everything was checked. */
  async function reconcileRuns(deadline: number): Promise<boolean> {
    const at = nowIso();
    // TASK-012 P3: thresholds are per-company. getConfig caches per
    // companyId, so each row/issue below loads its own company's config
    // (never known[0]'s).

    let rows: Array<Record<string, unknown>> = [];
    try {
      rows = (await ctx.db.query(
        `SELECT id, company_id, agent_id, status, started_at, finished_at, context_snapshot
           FROM public.heartbeat_runs
          WHERE started_at >= now() - interval '24 hours'
          ORDER BY started_at DESC
          LIMIT 500`,
      )) as Array<Record<string, unknown>>;
    } catch (err) {
      if (isInvocationScopeError(err)) throw err;
      ctx.logger.warn("owner-gate: heartbeat_runs read failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    }

    // Forget runs that left the 24 h window.
    const rowIds = new Set(rows.map((raw) => String(raw.id ?? "")));
    handledRuns = new Set([...handledRuns].filter((id) => rowIds.has(id)));

    for (const raw of rows) {
      if (handledRuns.has(String(raw.id ?? ""))) continue;
      if (clock() >= deadline) return false;
      let snapshot: Record<string, unknown>;
      try {
        const snapshotRaw = raw.context_snapshot;
        snapshot =
          typeof snapshotRaw === "string"
            ? (JSON.parse(snapshotRaw || "{}") as Record<string, unknown>)
            : asRecord(snapshotRaw);
      } catch (err) {
        ctx.logger.warn("owner-gate: skipping run row with unparsable context_snapshot", {
          runId: String(raw.id ?? ""),
          error: err instanceof Error ? err.message : String(err),
        });
        continue;
      }
      const issueId = asString(snapshot.issueId);
      const companyId = asString(raw.company_id);
      const runId = asString(raw.id);
      if (!issueId || !companyId || !runId) continue;
      rememberIssue(issueId, companyId);

      const row: HeartbeatRunRow = {
        runId,
        status: asString(raw.status) ?? "",
        startedAt: toIso(raw.started_at),
        finishedAt: toIso(raw.finished_at),
      };
      const stages = await getStages(issueId);
      const rowThresholds = (await getConfig(companyId)).thresholds;
      const result = reconcileRunRow(stages, row, at, rowThresholds);
      if (result.stages !== stages) await setStages(issueId, result.stages);
      for (const trap of result.traps) {
        // TASK-012 P1: at = detection (this job); the run's own time is eventAt.
        await recordTrap(
          issueId,
          companyId,
          makeTrap(trap.kind, at, trap.detail, trap.runId, undefined, row.finishedAt ?? row.startedAt ?? undefined),
        );
      }

      if (TERMINAL_RUN_STATUSES.has(row.status) && row.startedAt) {
        const readReportAt = async () => {
          const meta = asRecord(await ctx.state.get(issueState(issueId, REPORT_META_KEY))) as unknown as ReportMeta;
          return meta.at ? Date.parse(meta.at) : NaN;
        };
        let reportAt = await readReportAt();
        if (Number.isNaN(reportAt) || reportAt < Date.parse(row.startedAt)) {
          await syncReport(issueId, companyId);
          reportAt = await readReportAt();
        }
        if (Number.isNaN(reportAt) || reportAt < Date.parse(row.startedAt)) {
          await recordTrap(
            issueId,
            companyId,
            makeTrap(
              "no_report",
              at,
              `run ${runId} ended without a report update (reconcile)`,
              runId,
              undefined,
              row.finishedAt ?? row.startedAt ?? undefined,
            ),
          );
        }
        handledRuns.add(runId);
      }
    }

    return true;
  }

  type LateStage = { issueId: string; stage: GateStage; overdueMin: number; owner: string };

  /**
   * One check of a company's issues, for the reconcile and GET overdue alike.
   * Open issues always get checked; the rest only while time is left. Only an
   * open issue can be late, so `late` is whole even when `complete` is false.
   */
  async function scanIssues(companyId: string, deadline: number): Promise<{ late: LateStage[]; complete: boolean }> {
    const at = nowIso();
    const { thresholds } = await getConfig(companyId);
    const statusCache: IssueStatusCache = new Map();
    const late: LateStage[] = [];
    const open = new Set(await listIssueIds(companyId, OPEN_STATUSES));
    for (const issueId of open) {
      unsettle(issueId);
      rememberIssue(issueId, companyId);
    }
    for (const issueId of new Set([...open, ...(await companyIssueIds(companyId))])) {
      if (!open.has(issueId)) {
        if (isSettled(issueId)) continue;
        if (clock() >= deadline) return { late, complete: false };
      }
      const stages = await getStages(issueId);
      const meta = await getMeta(issueId);
      const checked = await reconcileClosedIssue(issueId, companyId, stages, thresholds, statusCache);
      if (checked.closed) continue;
      // Queued work is not late: nobody was asked to start it.
      if ((await cachedIssueStatus(issueId, companyId, statusCache)).status === "backlog") continue;
      for (const item of overdue(checked.stages, new Date(), thresholds, meta.taskThresholdMin)) {
        late.push({ issueId, stage: item.stage, overdueMin: item.overdueMin, owner: item.owner });
        await recordTrap(
          issueId,
          companyId,
          makeTrap(
            "overdue",
            at,
            `stage ${item.stage} overdue by ${item.overdueMin} min (since ${item.sinceStage})`,
            undefined,
            undefined,
            checked.stages[item.sinceStage]?.at,
          ),
          { comment: false },
        );
      }
    }
    return { late, complete: true };
  }

  // -------------------------------------------------------------------------
  // HTTP routes (SPEC-001 §3.5)
  // -------------------------------------------------------------------------

  /** An answer built from a partial issue list would read as "nothing is late". */
  function issuesUnreadable(routeKey: string, err: unknown): GateApiResponse {
    ctx.logger.warn("owner-gate: issue list unreadable, no answer given", {
      routeKey,
      error: err instanceof Error ? err.message : String(err),
    });
    return { status: 503, body: { error: "issue_list_unavailable" } };
  }

  async function handleApiRequest(input: GateApiRequestInput): Promise<GateApiResponse> {
    const at = nowIso();
    try {
      switch (input.routeKey) {
        case "overdue": {
          const companyId = input.companyId;
          if (!companyId) return { status: 400, body: { error: "Unable to resolve company" } };
          const deadline = clock() + OVERDUE_BUDGET_MS;
          if (reconcileMissed) await handleJob(false);
          let scan: Awaited<ReturnType<typeof scanIssues>>;
          try {
            scan = await scanIssues(companyId, deadline);
          } catch (err) {
            return issuesUnreadable(input.routeKey, err);
          }
          if (!scan.complete) ctx.logger.info("owner-gate: closed issues left for the next overdue request");
          return { status: 200, body: scan.late };
        }

        case "traps": {
          const companyId = input.companyId;
          if (!companyId) return { status: 400, body: { error: "Unable to resolve company" } };
          const sinceRaw = input.query.since;
          const since = Array.isArray(sinceRaw) ? sinceRaw[0] : sinceRaw;
          const all: Trap[] = [];
          let issueIds: string[];
          try {
            issueIds = await companyIssueIds(companyId);
          } catch (err) {
            return issuesUnreadable(input.routeKey, err);
          }
          for (let i = 0; i < issueIds.length; i += TRAP_READS_AT_ONCE) {
            const batch = issueIds.slice(i, i + TRAP_READS_AT_ONCE);
            const found = await Promise.all(batch.map(getTrapsCached));
            // Backfill issueId on traps recorded before TASK-010.
            found.forEach((traps, n) => {
              all.push(...traps.map((t) => ({ ...t, issueId: t.issueId ?? batch[n] })));
            });
          }
          all.sort((a, b) => a.at.localeCompare(b.at));
          return { status: 200, body: trapsSince(all, since ?? null) };
        }

        case "stage":
        case "task-hash": {
          const body = asRecord(input.body);
          const companyId = input.companyId || asString(body.companyId) || "";
          if (!companyId) return { status: 400, body: { error: "Unable to resolve company" } };
          const issueId = asString(body.issueId);
          if (!issueId) return { status: 400, body: { error: "issueId is required" } };

          const config = await getConfig(companyId);
          const verdict = authorizeStagePost({
            actorAgentId: input.actor.agentId ?? null,
            actorType: input.actor.actorType,
            headers: input.headers,
            config,
          });
          if (!verdict.ok) {
            // Never include any credential value in the trap detail.
            await recordTrap(
              issueId,
              companyId,
              makeTrap(
                "stage_auth_denied",
                at,
                `stage route denied for actor ${input.actor.agentId ?? input.actor.actorId}: ${verdict.reason}`,
              ),
              { comment: false },
            );
            return { status: 403, body: { error: "stage_auth_denied" } };
          }

          if (input.routeKey === "stage") {
            const stageRaw = body.stage;
            if (!isGateStage(stageRaw)) {
              return { status: 400, body: { error: `unknown gate stage: ${String(stageRaw)}` } };
            }
            const stage = stageRaw as GateStage;
            const by = asString(body.by) ?? input.actor.agentId ?? "controller";
            const stageAt = toIso(body.at) ?? at;
            const before = await getStages(issueId);
            const next = applyStage(before, stage, stageAt, by, stageThreshold(stage, config.thresholds));
            const applied = next !== before;
            if (applied) await setStages(issueId, next);
            return { status: 200, body: { issueId, stage, applied } };
          }

          const record = await checkTaskDoc(issueId, companyId, at, undefined, { explicit: true });
          if (!record) return { status: 200, body: { issueId, empty: true } };
          return { status: 200, body: { issueId, sha256: record.sha256, bytes: record.bytes } };
        }

        default:
          return { status: 404, body: { error: `Unknown Owner Gate route: ${input.routeKey}` } };
      }
    } catch (err) {
      ctx.logger.error("owner-gate: api request failed", {
        routeKey: input.routeKey,
        error: err instanceof Error ? err.message : String(err),
      });
      return { status: 500, body: { error: "owner-gate internal error" } };
    }
  }

  return { handleEvent: handleEventThenMissed, handleApiRequest, handleJob: () => handleJob(), clearConfigCache };
}

export type GateHandlers = ReturnType<typeof createGateHandlers>;
