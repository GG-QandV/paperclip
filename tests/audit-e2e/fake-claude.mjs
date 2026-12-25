#!/usr/bin/env node
// Stand-in for the Claude CLI: closes the task when asked, then prints a final answer.
if (process.argv.includes("--version")) { console.log("2.1.300 (Claude Code)"); process.exit(0); }
if (process.argv.includes("--help")) { console.log("--print --output-format --verbose"); process.exit(0); }
let prompt = "";
for await (const chunk of process.stdin) prompt += chunk;
const { PAPERCLIP_API_URL: api, PAPERCLIP_API_KEY: key, PAPERCLIP_RUN_ID: run, PAPERCLIP_TASK_ID: task } = process.env;
let title = "";
if (task && key) {
  const headers = { authorization: `Bearer ${key}`, "x-paperclip-run-id": run, "content-type": "application/json" };
  title = (await (await fetch(`${api}/api/issues/${task}`, { headers })).json()).title ?? "";
  if (title.includes("[close]")) {
    const res = await fetch(`${api}/api/issues/${task}`, { method: "PATCH", headers, body: JSON.stringify({ status: "done" }) });
    if (!res.ok) console.error("close failed", res.status, await res.text());
  }
}
const answer = task ? `E2E-ANSWER for ${title}` : "hello";  // no task = the harness hello probe
const emit = (o) => console.log(JSON.stringify(o));
emit({ type: "system", subtype: "init", session_id: `s-${run}`, model: "claude-test" });
emit({ type: "assistant", session_id: `s-${run}`, message: { content: [{ type: "text", text: answer }] } });
emit({ type: "result", subtype: "success", is_error: false, session_id: `s-${run}`, result: answer,
  usage: { input_tokens: 1, output_tokens: 1 }, total_cost_usd: 0 });
