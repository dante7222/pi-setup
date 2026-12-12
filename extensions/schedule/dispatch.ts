// Background dispatcher, started by launchd every 60s under plain node (no Pi imports).
//
//   node dispatch.ts tick       reserve due slots for detached runners, then exit
//   node dispatch.ts run <id>   one run: spawn `pi -p` in the job's cwd, enforce the timeout, notify
//
// Environment (written into the LaunchAgent plist by launchd.ts):
//   PI_SCHEDULE_DIR   job store directory
//   PI_SCHEDULE_PI    JSON argv prefix that starts Pi, e.g. ["/path/node", "/path/pi"]
//   PI_SCHEDULE_NOTIFY=0 disables macOS notifications (tests)
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, statSync, truncateSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { lastDue } from "./parse.ts";
import { appendRun, claimJob, readClaim, readJobs, readLastRunAt, releaseJob, trackChild, withStoreLock, writeLastRunAt, type BackgroundJob } from "./store.ts";

/** A slot this late still counts as on time: ticks are 60s apart and launchd may delay one. */
export const ON_TIME_MS = 2 * 60_000;
/** Catch-up looks back this far; an older missed slot is recorded as missed. */
export const LOOKBACK_MS = 7 * 24 * 60 * 60_000;
/** One-shots catch up only this late: "in 20m deploy staging" must not run days later on wake. */
export const ONCE_CATCH_UP_MS = 60 * 60_000;
const KILL_GRACE_MS = 10_000;
const OUTPUT_LIMIT = 8000;
const LOG_LIMIT = 1024 * 1024;

export interface Decision { job: BackgroundJob; slot: number; action: "run" | "missed" }

/**
 * Due work for one tick. Only the latest slot after the last recorded run counts, so a Mac
 * that was off for a week runs a daily job once, not seven times.
 */
export function decide(jobs: readonly BackgroundJob[], lastRunAt: (id: string) => number | undefined, now: number, onError: (job: BackgroundJob, error: unknown) => void = () => {}): Decision[] {
  const decisions: Decision[] = [];
  for (const job of jobs) {
    if (!job.enabled) continue;
    // One broken job (say, a hand-edited schedule) must not stop the others.
    let slot: number | undefined;
    try { slot = lastDue(job.schedule, now, Math.max(lastRunAt(job.id) ?? 0, job.createdAt, job.resumedAt ?? 0)); } catch (error) { onError(job, error); continue; }
    if (slot === undefined) continue;
    const late = now - slot;
    const limit = job.schedule.kind === "once" ? ONCE_CATCH_UP_MS : LOOKBACK_MS;
    const action = late <= ON_TIME_MS || (job.catchUp && late <= limit) ? "run" : "missed";
    decisions.push({ job, slot, action });
  }
  return decisions;
}

export const claimMaxAge = (job: BackgroundJob) => job.timeoutSec * 1000 + KILL_GRACE_MS + 60_000;

const scheduleDir = () => {
  const dir = process.env.PI_SCHEDULE_DIR;
  if (!dir) throw new Error("PI_SCHEDULE_DIR is not set.");
  return dir;
};

const log = (message: string) => console.error(`${new Date().toISOString()} ${message}`);
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Runners write here too (append mode, like launchd), so their outcome and crashes are visible. */
export function openLog(dir: string): number {
  mkdirSync(join(dir, "logs"), { recursive: true });
  return openSync(join(dir, "logs", "dispatch.log"), "a");
}

function tick(dir: string): void {
  withStoreLock(dir, () => {
    // Concurrent ticks must decide and reserve together. Never wait for a runner under this lock.
    const logFile = join(dir, "logs", "dispatch.log");
    try { if (statSync(logFile).size > LOG_LIMIT) truncateSync(logFile, 0); } catch { /* no log yet */ }
    const now = Date.now();
    const jobs = readJobs(dir);
    // Reconcile dead runners even for consumed final slots, which never come due again.
    const since = new Map<string, number>();
    for (const job of jobs) {
      try {
        const active = readClaim(dir, job.id, claimMaxAge(job));
        since.set(job.id, Math.max(active?.slot ?? 0, readLastRunAt(dir, job.id) ?? 0));
      } catch (error) { log(`${job.id} cannot read state: ${errorText(error)}`); }
    }
    const due = decide(jobs.filter((job) => since.has(job.id)), (id) => since.get(id), now, (job, error) => log(`${job.id} cannot be scheduled: ${errorText(error)}`));
    let output: number | undefined;
    try {
      for (const { job: { id }, slot, action } of due) {
        if (action === "missed") {
          appendRun(dir, { id, status: "missed", slot, startedAt: now, endedAt: now, output: "Slot passed while the Mac was off or asleep; catch-up is off or too late." });
          writeLastRunAt(dir, id, slot);
          log(`${id} missed slot ${new Date(slot).toISOString()}`);
          continue;
        }
        const failed = (error: unknown) => {
          const reason = `Could not start runner: ${errorText(error)}`;
          log(`${id} ${reason}`);
          appendRun(dir, { id, status: "error", retrySlot: slot, startedAt: now, endedAt: Date.now(), output: reason });
        };
        let child;
        try {
          output ??= openLog(dir);
          child = spawn(process.execPath, [fileURLToPath(import.meta.url), "run", id, String(slot)], { detached: true, stdio: ["ignore", output, output] });
        } catch (error) { failed(error); continue; }
        // Failed spawns have no PID and emit 'error' on the next turn. Do not consume the slot.
        child.once("error", failed);
        if (!child.pid) continue;
        child.unref();
        writeLastRunAt(dir, id, slot, child.pid);
        log(`${id} dispatched for slot ${new Date(slot).toISOString()}`);
      }
    } finally {
      if (output !== undefined) closeSync(output);
    }
  });
}

function piCommand(): string[] {
  const value = JSON.parse(process.env.PI_SCHEDULE_PI ?? "null") as unknown;
  if (!Array.isArray(value) || !value.length || !value.every((part) => typeof part === "string")) throw new Error("PI_SCHEDULE_PI must be a JSON array of strings.");
  return value as string[];
}

const preview = (text: string, length: number) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > length ? `${flat.slice(0, length - 1)}…` : flat;
};

interface Outcome { status: "ok" | "error" | "timeout"; output: string }

/** Keep the claim until the child exits. On timeout or interruption, TERM then KILL its group. */
function execute(argv: string[], cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number, sessionId: string) {
  const [command, ...args] = argv;
  const child = spawn(command, args, { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  const signalGroup = (signal: NodeJS.Signals) => { try { if (child.pid) process.kill(-child.pid, signal); } catch { /* group gone */ } };
  let stopped: Outcome | undefined;
  let escalation: NodeJS.Timeout | undefined;
  const stop = (reason: Outcome) => {
    if (stopped) return;
    stopped = reason;
    signalGroup("SIGTERM");
    escalation = setTimeout(() => signalGroup("SIGKILL"), KILL_GRACE_MS);
  };
  const result = new Promise<Outcome>((resolveOutcome) => {
    let stdout = "";
    let stderr = "";
    let done = false;
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => { stdout = (stdout + chunk).slice(0, OUTPUT_LIMIT); });
    child.stderr?.setEncoding("utf8").on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-2000); });
    const signals = ["SIGTERM", "SIGHUP", "SIGINT"] as const;
    const interrupt = (signal: NodeJS.Signals) => {
      process.exitCode = 1;
      stop({ status: "error", output: `Interrupted by ${signal}.` });
    };
    for (const signal of signals) process.on(signal, interrupt);
    const timer = setTimeout(() => stop({ status: "timeout", output: `Timed out after ${timeoutMs / 1000}s.` }), timeoutMs);
    const finish = (code: number | null, signal: NodeJS.Signals | null, error?: Error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(escalation);
      for (const name of signals) process.off(name, interrupt);
      // A helper can outlive Pi and hold its pipes even after the group received TERM.
      if (stopped || signal) signalGroup("SIGKILL");
      child.stdout?.destroy();
      child.stderr?.destroy();
      const output = stdout.trim();
      // Pi 1.10 warns on every fresh --session-id. Drop only the line for this exact session.
      const warning = `Warning: No project session found with id '${sessionId}'; creating a new session with that id.`;
      const diagnostic = stderr.split(/\r?\n/).filter((line) => stripVTControlCharacters(line) !== warning).join("\n").trim();
      // Pi -p writes partial text on a length stop, but exits nonzero with the reason on stderr.
      let failure = stopped;
      if (!failure && error) failure = { status: "error", output: `Could not start Pi: ${error.message}` };
      if (!failure && signal) failure = { status: "error", output: `Pi terminated by ${signal}.` };
      if (!failure && code !== 0) failure = { status: "error", output: diagnostic || `Pi exited with code ${code}.` };
      if (!failure && !output) failure = { status: "error", output: `Pi returned no assistant output. ${diagnostic}`.trim() };
      if (!failure) resolveOutcome({ status: "ok", output });
      else resolveOutcome({ ...failure, output: output ? `${failure.output}\nPartial output: ${output}`.slice(0, OUTPUT_LIMIT) : failure.output });
    };
    child.once("error", (error) => finish(null, null, error));
    child.once("close", finish);
    // 'close' waits for the pipes; a detached descendant may hold them open, so bound the wait.
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      setTimeout(() => finish(code, signal), 1000).unref();
    });
  });
  return { pid: child.pid, result, stop };
}

/** Notification text travels as argv, so no AppleScript quoting is needed. */
function notify(title: string, subtitle: string, body: string): void {
  if (process.env.PI_SCHEDULE_NOTIFY === "0") return;
  spawnSync("osascript", [
    "-e", "on run argv",
    "-e", "display notification (item 3 of argv) with title (item 1 of argv) subtitle (item 2 of argv)",
    "-e", "end run",
    title, subtitle, body,
  ], { timeout: 5000, stdio: "ignore" });
}

async function run(dir: string, id: string, slot?: number): Promise<void> {
  const startedAt = Date.now();
  const sessionId = randomUUID();
  const claim = { pid: process.pid, startedAt, sessionId, slot };
  const start = withStoreLock(dir, () => {
    const job = readJobs(dir).find((candidate) => candidate.id === id);
    if (!job) { log(`${id} not found`); return; }
    // A pause, resume, removal or competing runner can intervene after a tick. A manual run is
    // allowed while paused and must never advance the schedule.
    if (slot !== undefined) {
      if (!job.enabled) { log(`${id} paused before launch`); return; }
      const active = readClaim(dir, id, claimMaxAge(job));
      const since = Math.max(active?.slot ?? 0, readLastRunAt(dir, id, process.pid) ?? 0, job.createdAt, job.resumedAt ?? 0);
      if (!Number.isSafeInteger(slot) || slot > startedAt || lastDue(job.schedule, slot, since) !== slot) {
        log(`${id} obsolete or invalid slot ${slot}`);
        return;
      }
    }
    // Skip, never queue: a slow run must not pile up behind itself.
    if (!claimJob(dir, id, claim, claimMaxAge(job))) {
      appendRun(dir, { id, slot, startedAt, endedAt: Date.now(), status: "skipped", output: "Previous run was still in progress." });
      if (slot !== undefined) writeLastRunAt(dir, id, slot);
      log(`${id} skipped: previous run still in progress`);
      return;
    }
    try {
      if (!existsSync(job.cwd)) throw new Error(`Working directory not found: ${job.cwd}`);
      const argv = [...piCommand(), "-p", "--session-id", sessionId, "--name", `schedule ${id}: ${preview(job.prompt, 40)}`];
      if (job.model) argv.push("--model", job.model);
      if (job.tools) argv.push("--tools", job.tools);
      // `--` ends option parsing. Keep a leading @ from turning the prompt into an attachment.
      argv.push("--", job.prompt.startsWith("@") ? ` ${job.prompt}` : job.prompt);
      // Tie the idle-sleep assertion to the runner, even if killed.
      if (process.platform === "darwin") spawn("/usr/bin/caffeinate", ["-i", "-w", String(process.pid)], { stdio: "ignore" }).on("error", () => {}).unref();
      const execution = execute(argv, job.cwd, { ...process.env, PI_SCHEDULE_RUN: id }, job.timeoutSec * 1000, sessionId);
      if (execution.pid) {
        try {
          trackChild(dir, id, claim, execution.pid);
        } catch (error) {
          execution.stop({ status: "error", output: `Cannot record launch: ${errorText(error)}` });
        }
      }
      return { job, launched: !!execution.pid, result: execution.result };
    } catch (error) {
      const failure: Outcome = { status: "error", output: `The runner failed: ${errorText(error)}` };
      return { job, launched: false, result: Promise.resolve(failure) };
    }
  });
  if (!start) return;
  const outcome = await start.result;
  const finalized = withStoreLock(dir, () => {
    // Never finalize a replacement's claim, or report twice if a long suspension caused recovery.
    const owner = readClaim(dir, id, Infinity);
    if (owner?.pid !== process.pid || owner.sessionId !== sessionId) return false;
    // Don't recreate history for a job deleted during the run. Leave the claim for recovery if
    // recording fails: a consumed slot without a record would never be marked finished.
    if (readJobs(dir).some((job) => job.id === id && job.createdAt === start.job.createdAt)) {
      const fields = start.launched ? { slot, sessionId } : { retrySlot: slot };
      appendRun(dir, { id, startedAt, endedAt: Date.now(), ...fields, ...outcome });
    }
    releaseJob(dir, id, process.pid, sessionId);
    return true;
  });
  if (!finalized) return;
  const late = slot !== undefined && startedAt - slot > ON_TIME_MS ? " (catch-up)" : "";
  const session = start.launched ? `session ${sessionId}` : "not started";
  notify(`Pi schedule ${id}: ${outcome.status}${late}`, `${basename(start.job.cwd)} - ${session.slice(0, 16)}`, preview(outcome.output, 200));
  log(`${id} ${outcome.status} ${session}`);
}

async function main(argv: string[]): Promise<void> {
  const [command, id, slot] = argv;
  if (command === "tick") tick(scheduleDir());
  else if (command === "run" && id) await run(scheduleDir(), id, slot ? Number(slot) : undefined);
  else throw new Error("Usage: dispatch.ts tick | run <id> [slot]");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    log(error instanceof Error ? error.stack ?? error.message : String(error));
    process.exitCode = 1;
  });
}
