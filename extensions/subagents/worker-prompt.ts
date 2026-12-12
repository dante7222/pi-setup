import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, NormalizedBuildSystemPromptOptions } from "@earendil-works/pi-coding-agent";

// Loaded only into worker processes with `-e`. Unlike --append-system-prompt, a
// prompt section keeps Pi's normal APPEND_SYSTEM.md discovery.
export default function subagentWorkerPrompt(pi: ExtensionAPI): void {
  const prompt = process.env.PI_SUBAGENT_PROMPT;
  if (process.env.PI_SUBAGENT !== "1" || !prompt) return;
  // One reminder per run. Only a prompt fires before_agent_start; the continuation a
  // reminder requests does not, so a model that stays silent cannot loop.
  let reminded = false;
  let lastAssistant: AssistantMessage | undefined;
  let options: NormalizedBuildSystemPromptOptions | undefined;
  const includeInOverride = () => {
    if (options?.forceSystemPrompt !== undefined && !options.forceSystemPrompt.includes(prompt)) {
      options.forceSystemPrompt += `\n\n${prompt}`;
    }
  };
  // Pi may persist a user message on pre-start abort. Keep only the initial
  // task prefix, before input transforms and merged sends. A previously handled
  // task has zero recoverable characters, even in a session with no user entry.
  const taskChars = Number(process.env.PI_SUBAGENT_TASK_CHARS);
  let original: string | undefined;
  const stopCapture = taskChars > 0 ? pi.on("input", ({ text, source }) => {
    // A handler can replace the RPC input with pi.sendUserMessage() before
    // returning handled. Never put the consumed input on that extension turn.
    original = source === "rpc" ? text.slice(0, taskChars) : undefined;
  }) : undefined;
  // Pi 1.10 aborts *before* session_shutdown. An async input handler can
  // finish afterwards, when there's no longer a run for shutdown to abort.
  // Park only those late starts until RPC exits; do not interrupt cleanup or
  // credential writes. In particular, never park a run shutdown is awaiting.
  let quitting = false;
  pi.on("session_shutdown", (event) => { quitting = event.reason === "quit"; });
  pi.on("session_before_compact", () => quitting ? { cancel: true } : undefined);
  pi.on("before_agent_start", (event) => {
    if (quitting) return new Promise<never>(() => {});
    if (event.messageType === "user") stopCapture?.(); // Later steers cannot replace this turn's task.
    reminded = false;
    lastAssistant = undefined;
    options = event.systemPromptOptions;
    options.sections.subagent = prompt;
    includeInOverride();
  });
  // Pi 1.10 keeps the same mutable options through agent_start. Check again after
  // later handlers: Pi projects forced text *after* context_with_system.
  pi.on("agent_start", () => {
    includeInOverride();
    options = undefined;
  });
  pi.on("message_end", ({ message }, ctx) => {
    if (message.role !== "user") return;
    const task = original;
    original = undefined;
    if (!ctx.signal?.aborted) return;
    const prior = ctx.sessionManager.getEntries().some((entry) => entry.type === "message" && entry.message.role === "user");
    const content = !prior && task ? task : "[Follow-up cancelled before delivery.]";
    return { message: { ...message, content } };
  });
  // Recovery can omit a length stop from the projection even if compaction fails.
  // Each actual retry supersedes the previous attempt before settlement.
  pi.on("agent_end", (event) => {
    lastAssistant = event.messages.findLast((message) => message.role === "assistant");
  });
  // Only the final text reaches the parent. A run about to end without one (tool calls
  // only, an answer cut off at the output limit) is asked once more instead of failing.
  // Provider errors and aborts are left alone: asking again would not help.
  pi.on("agent_before_settle", (event) => {
    if (reminded || event.outcome !== "completed") return;
    const last = lastAssistant ?? event.context.contextMessages.findLast((message) => message.role === "assistant");
    if (!last || (last.stopReason === "stop" && last.content.every((part) => part.type !== "toolCall") && last.content.some((part) => part.type === "text" && part.text.trim()))) return;
    reminded = true;
    return {
      entries: [...event.entries, { type: "custom_message", customType: "subagent-report-reminder", content: "Reply now with your final report as text.", display: false }],
      continue: true,
    };
  });
  // Nobody knows whether an idle worker will be continued, and its cache refreshes would be
  // paid for without appearing in any report. During a run Pi's own decision stands.
  pi.on("cache_warming_decision", (_event, ctx) => ctx.isIdle() ? { action: "stop" } : undefined);
}
