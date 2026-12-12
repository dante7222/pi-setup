import { randomUUID } from "node:crypto";
import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { readdir, rmdir, stat, unlink } from "node:fs/promises";
import { join } from "node:path";

export const MAX_RETAINED_SESSIONS = 30;
export const MAX_SESSION_AGE_MS = 7 * 24 * 60 * 60_000;

/** Keep idle sessions revivable too. A crashed parent's marker expires with its PID. */
export function holdSessionDir(dir: string): () => void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const marker = join(dir, `.active-${process.pid}-${randomUUID()}`);
  writeFileSync(marker, "", { flag: "wx", mode: 0o600 });
  return () => { try { unlinkSync(marker); } catch { /* best effort */ } };
}

function liveOwner(file: string): boolean {
  const pid = /^\.active-(\d+)-/.exec(file)?.[1];
  if (!pid) return false;
  try { process.kill(Number(pid), 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

/** Never advertise a nonexistent file. The report stays available in memory on failure. */
export function saveReport(dir: string, sessionId: string, attempt: number, text: string): string | undefined {
  const path = join(dir, `${sessionId}-${attempt}.md`);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(path, text, { mode: 0o600 });
    return path;
  } catch { return undefined; }
}

/** Best-effort pruning of old sibling session directories under `<agentDir>/subagents`. */
export async function pruneSubagentDirs(
  rootDir: string,
  currentSessionId: string,
  options: { maxAgeMs?: number; maxSessions?: number; now?: number } = {},
): Promise<void> {
  const maxAgeMs = options.maxAgeMs ?? MAX_SESSION_AGE_MS;
  const maxSessions = options.maxSessions ?? MAX_RETAINED_SESSIONS;
  const now = options.now ?? Date.now();
  let entries;
  try { entries = await readdir(rootDir, { withFileTypes: true }); } catch { return; }
  const dirs: Array<{ name: string; mtime: number; children: string[] }> = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === currentSessionId) continue;
    const full = join(rootDir, entry.name);
    try {
      let mtime = (await stat(full)).mtimeMs;
      const children = await readdir(full);
      if (children.some(liveOwner)) continue;
      for (const child of children) {
        try {
          const childMtime = (await stat(join(full, child))).mtimeMs;
          if (childMtime > mtime) mtime = childMtime;
        } catch { /* disappearing file */ }
      }
      dirs.push({ name: entry.name, mtime, children });
    } catch { /* ignore */ }
  }
  dirs.sort((a, b) => b.mtime - a.mtime || b.name.localeCompare(a.name));
  const keep = Math.max(0, maxSessions - 1);
  const remove = dirs.filter((dir, index) => index >= keep || now - dir.mtime > maxAgeMs);
  for (const dir of remove) {
    const full = join(rootDir, dir.name);
    try {
      if ((await readdir(full)).some(liveOwner)) continue;
      // A manager can start even after the recheck. Never recursively delete
      // a new lease or session created since the scan; rmdir only if empty.
      for (const child of dir.children) {
        try { await unlink(join(full, child)); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      }
      await rmdir(full);
    } catch { /* changed concurrently or not a flat worker directory */ }
  }
}
