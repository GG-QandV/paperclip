import { describe, expect, it } from "vitest";
import { parseReport, validateReport } from "../src/logic/report.js";

function report(frontMatter: string): string {
  return `---\n${frontMatter}\n---\n\nBody text.\n`;
}

describe("report front-matter parsing (SPEC-001 §3.3)", () => {
  it("parses scalars and inline lists", () => {
    const { data } = parseReport(
      report(
        [
          "completion: 100",
          "status_after: done",
          "blockers: []",
          "open_questions: []",
          "escalate: none",
          "evidence: [tests/stages.spec.ts, typecheck exit 0]",
        ].join("\n"),
      ),
    );
    expect(data?.completion).toBe(100);
    expect(data?.status_after).toBe("done");
    expect(data?.blockers).toEqual([]);
    expect(data?.evidence).toEqual(["tests/stages.spec.ts", "typecheck exit 0"]);
  });

  it("parses block-style blockers with who_acts", () => {
    const { data } = parseReport(
      report(
        [
          "completion: 95",
          "status_after: in_review",
          "blockers:",
          "  - item: waiting on API key",
          "    reason: run token missing",
          "    who_acts: controller",
          "open_questions: [q1]",
          "escalate: none",
          "evidence: []",
        ].join("\n"),
      ),
    );
    expect(data?.blockers).toEqual([
      { item: "waiting on API key", reason: "run token missing", who_acts: "controller" },
    ]);
  });

  it("returns null data without front-matter", () => {
    expect(parseReport("# just a heading\n").data).toBeNull();
  });
});

describe("report contract validation (SPEC-001 §3.3, §9)", () => {
  const valid100 = report(
    "completion: 100\nstatus_after: done\nblockers: []\nopen_questions: []\nescalate: none\nevidence: [x]",
  );
  const valid95 = report(
    "completion: 95\nstatus_after: in_review\nblockers: [{item: dep, reason: r, who_acts: controller}]\nopen_questions: [q]\nescalate: none\nevidence: []",
  );
  const valid80 = report(
    "completion: 80\nstatus_after: blocked\nblockers:\n  - {item: dep, reason: r, who_acts: judge}\nopen_questions: []\nescalate: judge\nevidence: []",
  );

  it("accepts valid 100 / 95 / 80", () => {
    expect(validateReport(parseReport(valid100).data)).toEqual([]);
    expect(validateReport(parseReport(valid95).data)).toEqual([]);
    expect(validateReport(parseReport(valid80).data)).toEqual([]);
  });

  it("95 with status_after done -> violation (negative)", () => {
    const bad = report(
      "completion: 95\nstatus_after: done\nblockers: [{item: dep, reason: r, who_acts: controller}]\nopen_questions: []\nescalate: none\nevidence: []",
    );
    expect(validateReport(parseReport(bad).data)).toContain("status_mismatch");
  });

  it("blocked without who_acts -> violation (negative)", () => {
    const bad = report(
      "completion: 80\nstatus_after: blocked\nblockers:\n  - {item: dep, reason: r, who_acts: ''}\nopen_questions: []\nescalate: none\nevidence: []",
    );
    const violations = validateReport(parseReport(bad).data);
    expect(violations).toContain("missing_who_acts");
  });

  it("missing front-matter -> violation", () => {
    expect(validateReport(parseReport("no front matter").data)).toContain("missing_front_matter");
  });

  it("100 with status_after blocked -> violation", () => {
    const bad = report(
      "completion: 100\nstatus_after: blocked\nblockers: []\nopen_questions: []\nescalate: none\nevidence: []",
    );
    expect(validateReport(parseReport(bad).data)).toContain("status_mismatch");
  });
});
