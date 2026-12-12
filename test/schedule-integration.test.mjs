import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { RpcProcess } from "../extensions/subagents/rpc.ts";

// Exercise Pi's actual async sendUserMessage, template expansion, and CLI fork.
// A fake ExtensionAPI cannot show whether the receipt survives Pi's event queue.
test("Pi accepts the expanded scheduled prompt once; --fork leaves the remaining job with its owner", { timeout: 20_000 }, async (t) => {
  const home = await mkdtemp(join(tmpdir(), "pi-schedule-rpc-"));
  const agent = join(home, "agent");
  let requests = 0;
  const server = createServer((req, res) => {
    requests++;
    req.resume();
    const chunk = {
      id: "chatcmpl-schedule", object: "chat.completion.chunk", created: 1, model: "local",
      choices: [{ index: 0, delta: { role: "assistant", content: "accepted" }, finish_reason: "stop" }],
    };
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
  });
  const processes = [];
  t.after(async () => {
    server.close();
    server.closeAllConnections();
    await Promise.all(processes.map((rpc) => rpc.close()));
    await rm(home, { recursive: true, force: true });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  await mkdir(join(agent, "prompts"), { recursive: true });
  await writeFile(join(agent, "prompts", "example.md"), "DELIVERED $1");
  await writeFile(join(agent, "models.json"), JSON.stringify({ providers: { offline: {
    api: "openai-completions", apiKey: "mock", baseUrl: `http://127.0.0.1:${server.address().port}/v1`, models: [{ id: "local" }],
  } } }));
  const path = (relative) => fileURLToPath(new URL(relative, import.meta.url));
  await writeFile(join(agent, "settings.json"), JSON.stringify({
    retry: { enabled: false }, cacheWarming: "off",
    extensions: [path("../extensions/schedule/index.ts"), "-builtin:llama.cpp", "-builtin:mcp"],
  }));
  const events = new EventEmitter();
  const launch = (...args) => {
    const rpc = new RpcProcess(["--mode", "rpc", "--model", "offline/local", "--no-approve", ...args], {
      invocation: { command: process.execPath, prefix: [path("../node_modules/@earendil-works/pi-coding-agent/dist/cli.js")] },
      cwd: home, env: { HOME: home, USERPROFILE: home, TMPDIR: home, PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1", PI_SCHEDULE_LAUNCHD: "0" },
    }, (event) => events.emit(event.type, event));
    processes.push(rpc);
    return rpc;
  };
  const snapshots = (entries) => entries.filter((entry) => entry.customType === "schedule-jobs").map((entry) => entry.data);
  const parent = launch();
  const schedule = (args) => parent.request({ type: "prompt", message: `/schedule ${args}` });
  await schedule("in 1h /example ONCE");
  await schedule("in 2h STAY_HERE");
  const { sessionId, sessionFile } = await parent.request({ type: "get_state" });
  const saved = snapshots((await parent.request({ type: "get_entries" })).entries).at(-1);
  assert.equal(saved.ownerSessionId, sessionId);
  assert.equal(saved.jobs.length, 2);
  const settled = once(events, "agent_settled", { signal: t.signal });
  await schedule(`run ${saved.jobs[0].id}`);
  await settled;
  const { entries } = await parent.request({ type: "get_entries" });
  const history = snapshots(entries);
  assert.equal(history.at(-2).jobs[0].delivery, "dispatching");
  assert.deepEqual(history.at(-1).jobs.map((job) => job.prompt), ["STAY_HERE"]);
  const users = entries.filter((entry) => entry.message?.role === "user");
  assert.equal(users.length, 1);
  assert.match(JSON.stringify(users[0].message.content), /DELIVERED ONCE/);
  await parent.close();

  const child = launch("--fork", sessionFile);
  const fork = snapshots((await child.request({ type: "get_entries" })).entries);
  assert.deepEqual(fork.at(-2), history.at(-1), "Pi actually copied the parent snapshot");
  assert.notEqual(fork.at(-1).ownerSessionId, sessionId);
  assert.deepEqual(fork.at(-1).jobs, []);
  const resumed = launch("--session", sessionFile);
  assert.deepEqual(snapshots((await resumed.request({ type: "get_entries" })).entries).at(-1), history.at(-1));
  assert.equal(requests, 1);
});
