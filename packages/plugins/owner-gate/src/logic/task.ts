// Task-document handoff checks (SPEC-001 §3.2): gate line, sha256+bytes, thresholdMin.
import { createHash } from "node:crypto";

export const GATE_LINE = "GATE: загрузи свои правила гейта до первого действия.";

export interface TaskHashRecord {
  sha256: string;
  bytes: number;
  at: string;
}

export function sha256Of(body: string): string {
  return createHash("sha256").update(body, "utf8").digest("hex");
}

export function byteLengthOf(body: string): number {
  return Buffer.byteLength(body, "utf8");
}

export function hashTaskBody(body: string, at: string): TaskHashRecord {
  return { sha256: sha256Of(body), bytes: byteLengthOf(body), at };
}

/** First line must be exactly the gate reminder (SPEC-001 §3.2, строка 1 ровно). */
export function hasGateLine(body: string): boolean {
  const firstLine = body.split("\n")[0] ?? "";
  return firstLine.trimEnd() === GATE_LINE;
}

export function parseThresholdMin(body: string): number | null {
  const match = body.match(/thresholdMin:\s*(\d+)/);
  if (!match) return null;
  const value = Number.parseInt(match[1]!, 10);
  return Number.isFinite(value) && value > 0 ? value : null;
}

export type HandoffVerdict =
  | { kind: "empty" }
  | { kind: "stored_new"; record: TaskHashRecord }
  | { kind: "ok"; record: TaskHashRecord }
  | { kind: "mismatch"; record: TaskHashRecord; stored: TaskHashRecord };

/**
 * Classify the current task document against the stored baseline hash.
 * - missing/empty body -> handoff_empty
 * - no baseline yet -> store current as baseline
 * - hash differs (1 changed byte is enough) -> handoff_mismatch
 */
export function classifyTaskDoc(
  stored: TaskHashRecord | null,
  currentBody: string | null | undefined,
  at: string,
): HandoffVerdict {
  if (currentBody == null || currentBody.trim() === "") {
    return { kind: "empty" };
  }
  const record = hashTaskBody(currentBody, at);
  if (!stored) return { kind: "stored_new", record };
  if (stored.sha256 !== record.sha256 || stored.bytes !== record.bytes) {
    return { kind: "mismatch", record, stored };
  }
  return { kind: "ok", record };
}
