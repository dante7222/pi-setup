import assert from "node:assert/strict";
import test from "node:test";
import { stripVTControlCharacters } from "node:util";
import tokyoNightFooter from "../extensions/tokyo-night-footer/index.ts";

function harness(mode) {
  const handlers = new Map();
  let editor, footer, widget, renders = 0;
  const theme = { name: "test", fg: (_color, text) => text, bold: (text) => text,
    getColorMode: () => "none", getFgAnsi: () => "" };
  const tui = { terminal: { rows: 40, columns: 220 }, requestRender() { renders++; } };
  const ctx = {
    mode, hasUI: true, cwd: "/work",
    model: { provider: "test", id: "test", name: "Test model", contextWindow: 100_000 },
    getContextUsage: () => ({ tokens: 0 }), getSystemPrompt: () => "system",
    sessionManager: { getSessionId: () => "star", getBranch: () => [], getLeafId: () => null },
    ui: { theme, setStatus() {},
      setWidget(_key, lines) { widget = lines?.[0]; },
      setFooter(create) {
        footer = create(tui, theme, { getGitBranch: () => "", getExtensionStatuses: () => new Map(),
          onBranchChange: () => () => {} });
      },
      setEditorComponent(create) {
        editor = create(tui, { borderColor: (text) => text, selectList: {} }, { matches: () => false });
      },
    },
  };
  const pi = {
    on(name, handler) { handlers.set(name, handler); return () => handlers.delete(name); },
    getSessionName: () => undefined, getThinkingLevel: () => "off", getActiveTools: () => [], getAllTools: () => [],
    exec: () => new Promise(() => {}),
  };
  tokyoNightFooter(pi);
  const emit = (type, event = {}) => handlers.get(type)?.({ type, ...event }, ctx);
  return {
    emit, handlers,
    star: () => stripVTControlCharacters(editor.render(120)[0]).match(/^╭── (\S) /)?.[1],
    get widget() { return stripVTControlCharacters(widget ?? ""); },
    get footer() { return footer; },
    get renders() { return renders; },
  };
}

test("the star spins at 120 ms while working, not before a run or after settlement", (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const h = harness("tui");
  h.emit("session_start");
  t.mock.timers.tick(1_200);
  assert.equal(h.star(), "✻");
  assert.equal(h.renders, 0);
  h.emit("agent_start");
  const seen = [h.star()];
  for (let tick = 0; tick < 12; tick++) {
    t.mock.timers.tick(120);
    seen.push(h.star());
  }
  assert.deepEqual(seen, ["·", "✢", "✳", "✶", "✻", "✽", "✽", "✻", "✶", "✳", "✢", "·", "·"]);
  assert.equal(h.renders, 13);
  h.emit("agent_end");
  t.mock.timers.tick(120);
  assert.equal(h.star(), "✢", "low-level retries still count as working");
  h.emit("agent_settled");
  t.mock.timers.tick(1_200);
  assert.equal(h.renders, 15, "no idle redraws after settlement");
  assert.equal(h.star(), "✻");
  h.emit("agent_start");
  h.emit("session_shutdown");
  t.mock.timers.tick(1_200);
  assert.equal(h.renders, 16, "no redraws after shutdown");
  assert.equal(h.star(), "✻");
});

test("opt-in idle animation runs until the footer is disposed", (t) => {
  const previous = process.env.PI_TOKYO_NIGHT_IDLE_ANIMATION;
  process.env.PI_TOKYO_NIGHT_IDLE_ANIMATION = "1";
  t.after(() => {
    if (previous === undefined) delete process.env.PI_TOKYO_NIGHT_IDLE_ANIMATION;
    else process.env.PI_TOKYO_NIGHT_IDLE_ANIMATION = previous;
  });
  t.mock.timers.enable({ apis: ["setInterval"] });
  const h = harness("tui");
  h.emit("session_start");
  t.mock.timers.tick(240);
  assert.equal(h.star(), "✳");
  h.footer.dispose();
  t.mock.timers.tick(1_200);
  assert.equal(h.renders, 2);
  h.emit("session_shutdown");
});

test("no actionable turn boundary is registered in non-TUI modes", () => {
  for (const mode of ["print", "rpc", "json", "tui"]) {
    const h = harness(mode);
    assert.equal(h.handlers.has("turn_end"), false);
    h.emit("session_start");
    assert.equal(h.handlers.has("turn_end"), mode === "tui");
    h.emit("session_shutdown");
    assert.equal(h.handlers.has("turn_end"), false);
  }
});

test("Prime Agent's widget shows a still star", () => {
  const h = harness(undefined);
  h.emit("session_start");
  assert.match(h.widget, /^ ✻ /);
  h.emit("session_shutdown");
});
