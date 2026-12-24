import { describe, expect, it } from "vitest";
import {
  RETURN_BY,
  beginReturnCycle,
  isPreviousCycleRun,
  overdue,
  reconcileRunRow,
  type StageMap,
} from "../src/logic/stages.js";

const rec = (at: string, by = "x") => ({ at, by, thresholdMin: 0 });
const T = (hhmm: string) => `2026-12-24T${hhmm}:00.000Z`;
const reviewed: StageMap = {
  initiated: rec(T("08:00")),
  started: rec(T("08:01")),
  executed: rec(T("08:30")),
  recorded: rec(T("08:29")),
};

describe("return for rework starts a new supervision cycle", () => {
  it("in_review -> todo resets the stages to a fresh initiated", () => {
    expect(beginReturnCycle(reviewed, "todo", "in_review", T("10:00"))).toEqual({
      initiated: { at: T("10:00"), by: RETURN_BY, thresholdMin: 0 },
    });
  });

  it("second cycle becomes overdue again; without the reset it does not (negative control)", () => {
    const now = new Date(T("10:31"));
    const next = beginReturnCycle(reviewed, "todo", "in_review", T("10:00"));
    expect(overdue(next, now).map((e) => e.stage)).toEqual(["started"]);
    expect(overdue(reviewed, now).map((e) => e.stage)).not.toContain("started");
  });

  it("leaves the stages alone when nothing was returned", () => {
    const fresh: StageMap = { initiated: rec(T("08:00")) };
    expect(beginReturnCycle(fresh, "todo", "backlog", T("10:00"))).toBe(fresh);
    expect(beginReturnCycle(reviewed, null, null, T("10:00"))).toBe(reviewed);
    expect(beginReturnCycle(reviewed, "todo", "todo", T("10:00"))).toBe(reviewed);
    expect(beginReturnCycle(reviewed, "in_review", "in_progress", T("10:00"))).toBe(reviewed);
    expect(beginReturnCycle(reviewed, "in_progress", "todo", T("10:00"))).toBe(reviewed);
    expect(beginReturnCycle(reviewed, "todo", "in_review", T("08:10"))).toBe(reviewed);
  });

  it("in_review -> in_progress is a return too", () => {
    expect(beginReturnCycle(reviewed, "in_progress", "in_review", T("10:00")).executed).toBeUndefined();
  });

  it("reconcile does not refill the new cycle from an old run, and does from a new one", () => {
    const next = beginReturnCycle(reviewed, "todo", "in_review", T("10:00"));
    const old = { runId: "r1", status: "succeeded", startedAt: T("08:01"), finishedAt: T("08:30") };
    expect(isPreviousCycleRun(next, old.startedAt)).toBe(true);
    expect(reconcileRunRow(next, old, T("10:05")).stages).toBe(next);
    const fresh = { runId: "r2", status: "succeeded", startedAt: T("10:01"), finishedAt: T("10:04") };
    expect(reconcileRunRow(next, fresh, T("10:05")).stages.executed?.at).toBe(T("10:04"));
  });
});
