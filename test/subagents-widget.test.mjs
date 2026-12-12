import assert from "node:assert/strict";
import test from "node:test";
import { stripVTControlCharacters } from "node:util";
import { visibleWidth } from "@earendil-works/pi-tui";
import { loadThemeFromPath } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import { formatTokens, MAX_ROWS, renderWidget, shortModelName, widgetCounts } from "../extensions/subagents/widget.ts";

const theme = loadThemeFromPath(new URL("../themes/tokyo-night.json", import.meta.url).pathname, "truecolor");
const rows = [
  { name: "review-auth", role: "reviewer", model: "GPT-6 Astra", thinking: "xhigh", state: "running", contextTokens: 92_000, contextWindow: 272_000 },
  { name: "fixer", role: "worker", model: "Opus 5.5", thinking: "high", state: "stopping", contextTokens: 250_000, contextWindow: 272_000 },
  { name: "tester", role: "tester", model: "Sonnet 5.5", state: "queued" },
  { name: "scout", role: "explorer", model: "GPT-6 Astra", thinking: "low", state: "running" },
];

test("one header and one line per subagent with role first, short model, effort and context, no cost", () => {
  const lines = renderWidget(rows, theme, 160).map(stripVTControlCharacters);
  assert.deepEqual(lines, [
    "Subagents  3 running · 1 queued",
    " ● reviewer  review-auth  GPT-6 Astra xhigh  ━━━━━━━━━━  34%",
    " ● worker    fixer        Opus 5.5 high      ━━━━━━━━━━  92%",
    " ○ tester    tester       Sonnet 5.5                  queued",
    " ● explorer  scout        GPT-6 Astra low           starting",
  ]);
  // Compact columns: wide panes do not stretch rows to the right edge.
  assert.ok(lines.every((line) => line.length < 70));
  // Effort keeps its thinking-level colour.
  assert.ok(renderWidget(rows, theme, 160)[1].includes(theme.getFgAnsi("thinkingXhigh")));
});

test("model names drop vendor prefixes and region suffixes", () => {
  assert.equal(shortModelName("Claude Opus 5.5"), "Opus 5.5");
  assert.equal(shortModelName("Claude Sonnet 5.5 (Global)"), "Sonnet 5.5");
  assert.equal(shortModelName("GPT-6 Astra"), "GPT-6 Astra");
});

test("context uses the footer's thresholds and colours", () => {
  const [, ok, high] = renderWidget(rows, theme, 100);
  assert.ok(ok.includes(theme.getFgAnsi("success")));
  assert.ok(high.includes(theme.getFgAnsi("error")));
  const [, warn] = renderWidget([{ ...rows[0], contextTokens: 210_000 }], theme, 100);
  assert.ok(warn.includes(theme.getFgAnsi("warning")));
  const [, nearLimit] = renderWidget([{ ...rows[0], contextWindow: 100_000, contextTokens: 74_000, compactionReserve: 20_000 }], theme, 100);
  assert.ok(nearLimit.includes(theme.getFgAnsi("error")), "colour warns before auto-compaction");
  assert.match(stripVTControlCharacters(nearLimit), /74%$/, "percentage still describes the full window");
});

test("every line fits the width and clipping never inserts a colour reset", () => {
  for (const width of [1, 12, 24, 36, 49, 50, 60, 100, 200]) {
    for (const line of renderWidget(rows, theme, width)) {
      assert.ok(visibleWidth(line) <= width, `width ${width}: ${visibleWidth(line)}`);
    }
  }
  const long = [{ ...rows[0], model: "A Very Long Experimental Model Name", thinking: "xhigh" }];
  for (const line of renderWidget(long, theme, 52).slice(1)) assert.ok(!line.includes("\x1b[0m"), JSON.stringify(line));
  // The model is clipped before the effort, which stays visible.
  assert.match(stripVTControlCharacters(renderWidget(long, theme, 52)[1]), /…\s?xhigh\s+━/);
  // Narrow panes drop the model and clip the name, keeping the role and context.
  assert.match(stripVTControlCharacters(renderWidget(rows, theme, 36)[1]), /^ ● reviewer  revie…\s+━+\s+34%$/);
});

test("nothing to show renders nothing", () => {
  assert.deepEqual(renderWidget([], theme, 100), []);
  assert.equal(formatTokens(950), "950");
  assert.equal(formatTokens(92_400), "92k");
  assert.equal(formatTokens(1_250_000), "1.3M");
});

test("finished rows show their outcome; running rows show the current tool", () => {
  const lines = renderWidget([
    { ...rows[0], tool: "bash" },
    { name: "ok", role: "worker", model: "Opus 5.5", state: "done", contextTokens: 5000, contextWindow: 272_000 },
    { name: "bad", role: "tester", model: "Opus 5.5", state: "failed" },
    { name: "halt", role: "explorer", model: "Opus 5.5", state: "cancelled" },
  ], theme, 160).map(stripVTControlCharacters);
  assert.equal(lines[0], "Subagents  1 running");
  assert.match(lines[1], /34%  bash$/);
  assert.match(lines[2], /^ ✓ worker\s+ok\s+Opus 5\.5\s+done$/);
  assert.match(lines[3], /^ ✗ tester\s+bad\s+Opus 5\.5\s+failed$/);
  assert.match(lines[4], /^ ■ explorer\s+halt\s+Opus 5\.5\s+cancelled$/);
  assert.equal(widgetCounts([{ name: "x", role: "worker", state: "done" }]), "");
});

test("rows beyond the cap collapse into a +N more line, hiding finished rows first", () => {
  const many = [
    ...Array.from({ length: 4 }, (_, index) => ({ name: `done${index}`, role: "worker", state: "done" })),
    ...Array.from({ length: MAX_ROWS }, (_, index) => ({ name: `run${index}`, role: "worker", state: "running" })),
  ];
  const lines = renderWidget(many, theme, 100).map(stripVTControlCharacters);
  assert.equal(lines.length, 1 + MAX_ROWS);
  assert.equal(lines.at(-1), ` +${many.length - (MAX_ROWS - 1)} more`);
  assert.ok(lines.slice(1, -1).every((line) => line.includes("run")));
  assert.equal(renderWidget(many.slice(0, MAX_ROWS), theme, 100).length, 1 + MAX_ROWS);
});
