import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { LABEL, agentStatus, ensureAgent, plistPath, removeAgent, renderPlist } from "../extensions/schedule/launchd.ts";
import { appendRun, claimJob, readClaim, readJobs, readLastRunAt, readRuns, releaseJob, withStoreLock, writeJobs, writeLastRunAt } from "../extensions/schedule/store.ts";

const store = new URL("../extensions/schedule/store.ts", import.meta.url).href;
const dispatch = fileURLToPath(new URL("../extensions/schedule/dispatch.ts", import.meta.url));
const node = promisify(execFile);

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "schedule-store-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const at = Date.now() - 1000;
  const job = { id: "j", cwd: dir, prompt: "ok", schedule: { kind: "once", at }, createdAt: at - 60_000, enabled: true, catchUp: true, timeoutSec: 15 };
  const env = { HOME: dir, PI_CODING_AGENT_DIR: join(dir, "agent"), PI_SCHEDULE_DIR: dir, PI_SCHEDULE_LAUNCHD: "0", PI_OFFLINE: "1", PI_SCHEDULE_NOTIFY: "0" };
  return { dir, job, env };
}

async function waitFor(check) {
  for (let i = 0; i < 250; i++) {
    if (check()) return;
    await delay(20);
  }
  assert.fail(`Timed out waiting for ${check}`);
}

test("only a missing jobs file is empty; reject malformed jobs, unsafe ids and duplicate filenames", (t) => {
  const { dir, job } = fixture(t);
  assert.deepEqual(readJobs(dir), []);
  const path = join(dir, "jobs.json");
  for (const data of [null, [], {}, { jobs: {} }, { jobs: [null] }, { jobs: [job, { ...job, id: "J" }] },
    ...[{ id: "../jobs" }, { enabled: 1 }, { timeoutSec: 0 }, { timeoutSec: 3_000_000 }, { cwd: 1 }, { prompt: null },
      { schedule: { kind: "once" } }, { schedule: { kind: "every", ms: 0, anchor: 1 } }, { schedule: { kind: "cron", expr: "* * * * *", until: "soon" } },
    ].map((patch) => ({ jobs: [job, { ...job, id: "other", ...patch }] })),
  ]) {
    const original = JSON.stringify(data);
    writeFileSync(path, original);
    assert.throws(() => withStoreLock(dir, () => writeJobs(dir, [...readJobs(dir), job])), /Invalid jobs.json/);
    assert.equal(readFileSync(path, "utf8"), original);
  }
  const valid = { ...job, schedule: { kind: "every", ms: 60_000, anchor: 0, until: 120_000 }, model: "p/m:high", tools: "read" };
  writeJobs(dir, [valid]);
  assert.deepEqual(readJobs(dir), [valid]);
});

test("a killed lock holder cannot wedge a store; nested lock through an alias survives exceptions", (t) => {
  const { dir, job, env } = fixture(t);
  const alias = join(dir, "alias");
  symlinkSync(dir, alias, "dir");
  const dead = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { withStoreLock } from ${JSON.stringify(store)};
    withStoreLock(process.env.PI_SCHEDULE_DIR, () => process.kill(process.pid, 'SIGKILL'));
  `], { env, timeout: 5000 });
  assert.equal(dead.signal, "SIGKILL");
  assert.throws(() => withStoreLock(dir, () => withStoreLock(alias, () => { throw new Error("inner"); })), /inner/);
  assert.equal(withStoreLock(dir, () => { writeJobs(alias, [job]); return 42; }), 42);
  writeLastRunAt(dir, job.id, 100);
  writeLastRunAt(dir, job.id, 200, dead.pid);
  assert.equal(readLastRunAt(dir, job.id), 100, "an abandoned launch reservation restores the prior slot");
});

test("torn claims recover under lock; malformed metadata cannot hide a live owner or cause an invalid PID probe", (t) => {
  const { dir } = fixture(t);
  mkdirSync(join(dir, "running"));
  mkdirSync(join(dir, "state"));
  const path = join(dir, "running", "j.json");
  const probes = [];
  t.mock.method(process, "kill", (pid, signal) => {
    assert.equal(signal, 0);
    probes.push(pid);
    return true;
  });
  for (const invalid of [-1, 0, 3.5, "123", 2 ** 31, Number.MAX_SAFE_INTEGER + 1]) {
    writeFileSync(path, JSON.stringify({ pid: invalid, group: invalid, slot: 1, startedAt: Date.now(), sessionId: "bad" }));
    assert.equal(readClaim(dir, "j", 60_000), undefined);
    assert.equal(existsSync(path), false);
    writeFileSync(join(dir, "state", "j.json"), JSON.stringify({ lastRunAt: 10, pendingPid: invalid, reservedAt: Date.now(), previous: 2 }));
    assert.equal(readLastRunAt(dir, "j"), 2);
  }
  assert.deepEqual(probes, []);
  assert.deepEqual(readRuns(dir, "j"), []);
  for (const raw of ['{"pid":123,', '{"group":456,', '{"pid":123,"startedAt":null}', '{"pid":"broken","group":456,"slot":"bad"}']) {
    writeFileSync(path, raw);
    assert.ok(readClaim(dir, "j", 0));
    assert.equal(claimJob(dir, "j", { pid: process.pid, sessionId: "next", startedAt: Date.now() }, 0), false);
    releaseJob(dir, "j", 123);
    assert.equal(readFileSync(path, "utf8"), raw);
  }
  assert.deepEqual(new Set(probes), new Set([123, -456]));
  writeFileSync(path, "{oops");
  releaseJob(dir, "j");
  assert.equal(existsSync(path), false);
});

test("concurrent processes elect one stale or torn claim successor and preserve job mutations and log appends while pruning", async (t) => {
  const { dir, job, env } = fixture(t);
  claimJob(dir, "j", { pid: process.pid, sessionId: "stale", startedAt: 1 }, 60_000);
  writeFileSync(join(dir, "running", "torn.json"), '{"pid":');
  for (let n = 0; n < 100; n++) appendRun(dir, { id: "j", status: "ok", startedAt: n, endedAt: n });
  const source = `
    import { appendRun, claimJob, pruneRuns, readJobs, withStoreLock, writeJobs } from ${JSON.stringify(store)};
    const dir = process.env.PI_SCHEDULE_DIR;
    const id = String(process.pid);
    // Use the test process as owner so the winning claim outlives every contender.
    const claim = { pid: process.ppid, sessionId: id, startedAt: Date.now() };
    for (const job of ['j', 'torn']) if (claimJob(dir, job, claim, 60_000)) console.log(job, id);
    withStoreLock(dir, () => {
      const jobs = readJobs(dir);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
      writeJobs(dir, [...jobs, { ...${JSON.stringify(job)}, id }]);
    });
    appendRun(dir, { id: 'j', status: 'ok', sessionId: id, startedAt: 1, endedAt: 2 });
    pruneRuns(dir, 'j');
  `;
  const children = await Promise.all(Array.from({ length: 8 }, () => node(process.execPath, ["--input-type=module", "-e", source], { env, timeout: 10_000 })));
  const results = children.flatMap(({ stdout }) => stdout.trim().split("\n"));
  for (const id of ["j", "torn"]) {
    const winners = results.filter((line) => line.startsWith(`${id} `)).map((line) => line.split(" ")[1]);
    assert.equal(winners.length, 1);
    releaseJob(dir, id, process.pid, "stale");
    assert.equal(readClaim(dir, id, 60_000).sessionId, winners[0]);
    releaseJob(dir, id, process.pid, winners[0]);
    assert.equal(readClaim(dir, id, 60_000), undefined);
  }
  const jobs = readJobs(dir);
  const runs = readRuns(dir, "j", Infinity);
  assert.equal(jobs.length, children.length);
  assert.equal(runs.length, 100);
  assert.deepEqual(runs.slice(-children.length).map((r) => r.sessionId).sort(), jobs.map((j) => j.id).sort());
});

test("LaunchAgents use canonical store identities and never unload a legacy foreign default plist", async (t) => {
  const { dir: home } = fixture(t);
  const { HOME, PATH } = process.env;
  t.after(() => { process.env.HOME = HOME; process.env.PATH = PATH; });
  process.env.HOME = home;
  process.env.PATH = home; // Only the stub is reachable, never launchctl from the host.
  const log = join(home, "launchctl.log");
  writeFileSync(join(home, "launchctl"), '#!/bin/sh\necho "$*" >> "$HOME/launchctl.log"\necho "state = waiting"\n', { mode: 0o700 });
  const normal = join(home, ".pi", "agent", "schedule");
  const alternate = join(home, "A & B", "schedule");
  const alias = join(home, "alias");
  mkdirSync(join(home, "A & B"));
  symlinkSync(join(home, "A & B"), alias, "dir");
  const config = (dir) => ({ dir, node: process.execPath, dispatch, env: { PI_SCHEDULE_PI: JSON.stringify([process.execPath, dispatch]) } });
  assert.equal(basename(plistPath(normal)), `${LABEL}.plist`);
  assert.notEqual(plistPath(alternate), plistPath(normal));
  assert.equal(plistPath(alternate), plistPath(join(alias, "schedule")));
  await ensureAgent(config(alternate), { rewrite: true });
  const label = basename(plistPath(alternate), ".plist");
  assert.ok(readFileSync(plistPath(alternate), "utf8").includes(`<key>Label</key><string>${label}</string>`));
  assert.equal(await agentStatus(alternate), "state = waiting");
  const foreign = renderPlist(config(alternate)).replace(label, LABEL);
  writeFileSync(plistPath(normal), foreign);
  const before = readFileSync(log, "utf8");
  await assert.rejects(removeAgent(normal), /Cannot verify/);
  await assert.rejects(ensureAgent(config(normal), { rewrite: true }), /Cannot verify/);
  assert.equal(readFileSync(log, "utf8"), before);
  await removeAgent(join(alias, "schedule"));
  assert.ok(readFileSync(log, "utf8").includes(`bootout gui/${process.getuid()}/${label}`));
  assert.equal(existsSync(plistPath(alternate)), false);
  assert.equal(readFileSync(plistPath(normal), "utf8"), foreign);
});

function runner(t) {
  const { dir, job, env } = fixture(t);
  const script = join(dir, "fake-pi.mjs");
  const preload = join(dir, "preload.mjs");
  writeFileSync(preload, `
    import cp from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    const spawn = cp.spawn;
    cp.spawn = (cmd, args, options) => {
      if (cmd === '/usr/bin/caffeinate') return { on() { return this; }, unref() {} };
      if (process.env.FAIL_RUNNER && args[1] === 'run') cmd = '/no/such/node';
      return spawn(cmd, args, options);
    };
    syncBuiltinESMExports();
  `);
  writeFileSync(script, `
    import { appendFileSync, writeFileSync } from 'node:fs';
    import { withStoreLock } from ${JSON.stringify(store)};
    appendFileSync('starts', process.pid + '\\n');
    const sessionId = process.argv[process.argv.indexOf('--session-id') + 1];
    const warning = "Warning: No project session found with id '" + sessionId + "'; creating a new session with that id.";
    console.error(process.argv.at(-1) === 'empty' ? warning : '\\x1b[33m' + warning + '\\x1b[39m');
    switch (process.argv.at(-1)) {
      case 'replaced':
        withStoreLock(process.cwd(), () => writeFileSync('running/j.json', JSON.stringify({ pid: ${process.pid}, startedAt: Date.now(), sessionId: 'replacement' })));
        console.log('obsolete result');
        break;
      case 'empty': break;
      case 'partial': console.log('unfinished'); console.error('Response was truncated'); process.exitCode = 1; break;
      case 'interrupt':
        process.on('SIGTERM', () => { writeFileSync('stopping', '1'); setTimeout(() => process.exit(0), 400); });
        setTimeout(() => process.exit(1), 10_000);
        writeFileSync('ready', String(process.pid));
        break;
      default: console.log('answer');
    }
  `);
  env.NODE_OPTIONS = `--import=${pathToFileURL(preload)}`;
  env.PI_SCHEDULE_PI = JSON.stringify([process.execPath, script]);
  writeJobs(dir, [job]);
  const run = (...args) => node(process.execPath, [dispatch, ...args.map(String)], { env, timeout: 10_000 });
  return { dir, job, env, run, slot: job.schedule.at };
}

test("failed runner and Pi spawns leave a one-shot retryable; concurrent ticks and replay launch Pi just once", async (t) => {
  const { dir, env, run, slot } = runner(t);
  env.FAIL_RUNNER = "1";
  await run("tick");
  delete env.FAIL_RUNNER;
  assert.match(readRuns(dir, "j")[0].output, /Could not start runner/);
  const pi = env.PI_SCHEDULE_PI;
  env.PI_SCHEDULE_PI = JSON.stringify([join(dir, "missing-pi")]);
  await run("tick");
  await waitFor(() => readRuns(dir, "j").length === 2 && readLastRunAt(dir, "j") === undefined);
  for (const failure of readRuns(dir, "j")) {
    assert.equal(failure.status, "error");
    assert.equal(failure.retrySlot, slot);
    assert.equal(failure.slot, undefined);
    assert.equal(failure.sessionId, undefined);
  }
  env.PI_SCHEDULE_PI = pi;
  await Promise.all(Array.from({ length: 5 }, () => run("tick")));
  await waitFor(() => readRuns(dir, "j").length >= 3 && !readClaim(dir, "j", 60_000));
  await run("run", "j", slot);
  assert.equal(readLastRunAt(dir, "j"), slot);
  assert.deepEqual(readRuns(dir, "j").map((r) => r.status), ["error", "error", "ok"]);
  assert.equal(readFileSync(join(dir, "starts"), "utf8").trim().split("\n").length, 1);
});

test("scheduled runners recheck pause and resume; manual runs do not consume slots or report false success", async (t) => {
  const { dir, job, run, slot } = runner(t);
  writeJobs(dir, [{ ...job, enabled: false, prompt: "empty" }]);
  await run("run", "j", slot);
  assert.equal(existsSync(join(dir, "starts")), false);
  await run("run", "j");
  assert.equal(readLastRunAt(dir, "j"), undefined);
  const [empty] = readRuns(dir, "j");
  assert.equal(empty.status, "error");
  assert.equal(empty.output, "Pi returned no assistant output.");
  writeJobs(dir, [{ ...job, prompt: "partial", schedule: { kind: "every", ms: 60_000, anchor: slot - 60_000, until: slot }, resumedAt: slot + 1 }]);
  await run("run", "j", slot);
  assert.equal(readRuns(dir, "j").length, 1);
  await run("run", "j");
  const partial = readRuns(dir, "j").at(-1);
  assert.equal(partial.status, "error");
  assert.equal(partial.output, "Response was truncated\nPartial output: unfinished");
  assert.notEqual(partial.sessionId, empty.sessionId);
});

test("a runner that lost its claim cannot notify, log completion or release its replacement", async (t) => {
  const { dir, job, run, env } = runner(t);
  env.PI_SCHEDULE_NOTIFY = "1";
  env.PATH = dir; // Only the stub is reachable, never osascript from the host.
  writeFileSync(join(dir, "osascript"), '#!/bin/sh\necho called >> "$HOME/notifications"\n', { mode: 0o700 });
  writeJobs(dir, [{ ...job, prompt: "replaced" }]);
  const { stderr } = await run("run", job.id);
  assert.equal(readClaim(dir, job.id, 60_000).sessionId, "replacement");
  assert.deepEqual(readRuns(dir, job.id), []);
  assert.doesNotMatch(stderr, /j (ok|error|timeout) session/);
  assert.equal(existsSync(join(dir, "notifications")), false);
});

test("a killed runner with a live orphan blocks overlap; later ticks reconcile its consumed one-shot once", async (t) => {
  const { dir, job, run, slot, env } = runner(t);
  writeJobs(dir, [{ ...job, prompt: "interrupt" }]);
  const child = spawn(process.execPath, [dispatch, "run", job.id, String(slot)], { env, stdio: "ignore" });
  const done = once(child, "exit");
  await waitFor(() => existsSync(join(dir, "ready")));
  const { sessionId, group } = readClaim(dir, job.id, 60_000);
  child.kill("SIGKILL");
  await done;
  assert.equal(readLastRunAt(dir, job.id), slot);
  await run("tick");
  assert.equal(readRuns(dir, job.id).length, 0, "no failure while the Pi group is still alive");
  assert.equal(claimJob(dir, job.id, { pid: process.pid, sessionId: "another", startedAt: Date.now() }, 0), false);
  process.kill(group, "SIGTERM");
  await waitFor(() => {
    try { process.kill(-group, 0); return false; } catch (error) { return error.code === "ESRCH"; }
  });
  await Promise.all([run("tick"), run("tick")]);
  const records = readRuns(dir, job.id);
  assert.equal(records.length, 1);
  assert.equal(records[0].slot, slot);
  assert.equal(records[0].sessionId, sessionId);
  assert.equal(records[0].status, "error");
  assert.match(records[0].output, /without reporting/);
  assert.equal(readClaim(dir, job.id, 60_000), undefined);
  assert.equal(readFileSync(join(dir, "starts"), "utf8").trim(), String(group));
});

test("interrupting the runner keeps its claim until Pi exits, then records exactly one interruption", async (t) => {
  const { dir, job, env } = runner(t);
  writeJobs(dir, [{ ...job, prompt: "interrupt" }]);
  const child = spawn(process.execPath, [dispatch, "run", job.id], { env, stdio: "ignore" });
  const done = once(child, "exit");
  t.after(() => child.kill("SIGKILL"));
  await waitFor(() => existsSync(join(dir, "ready")));
  child.kill("SIGTERM");
  await waitFor(() => existsSync(join(dir, "stopping")));
  assert.equal(readClaim(dir, job.id, 60_000).group, Number(readFileSync(join(dir, "ready"), "utf8")));
  await done;
  assert.equal(readClaim(dir, job.id, 60_000), undefined);
  const records = readRuns(dir, job.id);
  assert.equal(records.length, 1);
  assert.equal(records[0].status, "error");
  assert.match(records[0].output, /Interrupted by SIGTERM/);
});
