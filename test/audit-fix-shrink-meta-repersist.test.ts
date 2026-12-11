// Regression: jalur shrink `persistCurrent` (RefusedHistoryRewriteError —
// kompaksi kernel di RAM / divergensi prefix) WAJIB re-persist metadata sesi
// (work_mode/model/permission_mode). Sebelumnya jalur itu hanya menulis
// histori+usage, sehingga turn terakhir yang terkompaksi tidak mempersist
// mode: baris `sessions` tetap basi dan resume berikutnya membaca DISCUSS
// padahal operator sudah memilih BUILD — insiden 2026-12-10 (sid ba7bc1da,
// proyek YoutubeLirik).
//
// Pemicu deterministik tanpa inti kernel: setelah turn 1 terpersist, baris
// kanonik dirusak via SQL (konten seq terakhir diubah + work_mode ditarik ke
// DISCUSS). persistCurrent berikutnya melihat prefix mismatch → saveSession
// menolak rewrite implisit (grewBeyondBuffer=false) → cabang shrink eksplisit.

import { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createCliSession } from "../cli/setup.ts"
import {
  DEFAULT_THREAD_ID,
  loadSessionWorkMode,
  loadThreadHistoryWithSeq,
} from "../src/session/persistence.ts"

const roots: string[] = []

function makeWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), "mc-shrink-meta-"))
  roots.push(dir)
  mkdirSync(join(dir, ".minicode"), { recursive: true })
  return dir
}

describe("shrink path persistCurrent — re-persist metadata sesi (regresi BUILD→DISCUSS)", () => {
  test("setelah RefusedHistoryRewriteError, work_mode live handler ditulis ulang ke baris sesi", async () => {
    const { startFakeProvider } = await import("./helpers/fake-provider.ts")
    const cwd = makeWorkspace()
    // Isolasi penuh environment (pola work-mode-hooks.test.ts): tanpa ini sesi
    // menyentuh HOME asli (memory vector/update check) — lambat & tidak deterministik.
    const home = mkdtempSync(join(tmpdir(), "mc-shrink-home-"))
    roots.push(home)
    const savedEnv: Record<string, string | undefined> = {
      HOME: process.env.HOME,
      USERPROFILE: process.env.USERPROFILE,
      MINICODE_HOME: process.env.MINICODE_HOME,
    }
    process.env.HOME = home
    process.env.USERPROFILE = home
    process.env.MINICODE_HOME = home
    const provider = startFakeProvider([{ kind: "text", text: "ok satu" }])
    writeFileSync(
      join(cwd, ".minicode", "config.json"),
      JSON.stringify({
        providers: [{ id: "fake", baseUrl: provider.baseUrl, apiKey: "test", models: ["m"] }],
      }),
      "utf8",
    )
    let ctx: Awaited<ReturnType<typeof createCliSession>> | undefined
    try {
      ctx = await createCliSession({
        cwd,
        allowLocalConfig: true,
        sessionId: "shrink-meta",
        prompt: "",
        enterRepl: false,
        verbose: false,
        allowAll: false,
        ask: false,
        allowlist: false,
        verify: false,
      })
      // Turn 1 terpersist (baris sesi + histori kanonik dibuat).
      await ctx.runPromptWithVerify("t1")
      await ctx.persistCurrent(ctx.usage.get(ctx.modelRef.current))
      const before = loadThreadHistoryWithSeq("shrink-meta", DEFAULT_THREAD_ID, cwd)
      expect(before.length).toBeGreaterThan(1)
      // Seq baris terakhir kanonik — titik rusaknya (agnostik terhadap jumlah
      // pesan seeded kernel).
      const lastSeq = before.length - 1

      // Operator pilih BUILD → tulis langsung (baris sudah ada).
      ctx.workModeControl!.setWorkMode("EXECUTE")
      expect(loadSessionWorkMode("shrink-meta", cwd)).toBe("EXECUTE")

      // Simulasikan (a) hilangnya tulis langsung (bug silent-catch lama):
      // work_mode DB kembali DISCUSS sementara handler live tetap EXECUTE;
      // (b) divergensi prefix: konten baris kanonik dirusak agar saveSession
      // menolak rewrite implisit → persist berikutnya masuk jalur shrink.
      {
        const db = new Database(join(cwd, ".minicode", "sessions.db"))
        try {
          db.query("UPDATE sessions SET work_mode = 'DISCUSS' WHERE id = 'shrink-meta'").run()
          db.query(
            `UPDATE messages SET content = 'tampered'
             WHERE session_id = 'shrink-meta' AND thread_id = ? AND seq = ?`,
          ).run(DEFAULT_THREAD_ID, lastSeq)
        } finally {
          db.close()
        }
      }
      expect(loadSessionWorkMode("shrink-meta", cwd)).toBe("DISCUSS")

      await ctx.persistCurrent(ctx.usage.get(ctx.modelRef.current))

      // Bukti jalur shrink benar-benar dilalui: kanonik ditulis ulang dari
      // buffer (konten rusak pulih menjadi pesan asli).
      const after = loadThreadHistoryWithSeq("shrink-meta", DEFAULT_THREAD_ID, cwd)
      const last = after[after.length - 1] as { message?: { content?: unknown } } | undefined
      expect(String((last?.message as { content?: unknown } | undefined)?.content ?? "")).not.toBe(
        "tampered",
      )
      // Inti regresi: work_mode ditulis ulang dari handler LIVE (EXECUTE),
      // bukan tertinggal di nilai basi DISCUSS.
      expect(loadSessionWorkMode("shrink-meta", cwd)).toBe("EXECUTE")

      // Audit-trail: setiap toggle meninggalkan baris log lama→baru + sumber.
      const trail: string[] = []
      const origWrite = process.stderr.write.bind(process.stderr)
      process.stderr.write = ((chunk: unknown) => {
        trail.push(String(chunk))
        return true
      }) as typeof process.stderr.write
      try {
        ctx.workModeControl!.setWorkMode("DISCUSS", "test")
        // Nama display di batas runtime: harus ternormalisasi ke EXECUTE
        // (handler DAN baris DB), bukan tertulis "BUILD" mentah ke sessions.db.
        ctx.workModeControl!.setWorkMode("BUILD" as unknown as "EXECUTE", "test")
      } finally {
        process.stderr.write = origWrite
      }
      const joined = trail.join("")
      expect(joined).toContain("[mode] sid=shrink-meta workMode EXECUTE\u2192DISCUSS src=test")
      expect(joined).toContain("[mode] sid=shrink-meta workMode DISCUSS\u2192EXECUTE src=test")
      expect(loadSessionWorkMode("shrink-meta", cwd)).toBe("EXECUTE")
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
