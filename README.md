# Ventris Pi Setup

Personal [Pi](https://pi.dev) extensions, skills, prompt templates, and themes, bundled as one Pi package.

Validated against installed Pi **1.10.0**. [docs/history/PI_1X_UPGRADE_PROGRESS.md](docs/history/PI_1X_UPGRADE_PROGRESS.md) records the earlier 1.0.x upgrade; [docs/history/SUBAGENTS-REVAMP.md](docs/history/SUBAGENTS-REVAMP.md) records the 1.3.0 move and the subagents rewrite.

## Contents

- `extensions/` — TypeScript and JavaScript extensions
- `skills/` — Agent Skills
- `prompts/` — prompt templates
- `themes/` — TUI themes
- `hunk/` — [Hunk](https://hunk.dev) diff viewer config (not loaded by Pi)
- `obsidian-setup/` — [Obsidian](https://obsidian.md) vault config: plugins, themes, snippets, and settings (not loaded by Pi; see [obsidian-setup/README.md](obsidian-setup/README.md))

Included now:

- **Bash Timeout** extension (`extensions/bash-timeout/index.ts`)
- **Compaction Transcript** extension (`extensions/compaction-transcript/index.ts`)
- **Rex Terminal Title** extension (`extensions/rex-terminal-title/index.ts`)
- **Tokyo Night** theme (`themes/tokyo-night.json`)
- **Tokyo Night Status Border** extension (`extensions/tokyo-night-footer/index.ts`)
- **Yellow File Headers** extension (`extensions/yellow-file-headers/index.ts`)
- **Web Access Toggle** extension (`extensions/web-access-toggle/index.ts`)
- **Visual Explainer Toggle** extension (`extensions/visual-explainer-toggle/index.ts`)
- **Subagents** extension (`extensions/subagents/index.ts`)
- **Schedule** extension (`extensions/schedule/index.ts`)

## Bash timeout

Agent `bash` and built-in `powershell` calls (same input schema) that omit `timeout` receive a **120-second wall-clock timeout**, enforced by Pi's existing backend. Explicit timeouts remain unchanged, so intentional long builds can request `timeout: 600` (seconds), for example. Invalid explicit values are left for Pi to reject; zero does not mean unlimited.

The extension uses Pi's supported mutable `tool_call` input, not a replacement tool or shell wrapper. It preserves shell settings, output streaming/truncation, cancellation, session environment, and rendering. It adds no tools, schema text, system-prompt instructions, messages, polling, or model calls. Only Pi's normal timeout error enters context when a command expires. The default applies in new sessions and after `/reload`, including subagents that load this package.

Scope: agent `bash`/`powershell` calls only, not user `!`/`!!`, direct RPC shell commands, `pi.exec`, or processes hidden inside other tools. Later extensions can change the input; custom Bash backends must honor `timeout` themselves.

This fixes omitted deadlines for ordinary stalled commands (`fd`, `sleep`, builds). It is **not a universal hard-deadline watchdog**. The original Pi 0.85 audit found that a daemon escaping the original process group and continuously writing inherited output could hold the backend open. This extension does not add descendant containment or independent pipe-draining deadlines; uninterruptible OS I/O and a blocked Node event loop are also outside its scope. See upstream [default-timeout issue #1335](https://github.com/earendil-works/pi/issues/1335), [PR #5481](https://github.com/earendil-works/pi/pull/5481), and [detached-stdio deadline issue #6787](https://github.com/earendil-works/pi/issues/6787). No installed Pi files are patched, so package updates do not overwrite this extension.

## Compaction transcripts

After a successful compaction, including one committed by a turn or settlement hook, the extension rebuilds the complete active branch from append-only session data and writes private files under the session's adjacent `transcripts/` directory:

- `<session-title>--<session-key>.md` — a clean Obsidian-friendly reading view containing a linked table of contents, numbered user questions, model thinking in collapsed callouts, and model text responses. Stored text is never trimmed or summarized.
- `<session-title>--<session-key>.<sha256>.active-branch.jsonl` — a content-addressed snapshot containing the complete session header and active-branch entries for lossless machine use.

The readable title and filename come from Pi's session name; unnamed sessions fall back to a short version of the first user message. A short stable session hash prevents collisions between equally named sessions. Renaming a Pi session updates the reader filename on the next export and removes the superseded Markdown file. The newest three raw snapshots per session are kept (including the one the Markdown references); older ones are pruned. Slugs are budgeted in UTF-8 bytes against the complete 255-byte sidecar filename; short same-directory temporary names keep long CJK and other Unicode titles exportable.

The Markdown intentionally excludes tool calls, tool results, shell executions, images, custom extension data, model/settings events, compaction summaries, IDs, timestamps, and raw JSON. Its compact contents section uses Obsidian heading links with short question previews. A hidden HTML comment records the matching sidecar filename without cluttering Obsidian's reading view. Assistant messages from one user turn are collected into one thinking section and one response section, while repeated compactions keep each original question and response only once. Aborted, errored, and output-limited attempts carry individual incomplete-response warnings, so a later successful retry is distinguishable. Reading-only Markdown boundaries close unfinished fences/comments/preformatted blocks and separate attempts; they do not change raw snapshots or act as a general HTML sanitizer.

Each export safely writes its immutable sidecar before atomically refreshing the stable Markdown file; the two previous sidecars remain as branch and compaction snapshots. Session data is captured when the export is requested, so an export queued across a session switch or reload still writes the correct snapshot and never throws on a stale context. Alternate branches remain in Pi's original session JSONL, while each transcript snapshot follows the active branch at export time.

Use `/transcript` to refresh the private archive without compacting. These files retain original content even after context edits. Before replacing or pruning a file, the exporter verifies the generated Markdown header and session ID, or the sidecar's session header and content hash. Unrecognized files are left alone, and a collision at the destination stops the export. Pi's `--no-session` mode is not exported. Tool output truncated before Pi stores it cannot be recovered.

Use `/transcript share` for a separate, local `transcript-<uuid>.share.md` file. It includes only user and assistant text from Pi's current projection, honoring edits, omissions and compaction. It leaves out thinking, tool records, session metadata and the raw sidecar. Nothing is uploaded. Review the Markdown source before sharing: conversation text itself can still contain private information.

## Rex terminal titles

In Rex (`TERM_PROGRAM=rex`), titles show only the session name: the extension removes Pi's redundant `π - ` prefix and working-directory suffix. Unnamed sessions show the folder until a name is available, then only the session name. Automatic name generation, `/name`, program-status reporting, and other terminals are unchanged. The title filter is restored on reload, session replacement, and shutdown; it adds no visible widget content or polling.

## Tokyo Night theme

Thinking text, syntax comments, diff context, and link URLs use a brighter secondary blue-violet while decorative borders retain the subdued Tokyo Night palette. Explicit scrollbar colors improve fullscreen navigation. Regression checks cover Pi's theme schema, truecolor/256-color rendering, reading-text contrast, and thumb/track contrast.

## Hunk theme

`hunk/config.toml` is a global Hunk config with a `pi-tokyo-night` custom theme: the Pi Tokyo Night palette mapped onto Hunk's surfaces, diff rows, file-status badges, agent notes, and syntax scopes, on top of Hunk's built-in `tokyo-night`. It also enables agent notes by default. Install it with `cp hunk/config.toml ~/.config/hunk/config.toml` and relaunch Hunk. Validated against Hunk 0.24.1.

## Tokyo Night status border

The extension replaces Pi's normal footer with a single status line embedded in the editor's top border. Its left group shows Pi, model, thinking level, requested Codex Fast Mode, working directory, Git branch and change counts, extension statuses, used/total context tokens, and the last successful response's throughput and time to first token when available. Virtual models show the selected router followed by its latest physical response model and thinking level. Editor and autocomplete mouse coordinates account for the added side borders and removed bottom border, including narrow panes and Unicode input.

Codex Fast Mode appears as `● fast requested` only while the installed `@ryan_nookpi/pi-extension-codex-fast-mode` setting is enabled and the response/selected physical OpenAI Codex model supports it. Supported IDs are aligned with the installed integration at validation time; the badge means requested service, not verified provider acceptance. Disabled or unsupported Fast Mode has no segment. Git indicators use `*N` for unstaged files, `+N` for staged files, and `?N` for untracked files.

Session names are not displayed in the status line. Automatic title generation starts from the submitted prompt and runs concurrently with the main response. On resume it uses the first user prompt still visible in Pi's projected conversation, not superseded or omitted originals. Title-request usage is recorded separately in Pi's session totals. Pi's public model-registry streaming API routes this request through the selected model, including virtual routers, to produce a concise 3–7 word title, which is persisted as the Pi session name as soon as it is ready. Explicit Pi session names, including subagent names, take precedence; use `/name` to override a generated name. The session name still determines the editor border's stable Tokyo Night accent.

Throughput is displayed as `󰓅 42.3 tps` (or `⚡` without Nerd Fonts): final provider-reported output tokens divided by monotonic elapsed time from the first `before_provider_request` hook to the completed assistant message. Custom providers without that hook use `before_provider_headers` (after auth resolution), then `context` on runtimes without either hook. Repeated or late hooks cannot restart the clock. This is **request-average throughput**, including latency, prompt processing, hidden reasoning and provider-internal retry/backoff—not server-side decode speed. Pi's output count already includes reasoning. Tool execution and previous turns are excluded; characters/chunks are never treated as output tokens, and TTFT is not subtracted from the denominator. Even responses under 100 ms are measured.

The following clock, ` 250ms` or ` 1.23s` (`◷` without Nerd Fonts), shows **observed TTFT**: from the same request start to the first non-empty text, thinking or tool-argument delta. Empty deltas, response headers, block-start markers and mutable partial content/usage cannot establish first-token timing. Hidden reasoning, buffered chunks and reasoning summaries mean this is first observable streamed output—not the server's actual first generated token. Responses with no non-empty deltas, including end-only and redacted-only output, leave TTFT unavailable instead of inventing a value. It still works when token usage is missing.

The timing pair updates together on successful completion, without extra streaming redraws. Failed responses retain the last successful pair; a successful response clears whichever measurement is unavailable. Model, session, tree and compaction changes clear both. Timing reflects arrival at the extension: network buffering and earlier awaited extension handlers can delay observations; Pi exposes no common wire-send, per-attempt or server-generation timestamps.

Context is displayed as `72k/272k` for completed current-model usage, `~72k/272k` for forecasts/streaming/restored estimates, and `?/272k` when usage is unknown (`?/?` when limits are also unknown). The reported value is the latest request's total (including output), not cumulative session usage or a guarantee of the next request's occupancy. Cache buckets are counted once; reasoning is not added twice. Partial input usage does not freeze streaming growth. Canonical session projection accounts for context edits, system/tool-declaration changes, and compaction boundaries rather than replaying stale history. These changes invalidate retained usage; model changes reject the previous model's counts. The denominator uses the response's physical model for virtual selections, or the selected model's declared limits before a physical response is known; no Codex-specific headroom is subtracted. Colors change to yellow above 70% and red above 90% of the auto-compaction threshold (window minus the configured reserve), or of the full window when compaction is disabled. The subagent widget uses the same warning thresholds while showing the percentage of the full window.

Metrics add no network requests, tokenizer dependencies or polling timers. Rendering reads cached scalars instead of traversing session history. TTFT adds one clock read at the first non-empty delta per response, not per chunk; the headers fallback adds one request-boundary clock read. Streaming counts incremental character lengths; active tools and mutable schemas are re-measured only at request boundaries and setup changes. An O(1) session-leaf check schedules accounting for silent custom messages and idle `!` shell results outside rendering; excluded `!!` output is not counted. The cheap `characters / 4` fallback is approximate, not an upper bound: tokenizer differences, images, hidden reasoning, provider serialization and later extension context/payload rewrites can only be reconciled when the provider reports usage. Pi also filters private hidden declarations after the public `context_with_system` hook, so that final filtering and later handlers are outside the estimator's view. Exact arbitrary-provider tokenization and server-side generation timing are not available through Pi's common API.

The accounting was compared with [Codex's token model](https://github.com/openai/codex/blob/ddf04ad26789d040f9ef6a96736f76602e35a6cc/codex-rs/tui/src/token_usage.rs) and [OpenCode's context display](https://github.com/anomalyco/opencode/blob/e2894562f8ba943d72172d10b727c24d5f650c16/packages/tui/src/feature-plugins/sidebar/context.tsx). Their provider-specific normalization/headroom formulas are not copied into Pi.

The star animates during runs and stays still while idle. Set `PI_TOKYO_NIGHT_IDLE_ANIMATION=1` to keep it moving between runs. Git status refreshes asynchronously after file and shell activity. Concurrent refresh requests coalesce; failed reads retain known counts with a stale marker instead of looking clean, and missing initial data is marked unknown. Session shutdown/reload cancels pending Git reads. Extension statuses remain visible after the normal footer is hidden.

Prime Agent 0.7 does not expose Pi's `ctx.mode`, and its normal daemon protocol cannot carry executable custom footer or editor factories. In that runtime the extension automatically renders the status as a serializable one-line widget below the editor instead. Current in-process Pi sessions retain the integrated top-border layout.

With the **tokyo-night** theme in a truecolor terminal, status foregrounds use the matching Tokyo Night palette directly while inheriting the editor's background without a fill. The software caret uses Tokyo Night ultraviolet (`#bb9af7`). Other themes and reduced-color terminals fall back to Pi's semantic theme colors. Thin Powerline-style separator glyphs are used when a Nerd Font is detected, but the `pi-powerline-footer` package is neither used nor required.

The status border owns Pi's custom editor and custom footer slots, so another extension that replaces either one will conflict with it.

## Yellow file headers

The extension composes Pi's `registerToolRenderer()` resolvers without registering or replacing executable tools. Native `edit` and `write` headers remain yellow through partial, completed, and error results, including headers rebuilt by native renderers. Only the header is recolored: the `toolTitle` token and the header path's `accent`; other accents in the output keep their color. The wrapper inherits from the theme, so theme methods that call `this.fg()` internally are recolored too. It uses the current theme's semantic warning color: Tokyo Night pale yellow (`#e0af68`) under this theme.

## Web access toggle

The always-loaded `/web-access` command controls the globally registered `npm:pi-web-access` package without uninstalling it. With no arguments it opens an On/Off selector; `/web-access on`, `/web-access off`, and `/web-access status` are also available. Changing state updates global Pi settings and reloads Pi automatically. Both package toggles re-read the current package list under the settings lock after selection, so one change does not overwrite another. Wait for Pi to be idle before changing settings. If a reload fails after saving, run `/reload` when idle.

Off mode retains the package entry using `autoload: false`, so Pi continues to track the installation while loading none of its extensions or skills. The toggle remains available because it belongs to this setup package rather than `pi-web-access` itself.

Custom resource filters, including exclusion-only configurations, show as **filtered** instead of being guessed on. Explicit on/off replaces those filters with default loading or fully disabled loading while preserving version pins and unrelated settings. Status describes global configuration—not resolved glob matches, project overrides, or proof that tools are loaded—and does not install or resolve packages.

## Visual Explainer toggle

The always-loaded `/visual-explainer` command controls the globally installed `git:github.com/nicobailon/visual-explainer` package. No arguments opens the same On/Off selector as `/web-access`; `/visual-explainer on`, `/visual-explainer off`, and `/visual-explainer status` are also available. Changes persist in global Pi settings and reload Pi automatically. No Visual Explainer MCP server is configured or started.

Off retains the installation with `autoload: false` and loads none of its extensions, tools, skill descriptions, skill instructions, prompt templates, or themes. The controller registers only a UI slash command: no agent tools, prompt snippets, guidelines, hooks, or model-facing messages. Fresh sessions therefore receive no Visual Explainer package context while off. On restores all native package resources; version pins and unrelated settings are preserved. Custom resource filters report **filtered**, as with the web toggle.

This is a package-loading preference, not a filesystem sandbox. Status describes global settings; explicit project/CLI resources can override them. Disabling cannot erase instructions, tool results, or old declarations already in a conversation. Use `/new` after switching off for a clean context; resuming an older session can bring its history back. Generated pages remain on disk.

## Subagents

Ask Pi to delegate independent work, for example: "Spawn two reviewers on gpt-6-astra:xhigh and a tester; fix what they find."

`extensions/subagents` registers one `subagents` tool (about 450 tokens of declaration and guidelines) and no skill. Actions:

- `run` with `tasks[]`: `name`, `task`, optional `role` (`worker`, `reviewer`, `explorer`, `tester`), `model` (`provider/id`, a unique id, optional `:thinking` suffix), `thinking`, `cwd` (`~` is expanded). Models and directories are validated before anything starts. Omitted model and thinking inherit the parent's; an explicit model drops the inherited thinking level. An optional `context` string is put ahead of every task, so shared background is written once. The result names the started and queued workers; only explicit model requests echo a resolved model.
- `send` with `name`, `message`: steers a running subagent, or continues an idle, failed or stopped one with its full history. A refused prompt, failed launch, or stop during startup retains the original task. A newly launched worker confirms RPC readiness and checks its restored history before being sent work. If the task was accepted but no history survived, the original task is sent ahead of the message. If a steer has not been acknowledged after 15 seconds, `pending` means acceptance is unknown. A later rejection is reported separately.
- `wait` with optional `names`, `seconds`, `all`: blocks until the first report arrives, or with `all: true` until every target finished (or the time limit); use only when the next step needs them.
- `stop` with optional `names` also closes the idle processes of finished subagents. `wait` and `stop` accept a single `name` in place of `names`. Omit targets for all; empty or conflicting targets are errors. `stop` also rejects unrecognized arguments.
- `list` shows up to 16 workers, prioritizing active workers, then pending reports, then recent completions. `/subagents` shows the full list and metrics without adding them to model context.

`{report:name}` in a task, context or message inserts that subagent's latest finished report, even while a continuation is running. All references in one task (including its shared context) or message share **4,000 characters** of inserted text, including errors, partial and overlap flags, wrappers and truncation markers. A reference without a finished report is an error, and `\{report:name}` keeps the text as is. A task or message that starts with `/` is sent as text, not run as a Pi command in the worker.

In print and JSON modes (`pi -p`, `--mode json`) Pi exits when the prompt settles, so `run` and `send` block and return the reports themselves.

Each subagent is a `pi --mode rpc` child process in its own process group, with `--no-themes --no-prompt-templates` and normal extension/provider/AGENTS.md/APPEND_SYSTEM.md discovery. A worker-only extension adds the role prompt and reconciles it with later system-prompt overrides. Reviewers use `--no-skills --no-mcp --tools read,bash`; explorers use `--no-skills --exclude-tools edit,write,subagents` so they stay read-only locally while retaining MCP tools (`direct`, `codemode`, `tool_search`); workers and testers keep both skills and MCP with `--exclude-tools subagents`. Bash remains available, so read-only behavior also depends on the role prompt, not a security sandbox. No subagent can spawn subagents, and compaction transcripts are skipped inside workers. Worker UI dialogs are cancelled automatically. If a startup dialog prevents Pi from reading RPC input, the worker stops with a diagnostic instead of hanging until the run deadline. Only the same canonical directory inherits the parent's approval. A parent's denial also applies to subdirectories. Otherwise Pi decides independently, so a nested project's own settings and trust decision are respected. At most six run at once; further runs queue in order. A worker retains its slot while a steer could still start another run. Once a message is queued locally, later `send` calls stay behind it rather than overtaking it through steering. Stopping during startup or an outstanding steer closes the process instead of waiting for a new run to start. A follow-up aborted before delivery is replaced with a cancellation notice if Pi would otherwise persist it during shutdown. Each run has a 30-minute deadline and a limit of 150 assistant turns. Five minutes before the deadline, or at the turn limit, a running worker is asked to finish and report; ten turns past the limit the run is ended. Wrapped-up processes are recycled on completion so any later continuation revives cleanly from its session file with an empty queue. A run about to end without a final text (tool calls only, or an answer cut off at the output limit) is asked once for its report by the worker-only extension, which also stops cache warming in idle workers.

A worker process is closed with an abort and stdin EOF, SIGTERM to its process group after 5 seconds, and SIGKILL after 5 more. The grace lets Pi finish pending writes such as a refreshed OAuth token. A run never starts in a new process while the previous process of the same session is still shutting down. After a natural exit, the parent accepts buffered results and prompt errors for up to 500 ms, then releases pipes still held by descendants. A steer acknowledged only after the parent ends its run at a deadline or turn limit is reported as failed, not as a new run.

**Delivery.** Completed reports from one `run` wait for the rest of that batch; failures do not wait on slower siblings. A `send` that starts another run forms its own batch. If a continuation finishes before an older batch, the same worker's pending reports are delivered together, oldest first. `wait` consumes reports so they aren't pushed again. Reports ready before the parent settles join Pi's `agent_before_settle` boundary and can continue that run. Later reports wake an idle parent, immediately when all workers finish or coalesced over 1.5 seconds while others are active. Blocking dialogs defer delivery. Reports received during unresolved input preparation can be recorded silently so a wake-up cannot take the user's turn. When Pi is still running settlement hooks, it defers a one-use wake command rather than the report itself. Delivery uses Pi's resolved command name and rechecks readiness on the next event-loop turn so deferred user input takes priority. Pi 1.10 reports idle during input hooks. The extension tests Pi's preflight guard using a nonexistent tree ID; this does not navigate. An unexpected response falls back to silent delivery. The report stays available to `wait`, the next turn or `/reload`. If the command has not run after 15 seconds, the report is recorded silently when idle; a late command cannot duplicate it. Neither the command nor the delivery ID enters model context. Recovery checks all persisted session entries for that ID, so `/tree` navigation does not duplicate a report on a different branch. `/subagents auto off` records reports without requesting another turn.

**Context.** Workers aim for 900 characters. The parent receives `[name: state]`, findings, errors (up to 250 characters), and compact edit and overlap information. Delivery is capped at **1,500 characters per report and 6,000 total**, including metadata, separators, truncation notices and `wait`'s pending summary. Truncated batches can share one report directory and show a prefix of an otherwise omitted long finding. Very wide deliveries use a compact directory listing. The complete final answer is saved to `~/.pi/agent/subagents/<parent-session>/<subagent-session>-<run>.md` when possible. Edit tracking covers successful `edit` and `write` calls, not shell commands. Timing and token counts stay in the UI; `pi.appendUsage()` records usage and cost outside model context, split by reported billing model, including in-run cache warming and model calls billed by worker tools. Tool usage does not increase assistant turn counts or the displayed context size. When a finished name is reused, an undelivered report is marked `(replaced)`; a cancellation is dropped instead.

Esc on the parent stops the subagents that the interrupted run started or messaged; earlier background subagents keep running. Stopped sessions remain, and `send` resumes them. After Esc, reports are recorded without starting a turn until your next prompt. `/reload` keeps subagents running and keeps the `/subagents auto` setting, which lasts for the Pi process. It also retains the existing manager instance; restart Pi to apply manager implementation changes to an already-running session. Quitting or switching sessions stops the workers. At most four inactive subagents (including those awaiting a continuation slot) keep their process for a fast `send`; the rest, and any process idle for 10 minutes, exit and are restarted from their session file on the next `send`. `/subagents` lists subagents with their cost (shown to you only, not to the model); `/subagents show <name>` displays a worker's latest report and file path; `/subagents stop [name|all]` stops them. Above the editor, a Tokyo Night widget lists active subagents one per line: role, name, short physical model name and effort (for example `GPT-6 Astra xhigh`, `Opus 5.5 high`), context usage bar and percentage (using the footer's green, yellow and red thresholds), and active tool or `compacting`. Narrow panes drop the model column.

Old sibling session directories under `~/.pi/agent/subagents/` are pruned best-effort when a new session initializes its manager (30 sessions, 7 days). Live managers hold PID markers until shutdown, including when all their workers are idle or released. Their directories are exempt from pruning. Session files can contain prompts and project data.

`test/subagents-integration.test.mjs` runs real Pi processes against a local mock model with isolated configuration. It checks worker isolation, project trust, batched and in-run delivery, command collisions, slow settlement in both prompt arrival orders, preflight cancellation, early crashes and session revival during pruning without external requests. `test/live/subagents-smoke.mjs` exercises run, follow-up, steering and stopping against the installed Pi. `test/live/run-tasks.mjs` runs a JSON task list with the same manager outside a Pi session. Unit tests cover schema validation, runner startup, limits (deadline, turns, idle processes, wrap-up recycling), one-shot modes, the worker-only extension, parallel send serialization, overlap tracking, UI prompt gating, delivery recovery, and session pruning.

## Schedule

`/schedule` runs prompts later or on a schedule. It registers only the command: no tool, prompt snippet or system-prompt text, so it costs no context until a job fires.

```
/schedule in 20m check CI on this branch                 # session job
/schedule every 5m for the next hour check CI            # 12 slots, including the last at +1h
/schedule bg daily 9:00 summarize yesterday's commits    # background job, cwd = current directory
/schedule bg --timeout 10m --tools read,grep --no-catchup weekdays 18:00 ...
/schedule                                                # selector: run now, pause/resume, delete, show runs, open last run session
/schedule list | run|rm|pause|resume|log <id> | doctor
```

Timing is local time and comes first; everything after it is the prompt. The grammar reads common phrasings directly:

- one-shot: `in 20m`, `in 20 minutes`, `in an hour`, `in 1 hour 30 minutes`, `at 5pm`, `5 am`, `noon`, `today 6pm`, `tomorrow at 9:30pm`, `friday 3pm` (the next Friday), `next sunday 9am`, `on 2026-12-01 10:00`
- recurring: `everyday 5 am`, `every day at 5am`, `5am every day`, `weekdays 9:00`, `every weekday at 9am`, `weekends 11am`, `mondays 9am`, `every monday at 10:30`, `every 2 hours` (minimum 1m), `every hour`, `hourly`, `cron "*/15 9-17 * * 1-5"` (5 fields)

Add `for 2 hours`, `for the next hour` or `for the next 3 days` immediately after a recurring timing to limit it. The limit is elapsed time from the proposed start of the schedule (one day is 24 hours), not from its first run. A slot exactly at the cutoff is included; a duration with no eligible slot is rejected. Recurring jobs without an end date always require interactive confirmation. Catch-up follows the same local-clock rules as normal runs across daylight-saving changes.

A bare hour is ambiguous and not read by the grammar (`at 9` could be 9am or 9pm). Anything else (`on the first of every month at 9 …`, `at 5pm every other day …`, `mondays and thursdays at 9am …`, `tomorrow morning …`) goes to the current model in one separate request with low reasoning, outside the conversation: nothing is added to the session or its context. The model returns only the timing, in the grammar's canonical forms, plus the exact timing words it read; the grammar validates the timing, and the prompt is your own text minus those words, so the model cannot reword or extend the task. A confirmation dialog shows the schedule, its next runs with weekday names, and the prompt before anything is saved. Without a UI, unknown timing is an error. A parse that leaves timing words at the start of the prompt (`daily 9am except weekends`, `at 5pm next week`, `at 17:00 UTC`) is treated as unknown, so the grammar never silently drops part of a timing. The "Scheduled" notice repeats the prompt so a misread is visible. A confirmed proposal keeps the time shown in the dialog; if the first slot passes before confirmation, schedule again. Prompts can use prompt templates and skills, not registered extension commands.

**Session jobs** belong to the Pi window and session that created them. A 15-second timer sends the prompt into the conversation as a user message, only while Pi is idle; a job that came due while busy or asleep fires once, then moves to its next slot (no catch-up). Jobs are saved as a custom session entry (never sent to the model), so they survive `/reload` and come back when the session is resumed; one-shots more than five minutes overdue when the session comes back are dropped with a notice. Pi writes a session file only after its first message, so a job scheduled in a fresh window is lost if Pi closes before then (the notice says so). Snapshots identify the owning session and file. A new session, a fork (including CLI `--fork`) or a clone does not inherit them.

Automatic runs wait for an idle window with no blocking dialog or pending messages. Manual session runs ask you to retry if the window is busy. A job stays marked `dispatching` until Pi emits the matching user message after expansion. Acceptance means the prompt entered the conversation, not that the model finished successfully. If delivery fails or cannot be verified after a minute or a restart, the job is held instead of replayed automatically. Check `/schedule list` and the transcript before using `/schedule run <id>` to retry or `/schedule rm <id>` to discard it.

**Background jobs** live in `~/.pi/agent/schedule/jobs.json` and run even when Pi is closed. Updates and run claims are serialized across processes using a local SQLite lock; the jobs themselves remain JSON. Malformed job stores are rejected rather than overwritten. Each store has its own LaunchAgent (default `~/Library/LaunchAgents/dev.ventris.pi-schedule.plist`, other profiles use a suffix derived from the canonical store path). It starts `extensions/schedule/dispatch.ts` under plain node every 60 seconds and at login. Options go right after `bg`, before the timing (`--tools read`, `--tools=read`); an option after the timing is an error rather than prompt text. A due job runs as `pi -p --session-id <uuid> --name "schedule <id>: …"` in the job's directory, with the model and thinking level that were active when it was created, and is saved as a normal session in that directory's `/resume` list. When it finishes, a macOS notification shows the status and the start of the answer; `/schedule log <id>` lists recent runs with their `pi --session` commands. Runs time out after 30 minutes by default (whole process group). A run that would overlap the previous one is skipped and recorded, not queued. A failed launch leaves the slot eligible for retry; once Pi starts, an interruption is recorded rather than automatically replayed. An empty answer or nonzero exit is reported as an error. If the Mac was off or asleep, only the latest missed slot of a recurring job runs once (within 7 days); a one-shot catches up only within an hour, otherwise it is recorded as missed. `--no-catchup` turns catch-up off. Resuming a paused recurring job does not catch up the slots it skipped; a resumed one-shot keeps its time.

The LaunchAgent is installed with the first background job. Once none remain, it is removed by the next `/schedule` change, interactive Pi start or `/schedule doctor`. It pins absolute paths to the node and Pi CLI the creating Pi runs under, plus `HOME`, `USER`, `LOGNAME`, `SHELL`, `TMPDIR`, `LANG`, `PATH` and `PI_CODING_AGENT_DIR`. API keys, proxy settings and other environment variables are not copied, so background runs authenticate through `~/.pi/agent/auth.json` (`/login`); `/schedule bg` warns when the current provider's key comes from an environment variable. Each interactive Pi start re-installs a missing or broken agent (for example after an nvm upgrade removed the pinned node). `/schedule doctor` shows the launchd state and the end of `logs/dispatch.log` (ticks and run outcomes), and repairs the agent. Background runs are unattended: they use the normal tool set unless `--tools` restricts it, and load project extensions and skills only in trusted directories (saved with `/trust`, or all of them with `defaultProjectTrust: "always"`). macOS lists the agent under System Settings > Login Items; switching it off there stops background jobs.

macOS setup notes: launchd does not wake a sleeping Mac, so a job due while it sleeps runs at wake (catch-up above). To run on time, keep the Mac awake on power: System Settings > Battery > Options > "Prevent automatic sleeping on power adapter when the display is off", or `sudo pmset -c sleep 0`. A closed lid without an external display still sleeps. Each run holds `caffeinate -i` until it ends, so idle sleep cannot cut it off. Notifications come from Script Editor (`osascript`), so allow it in System Settings > Notifications if none appear. Jobs in `~/Documents`, `~/Desktop` or `~/Downloads` may fail with "Operation not permitted" until the pinned node binary is granted access under Privacy & Security > Files and Folders (or Full Disk Access).

## Local development

The active `pi` executable on `PATH` is the development-runtime source of truth. `npm test` and `npm run typecheck` first run the runtime synchronizer, which skips this project's `node_modules/.bin`, reads the exact `pi-ai`, `pi-coding-agent`, `pi-tui`, and TypeBox versions bundled with the active Pi installation and synchronizes the exact local development dependencies and lockfile. Without an external Pi executable, validation uses the committed local pins without network access. Published compatibility remains expressed through `"*"` peer ranges. After upgrading Pi, the next local validation updates `package.json` and `package-lock.json`; review and commit those generated changes. Set `PI_RUNTIME_BIN` to an explicit Pi executable when testing a non-default installation.

The default test command preloads `test/fixtures/isolated-agent.mjs` to give each test process a temporary, offline Pi profile with LaunchAgent management disabled. For a focused run without dependency synchronization, use `node --experimental-strip-types --import ./test/fixtures/isolated-agent.mjs --test test/subagents-extension.test.mjs`. The separate `test/live/` scripts are not part of this suite.

Install this checkout globally by path. Pi does not install dependencies for local packages, so run `npm install` first (the schedule extension needs `cron-parser`):

```bash
npm install
pi install "$PWD"
```

Pi references the checkout directly. After changing a resource, including this package's theme, run `/reload` in an active Pi session. Only active user themes at `<agent-dir>/themes/<name>.json` hot-reload; package themes require `/reload`.

Select **tokyo-night** from `/settings` if it is not already active.

To remove the local package:

```bash
pi remove "$PWD"
```

## Install from Git

After publishing the repository, install it using its Git URL:

```bash
pi install git:github.com/OWNER/pi-setup
```

Review extensions and skills before installing packages from any untrusted source.
