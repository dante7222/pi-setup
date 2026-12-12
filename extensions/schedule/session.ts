// Session jobs are local to one Pi conversation, across all of its /tree branches.
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { setImmediate as nextTurn, setTimeout as delay } from "node:timers/promises";
import type { ExtensionAPI, ExtensionContext, SessionStartEvent, UIPromptEndEvent, UIPromptStartEvent } from "@earendil-works/pi-coding-agent";
import { DialogTracker } from "../shared/dialogs.ts";
import { formatTime, nextRun, type Schedule } from "./parse.ts";

const ENTRY = "schedule-jobs";
const TICK_MS = 15_000;
const RESTORE_GRACE_MS = 5 * 60_000;
const PREFLIGHT_MS = 60_000;
const BUSY = "Schedule: wait for an idle session with no pending input, messages or dialogs.";

interface SessionJob {
  id: string;
  prompt: string;
  schedule: Schedule;
  createdAt: number;
  paused?: boolean;
  delivery?: "dispatching" | "failed" | "uncertain";
}
interface LiveJob extends SessionJob { nextAt?: number; attempt?: Attempt }
interface Attempt {
  startedAt: number;
  ticket?: { id: string; previous: LiveJob; manual: boolean };
  matched?: boolean;
  expanded?: string;
}

type Notify = (text: string, type?: "info" | "warning" | "error") => void;

// Pi may not have flushed the session (or created its directory) yet. Resolve the
// existing ancestor so the first snapshot also survives reopening via a symlink.
function canonicalFile(file: string): string {
  const path = resolve(file);
  try { return realpathSync.native(path); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || dirname(path) === path) throw error;
    return join(canonicalFile(dirname(path)), basename(path));
  }
}

/** Pi checks extension commands *before* input handlers when expansion is enabled. */
export function checkPrompt(pi: ExtensionAPI, prompt: string): void {
  if (!prompt.startsWith("/")) return;
  const name = prompt.slice(1).split(" ", 1)[0];
  if (pi.getCommands().some((command) => command.name === name && command.source === "extension")) {
    throw new Error(`Cannot schedule extension command /${name}. Use a prompt, skill or prompt template.`);
  }
}

function isSessionJob(value: unknown): value is SessionJob {
  const job = value as SessionJob | undefined;
  if (!job || typeof job.id !== "string" || typeof job.prompt !== "string" || !job.prompt.trim() || !Number.isFinite(job.createdAt)) return false;
  if (job.delivery !== undefined && !["dispatching", "failed", "uncertain"].includes(job.delivery)) return false;
  const timing = job.schedule;
  if (timing?.kind === "once") return Number.isFinite(timing.at);
  if (timing?.until !== undefined && !Number.isFinite(timing.until)) return false;
  if (timing?.kind === "every") return Number.isFinite(timing.anchor) && Number.isFinite(timing.ms) && timing.ms >= 60_000;
  return timing?.kind === "cron" && typeof timing.expr === "string";
}

export function createSessionJobs(pi: ExtensionAPI, notify: Notify) {
  let ctx: ExtensionContext | undefined;
  let jobs: LiveJob[] = [];
  let timer: NodeJS.Timeout | undefined;
  const dialogs = new DialogTracker();
  let closing: Promise<void> | undefined;
  let inputs: number[] = [];
  // The void API provides neither a receipt nor an error callback. Follow just this call's
  // async chain through expansion and acceptance, not another prompt with identical text.
  const dispatch = new AsyncLocalStorage<Attempt>();

  const ownerFile = (current: ExtensionContext) => {
    const file = current.sessionManager.getSessionFile();
    return file ? canonicalFile(file) : null;
  };

  const commit = (next: LiveJob[], persist = true) => {
    if (!ctx) throw new Error("This session is closed.");
    if (persist) pi.appendEntry(ENTRY, {
      ownerSessionId: ctx.sessionManager.getSessionId(),
      ownerSessionFile: ownerFile(ctx),
      jobs: next.map(({ nextAt: _, attempt: _attempt, ...job }) => job),
    });
    jobs = next;
    if (jobs.some((job) => job.delivery === "dispatching" || (!job.delivery && !job.paused && job.nextAt !== undefined))) {
      timer ??= setInterval(tick, TICK_MS).unref();
    } else {
      clearInterval(timer);
      timer = undefined;
    }
    try { if (ctx.hasUI) ctx.ui.setStatus("schedule", jobs.length ? `schedule ${jobs.length}` : undefined); } catch { /* stale UI */ }
  };

  const find = (id: string) => {
    const job = jobs.find((candidate) => candidate.id === id);
    if (!job) throw new Error(`No scheduled job "${id}"; it may have just run.`);
    return job;
  };
  const replace = (job: LiveJob) => commit(jobs.map((candidate) => candidate.id === job.id ? job : candidate));
  const remove = (id: string) => commit(jobs.filter((job) => job.id !== id));

  // Keep the receipt valid after a timeout, but only until this job is retried or removed.
  const attemptedJob = () => {
    const attempt = dispatch.getStore();
    return attempt && jobs.find((job) => job.attempt === attempt);
  };

  function observeDialog(opening: boolean, event: UIPromptStartEvent | UIPromptEndEvent) {
    if (!dialogs.active) inputs = inputs.filter((deadline) => deadline > Date.now());
    dialogs.observe(opening, event);
    if (dialogs.active) return;
    // Waiting for the user is not preflight time. The input handler may now await
    // further work before Pi marks the run active.
    inputs = inputs.map(() => Date.now() + PREFLIGHT_MS);
    // Pi emits this before the dialog's awaiting caller continues. Let that continuation
    // start a prompt (or open another dialog) before checking whether the session is free.
    const turn = nextTurn();
    closing = turn;
    void turn.then(() => { if (closing === turn) closing = undefined; });
  }
  pi.on("ui_prompt_start", (event) => observeDialog(true, event));
  pi.on("ui_prompt_end", (event) => observeDialog(false, event));
  pi.on("input", (event) => {
    // Follow-ups sent by another hook can inherit our async chain. They belong to
    // the already-started run, not to the receipt for its starting prompt.
    if (event.streamingBehavior) return;
    const job = attemptedJob();
    if (job?.attempt && event.source === "extension") {
      // A nested send or a different input intercepted in this chain is ambiguous.
      job.attempt.matched = job.attempt.matched === undefined && event.text === job.prompt;
    } else {
      // isIdle() is still true during input hooks and auth. A handled/rejected input has
      // no matching start event, so bound the hold instead of wedging the scheduler.
      if (!dialogs.active) inputs = inputs.filter((deadline) => deadline > Date.now());
      inputs.push(Date.now() + PREFLIGHT_MS);
    }
  });
  pi.on("before_agent_start", (event) => {
    if (event.messageType !== "user") return;
    const job = attemptedJob();
    if (job?.attempt) job.attempt.expanded = event.prompt;
    else inputs.shift();
  });
  pi.on("message_end", ({ message }) => {
    if (message.role !== "user") return;
    const job = attemptedJob();
    if (!job?.attempt?.matched || job.attempt.expanded === undefined) return;
    const text = typeof message.content === "string" ? message.content : message.content.find((part) => part.type === "text")?.text;
    if (text !== job.attempt.expanded) return;
    const nextAt = nextRun(job.schedule, Date.now());
    if (job.schedule.kind === "once" || nextAt === undefined) remove(job.id);
    else replace({ ...job, nextAt, delivery: undefined, attempt: undefined });
  });

  const ready = (sending?: LiveJob) => ctx && !dialogs.active && !closing && !jobs.some((job) => job !== sending && job.delivery === "dispatching")
    && !inputs.some((deadline) => deadline > Date.now()) && ctx.isIdle() && !ctx.hasPendingMessages();
  const send = (job: LiveJob, manual = false) => {
    const ticket = { id: randomUUID(), previous: job, manual };
    const sending: LiveJob = { ...job, delivery: "dispatching", attempt: { startedAt: Date.now(), ticket } };
    replace(sending); // Persist before handing off, including manual runs.
    try {
      // Pi reports idle inside agent_settled, but defers prompts until *all* hooks
      // finish, losing their async context. Defer a disposable command instead.
      pi.sendUserMessage(`/schedule deliver ${ticket.id}`, { expandPromptTemplates: true });
    } catch (error) {
      if (jobs.includes(sending)) replace({ ...job, delivery: "failed", attempt: undefined });
      throw error;
    }
  };

  const deliver = (id: string | undefined) => {
    if (!id) return;
    const job = jobs.find((candidate) => candidate.delivery === "dispatching" && candidate.attempt?.ticket?.id === id);
    const attempt = job?.attempt;
    if (!job || !attempt?.ticket) return;
    const { previous, manual } = attempt.ticket;
    attempt.ticket = undefined; // Only the first invocation may submit the payload.
    if (!ready(job)) {
      replace(previous);
      if (manual) throw new Error(BUSY);
      return;
    }
    attempt.startedAt = Date.now();
    try {
      checkPrompt(pi, job.prompt); // Commands may have changed since the job was saved.
      // No deliverAs: a race with a user prompt must not queue work into that turn.
      dispatch.run(attempt, () => pi.sendUserMessage(job.prompt, { expandPromptTemplates: true }));
    } catch (error) {
      if (jobs.includes(job)) replace({ ...job, delivery: "failed", attempt: undefined });
      throw error;
    }
  };

  function tick(): void {
    try {
      const now = Date.now();
      const pending = jobs.find((job) => job.delivery === "dispatching");
      if (pending?.attempt && now - pending.attempt.startedAt >= PREFLIGHT_MS) {
        // An expired command is harmless: no prompt has been handed off and a
        // late invocation no longer matches. Only actual sends can be uncertain.
        if (pending.attempt.ticket) {
          const { previous, manual } = pending.attempt.ticket;
          replace(previous);
          if (manual) notify(`Schedule ${pending.id}: run expired before sending. Try /schedule run ${pending.id} again.`, "warning");
          return;
        }
        replace({ ...pending, delivery: "uncertain" });
        notify(`Schedule ${pending.id}: delivery uncertain. Check the transcript before retrying with /schedule run ${pending.id}.`, "warning");
        return;
      }
      if (!ready()) return;
      // One per tick, earliest first, so a frequent job cannot starve an overdue one.
      const due = jobs.filter((job) => !job.delivery && !job.paused && job.nextAt !== undefined && job.nextAt <= now).sort((a, b) => a.nextAt! - b.nextAt!)[0];
      if (due) send(due);
    } catch (error) {
      notify(`Schedule: ${error instanceof Error ? error.message : String(error)}`, "error");
    }
  }

  const start = (current: ExtensionContext, reason: SessionStartEvent["reason"]) => {
    ctx = current;
    const sm = current.sessionManager;
    const latest = sm.getEntries().findLast((entry) => entry.type === "custom" && entry.customType === ENTRY);
    if (latest?.type !== "custom") return;
    const data = latest.data as { ownerSessionId?: unknown; ownerSessionFile?: unknown; jobs?: unknown } | undefined;
    if (!data || !Array.isArray(data.jobs) || !data.jobs.length) return;
    // CLI --fork copies history before startup. A parent header alone isn't enough to
    // reject a snapshot: a child can create its own jobs and later resume them.
    const legacy = !("ownerSessionId" in data) && !("ownerSessionFile" in data);
    const header = sm.getHeader();
    const file = ownerFile(current);
    // A copied session may reference an inaccessible original. An unverifiable
    // path must not match even an in-memory session (whose path is null).
    let savedFile = data.ownerSessionFile;
    if (typeof savedFile === "string") {
      try { savedFile = canonicalFile(savedFile); } catch { savedFile = undefined; }
    }
    const owned = legacy ? header?.id === sm.getSessionId() && !header.parentSession && !!file
      : data.ownerSessionId === sm.getSessionId() && savedFile === file;
    if (reason === "fork" || !owned) {
      commit([]);
      notify("Schedule: session jobs stay with the original session, not this fork or copy.", "warning");
      return;
    }
    const now = Date.now();
    const restored: LiveJob[] = [];
    const dropped: string[] = [];
    let changed = legacy || data.ownerSessionFile !== file;
    for (const job of data.jobs.filter(isSessionJob)) {
      // No proof of acceptance after a crash/reload. Never auto-replay or age out an attempt.
      if (job.delivery) {
        if (job.delivery === "dispatching") changed = true;
        restored.push({ ...job, delivery: job.delivery === "dispatching" ? "uncertain" : job.delivery });
        continue;
      }
      if (job.schedule.kind === "once" && job.schedule.at < now - RESTORE_GRACE_MS) {
        dropped.push(job.id);
        continue;
      }
      const nextAt = job.schedule.kind === "once" ? job.schedule.at : nextRun(job.schedule, now);
      if (nextAt !== undefined) restored.push({ ...job, nextAt });
    }
    commit(restored, changed || restored.length !== data.jobs.length);
    if (dropped.length) notify(`Schedule: dropped one-shot jobs that passed while the session was closed: ${dropped.join(", ")}`, "warning");
    if (jobs.some((job) => job.delivery)) notify("Schedule: failed or uncertain delivery. Check /schedule list and the transcript before retrying.", "warning");
    else if (jobs.length && reason !== "reload") notify(`Schedule: ${jobs.length} session job(s) active. /schedule to manage.`);
  };

  return {
    start,
    deliver,
    shutdown() {
      clearInterval(timer);
      timer = undefined;
      inputs = [];
      dialogs.clear();
      closing = undefined;
      jobs = [];
      ctx = undefined;
      dispatch.disable();
    },
    list(now: number) {
      return jobs.map((job) => ({
        id: job.id, target: "session" as const, prompt: job.prompt, schedule: job.schedule, paused: !!job.paused,
        state: job.delivery === "dispatching" ? job.delivery
          : job.delivery ? `${job.delivery}; check transcript before /schedule run ${job.id}`
          : job.paused && job.schedule.kind !== "once" && job.schedule.until !== undefined && nextRun(job.schedule, now) === undefined ? "done"
          : job.paused ? "paused" : job.nextAt === undefined ? "done" : job.nextAt <= now ? "due" : `next ${formatTime(job.nextAt, now)}`,
      }));
    },
    add(job: SessionJob) {
      const nextAt = nextRun(job.schedule, job.createdAt);
      if (nextAt === undefined) throw new Error("That time has already passed.");
      commit([...jobs, { ...job, nextAt }]);
    },
    async run(id: string, menus?: string[]) {
      const dismissed = menus && dialogs.closingMenus(menus);
      if (dismissed) await Promise.race([dismissed, delay(1000, undefined, { ref: false })]);
      if (closing) await closing;
      if (!ready()) throw new Error(BUSY);
      send(find(id), true);
    },
    remove(id: string) {
      if (find(id).delivery === "dispatching") throw new Error(`Schedule ${id} is still dispatching.`);
      remove(id);
    },
    setPaused(id: string, paused: boolean, now: number) {
      const job = find(id);
      if (job.delivery) throw new Error(`Schedule ${id}: ${job.delivery}. Check /schedule list.`);
      const nextAt = !paused && job.schedule.kind !== "once" ? nextRun(job.schedule, now) : job.nextAt;
      if (nextAt === undefined) throw new Error(`Schedule ${id} has ended.`);
      replace({ ...job, paused, nextAt });
    },
  };
}
