// Cache histori sesi (main process): hanya boleh dipakai bila stempel sesi
// (`updatedAt` + `turnCount`) sama, dan entri tidak terlalu tua. Tanpa stempel,
// lebih baik lambat sedikit daripada menampilkan histori yang salah.

import { describe, expect, test } from "bun:test"
import { readText } from "./eol.ts"
import { join } from "node:path"

import {
  canReuseHistory,
  historyCacheKey,
  trimHistoryCache,
  type SessionHistoryEntry,
} from "../src/bun/session-history-cache.ts"

const ROOT = join(import.meta.dir, "..")

function entry(overrides: Partial<SessionHistoryEntry> = {}): SessionHistoryEntry {
  return {
    at: 1_000,
    updatedAt: 500,
    turnCount: 3,
    messages: [],
    turns: [],
    usageSummary: { inputTokens: 0, outputTokens: 0, totalTokens: 0, cost: null },
    ...overrides,
  }
}

describe("cache histori sesi", () => {
  test("dipakai hanya bila stempel sama dan belum kedaluwarsa", () => {
    expect(canReuseHistory(entry(), { updatedAt: 500, turnCount: 3 }, 1_500)).toBe(true)
    // Turn baru (updatedAt berubah) -> wajib baca ulang.
    expect(canReuseHistory(entry(), { updatedAt: 501, turnCount: 3 }, 1_500)).toBe(false)
    // Jumlah turn berubah walau updatedAt sama -> jangan pakai cache.
    expect(canReuseHistory(entry(), { updatedAt: 500, turnCount: 4 }, 1_500)).toBe(false)
    // Kedaluwarsa (default TTL 5 menit).
    expect(canReuseHistory(entry(), { updatedAt: 500, turnCount: 3 }, 1_000 + 5 * 60_000 + 1)).toBe(false)
  })

  test("tanpa stempel/entri tidak pernah memakai cache", () => {
    expect(canReuseHistory(undefined, { updatedAt: 500, turnCount: 3 }, 1_500)).toBe(false)
    expect(canReuseHistory(entry(), null, 1_500)).toBe(false)
    expect(canReuseHistory(entry(), { updatedAt: 500, turnCount: 3 }, 1_500, 0)).toBe(false)
    // Stempel parsial (daftar sesi belum lengkap) ditolak.
    expect(canReuseHistory(entry(), { updatedAt: 500 }, 1_500)).toBe(false)
  })

  test("key memisahkan pool/workspace dan trim menyisakan yang terbaru", () => {
    expect(historyCacheKey("cwd-a", "sid-1")).not.toBe(historyCacheKey("cwd-b", "sid-1"))
    const cache = new Map<string, number>()
    for (let i = 0; i < 9; i++) cache.set(`k${i}`, i)
    trimHistoryCache(cache, 6)
    expect([...cache.keys()]).toEqual(["k3", "k4", "k5", "k6", "k7", "k8"])
  })

  test("pindah sesi benar-benar memakai cache (bukan hanya modul yatim)", () => {
    const src = readText(join(ROOT, "src/bun/daemon-manager.ts"), "utf8")
    expect(src).toContain("canReuseHistory")
    expect(src).toContain("#sessionHistoryCache")
    // `session.history` harus dilewati saat cache dipakai.
    expect(src).toContain("reuseHistory")
    expect(src).toContain("? Promise.resolve(null)")
    expect(src).toContain("client.interactive(\"session.history\"")
    // Instrumentasi biaya switch tetap terpasang.
    expect(src).toContain('metric: "switch_ms"')
  })
})
