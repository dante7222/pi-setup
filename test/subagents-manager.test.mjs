import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { classify, MAX_EXPAND_CHARS, pruneSubagentDirs, SubagentManager } from "../extensions/subagents/manager.ts";
import { rpcArgs, systemPrompt, validateTasks } from "../extensions/subagents/tasks.ts";

const fake = fileURLToPath(new URL("./fixtures/fake-pi-rpc.mjs", import.meta.url));

async function setup(t, limits = {}) {
  const dir = await mkdtemp(join(tmpdir(), "subagents-"));
  const log = join(dir, "fake.log");
  const reports = [];
  const manager = new SubagentManager({
    dir,
    env: { ...process.env, FAKE_PI_LOG: log, PI_SESSION_ID: "parent" },
    promptExtension: "/prompt.ts",
    invocation: { command: process.execPath, prefix: [fake] },
    hooks: { changed() {}, report(report) { reports.push(report); } },
    // A short shutdown grace keeps the tests of stuck processes fast.
    limits: { closeGraceMs: 400, ...limits },
  });
  t.after(async () => { await manager.dispose(); await rm(dir, { recursive: true, force: true }); });
  const lines = async () => (await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  return { manager, reports, dir, lines };
}

/** Collect reports until `count` arrived (each wait may return fewer). */
async function collect(manager, count, seconds = 15) {
  const all = [];
  const deadline = Date.now() + seconds * 1000;
  while (all.length < count && Date.now() < deadline) all.push(...(await manager.wait([], seconds)).reports);
  return all;
}

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const defaults = { cwd: "/tmp", model: "prov/parent", thinking: "high", resolveModel: (pattern) => pattern.includes("/") ? pattern : `prov/${pattern}` };
// "name task text": the first word names the worker, the rest drives the fake.
const tasks = (...items) => validateTasks(items.map((item) => {
  const [name, ...rest] = item.split(" ");
  return { name, task: rest.join(" ") };
}), defaults, new Set());

/** The child is idle but its agent_settled reaches the manager only after the next prompt. */
async function buffered(manager, ...others) {
  const [worker] = manager.spawn(tasks("w buffered first", ...others));
  await worker.rpc.request({ type: "fake_wait_settled" });
  assert.equal(worker.state, "running");
  return worker;
}

test("validateTasks inherits parent model/thinking and drops thinking for explicit models", () => {
  const [inherit, explicit, suffixed] = validateTasks([
    { name: "a", task: "x" },
    { name: "b", task: "x", model: "gpt-6-astra" },
    { name: "c", task: "x", model: "gpt-6-astra:xhigh", role: "reviewer" },
  ], defaults, new Set());
  assert.equal(inherit.model, "prov/parent");
  assert.equal(inherit.thinking, "high");
  assert.equal(explicit.model, "prov/gpt-6-astra");
  assert.equal(explicit.thinking, undefined);
  assert.equal(suffixed.model, "prov/gpt-6-astra");
  assert.equal(suffixed.thinking, "xhigh");
  for (const model of [":low", "missing\nmodel"]) {
    assert.throws(() => validateTasks([{ name: "bad", task: "x", model }], defaults, new Set()), /Invalid model/);
  }
  assert.throws(() => validateTasks([{ name: "a", task: "x" }, { name: "a", task: "y" }], defaults, new Set()), /already in use/);
  assert.throws(() => validateTasks([{ name: "Bad", task: "x" }], defaults, new Set()), /Invalid name/);
  assert.throws(() => validateTasks([{ name: "a", task: "x", role: "boss" }], defaults, new Set()), /Unknown role/);
  assert.throws(() => validateTasks([{ name: "a", task: "x" }], defaults, new Set(["a"])), /already in use by a queued or running subagent: send to it or pick another name/);
});

test("rpcArgs strips themes/templates for all roles, keeps MCP on explorer, and keeps skills+MCP on worker/tester", () => {
  const [reviewer, explorer, worker, tester] = validateTasks([
    { name: "r", task: "x", role: "reviewer" },
    { name: "e", task: "x", role: "explorer" },
    { name: "w", task: "x", role: "worker" },
    { name: "t", task: "x", role: "tester" },
  ], defaults, new Set());
  const reviewerArgs = rpcArgs(reviewer, { id: "s1", dir: "/d" }, "/p.ts");
  assert.deepEqual(reviewerArgs.slice(reviewerArgs.indexOf("--tools"), reviewerArgs.indexOf("--tools") + 2), ["--tools", "read,bash"]);
  for (const flag of ["--no-themes", "--no-prompt-templates", "--no-skills", "--no-mcp"]) {
    assert.ok(reviewerArgs.includes(flag), `reviewer missing ${flag}`);
  }
  assert.ok(!reviewerArgs.includes("--no-extensions") && reviewerArgs.at(-1) === "/p.ts");

  const explorerArgs = rpcArgs(explorer, { id: "s1", dir: "/d" }, "/p.ts");
  assert.deepEqual(explorerArgs.slice(explorerArgs.indexOf("--exclude-tools"), explorerArgs.indexOf("--exclude-tools") + 2), ["--exclude-tools", "edit,write,subagents"]);
  for (const flag of ["--no-themes", "--no-prompt-templates", "--no-skills"]) {
    assert.ok(explorerArgs.includes(flag), `explorer missing ${flag}`);
  }
  assert.ok(!explorerArgs.includes("--no-mcp") && !explorerArgs.includes("--tools"), "explorer keeps MCP and does not hide MCP tools behind --tools");

  for (const [label, task] of [["worker", worker], ["tester", tester]]) {
    const args = rpcArgs(task, { id: "s1", dir: "/d" }, "/p.ts");
    assert.deepEqual(args.slice(args.indexOf("--exclude-tools"), args.indexOf("--exclude-tools") + 2), ["--exclude-tools", "subagents"]);
    assert.ok(args.includes("--no-themes") && args.includes("--no-prompt-templates"), `${label} skips themes/templates`);
    assert.ok(!args.includes("--tools") && !args.includes("--no-skills") && !args.includes("--no-mcp"), `${label} keeps skills and MCP`);
  }
  assert.ok(reviewerArgs.includes("--session-id") && reviewerArgs.includes("--thinking"));
});

test("validateTasks expands ~, rejects a missing cwd, and limits approval to the same canonical project", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "subagents-trust-"));
  const sub = join(root, "packages", "api");
  const dotdotSub = join(root, "..dotdot");
  const outside = await mkdtemp(join(tmpdir(), "subagents-outside-"));
  const escapeLink = join(root, "escape");
  await mkdir(sub, { recursive: true });
  await mkdir(dotdotSub, { recursive: true });
  await symlink(outside, escapeLink);
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  });

  const [home] = validateTasks([{ name: "h", task: "x", cwd: "~" }], defaults, new Set());
  assert.equal(home.cwd, homedir());
  assert.throws(() => validateTasks([{ name: "m", task: "x", cwd: "no-such-dir" }], defaults, new Set()), /cwd for "m" is not a directory: \/tmp\/no-such-dir/);

  const rootDefaults = { ...defaults, cwd: root, trusted: true };
  const [same, nested, dotdot, other, escaped] = validateTasks([
    { name: "a", task: "x" },
    { name: "n", task: "x", cwd: "packages/api" },
    { name: "d", task: "x", cwd: "..dotdot" },
    { name: "b", task: "x", cwd: outside },
    { name: "e", task: "x", cwd: "escape" },
  ], rootDefaults, new Set());
  assert.equal(same.trusted, true);
  assert.equal(nested.trusted, undefined, "Pi decides independently for nested projects");
  assert.equal(dotdot.trusted, undefined);
  const [denied] = validateTasks([{ name: "d", task: "x", cwd: "packages/api" }], { ...rootDefaults, trusted: false }, new Set());
  assert.equal(denied.trusted, false);
  assert.equal(other.trusted, undefined, "another directory is Pi's own decision");
  assert.equal(escaped.trusted, undefined, "symlink escaping trusted root must not inherit trust");
  const alias = join(outside, "project");
  await symlink(root, alias);
  const [parent, child] = validateTasks([{ name: "root", task: "x" }, { name: "sub", task: "x", cwd: sub }], { ...rootDefaults, cwd: alias }, new Set());
  assert.equal(parent.cwd, alias);
  assert.equal(child.cwd, join(parent.cwd, "packages", "api"), "both workers use the same path prefix for edits");

  const args = (task) => rpcArgs(task, { id: "s1", dir: "/d" }, "/p.ts");
  assert.ok(args(same).includes("--approve") && !args(same).includes("--no-approve"));
  assert.ok(!args(nested).some((arg) => arg.includes("approve")));
  assert.ok(args({ ...same, trusted: false }).includes("--no-approve"));
  assert.ok(!args(other).some((arg) => arg.includes("approve")));
  assert.ok(!args(escaped).some((arg) => arg.includes("approve")));
  assert.ok(!args(home).some((arg) => arg.includes("approve")), "no decision without a parent context");
});

test("the worker system prompt depends on the role only", () => {
  const [a, b] = validateTasks([{ name: "a", task: "x" }, { name: "b", task: "y" }], defaults, new Set());
  assert.equal(systemPrompt(a.role), systemPrompt(b.role));
  assert.doesNotMatch(systemPrompt("explorer"), /named/);
  assert.match(systemPrompt("explorer"), /^You are an explorer subagent\./);
});

test("classify treats errors, aborts, tool-call endings and empty text as failures", () => {
  const text = (value, stopReason = "stop") => ({ content: [{ type: "text", text: value }], stopReason });
  assert.equal(classify(text("ok"), false).state, "done");
  assert.equal(classify(text("ok"), true).state, "cancelled");
  assert.equal(classify(undefined, false).state, "failed");
  assert.equal(classify(text(""), false).state, "failed");
  assert.equal(classify({ content: [{ type: "toolCall" }], stopReason: "toolUse" }, false).state, "failed");
  assert.match(classify({ content: [], stopReason: "error", errorMessage: "boom" }, false).error, /boom/);
});

test("runs workers in parallel, reports usage, writes per-run report files and strips parent session env", async (t) => {
  const { manager, reports, lines } = await setup(t);
  manager.spawn(tasks("one first", "two second"));
  const all = await collect(manager, 2);
  assert.deepEqual(all.map((r) => r.name).sort(), ["one", "two"]);
  // input + output + cacheWrite (10 + 5 + 3); cacheRead and totalTokens re-count cached context.
  assert.ok(all.every((r) => r.state === "done" && r.tokens === 18 && r.text.startsWith("reply to:")));
  assert.equal(reports.length, 2);
  const one = all.find((r) => r.name === "one");
  assert.match(one.path, /sub-one-[a-z0-9]+-1\.md$/);
  assert.match(await readFile(one.path, "utf8"), /reply to: first/);
  const spawned = (await lines()).filter((line) => line.argv);
  assert.equal(spawned.length, 2);
  assert.ok(spawned.every((line) => line.env.PI_SUBAGENT === "1" && line.env.PI_SESSION_ID === undefined && line.env.PI_OFFLINE === process.env.PI_OFFLINE && line.env.prompt.startsWith("You are a worker subagent")));
  assert.equal(manager.get("one").state, "idle");
});

test("reports list files changed by successful edits and flag files concurrent subagents also edited", async (t) => {
  const { manager } = await setup(t);
  manager.spawn(tasks("a edit:src/x.ts edit:/abs/y.ts editfail:src/bad.ts slow:900 work", "b edit:src/x.ts edit:src/z.ts slow:200 quick"));
  const all = await collect(manager, 2);
  const byName = Object.fromEntries(all.map((report) => [report.name, report]));
  assert.deepEqual(byName.a.files, ["/tmp/src/x.ts", "/abs/y.ts"], "failed edits do not count");
  assert.deepEqual(byName.b.files, ["/tmp/src/x.ts", "/tmp/src/z.ts"]);
  // b finished while a was running; a finished after b's run had started: both see it.
  assert.deepEqual(byName.b.overlaps, { "/tmp/src/x.ts": ["a"] });
  assert.deepEqual(byName.a.overlaps, { "/tmp/src/x.ts": ["b"] });
  // A later run that overlaps nothing reports no overlap, and starts with an empty file list.
  await manager.send("b", "quick");
  const { reports: [again] } = await manager.wait(["b"], 10, undefined, true);
  assert.deepEqual(again.files, []);
  assert.equal(again.overlaps, undefined);
});

test("{report:name} inserts a finished subagent's full report into tasks and messages", async (t) => {
  const { manager } = await setup(t);
  manager.spawn(tasks("a first"));
  await manager.wait(["a"], 10);
  assert.throws(() => manager.spawn(tasks("b see {report:nope}")), /"nope" has no finished report/);
  assert.equal(manager.workers.has("b"), false, "nothing starts when a reference fails");
  manager.spawn(tasks("b use {report:a}"));
  const { reports: [b] } = await manager.wait(["b"], 10);
  assert.match(b.text, /^reply to: use <report from="a">\nreply to: first \|/);
  // A task may cite the report of the same-name worker it replaces.
  manager.spawn(tasks("a redo {report:a}"));
  const { reports: [a] } = await manager.wait(["a"], 10);
  assert.match(a.text, /^reply to: redo <report from="a">\nreply to: first/);
  assert.equal(await manager.send("b", "compare {report:a}"), "started");
  const { reports: [sent] } = await manager.wait(["b"], 10);
  assert.match(sent.text, /reply to: compare <report from="a">\nreply to: redo/);
  await assert.rejects(manager.send("b", "{report:ghost}"), /"ghost" has no finished report/);
  // A backslash keeps the placeholder as text, e.g. in a task about this feature.
  manager.spawn(tasks("c explain \\{report:nope} and \\{report:a}"));
  const { reports: [c] } = await manager.wait(["c"], 10);
  assert.match(c.text, /^reply to: explain \{report:nope\} and \{report:a\} \|/);
});

test("a task or message that starts with a slash is sent as text, not as a Pi command", async (t) => {
  const { manager, lines } = await setup(t);
  manager.spawn(tasks("s /skill:deploy slow:400 now"));
  await delay(200);
  assert.equal(await manager.send("s", "/compact please"), "steered");
  const { reports: [report] } = await manager.wait(["s"], 10, undefined, true);
  assert.equal(report.state, "done");
  const prompts = (await lines()).filter((line) => line.command?.type === "prompt").map((line) => line.command.message);
  assert.deepEqual(prompts, [" /skill:deploy slow:400 now", " /compact please"]);
});

test("a message consumed by a worker extension is an error, not a steer", async (t) => {
  const { manager } = await setup(t);
  manager.spawn(tasks("w slow:600 first"));
  await delay(200);
  await assert.rejects(manager.send("w", "consume this"), /did not reach the subagent/);
  const { reports: [report] } = await manager.wait(["w"], 10, undefined, true);
  assert.equal(report.state, "done");
});

test("overlap detection still flags concurrent edits after the sibling starts a follow-up run", async (t) => {
  const { manager } = await setup(t);
  manager.spawn(tasks("a edit:src/shared.ts slow:1000 work", "b edit:src/shared.ts slow:150 quick"));
  const { reports: [bReport] } = await manager.wait(["b"], 10);
  assert.deepEqual(bReport.overlaps, { "/tmp/src/shared.ts": ["a"] });
  // Follow-up clears b.edited and b.finishedAt while a is still running.
  await manager.send("b", "quick follow-up");
  const { reports: [b2] } = await manager.wait(["b"], 10, undefined, true);
  assert.equal(b2.state, "done");
  assert.deepEqual(b2.files, []);
  const { reports: [aReport] } = await manager.wait(["a"], 10, undefined, true);
  assert.deepEqual(aReport.overlaps, { "/tmp/src/shared.ts": ["b"] }, "a still sees b's earlier overlapping edit");
});

test("parallel tool tracking keeps remaining active tools and compaction status + usage", async (t) => {
  const { manager } = await setup(t);
  const seenTools = [];
  manager.setHooks({
    changed() {
      const tool = manager.workers.get("w")?.tool;
      if (tool && seenTools.at(-1) !== tool) seenTools.push(tool);
    },
    report() {},
  });
  manager.spawn(tasks("w paralleltools compact slow:400 work"));
  const { reports: [report] } = await manager.wait(["w"], 10);
  assert.equal(report.state, "done");
  assert.ok(seenTools.some((tool) => tool.includes("(+1)")), `saw parallel tools: ${seenTools.join(", ")}`);
  assert.ok(seenTools.includes("compacting"), `saw compacting: ${seenTools.join(", ")}`);
  // After read ends early, bash remains visible rather than clearing worker.tool.
  assert.ok(seenTools.includes("bash"));
  // Compaction usage (100 + 20 = 120 billed tokens, $0.02) is included alongside turn usage (18 + 18, $0.02).
  assert.equal(report.tokens, 120 + 18 + 18);
  assert.equal(report.provider, "fake");
  assert.equal(report.model, "fake-model");
  assert.ok(report.usage && report.usage.cost.total >= 0.039);
});

test("finalized tool usage is billed once, without changing assistant turns, context or report text", async (t) => {
  const { manager } = await setup(t, { maxTurns: 3, wrapUpTurns: 0 });
  // Acknowledge the prompt and feed a complete Pi event sequence to the same manager handler.
  const [worker] = manager.spawn(tasks("w synthetic events"));
  const rpc = worker.rpc;
  await rpc.request({ type: "get_state" });
  const emit = (event) => manager.event(worker, rpc, event);
  const cost = { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, total: 9, totalFromProvider: true };
  const usage = { input: 10, output: 7, cacheRead: 100, cacheWrite: 3, cacheWrite1h: 2, reasoning: 3, totalTokens: 120, cost };
  const assistant = { role: "assistant", provider: "actual", model: "routed", content: [{ type: "toolCall", id: "t1" }], stopReason: "toolUse", usage };
  const tool = {
    role: "toolResult", toolName: "nested", toolCallId: "t1", content: [{ type: "text", text: "not a report" }], isError: false,
    usage: { ...usage, input: 30, output: 15, cacheRead: 700, totalTokens: 748, reasoning: 4, imageOutput: 6 },
  };
  emit({ type: "agent_start" });
  emit({ type: "message_end", message: assistant });
  emit({ type: "tool_execution_end", toolCallId: "t1", result: tool, isError: false });
  emit({ type: "message_end", message: tool });
  emit({ type: "turn_end", message: assistant, toolResults: [tool] });
  assert.equal(worker.run.turns, 1);
  assert.equal(worker.contextTokens, 120);
  assert.equal(worker.run.usage.cost.totalFromProvider, true);
  const final = { ...assistant, stopReason: "stop", content: [{ type: "text", text: "report" }], usage: { input: 2, output: 1, cost: { total: 1 } } };
  emit({ type: "message_end", message: final });
  emit({ type: "agent_end", messages: [assistant, tool, final] });
  emit({ type: "agent_settled", aborted: false });
  assert.equal(worker.contextTokens, 3);
  const [report] = manager.take();
  assert.equal(report.state, "done");
  assert.equal(report.text, "report");
  assert.equal(report.provider, "actual");
  assert.equal(report.model, "routed");
  assert.deepEqual(worker.total, { tokens: 71, cost: 19 });
  assert.equal(report.tokens, 71);
  assert.equal(report.cost, 19);
  assert.deepEqual(report.usage, {
    input: 42, output: 23, cacheRead: 800, cacheWrite: 6, cacheWrite1h: 4, reasoning: 7, imageOutput: 6, totalTokens: 871,
    cost: { input: 2, output: 4, cacheRead: 6, cacheWrite: 8, total: 19, totalFromProvider: false },
  });
});

test("routed turns and cache warming retain their billing models without inflating context", async (t) => {
  const { manager } = await setup(t);
  const [worker] = manager.spawn(tasks("w synthetic events"));
  await worker.rpc.request({ type: "get_state" });
  const emit = (event) => manager.event(worker, worker.rpc, event);
  const usage = { input: 10, output: 1, cost: { total: 0.1 } };
  const message = { role: "assistant", provider: "route", model: "alias", responseModel: "a", usage, stopReason: "stop", content: [{ type: "text", text: "ok" }] };
  emit({ type: "compaction_end", result: { usage } }); // No model yet: fold into fallback.
  emit({ type: "agent_start" });
  emit({ type: "message_end", message });
  emit({ type: "entry_appended", entry: { type: "usage", kind: "cache_warm", provider: "cache", model: "c", usage } });
  assert.equal(worker.contextTokens, 11);
  emit({ type: "compaction_end", result: { usage } });
  assert.equal(worker.contextTokens, undefined);
  emit({ type: "message_end", message: { ...message, responseModel: "", model: "b" } });
  emit({ type: "agent_settled" });
  const [report] = manager.take();
  assert.equal(report.usage.totalTokens, 55);
  assert.deepEqual(report.byModel.map(({ provider, model, usage }) => [provider, model, usage.totalTokens]), [
    ["route", "b", 22], ["route", "a", 22], ["cache", "c", 11],
  ]);
  await manager.send("w", "synthetic events");
  await worker.rpc.request({ type: "get_state" });
  emit({ type: "compaction_end", result: { usage } });
  emit({ type: "agent_settled", aborted: true });
  const [cancelled] = manager.take();
  assert.equal(cancelled.model, "b");
  assert.equal(cancelled.usage.totalTokens, 11);
});

test("{report:name} includes error state for failed reports and caps huge bodies", async (t) => {
  const { manager } = await setup(t);
  manager.spawn(tasks("f fail now"));
  await manager.wait(["f"], 10);
  manager.spawn(tasks("after inspect {report:f}"));
  const { reports: [after] } = await manager.wait(["after"], 10);
  assert.match(after.text, /<report from="f" state="failed">\nerror: boom\n<\/report>/);

  // Huge report body is capped with truncateBody instead of flooding downstream workers.
  manager.spawn(tasks("big ok"));
  await manager.wait(["big"], 10);
  manager.get("big").report.text = `${"line\n".repeat(10_000)}`;
  const expanded = manager.expand("use {report:big}");
  assert.equal(MAX_EXPAND_CHARS, 4000);
  assert.ok(expanded.length <= MAX_EXPAND_CHARS + "use ".length, `expanded length ${expanded.length}`);
  assert.match(expanded, /\[truncated lines/);
});

test("report references share one insertion budget including errors, wrappers, notices and paths", async (t) => {
  const { manager, lines } = await setup(t);
  const [a, b, small] = manager.spawn(tasks("a first", "b fail now", "small tiny"));
  await manager.wait([], 10, undefined, true);
  a.report.text = "a".repeat(8000);
  b.report.text = "b\n".repeat(8000);
  b.report.error = `first ${"noise".repeat(8000)} last`;
  small.report.text = "tiny";
  a.report.partial = true;
  a.report.overlaps = { "/file": ["b"] };
  const refs = "{report:a}{report:small}{report:b}{report:a}";
  const expanded = manager.expand(refs);
  assert.ok(expanded.length <= MAX_EXPAND_CHARS);
  assert.equal(expanded.split("</report>").length, 5);
  assert.match(expanded, /<report from="a" partial="true" overlap="true">/);
  assert.equal(expanded.split(a.report.path).length, 3);
  assert.ok(expanded.includes(b.report.path));
  assert.match(expanded, /<report from="small">\ntiny\n<\/report><report from="b" state="failed">\nerror: first .{1,250} last\n/);
  const literal = "\\{report:missing}".repeat(200);
  assert.equal(manager.expand(`${literal}${refs}`), "{report:missing}".repeat(200) + expanded);
  manager.spawn(tasks(`c use ${refs}`));
  await manager.wait(["c"], 10);
  await manager.send("c", `check ${refs}`);
  await manager.wait(["c"], 10);
  const prompts = (await lines()).filter((row) => row.command?.type === "prompt").map((row) => row.command.message);
  assert.deepEqual(prompts.slice(-2), [`use ${expanded}`, `check ${expanded}`]);
});

test("compact pointers fit exactly even when verbose truncation notices cannot", async (t) => {
  const { manager } = await setup(t);
  const [worker] = manager.spawn(tasks("a first"));
  await manager.wait(["a"], 10);
  worker.report.text = "x".repeat(8000);
  const count = 20;
  const framing = '<report from="a">\n[… ]\n</report>';
  worker.report.path = "/file/".padEnd(MAX_EXPAND_CHARS / count - framing.length, "a");
  const refs = "{report:a}".repeat(count);
  const expanded = manager.expand(refs);
  assert.equal(expanded.length, MAX_EXPAND_CHARS);
  assert.equal(expanded.split(worker.report.path).length, count + 1);
  assert.throws(() => manager.expand(`${refs}{report:a}`), /fewer.*split/i);
});

test("too many references fail atomically rather than losing bodies or file pointers", async (t) => {
  const { manager } = await setup(t);
  const [worker] = manager.spawn(tasks("a first"));
  await manager.wait(["a"], 10);
  worker.report.text = "large".repeat(1000);
  const many = "{report:a}".repeat(100);
  const actionable = /4000.*fewer.*split/i;
  assert.throws(() => manager.spawn(tasks("ok first", `bad ${many}`)), actionable);
  assert.equal(manager.workers.has("ok"), false);
  await assert.rejects(manager.send("a", many), actionable);
  assert.equal(worker.runs, 1);
  assert.equal(worker.pendingPrompt, "");
  assert.throws(() => manager.expand(many.repeat(3)), actionable);
});

test("a run that reaches its turn limit is steered to report, recycles its process, and ends when it keeps going", async (t) => {
  const { manager } = await setup(t, { maxTurns: 1, wrapUpTurns: 5 });
  manager.spawn(tasks("w slow:600 work"));
  const { reports: [asked] } = await manager.wait(["w"], 10);
  assert.equal(asked.state, "done");
  assert.equal(asked.partial, true);
  assert.match(asked.text, /history: slow:600 work \/ Your turn limit is almost reached/);
  assert.equal(manager.get("w").rpc, undefined, "wrapped-up process is released for clean revival");
  manager.limits.wrapUpTurns = 0;
  manager.spawn(tasks("x slow:5000 loop"));
  const { reports: [ended] } = await manager.wait(["x"], 10);
  assert.equal(ended.state, "failed");
  assert.match(ended.error, /Stopped after 1 turns/);
  assert.equal(ended.text, "partial progress");
  assert.equal(manager.get("x").rpc?.alive, true, "an aborted run keeps its process and session");
});

test("a turn limit rejects a late started steer during EOF without starting a phantom run", async (t) => {
  const { manager, reports, lines } = await setup(t, { maxTurns: 2, wrapUpTurns: 0 });
  const [worker] = manager.spawn(tasks("w slow:500 first"));
  const rpc = worker.rpc;
  await rpc.request({ type: "get_state" }); // The partial first turn precedes this reply.
  await assert.rejects(manager.send("w", "on-eof started"), /Stopped after 2 turns/);
  await rpc.exited;
  assert.equal(worker.runs, 1);
  assert.deepEqual(reports.map((report) => report.state), ["failed"]);
  assert.match(worker.report.error, /Stopped after 2 turns/);
  assert.equal(worker.total.tokens, worker.report.tokens);
  assert.equal(manager.running, 0);
  assert.ok((await lines()).some((line) => line.started === "on-eof started"), "the child emitted a late agent_start");
});

test("a deadline reports one pending delivery failure for a queued reply during EOF", async (t) => {
  const { manager, reports, lines } = await setup(t, { runTimeoutMs: 1000, steerReplyMs: 20 });
  const [worker] = manager.spawn(tasks("w slow:5000 first"));
  const rpc = worker.rpc;
  await rpc.request({ type: "get_state" });
  assert.equal(await manager.send("w", "on-eof queued"), "pending");
  const result = await manager.wait(["w"], 5, undefined, true);
  await rpc.exited;
  assert.deepEqual(result.pending, []);
  assert.deepEqual(result.reports, reports);
  assert.equal(reports.length, 2);
  assert.equal(worker.report, reports[0]);
  assert.match(worker.report.error, /Timed out/);
  assert.match(reports[1].error, /Pending message delivery failed .*Timed out/);
  assert.equal(reports[1].tokens, 0);
  assert.equal(worker.runs, 1);
  const events = await lines();
  assert.ok(events.some((line) => line.command?.type === "clear_queue"));
  assert.equal(events.filter((line) => line.replied === "prompt").length, 2);
});

test("explicit stop suppresses a late pending steer during EOF and preserves a subsequent send", async (t) => {
  const { manager } = await setup(t);
  const [worker] = manager.spawn(tasks("w slow:5000 first"));
  const rpc = worker.rpc;
  await rpc.request({ type: "get_state" });
  assert.equal(await manager.send("w", "on-eof started", AbortSignal.abort()), "pending");
  manager.stop(["w"]);
  assert.equal(await manager.send("w", "resume"), "queued");
  const { reports } = await manager.wait(["w"], 5, undefined, true);
  assert.deepEqual(reports.map((report) => report.state), ["cancelled", "done"]);
  assert.match(reports[1].text, /^reply to: resume /);
  assert.equal(worker.runs, 2);
  assert.notEqual(worker.rpc, rpc);
});

test("only maxIdle finished workers keep a process, and stop frees the rest", async (t) => {
  const { manager, lines } = await setup(t, { maxIdle: 1 });
  manager.spawn(tasks("a slow:100 x", "b slow:300 x", "c slow:600 x"));
  await collect(manager, 3);
  const live = () => [...manager.workers.values()].filter((worker) => worker.rpc).map((worker) => worker.task.name);
  assert.deepEqual(live(), ["c"], "the most recently finished keeps its process");
  assert.deepEqual(manager.stop(["a", "b", "c"]), [], "nothing was running");
  assert.deepEqual(live(), []);
  // A closed worker is still continued from its session.
  assert.equal(await manager.send("a", "again"), "started");
  const { reports: [again] } = await manager.wait(["a"], 10, undefined, true);
  assert.equal(again.state, "done");
  const sessionOf = (argv) => argv[argv.indexOf("--session-id") + 1];
  const spawned = (await lines()).filter((line) => line.argv).map((line) => sessionOf(line.argv));
  assert.equal(spawned.length, 4);
  assert.equal(spawned[3], manager.get("a").sessionId);
});

test("a closing process takes no request and is replaced, after it exited, for the next run", async (t) => {
  const { manager, lines } = await setup(t);
  manager.spawn(tasks("w first"));
  await manager.wait(["w"], 10);
  const worker = manager.get("w");
  const rpc = worker.rpc;
  // Closed but still attached, as when a stop closes a child whose settlement was already buffered.
  const closing = rpc.close();
  assert.equal(rpc.alive, false);
  const started = Date.now();
  await assert.rejects(rpc.request({ type: "get_state" }), /not running/);
  assert.ok(Date.now() - started < 200, "rejected at once instead of timing out");
  assert.equal(await manager.send("w", "again"), "started");
  assert.equal(worker.rpc, undefined, "the next run waits for the old process");
  const { reports: [report] } = await manager.wait(["w"], 10, undefined, true);
  assert.equal(report.state, "done", report.error);
  assert.match(report.text, /reply to: again/);
  await closing;
  assert.equal((await lines()).filter((line) => line.argv).length, 2);
});

test("a run near its deadline is steered to report, marked partial, and recycled before continuation", async (t) => {
  const { manager, lines } = await setup(t, { runTimeoutMs: 4000, wrapUpMs: 3000 });
  manager.spawn(tasks("w slow:2000 work"));
  const { reports: [report] } = await manager.wait(["w"], 10);
  assert.equal(report.state, "done");
  assert.equal(report.partial, true);
  assert.match(report.text, /history: slow:2000 work \/ Your time limit is almost reached/);
  assert.equal(manager.get("w").rpc, undefined, "wrapped-up process is released immediately on finish");
  // The next run revives cleanly from its session id in a fresh process with empty queues.
  await manager.send("w", "quick");
  const { reports: [next] } = await manager.wait(["w"], 10, undefined, true);
  assert.equal(next.state, "done");
  assert.equal(next.partial, undefined);
  assert.doesNotMatch(next.text, /Your time limit is almost reached/);
  const spawned = (await lines()).filter((line) => line.argv);
  assert.equal(spawned.length, 2);
});

test("delayed or rejected wrap-up steering cannot leak into a continuation because the process is recycled", async (t) => {
  for (const [name, trigger] of [
    ["slow steer", "slowsteer:500"],
    ["rejected steer", "rejectsteer"],
  ]) {
    await t.test(name, async (t) => {
      const { manager, lines } = await setup(t, { runTimeoutMs: 3000, wrapUpMs: 0 });
      manager.spawn(tasks(`w slow:200 ${trigger} first`));
      const worker = manager.get("w");
      const rpc = worker.rpc;
      await rpc.request({ type: "get_state" });
      manager.wrapUp(worker);
      assert.equal(await manager.send("w", "second"), "queued");
      const all = await collect(manager, 2);
      assert.deepEqual(all.map((report) => report.state), ["done", "done"]);
      assert.equal(all[0].partial, true);
      assert.equal(all[1].partial, undefined);
      assert.doesNotMatch(all[1].text, /Your time limit is almost reached/);
      assert.notEqual(worker.rpc, rpc);
      assert.equal(rpc.alive, false);
      assert.equal((await lines()).filter((event) => event.argv).length, 2);
    });
  }
});

test("stopping a continuation waiting on a closing wrapped-up process never submits its prompt", async (t) => {
  const { manager, lines } = await setup(t, { maxRunning: 1, runTimeoutMs: 5000, wrapUpMs: 0 });
  manager.spawn(tasks("w ignoreterm slow:200 first"));
  const worker = manager.get("w");
  const rpc = worker.rpc;
  await rpc.request({ type: "get_state" });
  manager.wrapUp(worker);
  await manager.wait(["w"], 10);
  assert.equal(worker.rpc, undefined);
  await manager.send("w", "must not run");
  manager.spawn(tasks("other quick"));
  assert.equal(worker.state, "running", "closing wait retains the running-slot reservation");
  assert.equal(manager.get("other").state, "queued");
  manager.stop(["w"]);
  const all = await collect(manager, 2);
  assert.deepEqual(all.map((report) => report.state), ["cancelled", "done"]);
  assert.equal(worker.runs, 2);
  const events = await lines();
  assert.equal(events.some((event) => event.command?.message === "must not run"), false);
  // Follow-up still revives cleanly after the old process finishes closing.
  await manager.send("w", "resume");
  const { reports: [resumed] } = await manager.wait(["w"], 10, undefined, true);
  assert.equal(resumed.state, "done");
  assert.equal(rpc.alive, false);
});

test("wrap-up defers to an older ordinary steer and cannot contaminate the run it starts", async (t) => {
  const { manager, lines } = await setup(t, { wrapUpMs: 0 });
  const worker = await buffered(manager);
  const sending = manager.send("w", "hold slow:300 second");
  manager.wrapUp(worker);
  assert.equal(worker.wrappedUp, false);
  await manager.wait(["w"], 10);
  await worker.rpc.request({ type: "fake_resume" });
  assert.equal(await sending, "started");
  const { reports: [second] } = await manager.wait(["w"], 10, undefined, true);
  assert.equal(second.state, "done");
  assert.equal(second.partial, undefined);
  assert.doesNotMatch(second.text, /Your time limit is almost reached/);
  assert.equal((await lines()).some((event) => event.command?.type === "steer"), false);
});

test("parallel sends to a running or settling worker serialize instead of colliding", async (t) => {
  const { manager, lines } = await setup(t);
  const worker = await buffered(manager);
  const first = manager.send("w", "hold second");
  const second = manager.send("w", "third");
  assert.equal(await second, "queued", "second concurrent send queues locally instead of racing RPC");
  await manager.wait(["w"], 10);
  await worker.rpc.request({ type: "fake_resume" });
  assert.equal(await first, "started");
  const all = await collect(manager, 2);
  assert.deepEqual(all.map((report) => report.state), ["done", "done"]);
  assert.match(all[0].text, /reply to: second/);
  assert.match(all[1].text, /reply to: third/);
  const steers = (await lines()).filter((event) => event.command?.type === "prompt" && event.command.streamingBehavior === "steer");
  assert.equal(steers.length, 1, "at most one steer RPC sent");
});

test("a launch that fails synchronously fails the run at once and keeps the queue moving", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "subagents-"));
  const blocker = join(base, "file");
  await writeFile(blocker, "");
  const reports = [];
  // The session dir sits under a regular file, so creating it throws inside launch.
  const manager = new SubagentManager({
    dir: join(blocker, "sessions"), env: process.env, promptExtension: "/p.ts",
    invocation: { command: process.execPath, prefix: [fake] },
    hooks: { changed() {}, report(report) { reports.push(report); } },
    limits: { maxRunning: 1 },
  });
  t.after(async () => { await manager.dispose(); await rm(base, { recursive: true, force: true }); });
  const created = manager.spawn(tasks("a first", "b second"));
  assert.deepEqual(created.map((worker) => worker.state), ["failed", "failed"]);
  assert.deepEqual(manager.outbox.map((report) => [report.name, report.state]), [["a", "failed"], ["b", "failed"]]);
  assert.equal(reports.length, 2);
  assert.match(manager.outbox[0].error, /^Could not start worker: ENOTDIR/);
  assert.equal(manager.outbox[0].path, undefined, "nonexistent report file path is omitted when write fails");
  assert.deepEqual([...manager.busyNames()], []);
  assert.equal(manager.running, 0);
  // The undelivered task stays for a retry by send.
  assert.equal(manager.get("a").pendingPrompt, "first");
});

test("an extension-initiated startup turn cannot consume or answer an unsubmitted task", async (t) => {
  const { manager, lines } = await setup(t);
  const [worker] = manager.spawn(tasks("w original"));
  const rpc = worker.rpc;
  manager.event(worker, rpc, { type: "agent_start" });
  await rpc.exited;
  assert.match(worker.report.error, /Task not submitted/);
  assert.equal(worker.pendingPrompt, "original");
  assert.ok(!(await lines()).some((line) => line.command?.type === "prompt"));
  await manager.send("w", "retry");
  const { reports } = await manager.wait([], 5, undefined, true);
  assert.match(reports[1].text, /^reply to: original\n\nretry /);
});

test("late startup events while stopping cannot claim an unsubmitted task", async (t) => {
  const { manager } = await setup(t);
  const [worker] = manager.spawn(tasks("w original"));
  const rpc = worker.rpc;
  manager.stop(["w"]);
  manager.event(worker, rpc, { type: "agent_start" });
  manager.event(worker, rpc, { type: "agent_settled" });
  await rpc.exited;
  assert.equal(worker.report.state, "cancelled");
  assert.equal(worker.pendingPrompt, "original");
});

test("an extension turn during preflight is not acceptance of a refused prompt", async (t) => {
  const { manager } = await setup(t);
  const [worker] = manager.spawn(tasks("w hold reject original"));
  const rpc = worker.rpc;
  await rpc.request({ type: "get_state" });
  manager.event(worker, rpc, { type: "agent_start" });
  manager.event(worker, rpc, { type: "agent_settled" });
  assert.equal(manager.outbox.length, 0);
  await rpc.request({ type: "fake_resume" });
  const { reports: [failure] } = await manager.wait([], 5);
  assert.match(failure.error, /compaction is in progress/);
  assert.equal(worker.pendingPrompt, "hold reject original");
});

test("a task whose prompt was refused before the run started is kept for a retry by send", async (t) => {
  const { manager, lines } = await setup(t);
  manager.spawn(tasks("w refuseonce original"));
  const { reports: [refused] } = await manager.wait(["w"], 10);
  assert.equal(refused.state, "failed");
  assert.match(refused.error, /Authentication failed/);
  await delay(200);
  assert.equal(manager.get("w").state, "failed", "not retried on its own");
  await assert.rejects(manager.send("w", ""), /nonempty message/);
  assert.equal(await manager.send("w", "try again"), "started");
  const { reports: [retried] } = await manager.wait(["w"], 10, undefined, true);
  assert.equal(retried.state, "done", retried.error);
  assert.match(retried.text, /^reply to: refuseonce original\n\ntry again \|/);
  assert.equal((await lines()).filter((line) => line.command?.type === "prompt").length, 2);
  // A prompt that a worker extension took was delivered: sent again, it would be taken again.
  manager.spawn(tasks("c please consume"));
  const { reports: [consumed] } = await manager.wait(["c"], 10);
  assert.match(consumed.error, /handled without starting a run/);
  assert.equal(manager.get("c").pendingPrompt, "");
});

test("a first run stopped before it started keeps its task; a stopped continuation is dropped", async (t) => {
  const { manager } = await setup(t);
  manager.spawn(tasks("s preflight:400 original"));
  await delay(100);
  manager.stop(["s"]);
  const { reports: [stopped] } = await manager.wait(["s"], 10);
  assert.equal(stopped.state, "cancelled");
  await manager.send("s", "extra");
  const { reports: [resumed] } = await manager.wait(["s"], 10, undefined, true);
  assert.match(resumed.text, /^reply to: preflight:400 original\n\nextra \|/);
  // The same stop on a continuation drops its message, as a stop in the queue does.
  await manager.send("s", "preflight:400 dropped");
  await delay(100);
  manager.stop(["s"]);
  assert.equal((await manager.wait(["s"], 10)).reports[0].state, "cancelled");
  await manager.send("s", "kept");
  const { reports: [last] } = await manager.wait(["s"], 10, undefined, true);
  assert.match(last.text, /^reply to: kept \|/);
});

test("repeated preflight cancellations and queued stops retain only the unaccepted original task", async (t) => {
  const { manager, lines } = await setup(t, { maxRunning: 1 });
  const [worker] = manager.spawn(tasks("w hold original"));
  for (let attempt = 1; attempt <= 3; attempt++) {
    if (attempt > 1) assert.equal(await manager.send("w", `discard ${attempt}`), "started");
    await worker.rpc.request({ type: "get_state" }); // the fake has the prompt, but has not accepted it
    manager.stop(["w"]);
    const { reports: [cancelled] } = await manager.wait(["w"], 5, undefined, true);
    assert.equal(cancelled.state, "cancelled");
    assert.equal(worker.runs, attempt);
    assert.equal(worker.pendingPrompt, "hold original");
  }
  const [busy] = manager.spawn(tasks("busy hold gate"));
  assert.equal(await manager.send("w", "discard queued"), "queued");
  manager.stop(["w"]);
  assert.equal(worker.pendingPrompt, "hold original");
  assert.equal(await manager.send("w", "keep"), "queued");
  await busy.rpc.request({ type: "fake_resume" });
  await manager.wait(["busy"], 5);
  await worker.rpc.request({ type: "fake_resume" });
  const { reports: [done] } = await manager.wait(["w"], 5);
  assert.match(done.text, /^reply to: original\n\nkeep \|/);
  assert.deepEqual((await lines()).filter((line) => line.started).map((line) => line.started), ["gate", "original\n\nkeep"]);
  assert.equal(worker.pendingPrompt, "");
});

test("a queued stop before the first attempt discards follow-ups, not the original task", async (t) => {
  const { manager } = await setup(t, { maxRunning: 1 });
  const [, worker] = manager.spawn(tasks("busy hold gate", "w original"));
  assert.equal(await manager.send("w", "discard"), "queued");
  manager.stop(["w"]);
  assert.equal(worker.pendingPrompt, "original");
});

test("stopping a run that has no process ends it instead of leaving it running", async (t) => {
  const { manager } = await setup(t);
  manager.spawn(tasks("w first"));
  await manager.wait(["w"], 10);
  const worker = manager.get("w");
  manager.stop(["w"]); // Release the idle process; the next run waits for its exit.
  const sending = manager.send("w", "again");
  assert.equal(worker.rpc, undefined);
  assert.deepEqual(manager.stop(["w"]), ["w"]);
  assert.equal(await sending, "started");
  assert.equal(worker.state, "stopped");
  assert.equal(manager.take()[0]?.state, "cancelled");
});

test("stopping multiple workers removes queued targets before a synchronous slot release", async (t) => {
  const { manager, lines } = await setup(t, { maxRunning: 1 });
  const [a] = manager.spawn(tasks("a first"));
  await manager.wait(["a"], 5);
  manager.stop(["a"]);
  void manager.send("a", "waiting on close");
  const [b] = manager.spawn(tasks("b must stay queued"));
  assert.equal(a.rpc, undefined);
  assert.equal(b.state, "queued");
  assert.deepEqual(manager.stop(["a", "b"]), ["a", "b"]);
  assert.equal(b.runs, 0);
  assert.equal(manager.running, 0);
  assert.deepEqual((await lines()).filter((row) => row.command?.type === "prompt").map((row) => row.command.message), ["first"]);
});

test("send steers a running worker", async (t) => {
  const { manager } = await setup(t);
  manager.spawn(tasks("slow slow:600 work"));
  await delay(300);
  assert.equal(await manager.send("slow", "focus on X"), "steered");
  const { reports } = await manager.wait(["slow"], 10);
  assert.match(reports[0].text, /history: slow:600 work \/ focus on X/);
});

test("a steer that races settlement starts a tracked run instead of being lost", async (t) => {
  const { manager } = await setup(t);
  const worker = await buffered(manager);
  assert.equal(await manager.send("w", "late"), "started");
  const { reports } = await manager.wait(["w"], 10, undefined, true);
  assert.deepEqual(reports.map((report) => report.state), ["done", "done"]);
  assert.match(reports[1].text, /reply to: late/);
  assert.equal(worker.runs, 2);
});

test("a crossing steer that starts and settles during post-exit drain reports its result exactly once", async (t) => {
  const { manager, reports } = await setup(t);
  const worker = await buffered(manager);
  const rpc = worker.rpc;
  rpc.child.stdout.pause();
  const sending = manager.send("w", "exit-after second");
  await once(rpc.child, "exit");
  assert.equal(rpc.alive, false);
  rpc.child.stdout.resume();
  assert.equal(await sending, "started");
  await rpc.exited;
  assert.deepEqual(reports.map((report) => report.state), ["done", "done"]);
  assert.match(reports[1].text, /reply to: exit-after second/);
  assert.equal(worker.total.tokens, 36);
  assert.equal(worker.runs, 2);
  assert.equal(manager.running, 0);
});

test("a prompt refusal during post-exit drain keeps its diagnostic instead of reporting process exit", async (t) => {
  const { manager, reports } = await setup(t);
  const [worker] = manager.spawn(tasks("w reject now"));
  const rpc = worker.rpc;
  const write = rpc.write.bind(rpc);
  t.mock.method(rpc, "write", (command) => {
    write(command);
    if (command.type === "prompt") {
      rpc.child.stdout.pause();
      rpc.child.stdin.end();
    }
  });
  await once(rpc.child, "exit");
  rpc.child.stdout.resume();
  await rpc.exited;
  assert.equal(reports.length, 1);
  assert.match(reports[0].error, /compaction is in progress/);
  assert.equal(worker.pendingPrompt, "reject now");
});

test("send continues an idle worker in the same process with history", async (t) => {
  const { manager, lines } = await setup(t);
  manager.spawn(tasks("w first"));
  await manager.wait(["w"], 10);
  assert.equal(await manager.send("w", "second"), "started");
  const { reports } = await manager.wait(["w"], 10);
  assert.match(reports[0].text, /reply to: second \| history: first \/ second/);
  assert.match(reports[0].path, /sub-w-[a-z0-9]+-2\.md$/);
  assert.equal((await lines()).filter((line) => line.argv).length, 1);
});

test("an idle-closed worker is revived from its session id", async (t) => {
  const { manager, lines } = await setup(t, { idleMs: 50 });
  manager.spawn(tasks("w first"));
  await manager.wait(["w"], 10);
  await delay(2500);
  assert.equal(manager.get("w").rpc, undefined);
  await manager.send("w", "again");
  const { reports } = await manager.wait(["w"], 10);
  assert.equal(reports[0].state, "done");
  const spawned = (await lines()).filter((line) => line.argv);
  assert.equal(spawned.length, 2);
  const sessionOf = (argv) => argv[argv.indexOf("--session-id") + 1];
  assert.equal(sessionOf(spawned[0].argv), sessionOf(spawned[1].argv));
});

test("stop cancels a running worker, keeps partial text, and stays continuable", async (t) => {
  const { manager } = await setup(t);
  manager.spawn(tasks("s slow:5000 long"));
  await delay(300);
  assert.deepEqual(manager.stop(["s"]), ["s"]);
  const { reports } = await manager.wait(["s"], 10);
  assert.equal(reports[0].state, "cancelled");
  assert.match(reports[0].error, /Stopped by parent/);
  assert.equal(reports[0].text, "partial progress");
  assert.equal(manager.get("s").state, "stopped");
  await manager.send("s", "resume");
  assert.equal((await manager.wait(["s"], 10)).reports[0].state, "done");
});

test("a failed clear_queue cannot replay a cancelled steer on the next send", async (t) => {
  const { manager } = await setup(t);
  const [worker] = manager.spawn(tasks("w slow:5000 rejectclear original"));
  const rpc = worker.rpc;
  await rpc.request({ type: "get_state" });
  assert.equal(await manager.send("w", "discard"), "steered");
  manager.stop(["w"]);
  const { reports: [cancelled] } = await manager.wait(["w"], 5);
  assert.equal(cancelled.state, "cancelled");
  assert.equal(rpc.alive, false);
  await manager.send("w", "resume");
  const { reports: [done] } = await manager.wait(["w"], 5);
  assert.equal(done.state, "done");
  assert.doesNotMatch(done.text, /discard/);
});

test("stop during startup prevents the run instead of acknowledging a no-op abort", async (t) => {
  const { manager, lines } = await setup(t);
  manager.spawn(tasks("s preflight:400 slow:3000 work"));
  await delay(100);
  manager.stop(["s"]);
  const { reports } = await manager.wait(["s"], 10);
  assert.equal(reports[0].state, "cancelled");
  // Wait past the point where the fake would have finished the run.
  await delay(800);
  const events = await lines();
  // Closing a process sends its own abort, without an id; the manager requests none.
  assert.ok(!events.some((line) => line.command?.type === "abort" && line.command.id), "no abort is requested before agent_start");
  assert.ok(events.some((line) => line.command?.type === "abort" && !line.command.id), "close aborts ahead of stdin EOF");
  assert.equal(manager.get("s").rpc, undefined);
});

test("send while a stop is in progress runs next instead of steering the aborted run", async (t) => {
  const { manager } = await setup(t);
  manager.spawn(tasks("s slow:5000 long"));
  await delay(300);
  manager.stop(["s"]);
  assert.equal(await manager.send("s", "after stop"), "queued");
  const all = await collect(manager, 2);
  assert.deepEqual(all.map((r) => r.state), ["cancelled", "done"]);
  assert.match(all[1].text, /reply to: after stop/);
});

test("an abort that loses the race with settlement never cancels the next run", async (t) => {
  const { manager } = await setup(t);
  manager.spawn(tasks("s slow:400 slowclear first"));
  await delay(300);
  const worker = manager.get("s");
  // Stop right before the run settles on its own; a follow-up is already queued.
  manager.stop(["s"]);
  // Long enough that a stale abort (sent when clear_queue replies) would hit it.
  await manager.send("s", "slow:1500 next run");
  const all = await collect(manager, 2);
  assert.equal(all.length, 2);
  assert.equal(all[1].state, "done", `second run: ${all[1].state} ${all[1].error ?? ""}`);
  assert.match(all[1].text, /reply to: slow:1500 next run/);
  assert.equal(worker.state, "idle");
});

test("send during startup queues instead of starting a parallel prompt", async (t) => {
  const { manager, lines } = await setup(t);
  manager.spawn(tasks("s preflight:400 first"));
  await delay(50);
  assert.equal(await manager.send("s", "second"), "queued");
  const all = await collect(manager, 2);
  assert.deepEqual(all.map((r) => r.state), ["done", "done"]);
  assert.match(all[1].text, /reply to: second/);
  const prompts = (await lines()).filter((line) => line.command?.type === "prompt");
  assert.ok(prompts.every((line) => !line.command.streamingBehavior), "no steer prompt during startup");
});

test("an active send stays behind an earlier startup send instead of steering past it", async (t) => {
  const { manager, lines } = await setup(t);
  const [worker] = manager.spawn(tasks("w hold slow:300 original"));
  assert.equal(await manager.send("w", "A"), "queued");
  await worker.rpc.request({ type: "fake_resume" });
  await worker.rpc.request({ type: "get_state" });
  assert.equal(worker.run.phase.kind, "active");
  assert.equal(await manager.send("w", "B"), "queued");
  const { reports } = await manager.wait(["w"], 5, undefined, true);
  assert.deepEqual(reports.map((report) => report.state), ["done", "done"]);
  const prompts = (await lines()).filter((line) => line.command?.type === "prompt").map((line) => line.command);
  assert.deepEqual(prompts.map((prompt) => prompt.message), ["hold slow:300 original", "A\n\nB"]);
  assert.ok(prompts.every((prompt) => !prompt.streamingBehavior));
});

test("stop cancels a run started by a steer that was in flight at settlement", async (t) => {
  const { manager } = await setup(t);
  const worker = await buffered(manager);
  const sending = manager.send("w", "hold slow:5000 followup");
  await manager.wait(["w"], 10);
  await worker.rpc.request({ type: "fake_resume" });
  assert.equal(await sending, "started");
  assert.deepEqual(manager.stop(["w"]), ["w"]);
  const { reports } = await manager.wait(["w"], 10);
  assert.equal(reports[0]?.state, "cancelled", `${reports[0]?.state} ${reports[0]?.text ?? ""}`);
});

test("stop closes a crossing steer in preflight before or after local settlement", async (t) => {
  for (const before of [true, false]) {
    await t.test(before ? "settlement buffered" : "settlement processed", async (t) => {
      const { manager, lines } = await setup(t, { maxRunning: 1 });
      const worker = await buffered(manager, "b quick");
      const rpc = worker.rpc;
      const sending = manager.send("w", "preflight:5000 cancelled work");
      if (!before) {
        const { reports: [first] } = await manager.wait(["w"], 5);
        assert.equal(first.state, "done");
      }
      assert.equal(await manager.send("w", "drop this too"), "queued");
      assert.deepEqual(manager.stop(["w"]), ["w"]);
      assert.equal(rpc.alive, false, "close started synchronously, before abort or preflight replies");
      await assert.rejects(sending, /Send cancelled: Stopped by parent/);
      const { reports, pending } = await manager.wait([], 5, undefined, true);
      assert.deepEqual(pending, []);
      assert.deepEqual(reports.map((r) => r.state), before ? ["cancelled", "done"] : ["done"]);
      assert.equal(worker.runs, 1);
      assert.equal(worker.pendingPrompt, "");
      assert.equal(manager.running, 0);
      assert.equal((await rpc.exited).code, 0, "the worker exited on EOF without escalation");
      const events = await lines();
      assert.ok(events.some((row) => row.command?.message === "preflight:5000 cancelled work"));
      assert.ok(events.some((row) => row.command?.type === "abort" && !row.command.id), "close sends abort before EOF");
      assert.deepEqual(events.filter((row) => row.started).map((row) => row.started), ["buffered first", "quick"]);
      assert.equal(await manager.send("w", "resume"), "started");
      const { reports: [resumed] } = await manager.wait(["w"], 5);
      assert.match(resumed.text, /^reply to: resume /);
    });
  }
});

test("stopping a queued continuation keeps the idle shutdown of its process", async (t) => {
  const { manager } = await setup(t, { maxRunning: 1, idleMs: 300 });
  manager.spawn(tasks("a first"));
  await manager.wait(["a"], 10);
  manager.spawn(tasks("b slow:2000 busy"));
  await delay(100);
  assert.equal(await manager.send("a", "continue"), "queued");
  manager.stop(["a"]);
  assert.ok(manager.get("a").rpc, "idle process still present right after stop");
  await delay(2500);
  assert.equal(manager.get("a").rpc, undefined, "idle process closed after idleMs");
});

test("a continuation queued at settlement still counts toward maxIdle and revives in FIFO order", async (t) => {
  const { manager, lines } = await setup(t, { maxRunning: 1, maxIdle: 0 });
  const [worker, sibling] = manager.spawn(tasks("w hold first", "sibling hold second"));
  const original = worker.rpc;
  assert.equal(await manager.send("w", "third"), "queued");
  await original.request({ type: "fake_resume" });
  await manager.wait(["w"], 5);
  assert.equal(worker.state, "queued");
  assert.equal(worker.rpc, undefined);
  assert.equal(original.alive, false);
  await sibling.rpc.request({ type: "fake_resume" });
  const { reports, pending } = await manager.wait([], 5, undefined, true);
  assert.deepEqual(pending, []);
  assert.deepEqual(reports.map((report) => report.name), ["sibling", "w"]);
  const events = await lines();
  assert.deepEqual(events.filter((line) => line.started).map((line) => line.started), ["first", "second", "third"]);
  assert.equal(events.filter((line) => line.argv?.includes(worker.sessionId)).length, 2);
});

test("an idle worker queued behind a busy sibling remains subject to eviction and expiry", async (t) => {
  for (const limit of ["maxIdle", "idleMs"]) {
    await t.test(limit, { timeout: 8000 }, async (t) => {
      const { manager } = await setup(t, { maxRunning: 1, maxIdle: 1, idleMs: limit === "idleMs" ? 200 : 60_000 });
      const [worker] = manager.spawn(tasks("w first"));
      await manager.wait(["w"], 5);
      const rpc = worker.rpc;
      const [second, blocker] = manager.spawn(tasks("second hold next", "blocker hold gate"));
      assert.equal(await manager.send("w", "continue"), "queued");
      if (limit === "maxIdle") {
        await second.rpc.request({ type: "fake_resume" });
        await manager.wait(["second"], 5);
        assert.ok(second.rpc?.alive, "the newest idle process stays warm");
        assert.equal(blocker.state, "running");
      }
      await rpc.exited;
      assert.equal(worker.state, "queued");
      assert.equal(worker.rpc, undefined);
      assert.equal(worker.pendingPrompt, "continue");
    });
  }
});

test("wait all returns only when every target finished", async (t) => {
  const { manager } = await setup(t);
  manager.spawn(tasks("fast quick", "slow slow:800 long"));
  const started = Date.now();
  const { reports, pending } = await manager.wait(["fast", "slow"], 10, undefined, true);
  assert.deepEqual(reports.map((r) => r.name).sort(), ["fast", "slow"]);
  assert.deepEqual(pending, []);
  assert.ok(Date.now() - started >= 600);
  // Without all, the first report returns at once.
  manager.spawn(tasks("f2 quick", "s2 slow:800 long"));
  const first = await manager.wait(["f2", "s2"], 10);
  assert.deepEqual(first.reports.map((r) => r.name), ["f2"]);
  assert.deepEqual(first.pending, ["s2"]);
  // At the deadline it returns what finished, with the rest pending.
  manager.spawn(tasks("x slow:3000 long"));
  const timed = await manager.wait(["s2", "x"], 1.5, undefined, true);
  assert.deepEqual(timed.reports.map((r) => r.name), ["s2"]);
  assert.deepEqual(timed.pending, ["x"]);
});

test("isReady holds completed reports for their batch, releases failed reports immediately, and separates sends", async (t) => {
  const { manager } = await setup(t);
  manager.spawn(tasks("a quick", "b slow:800 long", "f fail now"));
  manager.spawn(tasks("c quick"));
  const deadline = Date.now() + 5000;
  while (manager.outbox.length < 3 && Date.now() < deadline) await delay(20);
  const a = manager.outbox.find((r) => r.name === "a");
  const f = manager.outbox.find((r) => r.name === "f");
  const c = manager.outbox.find((r) => r.name === "c");
  assert.ok(a && f && c);
  assert.equal(manager.isReady(a), false, "b of the same run still running");
  assert.equal(manager.isReady(f), true, "failed reports deliver immediately without waiting on slower siblings");
  assert.equal(manager.isReady(c), true, "separate run call is its own batch");
  await manager.wait(["b"], 10, undefined, true);
  assert.equal(manager.isReady(a), true);
  // A send to a finished subagent starts a new batch, independent of the old one.
  manager.take();
  await manager.send("a", "slow:600 again");
  // wait consumes the reports it returns.
  const { reports: [again] } = await manager.wait(["a"], 10, undefined, true);
  assert.ok(again);
  assert.notEqual(again.batch, a.batch);
  assert.equal(manager.isReady(again), true);
});

test("a held report stays readable through continuation and ships before its successor", async (t) => {
  const { manager } = await setup(t);
  const [worker, sibling] = manager.spawn(tasks("w first", "sibling hold delayed"));
  await worker.rpc.request({ type: "fake_wait_settled" });
  const first = worker.report;
  const deliver = () => manager.take((report) => manager.isReady(report));
  assert.deepEqual(deliver(), [], "batch held by sibling");
  assert.equal(await manager.send("w", "hold second"), "started");
  assert.equal(worker.state, "running");
  assert.equal(worker.report, first, "show still has the last finished result");
  assert.match(manager.expand("{report:w}"), /reply to: first/);
  await worker.rpc.request({ type: "fake_resume" });
  await worker.rpc.request({ type: "fake_wait_settled" });
  const second = worker.report;
  assert.match(second.text, /^reply to: second/);
  assert.match(manager.expand("{report:w}"), /reply to: second/);
  assert.deepEqual(deliver(), [first, second]);
  await sibling.rpc.request({ type: "fake_resume" });
  await sibling.rpc.request({ type: "fake_wait_settled" });
  assert.deepEqual(deliver().map((report) => report.name), ["sibling"], "no stale report on batch release");
});

test("a steer whose whole run arrives buffered before its response does not create a phantom run", async (t) => {
  const { manager } = await setup(t);
  manager.spawn(tasks("w slow:300 first"));
  await delay(100);
  const worker = manager.get("w");
  // Block the parent's event loop so the child's output piles up in the pipe.
  const block = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  block(500);
  const sending = manager.send("w", "second");
  block(300);
  await sending;
  const all = await collect(manager, 2);
  assert.deepEqual(all.map((r) => r.state), ["done", "done"]);
  await delay(300);
  assert.equal(worker.state, "idle", `state ${worker.state}, runs ${worker.runs}`);
  assert.equal(worker.runs, 2);
  assert.deepEqual(await manager.wait(["w"], 2, undefined, true), { reports: [], pending: [] });
});

test("a steer crossing buffered settlement keeps the sole running slot through preflight", async (t) => {
  const { manager } = await setup(t, { maxRunning: 1, maxIdle: 0 });
  const worker = await buffered(manager, "b quick", "c quick");
  const sending = manager.send("w", "hold precompact second");
  const { reports: [first], pending } = await manager.wait(["w"], 5);
  assert.deepEqual(pending, ["w"]);
  assert.equal(worker.state, "idle");
  assert.equal(manager.running, 1);
  assert.equal(manager.get("b").state, "queued");
  assert.throws(() => manager.spawn(tasks("w replace")), /already in use/);
  await worker.rpc.request({ type: "fake_resume" });
  assert.equal(await sending, "started");
  const { reports } = await manager.wait([], 5, undefined, true);
  assert.deepEqual(reports.map((r) => r.name), ["w", "b", "c"]);
  assert.equal(first.usage.totalTokens, 1500, "preflight compaction did not alter the previous report");
  assert.equal(reports[0].usage.totalTokens, 3000, "compaction belongs to the new run");
  assert.equal(worker.total.tokens, first.tokens + reports[0].tokens);
  assert.equal(manager.running, 0);
});

test("concurrency limit queues extra workers in FIFO order", async (t) => {
  const { manager } = await setup(t, { maxRunning: 1 });
  manager.spawn(tasks("a slow:300 x", "b quick"));
  await delay(100);
  assert.equal(manager.get("a").state, "running");
  assert.equal(manager.get("b").state, "queued");
  assert.deepEqual((await collect(manager, 2)).map((r) => r.name), ["a", "b"]);
});

test("a fresh queued worker that was stopped keeps its task for a later send", async (t) => {
  const { manager } = await setup(t, { maxRunning: 1 });
  manager.spawn(tasks("a slow:300 x", "b original"));
  manager.stop(["b"]);
  await manager.send("b", "extra");
  const { reports } = await manager.wait(["b"], 10, undefined, true);
  assert.match(reports.at(-1).text, /reply to: original\n\nextra/);
});

test("stop validates every name before stopping any", async (t) => {
  const { manager } = await setup(t, { maxRunning: 1 });
  manager.spawn(tasks("a slow:300 x", "b queued"));
  assert.throws(() => manager.stop(["b", "nope"]), /No subagent named "nope"/);
  assert.equal(manager.get("b").state, "queued");
});

test("finished names can be reused; busy names cannot", async (t) => {
  const { manager } = await setup(t);
  manager.spawn(tasks("w slow:400 first"));
  assert.throws(() => manager.spawn(tasks("w again")), /already in use/);
  await manager.wait(["w"], 10);
  const old = manager.get("w");
  const [fresh] = manager.spawn(tasks("w again"));
  assert.notEqual(fresh, old);
  assert.notEqual(fresh.sessionId, old.sessionId);
  assert.equal(old.rpc, undefined);
  const { reports } = await manager.wait(["w"], 10);
  assert.match(reports[0].text, /reply to: again \| history: again \|/);
});

test("a name reused within the same millisecond gets a session of its own", async (t) => {
  const { manager } = await setup(t, { maxRunning: 1 });
  const now = Date.now();
  const clock = t.mock.method(Date, "now", () => now);
  manager.spawn(tasks("a slow:300 x", "b one"));
  const first = manager.get("b").sessionId;
  manager.stop(["b"]);
  const [again] = manager.spawn(tasks("b two"));
  clock.mock.restore();
  assert.notEqual(again.sessionId, first);
});

test("a named wait ignores reports of a replaced same-name worker", async (t) => {
  const { manager } = await setup(t);
  manager.spawn(tasks("w first"));
  // Finish without consuming the report, as when the parent is busy.
  const deadline = Date.now() + 5000;
  while (!manager.outbox.length && Date.now() < deadline) await delay(20);
  manager.spawn(tasks("w slow:400 second"));
  const { reports } = await manager.wait(["w"], 10);
  assert.equal(reports.length, 1);
  assert.match(reports[0].text, /reply to: slow:400 second/);
  assert.equal(manager.outbox.length, 1, "old report stays for automatic delivery");
  assert.equal(manager.outbox[0].replaced, true, "marked, so it does not read as the new worker's");
});

test("reusing the name of a stopped worker drops its undelivered cancellation", async (t) => {
  const { manager } = await setup(t);
  manager.spawn(tasks("w slow:5000 long"));
  await delay(300);
  manager.stop(["w"]);
  const deadline = Date.now() + 5000;
  while (!manager.outbox.length && Date.now() < deadline) await delay(20);
  assert.equal(manager.outbox[0]?.state, "cancelled");
  manager.spawn(tasks("w again"));
  assert.deepEqual(manager.outbox, [], "it would read as the new worker being cancelled");
  const { reports: [report] } = await manager.wait(["w"], 10);
  assert.equal(report.state, "done");
  assert.equal(report.replaced, undefined);
});

test("send stops waiting for a slow steer reply on abort and still tracks the run", async (t) => {
  const { manager } = await setup(t);
  const worker = await buffered(manager);
  const controller = new AbortController();
  const sending = manager.send("w", "hold later", controller.signal);
  await manager.wait(["w"], 5);
  const started = Date.now();
  controller.abort();
  assert.equal(await sending, "pending");
  assert.ok(Date.now() - started < 500);
  await worker.rpc.request({ type: "fake_resume" });
  const { reports } = await manager.wait(["w"], 10, undefined, true);
  assert.match(reports[0]?.text ?? "", /reply to: later/);
});

test("a send while a steer reply is outstanding runs after it instead of colliding", async (t) => {
  const { manager } = await setup(t, { steerReplyMs: 50 });
  const worker = await buffered(manager);
  assert.equal(await manager.send("w", "hold steered"), "pending");
  await manager.wait(["w"], 5);
  assert.equal(await manager.send("w", "afterwards"), "queued");
  await worker.rpc.request({ type: "fake_resume" });
  const all = await collect(manager, 2);
  assert.deepEqual(all.map((r) => r.state), ["done", "done"]);
  assert.match(all[0].text, /reply to: steered/);
  assert.match(all[1].text, /reply to: afterwards/);
});

test("an unanswered steer closes the child so a stopped run cannot start unseen", async (t) => {
  const { manager } = await setup(t, { steerReplyMs: 25, runTimeoutMs: 400 });
  const worker = await buffered(manager);
  const rpc = worker.rpc;
  assert.equal(await manager.send("w", "hold late"), "pending");
  await manager.wait(["w"], 5);
  assert.deepEqual(manager.stop(["w"]), ["w"]);
  assert.equal(rpc.alive, false);
  assert.deepEqual(await manager.wait(["w"], 5, undefined, true), { reports: [], pending: [] });
  assert.equal(worker.rpc, undefined);
  assert.equal(worker.runs, 1);
});

test("a pending delivery failure is reported separately and frees the queue without another run or usage", async (t) => {
  for (const [message, cause] of [["reject later", /compaction is in progress/], ["consume later", /did not reach/], ["no reply", /timed out/]]) {
    await t.test(message, async (t) => {
      const { manager, reports: published, dir } = await setup(t, { maxRunning: 1, steerReplyMs: 20, runTimeoutMs: 1000 });
      const worker = await buffered(manager, "b quick");
      const rpc = worker.rpc;
      assert.equal(await manager.send("w", `hold ${message}`), "pending");
      const { reports: [original] } = await manager.wait(["w"], 5);
      assert.equal(original.state, "done");
      assert.equal(manager.get("b").state, "queued");
      const waiting = manager.wait(["w"], 5, undefined, true);
      if (message !== "no reply") await rpc.request({ type: "fake_resume" });
      const { reports, pending } = await waiting;
      assert.deepEqual(pending, []);
      assert.equal(reports.length, 1);
      const [notice] = reports;
      assert.equal(notice.name, "w");
      assert.equal(notice.state, "failed");
      assert.match(notice.error, /Pending message delivery failed \(not a run result\)/);
      assert.match(notice.error, cause);
      assert.equal(notice.usage, undefined);
      assert.equal(notice.tokens, 0);
      assert.equal(notice.cost, 0);
      assert.equal(notice.path, undefined);
      assert.equal(manager.isReady(notice), true);
      assert.equal(worker.state, "idle");
      assert.equal(worker.report, original);
      assert.equal(worker.runs, 1);
      assert.equal(worker.total.tokens, original.tokens);
      assert.equal(rpc.alive, message !== "no reply");
      assert.equal((await readdir(dir)).filter((file) => file.startsWith(worker.sessionId)).length, 1);
      const { reports: [second] } = await manager.wait(["b"], 5, undefined, true);
      assert.equal(second.state, "done");
      assert.deepEqual(published, [original, notice, second]);
      assert.equal(manager.running, 0);
    });
  }
});

test("a failed pending steer bills preflight compaction without publishing a second run", async (t) => {
  const { manager, reports: published } = await setup(t);
  const worker = await buffered(manager);
  assert.equal(await manager.send("w", "hold precompact reject", AbortSignal.abort()), "pending");
  const { reports: [first] } = await manager.wait(["w"], 5);
  await worker.rpc.request({ type: "fake_resume" });
  const { reports: [notice] } = await manager.wait(["w"], 5, undefined, true);
  assert.equal(worker.runs, 1);
  assert.equal(worker.report, first);
  assert.equal(first.usage.totalTokens, 1500);
  assert.match(notice.error, /Pending message delivery failed/);
  assert.deepEqual(published, [first, notice]);
  assert.equal(worker.total.cost, 0.02);
  assert.equal(published.reduce((sum, record) => sum + (record.usage?.cost.total ?? 0), 0), worker.total.cost);
  assert.equal(notice.model, "fake-model");
  assert.equal(notice.tokens, 18);
  assert.equal(notice.usage.totalTokens, 1500);
});

for (const state of ["failed", "cancelled"]) {
  test(`a ${state} steer without a notice bills preflight once and leaves the outbox empty`, async (t) => {
    const { manager } = await setup(t);
    const worker = await buffered(manager);
    const charges = [];
    manager.setHooks({ changed() {}, report(record) { charges.push(record); }, usage(record) { charges.push(record); } });
    const cancelled = state === "cancelled";
    const rejected = assert.rejects(manager.send("w", "hold precompact reject"), cancelled ? /Send cancelled/ : /compaction is in progress/);
    const { reports: [first] } = await manager.wait(["w"], 5);
    if (cancelled) {
      manager.event(worker, worker.rpc, { type: "compaction_end", result: { usage: first.usage } });
      manager.stop(["w"]);
    } else await worker.rpc.request({ type: "fake_resume" });
    await rejected;
    assert.deepEqual(manager.outbox, []);
    assert.equal(worker.report, first);
    assert.equal(worker.runs, 1);
    assert.deepEqual(charges, [first, { name: "w", state, provider: "fake", model: "fake-model", usage: first.usage }]);
    assert.equal(worker.total.cost, first.cost + charges[1].usage.cost.total);
  });
}

test("stop drains a crossing steer's buffered compaction charges without starting a run", async (t) => {
  const { manager } = await setup(t);
  const worker = await buffered(manager);
  const rpc = worker.rpc;
  const charges = [];
  manager.setHooks({ changed() {}, report(record) { charges.push(record); }, usage(record) { charges.push(record); } });
  const rejected = assert.rejects(manager.send("w", "hold precompact reject"), /Send cancelled/);
  const { reports: [first] } = await manager.wait(["w"], 5);
  rpc.child.stdout.pause();
  const resume = rpc.request({ type: "fake_resume" });
  manager.stop(["w"]);
  rpc.child.stdout.resume();
  await Promise.all([resume, rejected, rpc.exited]);
  assert.deepEqual(manager.outbox, []);
  assert.equal(worker.report, first);
  assert.equal(worker.runs, 1);
  assert.equal(worker.total.cost, 0.02);
  assert.deepEqual(charges, [first, { name: "w", state: "cancelled", provider: "fake", model: "fake-model", usage: first.usage }]);
});

test("an extension turn queueing a steer after preflight leaves no charges behind", async (t) => {
  const { manager } = await setup(t);
  const worker = await buffered(manager);
  const charges = [];
  manager.setHooks({ changed() {}, report(record) { charges.push(record); }, usage(record) { charges.push(record); } });
  const sent = manager.send("w", "hold precompact queued-by-extension");
  await manager.wait(["w"], 5);
  await worker.rpc.request({ type: "fake_resume" });
  assert.equal(await sent, "steered");
  assert.equal(worker.total.cost, 0.03);
  assert.equal(charges.length, 2);
  assert.deepEqual(charges[1].byModel.map(({ model, usage }) => [model, usage.cost.total]), [["extra", 0.01], ["fake-model", 0.01]]);
  assert.deepEqual(manager.outbox, []);
  assert.equal(worker.runs, 1);
});

test("a steer refused with an error response keeps the worker and its run", async (t) => {
  const { manager } = await setup(t);
  manager.spawn(tasks("w slow:600 first"));
  await delay(200);
  const rpc = manager.get("w").rpc;
  await assert.rejects(manager.send("w", "reject now"), /compaction is in progress/);
  assert.equal(manager.get("w").rpc, rpc);
  const { reports } = await manager.wait(["w"], 10, undefined, true);
  assert.equal(reports[0].state, "done");
  assert.equal(manager.get("w").state, "idle");
});

test("a queued continuation drops the previous run's finish time", async (t) => {
  const { manager } = await setup(t, { maxRunning: 1 });
  manager.spawn(tasks("w first"));
  await manager.wait(["w"], 10);
  assert.ok(manager.get("w").finishedAt);
  manager.spawn(tasks("busy slow:2000 x"));
  await delay(100);
  assert.equal(await manager.send("w", "again"), "queued");
  manager.stop(["w"]);
  assert.equal(manager.get("w").state, "stopped");
  assert.equal(manager.get("w").finishedAt, undefined);
});

test("stopping a queued worker ends a wait for it immediately", async (t) => {
  const { manager } = await setup(t, { maxRunning: 1 });
  manager.spawn(tasks("a slow:3000 x", "b queued"));
  const waiting = manager.wait(["b"], 10);
  await delay(50);
  manager.stop(["b"]);
  const started = Date.now();
  assert.deepEqual(await waiting, { reports: [], pending: [] });
  assert.ok(Date.now() - started < 500);
});

test("provider errors, crashes with stderr, timeouts and headless dialogs", async (t) => {
  const { manager, lines } = await setup(t, { runTimeoutMs: 1500 });
  manager.spawn(tasks("f fail now", "c crash now", "d dialog now", "t slow:20000 hang"));
  const byName = Object.fromEntries((await collect(manager, 4)).map((report) => [report.name, report]));
  assert.equal(byName.f.state, "failed");
  assert.match(byName.f.error, /boom/);
  assert.equal(byName.c.state, "failed");
  assert.match(byName.c.error, /exited \(3\): fatal: worker crashed/);
  assert.equal(byName.d.state, "done");
  assert.ok((await lines()).some((line) => line.command?.type === "extension_ui_response" && line.command.cancelled === true));
  assert.equal(byName.t.state, "failed");
  assert.match(byName.t.error, /Timed out/);
});

test("a crashed worker's surviving descendants are killed", async (t) => {
  const { manager, lines } = await setup(t);
  manager.spawn(tasks("o orphan now"));
  const { reports } = await manager.wait(["o"], 10);
  assert.equal(reports[0].state, "failed");
  const { orphan } = (await lines()).find((line) => line.orphan);
  const deadline = Date.now() + 5000;
  while (alive(orphan) && Date.now() < deadline) await delay(100);
  assert.equal(alive(orphan), false, "descendant that ignores SIGTERM is killed");
});

test("dispose ends waits and terminates processes that ignore stdin EOF", async (t) => {
  const { manager, lines } = await setup(t);
  assert.deepEqual(await manager.wait([], 5), { reports: [], pending: [] });
  manager.spawn(tasks("s ignoreterm slow:20000 x"));
  await delay(400);
  const waiting = manager.wait([], 30);
  const started = Date.now();
  await manager.dispose();
  await waiting;
  assert.ok(Date.now() - started < 5000);
  const [{ pid }] = (await lines()).filter((line) => line.argv);
  assert.equal(alive(pid), false);
  assert.throws(() => manager.get("nope"), /No subagent/);
  await assert.rejects(manager.send("s", "x"), /shut down/);
});

test("dispose waits for a process that was already detached and is still closing", async (t) => {
  const { manager, lines } = await setup(t);
  manager.spawn(tasks("s ignoreterm first"));
  await manager.wait(["s"], 10);
  const [{ pid }] = (await lines()).filter((line) => line.argv);
  // Frees the idle process: no worker holds it any more, and it ignores EOF and SIGTERM.
  manager.stop(["s"]);
  assert.equal(manager.get("s").rpc, undefined);
  assert.equal(alive(pid), true);
  await manager.dispose();
  assert.equal(alive(pid), false);
});

test("closing a process leaves no timer that keeps a one-shot parent alive", () => {
  const rpcModule = new URL("../extensions/subagents/rpc.ts", import.meta.url).href;
  const script = `
    import { RpcProcess } from ${JSON.stringify(rpcModule)};
    const rpc = new RpcProcess([], { cwd: process.cwd(), env: process.env, invocation: { command: process.execPath, prefix: [${JSON.stringify(fake)}] }, graceMs: 5000 }, () => {});
    await rpc.request({ type: "get_state" });
    await rpc.close();
  `;
  const started = Date.now();
  const result = spawnSync(process.execPath, ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--experimental-strip-types", "--input-type=module", "-e", script], { encoding: "utf8", timeout: 15_000 });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(Date.now() - started < 3000, `exited after ${Date.now() - started} ms`);
});

test("RpcProcess.request rejects immediately when stdin is no longer writable", async (t) => {
  const { manager } = await setup(t);
  manager.spawn(tasks("w first"));
  await manager.wait(["w"], 10);
  const rpc = manager.get("w").rpc;
  // End stdin directly while alive flag has not yet flipped via close().
  rpc.child.stdin.end();
  await delay(20);
  const started = Date.now();
  await assert.rejects(rpc.request({ type: "get_state" }, 30_000), /not running/);
  assert.ok(Date.now() - started < 200);
});

test("pruning releases disposed owners and ignores stale PID markers", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "subagents-live-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, "leased");
  const manager = new SubagentManager({ dir, env: process.env, promptExtension: "/p.ts", invocation: { command: process.execPath, prefix: [fake] }, hooks: { changed() {}, report() {} } });
  t.after(() => manager.dispose());
  manager.spawn(tasks("w first"));
  const { reports: [report] } = await manager.wait([], 5);
  await pruneSubagentDirs(root, "other", { maxSessions: 1 });
  assert.equal(await readFile(report.path, "utf8"), report.text);
  await manager.dispose();
  await writeFile(join(dir, ".active-2147483647-orphan"), "");
  await pruneSubagentDirs(root, "other", { maxSessions: 1 });
  assert.deepEqual(await readdir(root), []);
});

test("pruneSubagentDirs drops expired and excess sibling session dirs while keeping current and files", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "subagents-prune-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const now = Date.now();
  const oldTime = new Date(now - 10 * 24 * 60 * 60_000);
  const recentTime = new Date(now - 60_000);
  const makeSession = async (name, time) => {
    const dir = join(root, name);
    await mkdir(dir);
    await writeFile(join(dir, "report.md"), "x");
    await utimes(join(dir, "report.md"), time, time);
    await utimes(dir, time, time);
  };
  await makeSession("current", oldTime);
  await makeSession("expired", oldTime);
  await makeSession("recent-1", new Date(now - 300_000));
  await makeSession("recent-2", new Date(now - 200_000));
  await makeSession("recent-3", recentTime);
  await writeFile(join(root, "keep-file.txt"), "ok");

  await pruneSubagentDirs(root, "current", { maxAgeMs: 7 * 24 * 60 * 60_000, maxSessions: 3, now });
  const remaining = (await readdir(root)).sort();
  // Keeps current (even if old), non-dir files, and 2 newest non-expired siblings (maxSessions - 1).
  assert.deepEqual(remaining, ["current", "keep-file.txt", "recent-2", "recent-3"]);
});
