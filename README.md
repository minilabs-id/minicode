# MiniCode

MiniCode is an open-source terminal coding agent built on the vendored MiniCore kernel (host-editable since v0.16.0). It has zero third-party runtime dependencies (`Bun >= 1.1.13` is the only runtime; test/lint tools live in `devDependencies`). It inspects and edits a workspace, runs local tools, and connects to the AI providers and MCP/LSP servers you configure.

Interactive sessions run as a fullscreen TUI with the chat as a centred middle column (120 columns at the 120-column threshold, narrowing to 50% at 200 and then following 50%, footer/composer centred with it; full width below the threshold) — there is no right sidebar. Tool lines, the `✦` agent aggregate, findings and the `+ thinking` marker live in the chat; `/expand` is gone. Since v0.35 the tool recap is a committed category-count row at the end of each narration (no symbol prefix since v0.41; cumulative at turn end) and `› …` activity labels use the OS locale, while narration keeps your `/lang` language. Since v0.36 the composer is at most 2 rows tall, the `/` dropdown is an overlay inside the same frame, and prompt/cursor width is capped by `composerWidth()`. One-shot and automation runs flow to the shell scrollback or a machine-readable JSONL stream. Every tool action is visible in the ledger, file changes are jailed to the workspace, and sensitive actions are gated behind your permission. Prompts and relevant workspace context are sent to the provider you configure; MCP and LSP servers may receive data or perform external effects. MiniCode itself sends no telemetry — traces are local-only (`MINICODE_TELEMETRY=0` to disable).

## Install

Requires Bun >=1.1.13 for development, local execution, and the published CLI:

```bash
bun add -g minicode-ai
minicode
```

Update manually with `bun update -g minicode-ai --latest` (or run `/update` inside the TUI).

### Desktop installers (Windows and Linux)

Download MiniCode Desktop from the [MiniCode page on MiniLabs](https://minilabs.id/projects/minicode/).

- **Windows x64 (recommended):** download the [single-file installer](https://github.com/minilabs-id/minicode/releases/latest/download/win-x64-MiniCode-Headless-Setup.exe) and run it. It needs internet access, installs for the current user without an installer window or admin access, and does not open the app automatically. Launch MiniCode after installation.
- **Windows x64 (GUI/offline fallback):** download [`win-x64-MiniCode-Setup.zip`](https://github.com/minilabs-id/minicode/releases/latest/download/win-x64-MiniCode-Setup.zip), extract the whole ZIP, then run `MiniCode-Setup.exe` from the extracted folder. The executable needs the adjacent payload files; do not run a standalone copy of the EXE.
- **Linux x64:** download `linux-x64-MiniCode-Setup.tar.gz`, extract it, then run `./installer` from the extracted folder.

Desktop installers are published for Windows and Linux. The CLI remains installable through Bun.

To run from a clone:

```bash
git clone https://github.com/minilabs-id/minicode.git
cd minicode
bun install
bun run dev
```

## Common commands

```bash
minicode                         # interactive TUI
minicode "review this change"   # one-shot task
minicode providers               # inspect configured providers
minicode exec "task" --json      # machine-readable event stream
```

WorkMode controls how the agent works (`DISCUSS` is read-only + jailed; `BUILD` is full implementation). PermissionMode is `ASK` (default) or `AUTO` (opt-in via `--auto`): both run on a full-access base, and `ASK` only asks approval for elevated actions (outside paths, extra roots, non-hard-deny bash-guard/allowlist, browser install). Sensitive files, hooks/critical state, and unsandboxed `code_run` stay hard-denied in both. Read [Choosing a mode](docs/choosing-mode.md) before granting write or execution access. `--sandbox docker` requests an isolated container for shell execution; the [security guide](docs/security.md) explains the remaining boundaries.

## Documentation

The full manual lives in [`docs/`](docs/) and is rendered at [minilabs.id/projects/minicode/docs](https://minilabs.id/projects/minicode/docs/). Quick links:

- [Documentation index](docs/README.md) and [full navigation](docs/SUMMARY.md)
- [Installation](docs/getting-started.md) · [Quickstart](docs/getting-started.md) · [CLI](docs/cli.md) · [TUI](docs/repl.md)
- [Configuration and providers](docs/config.md) · [Environment variables](docs/environment.md) · [Tools](docs/tools.md)
- [Security model](docs/security.md) · [Policy and sandbox](docs/policy-sandbox.md)
- [Architecture and repository map](docs/architecture.md)
- [Contributing](docs/contributing.md) · [Release history](https://github.com/minilabs-id/minicode/releases)

## Development checks

```bash
bun x tsc --noEmit
bun run lint
bun test
bun run gate:coverage
bun run gate:pack
```

The five commands above are the minimum local gate; `bun run gate:fast` is the canonical full set (tsc, lint, test, coverage, pack, bash, bench:smoke, audit:harness, and gate:telemetry).

The repository's agent instructions define the required gate order and architecture constraints. Do not treat historical audit reports as current gate results; use a report only for its recorded checkpoint and scope.

## License

MIT. See [LICENSE](LICENSE).
