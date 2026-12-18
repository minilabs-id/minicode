import { describe, expect, test } from "bun:test"
import { capacityHintFor, fitSystemWithHints, liveHintReserveChars } from "../src/app/session.ts"

// Audit efisiensi konteks 2026-12-14: reserve hint live 1.600 char tetap
// terlalu besar untuk mode normal (~1.0–1.3k) dan terlalu kecil untuk worst
// case (~2.6k). Reserve kini diukur dari teks hint + cadangan label, dan cap
// dijamin oleh fitSystemWithHints.

describe("reserve hint live", () => {
  test("reserve terukur, bukan 1.600 buta", () => {
    const capacity = capacityHintFor(131_072)
    const reserve = liveHintReserveChars("EXECUTE", "auto", capacity)
    expect(reserve).toBeGreaterThan(900)
    expect(reserve).toBeLessThan(1_500)
    // Unrestricted punya teks hint lebih panjang → reserve lebih besar.
    expect(liveHintReserveChars("EXECUTE", "unrestricted", capacity)).toBeGreaterThan(reserve)
  })

  test("capacityHintFor menyebut anggaran jendela", () => {
    const hint = capacityHintFor(200_000)
    expect(hint).toContain("budgets 200000 tokens")
    expect(hint).toContain("not a guarantee from the provider")
  })
})

describe("fitSystemWithHints menjaga cap", () => {
  test("di bawah cap tidak diubah", () => {
    expect(fitSystemWithHints("base", "hint", 100)).toBe("basehint")
  })

  test("melewati cap dipotong dengan penanda, tidak melebihi cap+marker", () => {
    const out = fitSystemWithHints("b".repeat(50), "h".repeat(50), 60)
    expect(out.length).toBeLessThanOrEqual(60 + 60)
    expect(out.startsWith("b".repeat(50))).toBe(true)
    expect(out).toContain("[truncated: system prompt cap 60 chars]")
  })
})
