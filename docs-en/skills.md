# Skills & Hooks

## Skills

A skill is a markdown file with `name` + `description` frontmatter. Global skills live in `~/.minicode/skills/*.md`; repo-local skills in `.minicode/skills/*.md` (recursive; `**/*.md` is also supported) and only load when `--allow-local-config` is enabled:

```markdown
---
name: review
description: Review code changes
---
Review this diff: {{args}}
```

- Body placeholders: `{{args}}` or `$ARGUMENTS` — receives the arguments after the skill name.
- Automatic slug: `My Skill` -> `my-skill`.
- Call it from the TUI or a one-shot prompt: `/review src/a.ts` or `minicode "/review src/a.ts"`.
- Skills appear in the `/` dropdown (grouped with slash commands) and `minicode skills list` shows what is installed.
- **`disable-model-invocation: true`** in the frontmatter = the skill is available ONLY via an explicit `/name` and is excluded from the auto-pick catalogue in the system prompt. For workflows that must not be triggered by the model itself (deploy/release).
- **Sibling assets** (optional, Zed style): the folder `.minicode/skills/<name>/` may hold `scripts/` and `references/` — listed as reading hints after the body is loaded through the `skill` tool (`scripts: check.sh; references: guide.md`), not in the system-prompt catalogue; read by the model via `skill(name, file="references/…")`, NOT executed automatically.
- **Directory packages** (Agent Skills style): `.minicode/skills/<id>/SKILL.md` + `references/` + `scripts/` are supported too, including `references/shared/` subfolders.
- **Chunked reads**: a body over 8,000 chars is not silently cut — the `skill` tool appends `continue with offset=N`; continue with `skill(name, offset=N)`.
- **Frontmatter** supports YAML block scalars (`description: |` or `description: >-`) and normalises the description to one line ≤ 240 chars for the catalogue.

## Pinned external skills

Skills from third-party repos (e.g. `blader/humanizer`, `dietrichgebert/ponytail`, a subset of `addyosmani/agent-skills`) are available through a pinned registry: commit SHA + sha256 per file. No repo clone; no hooks/scripts are imported or executed.

- `minicode skills available` — list external skills + installed status.
- `minicode skills add <id>` — fetch listed files, verify sha256 + size, normalise (`$SKILL_DIR`, strip hooks), atomically write the package to `~/.minicode/skills/<id>/` + `skill.json` provenance.
- `minicode skills verify [<id>]` — compare the installed package with the registry pin.
- `minicode skills remove <id>`, `minicode skills update <id>`.
- **Auto-install on demand**: when a session calls `/name` (TUI/one-shot) or the model calls the `skill` tool for an uninstalled external skill, it is installed automatically (no CLI required). Disable with `MINICODE_SKILLS_AUTOFETCH=0`. Network failure never aborts the session.
- External skills are labelled UNTRUSTED; their body is an instruction still bounded by the permission mode.

## Sub-agent roles (Agent Profile)

`delegate_task(role="…")` uses a role manifest (builtin: `reviewer`, `security-auditor`, `writer`; extras in `~/.minicode/agents/*.md`, local `.minicode/agents/*.md` only with `--allow-local-config`). A role only narrows: mode, tool subset, step/timeout ceilings, plus the role prompt, output contract, per-role skill catalogue (≤ 5), and preloaded role skills (≤ 3,000 chars). The role catalogue is shown to the model in the main prompt.

Important behaviour:

- A skill is **not a tool** — it extends the first prompt, so it is still subject to the same permission mode.
- The `/` dropdown offers builtin commands, driver commands (`/view`/`/mode`/`/undo`/...), and installed skills. `Tab` is NOT autocomplete — it cycles WorkMode (`Shift+Tab` cycles PermissionMode).

## AGENTS.md: project instructions

`/init` creates an `AGENTS.md` for the project you are working on. This file (together with the hierarchical `MEMORY.md`) goes into the system prompt on every run — the right place for build conventions, lint rules, and "do not touch X". Order and details in [Memory](memory-sessions.md).

## Hooks

Hooks are off by default; enable them with `MINICODE_HOOKS=1`.

| Item | Detail |
|---|---|
| Location | Global `~/.minicode/hooks/*.js` + local `.minicode/hooks/*.js` (local only with `--allow-local-config`) |
| Trigger points | `pre-run` and `post-run`; per-tool `tool-pre-<tool>.js` / `tool-post-<tool>.js` (or `-all`) |
| Context | `MINICODE_HOOK_CTX` env (the run's JSON) |
| Sanitisation | Hook env is sanitised without secrets; hooks are skipped when the session is cancelled |

Global + local hooks are merged (they do not pass through an allowlist). Because a hook is arbitrary code outside the permission system, it only runs when `MINICODE_HOOKS=1` and WorkMode is `EXECUTE` (not in `DISCUSS`/`PLAN`); every hook has a 5 s timeout (turn hooks) or 10 s (per-tool hooks) and its env is sanitised. A failed, non-zero, or timed-out hook emits an explicit `[hooks] ...` notice; hooks are fail-open (non-blocking) by default, except `tool-pre` exit 2 which blocks the tool with stderr as the reason. Local hooks are ignored unless `--allow-local-config` is enabled. With `MINICODE_HOOKS_FAIL_CLOSED=1`, a timeout/failed-start of a `tool-pre` hook blocks that tool call only (the reason reaches the model; the turn continues and the model can use another approach) — it never stalls the work. File tools must **not** write into `.minicode/hooks/` (audit 2026-11-12) — hook scripts are created by the operator outside the session, so the model cannot plant a hook that runs immediately. A cloned repo that already contains `.minicode/hooks/*.js` is still untrusted: inspect it before enabling `MINICODE_HOOKS=1` (see [Security](security.md)).

## Next

- [TUI](repl.md) — dropdown + slash commands.
- [Config](config.md) — file locations & config schema.
- [Tools](tools.md) — the capabilities available to skills.
