import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

export const ROLES = {
  worker: "Complete the assigned task. Report changes, validation and remaining risks.",
  reviewer: "Review only; do not edit files. Report actionable defects with severity, file:line, evidence and a fix suggestion. Say when no defects were found.",
  explorer: "Explore only; do not edit files. Report relevant file paths, symbols, relationships and concrete answers.",
  tester: "Run relevant tests. Report exact commands, outcomes and failures. Do not modify source or tests unless explicitly assigned.",
} as const;

export type Role = keyof typeof ROLES;
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type Thinking = (typeof THINKING_LEVELS)[number];

/**
 * `reviewer` runs with a minimal local allowlist (`read,bash`) and no skills or MCP.
 * `explorer` keeps MCP (so it uses `--exclude-tools edit,write,subagents` rather than
 * `--tools`, which would hide `codemode`, `tool_search`, and `direct` MCP tools) and
 * skips skills. `worker` and `tester` keep both skills and MCP. `bash` stays for git
 * and search (`rg`, `fd`, `ls`), so read-only is still partly enforced by the prompt.
 */
const REVIEWER_TOOLS = ["read", "bash"];

export interface TaskInput {
  name: string;
  task: string;
  role?: string;
  model?: string;
  thinking?: string;
  cwd?: string;
}

export interface Task {
  name: string;
  task: string;
  role: Role;
  /** `provider/id`, resolved against the parent's model registry. */
  model?: string;
  thinking?: Thinking;
  cwd: string;
  /** The parent's trust decision for `cwd`, when the worker runs in the parent's project. */
  trusted?: boolean;
}

export interface Defaults {
  cwd: string;
  /** Whether the parent trusts the project at `cwd`. */
  trusted?: boolean;
  /** Parent model as `provider/id`. */
  model?: string;
  thinking?: Thinking;
  /** Resolve a model pattern to `provider/id`; throws for unknown or ambiguous models. */
  resolveModel(pattern: string): string;
}

export const NAME = "[a-z][a-z0-9-]{0,31}";
const NAME_PATTERN = new RegExp(`^${NAME}$`);
/** Worker writing target. Wide deliveries can require shorter previews. */
export const REPORT_TARGET_CHARS = 900;

/** Error for a `run` name that a queued or running subagent holds; says how to go on. */
export function busyName(name: string): string {
  return `Name "${name}" is already in use by a queued or running subagent: send to it or pick another name.`;
}

/** `~` and `~/x` as the home directory, like Pi's tools. */
export function expandHome(path: string): string {
  return path === "~" ? homedir() : path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
}

export function validateTasks(inputs: readonly TaskInput[], defaults: Defaults, taken: ReadonlySet<string>): Task[] {
  const names = new Set<string>();
  return inputs.map((input) => {
    if (!NAME_PATTERN.test(input.name)) throw new Error(`Invalid name "${input.name}": use lowercase a-z, 0-9, - (max 32, starts with a letter).`);
    if (names.has(input.name)) throw new Error(`Name "${input.name}" is already in use by another task of this run.`);
    if (taken.has(input.name)) throw new Error(busyName(input.name));
    names.add(input.name);
    if (!input.task.trim()) throw new Error(`Task for "${input.name}" is empty.`);
    const role = (input.role ?? "worker") as Role;
    if (!Object.hasOwn(ROLES, role)) throw new Error(`Unknown role "${input.role}". Use ${Object.keys(ROLES).join("|")}.`);
    if (input.thinking !== undefined && !(THINKING_LEVELS as readonly string[]).includes(input.thinking)) {
      throw new Error(`Unknown thinking level "${input.thinking}".`);
    }
    // Accept Pi's `model:thinking` shorthand.
    const requested = input.model?.trim() ?? "";
    const [, pattern, suffix] = /^(.*?)(?::([a-z]+))?$/.exec(requested) ?? [];
    const suffixThinking = suffix && (THINKING_LEVELS as readonly string[]).includes(suffix) ? suffix as Thinking : undefined;
    const modelPattern = suffix && !suffixThinking ? requested : pattern;
    if (requested && !modelPattern) throw new Error(`Invalid model for "${input.name}": expected a model before :thinking.`);
    // An explicit model drops inherited thinking: levels are not portable across models.
    const model = modelPattern ? defaults.resolveModel(modelPattern) : defaults.model;
    const thinking = (input.thinking as Thinking | undefined) ?? suffixThinking ?? (modelPattern ? undefined : defaults.thinking);
    let cwd = resolve(defaults.cwd, expandHome(input.cwd?.trim() || "."));
    // A missing cwd would surface as a spawn ENOENT that names the node binary.
    if (!statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`cwd for "${input.name}" is not a directory: ${cwd}`);
    // Approval applies only to the parent's exact project. Descendants can have
    // their own .pi resources and explicit denials. Keep a parent's denial below it.
    let trusted: boolean | undefined;
    if (defaults.trusted !== undefined) {
      try {
        const canonical = realpathSync(cwd);
        const rel = relative(realpathSync(defaults.cwd), canonical);
        if (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) {
          // Use one spelling of the parent path for edit overlap and display.
          // Never reuse a task-supplied symlink to launch an approved child.
          cwd = resolve(defaults.cwd, rel);
          if (!rel || !defaults.trusted) trusted = defaults.trusted;
        }
      } catch { /* fail closed when canonicalization fails */ }
    }
    return { name: input.name, task: input.task, role, model, thinking, cwd, ...(trusted !== undefined ? { trusted } : {}) };
  });
}

/** Depends on the role only, so sibling workers of one role send an identical, cacheable prefix. */
export function systemPrompt(role: Role): string {
  return [
    `You are ${role === "explorer" ? "an" : "a"} ${role} subagent. ${ROLES[role]}`,
    "You have no access to the parent conversation; the task message is self-contained.",
    "Do not commit. You cannot ask questions: state assumptions or report blockers.",
    "You may receive follow-up messages later; answer each one with a fresh concise report.",
    `Only your final message is delivered: end with a concise, complete report (aim under ${REPORT_TARGET_CHARS} characters, include critical evidence such as file:line). No preamble.`,
  ].join("\n");
}

/** Arguments for `pi --mode rpc`; the task itself is sent as an RPC prompt. */
// `--session-id` opens the existing session file when present, so the same
// arguments both start a worker and revive it after an idle shutdown.
export function rpcArgs(task: Task, session: { id: string; dir: string }, promptExtension: string): string[] {
  const args = ["--mode", "rpc", "--session-dir", session.dir, "--session-id", session.id, "--name", task.name];
  if (task.model) args.push("--model", task.model);
  if (task.thinking) args.push("--thinking", task.thinking);
  if (task.trusted !== undefined) args.push(task.trusted ? "--approve" : "--no-approve");
  // Workers are headless and plain() prevents slash templates: themes and prompt
  // templates can never be used.
  args.push("--no-themes", "--no-prompt-templates");
  // Workers never orchestrate. Extensions still load (e.g. bash timeouts, custom
  // providers). `reviewer` stays strictly local and minimal; `explorer` keeps MCP
  // (avoiding `--tools`, which would hide codemode/tool_search/direct MCP tools);
  // `worker` and `tester` keep both skills and MCP.
  if (task.role === "reviewer") args.push("--no-skills", "--no-mcp", "--tools", REVIEWER_TOOLS.join(","));
  else if (task.role === "explorer") args.push("--no-skills", "--exclude-tools", "edit,write,subagents");
  else args.push("--exclude-tools", "subagents");
  // An extension rather than --append-system-prompt keeps APPEND_SYSTEM.md discovery.
  args.push("-e", promptExtension);
  return args;
}
