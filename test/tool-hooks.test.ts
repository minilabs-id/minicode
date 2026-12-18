import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Tool } from "#minicore"
import { capHookValue, findToolHooks, serializeHookPayload } from "../src/hooks/run.ts"
import { withToolHooks } from "../src/hooks/tool-hooks.ts"

// I6 (audit harness M4): hook per-tool `preToolUse`/`postToolUse`.
// Yang dibuktikan di sini adalah KONTRAK, bukan kemampuan hook:
// matcher nama berkas, exit 2 memblokir (pre) tanpa efek samping, exit 2 di
// post tidak membatalkan efek, DISCUSS tidak menjalankan hook, stdin JSON
// berisi tool/nama/input, dan env hook bebas rahasia.

const dirs: string[] = []
let prevHome: string | undefined
let prevHooks: string | undefined

function setup(): { root: string; hooks: string; inputLog: string; envLog: string } {
  const root = mkdtempSync(join(tmpdir(), "minicode-tool-hooks-"))
  dirs.push(root)
  const home = join(root, "home")
  mkdirSync(join(home, ".minicode", "hooks"), { recursive: true })
  process.env.MINICODE_HOME = home
  process.env.MINICODE_HOOKS = "1"
  const hooks = join(root, ".minicode", "hooks")
  mkdirSync(hooks, { recursive: true })
  return { root, hooks, inputLog: join(root, "stdin.json"), envLog: join(root, "env.json") }
}

/** Script hook yang membaca stdin, mencatatnya, lalu keluar dengan kode tertentu. */
function hookScript(inputLog: string, envLog: string, code: number, stderr = ""): string {
  return `
import fs from "node:fs"
let data = ""
process.stdin.on("data", (c) => { data += c })
process.stdin.on("end", () => {
  fs.writeFileSync(${JSON.stringify(inputLog)}, data)
  fs.writeFileSync(${JSON.stringify(envLog)}, JSON.stringify({ probe: process.env.HARDEN_PROBE_API_KEY ?? null }))
  ${stderr ? `process.stderr.write(${JSON.stringify(stderr)})` : ""}
  process.exit(${code})
})
`
}

const ctx = () => ({ signal: new AbortController().signal }) as never

function fakeEditTool(marker: string): Tool {
  return {
    name: "edit",
    description: "fake edit",
    parameters: { type: "object", properties: {} },
    async execute() {
      writeFileSync(marker, "executed")
      return "edited ok"
    },
  } as unknown as Tool
}

const wrapped = (tool: Tool, cwd: string, workMode: "DISCUSS" | "EXECUTE" = "EXECUTE") =>
  withToolHooks(tool, {
    cwd,
    allowLocal: true,
    getWorkMode: () => workMode,
    getPermissionMode: () => "auto",
    sessionId: "s-tool-hooks",
  })

beforeEach(() => {
  prevHome = process.env.MINICODE_HOME
  prevHooks = process.env.MINICODE_HOOKS
  process.env.HARDEN_PROBE_API_KEY = "sk-rahasia-tidak-boleh-bocor"
})

afterEach(async () => {
  for (const d of dirs.splice(0)) await rmSync(d, { recursive: true, force: true })
  if (prevHome === undefined) delete process.env.MINICODE_HOME
  else process.env.MINICODE_HOME = prevHome
  if (prevHooks === undefined) delete process.env.MINICODE_HOOKS
  else process.env.MINICODE_HOOKS = prevHooks
  delete process.env.HARDEN_PROBE_API_KEY
})

describe("findToolHooks: matcher nama berkas", () => {
  test("hanya tool-pre/post-<tool> dan -all yang cocok; hook turn tidak ikut", () => {
    const { root, hooks, inputLog, envLog } = setup()
    for (const f of [
      "tool-pre-all.js",
      "tool-pre-edit.js",
      "tool-pre-bash.js",
      "tool-post-edit.js",
      "tool-post-all.js",
      "pre-turn.js",
      "post-turn.js",
      "tool-pre-edit.txt",
    ]) {
      writeFileSync(join(hooks, f), hookScript(inputLog, envLog, 0))
    }
    const edit = findToolHooks("edit", root, { allowLocal: true })
    expect(edit.pre.map((f) => f.split(/[\\/]/).pop())).toEqual([
      "tool-pre-all.js",
      "tool-pre-edit.js",
    ])
    expect(edit.post.map((f) => f.split(/[\\/]/).pop())).toEqual([
      "tool-post-all.js",
      "tool-post-edit.js",
    ])
    const bash = findToolHooks("bash", root, { allowLocal: true })
    expect(bash.pre.map((f) => f.split(/[\\/]/).pop())).toEqual([
      "tool-pre-all.js",
      "tool-pre-bash.js",
    ])
    // Tanpa allowLocal, hook repo tak pernah ditemukan (fail-closed).
    expect(findToolHooks("edit", root).pre.some((f) => f.includes(root))).toBe(false)
  })
})

describe("withToolHooks: keputusan exit code", () => {
  test("tool-pre exit 2 memblokir dan alasannya sampai ke model; tool tidak jalan", async () => {
    const { root, hooks, inputLog, envLog } = setup()
    const marker = join(root, "marker.txt")
    writeFileSync(
      join(hooks, "tool-pre-edit.js"),
      hookScript(inputLog, envLog, 2, "path terlarang: hanya src/"),
    )
    await expect(
      wrapped(fakeEditTool(marker), root).execute({ path: "secrets.env" }, ctx()),
    ).rejects.toThrow(/path terlarang: hanya src\//)
    expect(existsSync(marker)).toBe(false)
    // stdin JSON memuat nama tool + input, dan env terbukti disanitasi.
    const seen = JSON.parse(readFileSync(inputLog, "utf8")) as {
      hook_event_name?: string
      tool_name?: string
      tool_input?: { path?: string }
      session_id?: string
    }
    expect(seen.hook_event_name).toBe("preToolUse")
    expect(seen.tool_name).toBe("edit")
    expect(seen.tool_input).toEqual({ path: "secrets.env" })
    expect(seen.session_id).toBe("s-tool-hooks")
    expect(JSON.parse(readFileSync(envLog, "utf8")).probe).toBe(null)
  })

  test("tool-pre exit 0 melanjutkan eksekusi", async () => {
    const { root, hooks, inputLog, envLog } = setup()
    const marker = join(root, "marker.txt")
    writeFileSync(join(hooks, "tool-pre-all.js"), hookScript(inputLog, envLog, 0))
    const out = await wrapped(fakeEditTool(marker), root).execute({ path: "a.ts" }, ctx())
    expect(out).toBe("edited ok")
    expect(existsSync(marker)).toBe(true)
  })

  test("tool-post exit 2 TIDAK membatalkan efek, hanya menambah alasan", async () => {
    const { root, hooks, inputLog, envLog } = setup()
    const marker = join(root, "marker.txt")
    writeFileSync(
      join(hooks, "tool-post-edit.js"),
      hookScript(inputLog, envLog, 2, "format: jalankan formatter"),
    )
    const out = (await wrapped(fakeEditTool(marker), root).execute(
      { path: "a.ts" },
      ctx(),
    )) as string
    expect(out).toContain("edited ok")
    expect(out).toContain("format: jalankan formatter")
    expect(existsSync(marker)).toBe(true)
    const seen = JSON.parse(readFileSync(inputLog, "utf8")) as {
      hook_event_name?: string
      result?: string
    }
    expect(seen.hook_event_name).toBe("postToolUse")
    expect(seen.result).toContain("edited ok")
  })

  test("exit non-0/non-2 hanya notice, tidak memblokir", async () => {
    const { root, hooks, inputLog, envLog } = setup()
    const marker = join(root, "marker.txt")
    writeFileSync(join(hooks, "tool-pre-edit.js"), hookScript(inputLog, envLog, 7))
    const out = await wrapped(fakeEditTool(marker), root).execute({ path: "a.ts" }, ctx())
    expect(out).toBe("edited ok")
    expect(existsSync(marker)).toBe(true)
  })

  test("DISCUSS tidak menjalankan hook tool sama sekali", async () => {
    const { root, hooks, inputLog, envLog } = setup()
    const marker = join(root, "marker.txt")
    writeFileSync(
      join(hooks, "tool-pre-edit.js"),
      hookScript(inputLog, envLog, 2, "harusnya tak dipanggil"),
    )
    const out = await wrapped(fakeEditTool(marker), root, "DISCUSS").execute(
      { path: "a.ts" },
      ctx(),
    )
    expect(out).toBe("edited ok")
    expect(existsSync(inputLog)).toBe(false)
  })

  test("MINICODE_HOOKS tidak aktif → tidak ada wrapper effect", async () => {
    const { root, hooks, inputLog, envLog } = setup()
    delete process.env.MINICODE_HOOKS
    const marker = join(root, "marker.txt")
    writeFileSync(join(hooks, "tool-pre-edit.js"), hookScript(inputLog, envLog, 2, "blokir"))
    const out = await wrapped(fakeEditTool(marker), root).execute({ path: "a.ts" }, ctx())
    expect(out).toBe("edited ok")
    expect(existsSync(inputLog)).toBe(false)
  })

  test("setupToolLayer memasang wrapper hanya saat hooks opt-in", async () => {
    const { setupToolLayer } = await import("../src/app/tool-layer.ts")
    const { allTools } = await import("../src/tools/index.ts")
    const cfg = { providers: [] } as never
    delete process.env.MINICODE_HOOKS
    const plain = await setupToolLayer(cfg, "full")
    expect(plain.sessionTools.find((t) => t.name === "edit")).toBe(
      allTools.find((t) => t.name === "edit"),
    )
    process.env.MINICODE_HOOKS = "1"
    const hooked = await setupToolLayer(
      cfg,
      "full",
      "auto",
      undefined,
      undefined,
      "EXECUTE",
      undefined,
      {
        allowLocalHooks: false,
      },
    )
    expect(hooked.sessionTools.find((t) => t.name === "edit")).not.toBe(
      allTools.find((t) => t.name === "edit"),
    )
  })
})

describe("payload hook: JSON valid meski input raksasa", () => {
  test("capHookValue memotong string/array/keys/depth tanpa merusak bentuk", () => {
    expect(String(capHookValue("x".repeat(5000)))).toContain("truncated 3000 chars")
    expect(capHookValue(Array.from({ length: 30 }, (_, i) => i))).toHaveLength(21)
    const wide = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`k${i}`, i]))
    expect(Object.keys(capHookValue(wide) as object)).toHaveLength(51)
    let deep: unknown = "leaf"
    for (let i = 0; i < 8; i++) deep = { next: deep }
    expect(JSON.stringify(capHookValue(deep))).toContain("[truncated: depth]")
  })

  test("serializeHookPayload selalu JSON valid dan ≤ 16k", () => {
    const big = {
      hook_event_name: "preToolUse",
      tool_name: "write_file",
      tool_input: { content: "x".repeat(80_000) },
    }
    const json = serializeHookPayload(big)
    expect(json.length).toBeLessThanOrEqual(16_000)
    const parsed = JSON.parse(json) as { tool_name?: string; tool_input?: unknown }
    expect(parsed.tool_name).toBe("write_file")
    expect(parsed.tool_input).toBeDefined()
  })

  test("hook sungguhan bisa JSON.parse stdin untuk input 50k", async () => {
    const { root, hooks, inputLog, envLog } = setup()
    writeFileSync(
      join(hooks, "tool-pre-edit.js"),
      `
import fs from "node:fs"
let data = ""
process.stdin.on("data", (c) => { data += c })
process.stdin.on("end", () => {
  try {
    const parsed = JSON.parse(data)
    fs.writeFileSync(${JSON.stringify(inputLog)}, JSON.stringify({ ok: true, len: String(parsed.tool_input.content ?? "").length }))
  } catch (e) {
    fs.writeFileSync(${JSON.stringify(inputLog)}, JSON.stringify({ ok: false, error: String(e) }))
  }
  fs.writeFileSync(${JSON.stringify(envLog)}, "{}")
  process.exit(0)
})
`,
    )
    const marker = join(root, "marker.txt")
    await wrapped(fakeEditTool(marker), root).execute(
      { path: "a.ts", content: "x".repeat(50_000) },
      ctx(),
    )
    const seen = JSON.parse(readFileSync(inputLog, "utf8")) as { ok: boolean; len?: number }
    expect(seen.ok).toBe(true)
    expect(seen.len).toBeLessThanOrEqual(2_100)
  })

  test("tool-pre timeout: fail-open + notice eksplisit (bukan senyap)", async () => {
    const { root, hooks } = setup()
    writeFileSync(join(hooks, "tool-pre-edit.js"), "setInterval(() => {}, 1000)\n")
    const marker = join(root, "marker-timeout.txt")
    const notices: string[] = []
    const tool = withToolHooks(fakeEditTool(marker), {
      cwd: root,
      allowLocal: true,
      getWorkMode: () => "EXECUTE",
      getPermissionMode: () => "auto",
      sessionId: "s-tool-hooks-timeout",
      timeoutMs: 150,
      onNotice: (line) => notices.push(line),
    })
    const out = await tool.execute({}, ctx())
    expect(out).toBe("edited ok")
    expect(existsSync(marker)).toBe(true)
    expect(notices.some((n) => n.includes("tool-pre") && n.includes("timeout"))).toBe(true)
  })

  test("tool-pre timeout + MINICODE_HOOKS_FAIL_CLOSED=1: hanya tool call ini diblokir, model tetap bisa lanjut", async () => {
    const { root, hooks } = setup()
    writeFileSync(join(hooks, "tool-pre-edit.js"), "setInterval(() => {}, 1000)\n")
    const marker = join(root, "marker-strict-timeout.txt")
    const prev = process.env.MINICODE_HOOKS_FAIL_CLOSED
    process.env.MINICODE_HOOKS_FAIL_CLOSED = "1"
    try {
      const tool = withToolHooks(fakeEditTool(marker), {
        cwd: root,
        allowLocal: true,
        getWorkMode: () => "EXECUTE",
        getPermissionMode: () => "auto",
        sessionId: "s-tool-hooks-strict",
        timeoutMs: 150,
      })
      let error: unknown
      try {
        await tool.execute({}, ctx())
      } catch (e) {
        error = e
      }
      expect(error).toBeInstanceOf(Error)
      expect(String((error as Error).message)).toContain("blocked by tool-pre hook")
      expect(String((error as Error).message)).toContain("fail-closed")
      expect(existsSync(marker)).toBe(false)
      // Turn/model tidak ikut terhenti: setelah hook diperbaiki/dihapus,
      // panggilan tool berikutnya berjalan normal.
      rmSync(join(hooks, "tool-pre-edit.js"), { force: true })
      const out = await withToolHooks(fakeEditTool(marker), {
        cwd: root,
        allowLocal: true,
        getWorkMode: () => "EXECUTE",
        getPermissionMode: () => "auto",
        sessionId: "s-tool-hooks-strict-next",
      }).execute({}, ctx())
      expect(out).toBe("edited ok")
      expect(existsSync(marker)).toBe(true)
    } finally {
      if (prev === undefined) delete process.env.MINICODE_HOOKS_FAIL_CLOSED
      else process.env.MINICODE_HOOKS_FAIL_CLOSED = prev
    }
  })
})
