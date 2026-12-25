import { describe, expect, it } from "vitest";
import { appendTrap, makeTrap, trapsSince, MAX_TRAPS, type Trap } from "../src/logic/traps.js";

const AT = "2026-12-20T10:00:00.000Z";

describe("trap log (SPEC-001 §3.4)", () => {
  it("201st trap evicts the first (max 200, append-only)", () => {
    let traps: Trap[] = [];
    for (let i = 0; i < MAX_TRAPS + 1; i++) {
      traps = appendTrap(traps, makeTrap("plugin_error", AT, `trap-${i}`));
    }
    expect(traps).toHaveLength(MAX_TRAPS);
    expect(traps[0]?.detail).toBe("trap-1");
    expect(traps[traps.length - 1]?.detail).toBe("trap-200");
  });

  it("detail is truncated to <= 500 chars", () => {
    const trap = makeTrap("run_failed", AT, "x".repeat(600));
    expect(trap.detail.length).toBeLessThanOrEqual(500);
    const appended = appendTrap([], { kind: "run_failed", at: AT, detail: "y".repeat(900) });
    expect(appended[0]?.detail.length).toBeLessThanOrEqual(500);
  });

  it("makeTrap carries issueId and closed_without_report is a known kind (TASK-010)", () => {
    const trap = makeTrap("closed_without_report", AT, "no recorded", undefined, "issue-9");
    expect(trap.issueId).toBe("issue-9");
    expect(trap.runId).toBeUndefined();
    const appended = appendTrap([], trap);
    expect(appended[0]?.issueId).toBe("issue-9");
  });

  it("makeTrap carries eventAt separately from detection time at (TASK-012 P1)", () => {
    const trap = makeTrap(
      "closed_without_report",
      "2026-12-21T10:00:00.000Z",
      "no recorded",
      undefined,
      "issue-9",
      "2026-12-20T11:00:00.000Z",
    );
    expect(trap.at).toBe("2026-12-21T10:00:00.000Z");
    expect(trap.eventAt).toBe("2026-12-20T11:00:00.000Z");
    expect(appendTrap([], trap)[0]?.eventAt).toBe("2026-12-20T11:00:00.000Z");
    // eventAt does not affect the watchdog cursor filter, which reads at.
    expect(trapsSince([trap], "2026-12-21T09:00:00.000Z")).toHaveLength(1);
    expect(trapsSince([trap], "2026-12-21T11:00:00.000Z")).toHaveLength(0);
  });

  it("trapsSince filters by timestamp", () => {
    const traps: Trap[] = [
      makeTrap("run_failed", "2026-12-20T09:00:00.000Z", "old"),
      makeTrap("no_report", "2026-12-20T11:00:00.000Z", "new"),
    ];
    expect(trapsSince(traps, "2026-12-20T10:00:00.000Z")).toHaveLength(1);
    expect(trapsSince(traps, null)).toHaveLength(2);
  });
});
