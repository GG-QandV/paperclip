// Report front-matter parser + contract validation (SPEC-001 §3.3).
// Intentionally small YAML subset: scalars, inline lists, flow mappings,
// and block lists of mappings. No external YAML dependency.

export type CompletionTier = 100 | 95 | 80;
export type ReportStatusAfter = "done" | "in_review" | "blocked";

export interface ReportBlocker {
  item: string;
  reason: string;
  who_acts: string;
}

export interface ReportData {
  completion: number | null;
  status_after: string | null;
  blockers: ReportBlocker[];
  open_questions: string[];
  escalate: string;
  evidence: string[];
}

export interface ParsedReport {
  /** null when the document has no front-matter block. */
  data: ReportData | null;
  body: string;
}

function stripQuotes(value: string): string {
  const v = value.trim();
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
    return v.slice(1, -1);
  }
  return v;
}

function parseInlineList(raw: string): string[] {
  const v = raw.trim();
  if (!v.startsWith("[") || !v.endsWith("]")) return [];
  const inner = v.slice(1, -1).trim();
  if (inner === "") return [];
  return inner.split(",").map((part) => stripQuotes(part)).filter((part) => part !== "");
}

function parseFlowMapping(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  const v = raw.trim().replace(/^\{/, "").replace(/\}$/, "");
  for (const pair of v.split(",")) {
    const idx = pair.indexOf(":");
    if (idx === -1) continue;
    const key = pair.slice(0, idx).trim();
    const val = stripQuotes(pair.slice(idx + 1));
    if (key) out[key] = val;
  }
  return out;
}

function toBlocker(rec: Record<string, string>): ReportBlocker {
  return {
    item: rec.item ?? "",
    reason: rec.reason ?? "",
    who_acts: rec.who_acts ?? "",
  };
}

function emptyData(): ReportData {
  return {
    completion: null,
    status_after: null,
    blockers: [],
    open_questions: [],
    escalate: "none",
    evidence: [],
  };
}

/**
 * Parse `---` front-matter at the very start of the document.
 * Returns data=null when there is no well-formed front-matter block.
 */
export function parseReport(body: string): ParsedReport {
  const lines = body.split("\n");
  if (lines[0]?.trim() !== "---") return { data: null, body };
  const end = lines.findIndex((line, idx) => idx > 0 && line.trim() === "---");
  if (end === -1) return { data: null, body };

  const data = emptyData();
  let listKey: "blockers" | "open_questions" | "evidence" | null = null;
  let currentBlocker: Record<string, string> | null = null;

  const flushBlocker = () => {
    if (currentBlocker) data.blockers.push(toBlocker(currentBlocker));
    currentBlocker = null;
  };

  for (const rawLine of lines.slice(1, end)) {
    const line = rawLine.replace(/\r$/, "");
    if (line.trim() === "") continue;

    const itemMatch = line.match(/^\s*-\s+(.*)$/);
    if (itemMatch && listKey) {
      const item = itemMatch[1]!.trim();
      if (listKey === "blockers") {
        flushBlocker();
        currentBlocker = item.startsWith("{") ? parseFlowMapping(item) : {};
        if (!item.startsWith("{") && item.includes(":")) {
          const idx = item.indexOf(":");
          currentBlocker[item.slice(0, idx).trim()] = stripQuotes(item.slice(idx + 1));
        }
        if (item.startsWith("{")) flushBlocker();
      } else if (listKey === "open_questions") {
        data.open_questions.push(stripQuotes(item));
      } else {
        data.evidence.push(stripQuotes(item));
      }
      continue;
    }

    const continuation = line.match(/^\s{2,}([A-Za-z_][\w-]*):\s*(.*)$/);
    if (continuation && currentBlocker) {
      currentBlocker[continuation[1]!] = stripQuotes(continuation[2] ?? "");
      continue;
    }

    const kv = line.match(/^([A-Za-z_][\w-]*):\s*(.*)$/);
    if (!kv) continue;
    flushBlocker();
    const key = kv[1]!;
    const value = (kv[2] ?? "").trim();

    switch (key) {
      case "completion": {
        const n = Number.parseInt(value, 10);
        data.completion = Number.isFinite(n) ? n : null;
        listKey = null;
        break;
      }
      case "status_after":
        data.status_after = value === "" ? null : stripQuotes(value);
        listKey = null;
        break;
      case "escalate":
        data.escalate = value === "" ? "none" : stripQuotes(value);
        listKey = null;
        break;
      case "blockers":
        listKey = "blockers";
        if (value.startsWith("[")) {
          // Inline list: either [] or [{...}, {...}]
          const inner = value.replace(/^\[/, "").replace(/\]$/, "").trim();
          if (inner !== "") {
            for (const part of inner.split("},").map((p) => p.trim())) {
              const flow = part.endsWith("}") ? part : `${part}}`;
              data.blockers.push(toBlocker(parseFlowMapping(flow)));
            }
          }
          listKey = null;
        }
        break;
      case "open_questions":
        data.open_questions = value.startsWith("[") ? parseInlineList(value) : data.open_questions;
        listKey = value.startsWith("[") ? null : "open_questions";
        break;
      case "evidence":
        data.evidence = value.startsWith("[") ? parseInlineList(value) : data.evidence;
        listKey = value.startsWith("[") ? null : "evidence";
        break;
      default:
        listKey = null;
        break;
    }
  }
  flushBlocker();

  return { data, body: lines.slice(end + 1).join("\n") };
}

/** 100 = complete; 95..99 = 95-tier; <=94 = 80-tier ("80 и ниже", SPEC-001 §3.3). */
export function completionTier(completion: number | null): CompletionTier | null {
  if (completion == null || !Number.isInteger(completion) || completion < 0 || completion > 100) {
    return null;
  }
  if (completion >= 100) return 100;
  if (completion >= 95) return 95;
  return 80;
}

export const REPORT_VIOLATIONS = {
  missingFrontMatter: "missing_front_matter",
  invalidCompletion: "invalid_completion",
  invalidStatusAfter: "invalid_status_after",
  statusMismatch: "status_mismatch",
  missingBlockers: "missing_blockers",
  missingWhoActs: "missing_who_acts",
  invalidEscalate: "invalid_escalate",
} as const;

export type ReportViolation = (typeof REPORT_VIOLATIONS)[keyof typeof REPORT_VIOLATIONS];

/**
 * Validate parsed report data against the §3.3 contract.
 * Returns a list of violation codes (empty = valid).
 */
export function validateReport(data: ReportData | null): ReportViolation[] {
  const violations: ReportViolation[] = [];
  if (!data) return [REPORT_VIOLATIONS.missingFrontMatter];

  const tier = completionTier(data.completion);
  if (tier == null) violations.push(REPORT_VIOLATIONS.invalidCompletion);

  const status = data.status_after;
  if (status !== "done" && status !== "in_review" && status !== "blocked") {
    violations.push(REPORT_VIOLATIONS.invalidStatusAfter);
  }

  if (data.escalate !== "none" && data.escalate !== "judge") {
    violations.push(REPORT_VIOLATIONS.invalidEscalate);
  }

  if (tier != null && (status === "done" || status === "blocked")) {
    if (tier === 100 && status === "blocked") {
      violations.push(REPORT_VIOLATIONS.statusMismatch);
    }
    if (tier !== 100 && status === "done") {
      violations.push(REPORT_VIOLATIONS.statusMismatch);
    }
  }

  // 95 means "only minor open questions, nothing blocked": no blocker required.
  if (tier != null && tier !== 100 && tier !== 95 && data.blockers.length === 0) {
    violations.push(REPORT_VIOLATIONS.missingBlockers);
  }

  if (data.blockers.some((b) => b.who_acts.trim() === "")) {
    // A blocker without an owner is only a contract breach when the report
    // leans on it: blocked status, or any sub-100 completion.
    if (status === "blocked" || (tier != null && tier !== 100)) {
      violations.push(REPORT_VIOLATIONS.missingWhoActs);
    }
  }

  return violations;
}
