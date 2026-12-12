import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { atomicWrite, inspectTarget, removeInspected } from "./files.ts";
import {
  renderSharedTranscript,
  renderTranscript,
  resolveTranscriptTitle,
  serializeActiveBranch,
} from "./render.ts";

interface TranscriptPaths {
  directory: string;
  /** Names are candidates only. Verify each file before replacing or pruning. */
  rawPattern: RegExp;
  snapshotId: string;
  legacyMarkdown: string;
  markdown: string;
  markdownSuffix: string;
  raw: string;
}

const MAX_FILENAME_BYTES = 255;
/** Sidecars kept per session, including the one the current Markdown references. */
export const RETAINED_SNAPSHOTS = 3;
let exportQueue: Promise<void> = Promise.resolve();

function filenameSlug(value: string, maxBytes: number): string {
  const normalized = value
    .normalize("NFKC")
    .toLocaleLowerCase("en-US")
    .replace(/[^\p{L}\p{N}._-]+/gu, "-")
    .replace(/-+/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "");
  let prefix = "";
  let bytes = 0;
  for (const character of Array.from(normalized).slice(0, 60)) {
    const size = Buffer.byteLength(character, "utf8");
    if (bytes + size > maxBytes) break;
    prefix += character;
    bytes += size;
  }
  const bounded = prefix.replace(/[.-]+$/g, "");
  if (!bounded) return "conversation";
  return /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(bounded)
    ? `session-${bounded}`
    : bounded;
}

function transcriptPaths(directory: string, snapshot: TranscriptSnapshot): TranscriptPaths {
  const { sessionFile, raw, sessionId, title } = snapshot;
  const legacyStem = path.basename(sessionFile, path.extname(sessionFile));
  const sessionKey = createHash("sha256").update(sessionId).digest("hex").slice(0, 12);
  const snapshotId = createHash("sha256").update(raw).digest("hex");
  const snapshotSuffix = `.${snapshotId}.active-branch.jsonl`;
  const keySuffix = `--${sessionKey}`;
  // Budget the longest published basename in UTF-8 bytes, not characters.
  const slugBudget = MAX_FILENAME_BYTES - Buffer.byteLength(keySuffix + snapshotSuffix, "utf8");
  const readableStem = `${filenameSlug(title, slugBudget)}${keySuffix}`;

  return {
    directory,
    legacyMarkdown: path.join(directory, `${legacyStem}.md`),
    markdown: path.join(directory, `${readableStem}.md`),
    markdownSuffix: `--${sessionKey}.md`,
    rawPattern: new RegExp(`--${sessionKey}\\.([a-f0-9]{64})\\.active-branch\\.jsonl$`),
    snapshotId,
    raw: path.join(directory, `${readableStem}${snapshotSuffix}`),
  };
}

async function cleanUp(paths: TranscriptPaths, sessionId: string): Promise<void> {
  // A case-insensitive filesystem may list the old spelling after replacement.
  // Protect the published files by their post-rename identities as well as by name.
  const published = await Promise.all([fs.promises.lstat(paths.markdown), fs.promises.lstat(paths.raw)]);
  const isPublished = (candidate: fs.Stats) =>
    published.some((file) => file.dev === candidate.dev && file.ino === candidate.ino);
  const currentName = path.basename(paths.markdown).normalize();
  const legacyName = path.basename(paths.legacyMarkdown).normalize();
  const currentRaw = path.basename(paths.raw).normalize();
  const older: { file: string; digest: string }[] = [];
  for (const name of await fs.promises.readdir(paths.directory)) {
    const normalized = name.normalize();
    if (normalized === currentName || normalized === currentRaw) continue;
    if (normalized === legacyName || name.endsWith(paths.markdownSuffix)) {
      const file = path.join(paths.directory, name);
      const stat = await inspectTarget(file, sessionId).catch(() => undefined);
      if (stat && !isPublished(stat)) await removeInspected(file, stat);
    } else {
      const digest = paths.rawPattern.exec(name)?.[1];
      if (digest) older.push({ file: path.join(paths.directory, name), digest });
    }
  }
  if (older.length < RETAINED_SNAPSHOTS) return;
  const dated: { file: string; stat: fs.Stats }[] = [];
  for (const { file, digest } of older) {
    const stat = await inspectTarget(file, sessionId, digest).catch(() => undefined);
    if (stat && !isPublished(stat)) dated.push({ file, stat });
  }
  // Name breaks mtime ties. Always retain the snapshot referenced by the current Markdown.
  dated.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs || b.file.localeCompare(a.file));
  for (const { file, stat } of dated.slice(RETAINED_SNAPSHOTS - 1)) await removeInspected(file, stat);
}

interface TranscriptSnapshot {
  entries: ReturnType<ExtensionContext["sessionManager"]["getBranch"]>;
  raw: string;
  sessionFile: string;
  sessionId: string;
  title: string;
}

type ExportSnapshot = TranscriptSnapshot | { sessionFile: string; sharedMarkdown: string };

/**
 * Read everything from ctx synchronously, before queueing. A queued export may
 * run after a session switch or reload, when the captured ctx is stale and
 * every getter throws.
 */
function captureSnapshot(ctx: ExtensionContext, share: boolean): ExportSnapshot {
  const sessionFile = ctx.sessionManager.getSessionFile();
  if (sessionFile === undefined) {
    throw new Error("Cannot persist a transcript for an in-memory --no-session conversation");
  }
  if (share) {
    // Never fall back to raw history, even for an empty or unavailable projection.
    const { messages } = ctx.sessionManager.buildSessionProjection();
    return { sessionFile, sharedMarkdown: renderSharedTranscript(messages) };
  }
  const entries = ctx.sessionManager.getBranch();
  return {
    entries,
    raw: serializeActiveBranch(ctx.sessionManager.getHeader(), entries),
    sessionFile,
    sessionId: ctx.sessionManager.getSessionId(),
    title: resolveTranscriptTitle(entries, ctx.sessionManager.getSessionName()),
  };
}

async function writeTranscript(snapshot: ExportSnapshot): Promise<string> {
  const directory = path.join(path.dirname(snapshot.sessionFile), "transcripts");
  await fs.promises.mkdir(directory, { recursive: true, mode: 0o700 });
  if (!(await fs.promises.lstat(directory)).isDirectory()) throw new Error(`Not a transcript directory: ${directory}`);
  if (process.platform !== "win32") await fs.promises.chmod(directory, 0o700);

  if ("sharedMarkdown" in snapshot) {
    // The session name and the original first question may themselves be private.
    const file = path.join(directory, `transcript-${randomUUID()}.share.md`);
    await atomicWrite(file, snapshot.sharedMarkdown);
    return file;
  }

  const { entries, raw, sessionId, title } = snapshot;
  const paths = transcriptPaths(directory, snapshot);
  const markdown = renderTranscript({
    entries,
    generatedAt: new Date().toISOString(),
    rawFileName: path.basename(paths.raw),
    sessionId,
    title,
  });

  // Preflight both paths before publishing either. The Markdown is the atomic
  // pointer to a complete, matching content-addressed sidecar.
  const previous = await inspectTarget(paths.markdown, sessionId);
  const sidecar = await inspectTarget(paths.raw, sessionId, paths.snapshotId);
  await atomicWrite(paths.raw, raw, sidecar);
  await atomicWrite(paths.markdown, markdown, previous);
  // Cleanup is best-effort: the export already succeeded at this point.
  await cleanUp(paths, sessionId).catch(() => undefined);
  return paths.markdown;
}

/** Notification is best effort: a stale ctx throws on access, so never rethrow. */
function notify(ctx: ExtensionContext, message: string, type: "info" | "error"): void {
  try {
    if (ctx.hasUI) ctx.ui.notify(message, type);
  } catch {
    // The session was replaced or reloaded; there is no UI to report to.
  }
}

async function exportAndNotify(ctx: ExtensionContext, share = false): Promise<void> {
  try {
    const snapshot = captureSnapshot(ctx, share);
    const queuedExport = exportQueue.then(() => writeTranscript(snapshot));
    exportQueue = queuedExport.then(
      () => undefined,
      () => undefined,
    );
    const file = await queuedExport;
    notify(ctx, share
      ? `Review the Markdown source for secrets before sharing only this file (nothing uploaded): ${file}`
      : `Transcript updated: ${file}`, "info");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    notify(ctx, `Transcript export failed: ${message}`, "error");
  }
}

export default function compactionTranscript(pi: ExtensionAPI): void {
  // Subagent workers have their own ephemeral sessions under ~/.pi/agent/subagents/
  // and must not export Obsidian transcripts on compaction.
  if (process.env.PI_SUBAGENT === "1") return;

  // Pi 1.10 commits boundary proposals *after* turn_end / agent_before_settle
  // handlers. Observe the committed suffix instead; entry_appended is SDK-only.
  let observedLeaf: string | null | undefined;
  function resetCursor(_event: unknown, ctx: ExtensionContext): void {
    observedLeaf = ctx.sessionManager.getLeafId();
  }
  function reconcile(_event: unknown, ctx: ExtensionContext): Promise<void> | void {
    const previous = observedLeaf;
    observedLeaf = ctx.sessionManager.getLeafId();
    if (previous === undefined) return;
    let id = observedLeaf;
    while (id !== null && id !== previous) {
      const entry = ctx.sessionManager.getEntry(id);
      if (!entry) return;
      if (entry.type === "compaction") return exportAndNotify(ctx);
      id = entry.parentId;
    }
  }
  pi.on("session_start", resetCursor);
  pi.on("session_tree", resetCursor);
  pi.on("turn_start", reconcile);
  pi.on("agent_end", reconcile);
  pi.on("agent_settled", reconcile);
  pi.on("session_compact", (_event, ctx) => {
    // The event can refer to an older entry if two summaries are identical.
    const leaf = ctx.sessionManager.getLeafId();
    if (leaf === observedLeaf) return;
    observedLeaf = leaf;
    return exportAndNotify(ctx);
  });

  pi.registerCommand("transcript", {
    description: "Export private Markdown + lossless JSONL, or /transcript share for projected conversation text only",
    handler: async (args, ctx) => {
      const mode = args.trim();
      if (mode && mode !== "share") {
        notify(ctx, "Usage: /transcript (private archive) or /transcript share (review local text for secrets)", "error");
        return;
      }
      await exportAndNotify(ctx, mode === "share");
    },
  });
}
