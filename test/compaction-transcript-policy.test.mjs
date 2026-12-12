import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs, { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import compactionTranscript, { RETAINED_SNAPSHOTS } from "../extensions/compaction-transcript/index.ts";
import { renderTranscript, serializeActiveBranch } from "../extensions/compaction-transcript/render.ts";

delete process.env.PI_SUBAGENT;

const digest = (text) => createHash("sha256").update(text).digest("hex");

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "pi-transcript-policy-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, "transcripts");
  await mkdir(dir);
  const manager = SessionManager.create(root, root, { id: "private.session-id" });
  manager.appendSessionInfo("Private Title");
  const key = digest(manager.getSessionId()).slice(0, 12);
  const stem = `private-title--${key}`;
  const events = {};
  let command;
  compactionTranscript({
    on(name, handler) { events[name] = handler; },
    registerCommand(name, options) { if (name === "transcript") command = options.handler; },
  });
  const notices = [];
  const ctx = {
    sessionManager: manager, hasUI: true,
    ui: { notify(message, type) { notices.push({ message, type }); } },
  };
  return { dir, manager, key, stem, events, command, ctx, notices };
}

test("legacy and keyed cleanup preserves unrelated notes, links and lookalike sidecars", async (t) => {
  const { dir, manager, key, command, ctx, notices } = await fixture(t);
  const header = manager.getHeader();
  const marker = renderTranscript({ entries: [], generatedAt: header.timestamp, sessionId: header.id,
    title: "Archive", rawFileName: "archive.active-branch.jsonl" });
  const foreign = serializeActiveBranch({ ...header, id: "foreign" }, []);
  const protectedFiles = new Map([
    [`${basename(manager.getSessionFile(), ".jsonl")}.md`, "Legacy-named journal"],
    [`note--${key}.md`, "Not a transcript"],
    [`quote--${key}.md`, `# Notes\n\n${marker}`],
    [`wrong--${key}.md`, marker.replace(header.id, "another-session")],
    [`partial--${key}.md`, marker.split("captured:")[0]],
    [`foreign--${key}.${digest(foreign)}.active-branch.jsonl`, foreign],
    [`edited--${key}.${"0".repeat(64)}.active-branch.jsonl`, serializeActiveBranch(header, [])],
  ]);
  for (const [file, text] of protectedFiles) await writeFile(join(dir, file), text);
  const link = join(dir, `link--${key}.md`);
  if (process.platform !== "win32") {
    await writeFile(join(dir, "original.md"), marker);
    await symlink("original.md", link);
  }
  for (let i = 0; i < RETAINED_SNAPSHOTS + 2; i++) {
    manager.appendMessage({ role: "user", content: `Q${i}`, timestamp: i });
    await command("", ctx);
    assert.equal(notices.at(-1).type, "info", notices.at(-1).message);
  }
  for (const [file, text] of protectedFiles) assert.equal(await readFile(join(dir, file), "utf8"), text);
  if (process.platform !== "win32") assert.ok((await lstat(link)).isSymbolicLink());
  const snapshots = (await readdir(dir)).filter((file) => file.endsWith(".jsonl") && !protectedFiles.has(file));
  assert.equal(snapshots.length, RETAINED_SNAPSHOTS);
});

test("exact Markdown and raw target collisions fail before publishing either file", async (t) => {
  const { dir, manager, stem, command, ctx, notices } = await fixture(t);
  manager.appendMessage({ role: "user", content: "A".repeat(80_000), timestamp: 1 });
  const raw = serializeActiveBranch(manager.getHeader(), manager.getBranch());
  const rawName = `${stem}.${digest(raw)}.active-branch.jsonl`;
  for (const [name, text] of [[`${stem}.md`, "User note"], [rawName, raw + "unrelated content"]]) {
    await writeFile(join(dir, name), text);
    await command("", ctx);
    assert.equal(notices.at(-1).type, "error");
    assert.deepEqual(await readdir(dir), [name]);
    assert.equal(await readFile(join(dir, name), "utf8"), text);
    await rm(join(dir, name));
  }
  if (process.platform !== "win32") {
    await symlink("missing", join(dir, `${stem}.md`));
    await command("", ctx);
    assert.equal(notices.at(-1).type, "error");
    assert.ok((await lstat(join(dir, `${stem}.md`))).isSymbolicLink());
    await rm(join(dir, `${stem}.md`));
  }
  // Re-exporting the actual matching snapshot is allowed, including multi-chunk files.
  for (let i = 0; i < 2; i++) {
    await command("", ctx);
    assert.equal(notices.at(-1).type, "info", notices.at(-1).message);
    assert.equal(await readFile(join(dir, rawName), "utf8"), raw);
  }
});

test("cleanup protects both republished files when directory entries preserve different casing", async (t) => {
  const { dir, manager, stem, command, ctx, notices } = await fixture(t);
  manager.appendMessage({ role: "user", content: "Keep me", timestamp: 1 });
  await command("", ctx);
  const markdown = `${stem}.md`;
  const raw = serializeActiveBranch(manager.getHeader(), manager.getBranch());
  const sidecar = `${stem}.${digest(raw)}.active-branch.jsonl`;
  await copyFile(join(dir, markdown), join(dir, `old-${markdown}`));
  // Even if all other snapshots sort newer, the referenced one must not be pruned.
  const future = new Date(Date.now() + 60_000);
  for (let i = 0; i < RETAINED_SNAPSHOTS; i++) {
    const other = join(dir, `old-${i}-${sidecar}`);
    await copyFile(join(dir, sidecar), other);
    await utimes(other, future, future);
  }

  // Simulate case-preserving directory listings even on a case-sensitive host.
  // Both spellings resolve to the real replacement files, including for unlink.
  const variants = new Map([markdown, sidecar].map((name) => [name, name.replace("private-title", "Private-Title")]));
  const aliases = new Map([...variants].map(([name, variant]) => [join(dir, variant), join(dir, name)]));
  t.mock.method(fs, "readdir", async (directory) => (await readdir(directory)).map((name) => variants.get(name) ?? name));
  for (const method of ["lstat", "open", "unlink"]) {
    const original = fs[method];
    t.mock.method(fs, method, (file, ...args) => original(aliases.get(file) ?? file, ...args));
  }
  await command("", ctx);
  assert.equal(notices.at(-1).type, "info", notices.at(-1).message);
  const names = await readdir(dir);
  assert.deepEqual(names.filter((name) => name.endsWith(".md")), [markdown]);
  assert.equal(names.filter((name) => name.endsWith(".jsonl")).length, RETAINED_SNAPSHOTS);
  assert.ok((await readFile(join(dir, markdown), "utf8")).includes(`lossless-sidecar: ${sidecar}`));
  assert.equal(await readFile(join(dir, sidecar), "utf8"), raw);
});

test("share exports only projected conversation text and never touches the private archive", async (t) => {
  const { dir, manager, command, ctx, notices } = await fixture(t);
  manager.appendMessage({ role: "system", content: "private system", timestamp: 1 });
  manager.appendMessage({ role: "user", content: "private compacted question", timestamp: 2 });
  const assistant = {
    role: "assistant", api: "private api", model: "private model", provider: "private provider",
    stopReason: "length", timestamp: 3, errorMessage: "private diagnostic",
    content: [
      { type: "thinking", thinking: "private reasoning" },
      { type: "text", text: "Retained answer", textSignature: "private signature" },
      { type: "toolCall", name: "read", id: "call", arguments: { path: "private path" } },
    ],
  };
  const kept = manager.appendMessage(assistant);
  manager.appendMessage({ role: "toolResult", toolName: "read", toolCallId: "call", isError: false,
    content: [{ type: "text", text: "private tool output" }], timestamp: 4 });
  manager.appendCompaction("private summary", kept, 400);
  manager.appendCustomMessageEntry("custom", "private extension", true);
  const user = manager.appendMessage({ role: "user", content: "private original", timestamp: 5 });
  const omitted = manager.appendMessage({ ...assistant, content: [{ type: "text", text: "private retry" }] });
  const reply = manager.appendMessage({ ...assistant, content: [{ type: "text", text: "private reply" }] });
  manager.appendContextEdit(user, { content: "private earlier edit" });
  manager.appendContextEdit(user, { content: [{ type: "text", text: "Edited question" },
    { type: "image", data: "private image", mimeType: "image/png" }] });
  manager.appendContextEdit(omitted, null);
  manager.appendContextEdit(reply, { content: "Edited answer" });
  await command("", ctx);
  const before = new Map();
  for (const name of await readdir(dir)) before.set(name, await readFile(join(dir, name), "utf8"));
  assert.equal(before.size, 2);
  const archive = [...before.keys()].find((name) => name.endsWith(".jsonl"));
  assert.deepEqual(SessionManager.open(join(dir, archive)).getBranch(), SessionManager.open(manager.getSessionFile()).getBranch());
  assert.match(before.get(archive), /private reasoning/);
  assert.match(before.get(archive), /private original/);

  await command(" share ", ctx);
  assert.equal(notices.at(-1).type, "info", notices.at(-1).message);
  assert.match(notices.at(-1).message, /review.*secrets.*only this file/i);
  const added = (await readdir(dir)).filter((name) => !before.has(name));
  assert.equal(added.length, 1);
  assert.match(added[0], /^transcript-[a-f0-9-]+\.share\.md$/);
  const file = join(dir, added[0]);
  if (process.platform !== "win32") assert.equal((await lstat(file)).mode & 0o777, 0o600);
  const markdown = await readFile(file, "utf8");
  assert.match(markdown, /## Assistant\n\nRetained answer[\s\S]+## User\n\nEdited question[\s\S]+## Assistant\n\nEdited answer/);
  assert.doesNotMatch(markdown, /private|pi-transcript|lossless|\.jsonl|incomplete|thinking|session:/i);
  for (const [name, content] of before) assert.equal(await readFile(join(dir, name), "utf8"), content);
  manager.appendSessionInfo("Changed");
  await command("", ctx);
  assert.equal(await readFile(file, "utf8"), markdown);
});

test("share never falls back to private history on a typo or missing or empty projection", async (t) => {
  const { dir, manager, command, ctx, notices } = await fixture(t);
  const user = manager.appendMessage({ role: "user", content: "private", timestamp: 1 });
  await command("shrae", ctx);
  await command("share", { ...ctx, sessionManager: {
    getSessionFile: () => manager.getSessionFile(), buildSessionProjection() { throw new Error("Unavailable"); },
  } });
  assert.deepEqual(notices.map((notice) => notice.type), ["error", "error"]);
  assert.deepEqual(await readdir(dir), []);
  manager.appendContextEdit(user, null);
  await command("share", ctx);
  const names = await readdir(dir);
  assert.equal(names.length, 1);
  assert.match(names[0], /\.share\.md$/);
  assert.doesNotMatch(await readFile(join(dir, names[0]), "utf8"), /private/i);
});

test("committed boundary compactions export once without scanning existing history on normal events", async (t) => {
  const { manager, events, ctx, notices } = await fixture(t);
  assert.equal(events.entry_appended, undefined);
  const first = manager.appendMessage({ role: "user", content: "Question", timestamp: 1 });
  const old = manager.appendCompaction("old", first, 10);
  for (let i = 0; i < 100; i++) manager.appendCustomEntry("history");
  let reads = 0;
  let exports = 0;
  ctx.sessionManager = {
    getSessionFile: () => manager.getSessionFile(), getHeader: () => manager.getHeader(),
    getSessionName: () => manager.getSessionName(), getSessionId: () => manager.getSessionId(),
    getLeafId: () => manager.getLeafId(),
    getEntry(id) { reads++; return manager.getEntry(id); },
    getBranch() { exports++; return manager.getBranch(); },
  };
  await events.session_start({ reason: "resume" }, ctx);
  for (let i = 0; i < 5; i++) {
    manager.appendCustomEntry("ordinary");
    await events.turn_start({}, ctx);
    await events.agent_end({}, ctx);
    await events.agent_settled({}, ctx);
  }
  assert.equal(exports, 0);
  assert.equal(reads, 5);
  for (const hook of ["turn_start", "agent_end", "agent_settled"]) {
    const count = exports;
    manager.appendCompaction(hook, first, 20, undefined, true);
    manager.appendCustomEntry("trailing");
    await events[hook]({}, ctx);
    await events.agent_settled({}, ctx);
    assert.equal(exports, count + 1);
    assert.equal(notices.at(-1).type, "info", notices.at(-1).message);
  }
  manager.appendCompaction("old", first, 30);
  await events.session_compact({ compactionEntry: manager.getEntry(old) }, ctx);
  await events.turn_start({}, ctx);
  await events.agent_settled({}, ctx);
  assert.equal(exports, 4);
  manager.branch(old);
  await events.session_tree({}, ctx);
  manager.appendCustomEntry("new branch");
  await events.agent_settled({}, ctx);
  assert.equal(exports, 4);
  assert.equal(notices.length, 4);
});
