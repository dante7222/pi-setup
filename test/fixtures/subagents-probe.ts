import { appendFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Loaded after subagents in the temporary agent directory, in both parent and workers.
export default function probe(pi: ExtensionAPI) {
  const log = process.env.PI_TEST_PROCESS_LOG;
  if (!log) return;
  pi.on("session_start", async (_event, ctx) => {
    const index = process.argv.indexOf("--session-id");
    const record = {
      pid: process.pid,
      requested: index < 0 ? undefined : process.argv[index + 1],
      session: ctx.sessionManager.getSessionId(),
      file: ctx.sessionManager.getSessionFile(),
      trusted: ctx.isProjectTrusted(),
    };
    appendFileSync(log, `${JSON.stringify(record)}\n`);
    if (process.env.PI_TEST_PAUSE === "startup") await delay(500);
    if (process.env.PI_TEST_CUSTOM_START) pi.sendMessage({ customType: "test-start", content: "Startup note", display: false });
  });

  if (process.env.PI_SUBAGENT) {
    if (process.env.PI_TEST_PAUSE) {
      const pause = async () => {
        pi.appendEntry("test-worker-input");
        await delay(500);
      };
      if (process.env.PI_TEST_PAUSE === "input") pi.on("input", pause);
      if (process.env.PI_TEST_PAUSE === "handled") pi.on("input", async () => { await pause(); return { action: "handled" }; });
      if (process.env.PI_TEST_PAUSE === "replacement") {
        pi.on("input", (event) => {
          if (event.source !== "rpc") return;
          pi.sendUserMessage("REPLACEMENT");
          return { action: "handled" };
        });
        pi.on("before_agent_start", pause);
      }
      if (process.env.PI_TEST_PAUSE === "prepare") pi.on("before_agent_start", pause);
      if (process.env.PI_TEST_PAUSE === "continuation" || process.env.PI_TEST_PAUSE === "merged") pi.on("before_agent_start", (event) => {
        if (event.messageType === "user" && event.prompt.includes("_FOLLOW_UP")) return pause();
      });
      // EOF alone does not stop Pi from finishing a pending prompt during shutdown.
      pi.on("session_shutdown", async () => { await delay(900); });
    }
    if (process.env.PI_TEST_CRASH) {
      pi.on("message_start", (event) => { if (event.message.role === "user") process.exit(44); });
    }
    return;
  }
  if (process.env.PI_TEST_COLLISION) pi.registerCommand("subagents", { description: "Unrelated command", handler: async () => {} });
  pi.on("input", async (event, ctx) => {
    if (event.text === "REAL_DEFERRED_PROMPT") await delay(300);
    if (event.text !== "PROMPT_IN_PREFLIGHT") return;
    // The test holds the dialog open until the worker finishes, then leaves Pi
    // in the idle-looking input hook until the report is actually persisted.
    await ctx.ui.confirm("Test input", "Continue?");
    const deadline = Date.now() + 5000;
    while (!ctx.sessionManager.getEntries().some((entry) => entry.type === "custom_message" && entry.customType === "subagent-report")) {
      if (Date.now() > deadline) throw new Error("Missing worker report");
      await delay(5);
    }
  });
  if (!process.env.PI_TEST_SLOW_SETTLE) return;
  const unsubscribe = pi.on("agent_settled", async () => {
    unsubscribe();
    // Pi defers triggerTurn until all settled hooks finish. Outlast the old 3s recovery check.
    pi.appendEntry("test-settle-start");
    await delay(3500);
    pi.appendEntry("test-slow-settle");
  });
}
