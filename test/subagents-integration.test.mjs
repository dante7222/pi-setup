import assert from "node:assert/strict";
import { EventEmitter, on, once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { json } from "node:stream/consumers";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { pruneSubagentDirs, SubagentManager } from "../extensions/subagents/manager.ts";
import { validateTasks } from "../extensions/subagents/tasks.ts";
import { RpcProcess } from "../extensions/subagents/rpc.ts";

const path = (relative) => fileURLToPath(new URL(relative, import.meta.url));
const invocation = { command: process.execPath, prefix: [path("../node_modules/@earendil-works/pi-coding-agent/dist/cli.js")] };
const model = "offline/integration";
const timeout = 20_000;

// Keep each HTTP response open until the test releases it. No provider, proxy, project
// settings, or parent Pi session variables are inherited by the CLI or its workers.
async function offline(t, probeFirst = false) {
  const home = await mkdtemp(join(tmpdir(), "pi-subagents-integration-"));
  const agent = join(home, "agent");
  const log = join(home, "processes.jsonl");
  const env = { HOME: home, USERPROFILE: home, TMPDIR: home, PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1", PI_TEST_PROCESS_LOG: log };
  const server = createServer();
  const failure = new AbortController();
  const signal = AbortSignal.any([t.signal, failure.signal]);
  const requests = on(server, "request", { signal });
  let received = 0;
  let served = 0;
  server.on("request", () => received++);
  const fixture = {
    cwd: home, env, invocation, failure, signal,
    async processes() {
      return (await readFile(log, "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line));
    },
    async next() {
      const { value: [request, response] } = await requests.next();
      assert.equal(request.url, "/v1/chat/completions");
      const body = await json(request);
      assert.equal(body.model, "integration");
      assert.equal(body.stream, true);
      return {
        messages: body.messages,
        tools: (body.tools ?? []).map((tool) => tool.function.name),
        reply(value) {
          const delta = typeof value === "string" ? { content: value } : { tool_calls: [{
            index: 0, id: "delegate", type: "function", function: { name: "subagents", arguments: JSON.stringify(value) },
          }] };
          const chunk = {
            id: `chatcmpl-${++served}`, object: "chat.completion.chunk", created: 1, model: body.model,
            choices: [{ index: 0, delta: { role: "assistant", ...delta }, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }],
            usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
          };
          response.writeHead(200, { "Content-Type": "text/event-stream" });
          response.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
        },
      };
    },
  };
  t.after(async () => {
    server.close();
    server.closeAllConnections();
    try {
      const exit = await fixture.stop?.();
      for (const { pid } of await fixture.processes()) {
        assert.throws(() => process.kill(pid, 0), { code: "ESRCH" }, `Pi process ${pid} still running`);
      }
      if (exit) assert.equal(exit.code, 0, exit.stderr);
      assert.equal(received, served, "unexpected provider request");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
  await mkdir(agent);
  await writeFile(log, "");
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  await writeFile(join(agent, "models.json"), JSON.stringify({ providers: { offline: {
    api: "openai-completions", apiKey: "mock", baseUrl: `http://127.0.0.1:${server.address().port}/v1`, models: [{ id: "integration" }],
  } } }));
  const extensions = [path("../extensions/subagents/index.ts"), path("./fixtures/subagents-probe.ts")];
  if (probeFirst) extensions.reverse();
  await writeFile(join(agent, "settings.json"), JSON.stringify({
    retry: { enabled: false }, cacheWarming: "off",
    extensions: [...extensions, "-builtin:llama.cpp", "-builtin:mcp"],
  }));
  return fixture;
}

function content(message) {
  return typeof message.content === "string" ? message.content : message.content.map((block) => block.text).join("");
}

async function delegate(t, tasks, slowSettle = false, collision = false) {
  const fixture = await offline(t, slowSettle);
  if (slowSettle) fixture.env.PI_TEST_SLOW_SETTLE = "1";
  if (collision) fixture.env.PI_TEST_COLLISION = "1";
  const events = new EventEmitter();
  let settlements = 0;
  const rpc = new RpcProcess(["--mode", "rpc", "--model", model, "--no-session", "--no-approve"], fixture, (event) => {
    if (event.type === "agent_settled") settlements++;
    if (event.type === "extension_error" || event.isError || event.message?.errorMessage) {
      fixture.failure.abort(new Error(JSON.stringify(event)));
    }
    // The parent records worker usage synchronously when the report reaches its outbox.
    if (event.type === "entry_appended" && event.entry.kind === "subagent") events.emit("report");
    if (event.type === "entry_appended" && event.entry.customType === "test-settle-start") events.emit("settling");
    events.emit(event.type);
  });
  fixture.stop = async () => {
    await rpc.close();
    return rpc.exited;
  };
  await rpc.request({ type: "prompt", message: "PARENT_ONLY_PROMPT" });
  const first = await fixture.next();
  assert.ok(first.tools.includes("subagents"));
  first.reply({ action: "run", tasks });
  // The parent tool-result request and the worker requests may arrive in any order.
  const calls = await Promise.all(Array.from({ length: tasks.length + 1 }, () => fixture.next()));
  const parent = calls.find((call) => call.messages.at(-1).role === "tool");
  assert.ok(parent);
  assert.equal(content(parent.messages.at(-1)), `started: ${tasks.map(({ name }) => name).join(", ")}`);
  const workers = tasks.map(({ task }) => {
    const worker = calls.find((call) => content(call.messages.at(-1)) === task);
    assert.ok(worker, `missing worker prompt: ${task}`);
    assert.deepEqual(worker.messages.map((message) => message.role), ["system", "user"]);
    assert.match(content(worker.messages[0]), /worker subagent/);
    assert.doesNotMatch(content(worker.messages[0]), /PARENT_ONLY_PROMPT|TASK_ALPHA|TASK_BETA/);
    assert.ok(worker.tools.includes("read"));
    assert.ok(!worker.tools.includes("subagents"));
    return worker;
  });
  function replyAndWait(call, text, event) {
    const done = once(events, event, { signal: fixture.signal });
    call.reply(text);
    return done;
  }
  async function checkDelivery(...bodies) {
    const delivery = await fixture.next();
    for (const body of bodies) {
      assert.equal(JSON.stringify(delivery.messages).split(body).length - 1, 1, `provider occurrences of ${body}`);
    }
    assert.ok(delivery.messages.some((message) => message.role === "user" && bodies.every((body) => content(message).includes(body))));
    await replyAndWait(delivery, "Reports received.", "agent_settled");
    const { entries } = await rpc.request({ type: "get_entries" });
    const reports = entries.filter((entry) => entry.type === "custom_message" && entry.customType === "subagent-report");
    assert.equal(reports.length, 1);
    const { details, content: text } = reports[0];
    assert.ok(details.deliveryId && !JSON.stringify(delivery.messages).includes(details.deliveryId));
    // Wake commands are dispatched by Pi; no synthetic user message reaches the model or history.
    assert.doesNotMatch(JSON.stringify(delivery.messages), /\/subagents(?::\d+)? deliver /);
    assert.doesNotMatch(JSON.stringify(entries), /\/subagents(?::\d+)? deliver /);
    assert.ok(text.length <= 6000 && details.reports.length === tasks.length);
    assert.doesNotMatch(text, /k tok\]/);
    assert.equal((await fixture.processes()).length, tasks.length + 1);
    return { entries, settlements };
  }
  return { workers, parent, replyAndWait, checkDelivery, rpc, events, fixture };
}

test("Pi batches two isolated workers into one automatic delivery after the parent settles", { timeout }, async (t) => {
  const { workers: [alpha, beta], parent, replyAndWait, checkDelivery } = await delegate(t, [
    { name: "alpha", task: "TASK_ALPHA" }, { name: "beta", task: "TASK_BETA" },
  ]);
  // Cross the settlement boundary with exactly one worker done. No partial wake-up.
  await replyAndWait(alpha, "RESULT_ALPHA_73", "report");
  await replyAndWait(parent, "Delegated.", "agent_settled");
  beta.reply("RESULT_BETA_82");
  const { settlements } = await checkDelivery("RESULT_ALPHA_73", "RESULT_BETA_82");
  assert.equal(settlements, 2);
});

test("Pi continues with a ready report exactly once even with a slow agent_settled hook", { timeout }, async (t) => {
  const { workers: [alpha], parent, replyAndWait, checkDelivery } = await delegate(t, [{ name: "alpha", task: "TASK_ALPHA" }], true);
  await replyAndWait(alpha, "RESULT_ALPHA_73", "report");
  parent.reply("Delegated.");
  const { entries, settlements } = await checkDelivery("RESULT_ALPHA_73");
  assert.ok(entries.some((entry) => entry.customType === "test-slow-settle"));
  assert.equal(settlements, 1, "the report must continue the original run");
});

test("a report arriving inside another extension's slow settlement hook wakes Pi only once", { timeout }, async (t) => {
  const { workers: [alpha], parent, replyAndWait, checkDelivery } = await delegate(t, [{ name: "alpha", task: "TASK_ALPHA" }], true);
  await replyAndWait(parent, "Delegated.", "settling");
  await replyAndWait(alpha, `RESULT_LATE_91\n${"x".repeat(8000)}`, "report");
  const { entries, settlements } = await checkDelivery("RESULT_LATE_91");
  assert.equal(settlements, 2);
  const report = entries.find((entry) => entry.customType === "subagent-report");
  assert.ok(report.content.length <= 1500);
  assert.match(report.content, /full report: .*\.md/);
});

test("a command collision uses Pi's resolved name without exposing a wake ticket", { timeout }, async (t) => {
  const { workers: [alpha], parent, rpc, replyAndWait, checkDelivery } = await delegate(t, [{ name: "alpha", task: "TASK_ALPHA" }], false, true);
  const { commands } = await rpc.request({ type: "get_commands" });
  assert.equal(commands.filter((command) => /^subagents:\d+$/.test(command.name)).length, 2);
  await replyAndWait(parent, "Delegated.", "agent_settled");
  alpha.reply("RESULT_COLLISION");
  await checkDelivery("RESULT_COLLISION");
});

for (const order of ["report first", "prompt first"]) {
  test(`slow Pi settlement preserves a deferred user prompt and a worker report: ${order}`, { timeout }, async (t) => {
    const { workers: [alpha], parent, rpc, fixture, replyAndWait, checkDelivery } = await delegate(t, [{ name: "alpha", task: "TASK_ALPHA" }], true);
    await replyAndWait(parent, "Delegated.", "settling");
    const report = () => replyAndWait(alpha, "DEFERRED_RESULT", "report");
    if (order === "report first") {
      await report();
      await delay(100); // Let the parent's zero-delay coalescer enqueue its command.
    }
    const accepted = rpc.request({ type: "prompt", message: "REAL_DEFERRED_PROMPT" }, 8000);
    if (order === "prompt first") {
      await rpc.request({ type: "get_state" }); // The prompt is now deferred inside Pi.
      await report();
    }
    assert.equal((await accepted).disposition, "started");
    const prompt = await fixture.next();
    assert.equal(content(prompt.messages.at(-1)), "REAL_DEFERRED_PROMPT");
    if (JSON.stringify(prompt.messages).includes("DEFERRED_RESULT")) {
      await replyAndWait(prompt, "Both received.", "agent_settled");
    } else {
      prompt.reply("Received user input.");
      await checkDelivery("DEFERRED_RESULT");
    }
    const { entries } = await rpc.request({ type: "get_entries" });
    assert.equal(entries.filter((entry) => entry.customType === "subagent-report").length, 1);
    assert.equal(entries.filter((entry) => entry.message?.role === "user" && content(entry.message) === "REAL_DEFERRED_PROMPT").length, 1);
  });
}

test("a worker finishing during idle-looking input preflight leaves the real prompt in charge", { timeout }, async (t) => {
  const { workers: [alpha], parent, replyAndWait, rpc, fixture } = await delegate(t, [{ name: "alpha", task: "TASK_ALPHA" }]);
  await replyAndWait(parent, "Delegated.", "agent_settled");
  // Hold the normal RPC cancellation until the report is in the parent outbox.
  const dialog = Promise.withResolvers();
  const write = rpc.write.bind(rpc);
  t.mock.method(rpc, "write", (message) => {
    if (message.type === "extension_ui_response") dialog.resolve(message);
    else write(message);
  });
  const accepted = rpc.request({ type: "prompt", message: "PROMPT_IN_PREFLIGHT" });
  const cancel = await dialog.promise;
  await replyAndWait(alpha, "RESULT_IN_PREFLIGHT", "report");
  assert.ok(!(await rpc.request({ type: "get_entries" })).entries.some((entry) => entry.customType === "subagent-report"));
  write(cancel);
  const [{ disposition }, next] = await Promise.all([accepted, fixture.next()]);
  assert.equal(disposition, "started");
  assert.equal(content(next.messages.at(-1)), "PROMPT_IN_PREFLIGHT");
  assert.equal(JSON.stringify(next.messages).split("RESULT_IN_PREFLIGHT").length, 2);
  await replyAndWait(next, "Both received.", "agent_settled");
});

function manage(fixture, limits = {}) {
  const manager = new SubagentManager({
    invocation, dir: join(fixture.cwd, "sessions", "parent"), env: fixture.env, limits,
    promptExtension: path("../extensions/subagents/worker-prompt.ts"), hooks: { changed() {}, report() {} },
  });
  fixture.stop = () => manager.dispose();
  return manager;
}

function workerInput(t, manager) {
  const input = Promise.withResolvers();
  const event = manager.event.bind(manager);
  t.mock.method(manager, "event", (worker, rpc, value) => {
    if (value.entry?.customType === "test-worker-input") input.resolve();
    event(worker, rpc, value);
  });
  return input.promise;
}

for (const phase of ["startup", "input", "prepare", "continuation", "merged", "handled"]) {
  test(`stopping a Pi worker in ${phase} cannot start its task during slow shutdown`, { timeout }, async (t) => {
    const fixture = await offline(t);
    fixture.env.PI_TEST_PAUSE = phase;
    const manager = manage(fixture, phase === "merged" ? { maxRunning: 0 } : {});
    const input = workerInput(t, manager);
    const [worker] = manager.spawn([{ name: "cancel", role: "worker", task: "ORIGINAL_TASK", cwd: fixture.cwd, model }]);
    if (phase === "merged") {
      manager.stop(["cancel"]); // No slot yet, so the first send includes the original task.
      manager.limits.maxRunning = 1;
      await manager.send("cancel", "DISCARD_FOLLOW_UP");
    }
    if (phase === "continuation") {
      (await fixture.next()).reply("First answer.");
      assert.equal((await manager.wait([], 5)).reports[0].state, "done");
      await manager.send("cancel", "DISCARD_FOLLOW_UP");
    }
    if (phase !== "startup") await input;
    else while (!(await fixture.processes()).length) await delay(10);
    manager.stop(["cancel"]);
    const { reports } = await manager.wait([], 8);
    assert.deepEqual(reports.map((report) => report.state), ["cancelled"]);
    if (phase === "startup" || phase === "input") {
      assert.equal(worker.pendingPrompt, "ORIGINAL_TASK");
      const [launch] = await fixture.processes();
      await assert.rejects(readFile(launch.file), { code: "ENOENT" });
    }
    // Pi can persist a user entry during before_agent_start abort. Whether
    // it did or not, the explicitly resumed worker needs exactly one copy.
    delete fixture.env.PI_TEST_PAUSE;
    await manager.send("cancel", "NEW_WORK");
    const next = await fixture.next();
    const users = next.messages.filter((m) => m.role === "user").map(content);
    assert.doesNotMatch(JSON.stringify(next.messages), /DISCARD_FOLLOW_UP/);
    assert.equal(users.at(-1).endsWith("NEW_WORK"), true);
    assert.equal(users.join("\n").match(/ORIGINAL_TASK/g)?.length ?? 0, phase === "handled" ? 0 : 1);
    next.reply("Resumed.");
    assert.equal((await manager.wait([], 5)).reports[0].state, "done");
    // The fixture also fails teardown on any unserved provider request.
  });
}

test("a cancelled first input after a handled task is never mistaken for the original", { timeout }, async (t) => {
  const fixture = await offline(t);
  fixture.env.PI_TEST_PAUSE = "handled";
  const manager = manage(fixture);
  const [worker] = manager.spawn([{ name: "handled", role: "worker", task: "ORIGINAL_TASK", cwd: fixture.cwd, model }]);
  const { reports: [handled] } = await manager.wait([], 5);
  assert.match(handled.error, /handled without starting/);
  fixture.env.PI_TEST_PAUSE = "continuation";
  const preparing = workerInput(t, manager);
  await manager.send("handled", "DISCARD_FOLLOW_UP");
  await preparing;
  manager.stop(["handled"]);
  assert.equal((await manager.wait([], 5)).reports[0].state, "cancelled");
  const launch = (await fixture.processes()).at(-1);
  const transcript = await readFile(launch.file, "utf8");
  delete fixture.env.PI_TEST_PAUSE;
  await manager.send("handled", "RESUME");
  const resumed = await fixture.next();
  resumed.reply("OK");
  assert.equal((await manager.wait([], 5)).reports[0].state, "done");
  assert.equal(worker.runs, 3);
  assert.deepEqual(resumed.messages.filter((m) => m.role === "user").map(content), ["[Follow-up cancelled before delivery.]", "RESUME"]);
  assert.doesNotMatch(transcript, /DISCARD|ORIGINAL_TASK/);
});

test("an aborted extension replacement cannot resurrect the RPC input it handled", { timeout }, async (t) => {
  const fixture = await offline(t);
  fixture.env.PI_TEST_PAUSE = "replacement";
  const manager = manage(fixture);
  const [worker] = manager.spawn([{ name: "handled", role: "worker", task: "ORIGINAL_TASK", cwd: fixture.cwd, model }]);
  const { reports: [handled] } = await manager.wait([], 5);
  assert.match(handled.error, /handled without starting/);
  await worker.closing;
  const [launch] = await fixture.processes();
  const transcript = await readFile(launch.file, "utf8");
  assert.doesNotMatch(transcript, /ORIGINAL_TASK|REPLACEMENT/);
  delete fixture.env.PI_TEST_PAUSE;
  await manager.send("handled", "RESUME");
  const resumed = await fixture.next();
  resumed.reply("OK");
  assert.equal((await manager.wait([], 5)).reports[0].state, "done");
  assert.doesNotMatch(JSON.stringify(resumed.messages), /ORIGINAL_TASK|REPLACEMENT/);
});

for (const ack of ["late", "lost"]) test(`a deadline during prompt preparation cannot duplicate the task on resume: ${ack} reply`, { timeout }, async (t) => {
  const fixture = await offline(t);
  fixture.env.PI_TEST_PAUSE = "prepare";
  const manager = manage(fixture, { runTimeoutMs: 10_000 });
  const preparing = workerInput(t, manager);
  // Expire the parent deadline while the real child is inside before_agent_start.
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const [worker] = manager.spawn([{ name: "late", role: "worker", task: "ORIGINAL_TASK", cwd: fixture.cwd, model }]);
  await preparing;
  // Model losing the tail of stdout without preventing Pi from flushing its session file.
  if (ack === "lost") worker.rpc.child.stdout.removeAllListeners("data");
  t.mock.timers.tick(manager.limits.runTimeoutMs);
  t.mock.timers.reset();
  const { reports: [failure] } = await manager.wait([], 5);
  assert.match(failure.error, /Timed out/);
  const [launch] = await fixture.processes();
  assert.match(await readFile(launch.file, "utf8"), /ORIGINAL_TASK/);
  delete fixture.env.PI_TEST_PAUSE;
  await manager.send("late", "RETRY");
  const retry = await fixture.next();
  const users = retry.messages.filter((m) => m.role === "user").map(content);
  retry.reply("Recovered.");
  assert.equal((await manager.wait([], 5)).reports[0].state, "done");
  assert.deepEqual(users, ["ORIGINAL_TASK", "RETRY"]);
});

for (const merged of [false, true]) test(`a preflight deadline retains undelivered ${merged ? "merged" : "standalone"} follow-ups`, { timeout }, async (t) => {
  const fixture = await offline(t);
  fixture.env.PI_TEST_PAUSE = "continuation";
  const manager = manage(fixture, { runTimeoutMs: 10_000, maxRunning: merged ? 0 : 1 });
  const preparing = workerInput(t, manager);
  manager.spawn([{ name: "retry", role: "worker", task: "ORIGINAL_TASK", cwd: fixture.cwd, model }]);
  if (merged) {
    manager.stop(["retry"]);
    manager.limits.maxRunning = 1;
  } else {
    (await fixture.next()).reply("First answer.");
    assert.equal((await manager.wait([], 5)).reports[0].state, "done");
  }
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await manager.send("retry", "RETRY_FOLLOW_UP");
  await preparing;
  t.mock.timers.tick(manager.limits.runTimeoutMs);
  t.mock.timers.reset();
  const { reports: [failure] } = await manager.wait([], 5);
  assert.match(failure.error, /Timed out/);
  delete fixture.env.PI_TEST_PAUSE;
  await manager.send("retry", "RESUME");
  const retry = await fixture.next();
  retry.reply("Recovered.");
  assert.equal((await manager.wait([], 5)).reports[0].state, "done");
  const users = retry.messages.filter((m) => m.role === "user").map(content);
  assert.equal(users.at(-1), "RETRY_FOLLOW_UP\n\nRESUME");
  assert.equal(users.join("\n").match(/ORIGINAL_TASK/g)?.length, 1);
});

test("a crash after agent_start but before persistence replays the original task once", { timeout }, async (t) => {
  const fixture = await offline(t);
  fixture.env.PI_TEST_CRASH = "1";
  fixture.env.PI_TEST_CUSTOM_START = "1";
  const manager = manage(fixture);
  manager.spawn([{ name: "crash", role: "worker", task: "ORIGINAL_TASK", cwd: fixture.cwd, model }]);
  const { reports: [failure] } = await manager.wait([], 8);
  assert.match(failure.error, /exited \(44\)/);
  delete fixture.env.PI_TEST_CRASH;
  await manager.send("crash", "RETRY");
  const retry = await fixture.next();
  assert.equal(content(retry.messages.at(-1)), "ORIGINAL_TASK\n\nRETRY");
  retry.reply("Recovered.");
  assert.equal((await manager.wait([], 5)).reports[0].state, "done");
});

test("a nested reviewer's project denial is respected by real Pi", { timeout }, async (t) => {
  const fixture = await offline(t);
  const nested = join(fixture.cwd, "nested");
  await mkdir(join(nested, ".pi"), { recursive: true });
  await writeFile(join(nested, ".pi", "settings.json"), "{}");
  await writeFile(join(fixture.env.PI_CODING_AGENT_DIR, "trust.json"), JSON.stringify({ [await realpath(nested)]: false }));
  const manager = manage(fixture);
  manager.spawn(validateTasks([{ name: "nested", role: "reviewer", task: "REVIEW", cwd: nested }], { cwd: fixture.cwd, model, trusted: true }, new Set()));
  const review = await fixture.next();
  assert.equal((await fixture.processes())[0].trusted, false);
  assert.deepEqual(review.tools.sort(), ["bash", "read"]);
  review.reply("Reviewed.");
  assert.equal((await manager.wait([], 5)).reports[0].state, "done");
});

test("send revives a released Pi worker with its persisted --session-id history", { timeout }, async (t) => {
  const fixture = await offline(t);
  const manager = manage(fixture, { idleMs: 0 });
  const [worker] = manager.spawn([{ name: "memory", role: "worker", task: "FIRST_TASK", cwd: fixture.cwd, model }]);
  const original = worker.rpc;
  (await fixture.next()).reply("FIRST_ANSWER_17");
  const exit = await original.exited;
  assert.equal(exit.code, 0, exit.stderr);
  assert.equal(worker.rpc, undefined);
  assert.equal(worker.state, "idle");
  assert.equal(manager.take()[0].text, "FIRST_ANSWER_17");
  const root = join(fixture.cwd, "sessions");
  await pruneSubagentDirs(root, "other", { maxSessions: 1, maxAgeMs: 0 });
  assert.equal(await readFile(join(root, "parent", `${worker.sessionId}-1.md`), "utf8"), "FIRST_ANSWER_17");
  await manager.send("memory", "FOLLOW_UP");
  const followUp = await fixture.next();
  assert.deepEqual(followUp.messages.filter((message) => message.role !== "system").map((message) => [message.role, content(message)]), [
    ["user", "FIRST_TASK"], ["assistant", "FIRST_ANSWER_17"], ["user", "FOLLOW_UP"],
  ]);
  followUp.reply("NEW_ANSWER_29");
  const { reports } = await manager.wait([], 5);
  assert.deepEqual(reports.map((report) => report.text), ["NEW_ANSWER_29"]);
  const launches = await fixture.processes();
  assert.equal(launches.length, 2);
  const [first, revived] = launches;
  assert.notEqual(first.pid, revived.pid);
  assert.ok(first.file);
  assert.equal(first.file, revived.file);
  for (const launch of launches) {
    assert.equal(launch.requested, worker.sessionId);
    assert.equal(launch.session, worker.sessionId);
  }
});
