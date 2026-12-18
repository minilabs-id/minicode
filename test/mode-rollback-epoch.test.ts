// W2 — rollback optimistis mode.set tidak boleh menimpa nilai otoritatif yang
// lebih baru (broadcast klien lain / sesi yang sama). Keputusan murni ini
// dipakai `workModeControl` dan `permissions` di cli/daemon-tui-session.ts.

import { describe, expect, test } from "bun:test"
import { shouldApplyModeRollback } from "../cli/daemon-tui-session.ts"

describe("rollback mode.set (W2)", () => {
  test("epoch tidak berubah → rollback boleh", () => {
    expect(shouldApplyModeRollback(7, 7)).toBe(true)
  })

  test("nilai otoritatif lebih baru sudah masuk → rollback ditolak", () => {
    expect(shouldApplyModeRollback(7, 8)).toBe(false)
  })
})
