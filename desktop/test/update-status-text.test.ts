// Teks status pembaruan (audit 2026-12-14 V1–V4): empat fakta berbeda tidak
// boleh tampil identik — terbaru, tersedia, gagal memeriksa, dan pin ditolak.

import { describe, expect, test } from "bun:test"
import { describeUpdateStatus, resolveUpdateInstallMode } from "../src/mainview/format.ts"

describe("describeUpdateStatus", () => {
  test("pin ditolak tampil sebagai error keamanan, bukan 'tidak ada update'", () => {
    const d = describeUpdateStatus(
      {
        state: "error",
        trustRejected: true,
        lastCheckError: "update hash does not match MINICODE_DESKTOP_UPDATE_SHA256",
        lastCheckedAt: 0,
      },
      false,
    )
    expect(d.tone).toBe("err")
    expect(d.canCheck).toBe(true)
    expect(d.meta).toContain("ditolak")
    expect(d.meta).toContain("hash")
  })

  test("gagal jaringan menyebut alasannya dan bisa diperiksa ulang", () => {
    const d = describeUpdateStatus(
      { state: "error", lastCheckError: "fetch failed" },
      true,
    )
    expect(d.tone).toBe("err")
    expect(d.canCheck).toBe(true)
    expect(d.meta).toContain("Could not check")
    expect(d.meta).toContain("fetch failed")
  })

  test("tersedia menyebut versi dan menawarkan pemasangan", () => {
    const d = describeUpdateStatus({ state: "available", version: "0.82.0" }, false)
    expect(d.tone).toBe("warn")
    expect(d.canCheck).toBe(false)
    expect(d.meta).toContain("v0.82.0")
    expect(d.meta).toContain("tersedia")
  })

  test("sudah terbaru adalah keadaan positif, bukan teks kosong", () => {
    const d = describeUpdateStatus({ state: "none", lastCheckedAt: Date.now() }, false)
    expect(d.tone).toBe("ok")
    expect(d.canCheck).toBe(true)
    expect(d.meta).toContain("versi terbaru")
    expect(d.meta).toContain("dicek")
  })

  test("memperbarui menyebut fasenya", () => {
    const d = describeUpdateStatus(
      { state: "updating", phase: "installing", version: "0.82.0" },
      true,
    )
    expect(d.tone).toBe("warn")
    expect(d.canCheck).toBe(false)
    expect(d.meta).toContain("Updating")
    expect(d.meta).toContain("installing")
  })

  test("memeriksa tidak bisa memicu cek kedua", () => {
    const d = describeUpdateStatus({ state: "checking" }, false)
    expect(d.tone).toBe("muted")
    expect(d.canCheck).toBe(false)
    expect(d.meta).toContain("Memeriksa")
  })
})

describe("resolveUpdateInstallMode (keputusan K1)", () => {
  const base = {
    state: "available" as const,
    running: false,
    pendingAfterIdle: false,
    choiceOpen: false,
  }

  test("tanpa turn berjalan → pasang langsung", () => {
    expect(resolveUpdateInstallMode(base)).toBe("install")
  })

  test("ada turn → satu tombol sampai pengguna memilih salah satu", () => {
    expect(resolveUpdateInstallMode({ ...base, running: true })).toBe("install")
    expect(resolveUpdateInstallMode({ ...base, running: true, choiceOpen: true })).toBe("choice")
  })

  test("'Nanti' → pending selama pembaruan masih ada", () => {
    expect(resolveUpdateInstallMode({ ...base, pendingAfterIdle: true, running: true })).toBe(
      "pending",
    )
    expect(
      resolveUpdateInstallMode({ ...base, state: "updating", pendingAfterIdle: true }),
    ).toBe("pending")
  })

  test("tidak ada pembaruan → tidak ada aksi", () => {
    for (const state of ["none", "checking", "error"] as const) {
      expect(resolveUpdateInstallMode({ ...base, state })).toBe("hidden")
    }
    expect(resolveUpdateInstallMode({ ...base, state: "none", pendingAfterIdle: true })).toBe(
      "hidden",
    )
  })
})
