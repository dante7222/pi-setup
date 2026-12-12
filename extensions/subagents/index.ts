import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { compactionReserveTokens } from "../shared/context-level.ts";
import { pruneSubagentDirs, SubagentManager, type Report, type Worker, type WorkerUsage } from "./manager.ts";
import { ROLES, THINKING_LEVELS, validateTasks, type Defaults } from "./tasks.ts";
import { renderCallLine, renderReports, renderResultText, reportDetails, type ReportDetails } from "./render.ts";
import { BATCH_CHARS, REPORT_CHARS, formatReport, formatReports, truncateError } from "./report.ts";
import { COMMAND_DESCRIPTION, createDelivery, REPORT_TYPE, type PendingDelivery } from "./delivery.ts";
import { renderWidget, shortModelName, widgetCounts, type WidgetRow } from "./widget.ts";

const LIST_LIMIT = 16;
/** A manager stashed for /reload that no reloaded instance adopted by then is disposed. */
const ADOPT_DEADLINE_MS = 60_000;
/** Finished subagents stay in the widget this long. */
const LINGER_MS = 5000;
/** Bound for the blocking wait of one-shot modes; every run ends at its own deadline well before. */
const ONE_SHOT_WAIT_S = 24 * 3600;
const promptExtension = fileURLToPath(new URL("./worker-prompt.ts", import.meta.url));

// Managers outlive an extension reload: /reload must not kill running subagents.
const MANAGERS_KEY = Symbol.for("ventris.pi-subagents.managers");
const SETTINGS_KEY = Symbol.for("ventris.pi-subagents.settings");
/** Per-session state that must survive /reload together with its manager. */
interface SessionState {
  manager: SubagentManager;
  /** Esc on the parent: reports are recorded without starting a turn until the next user prompt. */
  interrupted: boolean;
  /** Subagents the current parent run (prompt to settlement) started or messaged; Esc stops only these. */
  runOwned: Set<string>;
  /** Charges received during a reload detach that still need `pi.appendUsage()`. */
  pendingUsage?: WorkerUsage[];
  pendingDeliveries?: PendingDelivery[];
}
const globals = globalThis as typeof globalThis & { [MANAGERS_KEY]?: Map<string, SessionState>; [SETTINGS_KEY]?: { autoWake: boolean } };
const detached = globals[MANAGERS_KEY] ??= new Map();
// `/subagents auto` lasts for the Pi process, including across /reload.
const settings = globals[SETTINGS_KEY] ??= { autoWake: true };

/** Match Pi's loader shim: plain provider-friendly enums with TypeBox inference, also outside Pi. */
function StringEnum<T extends readonly string[]>(values: T, options?: { description?: string; default?: T[number] }) {
  return Type.Unsafe<T[number]>({
    type: "string",
    enum: values,
    ...(options?.description && { description: options.description }),
    ...(options?.default && { default: options.default }),
  });
}

const parameters = Type.Object({
  action: StringEnum(["run", "send", "wait", "stop", "list"] as const),
  tasks: Type.Optional(Type.Array(Type.Object({
    name: Type.String({ description: "Unique lowercase slug, e.g. review-auth" }),
    task: Type.String({ description: "Self-contained (no parent history): paths, change, acceptance criteria" }),
    role: Type.Optional(StringEnum(Object.keys(ROLES) as (keyof typeof ROLES)[], { description: "reviewer/explorer: read-only" })),
    model: Type.Optional(Type.String({ description: "provider/id, unique id, optional :thinking; omit to inherit" })),
    thinking: Type.Optional(StringEnum(THINKING_LEVELS)),
    cwd: Type.Optional(Type.String()),
  }), { minItems: 1, maxItems: 16 })),
  context: Type.Optional(Type.String({ description: "run: background for all tasks" })),
  name: Type.Optional(Type.String({ description: "send: target subagent" })),
  message: Type.Optional(Type.String({ description: "send: message text" })),
  names: Type.Optional(Type.Array(Type.String(), { description: "wait/stop: targets; omit for all" })),
  all: Type.Optional(Type.Boolean({ description: "wait: until all targets finish" })),
  seconds: Type.Optional(Type.Number({ minimum: 0, maximum: 1800, description: "wait: max seconds (default 120)" })),
});

function describe(worker: Worker, pendingReport = false, forUser = false): string {
  const thinking = worker.thinking ?? worker.task.thinking;
  const model = forUser && worker.task.model ? ` ${worker.task.model}${thinking ? `:${thinking}` : ""}` : "";
  const tool = worker.tool ? ` (${worker.tool.slice(0, 48)})` : "";
  const elapsed = forUser && worker.state === "running" && worker.runStarted ? ` ${Math.max(0, Math.round((Date.now() - worker.runStarted) / 1000))}s` : "";
  const usage = forUser ? ` ${Math.round(worker.total.tokens / 1000)}k` : "";
  const pending = pendingReport ? " [report pending]" : "";
  const error = worker.state === "failed" && worker.report?.error ? `: ${worker.report.error.replace(/\s+/g, " ").trim().slice(0, 120)}` : "";
  return `${worker.task.name} ${worker.task.role}${model} ${worker.state}${tool}${elapsed}${usage}${worker.steerInFlight ? " [send pending]" : ""}${pending}${error}`;
}

function summarizeNames(names: readonly string[]): string {
  const extra = names.length - LIST_LIMIT;
  return names.slice(0, LIST_LIMIT).join(", ") + (extra > 0 ? `, +${extra} more` : "");
}

/** Resolve explicit model patterns visibly, but don't repeat the parent's model per task. */
export function formatStarted(workers: readonly Worker[], explicitModels: ReadonlySet<string>): string {
  const label = (worker: Worker) => {
    const { name, model, thinking } = worker.task;
    return model && explicitModels.has(name) ? `${name} (${model}${thinking ? `:${thinking}` : ""})` : name;
  };
  const group = (state: string) => workers.filter((worker) => worker.state === state).map(label).join(", ");
  return [["started", group("running")], ["queued", group("queued")], ["failed", group("failed")]].filter(([, names]) => names).map(([state, names]) => `${state}: ${names}`).join("; ");
}

function text(value: string, isError = false, details?: ReportDetails) {
  return { content: [{ type: "text" as const, text: value }], details, ...(isError ? { isError: true } : {}) };
}

function modelResolver(ctx: ExtensionContext): (pattern: string) => string {
  return (pattern) => {
    const key = (model: { provider: string; id: string }) => `${model.provider}/${model.id}`;
    const available = ctx.modelRegistry.getAvailable();
    const exact = available.find((model) => key(model) === pattern);
    if (exact) return key(exact);
    const lower = pattern.toLowerCase();
    for (const match of [(id: string) => id.toLowerCase() === lower, (id: string) => id.toLowerCase().includes(lower)]) {
      const found = available.filter((model) => match(model.id) || match(key(model)));
      if (found.length === 1) return key(found[0]);
      if (found.length > 1) throw new Error(`Model "${pattern}" is ambiguous: ${found.slice(0, 8).map(key).join(", ")}.`);
    }
    const some = available.slice(0, 8).map(key).join(", ");
    throw new Error(`Unknown or unauthenticated model "${pattern}". Omit model to inherit the parent's${some ? `, or use one of: ${some}${available.length > 8 ? `, +${available.length - 8} more` : ""}` : ""}.`);
  };
}

export default function subagents(pi: ExtensionAPI): void {
  // Workers load this package too; they must never orchestrate.
  if (process.env.PI_SUBAGENT === "1") return;
  let manager: SubagentManager | undefined;
  let ctx: ExtensionContext | undefined;
  // Captured at session_start: a ctx may be stale by session_shutdown.
  let sessionId: string | undefined;
  let interrupted = false;
  let runOwned = new Set<string>();
  const delivery = createDelivery(pi, () => ({ manager, ctx, wake: settings.autoWake && !interrupted }));

  const recordUsage = (report: WorkerUsage | undefined) => {
    if (!report) return;
    for (const { provider, model, usage } of report.byModel ?? [report]) {
      if (!usage || !provider || !model) continue;
      try {
        pi.appendUsage({ kind: "subagent", provider, model, usage, note: `${report.name} (${report.state})` });
      } catch { /* stale runtime */ }
    }
  };

  // Rendered from live manager state on each frame, so updates only need a re-render.
  let requestRender: (() => void) | undefined;
  let widgetShown = false;
  let lingerTimer: NodeJS.Timeout | undefined;
  // Pi re-renders on every setStatus; skip unchanged text (render runs on each worker event).
  let statusText: string | undefined;
  // getSettings() copies Pi's settings. Resolve once per selection rather than
  // per worker per frame; a settings change or reload starts a fresh snapshot.
  const reserves = new Map<string, number | undefined>();
  const recent = (worker: Worker, now: number) => worker.report !== undefined && worker.finishedAt !== undefined && now - worker.finishedAt < LINGER_MS;
  const rows = (now = Date.now()): WidgetRow[] => [...(manager?.workers.values() ?? [])]
    .filter((worker) => worker.state === "running" || worker.state === "queued" || worker.steerInFlight || recent(worker, now))
    .map((worker) => {
      const [provider, ...id] = (worker.task.model ?? "").split("/");
      const physical = worker.responseModel ? ctx?.modelRegistry.find(worker.responseModel.provider, worker.responseModel.id) : undefined;
      const requested = provider && id.length ? ctx?.modelRegistry.find(provider, id.join("/")) : undefined;
      const model = physical ?? requested;
      // Pi uses the selected model's reserve and the routed response's window.
      const selection = worker.task.model ?? "";
      if (!reserves.has(selection)) reserves.set(selection, compactionReserveTokens(pi, requested));
      return {
        name: worker.task.name,
        role: worker.task.role,
        model: model ? shortModelName(model.name || model.id) : (worker.responseModel?.id || id.join("/") || undefined),
        thinking: worker.thinking ?? worker.task.thinking,
        state: worker.state === "queued" ? "queued" : worker.endReason ? "stopping" : worker.state === "running" || worker.steerInFlight ? "running" : worker.report!.state,
        tool: worker.tool ?? (worker.steerInFlight ? "send pending" : undefined),
        contextTokens: worker.contextTokens,
        contextWindow: model?.contextWindow || undefined,
        compactionReserve: reserves.get(selection),
      };
    });
  const render = () => {
    // Every ctx access stays inside try: a stale ctx throws, and this runs from worker
    // stdout handlers, where an escaping exception would crash the parent.
    try {
      if (!ctx?.hasUI || ctx.mode !== "tui") return;
      const now = Date.now();
      const current = manager ? rows(now) : [];
      // The footer keeps the counts visible when the widget scrolls away.
      const status = widgetCounts(current) || undefined;
      if (status !== statusText) { ctx.ui.setStatus("subagents", status); statusText = status; }
      // Re-render once the oldest finished row expires.
      const finished = [...(manager?.workers.values() ?? [])].filter((worker) => recent(worker, now)).map((worker) => worker.finishedAt! + LINGER_MS - now);
      clearTimeout(lingerTimer);
      lingerTimer = finished.length ? setTimeout(render, Math.max(50, Math.min(...finished))) : undefined;
      lingerTimer?.unref();
      if (!current.length) {
        if (widgetShown) ctx.ui.setWidget("subagents", undefined);
        widgetShown = false;
        requestRender = undefined;
      } else if (!widgetShown) {
        widgetShown = true;
        ctx.ui.setWidget("subagents", (tui, theme) => {
          requestRender = () => tui.requestRender();
          return { render: (width: number) => renderWidget(rows(), theme, width), invalidate() {} };
        });
      } else requestRender?.();
    } catch { /* stale ctx */ }
  };

  // Readiness can also change without a report, e.g. when a queued subagent is stopped.
  const hooks = {
    changed: () => { render(); delivery.changed(); },
    usage: recordUsage,
    report: (report: Report | undefined) => {
      recordUsage(report);
      delivery.changed();
    },
  };

  const ensure = (current: ExtensionContext): SubagentManager => {
    sessionId ??= current.sessionManager.getSessionId();
    if (!manager) {
      const root = join(getAgentDir(), "subagents");
      manager = new SubagentManager({ dir: join(root, sessionId), env: process.env, promptExtension, hooks });
      void pruneSubagentDirs(root, sessionId).catch(() => {});
    }
    return manager;
  };

  pi.on("session_start", (event, current) => {
    ctx = current;
    sessionId = current.sessionManager.getSessionId();
    const adopted = detached.get(sessionId);
    detached.delete(sessionId);
    if (event.reason === "reload" && adopted) {
      ({ manager, interrupted, runOwned } = adopted);
      adopted.manager.setHooks(hooks);
      for (const report of adopted.pendingUsage ?? []) recordUsage(report);
      render();
      delivery.restore(adopted.pendingDeliveries);
    } else {
      interrupted = false;
      runOwned.clear();
      widgetShown = false;
      requestRender = undefined;
      statusText = undefined;
      void adopted?.manager.dispose();
    }
  });

  pi.on("session_shutdown", async (event) => {
    clearTimeout(lingerTimer);
    lingerTimer = undefined;
    const pendingDeliveries = delivery.detach();
    const current = manager;
    manager = undefined;
    if (event.reason === "reload" && sessionId && current) {
      // Pi invalidates this ctx before the reloaded extension adopts the manager;
      // detach so worker events in between touch nothing stale, while buffering
      // charges (including failed steers) for recording on adoption.
      const pendingUsage: WorkerUsage[] = [];
      const buffer = (record: WorkerUsage) => { if (record) pendingUsage.push(record); };
      current.setHooks({ changed() {}, report: buffer, usage: buffer });
      ctx = undefined;
      const state: SessionState = { manager: current, interrupted, runOwned, pendingUsage, pendingDeliveries };
      detached.set(sessionId, state);
      // The reloaded extension may fail to load or be removed; its workers must not run on unseen.
      const id = sessionId;
      setTimeout(() => {
        if (detached.get(id) !== state) return;
        detached.delete(id);
        void current.dispose();
      }, ADOPT_DEADLINE_MS).unref();
      return;
    }
    interrupted = false;
    runOwned.clear();
    widgetShown = false;
    requestRender = undefined;
    try { if (ctx?.hasUI && ctx.mode === "tui") { ctx.ui.setWidget("subagents", undefined); ctx.ui.setStatus("subagents", undefined); } } catch { /* stale ctx */ }
    statusText = undefined;
    if (current) await current.dispose();
  });

  // Ownership spans a whole run: retries and continuations emit more agent_start
  // events without settling, so only run boundaries reset it.
  pi.on("before_agent_start", (event) => {
    reserves.clear();
    if (event.messageType === "user") interrupted = false;
  });
  pi.on("agent_settled", (event) => {
    if (event.aborted) {
      interrupted = true;
      // Esc also stops subagents this run started or messaged; earlier background
      // work keeps running. Stopped sessions remain available to `send`.
      const names = [...runOwned].filter((name) => manager?.workers.has(name));
      const stopped = names.length ? manager?.stop(names, "Parent run was stopped.") ?? [] : [];
      if (stopped.length && ctx?.hasUI) ctx.ui.notify(`Stopped subagents: ${stopped.join(", ")}`, "info");
    }
    runOwned.clear();
    delivery.flush();
  });

  pi.registerMessageRenderer(REPORT_TYPE, (message, { expanded }, theme) => {
    const details = reportDetails(message.details);
    // Messages from before this renderer existed carry no report details.
    if (details) return new Text(renderReports(details, expanded, theme), 0, 0);
    const lines = (typeof message.content === "string" ? message.content : "").split("\n");
    return new Text((expanded ? lines : lines.filter((line) => line.startsWith("[subagent ") || line.startsWith("error: "))).join("\n"), 0, 0);
  });

  pi.registerTool({
    name: "subagents",
    label: "Subagents",
    description: "Background Pi subagents. send steers or resumes with history; stop aborts. {report:name} inserts the latest report (4k chars shared). Reports: 1.5k each, 6k total; read full files as needed.",
    promptSnippet: "Delegate independent tasks in isolated contexts",
    promptGuidelines: [
      "Use subagents when parallel work or context isolation helps. Avoid overlapping edits.",
      "Subagents report automatically in batches. Continue or end your turn; wait only when blocked. Never guess results; verify edits in the diff.",
    ],
    parameters,
    // An orchestrating tool: declared to the model, not callable from codemode scripts.
    exposure: "model-only",
    // Sequential prevents intra-turn races (e.g. run+wait or parallel sends to one worker).
    // Parallelism is expressed inside `run`'s `tasks[]` array.
    executionMode: "sequential",
    // Renderers draw only in the TUI; nothing here reaches the model.
    renderCall: (args, theme) => new Text(renderCallLine(args as Record<string, unknown>, theme), 0, 0),
    renderResult: (result, options, theme, context) => {
      const first = result.content[0];
      return new Text(renderResultText(first?.type === "text" ? first.text : "", result.details, { ...options, isError: context.isError }, theme), 0, 0);
    },
    async execute(_id, params, signal, _onUpdate, current) {
      ctx = current;
      try {
        const workers = ensure(current);
        // Print and JSON modes exit once the prompt settles, which would kill background
        // subagents before any report: there run and send return the reports themselves.
        const oneShot = current.mode === "print" || current.mode === "json";
        // `send` takes `name`, so a model also writes it for wait and stop; ignored there, it would target every subagent.
        const targets = params.names ?? (params.name !== undefined ? [params.name] : undefined);
        if (params.action === "wait" || params.action === "stop") {
          const unexpected = params.action === "stop" && Object.keys(params).some((key) => !["action", "name", "names"].includes(key));
          if (unexpected || (params.names !== undefined && params.name !== undefined) ||
              (targets !== undefined && (!targets.length || targets.some((name) => !name.trim())))) {
            throw new Error(`${params.action} takes one name or nonempty names; omit both for all.`);
          }
        }
        const waited = async (names: readonly string[], seconds: number, all: boolean) => {
          const { reports, pending } = await workers.wait(names, seconds, signal, all);
          const suffix = pending.length ? `\n\npending: ${summarizeNames(pending)}` : "";
          const { text: body, views } = formatReports(reports, current.cwd, BATCH_CHARS - suffix.length);
          const content = (body || "No new reports.") + suffix;
          return text(content, false, { reports: views, pending });
        };
        switch (params.action) {
          case "run": {
            if (!params.tasks?.length) throw new Error("run requires tasks.");
            const defaults: Defaults = {
              cwd: current.cwd,
              trusted: current.isProjectTrusted(),
              model: current.model ? `${current.model.provider}/${current.model.id}` : undefined,
              thinking: pi.getThinkingLevel(),
              resolveModel: modelResolver(current),
            };
            // In the message, not the system prompt: workers of one role keep an identical cacheable prefix.
            const context = params.context?.trim();
            const tasks = validateTasks(params.tasks, defaults, workers.busyNames());
            const created = workers.spawn(context ? tasks.map((task) => ({ ...task, task: `${context}\n\n${task.task}` })) : tasks);
            for (const worker of created) runOwned.add(worker.task.name);
            if (oneShot) return await waited(created.map((worker) => worker.task.name), ONE_SHOT_WAIT_S, true);
            const explicitModels = new Set(params.tasks.filter((task) => task.model?.trim()).map((task) => task.name));
            return text(formatStarted(created, explicitModels));
          }
          case "send": {
            if (!params.name || !params.message?.trim()) throw new Error("send requires name and message.");
            workers.get(params.name);
            // Owned before awaiting: Esc during a slow steer reply must still stop it.
            const owned = runOwned.has(params.name);
            runOwned.add(params.name);
            let outcome;
            try {
              outcome = await workers.send(params.name, params.message, signal);
            } catch (error) {
              // A rejected send (e.g. unknown report reference) must not give
              // this run ownership of a previous run's background work.
              if (!owned) runOwned.delete(params.name);
              throw error;
            }
            return oneShot ? await waited([params.name], ONE_SHOT_WAIT_S, true) : text(`${params.name}: ${outcome}`);
          }
          case "wait":
            return await waited(targets ?? [], params.seconds ?? 120, params.all === true);
          case "stop": {
            const stopped = workers.stop(targets ?? [...workers.workers.keys()]);
            return text(stopped.length ? `stopping: ${summarizeNames(stopped)}` : "Nothing to stop.");
          }
          case "list": {
            const held = new Set(workers.outbox.map((report) => report.sessionId));
            const busy = workers.busyNames();
            const rank = (worker: Worker) => busy.has(worker.task.name) ? 0 : held.has(worker.sessionId) ? 1 : 2;
            const ordered = [...workers.workers.values()].sort((a, b) => rank(a) - rank(b) || (b.finishedAt ?? 0) - (a.finishedAt ?? 0));
            const lines = ordered.slice(0, LIST_LIMIT).map((worker) => describe(worker, held.has(worker.sessionId)));
            if (ordered.length > LIST_LIMIT) lines.push(`+${ordered.length - LIST_LIMIT} more`);
            return text(lines.join("\n") || "No subagents.");
          }
        }
      } catch (error) {
        return text(truncateError(error instanceof Error ? error.message : String(error)), true);
      }
    },
  });

  pi.registerCommand("subagents", {
    description: COMMAND_DESCRIPTION,
    getArgumentCompletions: (prefix) => {
      const names = [...(manager?.workers.keys() ?? [])];
      const trimmed = prefix.trim();
      const parts = trimmed ? trimmed.split(/\s+/) : [];
      const trailingSpace = /\s$/.test(prefix);
      if (parts.length > 2 || (parts.length === 2 && trailingSpace)) return null;
      const match = (options: readonly string[], stem: string, base: string) => {
        const found = options.filter((option) => option.startsWith(stem));
        return found.length ? found.map((option) => ({ value: `${base}${option}`, label: option })) : null;
      };
      if (parts.length === 0 || (parts.length === 1 && !trailingSpace)) return match(["show", "stop", "auto"], parts[0] ?? "", "");
      const [sub, arg = ""] = parts;
      const stem = trailingSpace ? "" : arg;
      if (sub === "auto") return match(["on", "off"], stem, "auto ");
      if (sub === "stop") return match(["all", ...names], stem, "stop ");
      if (sub === "show") return match(names, stem, "show ");
      return null;
    },
    handler: async (args, current) => {
      const [command, value] = args.trim().split(/\s+/);
      if (command === "deliver") return delivery.deliver(value, current); // One-use internal wake ticket.
      ctx = current;
      if (command === "auto" && (value === "on" || value === "off")) {
        settings.autoWake = value === "on";
        current.ui.notify(`Subagent reports ${settings.autoWake ? "wake the agent" : "wait for your next prompt"}.`, "info");
        return;
      }
      if (command === "stop") {
        const names = !value || value === "all" ? [...(manager?.workers.keys() ?? [])] : [value];
        try { current.ui.notify(`Stopping: ${manager?.stop(names).join(", ") || "nothing"}`, "info"); }
        catch (error) { current.ui.notify(String(error), "error"); }
        return;
      }
      if (command === "show") {
        if (!value) { current.ui.notify("Usage: /subagents show <name>", "warning"); return; }
        const worker = manager?.workers.get(value);
        if (!worker) { current.ui.notify(`No subagent named "${value}".`, "error"); return; }
        if (!worker.report) { current.ui.notify(`${describe(worker, false, true)}\nNo finished report yet.`, "info"); return; }
        const summary = formatReport(worker.report, REPORT_CHARS, current.cwd);
        const pathLine = worker.report.path ? `\npath: ${worker.report.path}` : "";
        current.ui.notify(`${summary}${pathLine}`, "info");
        return;
      }
      if (command) { current.ui.notify("Usage: /subagents [show <name> | stop [name|all] | auto on|off]", "warning"); return; }
      // Cost is shown here only: the user sees it, and the model does not pay for it in every report.
      const held = new Set((manager?.outbox ?? []).map((report) => report.sessionId));
      const lines = [...(manager?.workers.values() ?? [])].map((worker) => `${describe(worker, held.has(worker.sessionId), true)} $${worker.total.cost.toFixed(2)}`);
      current.ui.notify(`${lines.join("\n") || "No subagents."}\nauto-wake: ${settings.autoWake ? "on" : "off"}`, "info");
    },
  });
}
