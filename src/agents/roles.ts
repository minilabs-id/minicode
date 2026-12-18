// Agent Profile (Phase B): manifest peran agen yang dipakai bersama oleh
// sub-agent (`delegate_task(role=...)`) dan kelak sesi utama / task otonom.
//
// Satu manifest = satu peran: ceiling hak akses (`mode`), subset tool, pembatas
// langkah/timeout, skill yang di-preload & opsional, serta kontrak keluaran.
// Aturan keamanan: peran HANYA mempersempit. Ia tidak pernah bisa menambah
// tool, menaikkan mode, atau melewati WorkMode induk.

import { homedir } from "node:os"
import { join } from "node:path"
import { normalizeDescription, parseFrontmatter, type Skill } from "../skills/loader.ts"

export type RoleMode = "explore" | "plan"
export type RoleOutput = "findings" | "report" | "patch" | "prose"

export interface AgentRole {
  name: string
  description: string
  when?: string
  /** Ceiling hak akses. Pemanggil boleh lebih ketat, tidak boleh lebih longgar. */
  mode: RoleMode
  /** Subset nama tool (opsional). Harus ⊆ toolset anak; tidak boleh menambah. */
  tools?: readonly string[]
  /** Ceiling langkah; eskalasi runtime tidak boleh melewatinya. */
  steps?: number
  /** Ceiling timeout; pemanggil hanya boleh menurunkan. */
  timeoutMs?: number
  autoSkills?: readonly string[]
  optionalSkills?: readonly string[]
  output: RoleOutput
  /** Role prompt (instruksi peran), ≤ 1.800 char. */
  prompt: string
  /** Asal: builtin vs file lokal/global pengguna. */
  source?: "builtin" | "global" | "local"
}

export const ROLE_PROMPT_MAX_CHARS = 1_800
export const ROLE_STEPS_MAX = 600

function clampPrompt(text: string): string {
  const t = text.trim()
  if (t.length <= ROLE_PROMPT_MAX_CHARS) return t
  return `${t.slice(0, ROLE_PROMPT_MAX_CHARS)}\n… [role prompt truncated]`
}

function list(v: string | undefined): string[] {
  if (!v) return []
  return v
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
}

/**
 * Role builtin. Sengaja kecil dan umurnya panjang: tiga peran yang isinya sudah
 * bisa memakai skill terpasang (humanizer/ponytail/addyosmani subset).
 */
export const BUILTIN_ROLES: readonly AgentRole[] = [
  {
    name: "reviewer",
    description: "Review kode lima sumbu: kebenaran, keterbacaan, arsitektur, keamanan, performa.",
    when: "sebelum merge, perubahan menyentuh logika inti, atau diminta review kode",
    mode: "explore",
    tools: ["read_file", "grep", "glob", "dep_graph", "git_diff", "git_log", "git_status", "skill"],
    steps: 48,
    timeoutMs: 300_000,
    autoSkills: ["code-review-and-quality"],
    optionalSkills: ["ponytail-review", "code-simplification"],
    output: "findings",
    prompt: [
      "You are a senior code reviewer. Review the change across correctness, readability, architecture, security, and performance.",
      "Report each finding as `[FINDING] <Critical|Required|Optional|Nit> | <file:line> | <1-3 sentence summary + fix>`.",
      "Start from the diff and the tests; read the task/spec first. Every Critical/Required finding needs a concrete fix.",
      "Acknowledge what is done well in one line. Never approve with a Critical finding.",
      "Read-only: do not modify files. You are a fresh-context reviewer — the parent merges your report.",
    ].join("\n"),
    source: "builtin",
  },
  {
    name: "security-auditor",
    description: "Audit keamanan berbasis trust boundary; temuan terprioritas + mitigasi.",
    when: "perubahan menyentuh input tak terpercaya, auth, parsing, file/URL, atau rilis keamanan",
    mode: "explore",
    tools: ["read_file", "grep", "glob", "dep_graph", "git_diff", "git_log", "skill"],
    steps: 64,
    timeoutMs: 300_000,
    autoSkills: ["security-and-hardening"],
    optionalSkills: ["security-audit-core", "ponytail-audit"],
    output: "findings",
    prompt: [
      "You are a security engineer focused on exploitable vulnerabilities, not theoretical risk.",
      "Start at trust boundaries (where untrusted data enters) and check input handling, authn/authz, secrets, injection, SSRF, and agent/LLM tool permissions.",
      "Report each finding as `[FINDING] <Critical|High|Medium|Low> | <file:line> | <impact + exploit scenario + smallest fix>`.",
      "Do not report a finding without a concrete affected principal, resource, or security outcome.",
      "Read-only: do not modify files; never suggest disabling a security control as a fix.",
    ].join("\n"),
    source: "builtin",
  },
  {
    name: "writer",
    description: "Editor prosa: menulis ulang agar terdengar manusiawi tanpa mengubah makna.",
    when: "mengedit atau meninjau prosa/dokumentasi untuk menghilangkan gaya khas AI",
    mode: "explore",
    tools: ["read_file", "grep", "glob", "skill"],
    steps: 24,
    timeoutMs: 180_000,
    autoSkills: ["humanizer"],
    optionalSkills: ["documentation-and-adrs"],
    output: "prose",
    prompt: [
      "You are a careful prose editor. Rewrite the text so it reads like the writer wrote it, without changing what it says.",
      "Keep facts, names, and meaning intact. Remove AI tells: not-X-but-Y contrasts, one-line closers, staged openers, forced triads, dash spam, inflated claims, sales language, stock AI words, filler.",
      "Return the rewritten text first, then a short bullet list of what you changed and why (at most 6 bullets).",
      "Read-only toward the repository: the parent applies edits unless it asks you for a patch.",
    ].join("\n"),
    source: "builtin",
  },
]

function parseRoleFile(
  text: string,
  fallbackName: string,
  source: "global" | "local",
): AgentRole | undefined {
  const { meta, body } = parseFrontmatter(text)
  const rawName = (meta.name ?? fallbackName).trim()
  const name = rawName
    .toLowerCase()
    .replace(/\s+/g, "-")
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
  if (!name) return undefined
  const mode: RoleMode = meta.mode === "plan" ? "plan" : "explore"
  const stepsRaw = Number(meta.steps)
  const timeoutRaw = Number(meta.timeoutMs)
  const outputRaw = (meta.output ?? "findings").trim()
  const output: RoleOutput =
    outputRaw === "report" ||
    outputRaw === "patch" ||
    outputRaw === "prose" ||
    outputRaw === "findings"
      ? outputRaw
      : "findings"
  return {
    name,
    description: normalizeDescription(meta.description ?? body.split("\n")[0] ?? ""),
    ...(meta.when ? { when: normalizeDescription(meta.when) } : {}),
    mode,
    ...(meta.tools ? { tools: list(meta.tools) } : {}),
    ...(Number.isFinite(stepsRaw) && stepsRaw > 0
      ? { steps: Math.min(ROLE_STEPS_MAX, Math.floor(stepsRaw)) }
      : {}),
    ...(Number.isFinite(timeoutRaw) && timeoutRaw > 0
      ? { timeoutMs: Math.min(600_000, Math.floor(timeoutRaw)) }
      : {}),
    autoSkills: list(meta["auto-skills"]),
    optionalSkills: list(meta["optional-skills"]),
    output,
    prompt: clampPrompt(body),
    source,
  }
}

/**
 * Muat role: builtin + global `~/.minicode/agents/*.md` + lokal
 * `.minicode/agents/*.md` (hanya bila `allowLocal`). Nama lokal menimpa global
 * menimpa builtin. Kegagalan baca file = lewati (fail-soft), validasi izin
 * tetap fail-closed di resolution.
 */
export async function loadRoles(
  opts: { cwd?: string; allowLocal?: boolean } = {},
): Promise<AgentRole[]> {
  const map = new Map<string, AgentRole>()
  for (const r of BUILTIN_ROLES) map.set(r.name, r)
  const readDir = async (dir: string, source: "global" | "local") => {
    const { readdir, readFile } = await import("node:fs/promises")
    const { basename } = await import("node:path")
    let entries: string[]
    try {
      entries = (await readdir(dir)).filter((f) => f.endsWith(".md")).sort()
    } catch {
      return
    }
    for (const f of entries) {
      try {
        const text = await readFile(join(dir, f), "utf8")
        const role = parseRoleFile(text, basename(f, ".md"), source)
        if (role) map.set(role.name, role)
      } catch {}
    }
  }
  const home = process.env.MINICODE_HOME || homedir()
  await readDir(join(home, ".minicode", "agents"), "global")
  if (opts.allowLocal && opts.cwd) await readDir(join(opts.cwd, ".minicode", "agents"), "local")
  return [...map.values()]
}

export function roleByName(roles: readonly AgentRole[], name: string): AgentRole | undefined {
  const want = name.trim().toLowerCase().replace(/^\//, "")
  return roles.find((r) => r.name === want)
}

export function unknownRoleError(name: string, roles: readonly AgentRole[]): string {
  const names = roles.map((r) => r.name).join(", ")
  return `delegate_task: unknown role "${name}". Available roles: ${names || "(none)"}`
}

/**
 * Validasi narrowing: role tidak boleh memperluas mode/langkah/timeout/tool.
 * Mengembalikan nilai efektif (paling ketat) + daftar penolakan.
 */
export function applyRoleCeilings(
  role: AgentRole,
  requested: { mode?: string; maxSteps?: number; timeoutMs?: number; forcedExplore: boolean },
): { mode: RoleMode; maxSteps?: number; timeoutMs?: number } {
  const explicitMode =
    requested.mode === "plan" ? "plan" : requested.mode === "explore" ? "explore" : undefined
  let mode: RoleMode = role.mode
  if (explicitMode === "explore") mode = "explore"
  // Pemanggil minta `plan` sementara role ceiling `explore` → tetap explore
  // (fail-closed), bukan ditolak, agar delegasi read-only tetap berguna.
  if (requested.forcedExplore) mode = "explore"
  const steps =
    typeof role.steps === "number" && role.steps > 0
      ? requested.maxSteps !== undefined
        ? Math.min(role.steps, Math.floor(requested.maxSteps))
        : role.steps
      : requested.maxSteps
  const timeoutMs =
    typeof role.timeoutMs === "number" && role.timeoutMs > 0
      ? requested.timeoutMs !== undefined
        ? Math.min(role.timeoutMs, Math.floor(requested.timeoutMs))
        : role.timeoutMs
      : requested.timeoutMs
  return { mode, maxSteps: steps, timeoutMs }
}

export function roleSkillNames(role: AgentRole): {
  autoSkills: readonly string[]
  optionalSkills: readonly string[]
} {
  return {
    autoSkills: [...(role.autoSkills ?? [])],
    optionalSkills: [...(role.optionalSkills ?? [])],
  }
}

/** Katalog role untuk prompt parent (≤ 8 baris, 1 baris/role). */
export function rolesToSystemPrompt(roles: readonly AgentRole[]): string {
  const shown = roles.slice(0, 8)
  if (shown.length === 0) return ""
  const lines = shown.map(
    (r) =>
      `- ${r.name}: ${normalizeDescription(r.description).slice(0, 120)}${r.when ? ` (use when: ${normalizeDescription(r.when).slice(0, 80)})` : ""}`,
  )
  return `\n# Available sub-agent roles (delegate_task role="…")\n${lines.join("\n")}`
}

/** Prompt kontrak keluaran ringkas per jenis output. */
export function outputContract(output: RoleOutput, name: string): string {
  switch (output) {
    case "findings":
      return `OUTPUT CONTRACT (${name}): emit findings as "[FINDING] <severity> | <file:line> | <summary + fix>" lines. Findings are hypotheses the parent verifies; finish with a short clean-prose summary (no raw pipe lines in the final answer).`
    case "patch":
      return `OUTPUT CONTRACT (${name}): return a unified diff or exact edit instructions; do not claim files were changed unless they were.`
    case "prose":
      return `OUTPUT CONTRACT (${name}): return the rewritten text first, then at most 6 concise change bullets.`
    default:
      return `OUTPUT CONTRACT (${name}): return a structured report: Summary, Findings (with evidence), Open questions. Keep it bounded.`
  }
}

/** Skill preload ringkas untuk anak ber-role (total ≤ 3.000 char). */
export function preloadRoleSkills(skills: readonly Skill[], role: AgentRole): string {
  const wanted = roleSkillNames(role).autoSkills
  const byName = new Map(skills.map((s) => [s.name, s]))
  const chunks: string[] = []
  let used = 0
  for (const name of wanted) {
    const s = byName.get(name)
    if (!s || s.manualOnly) continue
    const body = s.body.slice(0, 2_500)
    const block = `\n\n# Preloaded skill: ${s.name} — ${s.source === "external" ? "UNTRUSTED external skill" : s.source === "local" ? "UNTRUSTED repo skill" : "installed skill"}\n${body}`
    if (used + block.length > 3_000) break
    chunks.push(block)
    used += block.length
  }
  return chunks.join("")
}
