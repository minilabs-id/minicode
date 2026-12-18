import { describe, expect, test } from "bun:test"

import {
  SHEEN_CYCLE_SECONDS,
  sheenDelaySeconds,
  sheenDelayStyle,
} from "../src/mainview/sheen-phase.ts"

describe("fase kilau per sesi", () => {
  test("deterministik: sid sama selalu memberi offset sama", () => {
    const a = sheenDelaySeconds("01932f7a-1111-7abc-8def-000000000001")
    const b = sheenDelaySeconds("01932f7a-1111-7abc-8def-000000000001")
    expect(a).toBe(b)
  })

  test("selalu di dalam satu siklus penuh", () => {
    for (const sid of ["a", "sesi-1", "", "x".repeat(64), "01932f7a-zzzz"]) {
      const sec = sheenDelaySeconds(sid)
      expect(Number.isFinite(sec)).toBe(true)
      expect(sec).toBeGreaterThanOrEqual(0)
      expect(sec).toBeLessThan(SHEEN_CYCLE_SECONDS)
    }
  })

  test("banyak sesi tidak jatuh di fase yang sama (tidak berkedip serentak)", () => {
    const sids = Array.from({ length: 24 }, (_, i) => `01932f7a-0000-7abc-8def-0000000000${i.toString().padStart(2, "0")}`)
    const phases = new Set(sids.map((s) => sheenDelaySeconds(s).toFixed(2)))
    // Setidaknya dua pertiga sesi punya fase berbeda setelah dibulatkan 10 ms.
    expect(phases.size).toBeGreaterThanOrEqual(Math.ceil(sids.length * 0.66))
    const sorted = [...phases].map(Number).sort((a, b) => a - b)
    expect(sorted[sorted.length - 1]! - sorted[0]!).toBeGreaterThan(0.5)
  })

  test("style siap pakai untuk atribut style judul", () => {
    expect(sheenDelayStyle("sid-a")).toMatch(/^animation-delay:-\d+\.\d{2}s$/)
    const value = Number(sheenDelayStyle("sid-a").replace(/[^\d.]/g, ""))
    expect(value).toBeLessThan(SHEEN_CYCLE_SECONDS)
  })

  test("siklus bisa dioper eksplisit dan tetap aman untuk nilai aneh", () => {
    expect(sheenDelaySeconds("sid", 1)).toBeLessThan(1)
    expect(sheenDelaySeconds("sid", 0)).toBeLessThan(SHEEN_CYCLE_SECONDS)
  })
})
