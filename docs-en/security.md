# Security

## Principle

MiniCode controls **layered capability**, not model intent. The model may
misunderstand; what determines what actually happens is the deterministic gate
beneath it: permission -> jail -> guard -> validation -> execution -> evidence.

1. **Fail-closed on uncertain paths**: a tool with no available backend refuses (`code_run`), a requested-but-unavailable sandbox is rejected (fail-closed; host fallback only via `MINICODE_SANDBOX_ALLOW_FALLBACK=1`), a provider without a key is not built.
2. **Measure, do not claim**: the bash-guard is validated against a manual corpus of attack patterns + legitimate commands — run `bun run gate:bash` for current figures (exit 0 = 0 bypass / 0 over-block).
3. **External text is untrusted**: tool output, MCP, web, and even verify output are fenced; `sanitizeAnsi` filters ANSI escapes from model/tool text before rendering — including picker labels and manager lists, child-agent names, and approval-dialog echoes. Sanitisation is the only gate (the geometry module deliberately keeps sequences intact for the footer's non-SGR CHA).
4. **Permission controls invocation, not capability**: under ASK, an elevated approval is bound to the exact concrete tool+args/path target (allow once/always); the capability behind an MCP server cannot be known statically.

## Execution chain

Every tool call passes through this chain, in order:

```
Permission -> Jail -> Bash Guard -> Argument Validation -> Executor -> Journal / Recovery
```

| Stage | Function |
|---|---|
| **Permission** | The permission mode (`src/policy/permission.ts`) decides allow/deny/ask per tool+args pair. Applies BEFORE any effect. |
| **Jail** | Under modern ASK/AUTO, paths outside the workspace/additional roots are elevated (ASK asks, AUTO allows; file/search/Git/LSP tools may reach other repos), while WorkMode `DISCUSS` and legacy profiles keep the hard jail. Sensitive files (`.env`, `.git/config`), `.minicode/hooks/**`, and critical `.minicode/` state (journal/session DB/checkpoints/rewinds/trash) are hard-denied in all modes. Since 2026-11-23 general `.minicode/` is writable; its critical state is locked since 2026-12-10. |
| **Bash Guard** | The shell command is normalised first (strip quotes/wrappers/simple variables), then split by a platform-aware tokenizer (`src/policy/shell-tokenize.ts`: POSIX `'`/backslash, Windows caret `^`, literal single quotes); a **mutating-verb denylist** (`del`/`mv`/`Remove-Item`/`rm` …) runs **before** the allowlist. Under modern ASK/AUTO, non-hard-deny results (e.g. `destructive rm`, `inline interpreter code`, `outside workspace`, `redirect outside workspace`) are elevated: ASK asks, AUTO allows. Hard denies (sensitive/hook/critical state, env dump, credential env reference, upload, sensitive/owned links, reader wildcard/substitution/expansion, redirect with expansion, hive/shadow/ntds, internal error) stay denied. `code_run` still requires a sandbox. |
| **Argument Validation** | The argument schema is validated by the kernel before execution; invalid arguments are rejected with no effect. |
| **Executor** | Runs what passed: reads in parallel, writes with bounded concurrency, abort-aware, output truncated with a marker (never silently). Multi-file WorkspaceEdit tools (`lsp_rename`, `lsp_code_action`) are classified **exclusive** — not path-locked — because locking `args.path` does not protect the other target files. |
| **Journal / Recovery** | Every mutation is recorded as `pending` then `committed`/`failed`/`unknown`; finalisation marks which turn scope is durable. Resume never repeats blindly (see [Checkpoints & recovery](#checkpoints--recovery)). |

## Modes and access

Mode control has three axes: **WorkMode** (`DISCUSS`/`BUILD`, with the legacy `PLAN` value normalised to `DISCUSS`) bounds how the agent works; **PermissionMode** (`ASK` default / `AUTO`) decides when human approval is required; **Tool Access Policy** determines the available capability. Both modern modes run on a **full-access (full-unrestricted) base**: under `EXECUTE`, the host shell is full-trust, outside-workspace/extra-root paths, narrow git credentials, and `agent-browser install` are not silent fences. **ASK** only asks approval for **elevated** actions (outside paths/extra roots, non-hard-deny bash-guard, allowlist misses, browser install); **AUTO** allows elevated actions directly. **Hard denies** that cannot be approved: sensitive files, `.minicode/hooks/**`, critical `.minicode/` state (journal/session DB/checkpoints/rewinds/trash), `code_run` without a sandbox, and bash-guard patterns protecting secrets/system access or not statically provable. Authorised gated tools (`git_commit`, `git_push`, `delegate_task`, registered MCP, etc.) run directly in both ASK and AUTO. WorkMode `DISCUSS` keeps the read-only ceiling + jail. Internal profiles `readonly`/`plan`/`allowlist` normalise to `ASK`; `allow-all`/`unrestricted` to `AUTO`. Details are in [Choosing a Mode](choosing-mode.md) and [Policy & Sandbox](policy-sandbox.md#full-access-in-askauto-and-additional-workspace-roots).

**Approval binding.** When verifying an approved target, the guard distinguishes an unreadable target (`UNREADABLE_TARGET`) from one that is genuinely missing (`MISSING_TARGET`) or is not a file (`NOT_A_FILE`) — approval must not silently be treated as matching a target whose read failed.

## Bash protection layers

1. **Normalised bash-guard** (`src/policy/bash-guard.ts`) normalises the command before rules apply: a platform-aware tokenizer (`src/policy/shell-tokenize.ts` — quote `'` / backslash on POSIX, caret `^` on Windows, literal single quotes) splits arguments, then a **mutating-verb denylist** (`del`/`mv`/`Remove-Item`/`rm` …) runs **before** the allowlist. Under modern ASK/AUTO, non-hard-deny detections become elevated (ASK prompt/AUTO allow); hard denies still reject. The bypass table including redirects, Windows env expansion, hardlinks, caret escapes, and `for /f` readers lives in [Policy & Sandbox](policy-sandbox.md) as the single source of examples. `bun run gate:bash` measures regressions.

2. **Allowlist** — checked AFTER the platform-aware tokenizer and **mutating-verb denylist** (`del`/`mv`/`Remove-Item`/`rm`/`cp`). The full list of allowed command patterns for **narrow** mode (`--allowlist`, including allowed `agent-browser` subcommands and `bashAllowlist` / `MINICODE_BASH_ALLOWLIST` override semantics) and **developer** mode (`restrictBash`) is maintained in [Policy & Sandbox](policy-sandbox.md#normalised-bash-guard). Shared rules across both lists: compound commands are checked per segment; `npm exec`/`npx`/`bun run`/`bun x` forbid shell expansion or redirection; inline eval (`-e`/`--eval`/`-c`/`-r`/`--require`) and registry-release verbs (`npm publish`, `cargo publish`, `docker push`, ...) are detected by the guard (elevated in ASK/AUTO; deny in legacy); package managers execute registry lifecycle scripts, so real isolation still requires `--sandbox docker`; and `git --no-index/--exec-path/--upload-pack/--receive-pack`, `ext::`, and inline `GIT_EXTERNAL_DIFF`/`GIT_CONFIG_*` are denied. Under modern ASK/AUTO, allowlist misses are elevated (ASK prompt/AUTO allow); legacy/allowlist still deny.
3. **Path jail** realpath-based + symlink check; readers open the canonical target, use `O_NOFOLLOW` on POSIX, then match `dev+ino` between the pre-open stat and the post-open handle (including Windows). `.env`/`.git/config`/`node_modules`/Windows hives (`system32\config\sam|system|security|software`, `ntds.dit`), `.minicode/hooks/**`, and critical `.minicode/` state are hard-denied in ASK/AUTO and legacy. Under ASK/AUTO + `EXECUTE`, paths outside the workspace are elevated (ASK prompt/AUTO allow); WorkMode `DISCUSS` and legacy read-only profiles keep the hard jail.
4. **Env scrub** `sanitizeSpawnEnv`: strips credential keywords from the final merge. `GITHUB_WORKSPACE`/`GITHUB_REF`/`GOOGLE_CHROME_PATH`/`REDIS_HOST`/`AWS_REGION` **remain** (they were once stripped and broke CI builds), while `GITHUB_TOKEN`/`AWS_SECRET_ACCESS_KEY`/`DATABASE_URL` are stripped. Under `EXECUTE` with full access (`ASK`/`AUTO`/`unrestricted`), narrow git credentials (`GH_TOKEN`/`GITHUB_TOKEN`/`SSH_AUTH_SOCK`) are forwarded to shell/git children; non-git credentials remain stripped. If a non-secret disappears too, that is a bug — report the variable name.
5. **web_fetch/web_search**: manual redirects up to 5 hops + uncached DNS resolve per hop (anti-rebinding) + 2 MB body cap. Private hosts are denied (same as MCP HTTP). Pricing sync uses `fetchPinnedUrl`: the resolved IP is pinned to the socket (resolve-once), DNS is strict/noCache, private hosts and redirects are denied, with a 12 MiB cap. **Residual:** the OpenAI-compatible summarizer still uses the global `fetch`, which is not covered by this pinning.

`grep` uses ripgrep when available. The binary is resolved from an absolute
trusted PATH, the child environment is sanitised, and external config is
disabled (`--no-config`, no `RIPGREP_CONFIG_PATH`). Ripgrep config supports
preprocessors that execute a program per file, which is why the search tool does
not inherit that configuration.

## Prompt injection

- Verify output is fenced so the model does not follow instructions embedded in a build error. The verifier caps captured output at 256 KiB (`VERIFY_MAX_CAPTURE_BYTES`); ENOENT/over-buffer are classified as `infraFailure`, timeout as `timedOut` — both transient, not assertion failures.
- `mcp_read`/`mcp_prompt` remain gated/risky tools even though read-only — third-party content straight into context is an injection path; "read-only is not safe" (they require configured/authorised MCP).
- `lsp_hover`, `lsp_diagnostics`, and the `lsp_code_action` list are now fenced too: an LSP server is an external process (its binary can come from repo config with `--allow-local-config`), and markdown/messages/action titles from the server can carry instructions. The fence does not change the content, only marks it as untrusted DATA (per-process nonce; forged closing tags inside content are escaped).
- Per-tool hooks receive their stdin payload as **guaranteed-valid JSON**: fields are capped per string/array/key/depth (`capHookValue`) and, if still >16 KB, degrade to a minimal shape — instead of slicing `JSON.stringify` raw (which used to produce invalid JSON).
- The secret scrubber redacts `sk-`, `ghp_`, `AKIA`, PEM, JWT, Bearer, `api_key=...` before text reaches the LLM (read_file/bash/grep), with no word whitelist.
- Bypass corpus: `bun run gate:bash`. Honest limit: static analysis over a Turing-complete language; dynamic `$(curl ...)` needs an OS/docker sandbox.

## Local file trust model

The agent runs AS the user — there is no privilege boundary between the agent
and the machine owner. What the guards protect is **operator intent**, not
capability: content the agent reads can influence decisions and is sent to a
third-party model provider.

- `MEMORY.md` (.minicode/, root, home), `AGENTS.md`, `rules/`, skills: **trusted input a human may edit** — including direct file edits. Out-of-band writes (outside `write_memory`) are loaded verbatim on the next retrieval. Do not place instructions from an unknown repo without reading them; `forget_memory` reaches the vector store + `.minicode/MEMORY.md` in local AND global scope (both are searched) — the root `MEMORY.md`/`CLAUDE.md` read hierarchy is not deleted.
- `sessions.db` + journal: session transcripts stored in plaintext in the workspace (readable by any agent in that workspace). A 0-byte journal = an attached session that has not mutated yet (by design, not corruption).
- Runtime-owned state (`.minicode/` — DBs, todos, plans, checkpoints, journal, traces, allowlist, config): since the owner decision of 2026-11-23 general state is **writable** by the agent via file tools and shell redirection; the path jail and secret rules still apply. **Critical state** (journal, session DB, checkpoints, rewinds, trash) has been denied for writes since 2026-12-10, through file tools and shell redirection alike. Reads are still allowed (observability). `isOwnedState()`/`isOwnedStateReal()` are used for detection/filtering; `isOwnedHookReal()`/`isOwnedCriticalStateReal()` check the real target.
- `.minicode/hooks/` scripts **remain locked** for writing — the only corner of `.minicode/` still denied (audit 2026-11-12, reaffirmed 2026-11-23). A hook is arbitrary code outside the permission system that executes AUTOMATICALLY via a directory scan when `MINICODE_HOOKS=1` is opted in (only WorkMode `EXECUTE`, 5 s timeout for turn hooks and 10 s for per-tool hooks, sanitised env). Tool order: permission -> `tool-pre` -> execute -> `tool-post`; a `tool-pre` exit 2 cancels execution, a `tool-post` exit 2 only appends the reason. If file tools could write there, the model/prompt injection could plant a hook and run it in the same session — so hook scripts are created by the operator outside the session. A cloned repo that already contains `.minicode/hooks/*.js` must still be treated as untrusted local config: inspect it before enabling `MINICODE_HOOKS=1`.
- **Honest note on the hook guard:** the write lock in the permission layer for `.minicode/hooks/**` is **not a security boundary** against code the agent executes. For example `node script.js` can write to `.minicode/hooks/` directly via `fs`, bypassing the file-tool guard entirely — do not assume a hook cannot be planted merely because file tools are blocked. `MINICODE_HOOKS=1` remains a deliberate operator decision that accepts this risk (reaffirmed by the owner 2026-11-23; details in `.audit/decisions-2026-11-23.md`). This is an owner-accepted risk, not an isolation guarantee.

## Local config & supply chain

- Local `.minicode/config.json` + allowlist are **ignored by default** — a cloned repo cannot spawn MCP servers, hijack the prompt, or install hooks. Trust it with `--allow-local-config`.
- Registered MCP servers get no auto-allow wildcard. Capability must still be authorised; under ASK/AUTO a registered authorised MCP call runs directly (gated capability), while unconfigured/unknown MCP is denied. `[a] Always` stores the approved scope in the allowlist for elevated actions.
- Config/allowlist are written atomically + chmod 600; secrets live in the OS keystore or global config, never in local config.
- `saveProvider` into **local** config never writes a raw API key: the key goes to the keystore and the config stores only `local-keystore:<token>` with a random token. That prefix cannot point at another global credential, so a repo config cannot borrow a secret by guessing a name. Global config still supports direct keys for compatibility.
- The daemon places its `bootstrap` secret in `<cwd>/.minicode/daemon-endpoint.json` (`0600`). On Windows POSIX modes are ignored, so that file's ACL is stripped of inheritance and limited to the owning user via `icacls` (best-effort). Residual: on a multi-user Windows machine where `icacls` fails, another user who can read the repo folder can still read the secret and issue daemon capability (loopback, not remote). Endpoint/secret keep this full ACL; **`writeEndpoint` must not lose the hardening**.
- The lease file `<cwd>/.minicode/daemon-lease.json` is **deliberately not `hardenAcl`-ed**: its content is not a secret, and atomic writes (`tmp` + `renameSync`) create a new inode, so an ACL set on the old inode does not follow it. Its protection is mode `0600` + the `.minicode` directory `0700` + shape validation in `readLease` (`version`, `incarnation`, `updatedAt`); never store bootstrap/capability there. Two discovery rules still hold: **PID is not authority** (the OS can recycle it; diagnostics only), and **recency is not liveness** (a fresh lease is only a suspect; live status must be proven by a connection probe from the caller).
- `mcp serve` is stdio-only (no HTTP mode -> no network surface), curated tools, permission active; `--all-tools` is an operator opt-in.
- Desktop update: the release base URL must be `https`, and operators can pin the package with `MINICODE_DESKTOP_UPDATE_SHA256`. Without a pin, authenticity rests on Electrobun + the release account — an explicit trust boundary, not an app-level signature claim.
- Desktop attachments are copied to `.minicode/attachments/<sid>/`; pending tickets expire after 1 hour, and the session directory is removed when the session is permanently deleted. Workspaces should still ignore `.minicode/`.
- Autonomous BUILD bash on Windows is **fail-closed** without an available sandbox (`MINICODE_SANDBOX=docker` with a live backend). This prevents an unsupervised worker from executing the host shell; `code_run` still requires a sandbox.

## Checkpoints & recovery

Every turn checkpoints shadow-git + a recovery journal `.minicode/journal-<session>.jsonl` (`pending` -> `committed`/`failed`/`unknown`; finalisation marks which turn scope is durable). On resume: a `committed` entry whose turn is gone is not repeated; `pending`/`failed`/`unknown` -> a verification directive, blind redo forbidden; a `committed` MCP entry = externally acknowledged and must be read back. Restore is fail-closed: a failed diff read throws (it is not treated as "identical"), and a failed `rm` is recorded as `skipped: remove failed: <code>` (not `(removed)`). Details in [Memory & Sessions](memory-sessions.md).

## Dangerous capabilities

MiniCode **provides no tool** for (verified in `src/tools/`):

- `git fetch`, `pull`, `clone` — no network-reading git tool
- `git reset`, `amend`, `rebase`, `branch -D`, `stash drop`
- Remote execution / built-in deploy

The only network git operation is `git_push` (gated capability: in modern ASK/AUTO it runs directly without prompts when authorised; legacy `readonly`/`plan`/`allowlist` deny; sub-agents do not get it). It uses `GIT_SAFE_BASE` hardening; under `EXECUTE` with full access (`ASK`/`AUTO`/`unrestricted`) it receives narrow git credentials (see the mode and access section).

Other git-write tools **gated capability** like `git_commit`: `git_restore` and `git_checkout` (v7.38). Both are deliberately NARROW — a single `path`, no branch switching / `--force` / ref deletion; arguments are built as an array argv and passed through `runGit` which neutralises repo hooks/filters, failing closed outside workspace root/sensitive/owned-state. `git_checkout` is path-restore only (`git checkout -- <path>`), never `git checkout <branch>`.

Honest note: other operations can still be TYPED through `bash` (under modern ASK/AUTO it is a full-trust host shell with bash-guard hard-denies; non-hard-deny detections are elevated in ASK and allowed in AUTO; WorkMode `DISCUSS` stays read-only + jailed). `git` via bash executes the repo's configuration as-is (the repo's hooks/filters/drivers). The read tools `git_*` are neutralised; `git_push` neutralises hooks/filters via `GIT_SAFE_BASE`; `git_commit` refuses before staging when a Git filter is configured. In an untrusted repo, prefer the read tools and review the configuration before using manual Git.

## Limitations

- **Repo hooks/filters/drivers:** `git` via bash executes them (stock-git semantics); the read tools `git_*` neutralise filters, while `git_commit` refuses when it finds a configured filter.
- **Arbitrary bash:** the guard is static analysis; dynamic substitution (`$(curl ...)`) needs an OS/docker sandbox for real isolation.
- **External MCP effects:** once they happen, they cannot be undone from here.
- **Provider/network:** data passes through your chosen provider; MiniCode adds no transmission of its own.
- **Model behaviour:** tool selection, success claims, and intent compliance are model properties — orchestration guarantees evidence and boundaries, not wisdom.
- **LSP servers:** spawned from the command in your config; only register servers you trust.
- **Untrusted repos:** treat them like running `git`/`bash` manually there — because that is literally what happens behind the tools.

## Security contact

There is no private security contact yet. Report issues via [GitHub Issues](https://github.com/minilabs-id/minicode/issues) **without including credentials, tokens, or sensitive data** — a minimal reproduction plus `minicode doctor` output is enough.

## Next

- [Policy & Sandbox](policy-sandbox.md) — modes, tool access policy, and guard details.
- [Terminal Contract](../docs/TERMINAL_CONTRACT.md) — why colour is gated on a TTY.
- [Automation & CI](exec.md) — agent limits in CI (fail-closed non-TTY).