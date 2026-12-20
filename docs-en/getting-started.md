# Installation & Quickstart

From zero to a verified first prompt: install, set up a provider, run it, verify.

Single prerequisite: **`bun >= 1.1.13`** — the runtime and package manager for MiniCode, not Node.js. (Version floor: the code uses `AbortSignal.any()`, which is absent from Bun 1.0.x; `minicode` fails fast with a clear message on older versions.)

> The MiniCore kernel ships inside this repository under `vendor/minicore`, so **no extra clone is needed**. A sibling `../minicore` clone is only required when you want to re-sync the kernel via `bun run vendor:minicore`.

## Install (for newcomers)

**Step 1 — Install Bun** (once; close and reopen your terminal afterwards):

```powershell
# Windows PowerShell
powershell -c "irm bun.sh/install.ps1 | iex"
```

```bash
# macOS / Linux
curl -fsSL https://bun.sh/install | bash
```

Check: `bun --version` must print >= `1.1.13` (for example `1.4.x`). If you still get `command not found`, close and reopen the terminal (the new PATH only loads after a restart).

**Step 2 — Install MiniCode:**

```bash
bun add -g minicode-ai
# bin: minicode
minicode --version  # confirm the latest version is installed
```

MiniCode is installed and updated exclusively via Bun (`bun add -g minicode-ai`), with no Node/npm intermediary. Without Bun on PATH, `minicode` fails with `'bun' is not recognized`.

## Desktop installation (Windows & Linux)

x64 Desktop packages are available from the [latest GitHub release](https://github.com/minilabs-id/minicode/releases/latest).

- **Windows x64:** download `win-x64-MiniCode-Setup.zip`, extract the entire ZIP, then run `MiniCode-Setup.exe` from the extracted folder. The EXE needs the payload files beside it; do not run a standalone copy of the EXE.
- **Linux x64:** download `linux-x64-MiniCode-Setup.tar.gz`, extract it, then run `./installer` from the extracted folder.

Desktop packages are published only for Windows and Linux. The Bun CLI remains available on macOS.

For contributors (working from source):

```bash
git clone https://github.com/minilabs-id/minicode && cd minicode
bun install && bun link
```

Optional but recommended: `rg` (ripgrep) on PATH speeds up the `grep` tool. Without `rg`, an internal walker is used with identical results (force that path for testing with `MINICODE_GREP_ENGINE=js`).

Verify:

```bash
minicode doctor        # runtime, provider, pricing, memory, sandbox, config
bun test               # offline/hermetic; live and docker tests skip automatically
```

The setup wizard runs automatically on first `minicode` when no provider exists yet.

## First prompt

Goal: from zero to a verified first prompt without reading the whole manual.

## 1. First run (1 minute)

```bash
minicode
```

If no provider is configured yet, the setup wizard appears. Fill it in order: provider Base URL -> paste the API key (masked) -> models are detected automatically. The wizard uses a picker (arrows + filter) rather than numbered `readline` — out-of-range input no longer silently selects `[0]`.

## 2. First prompt (2 minutes)

```bash
minicode --work-mode BUILD --verbose "create a hello world http server in server.ts"
```

What happens: the model receives a system prompt containing `# Environment` (cwd + platform) plus a condensed repo-map, then a ReAct loop `Thought -> Action -> Observation` until a final answer or a limit (`--max-steps` default 200 — 600 is only the sub-agent hard cap — and `--timeout` default 1 hour).

Try interactive mode:

```bash
minicode --interactive
# minicode > explain the contents of src/tools/index.ts
# /model   -> provider::model picker, Enter selects and sets effort
# /status  -> session token usage + cumulative cost
# /exit    -> quit (closing block: model, mode, tool category breakdown, agent count, and token in/out; disable with MINICODE_SESSION_SUMMARY=0 — double Esc during an abort also works)
```

Since v0.34 the interactive TUI has **no right sidebar**. The chat is the middle column: when `cols ≥ 120` **and** `rows ≥ 20`, it stays 120 columns at 120, narrows gradually to 100 columns (50%) at 200, then `floor(cols/2)`, with left/right padding and the footer/composer centred too; below that threshold the chat uses the full width. Popups/modals stay centred on the full terminal width. The chat carries narration, category recap (e.g. `3 command · 2 read · 5 subagent`), tool rows, the `✦` aggregate, findings, the `+ thinking` marker, and the final answer. Scrolling uses the wheel/`PgUp/PgDn` for the chat; `Home/End` jump to the top/tail. Old pane shortcuts (`Alt+PgUp/PgDn`, `Ctrl+PgUp/PgDn`, `Ctrl+O`) are removed. `/view expand` stays removed; `MINICODE_ACTIVITY_PANEL` (ON by default in the TUI) gates the activity panel and can be disabled with `=0`, `MINICODE_SHOW_THINKING` controls `+ thinking` in the chat, and `MINICODE_MINIMIZE_ACTIVITY` controls the fold (ON by default in the TUI; `=0` shows per-tool detail).

## 3. Automatic verify (2 minutes)

```bash
minicode --work-mode BUILD --verify "fix bugs then typecheck"
```

Before the agent runs, the baseline is tested first. If the baseline is already red, a Health-Check note is attached to the initial prompt so the agent fixes it first. After the run, verify executes; on failure the agent self-heals for up to 3 cycles. Error output is wrapped in a fence so it cannot become prompt injection. Custom command via `MINICODE_VERIFY_CMD` or `verifyCommand` in config.

## Everyday patterns

```bash
minicode --ask "deploy script"          # ASK (default): normal actions run directly; elevated actions ask approval
minicode --sandbox docker "task"        # bash in an ephemeral container
minicode --budget 0.50 "large task"     # warn at 80%; over the cap -> new prompts refused + running turn discarded
minicode exec --json "prompt"           # headless CI: JSONL stream + summary
minicode "/review src/a.ts"             # skill slash-command
```

## OS matrix

| OS | Automatic sandbox | Default permission | Notes |
|---|---|---|---|
| Linux + bubblewrap | Yes, no flag needed | `ask` | Strongest isolation for `bash` |
| macOS + seatbelt | Yes, no flag needed | `ask` | Same, via seatbelt |
| Windows (all) / no bwrap-seatbelt | Not available | `ask` (host bash behind `restrictBash`; ASK asks on an allowlist miss, `--auto` allows) | No fake safe label: bash runs on the host and hard denies still apply. The default ASK already asks for elevated actions; use `--auto` for autonomy or `--sandbox docker` for isolation |

Docker is **not** used automatically even when available — pulling an image unasked is too invasive for a default.

## Update & uninstall

Opening interactive `minicode` (TTY) always checks the registry for a newer
version: when found, MiniCode updates the global installation via **Bun**
(`bun update -g minicode-ai --latest --ignore-scripts`, falling back to
`bun add -g minicode-ai@latest --ignore-scripts` if `minicode-ai` is not yet in
global `bun.lock`), re-reads the installed version via `bun pm ls -g`, and
restarts itself (`MINICODE_AUTO_UPDATE_DONE=1`). On a version mismatch, it
attempts rollback via `bun add -g minicode-ai@<version> --ignore-scripts --exact`;
if restoration fails, the process stops so it never runs a mixed installation.
This only applies to an installed copy (source checkouts / `bun link` are untouched).

Since v0.41 a failed install reports the **step and redacted reason** (ANSI
sequences, tokens/credentials, and URLs carrying credentials are stripped; one
line of at most 300 characters). The **redaction boundary is only those three
categories plus the length/line limit** — not a general secret scrubber. The
runner executes the `bun` binary directly without a shell and with a 60-second
timeout, never invoking `npm`.

In the interactive TUI, the `/update` slash command runs the same update through
a safe terminal handoff: release the alt-screen → update via `bun` → spawn a
restart with `MINICODE_AUTO_UPDATE_DONE=1` → exit. If already latest, opted out,
or failed, the terminal is re-acquired and the result is shown. The command exists
**only in the TUI**; one-shot, `exec`, pipe, and ACP are fail-closed — they
answer "not available" and never spawn any updater from a pipe/CI.

Manual update (always pass `--latest` or `@latest`, because `^0.x.y` in global
`package.json` holds back `0.x` minor bumps):

```bash
bun update -g minicode-ai --latest   # or: bun update -g minicode-ai@latest
# if not yet in global bun.lock: bun add -g minicode-ai@latest
minicode sync          # refresh new models from all providers
minicode pricing sync  # refresh the price cache from models.dev
```

Opt-out: `NO_UPDATE_CHECK=1`, `MINICODE_AUTO_UPDATE=0|false|off`, or `CI=1`.
The internal guard `MINICODE_AUTO_UPDATE_DONE=1` marks the restart produced by
an update so it does not trigger another check/install.

Contributor clone: `cd minicode && git pull && bun install`.

Uninstall = `bun remove -g minicode-ai` (or delete the clone + `bun unlink` if you used a link). Global config stays in `~/.minicode/` until you delete it manually; local config lives in `.minicode/` per repository. Uninstalling never removes state, sessions, memory, or your project files.

## Data locations

- Global config `~/.minicode/config.json` + local `.minicode/config.json` (local is read only with `--allow-local-config` or `MINICODE_ALLOW_LOCAL_CONFIG=1`; merged, local wins, atomic write + chmod 600).
- API keys in the OS keystore or global config — **not** in local `config.json`, because local config is often committed.
- Sessions `.minicode/sessions.db` (WAL; falls back to `~/.minicode/` when the local `.minicode/` does not exist), vector memory `vector.db`, repo-map `.minicode/repomap.json`, traces `.minicode/traces.jsonl`, checkpoints `.minicode/checkpoints/`, trash `.minicode/.trash/`.
- Override the DB home with `MINICODE_HOME` (useful for keeping tests hermetic on POSIX).

## Next

- [Troubleshooting](troubleshooting.md) — when `doctor` is red or the sandbox will not run.
