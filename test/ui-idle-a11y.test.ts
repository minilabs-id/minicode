// Proteksi UCLI-7/UCLI-12: idle tidak boleh membuang pekerjaan, dan
// pengumuman screen reader tetap teks polos + opt-in.
import { afterEach, expect, test } from "bun:test"
import { announceA11y } from "../src/ui/runtime/a11y.ts"
import { createIdleTimer } from "../src/ui/screens/lifecycle.ts"
import { type FakeTty, installFakeTty } from "./helpers/tui-harness.ts"

let tty: FakeTty | undefined
afterEach(() => {
  tty?.restore()
  tty = undefined
})

test("idle timer: shouldCancel false mempertahankan modal dan mengulang peringatan", async () => {
  let warned = 0
  let cancelled = 0
  const idle = createIdleTimer({
    warnMs: 5,
    cancelMs: 5,
    onWarn: () => {
      warned++
    },
    onCancel: () => {
      cancelled++
    },
    shouldCancel: () => false,
  })
  idle.reset()
  await new Promise((resolve) => setTimeout(resolve, 35))
  idle.dispose()
  expect(cancelled).toBe(0)
  // Fase warning + fase cancel yang dialihkan ke warning.
  expect(warned).toBeGreaterThanOrEqual(2)
})

test("a11y opt-in: satu baris polos, escape dinetralkan", () => {
  const prev = process.env.MINICODE_A11Y
  tty = installFakeTty({ columns: 80, rows: 24 })
  try {
    process.env.MINICODE_A11Y = "0"
    announceA11y("tidak boleh tampil")
    expect(tty.allErr()).toBe("")
    process.env.MINICODE_A11Y = "1"
    announceA11y("baris satu\nbaris \x1b[31mdua\x1b[0m")
    expect(tty.allErr()).toContain("baris satu baris dua")
    expect(tty.allErr()).not.toContain("\x1b[31m")
  } finally {
    if (prev === undefined) delete process.env.MINICODE_A11Y
    else process.env.MINICODE_A11Y = prev
  }
})
