// Mode `unrestricted` di LAPISAN TOOL (defense-in-depth dalam tool):
// flag `relaxed` dibaca dari `ToolContext.permissionMode === "unrestricted"`
// (helper `contextUnrestricted`) — jail path luar-workspace DIBUKA, tapi
// kredensial/sensitive `.env`/`.ssh`/`.minicode/hooks/` TETAP diblokir (full akses
// di sini = akses path bebas, bukan tulis/eksfiltrasi secret).
// Kebalikan dari lapisan permission (short-circuit "allow") yang diuji di
// `test/unrestricted-mode.test.ts` — di sini yang diuji adalah gerbang NYATA
// di dalam tool setelah permission lolos.

import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, relative } from "node:path"
import type { Tool, ToolContext } from "#minicore"
import { sanitizeSpawnEnv } from "../src/policy/scrub.ts"
import { GATED_TOOLS } from "../src/policy/tool-contract.ts"
import { deleteFileTool } from "../src/tools/delete_file.ts"
import { gitPushTool } from "../src/tools/git.ts"
import { globTool } from "../src/tools/glob.ts"
import { grepTool } from "../src/tools/grep.ts"
import { moveFileTool } from "../src/tools/move_file.ts"
import { readFileTool } from "../src/tools/read_file.ts"
import { writeFileTool } from "../src/tools/write_file.ts"

const roots: string[] = []
function makeRoot(): string {
  const d = mkdtempSync(join(tmpdir(), "mc-unrestricted-tools-"))
  roots.push(d)
  return d
}
afterEach(() => {
  for (const d of roots.splice(0)) rmSync(d, { recursive: true, force: true })
})

function ctx(root: string, relaxed = false): ToolContext {
  return {
    signal: new AbortController().signal,
    cwd: root,
    permissionMode: relaxed ? "auto" : "readonly",
    state: {} as never,
    emit() {},
  } as unknown as ToolContext
}

async function run(tool: Tool, args: Record<string, unknown>, c: ToolContext): Promise<string> {
  return (await tool.execute(args, c)) as string
}

async function runErr(tool: Tool, args: Record<string, unknown>, c: ToolContext): Promise<string> {
  try {
    await tool.execute(args, c)
    return ""
  } catch (e) {
    return (e as Error).message
  }
}

describe("akses dasar penuh di lapisan tool (relaxed via ToolContext.permissionMode)", () => {
  test("write_file menulis ke repo lain dengan path absolut atau relatif tanpa grant", async () => {
    const root = makeRoot()
    const outside = makeRoot()
    const target = join(outside, "sub", "nested.txt")
    mkdirSync(join(outside, "sub"), { recursive: true })
    // Mode non-full-access (readonly): jail di dalam tool menolak.
    expect(await runErr(writeFileTool, { path: target, content: "x" }, ctx(root))).toContain(
      "outside workspace",
    )
    await writeFileTool.execute({ path: target, content: "absolute" }, ctx(root, true))
    expect(readFileSync(target, "utf8")).toBe("absolute")
    const relativeTarget = relative(root, join(outside, "sub", "relative.txt"))
    await writeFileTool.execute({ path: relativeTarget, content: "relative" }, ctx(root, true))
    expect(readFileSync(join(outside, "sub", "relative.txt"), "utf8")).toBe("relative")
    // Alias root tetap kompatibel untuk pemanggil yang sudah memilikinya.
    const granted = {
      ...ctx(root, true),
      workspaceRoots: [{ id: "outside", path: outside }],
    } as ToolContext
    await writeFileTool.execute({ path: "@outside/sub/nested.txt", content: "halo-luar" }, granted)
    expect(readFileSync(target, "utf8")).toBe("halo-luar")
  })

  test("read_file dan pencarian membaca repo lain tanpa grant tambahan", async () => {
    const root = makeRoot()
    const outside = makeRoot()
    const target = join(outside, "info.txt")
    writeFileSync(target, "isi-luar")
    expect(await runErr(readFileTool, { path: target }, ctx(root))).toContain("outside workspace")
    expect(await run(readFileTool, { path: target }, ctx(root, true))).toContain("isi-luar")
    expect(await run(globTool, { cwd: outside, pattern: "**/*.txt" }, ctx(root, true))).toContain(
      "info.txt",
    )
    expect(await run(grepTool, { cwd: outside, pattern: "isi-luar" }, ctx(root, true))).toContain(
      "info.txt",
    )
    const granted = {
      ...ctx(root, true),
      workspaceRoots: [{ id: "outside", path: outside }],
    } as ToolContext
    const out = await run(readFileTool, { path: "@outside/info.txt" }, granted)
    expect(out).toContain("isi-luar")
  })

  test("move_file dan delete_file bekerja pada file repo eksternal", async () => {
    const root = makeRoot()
    const outside = makeRoot()
    mkdirSync(join(outside, ".git"))
    const source = join(outside, "before.txt")
    const destination = join(outside, "after.txt")
    writeFileSync(source, "external")
    await moveFileTool.execute({ path: source, destination }, ctx(root, true))
    expect(readFileSync(destination, "utf8")).toBe("external")
    const deleted = await run(deleteFileTool, { path: destination }, ctx(root, true))
    expect(() => readFileSync(destination, "utf8")).toThrow()
    expect(deleted.toLowerCase()).toContain(join(outside, ".minicode", ".trash").toLowerCase())
  })

  test("additional workspace roots work only in unrestricted and keep sensitive/symlink guards", async () => {
    const root = makeRoot()
    const extra = makeRoot()
    const target = join(extra, "docs", "readme.md")
    mkdirSync(join(extra, "docs"), { recursive: true })
    writeFileSync(target, "minilabs docs")
    const extraContext = {
      ...ctx(root, true),
      workspaceRoots: [{ id: "labs", path: extra }],
    } as ToolContext

    expect(await run(readFileTool, { path: "@labs/docs/readme.md" }, extraContext)).toContain(
      "minilabs docs",
    )
    expect(await run(globTool, { cwd: "@labs", pattern: "**/*.md" }, extraContext)).toContain(
      "docs/readme.md",
    )
    await writeFileTool.execute({ path: "@labs/docs/new.md", content: "created" }, extraContext)
    expect(readFileSync(join(extra, "docs", "new.md"), "utf8")).toBe("created")
    expect(await runErr(readFileTool, { path: "@labs/docs/readme.md" }, ctx(root))).toContain(
      "unknown or unavailable workspace alias",
    )

    const sensitive = join(extra, ".env")
    writeFileSync(sensitive, "SECRET=value")
    expect(await runErr(readFileTool, { path: "@labs/.env" }, extraContext)).toContain("sensitive")
    expect(
      await runErr(writeFileTool, { path: "@labs/.env", content: "x" }, extraContext),
    ).toContain("sensitive")

    const outside = makeRoot()
    writeFileSync(join(outside, "outside.txt"), "outside")
    const link = join(extra, "escape.txt")
    try {
      await import("node:fs/promises").then(({ symlink }) =>
        symlink(join(outside, "outside.txt"), link),
      )
      expect(await runErr(readFileTool, { path: "@labs/escape.txt" }, extraContext)).toContain(
        "outside workspace",
      )
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error
    }
  })

  test("file sensitif (.env / .ssh) TETAP diblokir walau unrestricted", async () => {
    const root = makeRoot()
    const outside = makeRoot()
    const envPath = join(outside, ".env")
    writeFileSync(envPath, "TOKEN=secret")
    // Unrestricted membuka path, tapi bukan kredensial.
    const granted = {
      ...ctx(root, true),
      workspaceRoots: [{ id: "outside", path: outside }],
    } as ToolContext
    expect(await runErr(writeFileTool, { path: "@outside/.env", content: "x" }, granted)).toContain(
      "sensitive",
    )
    expect(await runErr(readFileTool, { path: "@outside/.env" }, granted)).toContain("sensitive")
    expect(await runErr(readFileTool, { path: envPath }, ctx(root, true))).toContain("sensitive")
    expect(await runErr(writeFileTool, { path: envPath, content: "x" }, ctx(root, true))).toContain(
      "sensitive",
    )
    expect(await runErr(grepTool, { path: envPath, pattern: "TOKEN" }, ctx(root, true))).toContain(
      "sensitive",
    )
  })

  test("git_push terdaftar sebagai tool gated (audit trail)", () => {
    expect(gitPushTool.name).toBe("git_push")
    expect(GATED_TOOLS.has("git_push")).toBe(true)
  })

  test("git_push menolak remote/branch berawalan '-' (option injection)", async () => {
    const root = makeRoot()
    // Validasi ref terjadi SEBELUM cek repo: temp dir bukan repo pun menolak
    // dengan pesan validasi, bukan "not a git repository".
    expect(await runErr(gitPushTool, { remote: "--receive-pack=evil" }, ctx(root))).toContain(
      "must not start with '-'",
    )
    expect(await runErr(gitPushTool, { branch: "-x" }, ctx(root))).toContain(
      "must not start with '-'",
    )
  })
})

describe("sanitizeSpawnEnv passthrough kredensial git (hanya akses penuh)", () => {
  test("default: GH_TOKEN/GITHUB_TOKEN/SSH_AUTH_SOCK di-strip", () => {
    const env = sanitizeSpawnEnv({
      PATH: "x",
      GITHUB_TOKEN: "ghp_secret",
      GH_TOKEN: "ghp_secret2",
      SSH_AUTH_SOCK: "/tmp/ssh-x",
      NPM_TOKEN: "npm-secret",
    })
    expect(env.GITHUB_TOKEN).toBeUndefined()
    expect(env.GH_TOKEN).toBeUndefined()
    expect(env.SSH_AUTH_SOCK).toBeUndefined()
    expect(env.NPM_TOKEN).toBeUndefined()
    expect(env.PATH).toBe("x")
  })

  test("allowGitCredentials: GH_TOKEN/GITHUB_TOKEN/SSH_AUTH_SOCK lolos, lain tetap strip", () => {
    const env = sanitizeSpawnEnv(
      {
        PATH: "x",
        GITHUB_TOKEN: "ghp_secret",
        GH_TOKEN: "ghp_secret2",
        SSH_AUTH_SOCK: "/tmp/ssh-x",
        NPM_TOKEN: "npm-secret",
        OPENAI_API_KEY: "sk-openai",
      },
      undefined,
      true,
    )
    expect(env.GITHUB_TOKEN).toBe("ghp_secret")
    expect(env.GH_TOKEN).toBe("ghp_secret2")
    expect(env.SSH_AUTH_SOCK).toBe("/tmp/ssh-x")
    // Kredensial non-git TETAP di-strip.
    expect(env.NPM_TOKEN).toBeUndefined()
    expect(env.OPENAI_API_KEY).toBeUndefined()
  })
})
