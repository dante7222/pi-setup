import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { agentDir } from "./fixtures/isolated-agent.mjs";
import visualExplainerToggle from "../extensions/visual-explainer-toggle/index.ts";
import webAccessToggle from "../extensions/web-access-toggle/index.ts";

const path = join(agentDir, "settings.json");
const web = "npm:pi-web-access@1.2.3";
const visual = "git:github.com/nicobailon/visual-explainer@feature/diagrams";
const initial = JSON.stringify({ packages: [web, visual] });

async function fixture() {
  await writeFile(path, initial);
  const commands = new Map();
  const pi = { registerCommand: (name, command) => commands.set(name, command.handler) };
  webAccessToggle(pi);
  visualExplainerToggle(pi);
  const notifications = [];
  const f = {
    web: commands.get("web-access"), visual: commands.get("visual-explainer"),
    notifications, reloads: 0,
    ctx: {
      cwd: agentDir, isIdle: () => true, hasUI: true,
      reload: async () => { f.reloads++; },
      ui: {
        select: async () => assert.fail("unexpected selector"),
        notify: (message, type) => notifications.push({ message, type }),
      },
    },
  };
  return f;
}

test("interleaved selectors preserve both decisions, new pins, and unmigrated user settings", async () => {
  const f = await fixture();
  const repinned = { source: `${web}-rc.1`, extensions: ["+index.ts"], extra: { keep: true } };
  const other = { source: "./other", skills: ["!private"] };
  const latest = {
    packages: [other, visual, repinned], queueMode: "all", websockets: true,
    skills: { customDirectories: ["./skills"] }, custom: { keep: true },
  };
  f.ctx.ui.select = async (_title, choices) => {
    assert.match(choices[0], /^Off/);
    // A different Pi window finishes its own selector while ours is open.
    await writeFile(path, `\uFEFF${JSON.stringify(latest)}`);
    await f.visual("", { ...f.ctx, ui: { ...f.ctx.ui, select: async (_title, options) => options[0] } });
    return choices[0];
  };
  await f.web("", f.ctx);
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), {
    ...latest,
    packages: [other, { source: visual, autoload: false }, {
      source: repinned.source, extra: repinned.extra, autoload: false,
    }],
  });
  assert.equal(f.reloads, 2);
});

test("removed, malformed or already-changed registrations are not rewritten after selection", async () => {
  const f = await fixture();
  for (const [packages, expected] of [
    [[visual], /pi-web-access is not registered/],
    [[web, { source: visual, skills: [false] }], /malformed packages/],
    [[{ source: web, autoload: false, extensions: ["!index.ts"] }], /already off.*\/reload/],
  ]) {
    const latest = JSON.stringify({ packages });
    await writeFile(path, initial);
    f.ctx.ui.select = async (_title, options) => {
      await writeFile(path, latest);
      return options[0];
    };
    await f.web("", f.ctx);
    assert.match(f.notifications.at(-1).message, expected);
    assert.equal(await readFile(path, "utf8"), latest);
  }
  assert.equal(f.reloads, 0);
});

test("web access rejects malformed settings and package filters before offering changes", async () => {
  const f = await fixture();
  for (const settings of [
    null, [], { packages: null }, { packages: "wrong" },
    ...[null, [], {}, " ", { source: 4 }, { source: web, autoload: 0 },
      { source: visual, themes: null }, { source: web, prompts: [42] },
    ].map((entry) => ({ packages: [web, entry] })),
  ]) {
    const contents = JSON.stringify(settings);
    await writeFile(path, contents);
    for (const operation of ["", "status", "off"]) {
      await f.web(operation, f.ctx);
      assert.equal(f.notifications.at(-1).type, "error");
      assert.match(f.notifications.at(-1).message, /Could not read global Pi settings/);
    }
    assert.equal(await readFile(path, "utf8"), contents);
  }
  assert.equal(f.reloads, 0);
});

test("busy or compacting Pi allows status but not edits, including after a selector", async () => {
  const f = await fixture();
  const busy = { ...f.ctx, isIdle: () => false };
  for (const run of [f.web, f.visual]) {
    await run("status", busy);
    assert.equal(f.notifications.at(-1).type, "info");
    for (const operation of ["off", ""]) {
      await run(operation, busy);
      assert.equal(f.notifications.at(-1).type, "warning");
      assert.match(f.notifications.at(-1).message, /busy.*compacting.*idle/);
    }
    let idle = true;
    await run("", {
      ...f.ctx, isIdle: () => idle,
      ui: { ...f.ctx.ui, select: async (_title, options) => { idle = false; return options[0]; } },
    });
    assert.equal(f.notifications.at(-1).type, "warning");
  }
  assert.equal(await readFile(path, "utf8"), initial);
  assert.equal(f.reloads, 0);
});

test("a failed reload leaves the save intact; repeating the command retries without rewriting", async () => {
  const f = await fixture();
  await f.visual("off", { ...f.ctx, reload: async () => { throw new Error("fixture failure"); } });
  assert.equal(f.notifications.at(-1).type, "error");
  assert.match(f.notifications.at(-1).message, /Visual explainer.*off.*reload failed.*fixture failure.*\/reload/);
  const saved = await readFile(path, "utf8");
  assert.deepEqual(JSON.parse(saved).packages, [web, { source: visual, autoload: false }]);
  await writeFile(path, `${saved}\n`);
  await f.visual("status", f.ctx);
  await f.web("on", f.ctx);
  assert.equal(f.reloads, 0, "status and unrelated commands do not use the pending retry");
  await f.visual("off", f.ctx);
  await f.visual("off", f.ctx);
  assert.equal(f.reloads, 1);
  assert.equal(await readFile(path, "utf8"), `${saved}\n`);
});

test("a stale UI cannot mask reload failure or cause a rollback", async (t) => {
  const f = await fixture();
  const report = t.mock.method(console, "error", () => {});
  f.ctx.reload = async () => {
    f.ctx.ui.notify = () => { throw new Error("stale UI"); };
    throw new Error("failed after shutdown");
  };
  await f.web("off", f.ctx);
  assert.match(report.mock.calls[0].arguments[0], /Web access.*failed after shutdown.*\/reload/);
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")).packages, [{ source: web, autoload: false }, visual]);
});

test("a contended Pi settings lock after selection fails closed", async (t) => {
  const f = await fixture();
  const lock = `${path}.lock`;
  t.after(() => rm(lock, { recursive: true, force: true }));
  f.ctx.ui.select = async (_title, choices) => {
    await mkdir(lock);
    return choices[0];
  };
  await f.web("", f.ctx);
  assert.equal(f.notifications.at(-1).type, "error");
  assert.match(f.notifications.at(-1).message, /Could not update global Pi settings/);
  assert.equal(await readFile(path, "utf8"), initial);
  assert.equal(f.reloads, 0);
});
