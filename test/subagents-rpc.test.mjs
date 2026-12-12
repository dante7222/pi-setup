import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { SubagentManager } from "../extensions/subagents/manager.ts";
import { RpcProcess } from "../extensions/subagents/rpc.ts";

function startWorker(t, script) {
  const events = [];
  const rpc = new RpcProcess(["--input-type=module", "-e", script], {
    cwd: process.cwd(),
    env: process.env,
    invocation: { command: process.execPath, prefix: [] },
  }, (event) => events.push(event));
  t.after(() => rpc.close());
  return { rpc, events };
}

test("Pi cannot consume a buffered prompt when a startup dialog expires during shutdown grace", { timeout: 15_000 }, async (t) => {
  const home = await mkdtemp(join(tmpdir(), "pi-rpc-dialog-"));
  const extension = join(home, "dialog.ts");
  const marker = join(home, "input-seen");
  // The dialog expires after the 2s probe but within the default 5s EOF grace.
  await writeFile(extension, `import { writeFileSync } from "node:fs";
  export default function (pi) {
    pi.on("session_start", async (_, ctx) => {
      await ctx.ui.confirm("Private title", "Private text", { timeout: 3000 });
    });
    pi.on("input", (event) => {
      writeFileSync(${JSON.stringify(marker)}, event.text);
      return { action: "handled" };
    });
  }`);
  const cli = fileURLToPath(new URL("../node_modules/@earendil-works/pi-coding-agent/dist/cli.js", import.meta.url));
  const manager = new SubagentManager({
    invocation: { command: process.execPath, prefix: [cli, "--no-extensions"] },
    dir: join(home, "sessions"), promptExtension: extension, hooks: { changed() {}, report() {} },
    env: { HOME: home, USERPROFILE: home, TMPDIR: home, PI_CODING_AGENT_DIR: join(home, "agent"), PI_OFFLINE: "1", PI_SCHEDULE_LAUNCHD: "0" },
  });
  t.after(async () => {
    await manager.dispose();
    await rm(home, { recursive: true, force: true });
  });
  const task = "buffered task";
  const [worker] = manager.spawn([{ name: "blocked", role: "worker", task, cwd: home, trusted: false }]);
  const rpc = worker.rpc;
  const { reports } = await manager.wait([], 10);
  assert.equal(reports.length, 1);
  assert.equal(reports[0].state, "failed");
  assert.equal(worker.pendingPrompt, task, "the manager must retain the unaccepted task");
  assert.equal(existsSync(marker), false, "Pi must not process the buffered prompt");
  assert.match(reports[0].error, /startup.*confirm.*dialog.*RPC/);
  const exit = await rpc.exited;
  assert.match(exit.stderr, /startup.*confirm.*dialog.*RPC/);
  assert.doesNotMatch(exit.stderr, /Private/);
  assert.equal(rpc.alive, false);
});

test("RpcProcess ignores late acknowledgements and run events after a startup probe timeout", async (t) => {
  const { rpc, events } = startWorker(t, `
    import { createInterface } from "node:readline";
    process.on("SIGTERM", () => {});
    let prompt;
    for await (const line of createInterface({ input: process.stdin })) {
      const command = JSON.parse(line);
      if (command.type === "prompt") {
        prompt = command.id;
        console.log(JSON.stringify({ type: "extension_ui_request", id: "dialog", method: "editor" }));
      } else if (command.type === "abort") {
        console.error("late reply");
        console.log(JSON.stringify({ type: "response", id: prompt, success: true, data: { disposition: "started" } }));
        console.log(JSON.stringify({ type: "agent_start" }));
      }
    }
  `);
  await assert.rejects(rpc.request({ type: "prompt", message: "test" }, 10_000), /startup.*editor.*dialog.*RPC/);
  assert.deepEqual(events, []);
  assert.match((await rpc.exited).stderr, /late reply[\s\S]*startup.*editor.*dialog.*RPC/);
});

test("RpcProcess cancels dialogs without shortening a responsive worker's slow preflight", async (t) => {
  const { rpc, events } = startWorker(t, `
    import { createInterface } from "node:readline";
    const send = (record) => console.log(JSON.stringify(record));
    let prompt;
    const replies = [];
    for await (const line of createInterface({ input: process.stdin })) {
      const command = JSON.parse(line);
      if (command.type === "prompt") {
        prompt = command.id;
        for (const method of ["select", "notify", "confirm", "setStatus", "editor", "input"]) {
          send({ type: "extension_ui_request", id: method, method });
        }
      } else if (command.type === "extension_ui_response") {
        replies.push(command);
        // Take longer than the startup dialog probe. Only get_state can reply immediately.
        if (command.id === "input") setTimeout(() => send({ type: "response", id: prompt, success: true, data: replies }), 2300);
      } else if (command.type === "get_state") {
        send({ type: "response", id: command.id, success: true, data: {} });
      }
    }
  `);
  const replies = await rpc.request({ type: "prompt", message: "test" }, 5000);
  assert.equal(rpc.alive, true);
  assert.deepEqual(replies, ["select", "confirm", "editor", "input"].map((id) => ({ type: "extension_ui_response", id, cancelled: true })));
  assert.deepEqual(events, []);
});

test("RpcProcess frames a multi-chunk UTF-8 line, CRLF and a final unterminated record", async (t) => {
  const { rpc, events } = startWorker(t, `
    process.stdout.write('not json\\n{"type":"first"}\\r\\n{"type":"large","value":"');
    for (let i = 0; i < 2048; i++) process.stdout.write("x".repeat(4096));
    const tail = Buffer.from('界\\u2028a\\u2029b"}\\r\\n{"type":"tail"}');
    process.stdout.write(tail.subarray(0, 1));
    process.stdout.write(tail.subarray(1));
  `);
  assert.equal((await rpc.exited).code, 0);
  assert.deepEqual(events.map((event) => event.type), ["first", "large", "tail"]);
  assert.equal(events[1].value.length, 8 * 1024 * 1024 + 5);
  assert.ok(events[1].value.endsWith("界\u2028a\u2029b"));
});

test("RpcProcess releases both pipes when a detached descendant outlives the worker", async (t) => {
  const { rpc, events } = startWorker(t, `
    import { spawn } from "node:child_process";
    const holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], {
      detached: true, stdio: ["ignore", "inherit", "inherit"],
    });
    holder.unref();
    console.log(JSON.stringify({ type: "holder", pid: holder.pid }));
    process.stderr.write("worker done");
  `);
  t.after(() => {
    const pid = events[0]?.pid;
    if (pid) process.kill(pid, "SIGKILL");
  });

  const exit = await rpc.exited;
  await rpc.close();
  assert.deepEqual(exit, { code: 0, signal: null, stderr: "worker done" });
  assert.ok(events[0]?.pid > 0);
  process.kill(events[0].pid, 0); // The holder is still alive: neither pipe reached EOF naturally.
  assert.equal(rpc.child.stdout.destroyed, true, "stdout still open after drain timeout");
  assert.equal(rpc.child.stderr.destroyed, true, "stderr still open after drain timeout");
});

test("RpcProcess drains final output that is read after the worker exits", async (t) => {
  const { rpc, events } = startWorker(t, `
    process.stdout.write('{"type":"agent_settled","aborted":false}');
    process.stderr.write("last diagnostic");
  `);
  rpc.child.stdout.pause();
  rpc.child.stderr.pause();
  await once(rpc.child, "exit");
  rpc.child.stdout.resume();
  rpc.child.stderr.resume();

  assert.deepEqual(await rpc.exited, { code: 0, signal: null, stderr: "last diagnostic" });
  assert.deepEqual(events, [{ type: "agent_settled", aborted: false }]);
});
