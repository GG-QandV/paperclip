import type { PaperclipPluginManifestV1 } from "@paperclipai/plugin-sdk";

// SPEC-001 §3.6 capabilities (minimum). One addition is forced by the host
// validator (packages/shared/src/validators/plugin.ts:1162-1175): declaring
// `database` (needed for database.coreReadTables) requires
// database.namespace.migrate. The plugin ships an empty migrations dir and
// never writes to its namespace; it only reads heartbeat_runs.
const manifest: PaperclipPluginManifestV1 = {
  id: "paperclip.owner-gate",
  apiVersion: 1,
  version: "0.1.0",
  displayName: "Owner Gate",
  description:
    "Tracks SPEC-001 gate stages per issue, validates report/task contracts, records traps, and reconciles missed run events from heartbeat_runs. Never changes issue statuses.",
  author: "Paperclip",
  categories: ["automation"],
  capabilities: [
    "issues.read",
    "issue.documents.read",
    "issue.comments.create",
    "events.subscribe",
    "plugin.state.read",
    "plugin.state.write",
    "api.routes.register",
    "jobs.schedule",
    "database.namespace.read",
    "database.namespace.migrate",
  ],
  entrypoints: {
    worker: "./dist/worker.js",
  },
  instanceConfigSchema: {
    type: "object",
    properties: {
      thresholdStartedMin: {
        type: "number",
        title: "Threshold: started (min)",
        description: "Minutes from previous stage before `started` is overdue (SPEC-001 §3.1 default 30).",
        default: 30,
      },
      thresholdExecutedMin: {
        type: "number",
        title: "Threshold: executed (min)",
        description: "Default minutes before `executed` is overdue (120). A task document thresholdMin overrides this.",
        default: 120,
      },
      thresholdRecordedMin: {
        type: "number",
        title: "Threshold: recorded (min)",
        default: 15,
      },
      thresholdReportReadMin: {
        type: "number",
        title: "Threshold: report_read (min)",
        default: 60,
      },
      thresholdDecidedMin: {
        type: "number",
        title: "Threshold: decided (min)",
        default: 240,
      },
      thresholdClosedMin: {
        type: "number",
        title: "Threshold: closed (min)",
        default: 240,
      },
      observerAgentIds: {
        type: "array",
        items: { type: "string" },
        title: "Observer agent IDs",
        description:
          "Agent IDs allowed to call POST gate/stage and POST gate/task-hash (SPEC-001 §3.5). Empty = nobody is allowed via agent id, except the stage-token owner.",
        default: [],
      },
      stageTokenSha256: {
        type: "string",
        title: "Stage token sha256",
        description:
          "sha256 hex of the X-Gate-Stage-Token value accepted on POST gate/stage and POST gate/task-hash. Store only the hash, never the token.",
        default: "",
      },
    },
  },
  database: {
    namespaceSlug: "owner_gate",
    migrationsDir: "migrations",
    coreReadTables: ["heartbeat_runs"],
  },
  jobs: [
    {
      jobKey: "gate-reconcile",
      displayName: "Gate Reconcile",
      description:
        "Every 5 minutes: read heartbeat_runs (24h window), backfill missed stages, flag interrupted runs, and record overdue/no-report traps (SPEC-001 §3.1 P3).",
      schedule: "*/5 * * * *",
    },
  ],
  apiRoutes: [
    {
      routeKey: "overdue",
      method: "GET",
      path: "/overdue",
      auth: "agent",
      capability: "api.routes.register",
      checkoutPolicy: "none",
      companyResolution: { from: "query", key: "companyId" },
    },
    {
      routeKey: "traps",
      method: "GET",
      path: "/traps",
      auth: "agent",
      capability: "api.routes.register",
      checkoutPolicy: "none",
      companyResolution: { from: "query", key: "companyId" },
    },
    {
      routeKey: "stage",
      method: "POST",
      path: "/gate/stage",
      auth: "agent",
      capability: "api.routes.register",
      checkoutPolicy: "none",
      companyResolution: { from: "body", key: "companyId" },
    },
    {
      routeKey: "task-hash",
      method: "POST",
      path: "/gate/task-hash",
      auth: "agent",
      capability: "api.routes.register",
      checkoutPolicy: "none",
      companyResolution: { from: "body", key: "companyId" },
    },
  ],
};

export default manifest;
