import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext, UIPromptEndEvent, UIPromptStartEvent } from "@earendil-works/pi-coding-agent";
import { DialogTracker } from "../shared/dialogs.ts";
import type { Report, SubagentManager } from "./manager.ts";
import type { ReportDetails } from "./render.ts";
import { BATCH_CHARS, formatReports, REPORT_CHARS } from "./report.ts";

export const REPORT_TYPE = "subagent-report";
export const COMMAND_DESCRIPTION = "List subagents; show <name>; stop [name|all]; auto on|off (wake on reports)";
const COALESCE_MS = 1500;
const RETRY_MS = 2000;
const VERIFY_MS = 3000;
const WAKE_TIMEOUT_MS = 15_000;

function messageFor(reports: Report[], cwd: string) {
  // Pi projects custom messages as user input, including during compaction.
  const label = "Subagent reports:\n";
  const { text, views } = formatReports(reports, cwd, (reports.length === 1 ? REPORT_CHARS : BATCH_CHARS) - label.length);
  return {
    customType: REPORT_TYPE, content: label + text, display: true,
    details: { reports: views, deliveryId: randomUUID() } satisfies ReportDetails & { deliveryId: string },
  };
}

export interface PendingDelivery {
  message: ReturnType<typeof messageFor>;
}

/** A batch belongs either to the manager (available to wait), or to Pi pending persistence. */
export function createDelivery(pi: ExtensionAPI, parent: () => { manager?: SubagentManager; ctx?: ExtensionContext; wake: boolean }) {
  const dialogs = new DialogTracker();
  let timer: NodeJS.Timeout | undefined;
  let due = Infinity;
  let pending: PendingDelivery[] = [];
  let ticket: { id: string; timeout: NodeJS.Timeout } | undefined;

  function cancelTicket() {
    clearTimeout(ticket?.timeout);
    ticket = undefined;
  }

  function later(ms: number) {
    const target = Date.now() + ms;
    if (timer && due <= target) return;
    clearTimeout(timer);
    due = target;
    timer = setTimeout(() => { timer = undefined; due = Infinity; flush(); }, ms);
    timer.unref();
  }

  // message_start precedes persistence. A /tree jump can already have moved
  // a committed delivery off the active branch by the time verification runs.
  function verify(ctx: ExtensionContext) {
    if (!pending.length) return;
    const saved = new Set<string>();
    for (const entry of ctx.sessionManager.getEntries()) {
      if (entry.type !== "custom_message" || entry.customType !== REPORT_TYPE) continue;
      const id = (entry.details as { deliveryId?: string } | undefined)?.deliveryId;
      if (id) saved.add(id);
    }
    pending = pending.filter(({ message }) => !saved.has(message.details.deliveryId));
    for (const { message } of pending) {
      try { pi.sendMessage(message, { triggerTurn: false }); }
      catch { /* retain for the next check */ }
    }
    if (pending.length) later(VERIFY_MS);
  }

  function flush(mode: "schedule" | "wake" | "silent" = "schedule") {
    const { manager, ctx, wake } = parent();
    if (!manager || !ctx) return;
    if (!manager.outbox.length) {
      cancelTicket(); // wait may already have consumed the batch.
      if (!pending.length) return;
    }
    if (dialogs.active) return; // Flush after the last dialog closes.
    let cwd: string;
    try {
      if (!ctx.isIdle()) { later(RETRY_MS); return; }
      cwd = ctx.cwd;
      verify(ctx);
      if (ctx.hasPendingMessages()) mode = "silent";
    } catch { later(RETRY_MS); return; }
    if (mode === "schedule" && wake) {
      if (ticket || !manager.outbox.some((report) => manager.isReady(report))) return;
      // Pi reports idle inside agent_settled, but defers commands and triggering
      // messages until all handlers finish. Defer a disposable command, NOT the
      // payload. A dropped command leaves the reports available to wait/reload;
      // a late one cannot send them again after the silent fallback.
      const id = randomUUID();
      const timeout = setTimeout(() => { cancelTicket(); flush("silent"); }, WAKE_TIMEOUT_MS);
      timeout.unref();
      ticket = { id, timeout };
      try {
        // Pi suffixes *both* commands on a name collision. An unresolved slash
        // command would otherwise become a real user prompt, including the ID.
        const command = pi.getCommands().find((item) => item.source === "extension" && item.description === COMMAND_DESCRIPTION && /^subagents(?::\d+)?$/.test(item.name));
        if (command) pi.sendUserMessage(`/${command.name} deliver ${id}`, { expandPromptTemplates: true });
        else flush("silent");
      } catch { cancelTicket(); flush("silent"); }
      return;
    }
    cancelTicket();
    const reports = manager.take((report) => manager.isReady(report));
    if (!reports.length) return;
    const message = messageFor(reports, cwd);
    try { pi.sendMessage(message, { triggerTurn: wake && mode === "wake" }); }
    catch {
      manager.outbox.unshift(...reports);
      later(RETRY_MS);
      return;
    }
    pending.push({ message });
    later(VERIFY_MS);
  }

  function observeDialog(opening: boolean, event: UIPromptStartEvent | UIPromptEndEvent) {
    dialogs.observe(opening, event);
    if (dialogs.active) return;
    // Pi can emit the end *before* the awaiting input handler resumes. Let it
    // return, then recheck idle/ownership, even if the start was observed last.
    if (pending.length || parent().manager?.outbox.length) later(0);
  }
  pi.on("ui_prompt_start", (event) => observeDialog(true, event));
  pi.on("ui_prompt_end", (event) => observeDialog(false, event));
  pi.on("agent_before_settle", (event, ctx) => {
    // Ready during the parent run: commit a draft and continue in that run.
    // Never queue a steer which Esc could discard. Preserve other extensions' drafts.
    const { manager, wake } = parent();
    if (dialogs.active || !manager?.outbox.length || event.outcome !== "completed") return;
    const reports = manager.take((report) => manager.isReady(report));
    if (!reports.length) return;
    const message = messageFor(reports, ctx.cwd);
    cancelTicket();
    pending.push({ message });
    return { entries: [...event.entries, { type: "custom_message", ...message }], continue: event.continue || wake };
  });

  return {
    flush,
    changed() {
      const { manager } = parent();
      if (!manager?.outbox.length) return;
      later(manager.busyNames().size ? COALESCE_MS : 0);
    },
    deliver(id: string, command: ExtensionCommandContext) {
      if (!ticket || ticket.id !== id) return;
      // Pi drains deferred actions in order. Let a user prompt deferred behind
      // this command enter input/preflight before attempting to take the turn.
      setImmediate(async () => {
        if (ticket?.id !== id) return;
        // Pi 1.10's isIdle() ignores preflight, and our input hook could run
        // *after* another async hook. Only navigateTree checks preflight first.
        // Probe with a nonexistent ID: neither failure path navigates or emits
        // tree events. Only the expected lookup error permits a wake; otherwise
        // record silently. Replace when Pi exposes preflight on the context.
        let ready = false;
        try {
          if (!command.sessionManager.getEntry(id)) await command.navigateTree(id);
        } catch (error) {
          ready = error instanceof Error && error.message === `Entry ${id} not found`;
        }
        if (ticket?.id !== id) return;
        cancelTicket();
        flush(ready ? "wake" : "silent");
      });
    },
    restore(items: PendingDelivery[] = []) {
      pending = items;
      flush();
    },
    detach() {
      cancelTicket();
      clearTimeout(timer);
      timer = undefined;
      due = Infinity;
      dialogs.clear();
      const items = pending;
      pending = [];
      return items;
    },
  };
}
