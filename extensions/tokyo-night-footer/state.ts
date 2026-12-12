import type { ExtensionContext, ReadonlyFooterDataProvider } from "@earendil-works/pi-coding-agent";
import type { sessionBorderColor } from "./colors.ts";
import type { ContextTokenEstimate } from "./context-usage.ts";
import type { GitStatusTracker } from "./git-status.ts";

/** Footer state shared by the status line, editor and context tracker. */
export interface StatusLineState {
  /** Spinner star frame; undefined where nothing animates it (Prime Agent widget). */
  starFrame: number | undefined;
  latestTps: number | undefined;
  latestTtftMs: number | undefined;
  contextEstimate: ContextTokenEstimate | undefined;
  // contextWindow is undefined when the routed model is not in the registry.
  responseModel: { provider: string; id: string; name: string; contextWindow?: number; thinkingLevel?: string } | undefined;
  requestContextEstimate: ContextTokenEstimate | undefined;
  loadedContextTokens: number | undefined;
  authoritativeLoadedContextTokens: number | undefined;
  streamingContextChars: number;
  streamingContentChars: Map<number, number>;
  contextUsageInvalidated: boolean;
  contextUsageSnapshot: number | null | undefined;
  /** Tokens at which Pi auto-compacts (window - reserveTokens); undefined if disabled/unknown. */
  compactionReserveTokens: number | undefined;
  footerData: ReadonlyFooterDataProvider | undefined;
  gitStatus: GitStatusTracker;
  runtimeContext: ExtensionContext | undefined;
  primeAgentContext: ExtensionContext | undefined;
  primeAgentWidgetText: string | undefined;
  runtimeActive: boolean;
  runtimeGeneration: number;
  sessionTitle: { sessionId: string; name: string | undefined; border: ReturnType<typeof sessionBorderColor> } | undefined;
  titleGenerationAbortController: AbortController;
  titleGenerationInFlight: boolean;
  titleGenerationAttempts: number;
}
