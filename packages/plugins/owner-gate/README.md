# owner-gate

Paperclip plugin implementing the owner gate from SPEC-001
(`specs/SPEC-001-owner-gate-plugin.md` in agent-exchange). It tracks gate
stages per issue, validates `task`/`report` document contracts, records
traps, and reconciles missed run events from `heartbeat_runs`.
It never changes issue statuses (SPEC-001 §3.6 / D31).

## Layout

- `src/manifest.ts` — capabilities (§3.6), routes (§3.5), job `gate-reconcile`, config schema (thresholds, `observerAgentIds`, `stageTokenSha256`).
- `src/logic/` — pure functions: `stages.ts` (transitions, overdue, reconcile), `report.ts` (front-matter + contract), `task.ts` (GATE line, sha256/bytes), `traps.ts` (append-only, max 200), `auth.ts` (stage-route authorization), `config.ts`.
- `src/handlers.ts` — SDK wiring (events, routes, job) over the pure logic.
- `src/worker.ts` — plugin entrypoint (`definePlugin` + `runWorker`).

## Notes

- **Capabilities deviation:** the manifest also requests
  `database.namespace.migrate`. The host validator
  (`packages/shared/src/validators/plugin.ts:1162`) requires it whenever
  `database` is declared, and declaring `database.coreReadTables:
  ["heartbeat_runs"]` is what enables the reconcile read. The plugin ships
  an empty `migrations/` dir and never writes to its namespace.
- **Stage authorization:** `POST /gate/stage` and `POST /gate/task-hash`
  accept either an agent in `observerAgentIds` (host passes `actor.agentId`,
  `server/src/routes/plugins.ts:1988`) or an `X-Gate-Stage-Token` header
  whose sha256 matches `stageTokenSha256` (constant-time compare). Denials
  record a `stage_auth_denied` trap without any credential value.
- **Local install:** build, then
  `paperclipai plugin install ./packages/plugins/owner-gate`
  (keep `pnpm dev` running in the package for watch-reload during development).

## Develop

```sh
pnpm --filter @paperclipai/plugin-owner-gate typecheck
pnpm --filter @paperclipai/plugin-owner-gate test
pnpm --filter @paperclipai/plugin-owner-gate build
```
