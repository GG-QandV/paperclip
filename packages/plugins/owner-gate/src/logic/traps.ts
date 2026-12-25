// Trap log logic (SPEC-001 §3.4): append-only, max 200 entries, detail <= 500 chars.

export const TRAP_KINDS = [
  "run_failed",
  "no_report",
  "report_contract",
  "handoff_empty",
  "handoff_mismatch",
  "no_gate_line",
  "escalate_judge",
  "overdue",
  "run_interrupted",
  "report_without_disposition",
  "plugin_error",
  "stage_auth_denied",
  "closed_without_report",
] as const;

export type TrapKind = (typeof TRAP_KINDS)[number];

export interface Trap {
  kind: TrapKind;
  /** Detection time (when the trap was recorded); watchdog filters on this. */
  at: string;
  /** Time of the underlying issue/run/doc event, when known (TASK-012 P1). */
  eventAt?: string;
  runId?: string;
  issueId?: string;
  detail: string;
}

export const MAX_TRAPS = 200;
export const MAX_DETAIL_CHARS = 500;

export function truncateDetail(detail: string): string {
  if (detail.length <= MAX_DETAIL_CHARS) return detail;
  return `${detail.slice(0, MAX_DETAIL_CHARS - 1)}…`;
}

export function makeTrap(
  kind: TrapKind,
  at: string,
  detail: string,
  runId?: string,
  issueId?: string,
  eventAt?: string,
): Trap {
  const trap: Trap = { kind, at, detail: truncateDetail(detail) };
  if (eventAt) trap.eventAt = eventAt;
  if (runId) trap.runId = runId;
  if (issueId) trap.issueId = issueId;
  return trap;
}

/** Append a trap, keeping the newest MAX_TRAPS entries (201st evicts the first). */
export function appendTrap(traps: Trap[], trap: Trap): Trap[] {
  const next = [...traps, { ...trap, detail: truncateDetail(trap.detail) }];
  return next.length > MAX_TRAPS ? next.slice(next.length - MAX_TRAPS) : next;
}

export function trapsSince(traps: Trap[], sinceIso?: string | null): Trap[] {
  if (!sinceIso) return traps;
  const since = Date.parse(sinceIso);
  if (Number.isNaN(since)) return traps;
  return traps.filter((t) => Date.parse(t.at) > since);
}
