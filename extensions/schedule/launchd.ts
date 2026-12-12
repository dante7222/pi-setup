// One LaunchAgent per canonical store, ticking every 60s.
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";

export const LABEL = "dev.ventris.pi-schedule";

/** The store need not exist yet (doctor, first install). Resolve symlinked ancestors too. */
function canonical(dir: string): string {
  const path = resolve(dir);
  try { return realpathSync.native(path); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || dirname(path) === path) throw error;
    return join(canonical(dirname(path)), basename(path));
  }
}

function labelFor(dir: string): string {
  const store = canonical(dir);
  if (store === canonical(join(homedir(), ".pi", "agent", "schedule"))) return LABEL;
  return `${LABEL}.${createHash("sha256").update(store).digest("hex").slice(0, 20)}`;
}

export const plistPath = (dir: string) => join(homedir(), "Library", "LaunchAgents", `${labelFor(dir)}.plist`);

const run = promisify(execFile);
const domain = () => `gui/${process.getuid?.() ?? 501}`;

export interface AgentConfig {
  /** Absolute node binary; launchd's minimal PATH cannot find an nvm node. */
  node: string;
  dispatch: string;
  dir: string;
  /** Environment for the tick, its runners, and Pi. Same for scheduled and manual runs. */
  env: Record<string, string>;
}

const escape = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const string = (value: string) => `<string>${escape(value)}</string>`;

export function renderPlist(config: AgentConfig): string {
  const dir = canonical(config.dir);
  const log = join(dir, "logs", "dispatch.log");
  const env = Object.entries({ ...config.env, PI_SCHEDULE_DIR: dir }).map(([key, value]) => `      <key>${escape(key)}</key>${string(value)}`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
  <dict>
    <key>Label</key>${string(labelFor(dir))}
    <key>ProgramArguments</key>
    <array>${string(config.node)}${string(config.dispatch)}${string("tick")}</array>
    <key>EnvironmentVariables</key>
    <dict>
${env}
    </dict>
    <key>WorkingDirectory</key>${string(dir)}
    <!-- launchd skips intervals while asleep; the dispatcher finds missed slots itself. -->
    <key>StartInterval</key><integer>60</integer>
    <!-- Tick at login too, so a slot missed while the Mac was off is caught up right away. -->
    <key>RunAtLoad</key><true/>
    <!-- The tick exits while its runners continue; do not kill them with its process group. -->
    <key>AbandonProcessGroup</key><true/>
    <key>StandardOutPath</key>${string(log)}
    <key>StandardErrorPath</key>${string(log)}
  </dict>
</plist>
`;
}

async function loaded(dir: string): Promise<boolean> {
  try { await run("launchctl", ["print", `${domain()}/${labelFor(dir)}`]); return true; } catch { return false; }
}

async function bootstrap(dir: string): Promise<void> {
  // bootout returns before the old instance is fully gone; bootstrap then fails with EIO for a moment.
  for (let attempt = 0; ; attempt++) {
    try { await run("launchctl", ["bootstrap", domain(), plistPath(dir)]); return; } catch (error) {
      if (attempt >= 10) throw error;
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
  }
}

async function bootout(dir: string): Promise<void> {
  try { await run("launchctl", ["bootout", `${domain()}/${labelFor(dir)}`]); } catch (error) {
    if (await loaded(dir)) throw error;
  }
}

const unescape = (value: string) => value.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

/** Older versions used the default label for every profile. Never adopt, overwrite or unload
 * an existing agent on its filename alone, even at the default path. */
function installed(dir: string): string | undefined {
  const path = plistPath(dir);
  let content: string;
  try { content = readFileSync(path, "utf8"); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const label = /<key>Label<\/key>\s*<string>([^<]*)<\/string>/.exec(content)?.[1];
  const store = /<key>PI_SCHEDULE_DIR<\/key>\s*<string>([^<]*)<\/string>/.exec(content)?.[1];
  const cwd = /<key>WorkingDirectory<\/key>\s*<string>([^<]*)<\/string>/.exec(content)?.[1];
  if (label !== labelFor(dir) || !store || !cwd || ![store, cwd].every((value) => isAbsolute(value) && canonical(unescape(value)) === canonical(dir))) {
    throw new Error(`Cannot verify that ${path} belongs to schedule store ${dir}.`);
  }
  return content;
}

/** Whether an installed plist still points at existing files: node, dispatch.ts and the Pi CLI. */
export function plistIntact(content: string): boolean {
  const program = /<key>ProgramArguments<\/key>\s*<array><string>([^<]*)<\/string><string>([^<]*)<\/string>/.exec(content);
  const pi = /<key>PI_SCHEDULE_PI<\/key><string>([^<]*)<\/string>/.exec(content);
  if (!program || !pi) return false;
  let piArgv: unknown;
  try { piArgv = JSON.parse(unescape(pi[1])); } catch { return false; }
  if (!Array.isArray(piArgv) || !piArgv.length) return false;
  const paths = [unescape(program[1]), unescape(program[2]), ...piArgv];
  return paths.every((path) => typeof path === "string" && isAbsolute(path) && existsSync(path));
}

/**
 * Make sure launchd has a working agent loaded. With `rewrite`, the plist is replaced whenever it
 * differs from this Pi's paths; without it, an intact plist is kept. Pi windows started under
 * different node installs would otherwise rewrite it on every startup.
 */
export async function ensureAgent(config: AgentConfig, { rewrite }: { rewrite: boolean }): Promise<"installed" | "updated" | "unchanged"> {
  mkdirSync(join(config.dir, "logs"), { recursive: true });
  const dir = canonical(config.dir);
  const path = plistPath(dir);
  const content = renderPlist(config);
  const current = installed(dir);
  if (current === content || (!rewrite && current !== undefined && plistIntact(current))) {
    if (await loaded(dir)) return "unchanged";
    await bootstrap(dir);
    return "installed";
  }
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, content, { mode: 0o600 });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
  if (current !== undefined) await bootout(dir);
  await bootstrap(dir);
  return current === undefined ? "installed" : "updated";
}

export async function removeAgent(dir: string): Promise<void> {
  const store = canonical(dir);
  const current = installed(store);
  if (current === undefined) return;
  await bootout(store);
  if (installed(store) === current) rmSync(plistPath(store), { force: true });
}

/** `launchctl print` lines worth showing: state, runs, last exit code. */
export async function agentStatus(dir: string): Promise<string> {
  try {
    installed(dir);
    const { stdout } = await run("launchctl", ["print", `${domain()}/${labelFor(dir)}`]);
    const wanted = /^\s*(state|runs|last exit code|run interval) = /;
    return stdout.split("\n").filter((line) => wanted.test(line)).map((line) => line.trim()).join(", ") || "loaded";
  } catch {
    return "not loaded";
  }
}
