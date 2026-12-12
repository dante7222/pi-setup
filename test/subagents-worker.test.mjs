import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { json } from "node:stream/consumers";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { RpcProcess } from "../extensions/subagents/rpc.ts";
import { systemPrompt } from "../extensions/subagents/tasks.ts";

// A context_with_system inspection alone misses Pi's subsequent forced-prompt projection.
test("Pi sends the worker role through late overrides and reminds once after an omitted length stop", { timeout: 20_000 }, async (t) => {
  const home = await mkdtemp(join(tmpdir(), "pi-worker-prompt-"));
  const agent = join(home, "agent");
  const later = join(home, "later.ts");
  const role = systemPrompt("reviewer");
  const requests = [];
  const server = createServer(async (req, res) => {
    const { messages, model } = await json(req);
    requests.push(messages);
    // Leave an older complete answer in view, then truncate both the next reply and its reminder.
    const truncated = requests.length === 2 || requests.length === 3;
    const chunk = {
      id: `chatcmpl-${requests.length}`, object: "chat.completion.chunk", created: 1, model,
      choices: [{ index: 0, delta: { role: "assistant", content: truncated ? "partial" : "done" }, finish_reason: truncated ? "length" : "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 },
    };
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
  });
  let rpc;
  t.after(async () => {
    server.close();
    server.closeAllConnections();
    await rpc?.close();
    await rm(home, { recursive: true, force: true });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  await mkdir(agent);
  await writeFile(join(agent, "APPEND_SYSTEM.md"), "Worker addendum");
  await writeFile(join(agent, "models.json"), JSON.stringify({ providers: { offline: {
    api: "openai-completions", apiKey: "mock", baseUrl: `http://127.0.0.1:${server.address().port}/v1`, models: [{ id: "local" }],
  } } }));
  await writeFile(later, `export default function (pi) {
    pi.on("before_agent_start", (event) => {
      if (!event.systemPromptOptions.sections.subagent) throw new Error("Wrong extension order");
      if (event.prompt === "first") return { systemPrompt: "Forced first" };
      if (event.prompt === "second") event.systemPromptOptions.forceSystemPrompt = "Forced second";
      else return { systemPrompt: event.systemPrompt + " Chained" };
    });
    pi.on("session_before_compact", () => ({ cancel: true }));
  }`);
  const events = new EventEmitter();
  const errors = [];
  const path = (relative) => fileURLToPath(new URL(relative, import.meta.url));
  rpc = new RpcProcess([
    "--mode", "rpc", "--model", "offline/local", "--no-session", "--no-approve", "--no-extensions",
    "-e", path("../extensions/subagents/worker-prompt.ts"), "-e", later,
  ], {
    invocation: { command: process.execPath, prefix: [path("../node_modules/@earendil-works/pi-coding-agent/dist/cli.js")] },
    cwd: home, env: {
      HOME: home, USERPROFILE: home, TMPDIR: home, PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1", PI_SCHEDULE_LAUNCHD: "0",
      PI_SUBAGENT: "1", PI_SUBAGENT_PROMPT: role,
    },
  }, (event) => {
    if (event.type === "extension_error" || event.message?.errorMessage) errors.push(event);
    events.emit(event.type);
  });
  for (const message of ["first", "second", "third"]) {
    const settled = once(events, "agent_settled", { signal: t.signal });
    await rpc.request({ type: "prompt", message });
    await settled;
    assert.deepEqual(errors, []);
  }
  assert.equal(requests.length, 4, "only the second prompt should continue, exactly once");
  assert.deepEqual(requests.slice(0, 3).map(([head]) => [head.role, head.content]), [
    ["system", `Forced first\n\n${role}`], ["system", `Forced second\n\n${role}`], ["system", `Forced second\n\n${role}`],
  ]);
  const chained = requests[3][0].content;
  assert.match(chained, /Worker addendum[\s\S]*Chained$/);
  assert.equal(chained.split(role).length - 1, 1, "a chained override already includes the role");
  const { entries } = await rpc.request({ type: "get_entries" });
  const truncated = entries.find((entry) => entry.message?.stopReason === "length");
  assert.ok(entries.some((entry) => entry.type === "context_edit" && entry.targetId === truncated.id && entry.replacement === null));
  assert.equal(entries.filter((entry) => entry.customType === "subagent-report-reminder").length, 1);
  assert.doesNotMatch(JSON.stringify(requests[2]), /partial/);
  assert.match(JSON.stringify(requests[2].at(-1)), /final report as text/);
});
