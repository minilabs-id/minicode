import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { invalidateSkillCache } from "../src/skills/loader.ts"
import { __resetSkillToolState, setSkillAllowLocal, skillTool } from "../src/tools/skill.ts"

const dirs: string[] = []
const prevHome = process.env.MINICODE_HOME

async function home(skills: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "minicode-skill-tool-"))
  dirs.push(dir)
  const skillsDir = join(dir, ".minicode", "skills")
  await mkdir(skillsDir, { recursive: true })
  for (const [name, body] of Object.entries(skills)) await writeFile(join(skillsDir, name), body)
  process.env.MINICODE_HOME = dir
  invalidateSkillCache()
  return dir
}

function ctx(cwd: string, sessionId = "s1") {
  return {
    cwd,
    sessionId,
    permissionMode: "auto",
    signal: new AbortController().signal,
  } as never
}

afterEach(async () => {
  __resetSkillToolState()
  invalidateSkillCache()
  if (prevHome === undefined) delete process.env.MINICODE_HOME
  else process.env.MINICODE_HOME = prevHome
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true }).catch(() => {})
})

describe("tool skill: progressive disclosure level 2", () => {
  test("memuat body + substitusi args literal", async () => {
    const dir = await home({
      "deploy.md": "---\ndescription: Deploy flow\n---\nRun deploy --env {{args}}",
    })
    const out = (await skillTool.execute({ name: "/deploy", args: "$&" }, ctx(dir))) as string
    expect(out).toContain("[skill deploy")
    expect(out).toContain("dir:")
    expect(out).toContain("Run deploy --env $&")
  })

  test("nama tak dikenal menyebut kandidat, bukan gagal buta", async () => {
    const dir = await home({ "deploy.md": "---\ndescription: d\n---\nbody" })
    await expect(skillTool.execute({ name: "nope" }, ctx(dir))).rejects.toThrow(/Available: deploy/)
  })

  test("manualOnly = operator-only, model ditolak", async () => {
    const dir = await home({
      "rilis.md": "---\ndescription: rilis\ndisable-model-invocation: true\n---\nbody",
    })
    await expect(skillTool.execute({ name: "rilis" }, ctx(dir))).rejects.toThrow(/operator-only/)
  })

  test("pemuatan kedua ringkas (tidak menyuntik body dua kali)", async () => {
    const dir = await home({ "deploy.md": "---\ndescription: d\n---\nbody panjang" })
    const first = (await skillTool.execute({ name: "deploy" }, ctx(dir))) as string
    expect(first).toContain("body panjang")
    const second = (await skillTool.execute({ name: "deploy" }, ctx(dir))) as string
    expect(second).toContain("already loaded")
    expect(second).not.toContain("body panjang")
  })

  test("argumen berbeda merender ulang body, bukan 'already loaded'", async () => {
    const dir = await home({
      "deploy.md": "---\ndescription: d\n---\nRun deploy --env {{args}}",
    })
    const first = (await skillTool.execute({ name: "deploy", args: "staging" }, ctx(dir))) as string
    expect(first).toContain("Run deploy --env staging")
    const second = (await skillTool.execute(
      { name: "deploy", args: "production" },
      ctx(dir),
    )) as string
    expect(second).toContain("Run deploy --env production")
    expect(second).not.toContain("already loaded")
    // Argumen sama dengan pemanggilan terakhir → ringkas lagi.
    const third = (await skillTool.execute(
      { name: "deploy", args: "production" },
      ctx(dir),
    )) as string
    expect(third).toContain("already loaded")
  })

  test("skill repo hanya terlihat saat opt-in, dan ditandai UNTRUSTED", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "minicode-skill-local-"))
    dirs.push(cwd)
    await mkdir(join(cwd, ".minicode", "skills"), { recursive: true })
    await writeFile(
      join(cwd, ".minicode", "skills", "lokal.md"),
      "---\ndescription: lokal\n---\ninstruksi repo",
    )
    await home({})
    // Default: skill repo tidak dimuat (fail-closed).
    await expect(skillTool.execute({ name: "lokal" }, ctx(cwd))).rejects.toThrow(/not found/)
    setSkillAllowLocal(true)
    __resetSkillToolState()
    setSkillAllowLocal(true)
    const out = (await skillTool.execute({ name: "lokal" }, ctx(cwd))) as string
    expect(out).toContain("UNTRUSTED repo skill")
    expect(out).toContain("instruksi repo")
  })

  test("body dipotong agar konteks tidak banjir", async () => {
    const dir = await home({
      "besar.md": `---\ndescription: besar\n---\n${"x".repeat(20_000)}`,
    })
    const out = (await skillTool.execute({ name: "besar" }, ctx(dir))) as string
    expect(out).toContain("truncated")
    expect(out.length).toBeLessThan(9_500)
  })

  test("ctx tanpa cwd ditolak (tidak memakai process.cwd)", async () => {
    await expect(
      skillTool.execute({ name: "x" }, { signal: new AbortController().signal } as never),
    ).rejects.toThrow(/cwd/)
  })

  test("aset level 3 disebut saat body dimuat (bukan di katalog prompt)", async () => {
    const dir = await home({
      "review.md": "---\nname: review\ndescription: Review kode\n---\nReview.",
    })
    await mkdir(join(dir, ".minicode", "skills", "review", "scripts"), { recursive: true })
    await mkdir(join(dir, ".minicode", "skills", "review", "references"), { recursive: true })
    await writeFile(join(dir, ".minicode", "skills", "review", "scripts", "check.sh"), "echo hi")
    await writeFile(join(dir, ".minicode", "skills", "review", "references", "guide.md"), "# g")
    invalidateSkillCache()
    const out = (await skillTool.execute({ name: "review" }, ctx(dir))) as string
    expect(out).toContain("scripts: check.sh")
    expect(out).toContain("references: guide.md")
    expect(out).toContain("never auto-run")
  })
})
