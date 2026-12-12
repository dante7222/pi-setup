import { basename, dirname, isAbsolute, relative, sep } from "node:path";
import type { Report } from "./manager.ts";
import type { ReportView } from "./render.ts";

// Model-facing limits include every header, label, separator and truncation marker.
export const REPORT_CHARS = 1500;
export const BATCH_CHARS = 6000;
const ERROR_CHARS = 250;
const MAX_FILES = 12;
const MAX_OVERLAP_NAMES = 4;
const SEPARATOR = "\n\n";
/** Enough beyond the path for a compact read hint and part of the finding. */
const PREVIEW_ROOM = 80;
const ERROR = "\nerror: ";
const EDITED = "\nedited: ";
const OVERLAP = "\noverlap: ";

/** Divide the available characters fairly, redistributing unused space from short reports. */
export function reportLimits(lengths: readonly number[], budget = BATCH_CHARS): number[] {
  const limits = new Array<number>(lengths.length);
  let left = lengths.length;
  for (const index of lengths.map((_, i) => i).sort((a, b) => lengths[a] - lengths[b])) {
    const share = Math.max(0, Math.floor(budget / left));
    limits[index] = Math.min(lengths[index], REPORT_CHARS, share);
    budget -= limits[index];
    left--;
  }
  return limits;
}

// Count UTF-16 units like String.length, but never split a surrogate pair.
function prefix(text: string, limit: number): string {
  return text.slice(0, Math.max(0, limit)).replace(/[\uD800-\uDBFF]$/, "");
}

function shorten(text: string, limit: number, marker = "…"): string {
  if (text.length <= limit) return text;
  if (limit <= marker.length) return limit > 0 ? "…" : "";
  const head = Math.floor((limit - marker.length) * 0.3);
  const tail = text.slice(head + marker.length - limit).replace(/^[\uDC00-\uDFFF]/, "");
  return prefix(text, head) + marker + tail;
}

/** A stderr tail often names the cause last. Keep both that and the opening diagnostic. */
export function truncateError(error: string): string {
  return shorten(error, ERROR_CHARS, " ... ");
}

/** The smallest useful notice to reserve before dividing a report-reference budget. */
export function compactMarker(path?: string): string {
  return path ? `[… ${path}]` : "[truncated; not saved]";
}

/** Prefer whole lines at both ends. Include a prefix of a long omitted finding
 * when it would otherwise strand a substantial part of the preview budget. */
export function truncateBody(text: string, limit: number, path?: string, sharedDir = false): string {
  limit = Math.floor(limit);
  if (!(limit > 0)) return "";
  if (text.length <= limit) return text;
  const lines = text.split("\n");
  const n = lines.length;
  // Reserve the widest possible marker before selecting lines. Shorter forms keep
  // the path intact even when a worker reference has very little room left.
  const marker = (from: number, to: number, count: number) => {
    if (path && sharedDir) return [compactMarker(basename(path))];
    const range = count === 1 ? `line ${from}` : `lines ${from}-${to}`;
    const read = `read offset=${from} limit=${count}`;
    return path ? [
      `[truncated ${range} of ${n}; full report: ${path} (${read})]`,
      `[truncated: ${path} (${read})]`, `[truncated: ${path}]`, compactMarker(path), "[truncated; path too long]",
    ] : [`[truncated ${range} of ${n}; full report unavailable on disk]`, compactMarker()];
  };
  const markers = marker(n, n, n);
  // Prefer a compact read hint to a verbose notice that leaves no room for a finding.
  const style = markers.findIndex((value, i) => value.length <= limit && (sharedDir || i > 0 || value.length + 24 <= limit));
  if (style < 0) return `${prefix(text, limit - 1)}…`;
  const available = limit - markers[style].length;
  const headBudget = n === 1 ? available : Math.floor(available * 0.6);
  let head = 0;
  let used = 0;
  // Each line kept costs one newline, either before or after the marker.
  while (head < n && used + lines[head].length + 1 <= headBudget) used += lines[head++].length + 1;
  let tail = n;
  let spare = available - used;
  while (tail > head + 1 && lines[tail - 1].length + 1 <= spare - (head ? 0 : headBudget)) {
    spare -= lines[--tail].length + 1;
  }
  while (head + 1 < tail && lines[head].length + 1 <= spare) spare -= lines[head++].length + 1;
  const kept = lines.slice(0, head);
  if (spare > 2 && (!head || spare >= PREVIEW_ROOM)) kept.push(`${prefix(lines[head], spare - 2)}…`);
  const notice = marker(head + 1, tail, tail - head)[style];
  return [...kept, notice, ...lines.slice(tail)].join("\n");
}

/** Prefer intact paths and a count over splicing fragments of unrelated files. */
function capped(items: readonly string[], max: number, limit = Infinity): string {
  if (!items.length || limit <= 0) return "";
  for (let count = Math.min(items.length, max); count > 0; count--) {
    const rest = count < items.length ? `, +${items.length - count} more` : "";
    const list = items.slice(0, count).join(", ");
    if (list.length + rest.length <= limit) return list + rest;
    if (count === 1 && rest.length < limit) return shorten(list, limit - rest.length) + rest;
  }
  return "…";
}

/** Relative to the parent's cwd when inside it, otherwise absolute. */
function displayPath(path: string, cwd: string | undefined): string {
  const rel = cwd ? relative(cwd, path) : "";
  return rel && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel) ? rel : path;
}

/** Match a path, including file:line and Markdown references, not another file's prefix. */
function mentioned(body: string, path: string): boolean {
  if (!path) return false;
  for (let at = body.indexOf(path); at >= 0; at = body.indexOf(path, at + 1)) {
    const before = body.slice(0, at);
    const after = body.slice(at + path.length);
    if (/(?:^|[\s`'"([{=])(?:\.\/)?$/.test(before) && /^(?:$|[\s`'"),:;\]}#]|\.(?:\s|$))/.test(after)) return true;
  }
  return false;
}

function header(report: Report): string {
  return `[${report.name}: ${report.state}${report.partial ? " partial" : ""}${report.replaced ? " (replaced)" : ""}]`;
}

/** A bounded preview for the TUI. Only the shorter model header is charged to the budget. */
export function reportView(report: Report, limit = REPORT_CHARS, cwd?: string, sharedDir = false): ReportView {
  const room = Math.max(0, Math.min(REPORT_CHARS, Math.floor(limit)) - header(report).length);
  // Keep most of the space for findings. Errors and overlaps outrank the edited list.
  // Protect a compact read hint when the directory alone takes most of a share.
  const path = sharedDir && report.path ? basename(report.path) : report.path;
  const pointer = path && path.length < room ? path.length + PREVIEW_ROOM : 0;
  const allowance = Math.min(Math.floor(room * 0.4), Math.max(32, room - pointer));
  const metadata = Math.max(room - report.text.length - 1, allowance);
  const overlaps = Object.entries(report.overlaps ?? {}).map(([file, names]) => `${displayPath(file, cwd)} (${capped(names, MAX_OVERLAP_NAMES)})`);
  const warning = overlaps.length ? Math.min(capped(overlaps, MAX_FILES).length + OVERLAP.length, Math.floor(metadata / 2)) : 0;
  const error = shorten(truncateError(report.error ?? ""), metadata - warning - ERROR.length);
  const errorSize = error ? error.length + ERROR.length : 0;
  const overlap = capped(overlaps, MAX_FILES, metadata - errorSize - OVERLAP.length);
  const used = errorSize + (overlap ? overlap.length + OVERLAP.length : 0);
  const bodyLimit = room - used - 1;
  const editLimit = metadata - used - EDITED.length;
  const edits = (body: string) => {
    if (editLimit <= 0) return "";
    const paths = (report.files ?? [])
      .filter((file) => !mentioned(body, file))
      .map((file) => displayPath(file, cwd))
      .filter((file) => !mentioned(body, file));
    return capped(paths, MAX_FILES, editLimit);
  };
  let body = truncateBody(report.text, bodyLimit, path, sharedDir);
  let edited = edits(body);
  // Each cut can hide another path. Allow one cut per displayed file before
  // falling back to the full edit allowance so the final list always fits.
  for (let pass = 0; pass <= MAX_FILES && edited; pass++) {
    if (body.length + EDITED.length + edited.length <= bodyLimit) break;
    const reserve = pass === MAX_FILES ? editLimit : edited.length;
    body = truncateBody(report.text, bodyLimit - EDITED.length - reserve, path, sharedDir);
    edited = edits(body);
  }
  const title = `[subagent ${report.name}${report.replaced ? " (replaced)" : ""} ${report.state}${report.partial ? " partial" : ""} ${report.seconds}s ${Math.round(report.tokens / 1000)}k tok]`;
  return { header: title, state: report.state, ...(error ? { error } : {}), ...(edited ? { edited } : {}), ...(overlap ? { overlap } : {}), body };
}

function viewText(report: Report, view: ReportView): string {
  return header(report)
    + (view.error ? ERROR + view.error : "")
    + (view.edited ? EDITED + view.edited : "")
    + (view.overlap ? OVERLAP + view.overlap : "")
    + (view.body ? `\n${view.body}` : "");
}

export function formatReport(report: Report, limit = REPORT_CHARS, cwd?: string): string {
  limit = Math.max(0, Math.min(REPORT_CHARS, Math.floor(limit) || 0));
  if (header(report).length >= limit) return shorten(header(report), limit);
  return viewText(report, reportView(report, limit, cwd));
}

/** In very wide deliveries, name the shared directory once and give each run its own row. */
function compactReports(reports: readonly Report[], views: ReportView[], budget: number): string {
  const paths = reports.flatMap((report) => report.path ? [report.path] : []);
  const firstDir = paths.length ? dirname(paths[0]) : "";
  const dir = paths.every((path) => dirname(path) === firstDir) ? firstDir : "";
  const location = !paths.length ? "full reports unavailable on disk" : dir ? `full reports in ${dir}; read offset=1` : "read files below (offset=1)";
  const title = `[${reports.length} reports truncated; ${location}]`;
  const statuses = reports.map((report, i) => `${header(report)}${views[i].overlap ? " overlap!" : ""}${paths.length && !report.path ? " (not saved)" : ""}`);
  const rows = reports.map(({ path }, i) => path ? `${statuses[i]} ${dir ? basename(path) : path}` : statuses[i]);
  const room = budget - title.length - rows.length; // one newline per row
  const extra = room - rows.reduce((sum, row) => sum + row.length, 0);
  if (extra >= 0 && title.length <= REPORT_CHARS && rows.every((row) => row.length <= REPORT_CHARS)) {
    const previews = reports.map((report, i) => {
      const finding = (views[i].error || report.text).trimStart().slice(0, REPORT_CHARS).replace(/\s+/g, " ");
      const overlap = Object.keys(report.overlaps ?? {})[0];
      return overlap ? `${basename(overlap)}: ${finding}` : finding;
    });
    const limits = reportLimits(previews.map((text, i) => Math.min(text.length + 1, REPORT_CHARS - rows[i].length)), extra);
    return [title, ...rows.map((row, i) => {
      const limit = limits[i] - 1;
      if (limit <= 0 || !previews[i]) return row;
      const preview = previews[i];
      if (preview.length <= limit) return `${row} ${preview}`;
      return views[i].error ? `${row} ${shorten(preview, limit)}` : `${row} ${prefix(preview, limit - 1)}…`;
    })].join("\n");
  }
  // Even filenames may not fit. Keep every status if possible; otherwise explicitly
  // count the omitted rows. The TUI always has a separate view of every run.
  const summary = (dir || !paths.length) && title.length <= Math.min(REPORT_CHARS, budget) ? title : `[${reports.length} reports truncated; paths omitted]`;
  if (summary.length > budget) return prefix(`${reports.length} reports omitted`, budget);
  if (summary.length + statuses.reduce((n, status) => n + status.length + 1, 0) <= budget) return [summary, ...statuses].join("\n");
  let text = summary;
  for (const [i, status] of statuses.entries()) {
    const omitted = `\n+${statuses.length - i} statuses omitted`;
    if (text.length + 1 + status.length + omitted.length > budget) return text + (text.length + omitted.length <= budget ? omitted : "");
    text += `\n${status}`;
  }
  return text;
}

/** `budget` can reserve space for a wait suffix but never raise the delivery cap. */
export function formatReports(reports: readonly Report[], cwd?: string, budget: number = BATCH_CHARS): { text: string; views: ReportView[] } {
  budget = Math.max(0, Math.min(BATCH_CHARS, Math.floor(budget) || 0));
  const views = reports.map((report) => reportView(report, REPORT_CHARS, cwd));
  const blocks = reports.map((report, i) => viewText(report, views[i]));
  const room = budget - SEPARATOR.length * (reports.length - 1);
  const lengths = blocks.map((block) => block.length);
  let limits = reportLimits(lengths, room);
  // Don't spend a whole row on a repeated directory and marker at the expense of findings.
  if (reports.length > 1 && reports.some((report, i) => limits[i] < blocks[i].length && limits[i] < header(report).length + (report.path?.length ?? 0) + PREVIEW_ROOM)) {
    return { text: compactReports(reports, views, budget), views };
  }
  // Share the directory only when at least two previews need file pointers.
  // Rebudget including the heading, leaving the full TUI views independent.
  const paths = reports.flatMap((report, i) => report.path && limits[i] < lengths[i] ? [report.path] : []);
  const dir = paths.length > 1 ? dirname(paths[0]) : "";
  const shared = dir && reports.every(({ path }) => !path || dirname(path) === dir)
    ? `[Reports truncated; full reports in ${dir}; read offset=1]\n` : "";
  if (shared) limits = reportLimits(lengths, room - shared.length);
  const text = blocks.map((block, i) => {
    if (block.length <= limits[i]) return block;
    if (!shared) return formatReport(reports[i], limits[i], cwd);
    return viewText(reports[i], reportView(reports[i], limits[i], cwd, true));
  }).join(SEPARATOR);
  return { text: shared + text, views };
}
