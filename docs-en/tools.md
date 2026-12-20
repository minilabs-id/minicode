# Tools

The complete MiniCode tool reference: filesystem, search, exec, git, web, memory, plan, agents, MCP, LSP.

Choose these tools when: **file** for precise reads/writes (not `cat` via bash); **search** to find code (not `grep` via bash); **bash** for commands that genuinely need a shell; **git tool** for status/diff/log/commit (not raw `git` — read operations are neutralised and commit refuses custom repo filters); **web** for public sources; **memory** for cross-session facts (not prompt stuffing); **delegate** for parallel investigation whose results the parent verifies.

The authoritative list at any time:

```bash
bun scripts/list-tools.ts        # add --json for the array form
```

The file tools' `cwd` **must** come from `ToolContext.cwd`, never `process.cwd()` (the `cwd?: string` seam in the kernel + `resolve(sessionRoot, raw)` + a per-cwd file lock).

## Filesystem

| Tool | Function | Notes |
|---|---|---|
| `read_file` | Read text + line numbers, `offset/limit` chunks | The footer gives the next offset. >2 MB requires `offset/limit` rather than a silent truncation. Realpath jail + secret scrub. Output `12: const x = 1` so `edit` references are accurate |
| `write_file` | Create/overwrite, auto-create parents | Atomic tmp->rename + mkdir. Automatic LSP diagnostics when a server is configured |
| `edit` | Replace a string (must match exactly once) | Unique + atomic, fuzzy CRLF/whitespace + deterministic hashline (`src/tools/hashline.ts`) |
| `apply_patch` | Multi-hunk Aider-style SEARCH/REPLACE blocks | Many patches in one call |
| `move_file` | Atomic move/rename | An existing destination is first backed up to trash (the path is recorded). Jailed in the permission layer too; runs pre-mutation `[dep-graph] warning:`, LSP `didClose`, and graph cache invalidation |
| `delete_file` | Soft-delete into `.minicode/.trash/` | Undo via `move_file`. Capped at the newest 100, gitignored. Shared helper `src/lib/trash.ts`; runs pre-mutation `[dep-graph] warning:`, LSP `didClose`, and graph cache invalidation |
| `read_image` | Image -> model context | Full base64 + reports `(bytes mime, tokens)` via `estimateImageTokens`. Oversized images are auto-downscaled (`Bun.Image`) to fit the kernel truncation budget (`toolResultMaxTokens` 4096x4-200 ~ 16 KB) so they are not corrupted mid-truncation; `binary:true` sends raw bytes to vision providers (max 1 MB / 8000 px side / 30k patches — capability-driven, overridable via `MINICODE_VISION_*`; bytes are persisted as a local sidecar, re-call only if the blob is missing/corrupt). If the provider is image-blind (`MINICODE_VISION_DISABLE=1`), `binary:true` falls back to a text data URL. Opening checks the canonical target, a boundary re-check, `dev+ino` handle identity, and hardlinks (`safeOpenRead`). A 2 MB file-size guard applies |

Paging examples:

```
read_file({ path: "src/big.ts" })
read_file({ path: "src/big.ts", offset: 2001 })
read_file({ path: "src/big.ts", offset: 500, limit: 50 })
```

## Search

| Tool | Function | Notes |
|---|---|---|
| `glob` | Find `**/*.ts` patterns | Supports `{a,b}`, cwd jail |
| `grep` | Cross-file regex | `rg --vimgrep --no-follow` when on PATH, otherwise an internal walker fallback. Both use the same jail + secret scrub and produce identical results. `MINICODE_GREP_ENGINE=js` forces the fallback. If `rg` fails (different regex flavour), it falls back automatically with a warning |
| `dep_graph` | Module dependency graph, hubs, BFS impact, cycles | Hybrid static graph (TS/JS `Bun.Transpiler` + type/re-export pass + polyglot); optional `action` (`summary\|file\|impact\|cycles`), `path`, `depth`, `includeTests`, `cwd`; workspace-jailed |

## Exec

| Tool | Function | Notes |
|---|---|---|
| `bash` | Shell (default timeout 30 s in restricted mode; 30 min under ASK/AUTO full access, 4 h cap) SIGTERM->SIGKILL | Without `MINICODE_SANDBOX` it runs on the HOST (network not isolated, audited in step-traces). A platform-aware tokenizer (`src/policy/shell-tokenize.ts`: POSIX quotes/backslash, Windows caret, literal single quotes) splits arguments before a **mutating-verb denylist** runs ahead of the allowlist. cwd jail (= execution cwd, not process.cwd), credential env stripped (`sanitizeSpawnEnv`), streaming progress, `background:true` + `bash_output`/`bash_kill`, optional docker/os sandbox. An explicit sandbox request without a backend is REJECTED (fail-closed); host fallback only via `MINICODE_SANDBOX_ALLOW_FALLBACK=1`. `background:true` is rejected while `--sandbox` is active and inside sub-agents |
| `bash_output` | NEW output since the last read | + exit status |
| `bash_kill` | Stop the job | SIGTERM then SIGKILL; tree-kill (`taskkill /T /F` on Windows, process group on POSIX) |
| `code_run` | Python/node snippet without a shell | Spawns argv directly (no shell, so `$(...)` is not shell-expanded first). Requires an `os|docker` sandbox (aliases `bwrap`/`seatbelt`), network-isolated, cwd = session root. Fail-closed when the backend is unavailable. The default `node:22-alpine` image ships only node — python needs a `MINICODE_SANDBOX_IMAGE` that provides it |

Background:

```
bash({ cmd: "bun run dev", background: true })  # -> bg_xxxxxxxx
bash_output({ id: "bg_xxxxxxxx" })
bash_kill({ id: "bg_xxxxxxxx" })
```

Bounded by `BASH_BACKGROUND_MAX_JOBS`; every job dies when the CLI exits.

## Git (read + gated writers)

| Tool | Function | Notes |
|---|---|---|
| `git_status` | `status --porcelain + diff --stat + log -10` | cwd jail |
| `git_diff` | Unstaged `diff` or `--staged` | — |
| `git_log` | `log --oneline -n` | — |
| `git_commit` | Commit only | **Gated** like `delegate_task` (under modern ASK/AUTO an authorised gate runs directly without prompts, including non-TTY; legacy `readonly/plan/allowlist` profiles deny). Refuses before staging if the effective Git config carries a custom filter; review trusted filters then commit manually. Sub-agents do not get it. Deliberately absent: amend/reset/rebase/branch -D/stash drop. The message goes through a single `-m` so `$()`/backticks are not expanded; `git add -- <paths>` so a file named `-weird.txt` is not treated as a flag |
| `git_push` | Push a local branch to a remote | **Gated** like `git_commit`; requires an explicit branch/remote or `setUpstream`. `GIT_SAFE_BASE` hardening neutralises pre-push hooks + repo filters. Under ASK/AUTO + BUILD (`EXECUTE`), narrow git credentials (`GH_TOKEN`/`GITHUB_TOKEN`/`SSH_AUTH_SOCK`) are forwarded to the subprocess; under DISCUSS/other legacy profiles the push only succeeds when credentials are already available on the machine (e.g. an OS credential helper). Sub-agents do not get it |
| `git_restore` | Restore ONE path from index/ref (`git restore`) | GIT WRITE, **gated** like `git_commit`. Narrow: single `path`, optional `ref` (`--source`) / `staged`; no branch/ref deletion, no `--force`. Array argv + `runGit` neutralises repo hooks/filters. Fail-closed outside root/sensitive/owned-state |
| `git_checkout` | Restore ONE path from index (`git checkout -- <path>`) | GIT WRITE, **gated** like `git_commit`. Path-restore only — never branch switching. Array argv + `runGit` neutralises hooks/filters; refuses outside root/sensitive/owned-state |

## Web

| Tool | Function | Notes |
|---|---|---|
| `web_fetch` | GET a public URL, 10 s, max 50k chars | SSRF guard + DNS pinning, manual redirects up to 5 hops, 2 MB hard body cap |
| `web_search` | Search web or developer sources | Web: `TAVILY_API_KEY` -> `BRAVE_API_KEY` -> keyless: Mwmbl -> Bing RSS (irrelevant hits filtered) -> Marginalia (one retry on 429) -> Wikipedia search -> DDG opt-in (`MINICODE_ALLOW_DDG=1`) / Firecrawl opt-in (`MINICODE_ALLOW_FIRECRAWL_KEYLESS=1`). Coding: `source=stackoverflow|hn|github|github-issues|grep|wikipedia|arxiv|crossref|openalex|papers|dev` (no key; per-source rate limits) |

`source=dev` combines Stack Overflow + Hacker News + GitHub repos/issues + grep.app. `source=papers` combines OpenAlex + arXiv + Crossref. Keyless quotas: Stack Exchange 300 requests/day per IP, GitHub 60 requests/hour unauthenticated (search endpoints are stricter), HN/arXiv/Crossref/OpenAlex/grep.app have no published limit (use politely). All results are still fenced as untrusted output.

For JavaScript-rendered pages or UI clicks/forms/verification, `agent-browser` via bash is an optional route (not a built-in tool): detect it with `where.exe agent-browser`, or `npx --yes agent-browser open <url>` if not yet installed. Prefer the Chrome already on the system — agent-browser uses it automatically, and a fresh browser profile is still recommended. Since the owner decision of 2026-11-23, the subcommands `install`, `eval`, and `mcp` are **explicitly allowed** (no longer denied); `agent-browser install` downloads hundreds of MB of Chrome for Testing, so use it only when needed — OS-level Chrome updates are preferable. `--auto-connect` is **withdrawn** — not used; the browser is always fresh or uses the profile from `.minicode` settings. The allowlisted subcommands are: `open`, `snapshot`, `click`, `fill`, `errors`, `console`, `network`, `get`, `close`, `skills get core`, `--version`, `install`, `eval`, `mcp`; every `npx ...` form (including `npx agent-browser ...`) is already covered by the `npx *` pattern. The global skill `~/.minicode/skills/agent-browser.md` holds the token-efficient sequence and safety flags; the light `--engine obscura` option without Chrome is experimental. If the browser is not ready, fall back to `web_fetch`/`web_search` and do not claim UI interaction.

## Memory & plan

| Tool | Function | Notes |
|---|---|---|
| `read_memory` | Read `MEMORY.md` (head+tail preview; `offset`/`limit` paging) + hybrid vector RAG; query scans every line | — |
| `skill` | Load a skill body on demand | The prompt catalog carries only `name: description` (level 1); the body loads when the tool is called (level 2). `disable-model-invocation: true` = operator-only. Repo skills (`.minicode/skills`) require `--allow-local-config` and are marked UNTRUSTED; `scripts/` are never auto-run. |
| `write_memory` | Write + vector store | `{category?, tags?}`, default `fact`. Categories `fact\|decision\|preference\|snippet\|summary`, `decision` gets +0.1 boost |
| `forget_memory` | Delete matches for a query | Deletes the vector + file rows in both local AND global scope (both are searched; root `MEMORY.md`/`CLAUDE.md` are excluded). Count-first-then-DELETE (the FTS trigger confuses `sqlite3_changes`) |
| `todo_write` / `todo_read` | Per-session plan (3+ steps) | Choose one shape: `todos` to initialise/reorder the full list while keeping `taskId`s, or delta `updates` and/or `add` (may be combined) so the list is not resent. `TaskStore` is canonical; the todo JSON is a projection. Status `pending\|in_progress\|completed\|cancelled`, exactly one `in_progress` is maintained |
| `submit_result` | Final structured JSON result, once | NO_PROMPT, `exec --json` verbatim. In machine mode (`exec --json`/ACP) the system prompt tells the model to call it once when finished (audit 2026-12-14: zero calls across 13 sessions). An explicit `result.findings` is projected as `finding.detected`. `result.blocked_on_user: {question, options?, context?}` ends the turn as `needs_input` (success, not an error; surfaced by `exec --json`/`acp` as `status`+`blockedOnUser`) — a structured escalation path for AUTO without a mid-tool dialog. A replacement for `response_format` |
| `ask_user` | Ask for mid-run clarification | Separate operator question channel from execution approval; available in ASK/AUTO when an interactive operator is connected (max 5 per turn); on Desktop it appears as a compact popup consistent with the approval dialog; headless is denied with a pointer to `submit_result.blocked_on_user` |

## Agents

| Tool | Function | Notes |
|---|---|---|
| `delegate_task` | Isolated `explore`/`plan` sub-agent | Pool of 5 by default (`MINICODE_SUB_AGENT_POOL_SIZE`, 1..16), separate context/memory/signal/budget, abort-aware. Pass `scope` (`file`/`dir`/`subtree`/`repo`) for budgets 24/40/64/100 steps (`plan` ×1.5, clamped to `[24,600]`), escalated through `[24,40,64,100,150,250,400,600]` when stalled — do **not** set `maxSteps` yourself (it disables escalation); without `scope`, the scope is inferred from the prompt (`inferScope`, minimum budget 24). Split wide fan-out into 2–5 per turn and give children a `name` for human labels. `timeoutMs` overrides the 3,600,000 ms default (`MINICODE_SUB_AGENT_TIMEOUT_MS`); on timeout streamed text is kept and file effects are not rolled back. Under modern ASK/AUTO this capability runs directly without a prompt when authorised (including non-TTY; the "Always" option is unavailable). A parent legacy `plan`/`readonly`/`allowlist` profile forces `explore`; WorkMode `DISCUSS` restricts child tools to the exploration subset, while `BUILD` lets a `plan` child keep the available base tools. Children get no commit, no memory/todo writes, no nesting, no background jobs; built-in MCP tools (`mcp_call`/`mcp_read`/`mcp_prompt`) are included only in a child `plan` mode under `BUILD`. A turn that fails after the child committed yields a `[recovery]` warning |

## MCP

| Tool | Spec | Notes |
|---|---|---|
| `mcp_list` | `tools/list` + `resources/list` + `prompts/list` | Read-only, not gated. Call this first |
| `mcp_call` | `tools/call` | Gated capability: under modern ASK/AUTO it runs directly without a prompt while the tool is available. Runs outside MiniCode's policy. An abort/timeout after the request was sent is reported as `outcome unknown`; check the server state before retrying |
| `mcp_read` | `resources/read` | Gated **even though read-only** (third-party content is a prompt-injection path); under modern ASK/AUTO it runs directly while available. Binaries are replaced with a size marker |
| `mcp_prompt` | `prompts/get` | Gated; under modern ASK/AUTO it runs directly while available; the server renders the arguments |

Plus dynamic `serverId.toolName` tools. Anything dotted requires a configured/authorised server in ASK/AUTO (no auto-allow wildcard); unknown ones are denied. `image` blocks from a server (for example a Playwright screenshot) are preserved as content parts (max 1 MB) and forwarded to vision providers as image blocks/data URLs; larger blocks are still replaced with a size marker. Transport details in [MCP & LSP](mcp-lsp.md).

## LSP

Requires `minicode config lsp add` first. Once registered:

| Tool | Function |
|---|---|
| `lsp_diagnostics` | Diagnostics for one file |
| `lsp_definition` | Definition location (`path` + `symbol` or `line/character`) |
| `lsp_references` | All references repo-wide |
| `lsp_hover` | Type information |
| `lsp_symbols` | Document outline (`DocumentSymbol` + `SymbolInformation`) |
| `lsp_workspace_symbols` | Workspace-wide search; an empty query returns popular symbols |
| `lsp_rename` | Rename symbol via WorkspaceEdit (one of three writing LSP tools) — `path` + `symbol`/`line`/`character` + `newName`; **gated capability** like git-write (under modern ASK/AUTO it runs directly when a server is available), fail-closed on invalid/empty edits or out-of-jail targets |
| `lsp_format` | Format one file or range via `textDocument/formatting` / `rangeFormatting` — `path`, optional `apply`/`startLine`/`endLine`/`tabSize`/`insertSpaces`. `apply` defaults to true; `apply:false` returns a dry-run summary. "No changes" is success; a missing server fails instead of faking a format. Same shared WorkspaceEdit path (jail, owned state, size limits) as rename |
| `lsp_code_action` | List quickfix/refactor actions at a range and apply ONE by exact `title` — dry-run by default (`apply:false`). `apply:true` is a **gated capability** like git-write (under modern ASK/AUTO it runs directly when a server is available) because one action may edit many files. Command-only actions are rejected, never executed blindly |

`didClose` cleanup (edit/move/delete), multi-root monorepo `(ext, projectRoot)` isolation, and automatic wire hiding (`hiddenWireTools`) when no LSP server is configured apply across sessions, sub-agents, and `mcp serve` (unless `--all-tools`).

## The check chain

`PermissionHandler -> validateArgs (kernel) -> executor (order/cap/abort-aware) -> tool realpath+atomic(O_EXCL) -> execute`. The executor is order-preserving: mixed steps run sequentially, pure reads in parallel, writes are capped, and the queue is abort-aware.