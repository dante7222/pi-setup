import assert from "node:assert/strict";
import { basename } from "node:path";
import test from "node:test";
import { BATCH_CHARS, REPORT_CHARS, formatReport, formatReports, reportLimits, truncateBody, truncateError } from "../extensions/subagents/report.ts";
import { REPORT_TARGET_CHARS, ROLES, systemPrompt } from "../extensions/subagents/tasks.ts";

const dir = `/reports/${"session-".repeat(10)}`;
function report(i = 0, overrides = {}) {
  return {
    name: `w${i}`, state: "done", sessionId: `sub-w${i}-id`, batch: i, path: `${dir}/sub-w${i}-id-1.md`,
    seconds: 12, tokens: 15300, cost: 0.3, text: `Finding-${i}: tests passed.`, ...overrides,
  };
}

test("small reports keep findings and state, not TUI usage; all roles have the writing target", () => {
  assert.equal(BATCH_CHARS, 6000);
  assert.equal(REPORT_CHARS, 1500);
  assert.equal(REPORT_TARGET_CHARS, 900);
  for (const [role, instructions] of Object.entries(ROLES)) {
    assert.ok(systemPrompt(role).includes(instructions));
    assert.match(systemPrompt(role), /aim under 900 characters/);
  }
  assert.equal(formatReport(report()), "[w0: done]\nFinding-0: tests passed.");
  const failed = formatReport(report(1, { state: "failed", error: "exit 1", partial: true, replaced: true, text: "" }));
  assert.match(failed, /^\[w1: failed partial \(replaced\)\]\nerror: exit 1$/);
  assert.match(formatReport(report(2, { state: "cancelled" })), /^\[w2: cancelled\]/);
  assert.deepEqual(formatReports([]), { text: "", views: [] });
});

test("errors preserve opening and stderr tail within the 250 character limit", () => {
  assert.equal(truncateError("a".repeat(250)), "a".repeat(250));
  const error = `Worker exited: ${"noise ".repeat(20000)}ENOSPC`;
  const truncated = truncateError(error);
  assert.equal(truncated.length, 250);
  assert.match(truncated, /^Worker exited: .* \.\.\. .*ENOSPC$/);
  assert.equal(formatReport(report(0, { state: "failed", error, text: "" })), `[w0: failed]\nerror: ${truncated}`);
});

test("truncateBody counts its marker and points to precisely the missing lines", () => {
  const lines = Array.from({ length: 300 }, (_, i) => `finding ${i} ${"z".repeat(20)}`);
  const text = lines.join("\n");
  for (const limit of [350, 1500, 4000, text.length - 1]) {
    const body = truncateBody(text, limit, "/saved/report.md");
    assert.ok(body.length <= limit);
    const result = body.split("\n");
    const index = result.findIndex((line) => line.startsWith("[truncated"));
    const [, from, to, offset, count] = /lines (\d+)-(\d+) of 300; full report: \/saved\/report\.md \(read offset=(\d+) limit=(\d+)\)/.exec(result[index]).map(Number);
    assert.equal(offset, from);
    assert.equal(count, to - from + 1);
    assert.deepEqual(result.slice(0, index), lines.slice(0, from - 1));
    assert.deepEqual(result.slice(index + 1), lines.slice(to));
    assert.ok(result[0].startsWith("finding 0 ") && result.at(-1).startsWith("finding 299 "));
  }
  const cut = truncateBody(`${"x".repeat(10000)}\nmiddle\n${"y".repeat(10000)}\nverdict`, 4000, "/saved/worker.md");
  assert.ok(cut.length <= 4000);
  assert.match(cut, /^x+…\n\[truncated lines 1-3 of 4; .*read offset=1 limit=3\)\]\nverdict$/);
  const compact = truncateBody(text, 80, "/saved/report.md");
  assert.ok(compact.length <= 80);
  assert.match(compact, /\[truncated: \/saved\/report\.md \(read offset=\d+ limit=\d+\)\]/);
  const unsaved = truncateBody(text, 4000);
  assert.match(unsaved, /full report unavailable on disk/);
  assert.doesNotMatch(unsaved, /read offset=/);
});

test("tiny limits, oversized paths and boundary cuts never overflow or split a surrogate pair", () => {
  const text = "\u{1D11E}".repeat(2100);
  assert.equal(truncateBody(text, text.length), text);
  assert.equal(truncateBody(text, -5), "");
  assert.ok(truncateError(text).isWellFormed());
  for (const path of [undefined, "/a/b", `/${"very-long-path".repeat(500)}.md`]) {
    for (const limit of [...Array(180).keys(), 250, 1499, 1500, 4000]) {
      const sample = report(0, { path, text, state: "failed", error: text, files: [text], overlaps: { [text]: ["w2"] } });
      for (const value of [truncateBody(text, limit, path), formatReport(sample, limit)]) {
        assert.ok(value.length <= limit, `${value.length} > ${limit}`);
        assert.ok(value.isWellFormed());
      }
    }
  }
});

test("only paths visible in the delivered body are redundant; overlaps still warn", () => {
  const files = ["a.ts", "src/b.ts", "c.ts", "d.ts", "e.ts"].map((path) => `/repo/${path}`);
  const text = "Edited `a.ts:17`, /repo/src/b.ts, and ./c.ts. Tested d.tsx and other/e.ts.";
  const result = formatReport(report(0, { files, text, overlaps: { "/repo/a.ts": ["w1"] } }), 1500, "/repo");
  assert.equal(result, `[w0: done]\nedited: d.ts, e.ts\noverlap: a.ts (w1)\n${text}`);
  assert.doesNotMatch(formatReport(report(0, { files: files.slice(0, 3), text }), 1500, "/repo"), /edited:/);
  const middle = `start\n${"long line\n".repeat(300)}a.ts\n${"long line\n".repeat(300)}verdict`;
  assert.match(formatReport(report(0, { files: files.slice(0, 1), text: middle }), 1500, "/repo"), /\nedited: a\.ts\n/);
});

test("making room for edits restores paths cut from the preview", () => {
  const result = formatReport(report(0, {
    name: "worker", text: `${"x".repeat(1388)} a.ts ${"z".repeat(2000)}`,
    files: ["/repo/a.ts", "/repo/b.ts"], path: "/saved/worker.md", seconds: 0, tokens: 0,
  }), 1500, "/repo");
  assert.ok(result.length <= 1500);
  assert.match(result, /\nedited: a\.ts, b\.ts\nx+…\n\[truncated/);
});

test("limits charge separators and all metadata, and redistribute spare space to longer reports", () => {
  assert.deepEqual(reportLimits([9000, 20, 9000], 1020), [500, 20, 500]);
  const block = report(0, { text: "a".repeat(1501) });
  assert.ok(formatReport(block, 9000).length <= 1500);
  const exact = report(1, { text: "a".repeat(1500 - "[w1: done]\n".length) });
  assert.equal(formatReport(exact).length, 1500);
  const four = formatReports([exact, exact, exact, exact]);
  assert.ok(four.text.length <= 6000);
  assert.match(four.text, /truncated/);
  const short = report(2, { text: "tiny" });
  const mixed = formatReports([...Array(20).fill(short), block]);
  assert.ok(mixed.text.endsWith(formatReport(block)));
  const onTarget = Array.from({ length: 6 }, (_, i) => report(i, { text: "x".repeat(900) }));
  assert.equal(formatReports(onTarget).text, onTarget.map((r) => formatReport(r)).join("\n\n"));
});

const files = Array.from({ length: 30 }, (_, i) => `/repo/${"dir/".repeat(40)}file-${i}.ts`);
const overlaps = Object.fromEntries(["/repo/shared.ts", ...files].map((file) => [file, ["w3", "w4", "w5", "w6", "w7"]]));

for (const size of [1, 4, 16, 32, 64]) {
  test(`${size} metadata-heavy reports stay within both caps, including a wait suffix`, () => {
    const reports = Array.from({ length: size }, (_, i) => report(i, {
      files, overlaps, partial: i === 1, replaced: i === 2, state: i % 2 ? "failed" : "done",
      error: i % 2 ? `exit-${i} ${"noise".repeat(500)} ENOSPC` : undefined,
      text: `Finding-${i}: ${"detail ".repeat(500)}\nVERDICT-${i}`,
    }));
    for (const suffix of ["", `\n\npending: ${"a, ".repeat(196)}b`]) {
      const result = formatReports(reports, "/repo", 6000 - suffix.length);
      assert.ok((result.text + suffix).length <= 6000);
      assert.equal(result.views.length, reports.length);
      assert.doesNotMatch(result.text, /12s|15k tok/);
      assert.ok(result.text.includes(dir));
      assert.match(result.text, /read offset=/);
      for (const [i, r] of reports.entries()) {
        assert.ok(result.text.includes(`[${r.name}: ${r.state}`), `absent ${r.name}`);
        assert.ok(result.text.includes(basename(r.path)), `absent ${r.path}`);
        assert.ok(result.views[i].body.includes(`Finding-${i}`));
        assert.ok(result.views[i].overlap.includes("shared.ts"));
        assert.ok(formatReport(r, 1500, "/repo").length <= 1500);
      }
      assert.equal(result.text.match(/overlap[:!]/g).length, size);
      if (size >= 4) assert.match(result.text, /partial[\s\S]*replaced/);
      if (size <= 16) {
        for (const section of result.text.split("\n\n")) {
          assert.ok(section.length <= 1500);
          assert.match(section, /Finding-/);
          assert.match(section, /overlap: shared\.ts/);
        }
      }
    }
  });
}

test("wide previews keep substantive findings after short headings and share the directory", () => {
  for (const size of [8, 16]) {
    const reports = Array.from({ length: size }, (_, i) => report(i, {
      text: `${size === 8 ? "Summary\n" : ""}Evidence-${i}: ${"x".repeat(3000)}${size === 8 ? "\nVerdict" : ""}`,
    }));
    const { text } = formatReports(reports);
    assert.ok(text.length > 5600 && text.length <= BATCH_CHARS, `used ${text.length} characters`);
    assert.equal(text.split(dir).length, 2);
    for (const [i, r] of reports.entries()) {
      assert.ok(text.includes(`Evidence-${i}: `));
      assert.ok(text.includes(basename(r.path)));
    }
    if (size === 8) assert.equal(text.match(/Verdict/g).length, 8);
  }
});

test("long disk paths still fit alongside a useful overlap warning, error and finding", () => {
  const path = `/${"directory/".repeat(112)}run-1.md`;
  const result = formatReport(report(0, { path, files, overlaps, state: "failed", error: "e".repeat(500), text: `Finding: ${"x".repeat(5000)}` }), 1500, "/repo");
  assert.ok(result.length <= 1500);
  assert.ok(result.includes(path));
  assert.match(result, /error: .*\n(?:edited: .*\n)?overlap: shared\.ts .*\nFinding: .*\n.*read offset=1 limit=1/);
});

test("condensed deliveries distinguish repeated names, saved runs and unavailable files", () => {
  const reports = Array.from({ length: 64 }, (_, i) => report(i, {
    name: "repeat", text: `first line ${i}\n${"x".repeat(3000)}`, path: i === 5 ? undefined : `${dir}/sub-repeat-id-${i}.md`,
  }));
  const { text } = formatReports(reports, undefined, 5400);
  assert.equal(text.match(/\[repeat: done\]/g).length, 64);
  assert.equal(text.split(dir).length, 2);
  assert.match(text, /not saved/);
  for (const { path } of reports) if (path) assert.ok(text.includes(basename(path)));
  const unsaved = formatReports(reports.map((r) => ({ ...r, path: undefined })), undefined, 4000);
  assert.match(unsaved.text, /unavailable on disk/);
  assert.doesNotMatch(unsaved.text, /read offset=/);
});

test("even maximum names fit a wide status index; extreme overflow explicitly counts omissions", () => {
  const reports = Array.from({ length: 500 }, (_, i) => report(i, {
    name: `w${String(i).padStart(31, "0")}`, text: "x".repeat(3000), state: "cancelled", partial: true, replaced: true,
    path: `${dir}/sub-${String(i).padStart(32, "0")}-id-1.md`, overlaps,
  }));
  const wide = formatReports(reports.slice(0, 64), "/repo", 5400);
  assert.ok(wide.text.length <= 5400 && wide.text.includes(dir));
  for (const r of reports.slice(0, 64)) assert.ok(wide.text.includes(r.name));
  const overflow = formatReports(reports, "/repo");
  const omitted = Number(/\+(\d+) statuses omitted/.exec(overflow.text)[1]);
  assert.equal(overflow.text.match(/: cancelled/g).length + omitted, reports.length);
  assert.equal(overflow.views.length, reports.length);
  assert.ok(overflow.text.length <= 6000 && overflow.text.includes(dir));
  for (const budget of [0, 1, 20, 250, 1200, 5400, 6000, 12000]) {
    assert.ok(formatReports(reports.slice(0, 64), "/repo", budget).text.length <= Math.min(6000, budget));
  }
});
