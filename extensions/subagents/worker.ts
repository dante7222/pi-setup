import type { Usage } from "@earendil-works/pi-ai";
import { emptyUsage, recordUsage, type ModelUsage, type Totals } from "./accounting.ts";
import { RunEdits } from "./overlap.ts";
import type { RpcEvent, RpcProcess } from "./rpc.ts";
import { THINKING_LEVELS, type Task, type Thinking } from "./tasks.ts";

export type WorkerState = "queued" | "running" | "idle" | "failed" | "stopped";

export interface Report {
  name: string;
  state: "done" | "failed" | "cancelled";
  text: string;
  error?: string;
  /** Full report text on disk; one file per run. Absent if writing to disk failed. */
  path?: string;
  /** Worker session; tells a replaced worker's reports from its same-name successor's. */
  sessionId: string;
  /** Delivery batch: one `run` call, or one `send` that started a new run. */
  batch: number;
  seconds: number;
  tokens: number;
  cost: number;
  /** Physical provider/model and full Usage breakdown for `pi.appendUsage()`. */
  provider?: string;
  model?: string;
  usage?: Usage;
  byModel?: ModelUsage[];
  /** Absolute paths the run changed through edit/write. Absent in reports of a manager that predates it, adopted across /reload. */
  files?: readonly string[];
  /** Edited paths that subagents running at the same time also edited, with their names. */
  overlaps?: Record<string, string[]>;
  /** The run was asked to wrap up before its deadline. */
  partial?: boolean;
  /** A later `run` reused the name before this report was delivered. */
  replaced?: boolean;
}

export interface Limits {
  /** Workers running or awaiting a steer response. Further runs wait in a FIFO queue. */
  maxRunning: number;
  /** Per-run deadline. */
  runTimeoutMs: number;
  /** This long before the deadline, a running worker is steered to stop and report; 0 disables. */
  wrapUpMs: number;
  /** Idle worker processes exit after this; `send` restarts them from their session. */
  idleMs: number;
  /** After abort, a run that has not settled within this is ended by closing the process. */
  abortGraceMs: number;
  /** `send` stops waiting for a steer reply after this and reports "pending". */
  steerReplyMs: number;
  /** Finished workers that keep their process for a fast `send`; beyond it the longest-idle process is closed. */
  maxIdle: number;
  /** Assistant turns per run after which the worker is steered to stop and report; 0 disables. */
  maxTurns: number;
  /** Turns a run may take after that steer before it is ended. */
  wrapUpTurns: number;
  /** A closing process gets this long to exit after stdin EOF before SIGTERM, and as long again before SIGKILL. */
  closeGraceMs: number;
}

export type EndReason = { state: "cancelled" | "failed"; error: string };
export type Outcome = Pick<Report, "state" | "error">;

type RunPhase = "starting" | "preflight" | "active" | "wrapping";

/** One session-level run, including any retries before agent_settled. */
export class Run {
  readonly started = Date.now();
  phase: { kind: RunPhase } | { kind: "stopping"; reason: EndReason; from: RunPhase } = { kind: "preflight" };
  /** The submitted local prompt, until Pi accepts it. */
  unstarted: string | undefined;
  /** RPC stdout can contain a whole run before the prompt promise resumes. */
  earlySettlement?: Outcome;
  readonly activeTools = new Map<string, string>();
  compacting = false;
  turns = 0;
  tokens = 0;
  cost = 0;
  readonly usage = emptyUsage();
  readonly byModel = new Map<string, Usage>();
  lastAssistant: Record<string, unknown> | undefined;
  /** Keep partial progress if a later abort has no text. */
  lastText = "";
  readonly edits = new RunEdits();
  deadline: NodeJS.Timeout | undefined;
  escalation: NodeJS.Timeout | undefined;
  wrapTimer: NodeJS.Timeout | undefined;

  clearTimers(): void {
    clearTimeout(this.deadline);
    clearTimeout(this.escalation);
    clearTimeout(this.wrapTimer);
  }
}

/** A steer can span two runs. Keep it on the session until Pi answers or exits. */
export interface Steer {
  rpc: RpcProcess;
  target: Run;
  runsBefore: number;
  pending: boolean;
  cancelled?: string;
  /** Compaction can happen after settlement but before the prompt is accepted. */
  preflight?: Run;
}

export function isPreflightCharge(event: RpcEvent): boolean {
  return event.type === "compaction_end" || (event.type === "entry_appended" && (event.entry as { type?: string } | undefined)?.type === "usage");
}

function assistantText(message: Record<string, unknown>): string {
  const content = Array.isArray(message.content) ? message.content as Array<Record<string, unknown>> : [];
  return content.filter((part) => part.type === "text" && typeof part.text === "string").map((part) => part.text as string).join("\n").trim();
}

/** Classifies the end of a run from its final assistant message. */
export function classify(message: Record<string, unknown> | undefined, aborted: boolean): Outcome {
  const content = Array.isArray(message?.content) ? message.content as Array<Record<string, unknown>> : [];
  if (aborted || message?.stopReason === "aborted") return { state: "cancelled", error: "Run aborted." };
  if (!message) return { state: "failed", error: "No assistant reply." };
  if (message.stopReason === "error") return { state: "failed", error: typeof message.errorMessage === "string" ? message.errorMessage : "Provider error." };
  if (message.stopReason !== "stop" || content.some((part) => part.type === "toolCall")) return { state: "failed", error: `Stopped before completing (${String(message.stopReason)}).` };
  if (!assistantText(message)) return { state: "failed", error: "No final text report." };
  return { state: "done" };
}

/** The worker owns the session state. The manager owns admission, process launches
 * and publication, so starting a new run never clears the last finished report. */
export class Worker {
  readonly task: Task;
  readonly sessionId: string;
  current: Exclude<WorkerState, "running"> | Run = "queued";
  rpc: RpcProcess | undefined;
  /** A successor waits for this process to exit before reopening the session. */
  closing: Promise<void> | undefined;
  idleTimer: NodeJS.Timeout | undefined;
  /** Message for the next run; also collects messages sent while a run is ending. */
  pendingPrompt: string;
  steer: Steer | undefined;
  /** Counts attempts for report filenames, not whether Pi has seen the original task. */
  runs = 0;
  private taskAccepted: boolean | "handled" = false;
  /** Scope receipt checks to new entries: earlier turns may have identical text. */
  userMessages = 0;
  unconfirmed?: { prompt: string; before: number; initial: boolean };
  /** Delivery batch of the current or next run. */
  batch = 0;
  /** Physical model observed in assistant responses (resolves virtual routers for context window & usage). */
  responseModel: { provider: string; id: string } | undefined;
  /** Includes a provider's reported revision, also for pre-turn compaction on resume. */
  billingModel?: string;
  thinking: Thinking | undefined;
  /** Tokens in the current context, from the latest response or compaction; survives runs. */
  contextTokens: number | undefined;
  readonly total: Totals = { tokens: 0, cost: 0 };
  report: Report | undefined;
  /** When the latest run ended; the widget shows finished workers briefly. */
  finishedAt: number | undefined;

  constructor(task: Task, sessionId: string) {
    this.task = task;
    this.sessionId = sessionId;
    this.pendingPrompt = task.task;
    this.thinking = task.thinking;
  }

  get state(): WorkerState { return typeof this.current === "string" ? this.current : "running"; }
  get run(): Run | undefined { return typeof this.current === "string" ? undefined : this.current; }
  get runStarted(): number { return this.run?.started ?? 0; }
  get steerInFlight(): boolean { return this.steer !== undefined; }
  // A steer may start another run as soon as its target settles. Keep the reservation through preflight.
  get occupiesSlot(): boolean { return this.run !== undefined || this.steerInFlight; }
  get busy(): boolean { return this.state === "queued" || this.occupiesSlot; }
  get endReason(): EndReason | undefined {
    const phase = this.run?.phase;
    return phase?.kind === "stopping" ? phase.reason : undefined;
  }
  get wrappedUp(): boolean {
    const phase = this.run?.phase;
    return phase?.kind === "wrapping" || (phase?.kind === "stopping" && phase.from === "wrapping");
  }

  get tool(): string | undefined {
    const run = this.run ?? this.steer?.preflight;
    if (run?.compacting) return "compacting";
    if (!run?.activeTools.size) return undefined;
    const names = [...run.activeTools.values()];
    return names.length === 1 ? names[0] : `${names[names.length - 1]} (+${names.length - 1})`;
  }

  /** Reserve a single RPC steer or append locally. Once a message is waiting locally,
   * later sends must not overtake it even if preflight has since completed. */
  offer(text: string): Steer | undefined {
    const target = this.run;
    if (target?.phase.kind === "active" && target.unstarted === undefined && !this.steer && !this.pendingPrompt && this.rpc?.alive) {
      this.steer = { rpc: this.rpc, target, runsBefore: this.runs, pending: false };
      return this.steer;
    }
    this.pendingPrompt = [this.pendingPrompt, text].filter(Boolean).join("\n\n");
    return undefined;
  }

  /** A handled task never needs recovery, even if the extension left no user entry. */
  get recoverableTask(): string { return this.taskAccepted === "handled" ? "" : this.task.task; }
  private get unacceptedTask(): string { return this.taskAccepted ? "" : this.task.task; }

  cancelQueued(): void {
    this.current = "stopped";
    if (this.taskAccepted) this.unconfirmed = undefined;
    this.pendingPrompt = this.unacceptedTask;
  }

  begin(prompt?: string): Run {
    const run = this.steer?.preflight ?? new Run();
    if (this.steer) this.steer.preflight = undefined;
    run.unstarted = prompt;
    if (prompt !== undefined) this.pendingPrompt = "";
    this.current = run;
    this.runs++;
    this.finishedAt = undefined;
    return run;
  }

  /** Acceptance can precede the first persisted user message. A replacement
   * process with no history needs the task, unless an extension consumed it. */
  restoreTask(run: Run): void {
    if (this.taskAccepted !== true || run.unstarted === undefined) return;
    this.taskAccepted = false;
    this.contextTokens = undefined;
    this.billingModel = undefined;
    this.responseModel = undefined;
    run.unstarted = `${this.task.task}\n\n${run.unstarted}`;
  }

  submit(run: Run): string {
    const prompt = run.unstarted!;
    this.unconfirmed = { prompt, before: this.userMessages, initial: !this.taskAccepted };
    return prompt;
  }

  /** A lost reply need not mean a lost prompt. Strip only a confirmed retry
   * prefix. A stop may already have discarded the merged follow-ups locally. */
  recoverReceipt(run: Run, persisted: string): void {
    const prefix = [persisted, this.unacceptedTask].find((text) => text && run.unstarted?.startsWith(`${text}\n\n`));
    if (!prefix) return;
    run.unstarted = run.unstarted!.slice(prefix.length + 2);
    if (!this.taskAccepted) this.taskAccepted = true;
  }

  /** A prompt response can precede agent_start, or arrive after a buffered settlement. */
  accept(run: Run, handled = false): void {
    if (run !== this.run || run.unstarted === undefined) return;
    run.unstarted = undefined;
    this.unconfirmed = undefined;
    if (!this.taskAccepted) this.taskAccepted = handled ? "handled" : true;
  }

  /** Return whether a new message arrived. A refused prompt by itself waits for a
   * later send, never retries in a loop. Cancellation keeps only the original task. */
  settle(run: Run, report: Report, now: number): boolean {
    const next = this.pendingPrompt !== "";
    if (run.unstarted !== undefined) {
      if (report.state === "cancelled" && this.taskAccepted) this.unconfirmed = undefined;
      const retry = report.state === "cancelled" ? this.unacceptedTask : run.unstarted;
      this.pendingPrompt = [retry, this.pendingPrompt].filter(Boolean).join("\n\n");
    }
    this.report = report;
    this.finishedAt = now;
    this.current = report.state === "done" ? "idle" : report.state === "cancelled" ? "stopped" : "failed";
    return next;
  }

  private setThinking(level: unknown): void {
    if (typeof level === "string" && (THINKING_LEVELS as readonly string[]).includes(level)) this.thinking = level as Thinking;
  }

  /** Consume only authoritative final messages. A nested tool call can incur costs,
   * but is neither another assistant turn nor a new context-window measurement. */
  observe(event: RpcEvent): "changed" | "turn" | Outcome | undefined {
    if (event.type === "thinking_level_changed") {
      this.setThinking(event.level);
      return "changed";
    }
    let run = this.run;
    // Do not mutate the last report or count a run before a crossing prompt is accepted.
    if (!run && this.steer && (event.type === "compaction_start" || isPreflightCharge(event))) {
      run = this.steer.preflight ??= new Run();
    }
    if (!run) return;
    switch (event.type) {
      case "agent_start":
        // A retry or unrelated extension can also start a turn. Only the
        // correlated prompt reply proves this run accepted our task.
        if (run.phase.kind === "preflight") run.phase = { kind: "active" };
        break;
      case "entry_appended": {
        const entry = event.entry as Record<string, unknown> | undefined;
        if (entry?.type !== "usage" || typeof entry.provider !== "string" || !entry.provider || typeof entry.model !== "string" || !entry.model) return;
        recordUsage(run, this.total, entry.usage, `${entry.provider}/${entry.model}`);
        break;
      }
      case "message_end": {
        const message = event.message as Record<string, unknown> | undefined;
        if (message?.role === "user") { this.userMessages++; return; }
        if (message?.role === "toolResult" && message.usage) {
          recordUsage(run, this.total, message.usage, this.billingModel);
          break;
        }
        if (message?.role !== "assistant") return;
        run.lastAssistant = message;
        run.lastText = assistantText(message) || run.lastText;
        if (typeof message.provider === "string" && message.provider && typeof message.model === "string" && message.model && message.api !== "pi-virtual") {
          this.responseModel = { provider: message.provider, id: message.model };
          const revision = typeof message.responseModel === "string" && message.responseModel.trim();
          this.billingModel = `${message.provider}/${revision || message.model}`;
        }
        this.setThinking(message.thinkingLevel);
        const context = recordUsage(run, this.total, message.usage, this.billingModel);
        if (context > 0 && message.stopReason !== "aborted" && message.stopReason !== "error") this.contextTokens = context;
        run.turns++;
        return "turn";
      }
      case "compaction_start":
        run.compacting = true;
        break;
      case "compaction_end": {
        run.compacting = false;
        const result = event.result as { estimatedTokensAfter?: unknown; usage?: unknown } | undefined;
        if (result) this.contextTokens = typeof result.estimatedTokensAfter === "number" && result.estimatedTokensAfter > 0 ? result.estimatedTokensAfter : undefined;
        recordUsage(run, this.total, result?.usage, this.billingModel);
        break;
      }
      case "tool_execution_start": {
        const id = String(event.toolCallId);
        const tool = typeof event.toolName === "string" ? event.toolName : "tool";
        run.activeTools.set(id, tool);
        run.edits.start(id, tool, event.args, this.task.cwd);
        break;
      }
      case "tool_execution_end": {
        const id = String(event.toolCallId);
        run.activeTools.delete(id);
        run.edits.end(id, event.isError === true);
        break;
      }
      case "agent_settled": return classify(run.lastAssistant, event.aborted === true);
      default: return;
    }
    return "changed";
  }
}
