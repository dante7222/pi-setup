// /schedule: run prompts later or on a schedule, driven only by the command (no tool, no prompt text).
//
// Two targets, each with a single executor so nothing runs twice:
// - session: lives in this Pi process; the prompt is sent into this conversation between turns.
//   Saved as a custom session entry (never sent to the model) and restored on reload or resume.
// - bg: lives in ~/.pi/agent/schedule/jobs.json; only the launchd dispatcher (dispatch.ts) runs it,
//   as a headless `pi -p` in a fresh saved session, even when Pi is closed.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, readFileSync } from "node:fs";
import { basename, join, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import { getAgentDir, SessionManager, type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import { claimMaxAge, openLog } from "./dispatch.ts";
import { agentStatus, ensureAgent, plistPath, removeAgent, type AgentConfig } from "./launchd.ts";
import { interpretSchedule } from "./interpret.ts";
import { describeSchedule, formatDuration, formatTime, nextRun, parseDuration, parseTiming, TIMING_HELP, UnknownTimingError, upcoming, type Schedule } from "./parse.ts";
import { checkPrompt, createSessionJobs } from "./session.ts";
import { forgetJob, readClaim, readJobs, readLastRunAt, readRuns, withStoreLock, writeJobs, type BackgroundJob } from "./store.ts";

const DEFAULT_TIMEOUT_SEC = 30 * 60;
const INTERPRET_TIMEOUT_MS = 60_000;
const SUBCOMMANDS = ["list", "bg", "run", "rm", "pause", "resume", "log", "doctor"];
const ID_COMMANDS = new Set(["run", "rm", "pause", "resume", "log"]);
/** Passed to background runs. Everything else (API keys, tokens) stays out of the plist. */
const ENV_KEYS = ["HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "LANG", "PATH", "PI_CODING_AGENT_DIR"];
const USAGE = `Usage: /schedule [bg [--tools a,b] [--timeout 30m] [--no-catchup]] <timing> <prompt> | list | run|rm|pause|resume|log <id> | doctor\nTiming: ${TIMING_HELP}`;
const BG_OPTION = /^--(no-catchup|tools|timeout)(?:=|\s+|$)/;

interface Row {
  id: string;
  target: "session" | "bg";
  prompt: string;
  schedule: Schedule;
  paused: boolean;
  state: string;
  bg?: BackgroundJob;
  lastSessionId?: string;
}

const newId = () => randomBytes(3).toString("hex");
const preview = (text: string, length: number) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > length ? `${flat.slice(0, length - 1)}…` : flat;
};
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const timingText = (timing: Schedule, now = Date.now()) => {
  const text = describeSchedule(timing, now);
  return timing.kind !== "once" && timing.until === undefined ? `${text} (unbounded, no end date)` : text;
};
const scheduleText = (timing: Schedule, now: number) => {
  const next = nextRun(timing, now);
  return timing.kind === "once" || next === undefined ? timingText(timing, now) : `${timingText(timing, now)}, next ${formatTime(next, now)}`;
};
/**
 * A finite job is finished only after its last eligible slot has a run record. Neither
 * passing the end time (catch-up may still be due) nor reserving a slot is completion.
 */
function finished(dir: string, job: BackgroundJob): boolean {
  const { schedule: timing } = job;
  if (timing.kind !== "once" && timing.until === undefined) return false;
  if (readClaim(dir, job.id, claimMaxAge(job))) return false;
  // A slow earlier slot can finish after a later slot was skipped.
  const slot = Math.max(...readRuns(dir, job.id).map((run) => run.slot ?? -Infinity));
  if (timing.kind === "once") return slot >= timing.at;
  if ((readLastRunAt(dir, job.id) ?? -Infinity) > slot) return false;
  // Recurrences skip slots that passed while paused. An invalid job must remain removable.
  const after = Math.max(job.createdAt, job.resumedAt ?? 0, slot, job.enabled ? 0 : Date.now());
  try { return nextRun(timing, after) === undefined; } catch { return false; }
}

/** A concurrent add can see a loaded agent while this window is awaiting bootout (or vice
 * versa). Recheck the store after launchctl finishes, never holding the lock across awaits. */
export async function reconcileAgent(dir: string, apply: (active: boolean) => Promise<string | undefined>): Promise<string | undefined> {
  const needed = () => existsSync(dir) && withStoreLock(dir, () => readJobs(dir).some((job) => !finished(dir, job)));
  let active = needed();
  for (let attempt = 0; attempt < 3; attempt++) {
    const result = await apply(active);
    const desired = needed();
    if (desired === active) return result;
    active = desired;
  }
  throw new Error("Schedule changed repeatedly while syncing launchd. Run /schedule doctor.");
}

function agentConfig(dir: string): AgentConfig {
  if (!/^node(\.exe)?$/i.test(basename(process.execPath))) throw new Error("Background jobs need Pi running under node.");
  const script = process.argv[1];
  if (!script || !existsSync(script)) throw new Error("Cannot locate the Pi CLI script.");
  const env: Record<string, string> = {};
  for (const key of ENV_KEYS) {
    const value = process.env[key];
    if (value) env[key] = value;
  }
  env.PI_SCHEDULE_DIR = dir;
  env.PI_SCHEDULE_PI = JSON.stringify([process.execPath, script]);
  return { node: process.execPath, dispatch: fileURLToPath(new URL("./dispatch.ts", import.meta.url)), dir, env };
}

export default function schedule(pi: ExtensionAPI): void {
  // Scheduled runs and subagent workers load this package too; they must never schedule.
  if (process.env.PI_SCHEDULE_RUN || process.env.PI_SUBAGENT === "1") return;
  const dir = resolvePath(process.env.PI_SCHEDULE_DIR ?? join(getAgentDir(), "schedule"));
  // PI_SCHEDULE_LAUNCHD=0 leaves launchd alone (tests, or managing the agent by hand).
  const manageAgent = process.env.PI_SCHEDULE_LAUNCHD !== "0";
  let ctx: ExtensionContext | undefined;

  const notify = (text: string, type: "info" | "warning" | "error" = "info") => {
    try { ctx?.ui.notify(text, type); } catch { /* stale ctx */ }
  };
  const sessionJobs = createSessionJobs(pi, notify);

  // Background jobs ------------------------------------------------------------------------

  /**
   * Keep the LaunchAgent in step with the job store: loaded iff unfinished jobs remain.
   * `rewrite` points it at this Pi's node and CLI; startup only repairs a broken install.
   */
  const syncAgent = async (rewrite: boolean): Promise<string | undefined> => {
    if (!manageAgent) return undefined;
    return reconcileAgent(dir, async (active) => {
      if (!active) {
        if (existsSync(plistPath(dir))) { await removeAgent(dir); return "launchd agent removed (no background jobs)"; }
        return undefined;
      }
      const result = await ensureAgent(agentConfig(dir), { rewrite });
      return result === "unchanged" ? undefined : `launchd agent ${result}`;
    });
  };

  /** Serialize the whole mutation, including pruning and cleanup, across Pi windows. */
  const updateBackground = (update: (jobs: BackgroundJob[]) => BackgroundJob[]) => withStoreLock(dir, () => {
    const all = readJobs(dir);
    const updated = update(all.filter((job) => !finished(dir, job)));
    writeJobs(dir, updated);
    const kept = new Set(updated.map((job) => job.id));
    for (const job of all) if (!kept.has(job.id)) forgetJob(dir, job.id);
  });

  const runBackgroundNow = (id: string) => {
    const config = agentConfig(dir);
    const output = openLog(dir);
    // Same entry point, environment and log as a scheduled run, so "run now" is a faithful test.
    try {
      const runner = spawn(config.node, [config.dispatch, "run", id], { cwd: dir, detached: true, stdio: ["ignore", output, output], env: config.env });
      runner.once("error", (error) => notify(`Could not start ${id}: ${message(error)}`, "error"));
      runner.once("spawn", () => notify(`Started ${id} in background; results arrive as a notification and in /schedule log ${id}.`));
      runner.unref();
    } finally {
      closeSync(output);
    }
  };

  // Listing ----------------------------------------------------------------------------------

  const rows = (): Row[] => {
    const now = Date.now();
    const session = sessionJobs.list(now);
    let background: Row[] = [];
    try {
      if (existsSync(dir)) background = withStoreLock(dir, () => readJobs(dir).map((job): Row => {
        // Reaping an orphan can write both the consumed slot and a failure record.
        // Read the whole row under one lock, after that reconciliation.
        const running = readClaim(dir, job.id, claimMaxAge(job));
        const lastRunAt = readLastRunAt(dir, job.id);
        const last = readRuns(dir, job.id, 1)[0];
        let next: number | undefined;
        let invalid = false;
        // A job whose schedule cannot be computed still lists, so it can be removed.
        try { next = nextRun(job.schedule, Math.max(now, lastRunAt ?? 0)); } catch { invalid = true; }
        const state = running ? "running"
          : finished(dir, job) ? "done"
          : invalid ? "invalid schedule"
          : !job.enabled ? "paused"
          : next !== undefined ? `next ${formatTime(next, now)}` : "due";
        const lastText = last ? `, last ${last.status} ${formatTime(last.startedAt, now)}` : "";
        return { id: job.id, target: "bg", prompt: job.prompt, schedule: job.schedule, paused: !job.enabled, state: state + lastText, bg: job, lastSessionId: last?.sessionId };
      }));
    } catch (error) {
      notify(`Cannot read ${join(dir, "jobs.json")}: ${message(error)}`, "error");
    }
    return [...session, ...background];
  };

  const label = (row: Row) => `${row.id}  ${row.target.padEnd(7)} ${timingText(row.schedule)}  (${row.state})  ${preview(row.prompt, 50)}`;
  const listText = () => rows().map(label).join("\n") || "No scheduled jobs.";

  const find = (id: string | undefined): Row => {
    const row = rows().find((candidate) => candidate.id === id);
    if (!row) throw new Error(id ? `No scheduled job "${id}".` : "Missing job id.");
    return row;
  };

  // Actions ------------------------------------------------------------------------------------

  /**
   * Grammar first, then at most one model request outside the conversation. Confirm any
   * interpretation or unbounded recurrence exactly once, with the actual proposed slots.
   */
  const resolve = async (text: string, current: ExtensionContext, target: string): Promise<{ schedule: Schedule; prompt: string } | undefined> => {
    let now = Date.now();
    let proposed: Schedule;
    let prompt: string;
    try {
      const parsed = parseTiming(text, now);
      if (!parsed.rest) throw new Error(`Missing prompt.\n${USAGE}`);
      proposed = parsed.schedule;
      prompt = parsed.rest;
      if (proposed.kind === "once" || proposed.until !== undefined) return { schedule: proposed, prompt };
      if (!current.hasUI) throw new Error('Schedules with no end date require interactive confirmation. Add a duration, e.g. "every 5m for 1h check CI".');
    } catch (error) {
      const model = current.model;
      if (!(error instanceof UnknownTimingError) || !current.hasUI || !model) throw error;
      // A single word ("lsit", or nothing at all) holds no timing and task worth a model call.
      if (text.split(/\s+/).filter(Boolean).length < 2) throw new Error(`${message(error)}\n${USAGE}`);
      notify(`Reading the schedule with ${model.name || model.id}…`);
      const interpreted = await interpretSchedule(current.modelRegistry, model, text, now, AbortSignal.timeout(INTERPRET_TIMEOUT_MS));
      now = Date.now();
      let parsed: { schedule: Schedule; rest: string };
      try { parsed = parseTiming(interpreted.timing, now); } catch (error) { throw new Error(`The model suggested "${interpreted.timing}": ${message(error)}`); }
      if (parsed.rest) throw new Error(`The model suggested an invalid timing: "${interpreted.timing}".`);
      proposed = parsed.schedule;
      prompt = interpreted.prompt;
    }
    const first = nextRun(proposed, now);
    const runs = upcoming(proposed, now, proposed.kind === "once" ? 1 : 3);
    const confirmed = await current.ui.confirm(`Schedule in ${target}?`, `${timingText(proposed, now)}\n${proposed.kind === "once" ? "Runs" : "Next runs"}: ${runs.join(", ")}\nPrompt: ${prompt}`);
    if (!confirmed) return undefined;
    // Re-parsing would silently move relative times and interval anchors to confirmation time.
    if (first === undefined || first <= Date.now()) throw new Error("The proposed time has already passed. Schedule again.");
    return { schedule: proposed, prompt };
  };

  const addSession = async (text: string, current: ExtensionContext) => {
    const resolved = await resolve(text, current, "this session");
    if (!resolved) return;
    const { schedule: timing, prompt } = resolved;
    const now = Date.now();
    checkPrompt(pi, prompt);
    const job = { id: newId(), prompt, schedule: timing, createdAt: now };
    sessionJobs.add(job);
    // Pi writes the session file only once it has a conversation; until then the job lives in memory.
    const unsaved = !current.sessionManager.getSessionFile() ? "\nThis ephemeral session cannot be resumed."
      : current.sessionManager.getEntries().some((entry) => entry.type === "message" && (entry.message.role === "user" || entry.message.role === "assistant")) ? ""
      : "\nThis session is not saved until its first message: closing Pi before then loses the job.";
    notify(`Scheduled ${job.id} in this session: ${scheduleText(timing, now)}\nPrompt: ${preview(prompt, 80)}${unsaved}`);
  };

  const addBackground = async (text: string, current: ExtensionContext) => {
    let rest = text;
    let catchUp = true;
    let timeoutSec = DEFAULT_TIMEOUT_SEC;
    let tools: string | undefined;
    for (let option = BG_OPTION.exec(rest); option; option = BG_OPTION.exec(rest)) {
      rest = rest.slice(option[0].length);
      if (option[1] === "no-catchup") { catchUp = false; continue; }
      const value = /^(\S+)\s*/.exec(rest);
      if (!value) throw new Error(`--${option[1]} needs a value.`);
      rest = rest.slice(value[0].length);
      if (option[1] === "tools") tools = value[1];
      else {
        const ms = parseDuration(value[1]);
        if (!ms || Math.ceil(ms / 1000) * 1000 > 2_147_483_647) throw new Error(`Invalid --timeout "${value[1]}"; use 1s to 2147483s.`);
        timeoutSec = Math.ceil(ms / 1000);
      }
    }
    if (!rest) throw new Error(USAGE);
    const resolved = await resolve(rest, current, "background");
    if (!resolved) return;
    const { schedule: timing, prompt } = resolved;
    checkPrompt(pi, prompt);
    // An option after the timing would otherwise become prompt text, and --tools would be lost.
    if (BG_OPTION.test(prompt)) throw new Error(`Put options before the timing: /schedule bg ${prompt.split(/\s+/)[0]} … <timing> <prompt>`);
    const now = Date.now();
    if (nextRun(timing, now) === undefined) throw new Error("That time has already passed.");
    // Pin the model in use now: launchd runs would otherwise follow whatever the default becomes.
    const model = current.model ? `${current.model.provider}/${current.model.id}:${pi.getThinkingLevel()}` : undefined;
    const job: BackgroundJob = { id: newId(), prompt, cwd: current.cwd, schedule: timing, enabled: true, catchUp, timeoutSec, model, tools, createdAt: now };
    const lines = [
      `Scheduled ${job.id} in background: ${scheduleText(timing, now)}`,
      `Prompt: ${preview(prompt, 80)}`,
      `cwd ${current.cwd}${model ? `, ${model}` : ""}, tools ${tools ?? "default"}, timeout ${formatDuration(timeoutSec * 1000)}${catchUp ? "" : ", no catch-up"}`,
    ];
    // Background runs get no API keys from the environment (see ENV_KEYS).
    let source: string | undefined;
    try { source = current.model ? current.modelRegistry.getProviderAuthStatus(current.model.provider).source : undefined; } catch { /* no registry */ }
    if (source === "environment") lines.push(`Warning: ${current.model?.provider} authenticates from an environment variable, which background runs do not get. Use /login or store the key in auth.json.`);
    updateBackground((existing) => [...existing, job]);
    // One notification: a second one would replace the first before it is read.
    try {
      const agent = await syncAgent(true);
      if (agent) lines.push(agent);
      notify(lines.join("\n"), source === "environment" ? "warning" : "info");
    } catch (error) {
      notify(`${lines.join("\n")}\nThe launchd agent failed: ${message(error)}. Run /schedule doctor.`, "error");
    }
  };

  const runNow = async (row: Row, menus?: string[]) => {
    if (!row.bg) return sessionJobs.run(row.id, menus);
    checkPrompt(pi, row.prompt);
    runBackgroundNow(row.id);
  };

  const remove = async (row: Row) => {
    if (row.bg) {
      updateBackground((existing) => existing.filter((job) => job.id !== row.id));
      const agent = await syncAgent(false).catch((error: unknown) => `launchd: ${message(error)}`);
      notify(`Removed ${row.id}.${agent ? ` ${agent}.` : ""}`);
      return;
    }
    sessionJobs.remove(row.id);
    notify(`Removed ${row.id}.`);
  };

  const setPaused = async (row: Row, paused: boolean) => {
    const now = Date.now();
    if (row.bg) {
      // resumedAt skips recurring slots that passed while paused. A one-shot keeps its slot: it
      // runs on resume if still within catch-up, or is recorded as missed.
      updateBackground((existing) => {
        if (!existing.some((job) => job.id === row.id)) throw new Error(`Schedule ${row.id} has ended or was removed.`);
        return existing.map((job) => job.id !== row.id ? job
          : paused ? { ...job, enabled: false }
          : { ...job, enabled: true, ...(job.schedule.kind === "once" ? {} : { resumedAt: now }) });
      });
      const agent = await syncAgent(false).catch((error: unknown) => `launchd: ${message(error)}`);
      if (agent) { notify(`${paused ? "Paused" : "Resumed"} ${row.id}. ${agent}.`); return; }
    } else sessionJobs.setPaused(row.id, paused, now);
    notify(`${paused ? "Paused" : "Resumed"} ${row.id}.`);
  };

  const showLog = (row: Row) => {
    if (!row.bg) { notify(`${row.id} runs in this conversation; its prompts are in the transcript.`); return; }
    const now = Date.now();
    const runs = readRuns(dir, row.id, 10);
    const lines = runs.map((run) => `${formatTime(run.startedAt, now)}  ${run.status.padEnd(7)} ${run.sessionId ? `pi --session ${run.sessionId}` : ""}\n  ${preview(run.output ?? "", 160)}`);
    notify(`${row.id} (${row.bg.cwd})\n${lines.join("\n") || "No runs yet."}`);
  };

  const openLastRun = async (row: Row, current: ExtensionCommandContext) => {
    const path = row.bg && row.lastSessionId ? SessionManager.findById(row.bg.cwd, row.lastSessionId) : undefined;
    if (!path) { notify(`No saved session for the last run of ${row.id}.`, "warning"); return; }
    await current.switchSession(path);
  };

  const doctor = async () => {
    const path = plistPath(dir);
    const lines = [`store: ${dir}`, `plist: ${path} (${existsSync(path) ? "present" : "missing"})`, `launchd: ${manageAgent ? await agentStatus(dir) : "disabled"}`];
    try {
      const sync = await syncAgent(true);
      if (sync) lines.push(`repaired: ${sync}`);
    } catch (error) { lines.push(`repair failed: ${message(error)}`); }
    try {
      const tail = readFileSync(join(dir, "logs", "dispatch.log"), "utf8").trimEnd().split("\n").slice(-5);
      lines.push("dispatch.log:", ...tail.map((line) => `  ${line}`));
    } catch { lines.push("dispatch.log: empty"); }
    notify(lines.join("\n"));
  };

  const manage = async (current: ExtensionCommandContext) => {
    const all = rows();
    if (!current.hasUI || !all.length) { notify(all.length ? listText() : `No scheduled jobs.\n${USAGE}`); return; }
    const labels = all.map(label);
    const listTitle = "Scheduled jobs";
    const picked = await current.ui.select(listTitle, labels);
    const chosen = picked === undefined ? undefined : all[labels.indexOf(picked)];
    if (!chosen) return;
    const actions = ["Run now", chosen.paused ? "Resume" : "Pause", "Delete", ...(chosen.bg ? ["Show runs"] : []), ...(chosen.lastSessionId ? ["Open last run session"] : [])];
    const actionTitle = `${chosen.id}: ${preview(chosen.prompt, 60)}`;
    const action = await current.ui.select(actionTitle, actions);
    if (action === undefined) return;
    // Look the job up again: it may have fired or been removed while the menus were open.
    const row = find(chosen.id);
    if (action === "Run now") await runNow(row, [listTitle, actionTitle]);
    else if (action === "Pause" || action === "Resume") await setPaused(row, action === "Pause");
    else if (action === "Delete") await remove(row);
    else if (action === "Show runs") showLog(row);
    else if (action === "Open last run session") await openLastRun(row, current);
  };

  // Lifecycle ----------------------------------------------------------------------------------

  pi.on("session_start", (event, current) => {
    ctx = current;
    sessionJobs.start(current, event.reason);
    // Self-heal the LaunchAgent (e.g. after an nvm upgrade moved node) once per interactive Pi start.
    if (current.mode === "tui" && event.reason === "startup") {
      syncAgent(false).then((result) => { if (result) notify(`Schedule: ${result}.`); }, (error: unknown) => notify(`Schedule: launchd agent: ${message(error)}`, "warning"));
    }
  });

  pi.on("session_shutdown", () => {
    sessionJobs.shutdown();
    try { if (ctx?.hasUI) ctx.ui.setStatus("schedule", undefined); } catch { /* stale ctx */ }
    ctx = undefined;
  });

  pi.registerCommand("schedule", {
    description: "Schedule prompts: /schedule [bg] <timing> <prompt> | list | run|rm|pause|resume|log <id> | doctor",
    getArgumentCompletions: (prefix): AutocompleteItem[] | null => {
      const parts = prefix.split(/\s+/);
      if (parts.length === 1) {
        const matches = SUBCOMMANDS.filter((name) => name.startsWith(parts[0]));
        return matches.length ? matches.map((name) => ({ value: name, label: name })) : null;
      }
      if (parts.length === 2 && ID_COMMANDS.has(parts[0])) {
        const matches = rows().filter((row) => row.id.startsWith(parts[1]));
        return matches.length ? matches.map((row) => ({ value: `${parts[0]} ${row.id}`, label: row.id, description: `${row.target} ${preview(row.prompt, 40)}` })) : null;
      }
      return null;
    },
    handler: async (args, current) => {
      ctx = current;
      const text = args.trim();
      const [command = "", id] = text.split(/\s+/);
      try {
        switch (command) {
          case "": await manage(current); break;
          case "list": notify(listText()); break;
          case "bg": await addBackground(text.slice(2).trim(), current); break;
          case "doctor": await doctor(); break;
          case "run": await runNow(find(id)); break;
          case "deliver": sessionJobs.deliver(id); break; // Disposable internal receipt, never a user prompt.
          case "rm": await remove(find(id)); break;
          case "pause": await setPaused(find(id), true); break;
          case "resume": await setPaused(find(id), false); break;
          case "log": showLog(find(id)); break;
          default: await addSession(text, current);
        }
      } catch (error) {
        notify(message(error), "error");
      }
    },
  });
}
