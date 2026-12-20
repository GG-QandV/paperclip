import { describe, expect, it } from "vitest";
import {
  classifyTaskDoc,
  GATE_LINE,
  hasGateLine,
  parseThresholdMin,
} from "../src/logic/task.js";

const AT = "2026-12-20T10:00:00.000Z";
const TASK_BODY = `${GATE_LINE}\n\n## Контекст\nbody\nthresholdMin: 240\n`;

describe("task document handoff (SPEC-001 §3.2, §9)", () => {
  it("gate line: exact first line passes, absent fails", () => {
    expect(hasGateLine(TASK_BODY)).toBe(true);
    expect(hasGateLine("# TASK-004\nbody")).toBe(false);
    expect(hasGateLine("")).toBe(false);
  });

  it("empty task -> handoff_empty verdict", () => {
    expect(classifyTaskDoc(null, "", AT).kind).toBe("empty");
    expect(classifyTaskDoc(null, null, AT).kind).toBe("empty");
    expect(classifyTaskDoc(null, "   \n", AT).kind).toBe("empty");
  });

  it("first sight stores baseline; unchanged body is ok", () => {
    const first = classifyTaskDoc(null, TASK_BODY, AT);
    expect(first.kind).toBe("stored_new");
    if (first.kind !== "stored_new") throw new Error("unreachable");
    expect(first.record.bytes).toBe(Buffer.byteLength(TASK_BODY, "utf8"));
    expect(first.record.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(classifyTaskDoc(first.record, TASK_BODY, AT).kind).toBe("ok");
  });

  it("one changed byte -> handoff_mismatch (negative)", () => {
    const first = classifyTaskDoc(null, TASK_BODY, AT);
    if (first.kind !== "stored_new") throw new Error("unreachable");
    const tampered = TASK_BODY.replace("body", "bodx"); // exactly 1 byte differs
    expect(tampered.length).toBe(TASK_BODY.length);
    const verdict = classifyTaskDoc(first.record, tampered, AT);
    expect(verdict.kind).toBe("mismatch");
  });

  it("parses thresholdMin", () => {
    expect(parseThresholdMin(TASK_BODY)).toBe(240);
    expect(parseThresholdMin("no threshold here")).toBeNull();
  });
});
