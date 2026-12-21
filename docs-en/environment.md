# Environment Variables

The variables that most determine behaviour (the rest are referenced below):

- **Autonomy limits on your own machine:** `MINICODE_SANDBOX` + `MINICODE_SANDBOX_STRICT=1` (deny bash when isolation is absent) + `MINICODE_BUDGET_STRICT=1` (unknown cost = over budget).
- **Privacy/minimal footprint:** `MINICODE_TELEMETRY=0` (no traces), `MINICODE_AUTO_MEMORY=0` (no automatic memory saving).
- **CI/automation:** `CI=1` -> auto-update is fail-closed (no install, no updater spawn); see v0.41.
- **Unfamiliar repo:** do NOT set `MINICODE_ALLOW_LOCAL_CONFIG=1` unless the workspace is yours.
- **Legacy consoles/accessibility:** `MINICODE_ASCII=1`, `MINICODE_A11Y=1`, `MINICODE_BELL=0`, `NO_COLOR`.

## Runtime & limits

| Variable | Function |
|---|---|
| `MINICODE_TIMEOUT_MS` | Default timeout (ms) when `--timeout` is not set; `0` = Infinity. This is the **total** budget for one prompt (default 1 hour for interactive sessions) |
| `MINICODE_WALL_TIMEOUT_MS` | Optional hard wall-clock ceiling (`--wall-timeout`, ms) alongside the inactivity watchdog |
| `MINICODE_DEBUG` | `1` -> print the full stack trace when the process fails fatally (default: one line with the cause only) |
| `NO_UPDATE_CHECK` | `1` -> skip the update check at startup (honoured since v0.41) |
| `MINICODE_AUTO_UPDATE` | `0`/`false`/`off` -> disable the automatic update check and install; any other value = enabled |
| `CI` | `1` -> treat as CI: auto-update is fail-closed (no install, no updater spawn) — see v0.41 |
| `MINICODE_AUTO_UPDATE_DONE` | Internal guard: set to `1` on the restart process produced by `/update` so it does not trigger another check/install (loop). Do not set manually |
| `MINICODE_PERMISSION` | `allowlist` -> enables the legacy bash allowlist policy (`restrictBash`); not an approval mode (PermissionMode stays ASK/AUTO) |
| `MINICODE_TOOL_SCOPE` | `explore` -> read-only subset of 17 tools (same as `--tool-scope explore`) |
| `MINICODE_WORK_MODE` | `DISCUSS` \| `BUILD` -> operating mode (same as `--work-mode`; default `DISCUSS`; legacy `PLAN` normalises to `DISCUSS`; `BUILD` maps to internal `EXECUTE`; flag wins over env) |
| `MINICODE_HOOKS` | `1` -> run `pre/post-run` hooks from `~/.minicode/hooks/*.js` & `.minicode/hooks/*.js` (context in the `MINICODE_HOOK_CTX` env; hook env is sanitised without secrets; skipped when the session is cancelled). Since I6 it also runs **per-tool** hooks `tool-pre-<tool>.js`/`tool-post-<tool>.js` or `-all` (JSON payload on stdin: `tool_name`/`tool_input`/`result`; exit 2 = block for pre, append reason for post; 10 s timeout; WorkMode `EXECUTE` only) |
| `MINICODE_HOOKS_FAIL_CLOSED` | `1`/`true`/`yes` -> a timeout or failed-start of a `tool-pre` hook blocks **that tool call only** (the reason is returned to the model; the turn continues and the model can use another approach). Default: fail-open + notice `[hooks] ... timeout (fail-open, non-blocking)` |
| `MINICODE_SESSION_TTL_DAYS` | Session TTL (default 30; `0` = forever) |
| `MINICODE_REWIND_DRAFT` | Internal `/undo` handoff: `1` -> the TUI loads the target prompt from the rewind record into the branch composer |
| `MINICODE_REWIND_NOTICE` | Internal `/undo`/`/redo` handoff: base64 notice shown once in the child session transcript |
| `MINICODE_SKIP_ACTIVE_REWIND` | Internal: `1` -> skip automatic redirect to an active rewind branch at session startup (cleared after reading) |
| `MINICODE_SUB_AGENT_TIMEOUT_MS` | Default per-delegation sub-agent timeout (ms, finite >0; default 3600000 / 1 hour). Overridable per delegation with `timeoutMs` on `delegate_task` |
| `MINICODE_SUB_AGENT_POOL_SIZE` | Number of parallel sub-agent execution slots (1..16, default 5). Raise it when you routinely fan out more than 5 agents at once |
| `MINICODE_SUBAGENT_LLM_TITLE` | `1` -> enable parallel lightweight LLM title generation for unnamed `delegate_task` sub-agents; off by default (uses deterministic label derived from `prompt`) |
| `MINICODE_REWIND_LOCK_MAX_AGE_MS` | Maximum age of the rewind `operation.lock` before it is treated as stale (default 600000 ms / 10 minutes). Operators may extend it when rewind is often interrupted on a slow machine |
| `MINICODE_BOOT_ID` | Machine boot marker for cross-restart rewind-lock validation. When unset it is derived from `hostname` + `Date.now() - os.uptime()`; set it explicitly for determinism when the NTP clock shifts |
| `MINICODE_HOME` | Override the home for local/global DBs (sessions + vector); default `~` |
| `MINICODE_TOKENIZERS` | `0`/`off` -> disable on-demand precise tokenizer downloads from HuggingFace (fall back to the density estimator). Default: enabled for open models (deepseek/qwen/mistral/gemma/phi); vocabularies are cached in `~/.minicode/tokenizers/` and not re-downloaded |
| `MINICODE_TELEMETRY` | `0`/`false`/`off` -> disable writing traces.jsonl |
| `MINICODE_VERIFY_CMD` | Custom verify command (replaces `detectVerifyCommand`) |
| `MINICODE_ACE_ENABLED` | `0`/`false`/`off`/`no` -> disable the ACE-Lite consequence engine (instant rollback to the pure baseline, no self-heal loop). Default `true`. Hard safety/tamper guard & permission policy STAY active — this switch only disables consequence evaluation, not security boundaries |
| `MINICODE_BASH_ALLOWLIST` | Custom bash allowlist (comma-separated). Replaces the **entire** built-in narrow list - the built-in additions (e.g. `tree`/`du`/`df`/`date`/`uname`) are not used when this env is set; include the patterns yourself. Takes precedence over `bashAllowlist` in config |
| `MINICODE_IMAGE_AUTORESIZE` | `0` - disable automatic `read_image` downscaling (oversized images are rejected; default uses `Bun.Image`) |
| `MINICODE_GATE_DENIAL_WINDOW` | Tool-result window for repeated gate-denial detection (default 20; `0` disables detection) |
| `MINICODE_VISION_DISABLE` | `1` - treat the model as image-blind: `read_image({binary:true})` falls back to a text data URL and MCP images stay text |
| `MINICODE_VISION_MAX_BYTES` | Byte cap for binary images sent to the provider (default 1048576). Larger images are rejected/auto-resized |
| `MINICODE_VISION_MAX_SIDE` | Image side cap in px for the patch guard (default 8000) |
| `MINICODE_VISION_MAX_PATCHES` | 32px patch cap (OpenAI; default 30000, Anthropic unlimited). Useful for a gateway that rejects earlier |
| `MINICODE_BLOB_MAX_BYTES_PER_SESSION` | Per-session image sidecar byte quota (default 33554432 / 32 MB; `0` disables). New images over quota become descriptors; existing images are neither deleted nor rewritten |
| `MINICODE_EARLY_MICROCOMPACT` | Token threshold (>= 64000) to trim old tool results **before** window pressure. Off by default; trims tool contents only, not full compaction, and emits no transcript notice |
| `MINICODE_LOOP_GUARD_OFF` | `1` - skip the LOOP_GUARD pre-check for legitimate repeated polling. Other guards (permission, verification) stay active |

## Auto-update (v0.41)

A failed install now reports the **step and redacted reason** instead of a
generic message. Redaction strips ANSI sequences, tokens/credentials, and URLs
carrying credentials, then truncates to **one line of at most 300 characters**.
The **redaction boundary is only those three categories plus the length/line
limit** — this is not a general secret scrubber; the diagnostic is for humans,
not for feeding back into a prompt/model.

Honoured opt-outs: `NO_UPDATE_CHECK=1`, `MINICODE_AUTO_UPDATE=0|false|off`, and
`CI=1`. The internal guard `MINICODE_AUTO_UPDATE_DONE=1` marks the restart
process produced by an update so it does not trigger another check/install (loop).

Manual instruction: see [manual installation](getting-started.md).

The runner invokes `bun` directly without a shell and with a 60-second timeout
(`bun update -g minicode-ai --latest --ignore-scripts`, falling back to
`bun add -g minicode-ai@latest --ignore-scripts` if not yet in global `bun.lock`);
`npm` is never invoked. The `/update` slash command exists only in the interactive
TUI; non-TTY/one-shot/ACP answer "not available" without spawning any updater.

## Language, diagnostics & keys

| Variable | Function |
|---|---|
| `MINICODE_LANG` | `en`/`id` -> UI language (full precedence in the terminal contract, i18n section: `/lang` > this env > state.json > OS locale > en) |
| `MINICODE_DEBUG_BUS` | `1` -> print one event-bus diagnostic line per turn to stderr (`src/ui/runtime/bus-debug.ts`; diagnostics only, not behaviour) |
| `MINICODE_DEBUG_STARTUP` | `1` -> print the duration of each session setup stage to stderr (diagnosing slow startup; diagnostics only, not behaviour) |
| `MINICODE_DEBUG_PERF` | `1` -> enable lightweight timers on compute/persistence paths (`src/lib/perf-debug.ts`): count/p50/p95 via `perfReport()`, diagnostics only; no change to compaction or durability |
| `MINICODE_DESKTOP_METRICS` | `1`/`true` -> record Desktop metrics (`boot_ms`, `peek_ms` with breakdown, `spawn_reason`, `phase_transition`) as JSONL in `<MINICODE_HOME|~>/.minicode/desktop-metrics.jsonl`; off by default, diagnostics only, does not change the boot path |
| `MINICODE_MINIMIZE_ANSWER` | `1` -> minimize the model answer section (default: not minimized). Only effective on a TTY and when not `--verbose` |
| `MINICODE_KEYSTORE_DISABLE` | `1` -> disable the OS keystore entirely (falls back to file storage; for CI/headless without a keychain/DPAPI) |
| `MINICODE_KEYSTORE_FORCE_DPAPI` | `1`/`true` -> force the DPAPI/Windows path even on non-Windows (portability testing only; not a production setting) |
| `MINICODE_MINIMIZE_TOOL` | The tool section is minimized by default in the TUI (equivalent to `1`); set to any value other than `1` (e.g. `0`) -> show it fully |

> **v0.35 note — tool activity labels:** `MINICODE_LANG`/`/lang` controls the UI
> language and narration/model answers, but **not** the `› …` activity label.
> For that label alone the **OS locale** (`Intl`, id/en) wins on every surface —
> TUI, one-shot/`exec`, and ACP via `src/ui/assistant/simple.ts` — so tool
> vocabulary stays consistent across surfaces. There is no env var to override
> this; see the v0.35 entry in [docs/TERMINAL_CONTRACT.md](../docs/TERMINAL_CONTRACT.md).

## Sandbox

| Variable | Function |
|---|---|
| `MINICODE_SANDBOX` | `docker` \| `os` (aliases `bwrap`/`seatbelt`) \| `none` |
| `MINICODE_SANDBOX_STRICT` | `1` -> never fall back to the host (redundant with the fail-closed default for an explicit request, still honoured) |
| `MINICODE_SANDBOX_ALLOW_FALLBACK` | `1` -> the only deliberate host-fallback path when the backend is unavailable |
| `MINICODE_SANDBOX_IMAGE` | Docker image (default `node:22-alpine` — node only; python needs its own image) |
| `MINICODE_SANDBOX_MEMORY` | Memory cap (default `512m`) |
| `MINICODE_GREP_ENGINE` | `js` -> force the internal walker, do not use ripgrep |

## Providers & memory

| Variable | Function |
|---|---|
| `MINICODE_PROVIDER_ORDER` | Order agnostic providers without editing config: `openai,anthropic,deepseek` |
| `MINICODE_EMBED_MODEL` | Embedding model for memory/vector (default `text-embedding-3-small`) |
| `MINICODE_COMPACT_KEEP_TURNS` | Override the compaction keepRecentTurns (integer >= 1; invalid -> kernel default + warning) |
| `MINICODE_MICROCOMPACT` | `0` -> disable trimming the content of old tool results (the cheapest layer before full compaction). Enabled by default; disable when a session needs every tool output verbatim |
| `MINICODE_PROMPT_CACHE` | `0` -> disable prompt caching (Anthropic `cache_control: ephemeral`). Enabled by default; a runtime kill-switch for gateways that reject the cache header or for hit-rate diagnostics (pairs with the cache metrics in the session summary/`/status`) |
| `MINICODE_CONTEXT_PROBE` | `0` -> disable adaptive context-window escalation (a reactive probe after a verified overflow). Enabled by default; the probe is also budget-limited per model/per process regardless of this value |
| `MINICODE_MEMORY_SCOPE` | Memory read scope: `cwd` (default) \| `global` \| `all` (merged, no silent shadowing) |
| `MINICODE_AUTO_MEMORY` | `0` -> disable automatically saving summaries/snippets to memory (opt-out) |
| `MINICODE_READ_VOLUME_GUARD` | `1` -> enable a once-per-turn warning when read volume (tool result chars) crosses a threshold — a marker for "read a lot without compaction" (working-memory degradation risk, not the token window); off by default |
| `MINICODE_REPOMAP` | `regex` -> force the regex repo-map (skip LSP) |
| `TAVILY_API_KEY` | API key for Tavily web_search (falls back to keyless Firecrawl/Mwmbl/Marginalia when empty) |
| `BRAVE_API_KEY` | Brave Search API key (second fallback after Tavily) |
| `MINICODE_ALLOW_DDG` | `1` -> enable the DDG HTML fallback. Off by default because DuckDuckGo is blocked in Indonesia |
| `MINICODE_ALLOW_FIRECRAWL_KEYLESS` | `1` -> enable the keyless Firecrawl fallback (opt-in; off by default because it frequently returns 403/429 for datacenter/VPN IPs) |

## Budget & config

| Variable | Function |
|---|---|
| `MINICODE_BUDGET_STRICT` | `1` -> explicit fail-closed assertion (unknown cost + usage = over; now also the `--budget` default) |
| `MINICODE_MAX_TURNS` | Hard cap on the maximum number of turns per session (including carry-forward across `--resume`; integer >= 1) |
| `MINICODE_AUTO_CONTINUE` | `1` -> on `exec`, when a turn ends with `max_steps_exceeded`, continue the turn in the same session (partial progress is already durable) instead of failing; bounded by `--max-turns` (default 3) |
| `MINICODE_ALLOW_LOCAL_CONFIG` | `1` -> trust the workspace local config (default: ignored) |
| `MINICODE_SKILLS_AUTOFETCH` | `0` \| `off` -> disable on-demand auto-install of pinned external skills when invoked via the `skill` tool/delegation (default: enabled) |

## Context & performance guardrails

Summary of the capabilities that ALREADY exist to keep turn cost and latency under control (2026-12-10 performance audit):

- **85% context soft warning** — once per turn when window utilisation crosses 85% (kernel `context-window` event). A nudge to `/compact`, trim tool output, or switch to a larger-window model BEFORE the next turn gets expensive.
- **Reactive window escalation** — `max_tokens:1` probe only after a verified overflow; ladder 128K→2M one step per occurrence, budget-limited per model/per process. Disable: `MINICODE_CONTEXT_PROBE=0`.
- **Microcompact** — trims old tool results (measured -80%…-95% tokens on long sessions) before full compaction; `MINICODE_MICROCOMPACT=0` to disable.
- **Measurable economy** — per-turn usage (tokens + cost) persists in the session's `turns` table; bench trends archive append-only in `bench/history.jsonl`; `MINICODE_DEBUG_PERF=1` prints p50/p95 for compute/persistence paths when the CLI exits.
- **Daemon idle** — auto-spawned daemons (CLI/Desktop) are reaped after 20 s idle (saves ~90 MB resident; cost: a cold restart next use). Manual `minicode daemon` lasts 30 min. Tune: `MINICODE_DAEMON_IDLE_MS` or `--idle-timeout-ms` (`0` = disabled).
- **Repo-map** — disk cache `~/.minicode/repomap-compact-*.json` (content signature, 30-min TTL) + in-process memo + **per-file extraction cache** (`repomap-extract-*.json`, keyed mtime+size): delta rebuilds only process changed files — measured 7.7× faster on 1000+ file repos (158 ms vs 1218 ms); hot path <180 ms.
- **Per-turn cost guard (opt-in)** — `MINICODE_TURN_COST_WARN_USD=<usd>` → once per turn, warn when the turn's cost delta crosses the threshold (models without pricing stay silent). Default OFF.
- **Test-scale knobs** — `MINICODE_RECOVERY_BUDGET_MS` / `MINICODE_RECOVERY_MAX_DELAY_MS` override the recovery profile's budget/max-delay for tests (default = network profile; production never sets them). Without these, a real retry-429 test waits ~23 s.
- **Memory floor** — expect ±80–110 MB RSS per session process (Bun runtime ±45 MB + module graph ±28 MB + session ±8 MB — profiled 2026-12-10). GC reclaims when idle (measured −7 MB over 3 s); the daemon reaper frees per-project memory after idle.

## Terminal & accessibility

| Variable | Function |
|---|---|
| `MINICODE_ASCII` | `1` -> force ASCII glyphs (`[OK]`, `>`, `.`) for consoles without UTF-8 |
| `MINICODE_BOX` | popup box corner style: default **rounded** (`+`-style curves); `square` -> sharp; `ascii` -> `+-|` (same as `MINICODE_ASCII=1`). For terminals that render rounded glyphs badly |
| `MINICODE_SCRIM` | `none` -> disable `faint` text dimming on the popup backdrop (no gray background fill is used) |
| `MINICODE_COMPACT` | `1` -> compact tool calls, `0` -> expanded. Default: compact in the TUI, expanded in one-shot/exec |
| `MINICODE_JUSTIFY` | `1` -> enable justified model text output. Default: off (opt-in) — justification injects spaces that change the original text when copied/piped |
| `MINICODE_DROPDOWN` | `0` -> disable the dropdown, use inline hints (legacy consoles). When active, the dropdown is drawn as an **overlay inside the same `paint()` frame**, not a separate `paintRegion()`, and does not reduce `viewH` — chat and composer content width uses symmetrical frame margins (`chatCols - 6`) with the progressive `composerWidth()` cap |
| `MINICODE_MOUSE_SELECTION` | `0`/`false`/`off`/`no` -> disable TUI mouse tracking; default `1` for drag selection + wheel |
| `MINICODE_MOTION` | `0` -> disable status animation (the pulse spark while a turn runs becomes a static glyph) — accessibility/screen recording/slow SSH |
| `MINICODE_BELL` | `0` -> disable the `\x07` bell on approval (accessibility) |
| `MINICODE_STATUSLINE` | `rich` -> the turn status line also shows cumulative tokens + session cost (thrifty by default) |
| `MINICODE_A11Y` | `1` -> approval plus picker/form/model/provider context for screen readers (plain lines without ANSI) |
| `MINICODE_SHOW_THINKING` | model reasoning is **hidden by default**; `1` -> show the `+ thinking` marker in the chat (same as `/view thinking` or `--verbose`), `0` -> force hidden. There is no `Ctrl+T` binding; the full reasoning stays in the journal |
| `MINICODE_MINIMIZE_ACTIVITY` | ON by default in the TUI; `0` -> transparent (one line per tool). Folds per-turn tool activity into one summary in the chat — this fold toggle still applies in v0.34. Tool/`✦`/finding lines themselves returned to the chat (v0.33 routed them to a Live panel + `Ctrl+O`, now revoked), not to `/view expand` |
| `MINICODE_ACTIVITY_PANEL` | Activity panel/fold: ON by default in the TUI, `0` disables it. The right sidebar has been removed entirely since v0.34; the variable now only gates the activity fold, not a sidebar |
| `MINICODE_AUTORESUME_BG` | `0` -> disable TUI turn auto-resume when a background job finishes (enabled by default; once per job, only when no turn is running) |
| `MINICODE_TURN_AUTO_RESUME` | `0` -> disable automatic turn resume after a **transient** provider failure (`server`/`network`; enabled by default). Provider retry and turn resume share **one recovery budget** (`src/policy/recovery-budget.ts`) controlled by the active network profile (`standard`: 45 s / 6 attempts; `resilient`: 90 s / 8 attempts). Terminal failures are not recovered: permanent 429/402 quota errors, `auth`, `invalid_request`, `context_length_exceeded`, `budget_exceeded`, `max_steps_exceeded`, and user abort |
| `MINICODE_NETWORK_PROFILE` | `standard` \| `resilient` \| `patient` -> network & provider recovery profile (overrides `networkProfile` in `config.json`; default `resilient`). Controls retry attempts, stall retry cap, transient `429` retries, and interactive outage cooldown windows (`resilient`: up to 30 m in REPL; `patient`: up to 4 h; `standard`: fail fast with no Tier-2 cooldown) |
| `MINICORE_THINKING` | `off` -> send `enable_thinking:false` to OpenAI-compat (DeepSeek). The old `MINICODE_THINKING` alias is still honoured |
| `MINICORE_REASONING_HISTORY` | `current-turn` (default) \| `all` \| `none` -> how far assistant `reasoning_content` is echoed back into OpenAI-compat history. Default is the active tool-loop turn only; `all` for providers that require full-history echo; `none` for never. The `MINICODE_REASONING_HISTORY` alias is also honoured |
| `MINICODE_SHADOW_GIT_TIMEOUT_MS` | Timeout (ms) for shadow-git checkpoint operations (default 60000; safe range 5000-300000; invalid values fall back to the default). Raise it for very large Windows repos whose `git add -A` is slow |
| `MINICODE_STARTUP_PROGRESS` | `0` -> disable the startup progress line (ACTIVE by default). Without a logo: one `start NN%` line overwritten with `\r`, using real figures from the 9 phases of `createCliSession`; `update NN%` for auto-update. Closes with `start 100%` once the session is ready |
| `MINICODE_SESSION_SUMMARY` | `0` -> disable the closing session block (ACTIVE by default). Written to the scrollback AFTER the alt-screen closes: the `minicode` wordmark + `Session : minicode<DDMMYYYYHHMMSS>` + turn/tool/file/other counts + tokens/cost/duration + version, with the model, mode, per-category tool breakdown, agent count, and token in/out. Unavailable data is reported honestly (`0` / `$—`); the transcript stays intact |
| `MINICODE_COLOR` | `0` -> force monochrome (identical to `NO_COLOR`); any other value or absent -> colour on by default on a TTY (v7.29+). `TERM=dumb` / non-TTY stay monochrome for determinism |
| `NO_COLOR` | Any value other than `0` -> disable all colour |

## API key fallback

| Variable | Function |
|---|---|
| `AGENT_API_KEY`, `AGENT_BASE_URL`, `AGENT_MODEL` | Generic OpenAI-compat fallback (used by the provider layer, memory, tasks) |
| `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `DEEPSEEK_API_KEY` | API key fallbacks (no longer hijacks session compaction unless `MINICODE_COMPACTION_USE_DEEPSEEK=1`) |
| `DEEPSEEK_BASE_URL` | DeepSeek base URL (default `https://api.deepseek.com/v1`, for opt-in compaction / vector) |
| `MINICODE_COMPACTION_API_KEY`, `MINICODE_COMPACTION_BASE_URL`, `MINICODE_COMPACTION_MODEL`, `MINICODE_COMPACTION_USE_DEEPSEEK` | Opt-in model/endpoint override for LLM compaction (`=1` re-enables `DEEPSEEK_API_KEY` for compaction) |
| `ANTHROPIC_MODEL` | Anthropic model when not set explicitly |

## Next

- [CLI](cli.md) — the `--` flag equivalents.
- [Config](config.md) — config file + data locations.
- [Security](security.md) — subprocess env scrubbing.