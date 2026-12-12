import type { RpcResponse, SessionStats } from "@earendil-works/pi-coding-agent";
import { reportUsage } from "./accounting.ts";
import { WorkerQueue } from "./queue.ts";
import { compactMarker, truncateBody, truncateError } from "./report.ts";
import { holdSessionDir, saveReport } from "./retention.ts";
import { RpcProcess, RpcTimeoutError, type Invocation, type RpcEvent } from "./rpc.ts";
import { busyName, NAME, rpcArgs, systemPrompt, type Task } from "./tasks.ts";
import { isPreflightCharge, Worker, type EndReason, type Limits, type Outcome, type Report, type Run, type Steer } from "./worker.ts";

export { MAX_RETAINED_SESSIONS, MAX_SESSION_AGE_MS, pruneSubagentDirs } from "./retention.ts";
export { classify, Worker, type Limits, type Report, type WorkerState } from "./worker.ts";

/** Total inserted by all unescaped report references in one task or message. */
export const MAX_EXPAND_CHARS = 4000;

export const DEFAULT_LIMITS: Limits = {
  maxRunning: 6, runTimeoutMs: 30 * 60_000, wrapUpMs: 5 * 60_000, idleMs: 10 * 60_000, abortGraceMs: 10_000, steerReplyMs: 15_000,
  maxIdle: 4, maxTurns: 150, wrapUpTurns: 10, closeGraceMs: 5000,
};

export type WorkerUsage = Pick<Report, "name" | "state" | "provider" | "model" | "usage" | "byModel">;

export interface ManagerHooks {
  /** A run finished or a pending message delivery failed; its report is in the outbox. */
  report(report: Report): void;
  /** A steer incurred charges without starting a run or producing a delivery notice. */
  usage?(record: WorkerUsage): void;
  changed(): void;
}

type PromptReply = Extract<RpcResponse, { command: "prompt"; success: true }>["data"];
type ForkMessages = Extract<RpcResponse, { command: "get_fork_messages"; success: true }>["data"];

/** `{report:name}` in a task or message; a leading backslash keeps it as text. */
const REPORT_REF = new RegExp(`(\\\\?)\\{report:(${NAME})\\}`, "g");

/** Pi's command, skill and template handling all require a leading slash. */
function plain(message: string): string {
  return message.startsWith("/") ? ` ${message}` : message;
}

/**
 * Owns all workers of one parent session. Each `pi --mode rpc` child keeps a
 * session file, so a send can revive it after idle shutdown. A run lasts from
 * startRun (or an unsolicited agent_start) through settlement, process exit or
 * prompt failure. Only finish publishes its report. Detached RPCs are ignored.
 */
export class SubagentManager {
  readonly workers = new Map<string, Worker>();
  /** Reports not yet consumed by `wait` or taken by the host for delivery. */
  readonly outbox: Report[] = [];
  private readonly queue: WorkerQueue;
  private batches = 0;
  private spawned = 0;
  /** Every launched process until it is closed, also after its worker let go of it. */
  private readonly processes = new Set<RpcProcess>();
  private readonly waiters = new Set<() => void>();
  private disposed = false;
  private readonly dir: string;
  private releaseDir?: () => void;
  private readonly env: NodeJS.ProcessEnv;
  private hooks: ManagerHooks;
  private readonly promptExtension: string;
  private readonly invocation: Invocation | undefined;
  readonly limits: Limits;

  constructor(options: { dir: string; env: NodeJS.ProcessEnv; hooks: ManagerHooks; promptExtension: string; limits?: Partial<Limits>; invocation?: Invocation }) {
    this.dir = options.dir;
    this.env = options.env;
    this.hooks = options.hooks;
    this.promptExtension = options.promptExtension;
    this.invocation = options.invocation;
    this.limits = { ...DEFAULT_LIMITS, ...options.limits };
    this.queue = new WorkerQueue(this.workers, this.limits, () => this.hooks.changed());
  }

  /** Replace host callbacks, e.g. after an extension reload. */
  setHooks(hooks: ManagerHooks): void { this.hooks = hooks; }

  get running(): number { return this.queue.running; }

  /** Names that a new `run` may not take: workers that are queued, running, or may still start a run. */
  busyNames(): Set<string> {
    return new Set([...this.workers.values()].filter((worker) => worker.busy).map((worker) => worker.task.name));
  }

  /** Start new workers. A finished worker with the same name is replaced; its session file stays on disk. */
  spawn(tasks: readonly Task[]): Worker[] {
    if (this.disposed) throw new Error("Subagents are shut down for this session.");
    const busy = this.busyNames();
    const clash = tasks.find((task) => busy.has(task.name));
    if (clash) throw new Error(busyName(clash.name));
    // Before same-name workers are replaced: a task may cite the report of the worker it replaces.
    const expanded = tasks.map((task) => ({ ...task, task: this.expand(task.task) }));
    for (const task of expanded) {
      const old = this.workers.get(task.name);
      if (!old) continue;
      this.queue.release(old);
      // Delivered later, its reports would read as the new worker's. A cancellation only
      // repeats what the parent asked for; the others are marked.
      this.take((report) => report.sessionId === old.sessionId && report.state === "cancelled");
      for (const report of this.outbox) if (report.sessionId === old.sessionId) report.replaced = true;
    }
    const batch = ++this.batches;
    const created = expanded.map((task) => {
      // The counter keeps a name that is reused within one millisecond from reopening the old session.
      const worker = new Worker(task, `sub-${task.name}-${Date.now().toString(36)}${(this.spawned++).toString(36)}`);
      this.workers.set(task.name, worker);
      this.queue.enqueue(worker, batch);
      return worker;
    });
    this.schedule();
    this.hooks.changed();
    return created;
  }

  /**
   * Replace each `{report:name}` with that subagent's latest report, so results pass
   * between subagents without the parent reading and restating them.
   */
  expand(text: string): string {
    const refs: Array<{ report: Report; prefix: string; minimum: number; body: string }> = [];
    const suffix = "\n</report>";
    const tooMany = `Report references exceed the ${MAX_EXPAND_CHARS}-character budget. Use fewer {report:name} references or split them across messages.`;
    let budget = MAX_EXPAND_CHARS;
    for (const [, escaped, name] of text.matchAll(REPORT_REF)) {
      if (escaped) continue;
      const report = this.workers.get(name)?.report;
      if (!report) throw new Error(`{report:${name}}: "${name}" has no finished report. For the literal text write \\{report:${name}}.`);
      const state = report.state === "done" ? "" : ` state="${report.state}"`;
      const error = state && (report.error || !report.text) ? `error: ${truncateError(report.error || "No report text.")}` : "";
      const partial = report.partial ? ' partial="true"' : "";
      const overlap = Object.keys(report.overlaps ?? {}).length ? ' overlap="true"' : "";
      const prefix = `<report from="${name}"${state}${partial}${overlap}>\n${error}${error && report.text ? "\n" : ""}`;
      // Reserve either the full body or truncateBody's smallest intact file pointer/notice.
      const minimum = Math.min(report.text.length, compactMarker(report.path).length);
      budget -= prefix.length + suffix.length + minimum;
      if (budget < 0) throw new Error(tooMany);
      refs.push({ report, prefix, minimum, body: "" });
    }
    // Share what's left, letting short bodies donate their unused space.
    let left = refs.length;
    for (const ref of [...refs].sort((a, b) => (a.report.text.length - a.minimum) - (b.report.text.length - b.minimum))) {
      const limit = ref.minimum + Math.floor(budget / left--);
      ref.body = truncateBody(ref.report.text, limit, ref.report.path);
      budget -= ref.body.length - ref.minimum;
    }
    let index = 0;
    return text.replace(REPORT_REF, (match, escaped: string) => {
      if (escaped) return match.slice(1);
      const ref = refs[index++];
      return ref.prefix + ref.body + suffix;
    });
  }

  get(name: string): Worker {
    const worker = this.workers.get(name);
    if (!worker) throw new Error(`No subagent named "${name}". Known: ${[...this.workers.keys()].join(", ") || "none"}.`);
    return worker;
  }

  /** Steer an active worker or queue a continuation. A prompt crossing settlement
   * can compact for minutes; after steerReplyMs or abort, delivery is still pending. */
  async send(name: string, message: string, signal?: AbortSignal): Promise<"steered" | "queued" | "started" | "pending"> {
    if (this.disposed) throw new Error("Subagents are shut down for this session.");
    const worker = this.get(name);
    if (!message.trim()) throw new Error("send requires a nonempty message.");
    const text = this.expand(message);
    const steer = worker.offer(text);
    if (!steer) {
      if (worker.busy) return "queued";
      this.queue.enqueue(worker, ++this.batches);
      this.schedule();
      this.hooks.changed();
      return worker.run ? "started" : "queued";
    }

    const reply = this.submitSteer(worker, text, steer);
    let cleanup: (() => void) | undefined;
    const pending = new Promise<"pending">((resolve) => {
      const defer = () => { steer.pending = true; resolve("pending"); };
      const handle = setTimeout(defer, this.limits.steerReplyMs).unref();
      cleanup = () => { clearTimeout(handle); signal?.removeEventListener("abort", defer); };
      signal?.addEventListener("abort", defer, { once: true });
      if (signal?.aborted) defer();
    });
    try { return await Promise.race([reply, pending]); } finally { cleanup?.(); }
  }

  private async submitSteer(worker: Worker, text: string, steer: Steer): Promise<"started" | "steered"> {
    const { rpc, target } = steer;
    let failure: string | undefined;
    try {
      // Unlike a bare steer, this starts a run if settlement beat the prompt to Pi.
      const data = await rpc.request<PromptReply>({ type: "prompt", message: plain(text), streamingBehavior: "steer" }, this.limits.runTimeoutMs);
      if (steer.cancelled !== undefined) throw new Error(steer.cancelled);
      // Check the original run: it can settle before a late queued/started reply during EOF.
      if (target.phase.kind === "stopping") throw new Error(`Run ended before delivery: ${target.phase.reason.error}`);
      if (data.disposition === "handled") throw new Error("A worker extension consumed the message; it did not reach the subagent.");
      if (data.disposition !== "started") return "steered";
      // agent_start may arrive later, or a whole buffered run may already be over.
      if (worker.rpc === rpc && !worker.run && worker.runs === steer.runsBefore) this.beginRun(worker);
      return "started";
    } catch (error) {
      if (error instanceof RpcTimeoutError && worker.rpc === rpc) {
        // A missing response is not a rejection: Pi could still start the prompt.
        // Keep the reservation until it exits, even if the original run settled.
        void rpc.close();
        await rpc.exited;
      }
      if (steer.cancelled !== undefined) throw new Error(`Send cancelled: ${steer.cancelled}`);
      failure = error instanceof Error ? error.message : String(error);
      throw error;
    } finally {
      // beginRun adopts the preflight. A queued, refused or cancelled steer can
      // leave charges behind with no new run to carry them into the parent.
      const { preflight } = steer;
      const billing = preflight && reportUsage(preflight, worker.billingModel ?? worker.task.model);
      let notice: Report | undefined;
      if (!this.disposed && failure !== undefined && steer.pending) {
        notice = {
          name: worker.task.name, sessionId: worker.sessionId, batch: ++this.batches,
          state: "failed", text: "", seconds: 0, tokens: preflight?.tokens ?? 0, cost: preflight?.cost ?? 0, ...billing,
          error: `Pending message delivery failed (not a run result): ${failure}`,
        };
        this.outbox.push(notice);
      }
      worker.steer = undefined;
      this.reconcile(worker, !!worker.pendingPrompt);
      if (notice) this.hooks.report(notice);
      else if (!this.disposed && billing?.usage) {
        const state = steer.cancelled !== undefined ? "cancelled" : failure !== undefined ? "failed" : "done";
        this.hooks.usage?.({ name: worker.task.name, state, ...billing });
      }
    }
  }

  stop(names: readonly string[], reason = "Stopped by parent."): string[] {
    // Validate first: an unknown name must not leave earlier names stopped without wake/changed.
    const workers = [...new Set(names)].map((name) => this.get(name));
    const stopped = workers.filter((worker) => worker.busy).map((worker) => worker.task.name);
    // end() can synchronously free a slot and dispatch the next queued prompt.
    const active = workers.filter((worker) => worker.state !== "queued");
    for (const worker of workers) if (worker.state === "queued") this.queue.cancel(worker);
    for (const worker of active) {
      if (worker.run || worker.steer) {
        worker.pendingPrompt = "";
        if (worker.steer) worker.steer.cancelled = reason;
        if (worker.run) this.end(worker, { state: "cancelled", error: reason });
        else this.queue.release(worker); // Already settled; abort alone cannot prevent a preflight from starting.
      } else {
        // Nothing to cancel: free the idle process. `send` revives the session.
        this.queue.release(worker);
      }
    }
    if (stopped.length) { this.wake(); this.hooks.changed(); }
    return stopped;
  }

  /**
   * Resolve with undelivered reports for `names` (all workers when empty). By default
   * returns as soon as one exists; with `all`, once none of them is queued, running,
   * or awaiting a steer reply.
   * Either way it returns at the deadline, on abort, or when nothing more can arrive.
   */
  async wait(names: readonly string[], seconds: number, signal?: AbortSignal, all = false): Promise<{ reports: Report[]; pending: string[] }> {
    for (const name of names) this.get(name);
    const targets = (worker: Worker) => names.length === 0 || names.includes(worker.task.name);
    // A named wait targets the current worker only; reports of a replaced same-name worker
    // stay for automatic delivery.
    const matches = (report: Report) => names.length === 0 || (names.includes(report.name) && this.workers.get(report.name)?.sessionId === report.sessionId);
    const pending = () => [...this.workers.values()].filter((worker) => targets(worker) && worker.busy).map((worker) => worker.task.name);
    const deadline = Date.now() + seconds * 1000;
    const satisfied = () => all ? !pending().length : this.outbox.some(matches) || !pending().length;
    while (!satisfied() && Date.now() < deadline && !signal?.aborted && !this.disposed) {
      await new Promise<void>((resolve) => {
        const done = () => { clearTimeout(handle); signal?.removeEventListener("abort", done); this.waiters.delete(done); resolve(); };
        const handle = setTimeout(done, Math.max(0, deadline - Date.now()));
        signal?.addEventListener("abort", done, { once: true });
        this.waiters.add(done);
      });
    }
    return { reports: this.take(matches), pending: pending() };
  }

  /** Hold for siblings, except failures and reports overtaken by a continuation.
   * The latter ship oldest-first with the new result, never after it. */
  isReady(report: Report): boolean {
    if (report.state === "failed" || report.replaced) return true;
    const latest = this.workers.get(report.name)?.report;
    if (latest && latest.sessionId === report.sessionId && latest.batch > report.batch) return true;
    for (const worker of this.workers.values()) {
      if (worker.batch === report.batch && (worker.state === "queued" || worker.state === "running")) return false;
    }
    return true;
  }

  /** Remove and return outbox reports, oldest first. */
  take(filter: (report: Report) => boolean = () => true): Report[] {
    const taken: Report[] = [];
    for (let index = 0; index < this.outbox.length;) {
      if (filter(this.outbox[index])) taken.push(...this.outbox.splice(index, 1));
      else index++;
    }
    return taken;
  }

  /** Stop everything; resolves once worker processes exited or were signalled. */
  dispose(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    this.disposed = true;
    this.queue.clear();
    for (const worker of this.workers.values()) {
      worker.run?.clearTimers();
      if (worker.busy) worker.current = "stopped";
      worker.steer = undefined;
      worker.rpc = undefined;
    }
    this.wake();
    // Include detached processes still closing. The exit hook's single SIGTERM does not end a shutdown.
    return Promise.all([...this.processes].map((rpc) => rpc.close())).then(() => this.releaseDir?.());
  }

  private wake(): void {
    for (const wake of [...this.waiters]) wake();
  }

  /** Both settlement and a steer reply can release the last reservation. Don't
   * dispatch another prompt until both have arrived, in either order. */
  private reconcile(worker: Worker, next: boolean): void {
    if (this.disposed) return;
    if (next && !worker.busy) this.queue.enqueue(worker, ++this.batches);
    this.schedule();
    this.queue.park(worker);
    this.wake();
    this.hooks.changed();
  }

  private schedule(): void {
    while (!this.disposed) {
      const worker = this.queue.next();
      if (!worker) break;
      void this.startRun(worker);
    }
  }

  /** A locally queued prompt already has a batch. A child-initiated run needs its own. */
  private beginRun(worker: Worker, prompt?: string): Run {
    if (prompt === undefined) {
      this.queue.activate(worker);
      worker.batch = ++this.batches;
    }
    const run = worker.begin(prompt);
    const { runTimeoutMs, wrapUpMs } = this.limits;
    run.deadline = setTimeout(() => this.end(worker, { state: "failed", error: `Timed out after ${Math.round(runTimeoutMs / 1000)}s.` }), runTimeoutMs).unref();
    if (wrapUpMs > 0 && runTimeoutMs > wrapUpMs) run.wrapTimer = setTimeout(() => this.wrapUp(worker), runTimeoutMs - wrapUpMs).unref();
    return run;
  }

  /** Ask a run nearing its deadline or turn limit for its report, so the limit does not discard the work. */
  private wrapUp(worker: Worker, limit: "time" | "turn" = "time"): void {
    const rpc = worker.rpc;
    const run = worker.run;
    if (run?.phase.kind !== "active" || !rpc?.alive) return;
    // An ordinary steer can start another run across settlement. Let it reconcile
    // first; after wrap-up is issued, send() queues messages locally instead.
    if (worker.steerInFlight) {
      run.wrapTimer = setTimeout(() => { if (worker.run === run) this.wrapUp(worker, limit); }, 100).unref();
      return;
    }
    run.phase = { kind: "wrapping" };
    void rpc.request({ type: "steer", message: `Your ${limit} limit is almost reached. Stop starting new work and reply now with your final report: what is done, what remains, and any risks.` }, 5000).catch(() => {});
  }

  private async startRun(worker: Worker): Promise<void> {
    const run = this.beginRun(worker, worker.pendingPrompt);
    // Never open a session beside a process that is still shutting down.
    if (worker.rpc && !worker.rpc.alive) this.queue.release(worker);
    if (worker.closing) {
      await worker.closing;
      if (worker.run !== run) return; // stopped while waiting
    }
    if (!worker.rpc?.alive) {
      run.phase = { kind: "starting" };
      try { worker.rpc = this.launch(worker); }
      catch (error) {
        // A synchronous launch failure has no exit event to end the run.
        this.finish(worker, { state: "failed", error: `Could not start worker: ${error instanceof Error ? error.message : String(error)}` });
        return;
      }
    }
    const rpc = worker.rpc;
    // Preflight can include compaction. The run deadline already bounds the whole operation.
    let failure: string;
    try {
      if (run.phase.kind === "starting") {
        // Pi attaches stdin only after session_start. Never buffer a task that
        // could run ahead of an abort/EOF when startup eventually completes.
        // Count actual user entries, not system or custom startup messages.
        const stats = await rpc.request<SessionStats>({ type: "get_session_stats" }, null);
        if (worker.run !== run || !rpc.alive) return;
        worker.userMessages = stats.userMessages;
        const prior = worker.unconfirmed;
        if (!stats.userMessages) worker.restoreTask(run);
        else if (prior && stats.userMessages > prior.before) {
          // Only on uncertain delivery: inspect user text, not the whole transcript.
          // Neither an unrelated startup turn nor an older repeat proves receipt.
          const { messages } = await rpc.request<ForkMessages>({ type: "get_fork_messages" }, null);
          if (worker.run !== run || !rpc.alive) return;
          const recent = messages.slice(prior.before);
          const candidates = prior.initial ? [prior.prompt, worker.task.task] : [prior.prompt];
          const saved = candidates.find((prompt) => recent.some(({ text }) => text === plain(prompt)));
          if (saved) worker.recoverReceipt(run, saved);
        }
        run.phase = { kind: "preflight" };
      }
      // Only the run deadline closes the child. A competing RPC timer could
      // discard the acceptance of a prompt Pi persists during abort/EOF.
      const { disposition } = await rpc.request<PromptReply>({ type: "prompt", message: plain(worker.submit(run)) }, null);
      if (worker.run !== run) return;
      if (disposition === "started") {
        // During a deadline abort Pi can acknowledge the full prompt but save
        // only its task prefix. Reconcile on restart, retaining any unsaved send.
        const { phase } = run;
        if (phase.kind === "stopping" && phase.from === "preflight" && phase.reason.state === "failed") return;
        worker.accept(run);
        if (run.earlySettlement) this.finish(worker, run.earlySettlement);
        return;
      }
      if (disposition === "handled") worker.accept(run, true);
      if (run.phase.kind === "stopping") return;
      failure = disposition === "handled" ? "Prompt was handled without starting a run." : "Worker was unexpectedly busy.";
    } catch (error) {
      // Keep a refusal read during drain. Requests still unanswered after drain
      // are reported by the exit handler, which has the stderr tail.
      if (worker.run !== run || !rpc.acceptingResults) return;
      failure = error instanceof Error ? error.message : String(error);
    }
    if (run.phase.kind !== "starting") worker.unconfirmed = undefined; // A definitive refusal, not a lost response.
    this.queue.release(worker);
    this.finish(worker, { state: "failed", error: failure });
  }

  /** Before agent_start Pi may have nothing to abort. Close with abort + EOF
   * and let the exit handler publish. Normally a settled abort keeps the process. */
  private end(worker: Worker, reason: EndReason): void {
    const run = worker.run;
    if (!run || run.phase.kind === "stopping") return;
    const phase = run.phase.kind;
    run.phase = { kind: "stopping", reason, from: phase };
    const rpc = worker.rpc;
    if (!rpc) { this.finish(worker, reason); return; }
    if (phase === "starting" || phase === "preflight") { void rpc.close(); return; }
    // Clear first: abort alone lets queued steering continue the run.
    const cleared = rpc.request({ type: "clear_queue" }, 2000).catch(() => {
      // Do not reuse a child that may still hold cancelled messages.
      if (worker.rpc === rpc && worker.run === run) void rpc.close();
    });
    // Even before we see agent_settled the child may be in a steer's preflight.
    // Close immediately: waiting for clear_queue or agent_start could let it run.
    if (worker.steerInFlight) { void rpc.close(); return; }
    run.escalation = setTimeout(() => { if (worker.rpc === rpc) void rpc.close(); }, this.limits.abortGraceMs).unref();
    void cleared.then(() => {
      // The run can settle while clearing. Never abort its successor.
      if (worker.rpc === rpc && worker.run === run && rpc.alive) return rpc.request({ type: "abort" }, this.limits.abortGraceMs);
    }).catch(() => {});
  }

  private launch(worker: Worker): RpcProcess {
    this.releaseDir ??= holdSessionDir(this.dir);
    const env: NodeJS.ProcessEnv = {
      ...this.env, PI_SUBAGENT: "1", PI_SUBAGENT_PROMPT: systemPrompt(worker.task.role), PI_SKIP_VERSION_CHECK: "1",
      // On pre-start abort the worker can retain just the task, even if a queued
      // follow-up was joined to it. Never put the task itself in the environment.
      PI_SUBAGENT_TASK_CHARS: String(plain(worker.recoverableTask).length),
    };
    // These describe the parent session to its shell tools; a worker has its own.
    for (const key of ["PI_SESSION_ID", "PI_SESSION_FILE", "PI_PROVIDER", "PI_MODEL", "PI_REASONING_LEVEL"]) delete env[key];
    const args = rpcArgs(worker.task, { id: worker.sessionId, dir: this.dir }, this.promptExtension);
    const rpc = new RpcProcess(args, { cwd: worker.task.cwd, env, invocation: this.invocation, graceMs: this.limits.closeGraceMs }, (event) => this.event(worker, rpc, event));
    this.processes.add(rpc);
    void rpc.exited.then((exit) => {
      // Descendants can outlive the leader, e.g. after a crash; sweep the group.
      void rpc.close().then(() => this.processes.delete(rpc));
      if (worker.rpc !== rpc) return;
      worker.rpc = undefined;
      if (worker.run) {
        const detail = exit.stderr.trim().split("\n").slice(-8).join("\n").slice(-800);
        this.finish(worker, { state: "failed", error: `Worker exited (${exit.signal ?? exit.code})${detail ? `: ${detail}` : "."}` });
      } else {
        this.queue.unpark(worker);
        this.hooks.changed();
      }
    });
    return rpc;
  }

  private event(worker: Worker, rpc: RpcProcess, event: RpcEvent): void {
    // A crossing steer owns its preflight through the response, even if stop
    // detached its RPC with the final compaction charge buffered on stdout.
    const drainingCharge = !worker.run && worker.steer?.rpc === rpc && isPreflightCharge(event);
    if (!drainingCharge && (worker.rpc !== rpc || (!worker.run && !rpc.acceptingResults))) return;
    const phase = worker.run?.phase;
    // While draining startup, no event can belong to our unsubmitted task.
    if (phase?.kind === "stopping" && phase.from === "starting") return;
    if (event.type === "agent_start") {
      if (phase?.kind === "starting") {
        // An extension started its own turn before we submitted the task.
        this.queue.release(worker);
        this.finish(worker, { state: "failed", error: "A worker extension started a run during startup. Task not submitted." });
        return;
      }
      if (!worker.run) this.beginRun(worker);
    }
    const update = worker.observe(event);
    if (!update) return;
    if (typeof update === "object") {
      // A worker extension may start its own run while our prompt is still
      // being prepared. Its settlement must not turn a refusal into success.
      if (worker.run?.unstarted !== undefined) worker.run.earlySettlement = update;
      else this.finish(worker, update);
      return;
    }
    if (update === "turn" && worker.run && this.limits.maxTurns > 0) {
      const turns = worker.run.turns;
      if (turns >= this.limits.maxTurns + this.limits.wrapUpTurns) this.end(worker, { state: "failed", error: `Stopped after ${turns} turns.` });
      // With a steer in flight wait for the next turn. The wrap-up timer belongs to the deadline.
      else if (turns >= this.limits.maxTurns && !worker.steerInFlight) this.wrapUp(worker, "turn");
    }
    this.hooks.changed();
  }

  private finish(worker: Worker, outcome: Outcome): void {
    const run = worker.run;
    if (!run) return;
    run.clearTimers();
    const { state, error } = worker.endReason ?? outcome;
    const now = Date.now();
    const path = saveReport(this.dir, worker.sessionId, worker.runs, run.lastText);
    const report: Report = {
      name: worker.task.name, state, text: run.lastText, ...(error && state !== "done" ? { error } : {}),
      ...(path ? { path } : {}), sessionId: worker.sessionId, batch: worker.batch,
      seconds: Math.round((now - run.started) / 1000), tokens: run.tokens, cost: run.cost,
      ...reportUsage(run, worker.billingModel ?? worker.task.model),
      ...run.edits.finish(worker.task.name, this.workers.values()), ...(worker.wrappedUp ? { partial: true } : {}),
    };
    // Recycle so a late wrap-up steer can never leak into a continuation.
    if (worker.wrappedUp || worker.steer?.cancelled !== undefined) this.queue.release(worker);
    const next = worker.settle(run, report, now);
    this.outbox.push(report);
    this.reconcile(worker, next);
    this.hooks.report(report);
  }
}
