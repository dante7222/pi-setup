import { resolve } from "node:path";
import { expandHome } from "./tasks.ts";
import type { Worker } from "./worker.ts";

/** Successful edit/write calls only. Shell changes are not visible in RPC events. */
export class RunEdits {
  private readonly pending = new Map<string, string>();
  private readonly files = new Set<string>();
  private readonly finished: { name: string; files: ReadonlySet<string> }[] = [];

  start(id: string, tool: string, args: unknown, cwd: string): void {
    if (tool !== "edit" && tool !== "write") return;
    const path = (args as { path?: unknown } | undefined)?.path;
    // As in Pi's file tools: optional leading @, ~ for home, otherwise relative to cwd.
    if (typeof path === "string") this.pending.set(id, resolve(cwd, expandHome(path.startsWith("@") ? path.slice(1) : path)));
  }

  end(id: string, failed: boolean): void {
    const path = this.pending.get(id);
    this.pending.delete(id);
    if (path && !failed) this.files.add(path);
  }

  /** Give each still-running sibling a reference to this run's files. The history
   * therefore lives only as long as a possible overlap, even across follow-ups. */
  finish(name: string, workers: Iterable<Worker>) {
    const files = [...this.files];
    if (!files.length) return { files };
    const overlaps: Record<string, string[]> = {};
    const compare = (other: string, edited: ReadonlySet<string>) => {
      for (const file of files) {
        if (!edited.has(file)) continue;
        const names = overlaps[file] ??= [];
        if (!names.includes(other)) names.push(other);
      }
    };
    for (const worker of workers) {
      const sibling = worker.run?.edits;
      if (!sibling || sibling === this) continue;
      compare(worker.task.name, sibling.files);
      sibling.finished.push({ name, files: this.files });
    }
    for (const entry of this.finished) compare(entry.name, entry.files);
    return { files, ...(Object.keys(overlaps).length ? { overlaps } : {}) };
  }
}
