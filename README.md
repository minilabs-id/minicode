# MiniCode

MiniCode is an open-source terminal coding agent. It runs on MiniCore, a small zero-dependency agent kernel vendored in this repository under `vendor/minicore`, so a checkout is self-contained.

It reads and edits a workspace, runs local tools, and connects to the model providers and MCP/LSP servers you configure. The CLI and TUI are written in TypeScript and run on Bun, with no third-party runtime dependencies.

## Requirements

- Bun >= 1.1.13
- A provider (Base URL + API key) for the models you want to use

## Install

```bash
bun add -g minicode-ai
minicode
```

To update: `bun update -g minicode-ai --latest`, or `/update` inside the TUI. Desktop builds for Windows and Linux are published on the releases page.

## Use

```bash
minicode                         # interactive TUI
minicode "review this change"     # one-shot
minicode exec --json "task"       # JSONL event stream for CI
minicode providers               # list configured providers
```

The first run opens a setup wizard when no provider exists: enter a Base URL and an API key, and MiniCode detects the available models.

## Modes

Two settings shape what the agent may do:

- **WorkMode**: `DISCUSS` (default) investigates and plans without changing files; `BUILD` allows implementation.
- **PermissionMode**: `ASK` (default) only asks approval for elevated actions; `AUTO` runs them directly. Hard denies still apply to both.

Read [Choosing a mode](docs/choosing-mode.md) before granting write or execution access. Prompts and relevant workspace context are sent to the provider you configure; MCP and LSP servers you connect may also receive data or perform external effects. MiniCode adds no telemetry of its own; traces stay local.

## Documentation

The manual lives in [docs/](docs/) (Indonesian, authoritative) and [docs-en/](docs-en/) (English), and is published at [minilabs.id/projects/minicode/docs](https://minilabs.id/projects/minicode/docs/).

Start with [Installation & Quickstart](docs/getting-started.md), then [CLI](docs/cli.md), [Configuration](docs/config.md), and the [Security model](docs/security.md).

## Development

```bash
bun install
bun run dev
```

Checks: `bun x tsc --noEmit`, `bun run lint`, `bun test`. `bun run gate:fast` is the full local gate; [docs/contributing.md](docs/contributing.md) explains the gate order and architecture rules.

## License

MIT. See [LICENSE](LICENSE).
