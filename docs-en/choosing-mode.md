# Choosing a Mode

Three separate axes determine what the agent can and cannot do:

1. **WorkMode** (operating mode) — *how* the agent works: `DISCUSS` (read-only investigation & planning; legacy `PLAN` maps here) or `BUILD` (implementation).
2. **PermissionMode** (approval) — *whether* human permission is needed: `ASK` (default, supervised) or `AUTO` (autonomous).
3. **Tool Access Policy** — *what* is available (scope, configured MCP/LSP, gated tools).

**ASK and AUTO both run on a full-access (full-unrestricted) base.** In `BUILD` (`EXECUTE`), the shell runs host-trusted, file/search/Git/LSP tools may use absolute or relative `..` paths outside the primary workspace without a root grant, narrow git credentials (`GH_TOKEN`/`GITHUB_TOKEN`/`SSH_AUTH_SOCK`) are forwarded, and `agent-browser install` has no separate gate. What separates them is **approval for elevated actions**:

- **Normal actions** (reads/writes/edit/bash inside the workspace, authorised gated tools such as `git_commit`, `git_push`, `delegate_task`, registered MCP) run directly in both **ASK** and **AUTO**.
- **Elevated actions** — paths outside the workspace or an additional root, additional-root aliases, commands blocked by bash-guard (non-hard-deny), allowlist misses, and `agent-browser install` — **ask for approval in ASK** (allow once/always for that action+args/path) and **run directly in AUTO**.

**Hard denies remain un-approvable in both ASK and AUTO:**

- Sensitive files per `SENSITIVE_RE` in `src/policy/jail.ts` (`.env*`, `.ssh/`, private keys, cloud/git credentials, `.minicode/auth.json`, `daemon-endpoint.json`, `daemon-lease.json`, `mcp-schema-pins.json`, etc.).
- Writes to `.minicode/hooks/**`.
- Writes to critical `.minicode/` state (journal, session DB, checkpoints, rewinds, `.trash/`).
- `code_run` without a sandbox backend (`os`/`docker`).
- Bash-guard reasons that protect secrets/system access or cannot be proven statically: sensitive file access, links to sensitive files/owned state, env dumps, credential env references, file/variable uploads to the network, reader wildcards/command substitution/env-expanded targets, redirect targets with env/shell/command/tilde expansion, registry hive export, shadow copy credential access, directory services tool.

**WorkMode `DISCUSS`** keeps the read-only ceiling + workspace jail regardless of PermissionMode: writes/execution are denied and paths outside the workspace are jailed.

Technical details are in [Policy & Sandbox](policy-sandbox.md).

## If your goal is X, use Y

| I want to... | Use | Because |
|---|---|---|
| Understand a repo or draft a plan without mutations | `--work-mode DISCUSS` | Read-only ceiling + workspace jail; write/bash/commit/execution delegation denied at the gate |
| Have the agent make changes | `--work-mode BUILD` (default `ASK`) | Normal/gated actions run directly; elevated actions (outside paths, extra roots, bash-guard/allowlist, browser install) ask approval; hard denies still apply |
| Supervise risky actions | `--work-mode BUILD` (default `ASK`) | The default already asks for elevated actions; answer `always` only for an assessed action/path/args |
| Automation/CI without a human | `--work-mode BUILD --auto` (or default `DISCUSS` for reads) | Autonomous with no prompt that can hang; headless `ask_user` is denied and directed to `submit_result.blocked_on_user`; unconfigured MCP is denied |
| Full autonomy on your own machine | `--work-mode BUILD --auto` + `--sandbox docker` (or OS) + `--budget` | No prompts, but sensitive/hooks/critical-state hard denies remain; the sandbox adds real execution isolation |
| Full access under supervision | `--work-mode BUILD --ask` | The base access is already full; every elevated action requests human approval |

## Rule of thumb

1. **A new session starts in `DISCUSS`+`ASK`** for read-only investigation/planning without touching files or git; choose `BUILD` explicitly when you want implementation. `AUTO` is opt-in via `--auto`, `/mode auto`, or `Shift+Tab` (legacy `--allow-all`/`-y` profiles and `/unrestric on` also map to `AUTO`); `ASK` governs approval only and does not change the WorkMode ceiling.
2. **ASK for unfamiliar territory** — someone else's repo, commands outside the workspace you do not yet understand. Answer `always` only for the specific action/path/args you have assessed. Normal actions inside the workspace are not asked.
3. **AUTO is not "unbounded"** — hard denies still reject secrets, hooks, critical state, unsandboxed `code_run`, and bash-guard patterns protecting secrets/system access. Unauthorised capabilities (unconfigured MCP, unknown tools) are denied with a reason. `ask_user` is a separate operator question channel available in both ASK and AUTO when an interactive operator is attached (max 5 per turn); headless stays denied and is directed to `submit_result.blocked_on_user`.
4. **Gated tools run without prompts in both ASK and AUTO** when authorised: `git_commit`, `git_push`, `git_restore`, `git_checkout`, `lsp_rename`, `lsp_code_action`, `delegate_task`, and registered MCP. Under ASK, `delegate_task` is not forced to `explore`; the child follows the parent WorkMode.
5. **Legacy profiles are internal/compatibility only**: `readonly`/`plan`/`allowlist` normalise to `ASK`; `allow-all`/`unrestricted` to `AUTO`. `--allow-all`/`--allowlist` are deprecated legacy access profiles, not approval axes. The hidden TUI command `/unrestric [on|off]` is now an alias: `on` → `AUTO`, `off` → `ASK`. There is no longer a special `UNRESTRICTED` mode in the UI/CLI.

## Honest trade-offs

- More autonomy means faster work and a larger blast radius when the model misunderstands. Under modern ASK/AUTO the model can reach files outside the workspace and run a host shell; **there is no longer a silent workspace fence limiting that**. Use `DISCUSS`, `ASK`, sandbox, and WorkMode deliberately.
- Hard denies are not a sandbox: bash-guard is static analysis over a Turing-complete language. Arbitrary code (e.g. `node script.js`) can write sensitive files or hooks directly via `fs`; `MINICODE_HOOKS=1` remains an operator decision. Use `--sandbox docker`/OS for real isolation.
- External text remains untrusted; hard denies do not make the model wiser — they only constrain what can happen.
- Change modes any time: a start flag, `Tab`/`Shift+Tab`, or `/mode` while the TUI is running.

## Next

- [Security](security.md) — what each layer enforces.
- [Policy & Sandbox](policy-sandbox.md) — precise semantics table + guard evidence.
- [Automation & CI](exec.md) — headless limits.
- [CLI](cli.md) — WorkMode/PermissionMode flag reference.
