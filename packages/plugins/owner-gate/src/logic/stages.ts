// Pure stage-transition logic for owner-gate (SPEC-001 §3.1).
// No I/O here: worker/handlers feed events and heartbeat_runs rows in.

export const GATE_STAGES = [
  "initiated",
  "started",
  "executed",
  "recorded",
  "report_read",
  "decided",
  "closed",
] as const;

export type GateStage = (typeof GATE_STAGES)[number];

export interface GateStageRecord {
  at: string;
  by: string;
  thresholdMin: number;
}

export type StageMap = Partial<Record<GateStage, GateStageRecord>>;

export interface GateThresholds {
  started: number;
  executed: number;
  recorded: number;
  report_read: number;
  decided: number;
  closed: number;
}

/** Defaults from SPEC-001 §3.1 (executed is overridden by task.thresholdMin when present). */
export const DEFAULT_THRESHOLDS: GateThresholds = {
  started: 30,
  executed: 120,
  recorded: 15,
  report_read: 60,
  decided: 240,
  closed: 240,
};

/** Who is expected to advance each stage (reported as `owner` in overdue list). */
export const STAGE_OWNER: Record<GateStage, string> = {
  initiated: "controller",
  started: "executor",
  executed: "executor",
  recorded: "executor",
  report_read: "controller",
  decided: "controller",
  closed: "controller",
};

export function isGateStage(value: unknown): value is GateStage {
  return typeof value === "string" && (GATE_STAGES as readonly string[]).includes(value);
}

/**
 * Apply a stage transition. Idempotent: the first record for a stage wins
 * (checked_out / run.started pairs are not 1:1, SPEC-001 §3.1).
 */
export function applyStage(
  stages: StageMap,
  stage: GateStage,
  at: string,
  by: string,
  thresholdMin: number,
): StageMap {
  if (stages[stage]) return stages;
  return { ...stages, [stage]: { at, by, thresholdMin } };
}

const EVENT_STAGE: Record<string, GateStage> = {
  "issue.created": "initiated",
  "issue.checked_out": "started",
  "agent.run.started": "started",
  "agent.run.finished": "executed",
  "agent.run.failed": "executed",
  "agent.run.cancelled": "executed",
};

/** Map a domain event type to its stage, or null when it maps to none. */
export function stageForEvent(eventType: string): GateStage | null {
  return EVENT_STAGE[eventType] ?? null;
}

// ---------------------------------------------------------------------------
// Auto controller stages (TASK-010): reaching a terminal issue status implies
// the controller read the report, decided and closed. Manual POST records
// already present win (applyStage is first-write-wins).
// ---------------------------------------------------------------------------

export const CONTROLLER_STAGES: GateStage[] = ["report_read", "decided", "closed"];

export const AUTO_CLOSE_STATUSES = ["done", "cancelled"] as const;

export interface AutoControllerResult {
  stages: StageMap;
  /** True when status became `done` without a `recorded` stage (no report). */
  closedWithoutReport: boolean;
}

export function autoControllerStages(
  stages: StageMap,
  status: string | null | undefined,
  at: string,
  thresholds: GateThresholds = DEFAULT_THRESHOLDS,
  options?: { byPrefix?: string },
): AutoControllerResult {
  if (status !== "done" && status !== "cancelled") {
    return { stages, closedWithoutReport: false };
  }
  const by = `${options?.byPrefix ?? "auto:status"}:${status}`;
  let next = stages;
  for (const stage of CONTROLLER_STAGES) {
    next = applyStage(next, stage, at, by, stageThreshold(stage, thresholds));
  }
  return {
    stages: next,
    closedWithoutReport: status === "done" && !stages.recorded,
  };
}

// ---------------------------------------------------------------------------
// Return for rework: the issue goes back to work after a run or a report, so
// supervision starts a new cycle. Without this the first cycle's stages would
// hide every overdue stage of the second one (first write wins).
// ---------------------------------------------------------------------------

export const RETURN_BY = "auto:return";
export const QUEUED_BY = "auto:queued";

const RETURNED_FROM = new Set(["in_review", "done", "cancelled"]);

/** New stage map when this status change returns the issue to work, else the same map. */
export function beginReturnCycle(
  stages: StageMap,
  status: string | null | undefined,
  previousStatus: string | null | undefined,
  at: string,
): StageMap {
  // Leaving the backlog: the clock for `started` runs from now, not from creation.
  if (previousStatus === "backlog" && (status === "todo" || status === "in_progress") && !stages.started) {
    return { ...stages, initiated: { at, by: QUEUED_BY, thresholdMin: 0 } };
  }
  const returned =
    status === "todo" ||
    (status === "in_progress" && previousStatus != null && RETURNED_FROM.has(previousStatus));
  if (!returned || status === previousStatus) return stages;
  const finished = (["executed", "recorded", ...CONTROLLER_STAGES] as GateStage[])
    .flatMap((stage) => (stages[stage] ? [Date.parse(stages[stage]!.at)] : []));
  // Nothing was finished yet, or the event is older than the current cycle.
  if (finished.length === 0 || !(Date.parse(at) > Math.max(...finished))) return stages;
  return { initiated: { at, by: RETURN_BY, thresholdMin: 0 } };
}

/** True for a run that started before the latest return: it belongs to the previous cycle. */
export function isPreviousCycleRun(stages: StageMap, startedAt: string | null | undefined): boolean {
  const start = stages.initiated;
  return start?.by === RETURN_BY && startedAt != null && Date.parse(startedAt) < Date.parse(start.at);
}

export interface OverdueEntry {
  stage: GateStage;
  overdueMin: number;
  owner: string;
  sinceStage: GateStage;
}

/** Threshold minutes recorded for a stage (initiated has no predecessor: 0). */
export function stageThreshold(stage: GateStage, thresholds: GateThresholds): number {
  return stage === "initiated" ? 0 : thresholds[stage];
}

function thresholdFor(stage: GateStage, thresholds: GateThresholds, taskThresholdMin?: number | null): number {
  if (stage === "executed" && taskThresholdMin != null && Number.isFinite(taskThresholdMin)) {
    return taskThresholdMin;
  }
  return stageThreshold(stage, thresholds);
}

/**
 * Overdue = now - at(previous stage) > thresholdMin(next stage) and the next
 * stage is absent. Exactly at the threshold is NOT overdue (strictly greater).
 */
export function overdue(
  stages: StageMap,
  now: Date,
  thresholds: GateThresholds = DEFAULT_THRESHOLDS,
  taskThresholdMin?: number | null,
): OverdueEntry[] {
  const entries: OverdueEntry[] = [];
  for (let i = 1; i < GATE_STAGES.length; i++) {
    const stage = GATE_STAGES[i]!;
    const prevStage = GATE_STAGES[i - 1]!;
    if (stages[stage]) continue;
    const prev = stages[prevStage];
    if (!prev) continue;
    const thresholdMin = thresholdFor(stage, thresholds, taskThresholdMin);
    const elapsedMin = (now.getTime() - Date.parse(prev.at)) / 60000;
    if (elapsedMin > thresholdMin) {
      entries.push({
        stage,
        overdueMin: Math.floor(elapsedMin - thresholdMin),
        owner: STAGE_OWNER[stage],
        sinceStage: prevStage,
      });
    }
    // Only the first missing stage can be overdue; later ones have no predecessor timestamp.
    return entries;
  }
  return entries;
}

// ---------------------------------------------------------------------------
// Reconcile (SPEC-001 §3.1 P3): derive stages from heartbeat_runs rows when
// plugin events were missed (worker stopped, delivery is at-most-once).
// ---------------------------------------------------------------------------

export interface HeartbeatRunRow {
  runId: string;
  status: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface ReconcileTrap {
  kind: "run_interrupted";
  runId: string;
  detail: string;
}

const TERMINAL_RUN_STATUSES = new Set(["succeeded", "failed", "cancelled", "timed_out"]);

export function reconcileRunRow(
  stages: StageMap,
  row: HeartbeatRunRow,
  nowIso: string,
  thresholds: GateThresholds = DEFAULT_THRESHOLDS,
): { stages: StageMap; traps: ReconcileTrap[] } {
  let next = stages;
  const traps: ReconcileTrap[] = [];
  const by = "reconcile";
  const previousCycle = isPreviousCycleRun(stages, row.startedAt);

  if (row.startedAt && !previousCycle) {
    next = applyStage(next, "started", row.startedAt, by, thresholds.started);
  }

  if (row.status === "interrupted") {
    if (!previousCycle) {
      next = applyStage(next, "executed", row.finishedAt ?? nowIso, by, thresholds.executed);
    }
    traps.push({
      kind: "run_interrupted",
      runId: row.runId,
      detail: `heartbeat run ${row.runId} is interrupted`,
    });
    return { stages: next, traps };
  }

  if (!previousCycle && TERMINAL_RUN_STATUSES.has(row.status)) {
    next = applyStage(next, "executed", row.finishedAt ?? nowIso, by, thresholds.executed);
  }

  return { stages: next, traps };
}
