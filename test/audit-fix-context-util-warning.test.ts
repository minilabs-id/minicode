// P2 (audit performa 2026-12-10): soft warning utilisasi konteks >=85%.
// Sekali per turn (reset saat turn:started), angka dari event context-window
// kernel — tanpa panggilan getter O(history).
import { describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createCliSession } from "../cli/setup.ts"

function makeWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), "mc-ctxwarn-"))
  mkdirSync(join(dir, ".minicode"), { recursive: true })
  return dir
}

describe("soft warning utilisasi konteks 85% (P2)", () => {
  test("peringatan sekali per turn; ambang 85%; reset saat turn baru", async () => {
    const { startFakeProvider } = await import("./helpers/fake-provider.ts")
    const cwd = makeWorkspace()
    const home = mkdtempSync(join(tmpdir(), "mc-ctxwarn-home-"))
    const savedEnv: Record<string, string | undefined> = {
      HOME: process.env.HOME,
      USERPROFILE: process.env.USERPROFILE,
      MINICODE_HOME: process.env.MINICODE_HOME,
    }
    process.env.HOME = home
    process.env.USERPROFILE = home
    process.env.MINICODE_HOME = home
    const provider = startFakeProvider([{ kind: "text", text: "ok" }])
    writeFileSync(
      join(cwd, ".minicode", "config.json"),
      JSON.stringify({
        providers: [{ id: "fake", baseUrl: provider.baseUrl, apiKey: "test", models: ["m"] }],
      }),
      "utf8",
    )
    let ctx: Awaited<ReturnType<typeof createCliSession>> | undefined
    const emit = (evt: unknown): void => {
      ;(ctx!.session.events as unknown as { emit: (e: unknown) => void }).emit(evt)
    }
    const ctxEvent = (used: number, win: number): void =>
      emit({
        type: "provider:extension",
        kind: "context-window",
        data: { usedTokens: used, windowTokens: win },
      })
    try {
      ctx = await createCliSession({
        cwd,
        allowLocalConfig: true,
        sessionId: "ctx-warn",
        prompt: "",
        enterRepl: false,
        verbose: false,
        allowAll: false,
        ask: false,
        allowlist: false,
        verify: false,
      })
      const captured: string[] = []
      const orig = process.stderr.write.bind(process.stderr)
      process.stderr.write = ((chunk: unknown) => {
        captured.push(String(chunk))
        return true
      }) as typeof process.stderr.write
      try {
        // Di bawah ambang: senyap.
        ctxEvent(50, 100)
        expect(captured.join("")).not.toContain("utilisasi konteks")
        // Tepat ambang: sekali.
        ctxEvent(85, 100)
        const first = captured.join("")
        expect(first).toContain("utilisasi konteks 85%")
        // Turn sama: tidak menduplikasi.
        captured.length = 0
        ctxEvent(95, 100)
        expect(captured.join("")).not.toContain("utilisasi konteks")
        // Turn baru: peringatan lagi.
        emit({ type: "turn:started" })
        ctxEvent(95, 100)
        expect(captured.join("")).toContain("utilisasi konteks 95%")
        // Kompaksi juga me-reset peringatan (konteks turun, turn berjalan).
        captured.length = 0
        emit({ type: "context:compacted" })
        ctxEvent(90, 100)
        expect(captured.join("")).toContain("utilisasi konteks 90%")
        // Event sub-agent (forwardedChild) diabaikan.
        captured.length = 0
        emit({ type: "turn:started" })
        emit({
          type: "provider:extension",
          kind: "context-window",
          forwardedChild: 1,
          data: { usedTokens: 99, windowTokens: 100 },
        })
        expect(captured.join("")).not.toContain("utilisasi konteks")
      } finally {
        process.stderr.write = orig
      }
    } finally {
      if (ctx) await ctx.close().catch(() => {})
      provider.close()
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    }
  })
})
