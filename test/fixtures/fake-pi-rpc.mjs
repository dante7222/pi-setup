#!/usr/bin/env node
// Minimal stand-in for `pi --mode rpc`, modelled on Pi 1.10.0 semantics:
// - `prompt` replies after preflight; `prompt` with streamingBehavior queues while
//   running and starts a run while idle; a bare prompt while running fails.
// - `abort` is a no-op before agent_start and otherwise replies after settlement.
// Prompt text drives behaviour:
//   "slow:<ms> ..."      run for <ms> before replying
//   "preflight:<ms> ..." delay before agent_start (abort-during-startup window)
//   "buffered ..."       hold settlement until next prompt; fake_wait_settled waits for the buffer
//   "hold ..."           pause prompt processing until fake_resume (optional "precompact" before acceptance)
//   "on-eof ..."         deliver a queued or started reply during asynchronous shutdown
//   "exit-after ..."     settle, then acknowledge the prompt and exit
//   "fail ..."           reply with a provider error
//   "dialog ..."         send a confirm dialog first and wait for its cancellation
//   "crash ..."          exit with code 3 mid-run, after writing to stderr
//   "ignoreterm ..."     ignore SIGTERM (cleanup escalation)
//   "reject ..."         refuse the prompt with an error response
//   "refuseonce ..."     refuse the prompt the first time it is seen in FAKE_PI_LOG, also across processes
//   "...consume..."      report the prompt as handled by an extension, without a run
//   "slowsteer:<ms>"     delay steering before queueing (async input-handler race)
//   "...rejectsteer..."  reject the steering request without queueing it
//   "...rejectclear..."  reject clear_queue without clearing it
//   "...slowclear..."    delay the clear_queue reply by 600ms (abort/settle race)
//   "orphan ..."         spawn a same-group child ignoring SIGTERM, then exit 1
//   "edit:<path>"        an edit tool call on <path> at run start (any number of them)
//   "editfail:<path>"    an edit tool call on <path> that fails
// Replies echo the prompt, steering, history and argv for assertions.
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";

const log = process.env.FAKE_PI_LOG;
const record = (value) => { if (log) appendFileSync(log, `${JSON.stringify({ pid: process.pid, ...value })}\n`); };
const out = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
record({ argv: process.argv.slice(2), env: { PI_SUBAGENT: process.env.PI_SUBAGENT, PI_SESSION_ID: process.env.PI_SESSION_ID, PI_OFFLINE: process.env.PI_OFFLINE, prompt: process.env.PI_SUBAGENT_PROMPT?.slice(0, 40) } });

let running = false;
let steering = [];
let abortRun;
let settled = Promise.resolve();
let bufferedSettlement;
let resumePrompt;
let replyOnEof;
let dialogResolve;
let lastPrompt = "";
const history = [];
// Test synchronization commands may arrive alongside the manager's startup
// probe. They are barriers for the first prompt, not for the probe itself.
const firstPrompt = Promise.withResolvers();
const session = process.argv.includes("--session-id") && join(
  process.argv[process.argv.indexOf("--session-dir") + 1], `fake_${process.argv[process.argv.indexOf("--session-id") + 1]}.jsonl`,
);

const users = session && existsSync(session) ? JSON.parse(readFileSync(session, "utf8")) : [];
const usage = { input: 10, output: 5, cacheRead: 900, cacheWrite: 3, totalTokens: 1500, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 } };
const assistant = (text, stopReason = "stop", errorMessage) => ({ role: "assistant", provider: "fake", model: "fake-model", content: text ? [{ type: "text", text }] : [], stopReason, usage, ...(errorMessage ? { errorMessage } : {}) });
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function run(message) {
  lastPrompt = message;
  running = true;
  let finished;
  settled = new Promise((resolve) => { finished = resolve; });
  history.push(message);
  record({ started: message });
  users.push(message);
  if (session) writeFileSync(session, JSON.stringify(users));
  if (message.startsWith("ignoreterm")) process.on("SIGTERM", () => record({ ignored: "SIGTERM" }));
  out({ type: "agent_start" });
  out({ type: "message_end", message: { role: "user", content: message } });
  let aborted = false;
  const abort = new Promise((resolve) => { abortRun = () => { aborted = true; resolve(); }; });
  if (message.startsWith("dialog")) {
    out({ type: "extension_ui_request", id: "d1", method: "confirm", title: "Allow?", message: "x" });
    out({ type: "extension_ui_request", id: "s1", method: "setStatus", statusKey: "k", statusText: "v" });
    await new Promise((resolve) => { dialogResolve = resolve; });
  }
  if (message.startsWith("crash")) { process.stderr.write("fatal: worker crashed\n"); process.exit(3); }
  if (message.startsWith("orphan")) {
    const child = spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"], { stdio: "ignore" });
    record({ orphan: child.pid });
    await delay(200);
    process.exit(1);
  }
  const slow = /slow:(\d+)/.exec(message);
  for (const [, kind, path] of message.matchAll(/\b(edit|editfail):(\S+)/g)) {
    const toolCallId = `e${Math.random().toString(36).slice(2)}`;
    out({ type: "tool_execution_start", toolName: "edit", toolCallId, args: { path, edits: [] } });
    out({ type: "tool_execution_end", toolName: "edit", toolCallId, isError: kind === "editfail" });
  }
  out({ type: "tool_execution_start", toolName: "bash", toolCallId: "t1", args: {} });
  if (message.includes("paralleltools")) {
    out({ type: "tool_execution_start", toolName: "read", toolCallId: "t2", args: { path: "a.ts" } });
    await delay(100);
    out({ type: "tool_execution_end", toolName: "read", toolCallId: "t2", isError: false });
  }
  if (message.includes("compact")) {
    out({ type: "compaction_start", reason: "threshold" });
    await delay(100);
    out({ type: "compaction_end", reason: "threshold", result: { estimatedTokensAfter: 500, usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 120, cost: { input: 0.01, output: 0.01, cacheRead: 0, cacheWrite: 0, total: 0.02 } } }, aborted: false, willRetry: false });
  }
  // A partial answer before the slow part, so aborted runs have text to keep.
  if (slow) out({ type: "message_end", message: { ...assistant("partial progress", "toolUse"), content: [{ type: "text", text: "partial progress" }, { type: "toolCall", id: "t1" }] } });
  await Promise.race([delay(slow ? Number(slow[1]) : 20), abort]);
  out({ type: "tool_execution_end", toolName: "bash", toolCallId: "t1", isError: false });
  // Steering queued during the run is answered in the same run.
  while (!aborted && steering.length) { history.push(...steering); steering.splice(0); }
  let reply;
  if (aborted) reply = assistant("", "aborted", "Operation aborted");
  else if (message.startsWith("fail")) reply = assistant("", "error", "boom");
  else reply = assistant(`reply to: ${message} | history: ${history.join(" / ")} | argv: ${process.argv.slice(2).join(" ")}`);
  out({ type: "message_end", message: reply });
  out({ type: "agent_end", messages: [reply], willRetry: false });
  running = false;
  abortRun = undefined;
  const settlement = { type: "agent_settled", aborted };
  if (message.startsWith("buffered ")) bufferedSettlement = settlement;
  else out(settlement);
  finished();
}

let preflighting = false;
async function prompt(command, reply) {
  if (bufferedSettlement) {
    out(bufferedSettlement);
    bufferedSettlement = undefined;
  }
  if (command.message === "synthetic events") {
    reply({ disposition: "started" }); // The manager test supplies the run events.
    return;
  }
  if (command.message.startsWith("on-eof ")) {
    const disposition = command.message.slice("on-eof ".length);
    if (disposition === "queued") steering.push(command.message);
    replyOnEof = async () => {
      reply({ disposition });
      if (disposition === "started") await run(command.message);
    };
    return;
  }
  if (command.message.startsWith("exit-after ")) {
    await run(command.message);
    reply({ disposition: "started" });
    process.stdin.unref();
    return;
  }
  if (command.message.startsWith("hold ")) {
    preflighting = true;
    await new Promise((resolve) => { resumePrompt = resolve; });
    preflighting = false;
    command.message = command.message.slice("hold ".length);
    if (command.message.startsWith("precompact ")) {
      out({ type: "compaction_start", reason: "threshold" });
      const queued = command.message === "precompact queued-by-extension";
      if (queued) out({ type: "entry_appended", entry: { type: "usage", provider: "route", model: "extra", usage } });
      out({ type: "compaction_end", reason: "threshold", result: { usage, estimatedTokensAfter: 500 } });
      if (queued) { reply({ disposition: "queued" }); return; }
      command.message = command.message.slice("precompact ".length);
    }
  }
  // Like Pi while compacting: refuse any prompt with an error response.
  if (command.message.startsWith("reject")) { out({ id: command.id, type: "response", command: "prompt", success: false, error: "Cannot submit a prompt while compaction is in progress." }); return; }
  // Like a failed preflight (no network, no credentials): nothing reaches the session.
  if (command.message.startsWith("refuseonce") && log && !readFileSync(log, "utf8").includes('"refused"')) {
    record({ refused: true });
    out({ id: command.id, type: "response", command: "prompt", success: false, error: "Authentication failed." });
    return;
  }
  if (command.message.includes("consume")) { reply({ disposition: "handled" }); return; }
  // Pi is already busy during preflight: a bare prompt is rejected, a steer is queued.
  if (running || preflighting) {
    if (!command.streamingBehavior) { out({ id: command.id, type: "response", command: "prompt", success: false, error: "Agent is already processing." }); return; }
    steering.push(command.message);
    reply({ disposition: "queued" });
    return;
  }
  const preflight = /^preflight:(\d+)/.exec(command.message);
  if (preflight) { preflighting = true; await delay(Number(preflight[1])); preflighting = false; }
  reply({ disposition: "started" });
  void run(command.message);
}

async function steer(command, reply) {
  // Pi awaits input handlers before queueing; later commands can overtake this one.
  const slow = /slowsteer:(\d+)/.exec(lastPrompt);
  if (slow) await delay(Number(slow[1]));
  if (lastPrompt.includes("rejectsteer")) {
    out({ id: command.id, type: "response", command: "steer", success: false, error: "Steering rejected." });
    return;
  }
  steering.push(command.message);
  reply({ disposition: "queued" });
}

const decoder = new StringDecoder("utf8");
let buffer = "";
process.stdin.on("data", (chunk) => {
  buffer += decoder.write(chunk);
  let index;
  while ((index = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    const command = JSON.parse(line);
    record({ command });
    const reply = (data) => {
      record({ replied: command.type });
      out({ id: command.id, type: "response", command: command.type, success: true, ...(data ? { data } : {}) });
    };
    switch (command.type) {
      case "get_session_stats": reply({ userMessages: users.length }); break;
      case "get_fork_messages": reply({ messages: users.map((text, i) => ({ text, entryId: String(i) })) }); break;
      case "get_state":
        if (!session) reply();
        else void firstPrompt.promise.then(() => reply({ messageCount: history.length }));
        break;
      case "fake_wait_settled": void firstPrompt.promise.then(() => settled).then(() => reply()); break;
      case "fake_resume": void firstPrompt.promise.then(() => { resumePrompt(); reply(); }); break;
      case "extension_ui_response": dialogResolve?.(); break;
      case "prompt": void prompt(command, reply); firstPrompt.resolve(); break;
      case "steer": void steer(command, reply); break;
      case "clear_queue": {
        if (lastPrompt.includes("rejectclear")) {
          out({ id: command.id, type: "response", command: "clear_queue", success: false, error: "Queue clearing rejected." });
          break;
        }
        const cleared = { steering, followUp: [] };
        steering = [];
        if (lastPrompt.includes("slowclear")) setTimeout(() => reply(cleared), 600);
        else reply(cleared);
        break;
      }
      case "abort":
        if (!running) { reply(); break; }
        abortRun?.();
        void settled.then(() => reply());
        break;
      default: reply();
    }
  }
});
process.stdin.on("end", async () => {
  if (replyOnEof) {
    await settled;
    await replyOnEof();
  }
  if (!process.listenerCount("SIGTERM")) process.exit(0);
});
