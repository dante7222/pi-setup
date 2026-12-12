import { DEFAULT_COMPACTION_SETTINGS, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

export function compactionReserveTokens(
  pi: ExtensionAPI,
  model: { provider: string; id: string } | undefined,
): number | undefined {
  // Compat cast: Prime Agent's transport predates getSettings().
  const settings = (pi as { getSettings?: ExtensionAPI["getSettings"] }).getSettings?.();
  if (!settings) return DEFAULT_COMPACTION_SETTINGS.reserveTokens;
  const compaction = settings.compaction;
  if (compaction?.enabled === false) return undefined;
  // Same resolution order as SettingsManager.getCompactionReserveTokens(),
  // which rejects anything but a non-negative safe integer. Settings are
  // user-edited JSON; fall back to the default instead of throwing in render.
  const valid = (value: unknown): value is number =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  const entry: unknown = model ? compaction?.modelOverrides?.[`${model.provider}/${model.id}`] : undefined;
  if (entry !== undefined && (typeof entry !== "object" || entry === null)) {
    return DEFAULT_COMPACTION_SETTINGS.reserveTokens;
  }
  const override = (entry as { reserveTokens?: unknown } | undefined)?.reserveTokens;
  if (valid(override)) return override;
  if (override === undefined && valid(compaction?.reserveTokens)) return compaction.reserveTokens;
  return DEFAULT_COMPACTION_SETTINGS.reserveTokens;
}

/** Colors track Pi's auto-compaction threshold rather than the raw context window. */
export function contextLevel(
  tokens: number | null | undefined,
  contextWindow: number,
  compactionReserveTokens: number | undefined,
): "normal" | "warning" | "error" {
  if (tokens === null || tokens === undefined || contextWindow <= 0) return "normal";
  const threshold = compactionReserveTokens === undefined
    ? contextWindow
    : contextWindow - compactionReserveTokens;
  // Pi's shouldCompact() is `tokens > window - reserve`: a reserve that
  // consumes the whole window means every request is at the threshold.
  if (threshold <= 0) return "error";
  const percent = (tokens / threshold) * 100;
  return percent > 90 ? "error" : percent > 70 ? "warning" : "normal";
}
