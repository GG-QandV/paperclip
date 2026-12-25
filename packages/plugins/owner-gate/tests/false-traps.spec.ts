import { describe, expect, it } from "vitest";
import { parseReport, validateReport } from "../src/logic/report.js";
import { beginReturnCycle } from "../src/logic/stages.js";

const report = (completion: number, blockers = "[]") =>
  parseReport(
    `---\ncompletion: ${completion}\nstatus_after: in_review\nblockers: ${blockers}\nopen_questions: [q]\nescalate: none\nevidence: [x]\n---\n`,
  ).data;

describe("95 needs no blocker", () => {
  it("accepts 95 without blockers and still demands one at 80", () => {
    expect(validateReport(report(95))).toEqual([]);
    expect(validateReport(report(80))).toEqual(["missing_blockers"]);
  });
});

describe("leaving the backlog restarts the started clock", () => {
  const created = { initiated: { at: "2026-12-20T00:00:00.000Z", by: "board", thresholdMin: 0 } };
  const now = "2026-12-24T10:00:00.000Z";
  it("backlog -> todo moves initiated to now", () => {
    expect(beginReturnCycle(created, "todo", "backlog", now).initiated?.at).toBe(now);
  });
  it("todo -> in_progress keeps it (negative control)", () => {
    expect(beginReturnCycle(created, "in_progress", "todo", now)).toBe(created);
  });
});
