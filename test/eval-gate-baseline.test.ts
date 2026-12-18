import { describe, expect, test } from "bun:test"
import { compareBaseline } from "../bench/eval-gate.ts"

const proto = (over: Record<string, unknown> = {}) => ({
  tasksHash: "abc123",
  model: "openai::m",
  fake: false,
  runsPerTask: 2,
  ...over,
})

const run = (id: string, passedCount: number) => ({ id, passedCount, runs: 2, medianTokens: 10 })

const summary = (rate: number, results: ReturnType<typeof run>[], p = proto()) => ({
  resolveRate: rate,
  runsPerTask: 2,
  results,
  protocol: p,
})

describe("eval-gate: gate regresi berpasangan", () => {
  test("protokol sama + rate sama = lolos", () => {
    const v = compareBaseline(
      summary(1, [run("a", 2), run("b", 2)]),
      summary(1, [run("a", 2), run("b", 2)]),
      { maxRateDrop: 0.1, minRuns: 2 },
    )
    expect(v.ok).toBe(true)
    expect(v.failures).toEqual([])
  })

  test("rate turun melewati toleransi = gagal", () => {
    const v = compareBaseline(
      summary(0.5, [run("a", 0), run("b", 2)]),
      summary(1, [run("a", 2), run("b", 2)]),
      { maxRateDrop: 0.1, minRuns: 2 },
    )
    expect(v.ok).toBe(false)
    expect(v.failures.join(" ")).toContain("resolve rate turun")
  })

  test("penurunan kecil di dalam toleransi = peringatan, bukan gagal", () => {
    const v = compareBaseline(
      summary(0.95, [run("a", 1), run("b", 2)]),
      summary(1, [run("a", 2), run("b", 2)]),
      { maxRateDrop: 0.1, minRuns: 2 },
    )
    // rate 0.95 vs 1.0 → drop 0.05 < 0.1, tapi task a menurun → warning.
    expect(v.ok).toBe(true)
    expect(v.warnings.join(" ")).toContain("task menurun")
  })

  test("task hilang dari kandidat = gagal (bukan diam-diam diabaikan)", () => {
    const v = compareBaseline(summary(1, [run("a", 2)]), summary(1, [run("a", 2), run("b", 2)]), {
      maxRateDrop: 0.1,
      minRuns: 2,
    })
    expect(v.ok).toBe(false)
    expect(v.failures.join(" ")).toContain("task b hilang")
  })

  test("protokol berbeda = gagal meski rate sama", () => {
    const v = compareBaseline(
      summary(1, [run("a", 2)], proto({ tasksHash: "beda" })),
      summary(1, [run("a", 2)]),
      { maxRateDrop: 0.1, minRuns: 2 },
    )
    expect(v.ok).toBe(false)
    expect(v.failures.join(" ")).toContain("tasksHash beda")
  })

  test("runs < min = gagal (n=1 tidak boleh dikutip)", () => {
    const v = compareBaseline(
      summary(1, [run("a", 2)], proto({ runsPerTask: 1 })),
      summary(1, [run("a", 2)]),
      { maxRateDrop: 0.1, minRuns: 2 },
    )
    expect(v.ok).toBe(false)
    expect(v.failures.join(" ")).toContain("runsPerTask 1 < min 2")
  })

  test("artifact fake ditolak sebagai baseline", () => {
    const v = compareBaseline(
      summary(1, [run("a", 2)], proto({ fake: true })),
      summary(1, [run("a", 2)]),
      { maxRateDrop: 0.1, minRuns: 2 },
    )
    expect(v.ok).toBe(false)
    expect(v.failures.join(" ")).toContain("--fake")
  })
})
