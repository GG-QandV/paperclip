// Stage-route authorization (SPEC-001 §3.5, D-08).
// POST stage / POST task-hash must not be callable by the task executor to
// close controller stages on its own task. Two independent credentials:
//   1. caller agent id (SDK passes actor.agentId) present in observerAgentIds
//   2. X-Gate-Stage-Token header whose sha256 matches config.stageTokenSha256
// Only the sha256 of the token is ever stored in config; the comparison is
// constant-time. The token value itself must never be logged.
import { createHash, timingSafeEqual } from "node:crypto";

export const STAGE_TOKEN_HEADER = "x-gate-stage-token";

export interface StageAuthConfig {
  observerAgentIds: string[];
  stageTokenSha256: string | null;
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function stageTokenMatches(token: string | null | undefined, expectedSha256: string | null): boolean {
  if (!token || !expectedSha256) return false;
  const actual = Buffer.from(sha256Hex(token), "utf8");
  const expected = Buffer.from(expectedSha256.toLowerCase(), "utf8");
  if (actual.length !== expected.length) return false;
  return timingSafeEqual(actual, expected);
}

export type StageAuthVerdict =
  | { ok: true; via: "observer_agent" | "stage_token" }
  | { ok: false; reason: "missing_credentials" | "observer_not_allowed" | "bad_token" };

export function authorizeStagePost(input: {
  actorAgentId: string | null | undefined;
  actorType: string | null | undefined;
  headers: Record<string, string | string[] | undefined>;
  config: StageAuthConfig;
}): StageAuthVerdict {
  const { actorAgentId, headers, config } = input;

  if (actorAgentId && config.observerAgentIds.includes(actorAgentId)) {
    return { ok: true, via: "observer_agent" };
  }

  const rawToken = headers[STAGE_TOKEN_HEADER] ?? headers["X-Gate-Stage-Token"];
  const token = Array.isArray(rawToken) ? rawToken[0] : rawToken;
  if (token && stageTokenMatches(token, config.stageTokenSha256)) {
    return { ok: true, via: "stage_token" };
  }

  if (!actorAgentId && !token) return { ok: false, reason: "missing_credentials" };
  if (token && config.stageTokenSha256) return { ok: false, reason: "bad_token" };
  return { ok: false, reason: "observer_not_allowed" };
}
