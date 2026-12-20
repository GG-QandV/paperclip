import { describe, expect, it } from "vitest";
import {
  applyStage,
  overdue,
  reconcileRunRow,
  stageForEvent,
  DEFAULT_THRESHOLDS,
  type StageMap,
} from "../src/logic/stages.js";

const T0 = "2026-12-20T10:00:00.000Z";

function at(minutesAfterT0: number): string {
  return new Date(Date.parse(T0) + minutesAfterT0 * 60000).toISOString();
}

describe("stage transitions", () => {
  it("maps domain events to stages", () => {
    expect(stageForEvent("issue.created")).toBe("initiated");
    expect(stageForEvent("issue.checked_out")).toBe("started");
    expect(stageForEvent("agent.run.started")).toBe("started");
    expect(stageForEvent("agent.run.finished")).toBe("executed");
    expect(stageForEvent("agent.run.failed")).toBe("executed");
    expect(stageForEvent("agent.run.cancelled")).toBe("executed");
    expect(stageForEvent("issue.comment.created")).toBeNull();
  });

  it("first record wins (checked_out / run.started pairs are not 1:1)", () => {
    let stages: StageMap = {};
    stages = applyStage(stages, "started", at(0), "a", 30);
    const again = applyStage(stages, "started", at(5), "b", 30);
    expect(again).toBe(stages);
    expect(again.started?.at).toBe(at(0));
  });
});

describe("overdue threshold boundary (SPEC-001 §9)", () => {
  it("exactly at threshold is NOT overdue; +1 min IS overdue", () => {
    const stages: StageMap = {
      initiated: { at: at(0), by: "system", thresholdMin: 0 },
    };
    // started threshold = 30 min
    expect(overdue(stages, new Date(at(30)))).toEqual([]);
    const late = overdue(stages, new Date(at(31)));
    expect(late).toHaveLength(1);
    expect(late[0]?.stage).toBe("started");
    expect(late[0]?.overdueMin).toBe(1);
    expect(late[0]?.owner).toBe("executor");
  });

  it("no overdue when next stage already recorded", () => {
    const stages: StageMap = {
      initiated: { at: at(0), by: "system", thresholdMin: 0 },
      started: { at: at(10), by: "executor", thresholdMin: 30 },
    };
    // executed threshold default 120 from started(+10) -> +130 not overdue
    expect(overdue(stages, new Date(at(130)))).toEqual([]);
    expect(overdue(stages, new Date(at(131)))[0]?.stage).toBe("executed");
  });

  it("task thresholdMin overrides executed default", () => {
    const stages: StageMap = {
      started: { at: at(0), by: "executor", thresholdMin: 30 },
    };
    expect(overdue(stages, new Date(at(240)), DEFAULT_THRESHOLDS, 240)).toEqual([]);
    expect(overdue(stages, new Date(at(241)), DEFAULT_THRESHOLDS, 240)[0]?.stage).toBe("executed");
  });
});

describe("reconcile from heartbeat_runs rows (SPEC-001 §3.1 P3)", () => {
  it("backfills started+executed when the plugin missed the events", () => {
    const { stages, traps } = reconcileRunRow(
      {},
      { runId: "run-1", status: "succeeded", startedAt: at(1), finishedAt: at(20) },
      at(30),
    );
    expect(stages.started?.at).toBe(at(1));
    expect(stages.executed?.at).toBe(at(20));
    expect(traps).toEqual([]);
  });

  it("interrupted run -> executed stage + run_interrupted trap", () => {
    const { stages, traps } = reconcileRunRow(
      { started: { at: at(1), by: "executor", thresholdMin: 30 } },
      { runId: "run-2", status: "interrupted", startedAt: at(1), finishedAt: null },
      at(60),
    );
    expect(stages.executed).toBeTruthy();
    expect(traps).toHaveLength(1);
    expect(traps[0]?.kind).toBe("run_interrupted");
    expect(traps[0]?.runId).toBe("run-2");
  });

  it("running run only backfills started", () => {
    const { stages } = reconcileRunRow(
      {},
      { runId: "run-3", status: "running", startedAt: at(2), finishedAt: null },
      at(10),
    );
    expect(stages.started?.at).toBe(at(2));
    expect(stages.executed).toBeUndefined();
  });
});
