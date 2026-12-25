import { definePlugin, runWorker } from "@paperclipai/plugin-sdk";
import { createGateHandlers, type GateHandlers } from "./handlers.js";

let handlers: GateHandlers | null = null;

const plugin = definePlugin({
  async setup(ctx) {
    handlers = createGateHandlers(ctx);
    const h = handlers;

    ctx.events.on("issue.created", (event) => h.handleEvent(event));
    ctx.events.on("issue.updated", (event) => h.handleEvent(event));
    ctx.events.on("issue.checked_out", (event) => h.handleEvent(event));
    ctx.events.on("issue.document.created", (event) => h.handleEvent(event));
    ctx.events.on("issue.document.updated", (event) => h.handleEvent(event));
    ctx.events.on("agent.run.started", (event) => h.handleEvent(event));
    ctx.events.on("agent.run.finished", (event) => h.handleEvent(event));
    ctx.events.on("agent.run.failed", (event) => h.handleEvent(event));
    ctx.events.on("agent.run.cancelled", (event) => h.handleEvent(event));

    ctx.jobs.register("gate-reconcile", async () => {
      await h.handleJob();
    });

    ctx.logger.info("owner-gate plugin setup complete");
  },

  async onApiRequest(input) {
    if (!handlers) {
      return { status: 503, body: { error: "owner-gate worker not ready" } };
    }
    return handlers.handleApiRequest(input);
  },

  async onConfigChanged() {
    handlers?.clearConfigCache();
  },

  async onHealth() {
    return { status: "ok", message: "Owner Gate plugin ready" };
  },
});

export default plugin;
runWorker(plugin, import.meta.url);
