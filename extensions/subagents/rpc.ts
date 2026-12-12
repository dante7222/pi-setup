import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { basename } from "node:path";
import { StringDecoder } from "node:string_decoder";

export type RpcEvent = { type: string } & Record<string, unknown>;

export interface ExitInfo { code: number | null; signal: NodeJS.Signals | null; stderr: string }

export interface Invocation { command: string; prefix: string[] }

/** The child did not answer in time; unlike an error response, it may still act on the request. */
export class RpcTimeoutError extends Error {}

const STDERR_LIMIT = 4096;
const CLOSE_GRACE_MS = 5000;
const STARTUP_DIALOG_MS = 2000;
const DIALOG_METHODS = new Set(["select", "confirm", "input", "editor"]);

// Every live worker process, across extension reloads. A single process-exit hook
// sends SIGTERM to each worker group: Pi then stops its own detached bash groups,
// which a SIGKILL would orphan.
const LIVE_KEY = Symbol.for("ventris.pi-subagents.live-processes");
type LiveSet = Set<RpcProcess>;
const globals = globalThis as typeof globalThis & { [LIVE_KEY]?: LiveSet };
function liveProcesses(): LiveSet {
  if (!globals[LIVE_KEY]) {
    const live: LiveSet = new Set();
    globals[LIVE_KEY] = live;
    process.once("exit", () => { for (const rpc of live) rpc.terminate(); });
  }
  return globals[LIVE_KEY];
}

/** Same resolution as Pi's subagent example: rerun the current CLI when possible. */
export function piInvocation(): Invocation {
  const script = process.argv[1];
  if (script && !script.startsWith("/$bunfs/root/") && existsSync(script)) return { command: process.execPath, prefix: [script] };
  if (!/^(node|bun)(\.exe)?$/i.test(basename(process.execPath))) return { command: process.execPath, prefix: [] };
  return { command: "pi", prefix: [] };
}

/**
 * One `pi --mode rpc` child in its own process group. Owns framing, request
 * correlation, headless dialog cancellation, and termination. It knows nothing
 * about tasks or reports.
 */
export class RpcProcess {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<string, { resolve: (data: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout | undefined }>();
  private sequence = 0;
  private inputState: "starting" | "ready" | "failed" = "starting";
  private startupDialogError: string | undefined;
  private stderr = "";
  private exitInfo: ExitInfo | undefined;
  private closing: Promise<void> | undefined;
  private readonly graceMs: number;
  readonly exited: Promise<ExitInfo>;

  /** `graceMs`: how long `close` waits after stdin EOF before SIGTERM, and again before SIGKILL. */
  constructor(args: string[], options: { cwd: string; env: NodeJS.ProcessEnv; invocation?: Invocation; graceMs?: number }, onEvent: (event: RpcEvent) => void) {
    const { command, prefix } = options.invocation ?? piInvocation();
    this.graceMs = options.graceMs ?? CLOSE_GRACE_MS;
    // detached: a dedicated process group lets termination reach the worker's descendants.
    // Pi puts each bash call in a group of its own and stops those itself.
    this.child = spawn(command, [...prefix, ...args], { cwd: options.cwd, env: options.env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
    const live = liveProcesses();
    live.add(this);
    this.exited = new Promise((resolve) => {
      let drainTimer: NodeJS.Timeout | undefined;
      const finish = (code: number | null, signal: NodeJS.Signals | null) => {
        if (this.exitInfo) return;
        clearTimeout(drainTimer);
        // A startup dialog without a timeout may also leave Pi with no live handles.
        if (this.startupDialogError) this.appendStderr(`\n${this.startupDialogError}`);
        // Set before rejecting, so rejection handlers already observe !alive.
        this.exitInfo = { code, signal, stderr: this.stderr };
        const message = this.startupDialogError ?? `Worker exited (${signal ?? code}).`;
        for (const { reject, timer } of this.pending.values()) { clearTimeout(timer); reject(new Error(message)); }
        this.pending.clear();
        resolve(this.exitInfo);
      };
      // 'exit' can precede the last stdout/stderr data. Prefer 'close', but bound
      // the wait: a detached descendant may hold the pipes open indefinitely.
      this.child.once("close", finish);
      this.child.once("exit", (code, signal) => {
        drainTimer = setTimeout(() => {
          // Resolving exited alone would leave the pipes keeping the parent alive.
          this.child.stdout.destroy();
          this.child.stderr.destroy();
          finish(code, signal);
        }, 500).unref();
      });
      // 'error' also reports a failed kill; only a failed spawn (no pid) ends the process.
      // Kept for the process lifetime: an 'error' without a listener would crash the parent.
      this.child.on("error", (error) => { this.appendStderr(`${error.message}\n`); if (!this.child.pid) finish(null, null); });
    });
    // Strict LF framing: readline would also split on U+2028/U+2029 inside JSON strings.
    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    // Scan only new text; join a multi-chunk record once, at LF or EOF.
    const parts: string[] = [];
    const emitLine = (tail: string) => {
      const line = parts.length ? parts.join("") + tail : tail;
      parts.length = 0;
      if (line.trim()) this.line(line.endsWith("\r") ? line.slice(0, -1) : line, onEvent);
    };
    this.child.stdout.on("data", (chunk: Buffer) => {
      const text = stdoutDecoder.write(chunk);
      let start = 0;
      let newline: number;
      while ((newline = text.indexOf("\n", start)) >= 0) {
        emitLine(text.slice(start, newline));
        start = newline + 1;
      }
      if (start < text.length) parts.push(text.slice(start));
    });
    this.child.stdout.on("end", () => emitLine(stdoutDecoder.end()));
    this.child.stderr.on("data", (chunk: Buffer) => this.appendStderr(stderrDecoder.write(chunk)));
    this.child.stderr.on("end", () => {
      const tail = stderrDecoder.end();
      if (tail) this.appendStderr(tail);
    });
    this.child.stdin.on("error", () => {});
  }

  /** A natural exit can still deliver buffered results until the pipes drain. An explicit close forbids new work. */
  get acceptingResults(): boolean { return !this.closing && !this.exitInfo; }

  /** Takes requests: neither exited nor closing. A request to a closing process would wait out its timeout. */
  get alive(): boolean { return this.acceptingResults && this.child.exitCode === null && this.child.signalCode === null; }

  private appendStderr(text: string): void {
    this.stderr = (this.stderr + text).slice(-STDERR_LIMIT);
  }

  private cancelDialog(id: string, method: string): void {
    this.write({ type: "extension_ui_response", id, cancelled: true });
    if (this.inputState !== "starting" || this.startupDialogError || !this.acceptingResults) return;
    // Pi 1.10 awaits session_start before attaching stdin. A prompt may also be
    // in a slow preflight, so probe stdin independently rather than timing it out.
    this.startupDialogError = `Worker startup blocked by an extension ${method} dialog. Skip session_start dialogs in RPC mode (ctx.mode === "rpc").`;
    void this.request({ type: "get_state" }, STARTUP_DIALOG_MS).catch(() => {
      // Any correlated response, even an error, proves Pi is reading commands.
      if (!this.startupDialogError || !this.alive) return;
      // A timed dialog could expire during the usual EOF grace and let Pi process
      // the buffered prompt. Stop it now and ignore any replies racing SIGTERM.
      this.inputState = "failed";
      this.terminate();
      void this.close();
    });
  }

  private line(line: string, onEvent: (event: RpcEvent) => void): void {
    if (this.inputState === "failed") return;
    let record: RpcEvent;
    try {
      record = JSON.parse(line) as RpcEvent;
      if (!record || typeof record.type !== "string") return;
    } catch { return; }
    if (record.type === "response" && typeof record.id === "string") {
      const pending = this.pending.get(record.id);
      if (!pending) return;
      this.inputState = "ready";
      this.startupDialogError = undefined;
      this.pending.delete(record.id);
      clearTimeout(pending.timer);
      if (record.success === true) pending.resolve(record.data);
      else pending.reject(new Error(typeof record.error === "string" ? record.error : `${String(record.command)} failed.`));
      return;
    }
    // Workers are headless: cancel dialogs and ignore non-blocking notifications.
    if (record.type === "extension_ui_request") {
      if (typeof record.id === "string" && typeof record.method === "string" && DIALOG_METHODS.has(record.method)) this.cancelDialog(record.id, record.method);
      return;
    }
    onEvent(record);
  }

  private write(value: unknown): void {
    if (this.child.stdin.writable) this.child.stdin.write(`${JSON.stringify(value)}\n`);
  }

  /** null delegates the deadline to the caller; a closing child can still reply until exit. */
  request<T = unknown>(command: Record<string, unknown> & { type: string }, timeoutMs: number | null = 30_000): Promise<T> {
    if (!this.alive || !this.child.stdin.writable) return Promise.reject(new Error("Worker process is not running."));
    const id = `r${++this.sequence}`;
    return new Promise<T>((resolve, reject) => {
      const timer = timeoutMs === null ? undefined : setTimeout(() => {
        this.pending.delete(id);
        reject(new RpcTimeoutError(`RPC ${command.type} timed out.`));
      }, timeoutMs).unref();
      this.pending.set(id, { resolve: resolve as (data: unknown) => void, reject, timer });
      this.write({ ...command, id });
    });
  }

  /** Signal the whole group, also after the leader exited: descendants may remain. */
  private signal(signal: NodeJS.Signals): void {
    if (!this.child.pid) return;
    try { process.kill(-this.child.pid, signal); } catch {
      if (!this.exitInfo) try { this.child.kill(signal); } catch { /* already gone */ }
    }
  }

  /** Whether any process of the group (leader or descendant) still exists. */
  private groupAlive(): boolean {
    if (!this.child.pid) return false;
    try { process.kill(-this.child.pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
  }

  /**
   * Abort and stdin EOF, then TERM and KILL for the whole process group until it is
   * empty, independent of when the leader exits. Idempotent.
   */
  close(): Promise<void> {
    return this.closing ??= (async () => {
      // Referenced timers: callers await this, and once the leader exited nothing else
      // keeps the event loop alive. The whole sequence is bounded by twice the grace.
      const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
      // Until the leader exits, at most `ms`. The timer is cleared at exit: left pending it would
      // keep the parent's event loop, and so a one-shot `pi -p`, open for the rest of the grace.
      const exitedWithin = (ms: number) => new Promise<void>((resolve) => {
        const handle = setTimeout(resolve, ms);
        void this.exited.then(() => { clearTimeout(handle); resolve(); });
      });
      const settle = async (ms: number) => {
        const deadline = Date.now() + ms;
        while (this.groupAlive() && Date.now() < deadline) await sleep(50);
        return !this.groupAlive();
      };
      // Abort ahead of EOF. On EOF, Pi 1.5.0 removes its signal handlers and aborts a run
      // only after its shutdown handlers; a SIGTERM in between kills it before it stops the
      // run's bash process groups, which are detached and outlive it.
      this.write({ type: "abort" });
      this.child.stdin.end();
      // Pi's shutdown also finishes pending writes such as a refreshed OAuth token, and a
      // cut-off write breaks that login everywhere. Give it the full grace.
      await exitedWithin(this.graceMs);
      if (this.groupAlive()) {
        // Ends a stuck Pi 1.5.0 at once. Later versions ignore a single signal during
        // shutdown (and stop their bash groups on it), hence the same grace before SIGKILL.
        this.signal("SIGTERM");
        if (!await settle(this.graceMs)) {
          this.signal("SIGKILL");
          await settle(1000);
        }
      }
      await exitedWithin(1000);
      liveProcesses().delete(this);
    })();
  }

  /** Synchronous SIGTERM for process-exit paths, where nothing can be awaited. */
  terminate(): void { if (this.groupAlive()) this.signal("SIGTERM"); }
}
