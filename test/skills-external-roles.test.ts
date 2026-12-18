// Phase A/B/C: Agent Profile + skill eksternal ber-pin. Hermetic: tmp home,
// tmp cwd, tanpa network (installer diuji lewat file lokal + registry), tanpa
// menyentuh skill global mesin.

import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  applyRoleCeilings,
  BUILTIN_ROLES,
  loadRoles,
  outputContract,
  preloadRoleSkills,
  roleByName,
  rolesToSystemPrompt,
} from "../src/agents/roles.ts"
import { buildSystemPrompt } from "../src/policy/context.ts"
import {
  invalidateSkillCache,
  isListedSkillAsset,
  loadSkills,
  parseFrontmatter,
  roleSkillsCatalog,
  type Skill,
  skillsForRole,
} from "../src/skills/loader.ts"
import { __resetSkillToolState, skillTool } from "../src/tools/skill.ts"

const dirs: string[] = []
const prevHome = process.env.MINICODE_HOME

function tmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(d)
  return d
}

afterEach(() => {
  __resetSkillToolState()
  invalidateSkillCache()
  if (prevHome === undefined) delete process.env.MINICODE_HOME
  else process.env.MINICODE_HOME = prevHome
  for (const d of dirs.splice(0)) {
    try {
      rmSync(d, { recursive: true, force: true })
    } catch {}
  }
})

/** Pasang home skrip dengan paket direktori <id>/SKILL.md + references bersarang. */
function makeHome(opts: { blockScalar?: boolean } = {}): string {
  const home = tmp("mc-role-home-")
  const pkg = join(home, ".minicode", "skills", "review-kit")
  mkdirSync(join(pkg, "references", "shared"), { recursive: true })
  const frontmatter = opts.blockScalar
    ? "---\nname: review-kit\ndescription: >-\n  Review kit\n  multi baris\n---\n"
    : "---\nname: review-kit\ndescription: Review kit\n---\n"
  writeFileSync(
    join(pkg, "SKILL.md"),
    `${frontmatter}# Review Kit\n${"baris panduan review\n".repeat(500)}TAIL_MARKER`,
  )
  writeFileSync(join(pkg, "references", "shared", "checklist.md"), "# Checklist\n- item satu\n")
  writeFileSync(
    join(pkg, "skill.json"),
    JSON.stringify({
      repo: "example/review-kit",
      ref: "abcdef0123456789",
      license: "MIT",
      description: "Review kit",
    }),
  )
  process.env.MINICODE_HOME = home
  invalidateSkillCache()
  return home
}

function ctx(cwd: string, sessionId = "s-role") {
  return { cwd, sessionId, permissionMode: "auto", signal: new AbortController().signal } as never
}

// ── Frontmatter block scalar + normalisasi deskripsi ──

describe("skill loader: frontmatter block scalar + paket direktori", () => {
  test("description YAML `>-` dan `|` tidak lagi terbaca literal '>-'", () => {
    const folded = parseFrontmatter(
      "---\nname: x\ndescription: >-\n  baris satu\n  baris dua\n---\nbody",
    )
    expect(folded.meta.description).toBe("baris satu baris dua")
    const literal = parseFrontmatter("---\ndescription: |\n  baris satu\n  baris dua\n---\nbody")
    expect(literal.meta.description).toBe("baris satu\nbaris dua")
    expect(folded.body).toBe("body")
  })

  test("paket direktori <id>/SKILL.md dimuat + aset references bersarang terdaftar", async () => {
    makeHome({ blockScalar: true })
    const all = await loadSkills(process.cwd())
    const kit = all.find((s) => s.name === "review-kit")
    expect(kit).toBeDefined()
    expect(kit!.description).toBe("Review kit multi baris")
    expect(kit!.body).toContain("# Review Kit")
    expect(kit!.source).toBe("external")
    expect(kit!.sourceLabel).toContain("example/review-kit@")
    expect(kit!.assets.references).toContain("shared/checklist.md")
    expect(isListedSkillAsset(kit!, "references/shared/checklist.md")).toBe(true)
    expect(isListedSkillAsset(kit!, "references/../SKILL.md")).toBe(false)
    expect(isListedSkillAsset(kit!, "scripts/evil.sh")).toBe(false)
  })

  test("katalog skill tetap 1 baris per skill walau deskripsi multiline", async () => {
    makeHome({ blockScalar: true })
    const all = await loadSkills(process.cwd())
    const kit = all.find((s) => s.name === "review-kit")!
    expect(kit.description).not.toContain("\n")
    expect(kit.description.length).toBeLessThanOrEqual(240)
  })
})

// ── Tool skill: chunked read + baca aset ber-jail ──

describe("tool skill: baca bertahap + aset", () => {
  test("body > 8k dibaca bertahap lewat offset, bukan dipotong buta", async () => {
    makeHome()
    const cwd = process.cwd()
    const first = (await skillTool.execute({ name: "review-kit" }, ctx(cwd))) as string
    expect(first).toContain("continue with offset=")
    expect(first).toContain("[skill review-kit")
    const m = first.match(/continue with offset=(\d+)/)
    expect(m).toBeTruthy()
    const next = (await skillTool.execute(
      { name: "review-kit", offset: Number(m![1]) },
      ctx(cwd),
    )) as string
    expect(next).toContain("resumed at offset")
    expect(next).toContain("TAIL_MARKER")
  })

  test("file aset terdaftar boleh dibaca; path traversal ditolak", async () => {
    makeHome()
    const cwd = process.cwd()
    const out = (await skillTool.execute(
      { name: "review-kit", file: "references/shared/checklist.md" },
      ctx(cwd),
    )) as string
    expect(out).toContain("asset references/shared/checklist.md")
    expect(out).toContain("item satu")
    await expect(
      skillTool.execute({ name: "review-kit", file: "../../../etc/passwd" }, ctx(cwd)),
    ).rejects.toThrow(/not a listed asset/)
    await expect(
      skillTool.execute({ name: "review-kit", file: "references/tidak-ada.md" }, ctx(cwd)),
    ).rejects.toThrow(/not a listed asset/)
  })
})

// ── Agent Profile: manifest, narrowing, katalog ──

describe("agent roles: builtin + narrowing + skill scoping", () => {
  test("tiga role builtin tersedia dan role tak dikenal ditolak", async () => {
    process.env.MINICODE_HOME = tmp("mc-role-empty-")
    const roles = await loadRoles({ cwd: tmp("mc-role-cwd-") })
    expect(roles.map((r) => r.name)).toEqual(
      expect.arrayContaining(["reviewer", "security-auditor", "writer"]),
    )
    expect(roleByName(roles, "reviewer")?.mode).toBe("explore")
    expect(roleByName(roles, "nope")).toBeUndefined()
  })

  test("role hanya mempersempit: mode/langkah/timeout tidak boleh melebar", () => {
    const reviewer = BUILTIN_ROLES.find((r) => r.name === "reviewer")!
    // Pemanggil minta plan + langkah 500 → role explore + ceiling 48.
    const narrowed = applyRoleCeilings(reviewer, {
      mode: "plan",
      maxSteps: 500,
      timeoutMs: 900_000,
      forcedExplore: false,
    })
    expect(narrowed.mode).toBe("explore")
    expect(narrowed.maxSteps).toBe(48)
    expect(narrowed.timeoutMs).toBe(300_000)
    // Pemanggil lebih ketat → nilai pemanggil dipakai.
    const stricter = applyRoleCeilings(reviewer, {
      mode: "explore",
      maxSteps: 10,
      timeoutMs: 60_000,
      forcedExplore: false,
    })
    expect(stricter.maxSteps).toBe(10)
    expect(stricter.timeoutMs).toBe(60_000)
    // forcedExplore selalu menang.
    const forced = applyRoleCeilings(reviewer, { mode: "plan", forcedExplore: true })
    expect(forced.mode).toBe("explore")
  })

  test("katalog role parent maksimal 8 baris 1 baris/role", () => {
    const prompt = rolesToSystemPrompt(BUILTIN_ROLES)
    expect(prompt).toContain("# Available sub-agent roles")
    const lines = prompt.split("\n").filter((l) => l.startsWith("- "))
    expect(lines.length).toBeLessThanOrEqual(8)
    expect(lines.length).toBeGreaterThanOrEqual(3)
  })

  test("skill per role dibatasi (≤5) + preload ber-cap 3.000 char", async () => {
    const skills: Skill[] = [
      {
        name: "code-review-and-quality",
        description: "x".repeat(500),
        body: "A".repeat(10_000),
        path: "/a.md",
        manualOnly: false,
        assets: { scripts: [], references: [] },
      },
      {
        name: "unrelated-skill",
        description: "tidak untuk role",
        body: "B".repeat(100),
        path: "/b.md",
        manualOnly: false,
        assets: { scripts: [], references: [] },
      },
    ]
    const reviewer = BUILTIN_ROLES.find((r) => r.name === "reviewer")!
    const scoped = skillsForRole(skills, reviewer)
    expect(scoped.map((s) => s.name)).toEqual(["code-review-and-quality"])
    const catalog = roleSkillsCatalog(skills, reviewer)
    expect(catalog).toContain("/code-review-and-quality")
    expect(catalog).not.toContain("unrelated-skill")
    expect(catalog.split("\n").filter((l) => l.startsWith("- ")).length).toBeLessThanOrEqual(5)
    const preload = preloadRoleSkills(skills, reviewer)
    expect(preload).toContain("# Preloaded skill: code-review-and-quality")
    expect(preload.length).toBeLessThanOrEqual(3_200)
  })

  test("output contract menyebut format yang bisa diverifikasi", () => {
    expect(outputContract("findings", "security-auditor")).toContain("[FINDING]")
    expect(outputContract("prose", "writer")).toContain("rewritten text")
    expect(outputContract("patch", "implementer")).toContain("diff")
  })

  test("role lokal dari .minicode/agents hanya dengan allowLocal", async () => {
    const home = tmp("mc-role-local-home-")
    process.env.MINICODE_HOME = home
    const cwd = tmp("mc-role-project-")
    mkdirSync(join(cwd, ".minicode", "agents"), { recursive: true })
    writeFileSync(
      join(cwd, ".minicode", "agents", "custom.md"),
      "---\nname: custom-role\ndescription: Custom\ndisable-model-invocation: false\n---\nPrompt custom.",
    )
    const without = await loadRoles({ cwd, allowLocal: false })
    expect(without.some((r) => r.name === "custom-role")).toBe(false)
    const withLocal = await loadRoles({ cwd, allowLocal: true })
    expect(withLocal.find((r) => r.name === "custom-role")?.source).toBe("local")
  })
})

// ── Prompt berlapis: katalog tidak boleh men-drop data ──

describe("buildSystemPrompt: katalog sebagai lapisan terpisah", () => {
  test("katalog besar dipangkas, AGENTS.md + MEMORY tetap hadir", async () => {
    const dir = tmp("mc-parts-")
    mkdirSync(join(dir, ".minicode"), { recursive: true })
    writeFileSync(join(dir, "AGENTS.md"), "# Aturan\nAGENTS_PENTING_MARKER\n")
    writeFileSync(join(dir, ".minicode", "MEMORY.md"), "- MEMORY_PENTING_MARKER\n")
    const base = await buildSystemPrompt({ cwd: dir, maxChars: 8_000 })
    const withCatalog = await buildSystemPrompt({
      cwd: dir,
      maxChars: 8_000,
      parts: {
        catalog: `\n# Available skills\n${`- /skill-${"x".repeat(80)}: deskripsi\n`}`.repeat(60),
      },
    })
    expect(withCatalog.length).toBeLessThanOrEqual(8_000)
    expect(withCatalog).toContain("AGENTS_PENTING_MARKER")
    expect(withCatalog).toContain("MEMORY_PENTING_MARKER")
    expect(withCatalog).toContain("# Available skills")
    // Katalog yang dipangkas diberi penanda, bukan hilang diam-diam.
    expect(withCatalog).toContain("catalog truncated")
    expect(base).not.toContain("# Available skills")
  })
})
