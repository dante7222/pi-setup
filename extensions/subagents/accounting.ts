import type { Usage } from "@earendil-works/pi-ai";

export interface Totals { tokens: number; cost: number }
export interface ModelUsage { provider: string; model: string; usage: Usage }

export function emptyUsage(): Usage {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
}

function finite(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function addUsage(target: Usage, source: Partial<Usage>): number {
  const input = finite(source.input);
  const output = finite(source.output);
  const cacheWrite = finite(source.cacheWrite);
  const cacheRead = finite(source.cacheRead);
  const total = finite(source.totalTokens) || input + output + cacheRead + cacheWrite;
  target.input += input;
  target.output += output;
  target.cacheRead += cacheRead;
  target.cacheWrite += cacheWrite;
  target.totalTokens += total;
  // Pi's optional splits are subsets of output or cacheWrite, not extra tokens.
  for (const key of ["cacheWrite1h", "reasoning", "imageOutput"] as const) {
    if (source[key] !== undefined) target[key] = (target[key] ?? 0) + finite(source[key]);
  }
  for (const key of ["input", "output", "cacheRead", "cacheWrite", "total"] as const) {
    target.cost[key] += finite(source.cost?.[key]);
  }
  // As in Pi's combineUsage, a sum is provider-reported only if every part is.
  target.cost.totalFromProvider = target.cost.totalFromProvider !== false && source.cost?.totalFromProvider === true;
  return total;
}

/** Bill each finalized assistant, tool result and compaction once. Only an assistant's
 * returned token count can update the worker's context window. */
export function recordUsage(run: Totals & { usage: Usage; byModel: Map<string, Usage> }, lifetime: Totals, raw: unknown, model = ""): number {
  if (!raw || typeof raw !== "object") return 0;
  const source = raw as Partial<Usage>;
  let bucket = run.byModel.get(model);
  if (!bucket) run.byModel.set(model, bucket = emptyUsage());
  addUsage(bucket, source);
  const total = addUsage(run.usage, source);
  for (const totals of [run, lifetime]) {
    // Exclude cache reads from the displayed count: they repeat the prefix every turn.
    totals.tokens += finite(source.input) + finite(source.output) + finite(source.cacheWrite);
    totals.cost += finite(source.cost?.total);
  }
  return total;
}

/** A router can change models mid-run. Pi's appendUsage takes one model per entry. */
export function reportUsage(run: { usage: Usage; byModel: Map<string, Usage> }, fallback?: string) {
  const records = new Map<string, ModelUsage>();
  for (const [key, usage] of run.byModel) {
    if (!usage.totalTokens && !usage.cost.total) continue;
    const selection = key || fallback;
    if (!selection) continue;
    const [provider, ...id] = selection.split("/");
    const model = id.join("/");
    if (!provider || !model) continue;
    const prior = records.get(selection);
    if (prior) addUsage(prior.usage, usage);
    else records.set(selection, { provider, model, usage: structuredClone(usage) });
  }
  const byModel = [...records.values()];
  if (!byModel.length) return {};
  return byModel.length === 1 ? byModel[0] : { usage: run.usage, byModel };
}
