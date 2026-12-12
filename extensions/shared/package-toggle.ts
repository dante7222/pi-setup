import {
  type ExtensionAPI,
  type PackageSource,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";

const RESOURCE_TYPES = ["extensions", "skills", "prompts", "themes"] as const;
const DISABLE_CHOICE = "Off — keep the package installed";
const OPERATIONS = ["on", "off", "status"];

type State = "on" | "off" | "filtered";

interface PackageToggle {
  command: string;
  packageName: string;
  label: string;
  matches: (source: string) => boolean;
  enableChoice: string;
  offNote: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPackageSource(entry: unknown): entry is PackageSource {
  if (typeof entry === "string") return entry.trim() !== "";
  return isRecord(entry) && typeof entry.source === "string" && entry.source.trim() !== ""
    && (entry.autoload === undefined || typeof entry.autoload === "boolean")
    && RESOURCE_TYPES.every((type) => {
      const patterns = entry[type];
      return patterns === undefined
        || (Array.isArray(patterns) && patterns.every((pattern) => typeof pattern === "string"));
    });
}

// Pi parses but does not validate settings. Check the whole list, including
// unrelated registrations, both before showing a selector and under the lock.
function validatedSettings(value: unknown): { packages?: PackageSource[] } {
  if (!isRecord(value)) throw new Error("malformed settings object.");
  const { packages } = value;
  if (packages !== undefined && (!Array.isArray(packages) || !packages.every(isPackageSource))) {
    throw new Error("malformed packages configuration.");
  }
  return value;
}

function entryState(entry: PackageSource): State {
  if (typeof entry === "string") return "on";
  if (entry.autoload === false) {
    const hasIncludes = RESOURCE_TYPES.some((type) =>
      entry[type]?.some((pattern) => !pattern.startsWith("!") && !pattern.startsWith("-")),
    );
    return hasIncludes ? "filtered" : "off";
  }
  if (RESOURCE_TYPES.every((type) => entry[type] === undefined)) return "on";
  if (RESOURCE_TYPES.every((type) => entry[type]?.length === 0)) return "off";
  // Resolving glob matches would require inspecting or installing the package.
  return "filtered";
}

function errorMessage(error: unknown): string {
  // JSON.parse errors can include excerpts from unrelated user settings.
  if (error instanceof SyntaxError) return "invalid JSON.";
  return error instanceof Error ? error.message : String(error);
}

export function createPackageToggle({
  command, packageName, label, matches, enableChoice, offNote,
}: PackageToggle) {
  function matchesEntry(entry: PackageSource): boolean {
    return matches(typeof entry === "string" ? entry : entry.source);
  }

  function getState(packages: readonly PackageSource[]): State | undefined {
    const states = packages.filter(matchesEntry).map(entryState);
    return states.every((state) => state === states[0]) ? states[0] : "filtered";
  }

  function setEnabled(packages: readonly PackageSource[], enabled: boolean): PackageSource[] | undefined {
    let found = false;
    const updated = packages.map((entry) => {
      if (!matchesEntry(entry)) return entry;
      found = true;
      const next = typeof entry === "string" ? { source: entry } : { ...entry };
      for (const type of RESOURCE_TYPES) delete next[type];
      if (!enabled) return { ...next, autoload: false };
      delete next.autoload;
      return Object.keys(next).length === 1 ? next.source : next;
    });
    return found ? updated : undefined;
  }

  const missing = `${packageName} is not registered in global Pi settings.`;

  function update(manager: SettingsManager, desired: "on" | "off"): boolean {
    // Pi 1.10's setPackages queues a whole-array snapshot. Its storage is
    // private and not re-exported, so isolate this dependency and fail closed
    // if Pi stops exposing the synchronous read/modify/write transaction.
    const storage: Parameters<typeof SettingsManager.fromStorage>[0] | undefined = manager["storage"];
    if (typeof storage?.withLock !== "function") throw new Error("Pi settings lock unavailable.");
    let changed = false;
    storage.withLock("global", (current) => {
      // Use the raw document, not SettingsManager's migrated/merged snapshot.
      const settings = validatedSettings(JSON.parse((current ?? "{}").replace(/^\uFEFF/, "")));
      const packages = settings.packages ?? [];
      if (getState(packages) === desired) return undefined;
      const updated = setEnabled(packages, desired === "on");
      if (!updated) throw new Error(missing);
      changed = true;
      return JSON.stringify({ ...settings, packages: updated }, null, 2);
    });
    return changed;
  }

  function register(pi: ExtensionAPI): void {
    let reloadPending = false;
    pi.registerCommand(command, {
      description: `Enable or disable ${packageName} and reload Pi`,
      getArgumentCompletions(prefix) {
        const values = OPERATIONS.filter((operation) => operation.startsWith(prefix));
        return values.length ? values.map((value) => ({ value, label: value })) : null;
      },
      async handler(args, ctx) {
        const { ui } = ctx;
        const operation = args.trim().toLowerCase();
        if (operation && !OPERATIONS.includes(operation)) {
          ui.notify(`Usage: /${command} [on|off|status]`, "warning");
          return;
        }

        let manager: SettingsManager;
        let state: State | undefined;
        try {
          manager = SettingsManager.create(ctx.cwd, undefined, { projectTrusted: false });
          const [failure] = manager.drainErrors();
          if (failure) throw failure.error;
          state = getState(validatedSettings(manager.getGlobalSettings()).packages ?? []);
        } catch (error) {
          ui.notify(`Could not read global Pi settings: ${errorMessage(error)}`, "error");
          return;
        }
        if (!state) {
          ui.notify(missing, "error");
          return;
        }
        if (operation === "status" || (!operation && !ctx.hasUI)) {
          const suffix = !operation ? `. Usage: /${command} <on|off|status>`
            : state === "filtered" ? `; effective loading depends on resource matches. Use /${command} on to restore default loading.`
            : state === "off" ? `. ${offNote}` : ".";
          ui.notify(`${label} is ${state} in global settings${suffix}`, "info");
          return;
        }

        // Pi 1.10's isIdle() covers active runs, compaction and branch summaries.
        const ready = () => {
          if (ctx.isIdle()) return true;
          ui.notify(`Pi is busy or compacting. Retry /${command} when idle.`, "warning");
          return false;
        };
        let desired: "on" | "off";
        if (operation === "on" || operation === "off") {
          desired = operation;
        } else {
          if (!ready()) return;
          const choice = await ui.select(
            `${label} is currently ${state} in global settings`,
            state === "on" ? [DISABLE_CHOICE, enableChoice] : [enableChoice, DISABLE_CHOICE],
          );
          if (choice !== enableChoice && choice !== DISABLE_CHOICE) return;
          desired = choice === enableChoice ? "on" : "off";
        }

        if (!ready()) return;
        let changed: boolean;
        try {
          changed = update(manager, desired);
        } catch (error) {
          ui.notify(`Could not update global Pi settings: ${errorMessage(error)}`, "error");
          return;
        }
        const note = desired === "off" ? ` ${offNote}` : "";
        if (!changed && !reloadPending) {
          ui.notify(`${label} is already ${desired} in global settings.${note} Run /reload to reapply.`, "info");
          return;
        }

        reloadPending = false;
        ui.notify(`${label} ${desired === "on" ? "enabled" : "disabled"} in global settings; reloading Pi.${note}`, "info");
        try {
          await ctx.reload();
        } catch (error) {
          // A failed reload may invalidate ctx. Don't roll back a newer edit.
          reloadPending = true;
          const message = `${label} is ${desired} in global settings, but reload failed: ${errorMessage(error)} Run /reload when idle.`;
          try {
            ui.notify(message, "error");
          } catch {
            // Some hosts invalidate the notification sink along with ctx.
            console.error(message);
          }
        }
      },
    });
  }

  return { getState, setEnabled, register };
}
