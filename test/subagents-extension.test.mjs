// Also isolate direct `node --test test/subagents-extension.test.mjs` runs:
// initializing a real manager prunes sibling subagent session directories.
import { agentDir } from "./fixtures/isolated-agent.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import subagents, { formatStarted } from "../extensions/subagents/index.ts";
import { formatReport, formatReports } from "../extensions/subagents/report.ts";
import { SubagentManager } from "../extensions/subagents/manager.ts";
import { systemPrompt } from "../extensions/subagents/tasks.ts";
import workerPrompt from "../extensions/subagents/worker-prompt.ts";

// Tests may themselves run inside a subagent, which sets this for its own process.
delete process.env.PI_SUBAGENT;

function fakePi() {
  let current;
  const registered = { tools: [], commands: [], handlers: {}, renderers: [], messages: [], usages: [] };
  const pi = {
    registerTool(tool) { registered.tools.push(tool); },
    registerCommand(name, command) { registered.commands.push({ name, command }); },
    registerMessageRenderer(type) { registered.renderers.push(type); },
    getCommands() { return registered.commands.map(({ name, command }) => ({ source: "extension", name, description: command.description })); },
    on(event, handler) {
      registered.handlers[event] = event === "session_start" ? (start, ctx) => {
        current = ctx;
        return handler(start, ctx);
      } : handler;
    },
    sendMessage(message, options) {
      registered.messages.push({ message, options });
      current.state.branch.push({ type: "custom_message", ...message });
    },
    sendUserMessage(text, options) {
      assert.equal(options.expandPromptTemplates, true);
      assert.match(text, /^\/subagents /);
      return registered.commands[0].command.handler(text.slice("/subagents ".length), current);
    },
    appendUsage(record) { registered.usages.push(record); },
    getThinkingLevel() { return "high"; },
  };
  return { pi, registered };
}

function fakeCtx({ models = [], sessionId = "test-session", idle = true, mode = "rpc" } = {}) {
  const state = { idle, branch: [] };
  return {
    state,
    cwd: "/tmp", hasUI: false, mode,
    isProjectTrusted: () => true,
    model: { provider: "p", id: "parent" },
    sessionManager: { getSessionId: () => sessionId, getBranch: () => state.branch, getEntries: () => state.branch, getEntry: (id) => state.branch.find((entry) => entry.id === id) },
    async navigateTree(id) {
      if (state.preflight) throw new Error("Prompt is being prepared.");
      throw new Error(`Entry ${id} not found`);
    },
    hasPendingMessages: () => false,
    modelRegistry: { getAll: () => models, getAvailable: () => models },
    isIdle: () => state.idle,
    ui: { notify() {}, setWidget() {} },
  };
}

const report = (name, extra = {}) => ({ name, state: "done", text: `${name} ok`, path: `/r/${name}-1.md`, batch: 1, seconds: 1, tokens: 1000, cost: 0, ...extra });
/** Outbox take with the manager's filter semantics. */
const taker = (outbox) => (filter = () => true) => {
  const taken = outbox.filter(filter);
  for (const item of taken) outbox.splice(outbox.indexOf(item), 1);
  return taken;
};

/** Load the extension, start a session, and inject a manager without spawning processes. */
function loaded(options) {
  const { pi, registered } = fakePi();
  subagents(pi);
  const ctx = fakeCtx(options);
  registered.handlers.session_start({ type: "session_start", reason: "startup" }, ctx);
  const [tool] = registered.tools;
  return { pi, registered, ctx, tool };
}

async function managerOf(tool, ctx) {
  // `list` lazily creates the session manager; reach it through a report hook.
  await tool.execute("id", { action: "list" }, undefined, undefined, ctx);
}

test("real manager tests use the disposable Pi profile even on direct invocation", () => {
  assert.equal(getAgentDir(), agentDir);
});

test("registers one compact tool, a command and a report renderer", () => {
  const { registered } = loaded();
  assert.equal(registered.tools.length, 1);
  const [tool] = registered.tools;
  assert.equal(tool.name, "subagents");
  // An orchestrating tool: codemode scripts must not drive it (or hold a worker in wait).
  assert.equal(tool.exposure, "model-only");
  assert.equal(tool.executionMode, "sequential");
  // Keep the declaration small: the parent pays for it on every request.
  const size = JSON.stringify({ d: tool.description, p: tool.parameters, g: tool.promptGuidelines, s: tool.promptSnippet }).length;
  assert.ok(size < 1900, `tool declaration is ${size} bytes`);
  assert.deepEqual(registered.commands.map((c) => c.name), ["subagents"]);
  assert.deepEqual(registered.renderers, ["subagent-report"]);
  for (const event of ["session_start", "session_shutdown", "before_agent_start", "agent_before_settle", "agent_settled", "ui_prompt_start", "ui_prompt_end"]) assert.ok(registered.handlers[event], event);
});

test("keeps provider-friendly enum schemas and optional task fields", () => {
  const { tool } = loaded();
  // Inspect exactly what is serialized for providers, not TypeBox's hidden metadata.
  const schema = JSON.parse(JSON.stringify(tool.parameters));
  assert.deepEqual(schema.required, ["action"]);
  assert.deepEqual(schema.properties.action, { type: "string", enum: ["run", "send", "wait", "stop", "list"] });
  const task = schema.properties.tasks.items;
  assert.deepEqual(task.required, ["name", "task"]);
  assert.deepEqual(task.properties.role, {
    type: "string", enum: ["worker", "reviewer", "explorer", "tester"], description: "reviewer/explorer: read-only",
  });
  assert.deepEqual(task.properties.thinking, { type: "string", enum: ["off", "minimal", "low", "medium", "high", "xhigh", "max"] });
  assert.equal(schema.properties.context.type, "string");
});

/** A session whose manager is a process-free fake, injected through reload adoption. */
function withFakeManager(t, sessionId, manager, options) {
  globalThis[Symbol.for("ventris.pi-subagents.managers")].set(sessionId, { manager: { outbox: [], take: () => [], isReady: () => true, stop: () => [], workers: new Map(), setHooks() {}, dispose: async () => {}, busyNames: () => new Set(), ...manager }, interrupted: false, runOwned: new Set() });
  const { pi, registered } = fakePi();
  subagents(pi);
  const ctx = fakeCtx({ sessionId, ...options });
  registered.handlers.session_start({ type: "session_start", reason: "reload" }, ctx);
  t.after(() => registered.handlers.session_shutdown({ type: "session_shutdown", reason: "quit" }));
  return { pi, ctx, registered, tool: registered.tools[0] };
}

test("run puts the shared context ahead of every task and passes the parent's trust on", async (t) => {
  let spawned;
  const { tool, ctx } = withFakeManager(t, "context", { spawn: (tasks) => { spawned = tasks; return tasks.map((task) => ({ task, state: "running" })); } });
  const result = await tool.execute("id", { action: "run", context: " Repo uses pnpm. ", tasks: [{ name: "a", task: "Fix A" }, { name: "b", task: "Fix B", cwd: "/" }] }, undefined, undefined, ctx);
  assert.equal(result.content[0].text, "started: a, b");
  assert.deepEqual(spawned.map((task) => task.task), ["Repo uses pnpm.\n\nFix A", "Repo uses pnpm.\n\nFix B"]);
  assert.deepEqual(spawned.map((task) => task.trusted), [true, undefined]);
  const empty = await tool.execute("id", { action: "run", context: "Shared", tasks: [{ name: "c", task: "  " }] }, undefined, undefined, ctx);
  assert.match(empty.content[0].text, /Task for "c" is empty/, "context does not stand in for a task");
});

test("print and JSON modes return the reports from run and send, since nothing can arrive later", async (t) => {
  for (const mode of ["print", "json"]) {
    const waits = [];
    const { tool, ctx } = withFakeManager(t, `one-shot-${mode}`, {
      spawn: (tasks) => tasks.map((task) => ({ task, state: "running" })),
      get: () => ({}),
      send: async () => "started",
      wait: async (names, seconds, _signal, all) => { waits.push({ names, seconds, all }); return { reports: names.map((name) => report(name)), pending: [] }; },
    }, { mode });
    const ran = await tool.execute("id", { action: "run", tasks: [{ name: "a", task: "x" }, { name: "b", task: "y" }] }, undefined, undefined, ctx);
    assert.match(ran.content[0].text, /^\[a: done\][\s\S]*\[b: done\]/);
    assert.equal(ran.details.reports.length, 2);
    const sent = await tool.execute("id", { action: "send", name: "a", message: "more" }, undefined, undefined, ctx);
    assert.match(sent.content[0].text, /^\[a: done\]/);
    assert.deepEqual(waits.map((wait) => [wait.names, wait.all]), [[["a", "b"], true], [["a"], true]]);
    assert.ok(waits.every((wait) => wait.seconds * 1000 < 2 ** 31), "the wait timer must not overflow");
  }
});

test("wait and stop take a single name in place of names instead of targeting every subagent", async (t) => {
  const calls = [];
  const { tool, ctx } = withFakeManager(t, "single-name", {
    stop: (names) => { calls.push(["stop", names]); return names; },
    wait: async (names) => { calls.push(["wait", names]); return { reports: [], pending: names }; },
    workers: new Map([["a", {}], ["b", {}]]),
  });
  const run = (params) => tool.execute("id", params, undefined, undefined, ctx);
  assert.equal((await run({ action: "stop", name: "a" })).content[0].text, "stopping: a");
  assert.match((await run({ action: "wait", name: "a", seconds: 0 })).content[0].text, /pending: a$/);
  for (const bad of [{ name: "a", names: ["b"] }, { name: "" }, { names: [] }, { names: [" "] }, { tasks: [{ name: "a", task: "x" }] }, { target: "a" }]) {
    assert.equal((await run({ action: "stop", ...bad })).isError, true);
  }
  assert.equal((await run({ action: "wait", name: "a", names: [] })).isError, true);
  assert.equal((await run({ action: "wait", names: [] })).isError, true);
  await run({ action: "stop" });
  await run({ action: "wait", seconds: 0 });
  assert.deepEqual(calls, [["stop", ["a"]], ["wait", ["a"]], ["stop", ["a", "b"]], ["wait", []]]);
});

test("/subagents keeps metrics in the UI; list prioritizes pending reports and errors without usage", async (t) => {
  const now = Date.now();
  const idle = { sessionId: "s-idle", task: { name: "a", role: "worker" }, state: "idle", total: { tokens: 12_000, cost: 0.456 }, report: report("a", { path: "/r/a-1.md", text: "summary body" }) };
  const running = { sessionId: "s-run", task: { name: "b", role: "reviewer" }, state: "running", runStarted: now - 15_000, tool: "bash", total: { tokens: 4_000, cost: 0.1 } };
  const failed = { sessionId: "s-fail", task: { name: "c", role: "tester" }, state: "failed", total: { tokens: 2_000, cost: 0.05 }, report: report("c", { state: "failed", error: "tests failed\nline 2" }) };
  const outbox = [report("a", { sessionId: "s-idle" })];
  const { tool, ctx, registered } = withFakeManager(t, "cost", { outbox, workers: new Map([["a", idle], ["b", running], ["c", failed]]) });
  const listText = (await tool.execute("id", { action: "list" }, undefined, undefined, ctx)).content[0].text;
  assert.match(listText, /^a worker idle \[report pending\]$/m);
  assert.match(listText, /^b reviewer running \(bash\)$/m);
  assert.match(listText, /^c tester failed: tests failed line 2$/m);
  const notices = [];
  const cmd = registered.commands[0].command;
  await cmd.handler("", { ...ctx, ui: { notify: (message) => notices.push(message) } });
  assert.match(notices[0], /a worker idle 12k \[report pending\] \$0\.46/);
  assert.match(notices[0], /b reviewer running \(bash\) 1[456]s 4k/);
  assert.match(notices[0], /auto-wake: on$/);
  await cmd.handler("show a", { ...ctx, ui: { notify: (message) => notices.push(message) } });
  assert.match(notices[1], /\[a: done\]\nsummary body\npath: \/r\/a-1\.md$/);
  assert.deepEqual(cmd.getArgumentCompletions(" ").map((item) => item.value), ["show", "stop", "auto"]);
  assert.deepEqual(cmd.getArgumentCompletions("sh").map((item) => item.value), ["show"]);
  assert.deepEqual(cmd.getArgumentCompletions("show ").map((item) => item.value), ["show a", "show b", "show c"]);
  assert.deepEqual(cmd.getArgumentCompletions("stop a").map((item) => item.value), ["stop all", "stop a"]);
  assert.deepEqual(cmd.getArgumentCompletions("auto ").map((item) => item.value), ["auto on", "auto off"]);
  assert.equal(cmd.getArgumentCompletions("show a "), null);
  assert.equal(cmd.getArgumentCompletions("show a extra"), null);
  assert.equal(cmd.getArgumentCompletions("auto on "), null);
});

test("list bounds session history and keeps active and undelivered workers first", async (t) => {
  const workers = new Map(Array.from({ length: 60 }, (_, i) => [`w${i}`, {
    sessionId: `s${i}`, task: { name: `w${i}`, role: "worker", model: "p/parent" },
    state: i === 55 ? "running" : "idle", finishedAt: i,
  }]));
  const { tool, ctx } = withFakeManager(t, "many", {
    workers, busyNames: () => new Set(["w55"]), outbox: [report("w1", { sessionId: "s1" })],
  });
  const result = await tool.execute("id", { action: "list" }, undefined, undefined, ctx);
  const lines = result.content[0].text.split("\n");
  assert.deepEqual(lines.slice(0, 3), ["w55 worker running", "w1 worker idle [report pending]", "w59 worker idle"]);
  assert.equal(lines.length, 17);
  assert.equal(lines.at(-1), "+44 more");
});

test("wait includes its pending names within the batch budget", async (t) => {
  const reports = Array.from({ length: 16 }, (_, i) => report(`w${i}`, { text: "r".repeat(5000) }));
  const pending = Array.from({ length: 25 }, (_, i) => `pending-${i}`);
  const { tool, ctx } = withFakeManager(t, "wait-budget", { wait: async () => ({ reports, pending }) });
  const result = await tool.execute("id", { action: "wait" }, undefined, undefined, ctx);
  assert.ok(result.content[0].text.length <= 6000);
  assert.match(result.content[0].text, /pending: pending-0, .*\+9 more$/);
  assert.deepEqual(result.details.pending, pending);
});

test("the worker extension asks once for a missing final report and stops idle cache warming", () => {
  const { pi, registered } = fakePi();
  process.env.PI_SUBAGENT = "1";
  process.env.PI_SUBAGENT_PROMPT = "You are a worker subagent.";
  try { workerPrompt(pi); } finally { delete process.env.PI_SUBAGENT; delete process.env.PI_SUBAGENT_PROMPT; }
  const { before_agent_start: start, agent_before_settle: settle, cache_warming_decision: warming } = registered.handlers;
  const assistant = (content, stopReason = "stop") => ({ role: "assistant", content, stopReason });
  const boundary = (last, outcome = "completed") => ({ type: "agent_before_settle", entries: [{ type: "custom", customType: "other" }], continue: false, outcome, context: { contextMessages: [{ role: "user", content: "task" }, last, { role: "toolResult" }] } });
  const begin = () => { const event = { systemPromptOptions: { sections: {} } }; start(event); return event; };
  assert.equal(begin().systemPromptOptions.sections.subagent, "You are a worker subagent.");
  assert.equal(settle(boundary(assistant([{ type: "text", text: "Done: all good." }]))), undefined, "a final text needs no reminder");
  assert.equal(settle(boundary(assistant([], "error"), "error")), undefined, "a provider error is not retried here");
  assert.equal(settle(boundary(assistant([], "aborted"), "aborted")), undefined);
  const asked = settle(boundary(assistant([{ type: "toolCall", id: "t" }], "toolUse")));
  assert.equal(asked.continue, true);
  assert.deepEqual(asked.entries.map((entry) => entry.customType), ["other", "subagent-report-reminder"]);
  assert.equal(asked.entries[1].display, false);
  assert.equal(settle(boundary(assistant([{ type: "text", text: " " }]))), undefined, "only once per run");
  begin();
  assert.equal(settle(boundary(assistant([{ type: "text", text: "cut off" }], "length"))).continue, true, "a new run may be reminded again");
  assert.deepEqual(warming({}, { isIdle: () => true }), { action: "stop" });
  assert.equal(warming({}, { isIdle: () => false }), undefined, "during a run Pi decides");
});

test("Pi validates action, role and thinking enums without requiring optional fields", () => {
  const { tool } = loaded();
  const validate = (args) => validateToolArguments(tool, { type: "toolCall", id: "schema", name: tool.name, arguments: args });
  for (const action of ["run", "send", "wait", "stop", "list"]) assert.deepEqual(validate({ action }), { action });
  const task = { name: "schema", task: "Check schema" };
  assert.deepEqual(validate({ action: "run", tasks: [task] }), { action: "run", tasks: [task] });
  for (const role of ["worker", "reviewer", "explorer", "tester"]) {
    assert.equal(validate({ action: "run", tasks: [{ ...task, role }] }).tasks[0].role, role);
  }
  for (const thinking of ["off", "minimal", "low", "medium", "high", "xhigh", "max"]) {
    assert.equal(validate({ action: "run", tasks: [{ ...task, thinking }] }).tasks[0].thinking, thinking);
  }
  assert.deepEqual(validate({ action: "run", tasks: [{ ...task, role: null, thinking: null }] }), { action: "run", tasks: [task] });
  assert.throws(() => validate({}), /action:/);
  assert.throws(() => validate({ action: "launch" }), /action:/);
  assert.throws(() => validate({ action: "run", tasks: [{ ...task, role: "admin" }] }), /tasks\.0\.role:/);
  assert.throws(() => validate({ action: "run", tasks: [{ ...task, thinking: "extreme" }] }), /tasks\.0\.thinking:/);
});

test("Pi coerces arguments without mutating the call and enforces task/wait limits", () => {
  const { tool } = loaded();
  const validate = (args) => validateToolArguments(tool, { type: "toolCall", id: "schema", name: tool.name, arguments: args });
  const input = { action: "wait", seconds: "12", all: "true", names: "schema" };
  assert.deepEqual(validate(input), { action: "wait", seconds: 12, all: true, names: ["schema"] });
  assert.deepEqual(input, { action: "wait", seconds: "12", all: "true", names: "schema" });
  assert.deepEqual(validate({ action: "wait", seconds: null }), { action: "wait" });
  for (const seconds of [0, 1800]) assert.equal(validate({ action: "wait", seconds }).seconds, seconds);
  for (const seconds of [-1, 1801, "not-a-number"]) assert.throws(() => validate({ action: "wait", seconds }), /seconds:/);
  const task = { name: "schema", task: "Check schema" };
  assert.deepEqual(validate({ action: "run", tasks: task }).tasks, [task]);
  assert.equal(validate({ action: "run", tasks: Array(16).fill(task) }).tasks.length, 16);
  for (const tasks of [[], Array(17).fill(task)]) assert.throws(() => validate({ action: "run", tasks }), /tasks:/);
  assert.throws(() => validate({ action: "run", tasks: [{ task: "Check schema" }] }), /tasks\.0\.name:/);
  assert.throws(() => validate({ action: "run", tasks: [{ name: "schema" }] }), /tasks\.0\.task:/);
});

test("does nothing inside a worker process", () => {
  const { pi, registered } = fakePi();
  process.env.PI_SUBAGENT = "1";
  try { subagents(pi); } finally { delete process.env.PI_SUBAGENT; }
  assert.equal(registered.tools.length, 0);
});

test("run rejects unknown and ambiguous models before starting anything", async () => {
  const models = [{ provider: "a", id: "gpt-6-astra" }, { provider: "b", id: "gpt-6-astra" }, { provider: "c", id: "solo" }];
  const { tool, ctx, registered } = loaded({ models, sessionId: "models" });
  const run = (model) => tool.execute("id", { action: "run", tasks: [{ name: "x", task: "t", model }] }, undefined, undefined, ctx);
  const unknown = await run("nope");
  assert.equal(unknown.isError, true);
  assert.match(unknown.content[0].text, /Unknown or unauthenticated model "nope"\. Omit model to inherit the parent's, or use one of: a\/gpt-6-astra, b\/gpt-6-astra, c\/solo\.$/);
  assert.match((await run("gpt-6-astra")).content[0].text, /ambiguous: a\/gpt-6-astra, b\/gpt-6-astra/);
  assert.equal((await tool.execute("id", { action: "list" }, undefined, undefined, ctx)).content[0].text, "No subagents.");
  assert.match((await tool.execute("id", { action: "send", name: "x", message: "m" }, undefined, undefined, ctx)).content[0].text, /No subagent named "x"/);
  await registered.handlers.session_shutdown({ type: "session_shutdown", reason: "quit" });
});

test("reports are delivered only while the parent is idle, batched, and never during an aborted run", async (t) => {
  // Inject a process-free manager through reload adoption, keyed by session id.
  const outbox = [];
  const fake = { outbox, take: taker(outbox), isReady: () => true, stop: () => [], workers: new Map(), setHooks() {}, dispose: async () => {} };
  globalThis[Symbol.for("ventris.pi-subagents.managers")].set("delivery", { manager: fake, interrupted: false, runOwned: new Set() });
  const { pi, registered } = fakePi();
  subagents(pi);
  const ctx = fakeCtx({ sessionId: "delivery", idle: false });
  registered.handlers.session_start({ type: "session_start", reason: "reload" }, ctx);
  t.after(() => registered.handlers.session_shutdown({ type: "session_shutdown", reason: "quit" }));

  outbox.push(report("a"), report("b"));
  registered.handlers.agent_settled({ type: "agent_settled", aborted: true }, ctx);
  assert.equal(registered.messages.length, 0, "parent still busy: nothing sent");
  ctx.state.idle = true;
  registered.handlers.agent_settled({ type: "agent_settled", aborted: true }, ctx);
  assert.equal(registered.messages.length, 1);
  assert.equal(registered.messages[0].options.triggerTurn, false, "aborted parent is not woken");
  assert.match(registered.messages[0].message.content, /\[a: done\][\s\S]*\[b: done\]/);

  // A report arriving after Esc (e.g. a late cancellation) still does not wake the parent.
  outbox.push(report("late", { state: "cancelled" }));
  registered.handlers.agent_settled({ type: "agent_settled", aborted: false }, ctx);
  assert.equal(registered.messages.length, 2);
  assert.equal(registered.messages[1].options.triggerTurn, false);

  // The next user prompt re-enables waking.
  registered.handlers.before_agent_start({ type: "before_agent_start", messageType: "user", prompt: "go" }, ctx);
  outbox.push(report("c"));
  registered.handlers.agent_settled({ type: "agent_settled", aborted: false }, ctx);
  await tick();
  assert.equal(registered.messages.length, 3);
  assert.deepEqual(registered.messages[2].options, { triggerTurn: true });
  assert.equal(outbox.length, 0);
});

test("a batch whose delivery throws goes back to the outbox for the next attempt", async (t) => {
  const outbox = [];
  const fake = { outbox, take: taker(outbox), isReady: () => true, stop: () => [], workers: new Map(), setHooks() {}, dispose: async () => {} };
  globalThis[Symbol.for("ventris.pi-subagents.managers")].set("undelivered", { manager: fake, interrupted: false, runOwned: new Set() });
  const { pi, registered } = fakePi();
  const deliver = pi.sendMessage;
  pi.sendMessage = () => { throw new Error("session is being replaced"); };
  subagents(pi);
  const ctx = fakeCtx({ sessionId: "undelivered" });
  registered.handlers.session_start({ type: "session_start", reason: "reload" }, ctx);
  t.after(() => registered.handlers.session_shutdown({ type: "session_shutdown", reason: "quit" }));
  outbox.push(report("a"), report("b"));
  assert.doesNotThrow(() => registered.handlers.agent_settled({ type: "agent_settled", aborted: false }, ctx));
  await tick();
  assert.deepEqual(outbox.map((item) => item.name), ["a", "b"]);
  pi.sendMessage = deliver;
  registered.handlers.agent_settled({ type: "agent_settled", aborted: false }, ctx);
  await tick();
  assert.equal(registered.messages.length, 1);
  assert.match(registered.messages[0].message.content, /\[a: done\][\s\S]*\[b: done\]/);
  assert.equal(outbox.length, 0);
});

test("Esc stops only subagents the aborted run started or messaged", async (t) => {
  const stops = [];
  const workers = new Map([["old", {}], ["new", {}]]);
  const fake = { outbox: [], take: () => [], isReady: () => true, stop: (names) => { stops.push(names); return names; }, workers, setHooks() {}, dispose: async () => {}, send: async () => "steered", spawn: () => [], get: (name) => workers.get(name) };
  globalThis[Symbol.for("ventris.pi-subagents.managers")].set("scoped", { manager: fake, interrupted: false, runOwned: new Set() });
  const { pi, registered } = fakePi();
  subagents(pi);
  const ctx = fakeCtx({ sessionId: "scoped" });
  registered.handlers.session_start({ type: "session_start", reason: "reload" }, ctx);
  t.after(() => registered.handlers.session_shutdown({ type: "session_shutdown", reason: "quit" }));
  const [tool] = registered.tools;
  await tool.execute("id", { action: "send", name: "new", message: "m" }, undefined, undefined, ctx);
  // A retry inside the same run (another agent_start without settling) keeps ownership.
  registered.handlers.agent_start?.({ type: "agent_start" }, ctx);
  registered.handlers.agent_settled({ type: "agent_settled", aborted: true }, ctx);
  assert.deepEqual(stops, [["new"]]);
  // A later aborted run that touched no subagent stops nothing.
  registered.handlers.agent_settled({ type: "agent_settled", aborted: true }, ctx);
  assert.deepEqual(stops, [["new"]]);
});

test("a rejected send cannot claim an older worker or release a prior same-run claim", async (t) => {
  const stopped = [];
  const { ctx, registered, tool } = withFakeManager(t, "rejected-ownership", {
    workers: new Map([["old", {}], ["mine", {}]]), get: () => ({}),
    send: async (_, message) => {
      if (message === "reject") throw new Error("report unavailable");
      return "steered";
    },
    stop: (names) => { stopped.push(...names); return names; },
  });
  const send = (name, message) => tool.execute("id", { action: "send", name, message }, undefined, undefined, ctx);
  assert.equal((await send("old", "reject")).isError, true);
  await send("mine", "continue");
  assert.equal((await send("mine", "reject")).isError, true);
  registered.handlers.agent_settled({ aborted: true }, ctx);
  assert.deepEqual(stopped, ["mine"]);
});

test("Esc suppression of auto-wake survives /reload until the next user prompt", async (t) => {
  const outbox = [];
  const fake = { outbox, take: taker(outbox), isReady: () => true, stop: () => [], workers: new Map(), setHooks() {}, dispose: async () => {} };
  const managers = globalThis[Symbol.for("ventris.pi-subagents.managers")];
  managers.set("wakeful", { manager: fake, interrupted: false, runOwned: new Set() });
  const first = fakePi();
  subagents(first.pi);
  const ctx = fakeCtx({ sessionId: "wakeful" });
  first.registered.handlers.session_start({ type: "session_start", reason: "reload" }, ctx);
  first.registered.handlers.agent_settled({ type: "agent_settled", aborted: true }, ctx);
  await first.registered.handlers.session_shutdown({ type: "session_shutdown", reason: "reload" });
  const second = fakePi();
  subagents(second.pi);
  second.registered.handlers.session_start({ type: "session_start", reason: "reload" }, ctx);
  t.after(() => second.registered.handlers.session_shutdown({ type: "session_shutdown", reason: "quit" }));
  outbox.push(report("late"));
  second.registered.handlers.agent_settled({ type: "agent_settled", aborted: false }, ctx);
  assert.equal(second.registered.messages[0].options.triggerTurn, false);
});

test("automatic delivery holds a batch's reports until the whole batch finished", async (t) => {
  const outbox = [];
  const unfinished = new Set([1]);
  const fake = { outbox, take: taker(outbox), isReady: (r) => !unfinished.has(r.batch), stop: () => [], workers: new Map(), setHooks() {}, dispose: async () => {} };
  globalThis[Symbol.for("ventris.pi-subagents.managers")].set("batched", { manager: fake, interrupted: false, runOwned: new Set() });
  const { pi, registered } = fakePi();
  subagents(pi);
  const ctx = fakeCtx({ sessionId: "batched" });
  registered.handlers.session_start({ type: "session_start", reason: "reload" }, ctx);
  t.after(() => registered.handlers.session_shutdown({ type: "session_shutdown", reason: "quit" }));
  // Batch 1 has one report while another of its subagents still runs; batch 2 is complete.
  outbox.push(report("a", { batch: 1 }), report("solo", { batch: 2 }));
  registered.handlers.agent_settled({ type: "agent_settled", aborted: false }, ctx);
  await tick();
  assert.equal(registered.messages.length, 1);
  assert.match(registered.messages[0].message.content, /\[solo: done\]/);
  assert.doesNotMatch(registered.messages[0].message.content, /\[a: /);
  // The rest of batch 1 finishes: both its reports arrive in one wake-up.
  outbox.push(report("b", { batch: 1 }));
  unfinished.delete(1);
  registered.handlers.agent_settled({ type: "agent_settled", aborted: false }, ctx);
  await tick();
  assert.equal(registered.messages.length, 2);
  assert.match(registered.messages[1].message.content, /\[a: done\][\s\S]*\[b: done\]/);
  assert.deepEqual(registered.messages[1].options, { triggerTurn: true });
});

test("a stale ctx never throws out of worker event hooks, and reload detaches them", async () => {
  const hookSets = [];
  const fake = { outbox: [], take: () => [], isReady: () => true, stop: () => [], workers: new Map(), setHooks(hooks) { hookSets.push(hooks); }, dispose: async () => {} };
  globalThis[Symbol.for("ventris.pi-subagents.managers")].set("stale", { manager: fake, interrupted: false, runOwned: new Set() });
  const { pi, registered } = fakePi();
  subagents(pi);
  let stale = false;
  const ctx = fakeCtx({ sessionId: "stale" });
  const guarded = new Proxy(ctx, { get(target, key) { if (stale) throw new Error("This extension ctx is stale"); return target[key]; } });
  registered.handlers.session_start({ type: "session_start", reason: "reload" }, guarded);
  const live = hookSets.at(-1);
  stale = true;
  // Worker events reach these hooks from stdout handlers; they must not throw.
  assert.doesNotThrow(() => live.changed());
  assert.doesNotThrow(() => live.report());
  await registered.handlers.session_shutdown({ type: "session_shutdown", reason: "reload" });
  const detachedHooks = hookSets.at(-1);
  assert.notEqual(detachedHooks, live, "reload replaces the hooks before adoption");
  assert.doesNotThrow(() => detachedHooks.changed());
  globalThis[Symbol.for("ventris.pi-subagents.managers")].delete("stale");
});

test("reload keeps the session's manager; other session changes dispose it", async () => {
  const { tool, ctx, registered } = loaded({ sessionId: "reload" });
  await managerOf(tool, ctx);
  const detachedKey = Symbol.for("ventris.pi-subagents.managers");
  await registered.handlers.session_shutdown({ type: "session_shutdown", reason: "reload" });
  const kept = globalThis[detachedKey].get("reload").manager;
  assert.ok(kept instanceof SubagentManager);
  // The reloaded extension instance adopts it.
  const next = loaded({ sessionId: "reload" });
  assert.equal(globalThis[detachedKey].has("reload"), false);
  await next.registered.handlers.session_shutdown({ type: "session_shutdown", reason: "quit" });
  assert.equal(globalThis[detachedKey].has("reload"), false);
  assert.throws(() => kept.spawn([]), /shut down/);
});

test("a manager stashed for /reload that nobody adopts is disposed", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { tool, ctx, registered } = loaded({ sessionId: "orphaned" });
  await managerOf(tool, ctx);
  const key = Symbol.for("ventris.pi-subagents.managers");
  await registered.handlers.session_shutdown({ type: "session_shutdown", reason: "reload" });
  const kept = globalThis[key].get("orphaned").manager;
  t.mock.timers.tick(59_000);
  assert.ok(globalThis[key].has("orphaned"));
  t.mock.timers.tick(1_000);
  assert.equal(globalThis[key].has("orphaned"), false);
  assert.throws(() => kept.spawn([]), /shut down/);
});

test("formatReport is compact and cuts a long single-line report with a path", () => {
  assert.equal(formatReport(report("r", { seconds: 12, tokens: 15400, cost: 0.123, text: "all good" })), "[r: done]\nall good");
  const long = formatReport(report("r", { text: "x".repeat(5000) }));
  assert.ok(long.length <= 1500);
  assert.match(long, /x…\n\[truncated line 1 of 1; full report: \/r\/r-1\.md \(read offset=1 limit=1\)\]$/);
  assert.match(formatReport(report("r", { state: "failed", text: "", error: "boom" })), /failed.*\nerror: boom$/);
  assert.ok(formatReport(report("r", { state: "failed", text: "", error: "e".repeat(100_000) })).length < 600);
  // A long error keeps its start and its end: a stderr tail names the cause last.
  assert.match(formatReport(report("r", { state: "failed", text: "", error: `Worker exited (1): ${"noise ".repeat(200)}Error: ENOSPC` })), /\nerror: Worker exited \(1\): noise .* \.\.\. .*noise Error: ENOSPC$/);
});

test("truncation keeps whole lines from the start and the end and names the omitted range", () => {
  const lines = Array.from({ length: 100 }, (_, i) => `line ${String(i + 1).padStart(3, "0")} ${"x".repeat(41)}`);
  const [header, ...body] = formatReport(report("r", { text: lines.join("\n") })).split("\n");
  assert.equal(header, "[r: done]");
  const markerAt = body.findIndex((line) => line.startsWith("[truncated"));
  const [, from, to, offset, limit] = /^\[truncated lines (\d+)-(\d+) of 100; full report: \/r\/r-1\.md \(read offset=(\d+) limit=(\d+)\)\]$/.exec(body[markerAt]).map(Number);
  assert.deepEqual(body.slice(0, markerAt), lines.slice(0, from - 1), "head is the first lines");
  assert.deepEqual(body.slice(markerAt + 1), lines.slice(to), "tail is the last lines, ending with the verdict");
  assert.equal(offset, from);
  assert.equal(limit, to - from + 1);
  assert.ok([header, ...body].join("\n").length <= 1500);
});

test("a slightly oversized report makes room for its marker within the hard limit", () => {
  const cut = formatReport(report("r", { text: "x".repeat(1501) }));
  assert.ok(cut.length <= 1500);
  assert.match(cut, /full report: \/r\/r-1\.md/);
});

test("a first line longer than the head budget is cut, not dropped", () => {
  const text = `${"S".repeat(2500)}\nmiddle\n${"m".repeat(2000)}\nVERDICT: ok`;
  const body = formatReport(report("r", { text })).split("\n").slice(1);
  assert.match(body[0], /^S+…$/);
  assert.match(body[1], /^\[truncated lines 1-3 of 4; .*read offset=1 limit=3\)\]$/);
  assert.equal(body.at(-1), "VERDICT: ok");
});

test("a full set of six running workers can deliver on-target reports without truncation", () => {
  const onTarget = formatReports(Array.from({ length: 6 }, (_, i) => report(`r${i}`, { text: "z".repeat(900) })));
  assert.ok(onTarget.views.every((view) => view.body === "z".repeat(900)));
  assert.ok(onTarget.text.length <= 6000);
  assert.match(systemPrompt("worker"), /aim under 900 characters/);
});

test("truncation omits nonexistent file paths when saving the full report failed", () => {
  const cut = formatReport(report("r", { path: undefined, text: "line\n".repeat(1000) }));
  assert.match(cut, /\[truncated lines \d+-\d+ of 1001; full report unavailable on disk\]/);
  assert.doesNotMatch(cut, /read offset=/);
});

test("ui_prompt_start defers report delivery until after ui_prompt_end", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const outbox = [];
  const { registered } = withFakeManager(t, "ui-prompt", { outbox, take: taker(outbox) });
  registered.handlers.ui_prompt_start({ type: "ui_prompt_start", reason: "ui_prompt", kind: "confirm" });
  outbox.push(report("a"));
  registered.handlers.agent_settled({ type: "agent_settled", aborted: false });
  assert.equal(registered.messages.length, 0, "do not interrupt an active UI prompt");
  assert.equal(outbox.length, 1);
  registered.handlers.ui_prompt_end({ type: "ui_prompt_end", reason: "ui_prompt", kind: "confirm" });
  assert.equal(registered.messages.length, 0);
  t.mock.timers.tick(1);
  await tick();
  assert.equal(registered.messages.length, 1);
  assert.equal(outbox.length, 0);
});

test("an out-of-order dialog start cannot strand reports or close a different dialog", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const outbox = [];
  const { registered } = withFakeManager(t, "delayed-dialog-start", { outbox, take: taker(outbox) });
  const { ui_prompt_start: open, ui_prompt_end: close, agent_settled: flush } = registered.handlers;
  const first = { kind: "select", title: "First" };
  const second = { kind: "select", title: "Second" };
  close(first); // A preceding extension is still handling the first start.
  open(second);
  outbox.push(report("after-both"));
  flush({ aborted: false });
  open(first);
  t.mock.timers.tick(1);
  assert.equal(registered.messages.length, 0);
  close(second);
  t.mock.timers.tick(1);
  await tick();
  assert.equal(registered.messages.length, 1);
  close(first);
  open(first);
  outbox.push(report("after-late-start"));
  flush({ aborted: false });
  t.mock.timers.tick(1);
  await tick();
  assert.equal(registered.messages.length, 2);
});

test("a wake ticket resolved during input preflight cannot displace the real prompt", async (t) => {
  const outbox = [];
  const { ctx, registered, pi } = withFakeManager(t, "preflight", { outbox, take: taker(outbox) });
  const dispatch = pi.sendUserMessage;
  let ticket;
  pi.sendUserMessage = (...args) => { ticket = args; };
  outbox.push(report("a"));
  registered.handlers.agent_settled({ aborted: false }, ctx);
  await dispatch(...ticket);
  ctx.state.preflight = true;
  await tick();
  assert.deepEqual(registered.messages.map(({ options }) => options.triggerTurn), [false]);
  pi.sendUserMessage = dispatch;
  ctx.state.preflight = false;
  registered.handlers.before_agent_start({ messageType: "user" }, ctx);
  outbox.push(report("b"));
  registered.handlers.agent_settled({ aborted: false }, ctx);
  await tick();
  assert.equal(registered.messages[1].options.triggerTurn, true);
});

test("preflight lasts through long dialogs, but a handled input leaves no wake blackout", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  const outbox = [];
  const { ctx, registered } = withFakeManager(t, "handled-input", { outbox, take: taker(outbox) });
  const deliver = async (name) => {
    outbox.push(report(name));
    registered.handlers.agent_settled({ aborted: false }, ctx);
    await tick();
    return registered.messages.at(-1).options.triggerTurn;
  };
  ctx.state.preflight = true;
  registered.handlers.ui_prompt_start({ kind: "confirm" });
  t.mock.timers.tick(120_000);
  registered.handlers.ui_prompt_end({ kind: "confirm" });
  assert.equal(await deliver("after-dialog"), false);
  ctx.state.preflight = false;
  assert.equal(await deliver("recovered"), true);
  ctx.navigateTree = async () => { throw new Error("Unknown runtime error"); };
  assert.equal(await deliver("unknown"), false);
  const navigate = t.mock.method(ctx, "navigateTree");
  ctx.sessionManager.getEntry = () => ({ type: "message" });
  assert.equal(await deliver("id-collision"), false);
  assert.equal(navigate.mock.callCount(), 0);
});

test("/tree navigation before verification does not reinsert a report on a different branch", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const outbox = [];
  const { ctx, registered } = withFakeManager(t, "branch-switch", { outbox, take: taker(outbox) });
  outbox.push(report("a"));
  registered.handlers.agent_settled({ aborted: false }, ctx);
  await tick();
  const persisted = ctx.state.branch;
  ctx.state.branch = [];
  ctx.sessionManager.getEntries = () => persisted;
  t.mock.timers.tick(4000);
  assert.equal(registered.messages.length, 1);
  assert.equal(ctx.state.branch.length, 0);
});

test("flushes immediately when no active workers remain, and records usage via pi.appendUsage", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let liveHooks;
  const outbox = [];
  const { registered } = withFakeManager(t, "immediate-usage", {
    outbox,
    take: taker(outbox),
    setHooks(hooks) { liveHooks = hooks; },
  });
  const usage = { input: 100, output: 50, cacheRead: 20, cacheWrite: 10, totalTokens: 180, cost: { input: 0.01, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 0.03 } };
  const done = report("a", { provider: "openai", model: "gpt-6", usage });
  outbox.push(done);
  liveHooks.report(done);
  assert.equal(registered.usages.length, 1);
  assert.deepEqual(registered.usages[0], { kind: "subagent", provider: "openai", model: "gpt-6", usage, note: "a (done)" });
  // Flushes on the next tick (0ms) when no other worker is active.
  t.mock.timers.tick(5);
  await tick();
  assert.equal(registered.messages.length, 1);
});

test("a lost deferred wake falls back silently; a late callback cannot duplicate it or take a newer batch", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const outbox = [];
  const { pi, registered, ctx } = withFakeManager(t, "lost-deferred", { outbox, take: taker(outbox) });
  const dispatch = pi.sendUserMessage;
  const commands = [];
  pi.sendUserMessage = (...args) => commands.push(args);
  outbox.push(report("a"));
  registered.handlers.agent_settled({ aborted: false }, ctx);
  t.mock.timers.tick(5000); // Other settlement hooks may still be running.
  assert.equal(registered.messages.length, 0);
  t.mock.timers.tick(30_000); // No before_agent_start or other event ever arrived.
  assert.equal(registered.messages.length, 1);
  assert.equal(registered.messages[0].options.triggerTurn, false);
  assert.match(registered.messages[0].message.content, /a ok/);
  outbox.push(report("b"));
  registered.handlers.agent_settled({ aborted: false }, ctx);
  await dispatch(...commands[0]);
  assert.equal(registered.messages.length, 1);
  await dispatch(...commands[1]);
  await tick();
  assert.equal(registered.messages.length, 2);
  assert.equal(registered.messages[1].options.triggerTurn, true);
  assert.match(registered.messages[1].message.content, /b ok/);
  assert.equal(outbox.length, 0);
});

test("rejected wake commands save reports without starting a turn", (t) => {
  const outbox = [];
  const { ctx, pi, registered } = withFakeManager(t, "rejected-command", { outbox, take: taker(outbox) });
  pi.sendUserMessage = () => { throw new Error("command dispatch rejected"); };
  outbox.push(report("a"));
  registered.handlers.agent_settled({ aborted: false }, ctx);
  assert.deepEqual(registered.messages.map(({ options }) => options.triggerTurn), [false]);
  assert.match(ctx.state.branch[0].content, /a ok/);
});

test("wait still owns a report while its wake command is deferred", async (t) => {
  const outbox = [];
  const take = taker(outbox);
  const { tool, ctx, pi, registered } = withFakeManager(t, "wait-deferred", {
    outbox, take, wait: async () => ({ reports: take(), pending: [] }),
  });
  const dispatch = pi.sendUserMessage;
  let deferred;
  pi.sendUserMessage = (...args) => { deferred = args; };
  outbox.push(report("a"));
  registered.handlers.agent_settled({ aborted: false }, ctx);
  const result = await tool.execute("id", { action: "wait" }, undefined, undefined, ctx);
  assert.match(result.content[0].text, /a ok/);
  registered.handlers.agent_settled({ aborted: false }, ctx);
  outbox.push(report("b"));
  await dispatch(...deferred);
  assert.equal(registered.messages.length, 0);
  assert.equal(outbox[0].name, "b");
});

test("reload retries an unexecuted wake and ignores the old callback", async (t) => {
  const outbox = [];
  const first = withFakeManager(t, "reload-deferred", { outbox, take: taker(outbox) });
  let deferred;
  first.pi.sendUserMessage = (...args) => { deferred = args; };
  outbox.push(report("a"));
  first.registered.handlers.agent_settled({ aborted: false }, first.ctx);
  assert.equal(first.registered.messages.length, 0);
  await first.registered.handlers.session_shutdown({ reason: "reload" });
  const next = fakePi();
  subagents(next.pi);
  next.registered.handlers.session_start({ reason: "reload" }, first.ctx);
  await tick();
  t.after(() => next.registered.handlers.session_shutdown({ reason: "quit" }));
  assert.equal(next.registered.messages.length, 1);
  assert.match(next.registered.messages[0].message.content, /a ok/);
  await next.pi.sendUserMessage(...deferred);
  assert.equal(next.registered.messages.length, 1);
});

test("a pending wake can be consumed at the next run boundary without double delivery", async (t) => {
  const outbox = [];
  const { pi, registered, ctx } = withFakeManager(t, "run-deferred", { outbox, take: taker(outbox) });
  const dispatch = pi.sendUserMessage;
  let deferred;
  pi.sendUserMessage = (...args) => { deferred = args; };
  outbox.push(report("a"));
  registered.handlers.agent_settled({ aborted: false }, ctx);
  registered.handlers.before_agent_start({ messageType: "user" }, ctx);
  const draft = registered.handlers.agent_before_settle({ entries: [], outcome: "completed", continue: false }, ctx);
  assert.equal(draft.entries.length, 1);
  ctx.state.branch.push(...draft.entries);
  registered.handlers.agent_settled({ aborted: false }, ctx);
  await dispatch(...deferred);
  assert.equal(registered.messages.length, 0);
});

test("silent recovery waits for compaction and distinguishes identical content by delivery ID", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const outbox = [];
  const { ctx, registered } = withFakeManager(t, "recover", { outbox, take: taker(outbox) });
  for (let i = 0; i < 2; i++) {
    outbox.push(report("a"));
    registered.handlers.agent_settled({ aborted: false }, ctx);
    await tick();
    ctx.state.branch.pop(); // The attempt never reached persistence.
    ctx.state.idle = false;
    t.mock.timers.tick(3000);
    assert.equal(registered.messages.length, i * 2 + 1);
    ctx.state.idle = true;
    t.mock.timers.tick(3000);
    const [attempt, fallback] = registered.messages.slice(-2);
    assert.equal(attempt.options.triggerTurn, true);
    assert.deepEqual(fallback, { message: attempt.message, options: { triggerTurn: false } });
    t.mock.timers.tick(6000);
    assert.equal(registered.messages.length, i * 2 + 2);
  }
  const [first, second] = ctx.state.branch;
  assert.equal(first.content, second.content);
  assert.notEqual(first.details.deliveryId, second.details.deliveryId);
});

test("a wake rejected during preflight is saved once without requesting another turn", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const outbox = [];
  let hooks;
  const { ctx, pi, registered } = withFakeManager(t, "rejected-wake", { outbox, take: taker(outbox), setHooks(value) { hooks = value; } });
  const append = pi.sendMessage;
  const attempts = [];
  pi.sendMessage = (message, options) => {
    attempts.push({ message, options });
    if (options.triggerTurn) ctx.state.idle = false; // Pi entered preflight synchronously.
    else append(message, options);
  };
  outbox.push(report("a"));
  hooks.changed();
  t.mock.timers.tick(10);
  await tick();
  assert.equal(attempts.length, 1);
  ctx.state.idle = true; // Rejected before before_agent_start; no agent_settled follows.
  t.mock.timers.tick(3000);
  t.mock.timers.tick(3000);
  assert.deepEqual(attempts.map(({ options }) => options.triggerTurn), [true, false]);
  assert.equal(ctx.state.branch.length, 1);
  assert.equal(ctx.state.branch[0].details.deliveryId, attempts[0].message.details.deliveryId);
  assert.equal(outbox.length, 0);
});

test("the final boundary preserves earlier drafts, only takes ready batches and does not send them twice", async (t) => {
  const outbox = [];
  const { ctx, registered } = withFakeManager(t, "boundary", { outbox, take: taker(outbox), isReady: (r) => r.batch === 1 });
  const earlier = { type: "custom", customType: "other" };
  const event = { entries: [earlier], continue: false, outcome: "completed" };
  outbox.push(report("one"), report("two", { batch: 2 }));
  ctx.state.idle = false;
  const draft = registered.handlers.agent_before_settle(event, ctx);
  assert.equal(draft.continue, true);
  assert.equal(draft.entries[0], earlier);
  assert.equal(draft.entries[1].type, "custom_message");
  assert.equal(draft.entries[1].content, "Subagent reports:\n[one: done]\none ok");
  assert.deepEqual(outbox.map((r) => r.name), ["two"]);
  ctx.state.branch.push(...draft.entries);
  assert.equal(registered.handlers.agent_before_settle(event, ctx), undefined);
  ctx.state.idle = true;
  registered.handlers.agent_settled({ aborted: false }, ctx);
  assert.equal(registered.messages.length, 0);
});

test("auto off does not request continuation or suppress another extension's continuation", async (t) => {
  const outbox = [];
  const { ctx, registered } = withFakeManager(t, "quiet-boundary", { outbox, take: taker(outbox) });
  const command = registered.commands[0].command;
  await command.handler("auto off", ctx);
  t.after(() => command.handler("auto on", ctx));
  for (const prior of [true, false]) {
    outbox.push(report("a"));
    const result = registered.handlers.agent_before_settle({ entries: [], outcome: "completed", continue: prior }, ctx);
    assert.equal(result.continue, prior);
    ctx.state.branch.push(...result.entries);
  }
  registered.handlers.agent_settled({ aborted: false }, ctx);
  assert.equal(registered.messages.length, 0);
});

test("reload reconciles unconfirmed deliveries against persisted entries, not message_start", async (t) => {
  const outbox = [];
  const first = withFakeManager(t, "reload-delivery", { outbox, take: taker(outbox) });
  const { ctx } = first;
  outbox.push(report("a"));
  first.registered.handlers.agent_settled({ aborted: false }, ctx);
  await tick();
  const { message } = first.registered.messages[0];
  first.registered.handlers.before_agent_start({ messageType: "custom", message }, ctx);
  ctx.state.branch.length = 0; // the started message was not persisted
  await first.registered.handlers.session_shutdown({ reason: "reload" });
  const second = fakePi();
  subagents(second.pi);
  second.registered.handlers.session_start({ reason: "reload" }, ctx);
  t.after(() => second.registered.handlers.session_shutdown({ reason: "quit" }));
  assert.deepEqual(second.registered.messages, [{ message, options: { triggerTurn: false } }]);
  second.registered.handlers.agent_settled({ aborted: false }, ctx);
  assert.equal(second.registered.messages.length, 1);
});

test("report and standalone preflight charges survive /reload detach exactly once", async (t) => {
  const hookSets = [];
  const outbox = [];
  const fake = { outbox, take: taker(outbox), isReady: () => true, stop: () => [], workers: new Map(), setHooks(hooks) { hookSets.push(hooks); }, dispose: async () => {} };
  const managers = globalThis[Symbol.for("ventris.pi-subagents.managers")];
  managers.set("reload-usage", { manager: fake, interrupted: false, runOwned: new Set() });
  const first = fakePi();
  subagents(first.pi);
  const ctx = fakeCtx({ sessionId: "reload-usage" });
  first.registered.handlers.session_start({ type: "session_start", reason: "reload" }, ctx);
  await first.registered.handlers.session_shutdown({ type: "session_shutdown", reason: "reload" });
  const detachedHooks = hookSets.at(-1);
  const usage = { input: 50, output: 25, cacheRead: 0, cacheWrite: 0, totalTokens: 75, cost: { input: 0.01, output: 0.01, cacheRead: 0, cacheWrite: 0, total: 0.02 } };
  const finished = report("during-reload", { provider: "openai", model: "gpt-6", usage });
  outbox.push(finished);
  detachedHooks.report(finished);
  const charge = { name: "steer", state: "failed", provider: "route", model: "actual", usage };
  detachedHooks.usage(charge);
  assert.equal(first.registered.usages.length, 0);
  const second = fakePi();
  subagents(second.pi);
  second.registered.handlers.session_start({ type: "session_start", reason: "reload" }, ctx);
  t.after(() => second.registered.handlers.session_shutdown({ type: "session_shutdown", reason: "quit" }));
  assert.equal(second.registered.usages.length, 2);
  assert.equal(second.registered.usages[0].note, "during-reload (done)");
  assert.deepEqual(second.registered.usages[1], { kind: "subagent", provider: "route", model: "actual", usage, note: "steer (failed)" });
  hookSets.at(-1).usage({ ...charge, state: "cancelled" });
  assert.equal(second.registered.usages[2].note, "steer (cancelled)");
});

test("session_shutdown resets interrupted state even when no manager was created", async () => {
  const outbox = [report("a")];
  const { registered, ctx } = loaded({ sessionId: "reset-empty" });
  registered.handlers.agent_settled({ type: "agent_settled", aborted: true }, ctx);
  await registered.handlers.session_shutdown({ type: "session_shutdown", reason: "new" });
  // Start a fresh session on the same extension instance with a fake manager: wake must be enabled again.
  globalThis[Symbol.for("ventris.pi-subagents.managers")].set("reset-next", {
    manager: { outbox, take: taker(outbox), isReady: () => true, stop: () => [], workers: new Map(), setHooks() {}, dispose: async () => {} },
    interrupted: false,
    runOwned: new Set(),
  });
  const nextCtx = fakeCtx({ sessionId: "reset-next" });
  registered.handlers.session_start({ type: "session_start", reason: "reload" }, nextCtx);
  await tick();
  assert.equal(registered.messages.length, 1);
  assert.equal(registered.messages[0].options.triggerTurn, true);
  await registered.handlers.session_shutdown({ type: "session_shutdown", reason: "quit" });
});

test("widget resolves virtual model contextWindow from physical responseModel", async (t) => {
  let widgetFactory;
  const virtualModel = { provider: "router", id: "auto", name: "Auto Router", contextWindow: 0 };
  const physicalModel = { provider: "anthropic", id: "claude-opus-5-5", name: "Claude Opus 5.5", contextWindow: 200_000 };
  const worker = {
    task: { name: "rev", role: "reviewer", model: "router/auto" },
    responseModel: { provider: "anthropic", id: "claude-opus-5-5" },
    thinking: "high",
    state: "running",
    contextTokens: 100_000,
    total: { tokens: 10_000, cost: 0 },
  };
  let liveHooks;
  const { registered } = withFakeManager(t, "virtual-widget", {
    workers: new Map([["rev", worker]]),
    setHooks(hooks) { liveHooks = hooks; },
  });
  const ctx = {
    ...fakeCtx({ sessionId: "virtual-widget", mode: "tui" }),
    hasUI: true,
    modelRegistry: {
      find: (provider, id) => [virtualModel, physicalModel].find((m) => m.provider === provider && m.id === id),
      getAvailable: () => [virtualModel, physicalModel],
    },
    ui: {
      setStatus() {},
      setWidget(_key, factory) { widgetFactory = factory; },
      notify() {},
    },
  };
  globalThis[Symbol.for("ventris.pi-subagents.managers")].set("virtual-widget", {
    manager: { outbox: [], take: () => [], isReady: () => true, stop: () => [], workers: new Map([["rev", worker]]), setHooks(hooks) { liveHooks = hooks; }, dispose: async () => {} },
    interrupted: false,
    runOwned: new Set(),
  });
  registered.handlers.session_start({ type: "session_start", reason: "reload" }, ctx);
  assert.ok(widgetFactory && liveHooks);
  const theme = { fg: (_c, text) => text, bold: (text) => text };
  const widget = widgetFactory({ requestRender() {} }, theme);
  assert.match(widget.render(120)[1], /Opus 5\.5 high.*50%/);
  // Even when the previous run's row would have expired, the steer still holds a slot.
  worker.state = "idle";
  worker.steerInFlight = true;
  const pending = widget.render(120);
  assert.match(pending[0], /1 running/);
  assert.match(pending[1], /rev.*send pending/);
});

test("reports show edited files relative to the parent cwd, overlaps, and partial runs", () => {
  const text = formatReport(report("r", { partial: true, files: ["/tmp/src/a.ts", "/elsewhere/b.ts"], overlaps: { "/tmp/src/a.ts": ["x", "y"] } }), 3000, "/tmp");
  assert.match(text, /^\[r: done partial\]/);
  assert.match(text, /edited: .*\/elsewhere\/b.ts/);
  assert.match(text, /overlap: src\/a.ts \(x, y\)/);
  const many = formatReport(report("r", { files: Array.from({ length: 15 }, (_, i) => `/tmp/f${i}.ts`) }), 3000, "/tmp");
  assert.match(many, /^edited: f0\.ts, .*f11\.ts, \+3 more$/m);
  // Overlaps are capped too: files like the edited list, and the names per file.
  const names = ["a", "b", "c", "d", "e", "f"];
  const crowded = formatReport(report("r", { overlaps: Object.fromEntries(Array.from({ length: 15 }, (_, i) => [`/tmp/f${i}.ts`, names])) }), 3000, "/tmp");
  assert.match(crowded, /^overlap: f0\.ts \(a, b, c, d, \+2 more\), .*f11\.ts \(a, b, c, d, \+2 more\), \+3 more$/m);
  assert.match(formatReport(report("r", { replaced: true })), /replaced/);
  // Reports from a manager adopted across /reload may lack the new fields.
  assert.equal(formatReport(report("r")), "[r: done]\nr ok");
});

test("formatStarted groups names by state and shows resolved models compactly", () => {
  const worker = (name, state, model, thinking) => ({ state, task: { name, model, thinking } });
  assert.equal(
    formatStarted([worker("a", "running", "openai-codex/gpt-6-astra", "xhigh"), worker("b", "running", "p/parent"), worker("c", "queued", "p/m"), worker("d", "failed")], new Set(["a", "c"])),
    "started: a (openai-codex/gpt-6-astra:xhigh), b; queued: c (p/m); failed: d",
  );
});

test("is included in the package manifest", async () => {
  const manifest = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  assert.ok(manifest.pi.extensions.includes("./extensions/subagents/index.ts"));
});
