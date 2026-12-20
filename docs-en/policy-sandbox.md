# Policy & Sandbox

WorkMode, approval, tool access policy, shell command guards, and execution isolation are different controls. **Modern ASK and AUTO both run on a full-access (full-unrestricted) base**: in `EXECUTE`, the host shell is full-trust, absolute/`..` paths outside the workspace, additional roots, narrow git credentials, and `agent-browser install` are not silent fences. ASK only asks approval for **elevated** actions (outside paths/extra roots, non-hard-deny bash-guard, allowlist misses, browser install); AUTO allows them directly. Hard denies remain un-approvable: sensitive files, `.minicode/hooks/**`, critical `.minicode/` state, `code_run` without a sandbox, and bash-guard patterns protecting secrets/system access or not statically provable. WorkMode `DISCUSS` keeps the read-only ceiling + jail. Legacy profiles are internal compatibility only.

## Three control axes

| Axis | Values | Function |
|---|---|---|
| **WorkMode** | `DISCUSS` / `BUILD` (internal `EXECUTE`) | Bounds how the agent works. `DISCUSS` is read-only + workspace jail (+ plan artefacts); `BUILD` adds no ceiling. WorkMode only narrows access. The legacy `PLAN` value normalises to `DISCUSS`. |
| **PermissionMode** | `AUTO` / `ASK` | Determines human supervision over the full-access base. `AUTO` runs normal, elevated, and gated actions without prompts; `ASK` requests approval only for elevated actions. Hard denies still apply to both. |
| **Tool Access Policy** | scope, configured MCP/LSP, gated tools | Determines the available capability. The internal values `readonly`, `plan`, `allowlist`, `allow-all`, and `unrestricted` are legacy/compatibility profiles, not user-facing supervision choices. |

The internal `PermissionMode` remains a compatibility union carrying legacy access profiles; `readonly`/`plan`/`allowlist` normalise to `ASK`, `allow-all`/`unrestricted` to `AUTO`. For user-facing mode choices, flags, and combinations, see [Choosing a Mode](choosing-mode.md) and [CLI](cli.md). Delegation inherits the parent's WorkMode; see [Sub-Agents & Tasks](agents.md).

Related sets: `INTERNAL_WRITE_TOOLS`, `FILE_WRITE_TOOLS`, `GATED_TOOLS` (+ `*.*` MCP), `NO_PROMPT_TOOLS`. Under modern ASK/AUTO, paths outside the workspace are elevated (ASK asks, AUTO allows), while sensitive files, `.minicode/hooks/**`, critical state, and `code_run` without a sandbox remain hard-denied.

## Full access in ASK/AUTO and additional workspace roots

Under `ASK`/`AUTO` + `EXECUTE`, the shell runs host-trusted and bash-guard/allowlist are no longer silent fences (only elevated/hard-deny detection). File, search, Git, and LSP tools can target any repo/folder via absolute or relative `..` paths; additional roots are unnecessary and do not restrict `bash`. Under ASK, outside-workspace paths/extra-root aliases trigger approval; under AUTO they run directly. Narrow git credentials (`GH_TOKEN`/`GITHUB_TOKEN`/`SSH_AUTH_SOCK`) are forwarded to shell/git children. LSP accepts outside paths, but server connections stay rooted in the primary workspace, so external project configuration may not apply. Sensitive-file, hook, and critical-state checks remain hard-denied; `code_run` still requires a sandbox backend.

Operators can still grant up to four additional directories per session as explicit aliases. The host canonicalises paths with `realpath`, requires the directory to exist, rejects sensitive locations and overlap with the primary workspace/other roots, then assigns an alias ID. Selected file tools accept `@<id>/<path>`; `grep`, `glob`, and `dep_graph` can select a root via `cwd: @<id>/...`. Unknown or unsupported aliases are rejected. Using an alias is elevated in ASK (prompt) and directly allowed in AUTO. In Desktop, folders are picked via the native picker; the host consumes a short-lived session-bound grant before sending roots to the daemon. Renderer-supplied paths are never authorisation. See [Desktop architecture](architecture.md#desktop-client).

## Normalised bash-guard

`src/policy/bash-guard.ts`: quote separators are removed and simple assignments substituted **before** inspection. A platform-aware tokenizer (`src/policy/shell-tokenize.ts`) splits arguments by the shell's own rules — POSIX `'` / backslash, Windows caret `^`, literal single quotes — then a **mutating-verb denylist** runs ahead of the allowlist.

The table below shows what the guard detects. Under modern ASK/AUTO, non-hard-deny guard results (e.g. `destructive rm`, `inline interpreter code`, `process substitution`, `container escape`, `outside workspace`, `redirect outside workspace`) are **elevated**: ASK asks, AUTO allows. Hard-deny reasons (sensitive/hook/critical state, env dump, credential env reference, upload, sensitive/owned links, reader wildcard/substitution/expansion, redirect with expansion, hive/shadow/ntds, internal error) stay denied without prompts. Legacy profiles (`allowlist`/`allow-all`) deny all reasons.

| Used to pass | Now |
|---|---|
| `cat .e""nv` | denied |
| `X=.env; cat $X` | denied |
| `p=python3; $p -c 1` | denied |
| `node --eval "1"` | denied |
| `env`, `set`, `export -p` | denied |
| `curl -F file=@~/.ssh/id_rsa` | denied |
| `echo x > ..\evil` (redirect out of the workspace) | denied; the redirect target is resolved against cwd before the allowlist |
| `echo x > "%TEMP%\evil"` | denied; a target containing `%NAME%` expansion cannot be proven safe statically |
| `py -c ...`, `python3.14 -c ...` | denied along with launcher and version variants |
| `type ..\..\windows\system32\config\sam`, `Get-Content .../ntds.dit` | denied (Windows hives + `reg save|export` hives + `vssadmin create|delete shadow` + `ntdsutil`; plain `reg query`, `vssadmin list`, `system.txt` still pass) |
| `write_file .minicode/<anything>` | general `.minicode/` is **allowed** since the owner decision of 2026-11-23 (including via shell); `.minicode/hooks/**`, critical state (journal/session DB/checkpoints/rewinds/trash), + sensitive files (`.env`, `auth.json`) remain denied — see [Security](security.md) |
| `bash <(curl x)` | denied |
| `rm -rf ..`, `rm --recursive --force /`, `rm -rf /; :` | denied |
| `command env`, `nice env`, etc. (wrappers) | env-dump detection is anchored to the start | denied via `stripCommandWrappers` (strip layered wrappers) |
| Reading through a hardlink pointing outside the workspace | denied when the opened handle has `nlink > 1`; the check uses `fstat` |
| `type .e^nv`, `ty^pe .env` (cmd.exe caret escapes) | denied after carets are normalised before name/jail rules |
| `type %USERPROFILE%\notes.txt` | denied; reader arguments shaped like `%NAME%` cannot be proven safe |
| `for /f %i in (.env) do @echo %i` | denied; the file set of a `for /f` loop is inspected too |
| `cat${IFS}.env`, `cat$IFS.env`, `cat${IFS:0:1}.env` (audit 2026-11-12) | denied; `$IFS` is a word separator, normalised to a space before name rules |
| `cat .?nv`, `cat .[e]nv` | denied; `?`/`[]` globs expand to other names just like `*` |
| `cat .{env,}`, `cat {.env,x}` | denied; brace expansion happens before inspection |
| `cat$(printf ' ').env` | denied; reader arguments shaped like command substitution cannot be proven static |
| `echo "rm -rf /"`, `git commit -m "docs: sudo rm"` | pass (over-block direction); quoted content of echo/printf/grep/git `-m` is DATA, not a command — unless it contains `$(`, a backtick, or `$VAR`, which are still executed |
| `echo hi ' & del x '` (cmd.exe) | denied; the tokenizer treats the single quote as literal, so `&` inside it is not a separator, and the verb `del` then hits the denylist |
| `cat .e\nv` (POSIX backslash-quote) | denied; the backslash escapes the character into `.env`, after which the name/jail rules still apply |
| `del x`, `mv a b`, `Remove-Item -Force x` | denied; mutating verbs hit the denylist before the allowlist and cannot be smuggled through quoting or wrappers |

Allowlist (permitted command shapes; checked AFTER the bash-guard). Before the allowlist, the platform-aware tokenizer splits arguments and the mutating-verb denylist (`del`/`mv`/`Remove-Item`/`rm` …) rejects dangerous commands first (see the table above). Under modern ASK/AUTO, an allowlist miss is **elevated**: ASK asks (allow once/always), AUTO allows; legacy profiles (`allowlist`/`allow-all`) still deny misses. `bashAllowlist` in config **replaces the entire** narrow list (it adds to the developer list); env `MINICODE_BASH_ALLOWLIST` takes precedence over both. Operational note: when an override is active, the built-ins — including the added `tree`/`du`/`df`/`date`/`uname` — are not used; include the patterns you need in the override. Two built-in lists (used as elevation detection in ASK and hard limits in legacy profiles):
- **Narrow** (`--allowlist`, untrusted tasks): `git status/diff/log/branch/show`, `bun test/run/x tsc`, `npm/bun/pnpm/yarn install|add`, `npm run/exec/install/ci/test/start`, `node`, `npx`, `ls dir cat type head tail wc grep rg find which echo pwd tree du df date uname` (the `tree`/`du` readers remain bounded by ROOT_SCAN: `tree /`/`du /` are denied). Shell writes (`mkdir cp mv rm touch`) are withheld — use the jailed `write_file`/`edit`. Since 2026-11-23 `.minicode/` itself is writable via file tools and shell redirection, except `.minicode/hooks/**` and critical state (journal/session DB/checkpoints/rewinds/trash, locked since 2026-12-10). Browser via bash (`agent-browser`) is allowed for the narrow subcommands `open`, `snapshot`, `click`, `fill`, `errors`, `console`, `network`, `get`, `close`, `skills get core`, `--version`, `install`, `eval`, `mcp` (owner decision 2026-11-23; a fresh profile is still recommended). `--auto-connect` is flagged by the guard and is not a hard deny: in modern ASK it is elevated (explicit prompt), in AUTO it is allowed; legacy/allowlist profiles deny it. Without the flag the browser is fresh or uses the profile from `.minicode` settings. The `npx *` pattern covers every npx form including `npx agent-browser ...`, so no dedicated entry is needed.
- **Developer** (fallback without an OS sandbox — `restrictBash`; a trusted session on your own machine): narrow + broad runtimes/interpreters (`python`/`node`/`ruby`/`php`/`perl`/`lua`/`julia`/`elixir`/`groovy`/`scala`/`java`/`dotnet`/`swift`/`dart`...), package managers (`pip`/`pip3`/`uv`/`pipx`/`poetry`/`pipenv`/`gem`/`bundle`/`composer`/`cargo`/`go`/`nuget`...), frameworks/bundlers (`vite`/`next`/`nuxt`/`webpack`/`esbuild`/`rollup`...), test/lint/build (`pytest`/`ruff`/`mypy`/`jest`/`vitest`/`eslint`/`tsc`/`mvn`/`gradle`/`dotnet`/`make`/`cmake`/`gcc`...), DB CLIs (`psql`/`mysql`/`sqlite3`/`prisma`...), containers (`docker`/`podman`).

`npm exec`/`npx`/`bun run`/`bun x` may not use shell expansion (`$`, backticks) or redirection. Runtimes only run script files — inline eval (`-e`/`--eval`/`-c`/`-r`/`--require`) is filtered by the guard first for EVERY interpreter (including newer ones: `lua -e`, `julia -e`, ...). **Registry-release verbs** (`npm publish`, `cargo publish`/`login`, `gem push`, `docker push`, `mvn deploy`, `dart pub publish`, `twine upload`...) are detected by the guard: under modern ASK/AUTO they are elevated (ASK asks, AUTO allows), while legacy profiles deny them. Package managers run lifecycle scripts (postinstall/setup.py = arbitrary code from the registry), so both lists are "trusted", not a substitute for isolation — real isolation is still `--sandbox docker`.

Measure, do not claim — run it yourself for current figures:

```bash
bun run gate:bash        # three modes (default ask, allowlist, auto): 0 hard-deny bypass / 0 over-block = pass
```

Fuzzing generates variants from transformations the shell considers equivalent (quote-split by POSIX/Windows rules via the tokenizer, backslash-quote, caret, indirection, wrappers, long flags, chaining); findings are locked in as regression tests.

> Honest limit: static analysis over a Turing-complete language. Dynamic `$(curl ...)` cannot be resolved without execution — that is what the OS sandbox is for.

## Automatic sandbox

| Condition | What happens |
|---|---|
| bwrap (Linux) / seatbelt (macOS) available | Bash runs inside it, without a flag |
| Not available (including all of Windows) | `restrictBash` (developer list) is still computed as a fallback, BUT under modern ASK/AUTO it is not a fence: in ASK an allowlist miss becomes elevated (prompt), in AUTO the shell is not allowlist-limited; no `[sandbox]` message — that message appears only for an explicit `--sandbox` request |
| `--ask` / `--auto` / legacy `--allow-all` / legacy `--allowlist` given | `--ask` (default) selects ASK without warning; `--auto` selects AUTO explicitly; legacy flags are deprecated and only affect internal profiles/`restrictBash`, not a new supervision axis |
| `--sandbox none` | Deliberate opt-out; no downgrade |
| `--sandbox docker` | Ephemeral container (`--network none`, 512m, 1 CPU, `node:22-alpine`) |
| `--sandbox docker` but the daemon is down | REFUSED before starting (fail-closed) + how to explicitly opt into the fallback; no pretending to be isolated |

The container gets a random name per run. On timeout or tool cancellation, the
runner asks the daemon to run `docker rm --force` with a 5 s cleanup timeout
before stopping the CLI waiter. Output distinguishes cleanup confirmed by the
daemon from unconfirmed cleanup. This does not undo workspace effects that
already happened before the container was stopped.

`MINICODE_SANDBOX_STRICT=1` = never fall back to the host (redundant with the fail-closed default for an explicit request, still honoured). `MINICODE_SANDBOX_ALLOW_FALLBACK=1` = the only deliberate host-fallback path when the backend is unavailable. `MINICODE_SANDBOX_IMAGE` replaces the image (default `node:22-alpine` brings node only). `code_run` always goes through the sandbox runner and refuses when the backend is unavailable.

## Other layers

- **Path jail** realpath-based + `realpath` symlink checks in the permission layer. Under ASK/AUTO + `EXECUTE`, paths outside the workspace are elevated (ASK asks, AUTO allows), while WorkMode `DISCUSS` and legacy `readonly`/`plan`/`allowlist` profiles keep the hard jail. `.env`/`.git/config`/`node_modules`/Windows hives, `.minicode/hooks/**`, and critical state (journal/session DB/checkpoints/rewinds/trash) are hard-denied in all modes. Since 2026-11-23 general `.minicode/` is writable by the agent via file tools and shell (critical state is locked since 2026-12-10); `isOwnedState()`/`isOwnedStateReal()` are used for detection/filtering, while `isOwnedHookReal`/`isOwnedCriticalStateReal` check the REAL target. The bash-guard blocks CREATING links whose operands are sensitive/owned. For reads, `safeOpenRead` re-checks the boundary after stat and matches `dev+ino` from the opened handle; `O_NOFOLLOW` is used on POSIX too. The symlink stress test stays skipped when the host does not grant permission to create symlinks.
- **Env scrub** `sanitizeSpawnEnv`: strips credential keywords from the final merge; `GITHUB_WORKSPACE`/`GITHUB_REF`/`GOOGLE_CHROME_PATH`/`REDIS_HOST`/`AWS_REGION` remain, `GITHUB_TOKEN`/`AWS_SECRET_ACCESS_KEY`/`DATABASE_URL` are stripped. In full-access modes (`ASK`/`AUTO`/`unrestricted`) under `EXECUTE`, narrow git credentials (`GH_TOKEN`/`GITHUB_TOKEN`/`SSH_AUTH_SOCK`) are forwarded to shell/git children; non-git credentials remain stripped.
- **web_fetch/web_search**: manual 5-hop redirects + uncached DNS resolve per hop (anti-rebinding) + 2 MB body. Pricing uses `fetchPinnedUrl` (resolved IP pinned to the socket, strict/noCache DNS, private hosts and redirects denied, 12 MiB cap); the OpenAI-compatible summarizer still uses the global `fetch` (residual).
- **Secret scrubber**: `sk-`, `ghp_`, `AKIA`, PEM, JWT, Bearer, `api_key=...` redacted before reaching the LLM (read_file/bash/grep) — no word whitelist.
- **Config/allowlist**: atomic randomUUID tmp+rename + chmod 600. MCP serve with curated tools + permission active.