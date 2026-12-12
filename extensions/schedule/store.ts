// Background job store. No Pi imports: the launchd dispatcher runs this under plain node.
//
// Atomic replacements give readers a complete snapshot. A store-wide lock additionally serializes
// read-modify-write across Pi windows, dispatcher ticks and runners, including stale claim takeover.
import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import type { Schedule } from "./parse.ts";

export interface BackgroundJob {
  id: string;
  prompt: string;
  cwd: string;
  schedule: Schedule;
  enabled: boolean;
  /** Run once for the latest slot missed while the Mac was off or asleep. */
  catchUp: boolean;
  timeoutSec: number;
  /** `provider/id[:thinking]`, passed to `pi --model`. */
  model?: string;
  /** Comma-separated allowlist, passed to `pi --tools`. */
  tools?: string;
  createdAt: number;
  /** Set on resume: slots that passed while paused are not caught up. */
  resumedAt?: number;
}

export type RunStatus = "ok" | "error" | "timeout" | "skipped" | "missed";

export interface RunRecord {
  id: string;
  status: RunStatus;
  startedAt: number;
  endedAt: number;
  /** Consumed scheduled slot; absent for manual runs and failures before launch. */
  slot?: number;
  /** A failed launch leaves this slot eligible for the next tick. */
  retrySlot?: number;
  sessionId?: string;
  /** Final assistant text (capped) or the reason for skipping/failing. */
  output?: string;
}

export interface Claim { pid: number; startedAt: number; sessionId: string; group?: number; slot?: number }

const RUNS_KEPT = 100;
const held = new Set<string>();

/**
 * Only for short, synchronous operations. SQLite's writer lock belongs to the connection; closing
 * it (or process death) releases it without racing to unlink a stale lock file. No data lives in
 * the database. Keep the file in place: every process must lock the same inode.
 */
export function withStoreLock<T>(dir: string, action: () => T): T {
  mkdirSync(dir, { recursive: true });
  const key = realpathSync.native(dir);
  if (held.has(key)) return action();
  // Loading node:sqlite emits an experimental warning on older Node versions. Don't load it
  // just because Pi discovered the extension.
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const db = new DatabaseSync(join(key, ".store-lock.sqlite"));
  try {
    db.exec("PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE");
    held.add(key);
    return action();
  } finally {
    held.delete(key);
    db.close();
  }
}

const jobsFile = (dir: string) => join(dir, "jobs.json");
const stateFile = (dir: string, id: string) => join(dir, "state", `${id}.json`);
const claimFile = (dir: string, id: string) => join(dir, "running", `${id}.json`);
const runsFile = (dir: string, id: string) => join(dir, "runs", `${id}.jsonl`);

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function replace(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(temp, text, { mode: 0o600 });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

function writeJson(path: string, value: unknown): void {
  replace(path, `${JSON.stringify(value, null, 2)}\n`);
}

const timestamp = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && Math.abs(value) <= 8.64e15;
const text = (value: unknown): value is string => typeof value === "string" && !!value.trim() && !value.includes("\0");

function validSchedule(timing: Schedule | undefined): boolean {
  if (timing?.kind === "once") return timestamp(timing.at) && !("until" in timing);
  if (timing?.until !== undefined && !timestamp(timing.until)) return false;
  if (timing?.kind === "every") return timestamp(timing.anchor) && Number.isSafeInteger(timing.ms) && timing.ms >= 60_000;
  // Cron evaluation errors are reported per job by decide(), so a bad expression can still be removed.
  return timing?.kind === "cron" && text(timing.expr);
}

function validateJobs(jobs: unknown): asserts jobs is BackgroundJob[] {
  if (!Array.isArray(jobs)) throw new Error("Invalid jobs.json: expected a jobs array.");
  const ids = new Set<string>();
  for (const [index, job] of (jobs as BackgroundJob[]).entries()) {
    if (!text(job?.id) || !/^[a-z0-9][a-z0-9_-]*$/i.test(job.id) || !text(job.prompt) || !text(job.cwd) || !isAbsolute(job.cwd)
      || !validSchedule(job.schedule) || typeof job.enabled !== "boolean" || typeof job.catchUp !== "boolean"
      || !Number.isInteger(job.timeoutSec) || job.timeoutSec < 1 || job.timeoutSec * 1000 > 2_147_483_647
      || !timestamp(job.createdAt) || (job.resumedAt !== undefined && !timestamp(job.resumedAt))
      || (job.tools !== undefined && !text(job.tools)) || (job.model !== undefined && !text(job.model))) {
      throw new Error(`Invalid jobs.json: malformed job at index ${index}.`);
    }
    // IDs become filenames, including on case-insensitive volumes.
    const key = job.id.toLowerCase();
    if (ids.has(key)) throw new Error(`Invalid jobs.json: duplicate job id ${job.id}.`);
    ids.add(key);
  }
}

/** Only a missing file is empty. Never let a malformed store turn an update into a reset. */
export function readJobs(dir: string): BackgroundJob[] {
  const data = readJson(jobsFile(dir)) as { jobs?: unknown } | undefined;
  if (data === undefined) return [];
  const jobs = data?.jobs;
  validateJobs(jobs);
  return jobs;
}

export function writeJobs(dir: string, jobs: BackgroundJob[]): void {
  validateJobs(jobs);
  withStoreLock(dir, () => writeJson(jobsFile(dir), { jobs }));
}

interface SlotState { lastRunAt: number; pendingPid?: number; reservedAt?: number; previous?: number }

/** A tick reserves a slot for its runner. Until Pi starts, only that runner may use it. If the
 * runner dies first, a later tick can retry without replaying the previous completed slot. */
export function readLastRunAt(dir: string, id: string, runnerPid?: number): number | undefined {
  let data: SlotState | undefined;
  try { data = readJson(stateFile(dir, id)) as SlotState | undefined; } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  if (data && timestamp(data.lastRunAt)) {
    if (data.pendingPid === undefined) return data.lastRunAt;
    // Reservations are only for starting a runner. Bound them in case a PID was reused after
    // reboot. An actual run is protected by its separate claim, not this startup deadline.
    if (data.pendingPid !== runnerPid && Date.now() - (data.reservedAt ?? 0) < 60_000 && alive(data.pendingPid)) return data.lastRunAt;
  }
  // Recover from an abandoned reservation or a torn state file. A later slot may have been
  // skipped before an earlier run completed; take the highest slot, not the last log entry.
  const slots = readRuns(dir, id).flatMap((run) => run.slot !== undefined && timestamp(run.slot) ? [run.slot] : []);
  if (data?.previous !== undefined && timestamp(data.previous)) slots.push(data.previous);
  return slots.length ? Math.max(...slots) : undefined;
}

export function writeLastRunAt(dir: string, id: string, lastRunAt: number, pendingPid?: number): void {
  withStoreLock(dir, () => {
    const previous = pendingPid ? readLastRunAt(dir, id) : undefined;
    writeJson(stateFile(dir, id), { lastRunAt, pendingPid, reservedAt: pendingPid ? Date.now() : undefined, previous });
  });
}

export function readRuns(dir: string, id: string, limit = RUNS_KEPT): RunRecord[] {
  let text: string;
  try { text = readFileSync(runsFile(dir, id), "utf8"); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const records: RunRecord[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const record = JSON.parse(line) as RunRecord;
      if (record?.id === id && typeof record.status === "string") records.push(record);
    } catch { /* torn line */ }
  }
  return records.slice(-limit);
}

function saveRuns(dir: string, id: string, records: RunRecord[]): void {
  const lines = records.slice(-RUNS_KEPT).map((entry) => `${JSON.stringify(entry)}\n`);
  replace(runsFile(dir, id), lines.join(""));
}

/** Ticks, skips and completions share the same bounded log. Never race an append against pruning. */
export function appendRun(dir: string, record: RunRecord): void {
  withStoreLock(dir, () => saveRuns(dir, record.id, [...readRuns(dir, record.id), record]));
}

export function pruneRuns(dir: string, id: string): void {
  withStoreLock(dir, () => {
    const records = readRuns(dir, id, Infinity);
    if (records.length > RUNS_KEPT) saveRuns(dir, id, records);
  });
}

// Node's kill() accepts signed 32-bit process IDs. Never coerce malformed JSON into a group
// probe, or pass 0 (current group) or -1 (all processes).
const validPid = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 0x7fff_ffff;

function alive(pid: number | undefined, group = false): boolean {
  if (!validPid(pid) || (group && pid === 1)) return false;
  try { process.kill(group ? -pid : pid, 0); return true; } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    if ((error as NodeJS.ErrnoException).code === "EPERM") return true;
    throw error;
  }
}

/** Only while holding the store lock. A damaged claim can still establish liveness, never
 * session ownership or a consumed slot. Remove it only when neither process can be identified. */
function loadClaim(path: string): Claim | { pid?: number; group?: number; sessionId?: undefined } | undefined {
  let raw: string;
  try { raw = readFileSync(path, "utf8"); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  let data: Partial<Claim> | null;
  try { data = JSON.parse(raw); } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    // A truncated flat claim may still have intact numeric owner fields.
    data = {
      pid: Number(/[{,]\s*"pid"\s*:\s*(\d+)(?=\s*(?:[,}]|$))/.exec(raw)?.[1]),
      group: Number(/[{,]\s*"group"\s*:\s*(\d+)(?=\s*(?:[,}]|$))/.exec(raw)?.[1]),
    };
  }
  const pid = validPid(data?.pid) ? data.pid : undefined;
  const group = validPid(data?.group) && data.group > 1 ? data.group : undefined;
  if (data && pid && group === data.group && text(data.sessionId) && timestamp(data.startedAt)
    && (data.slot === undefined || timestamp(data.slot))) return data as Claim;
  if (alive(pid) || alive(group, true)) return { pid, group };
  rmSync(path, { force: true });
  return undefined;
}

/** An orphaned Pi group still owns the job even if its runner was killed or slept past timeout.
 * Once both are gone, reconcile a launched but unreported session exactly once. Never replay it. */
export function readClaim(dir: string, id: string, maxAgeMs: number): Partial<Claim> | undefined {
  const path = claimFile(dir, id);
  if (!statSync(path, { throwIfNoEntry: false })) return undefined;
  return withStoreLock(dir, () => {
    const claim = loadClaim(path);
    if (!claim || claim.sessionId === undefined) return claim;
    if (alive(claim.group, true)) return claim;
    if (alive(claim.pid) && Date.now() - claim.startedAt < maxAgeMs) return claim;
    const { slot, sessionId, startedAt } = claim;
    if (claim.group || slot !== undefined) {
      // A hard kill between spawn and recording the PID leaves launch uncertain. Prefer a
      // visible failure over automatic replay. A confirmed spawn error remains retryable.
      const reported = readRuns(dir, id).some((run) => run.sessionId === sessionId
        || (slot !== undefined && run.retrySlot === slot && run.startedAt === startedAt));
      if (!reported) {
        if (slot !== undefined && slot > (readLastRunAt(dir, id) ?? 0)) writeLastRunAt(dir, id, slot);
        appendRun(dir, { id, slot, sessionId, startedAt, endedAt: Date.now(), status: "error", output: "Runner exited without reporting a result. Check the Pi session before retrying." });
      }
    }
    rmSync(path, { force: true });
    return undefined;
  });
}

export function claimJob(dir: string, id: string, claim: Claim, maxAgeMs: number): boolean {
  return withStoreLock(dir, () => {
    if (readClaim(dir, id, maxAgeMs)) return false;
    writeJson(claimFile(dir, id), claim);
    return true;
  });
}

/** Record the process group and consumed slot together before releasing the launch lock. */
export function trackChild(dir: string, id: string, claim: Claim, group: number): void {
  withStoreLock(dir, () => {
    const path = claimFile(dir, id);
    const owner = loadClaim(path);
    if (owner?.pid !== claim.pid || owner.sessionId !== claim.sessionId) throw new Error(`Lost claim for ${id}.`);
    writeJson(path, { ...claim, group });
    if (claim.slot !== undefined) writeLastRunAt(dir, id, claim.slot);
  });
}

export function releaseJob(dir: string, id: string, pid = process.pid, sessionId?: string): void {
  withStoreLock(dir, () => {
    const path = claimFile(dir, id);
    const current = loadClaim(path);
    if (current?.sessionId !== undefined && current.pid === pid && (sessionId === undefined || current.sessionId === sessionId)) rmSync(path, { force: true });
  });
}

/** Remove everything the job left behind except a live claim. */
export function forgetJob(dir: string, id: string): void {
  withStoreLock(dir, () => {
    rmSync(stateFile(dir, id), { force: true });
    rmSync(runsFile(dir, id), { force: true });
  });
}
