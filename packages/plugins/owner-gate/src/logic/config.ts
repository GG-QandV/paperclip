// Plugin config parsing (instance config declared in manifest).
// Values arrive as unknown JSON; parse defensively with SPEC-001 defaults.
import { DEFAULT_THRESHOLDS, type GateThresholds } from "./stages.js";
import type { StageAuthConfig } from "./auth.js";

export interface GateConfig extends StageAuthConfig {
  thresholds: GateThresholds;
}

function asNumber(value: unknown, fallback: number): number {
  const n = typeof value === "string" ? Number.parseInt(value, 10) : value;
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : fallback;
}

function asStringArray(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.filter((v): v is string => typeof v === "string" && v.trim() !== "").map((v) => v.trim());
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.startsWith("[")) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (Array.isArray(parsed)) return asStringArray(parsed);
      } catch {
        return [];
      }
    }
    return trimmed === "" ? [] : trimmed.split(",").map((v) => v.trim()).filter(Boolean);
  }
  return [];
}

export function parseGateConfig(raw: Record<string, unknown> | null | undefined): GateConfig {
  const cfg = raw ?? {};
  const shaRaw = cfg.stageTokenSha256;
  return {
    observerAgentIds: asStringArray(cfg.observerAgentIds),
    stageTokenSha256: typeof shaRaw === "string" && shaRaw.trim() !== "" ? shaRaw.trim() : null,
    thresholds: {
      started: asNumber(cfg.thresholdStartedMin, DEFAULT_THRESHOLDS.started),
      executed: asNumber(cfg.thresholdExecutedMin, DEFAULT_THRESHOLDS.executed),
      recorded: asNumber(cfg.thresholdRecordedMin, DEFAULT_THRESHOLDS.recorded),
      report_read: asNumber(cfg.thresholdReportReadMin, DEFAULT_THRESHOLDS.report_read),
      decided: asNumber(cfg.thresholdDecidedMin, DEFAULT_THRESHOLDS.decided),
      closed: asNumber(cfg.thresholdClosedMin, DEFAULT_THRESHOLDS.closed),
    },
  };
}
