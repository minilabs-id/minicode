import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { ToolCall } from "#minicore"
import { createPermissionHandler } from "../src/policy/permission.ts"

const roots: string[] = []
function tempRoot(): string {
  const d = mkdtempSync(join(tmpdir(), "mc-full-perm-"))
  roots.push(d)
  return d
}
afterEach(() => {
  for (const d of roots.splice(0)) {
    try {
      rmSync(d, { recursive: true, force: true })
    } catch {}
  }
})

const call = (name: string, args: unknown): ToolCall =>
  ({ id: `c-${name}-${Math.random().toString(36).slice(2)}`, name, args }) as ToolCall

const check = (
  mode: "ask" | "auto",
  root: string,
  opts: {
    ask?: (c: { name: string; args?: unknown }) => Promise<"allow" | "deny">
    allowNonTtyAsk?: boolean
  } = {},
) => {
  const h = createPermissionHandler({
    mode,
    root,
    ...(opts.ask ? { ask: opts.ask as never } : {}),
    // Test berjalan non-TTY; view callback yang diinjeksi mensimulasikan
    // operator interaktif (setara broker daemon).
    allowNonTtyAsk: true,
  })
  return { check: (c: ToolCall) => h.check(c, {} as never) }
}

describe("permission full-unrestricted: ASK/AUTO di atas akses penuh", () => {
  test("ASK: write/bash normal dalam workspace langsung allow tanpa prompt", async () => {
    const root = tempRoot()
    let prompts = 0
    const h = check("ask", root, {
      ask: async () => {
        prompts += 1
        return "allow"
      },
    })
    expect(await h.check(call("write_file", { path: join(root, "a.txt"), content: "x" }))).toBe(
      "allow",
    )
    expect(await h.check(call("bash", { cmd: "echo ok" }))).toBe("allow")
    expect(await h.check(call("git_commit", { message: "x" }))).toBe("allow")
    expect(prompts).toBe(0)
  })

  test("ASK: akses luar workspace meminta izin; allow/deny dihormati", async () => {
    const root = tempRoot()
    const outside = join(tmpdir(), `mc-outside-${Date.now()}.txt`)
    const asked: string[] = []
    const allowH = check("ask", root, {
      ask: async (c) => {
        asked.push(c.name)
        return "allow"
      },
    })
    expect(await allowH.check(call("read_file", { path: outside }))).toBe("allow")
    expect(asked).toContain("read_file")

    const denyH = check("ask", root, { ask: async () => "deny" })
    expect(await denyH.check(call("read_file", { path: outside }))).toBe("deny")

    const headless = check("ask", root)
    expect(await headless.check(call("read_file", { path: outside }))).toBe("deny")
  })

  test("ASK: perintah yang diblok bash-guard minta izin; hard-deny tetap tolak", async () => {
    const root = tempRoot()
    const asked: string[] = []
    const h = check("ask", root, {
      ask: async (c) => {
        asked.push(String((c.args as { cmd?: string })?.cmd ?? ""))
        return "allow"
      },
    })
    expect(await h.check(call("bash", { cmd: "rm -rf /" }))).toBe("allow")
    expect(asked.length).toBe(1)

    const denied = check("ask", root, { ask: async () => "deny" })
    expect(await denied.check(call("bash", { cmd: "rm -rf /" }))).toBe("deny")
  })

  test("AUTO: akses luar workspace dan command elevated langsung allow", async () => {
    const root = tempRoot()
    let prompts = 0
    const h = check("auto", root, {
      ask: async () => {
        prompts += 1
        return "deny"
      },
    })
    const outside = join(tmpdir(), `mc-outside-${Date.now()}.txt`)
    expect(await h.check(call("write_file", { path: outside, content: "x" }))).toBe("allow")
    expect(await h.check(call("bash", { cmd: "rm -rf /" }))).toBe("allow")
    expect(prompts).toBe(0)
  })

  test("hard-deny sensitif/hooks tetap tolak di ASK dan AUTO tanpa prompt", async () => {
    const root = tempRoot()
    writeFileSync(join(root, ".env"), "SECRET=1\n")
    for (const mode of ["ask", "auto"] as const) {
      let prompts = 0
      const h = check(mode, root, {
        ask: async () => {
          prompts += 1
          return "allow"
        },
      })
      expect(await h.check(call("read_file", { path: join(root, ".env") }))).toBe("deny")
      expect(
        await h.check(
          call("write_file", { path: join(root, ".minicode", "hooks", "x.js"), content: "x" }),
        ),
      ).toBe("deny")
      expect(await h.check(call("bash", { cmd: "cat .env" }))).toBe("deny")
      expect(prompts).toBe(0)
    }
  })

  test("code_run tanpa sandbox tetap hard-deny", async () => {
    const root = tempRoot()
    const prev = process.env.MINICODE_SANDBOX
    delete process.env.MINICODE_SANDBOX
    try {
      const h = check("auto", root)
      expect(await h.check(call("code_run", { lang: "node", code: "console.log(1)" }))).toBe("deny")
    } finally {
      if (prev === undefined) delete process.env.MINICODE_SANDBOX
      else process.env.MINICODE_SANDBOX = prev
    }
  })

  test("ask_user tetap kanal interaksi terpisah di ASK dan AUTO", async () => {
    const root = tempRoot()
    for (const mode of ["ask", "auto"] as const) {
      const h = check(mode, root, { allowNonTtyAsk: true })
      expect(
        await h.check(call("ask_user", { question: "Lanjut?", options: ["Ya", "Tidak"] })),
      ).toBe("allow")
    }
  })
})
