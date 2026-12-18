// Gerbang keyboard dialog runtime (audit 2026-12-14 H1–H3).
//
// Predikat fokus diuji sebagai fungsi murni. Wiring di renderer diperiksa
// sebagai kontrak sumber sampai harness DOM (plan agregat Wave 7) tersedia —
// pola ini sama dengan test Desktop lain yang belum punya DOM shim.

import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { shouldIgnoreRuntimeHotkey } from "../src/mainview/format.ts"

const main = readFileSync(
  join(import.meta.dir, "..", "src", "mainview", "index.ts"),
  "utf8",
)

const plain = {
  isContentEditable: false,
  insideRuntimeDialog: false,
  insideConfirmDialog: false,
}

describe("shouldIgnoreRuntimeHotkey", () => {
  test("kontrol teks di luar dialog diabaikan (ketikan bukan keputusan)", () => {
    for (const tag of ["INPUT", "TEXTAREA", "SELECT", "input", "textarea"]) {
      expect(shouldIgnoreRuntimeHotkey({ ...plain, tag })).toBe(true)
    }
    expect(shouldIgnoreRuntimeHotkey({ ...plain, tag: "DIV", isContentEditable: true })).toBe(true)
  })

  test("body, tombol, dan elemen biasa tidak diabaikan", () => {
    expect(shouldIgnoreRuntimeHotkey({ ...plain, tag: "BODY" })).toBe(false)
    expect(shouldIgnoreRuntimeHotkey({ ...plain, tag: "BUTTON" })).toBe(false)
    expect(shouldIgnoreRuntimeHotkey({ ...plain, tag: "A" })).toBe(false)
  })

  test("fokus di dalam dialog runtime tetap memakai hotkey", () => {
    expect(
      shouldIgnoreRuntimeHotkey({ ...plain, tag: "TEXTAREA", insideRuntimeDialog: true }),
    ).toBe(false)
  })
})

describe("wiring guard di renderer", () => {
  test("approval dan ask memeriksa fokus sebelum memutuskan", () => {
    expect(main).toContain("function isTypingTarget(): boolean")
    const approvalStart = main.indexOf("if (state.pendingApprovals.length > 0) {")
    expect(approvalStart).toBeGreaterThan(-1)
    expect(main.slice(approvalStart, approvalStart + 700)).toContain("if (isTypingTarget()) return")
    const askStart = main.indexOf("if (state.pendingAsks.length > 0) {")
    expect(askStart).toBeGreaterThan(-1)
    expect(main.slice(askStart, askStart + 400)).toContain("if (isTypingTarget()) return")
  })

  test("submitComposer menolak saat dialog izin/pertanyaan pending", () => {
    const body = main.slice(main.indexOf("async function submitComposer()"))
    expect(body.slice(0, 900)).toContain("state.pendingApprovals.length > 0 || state.pendingAsks.length > 0")
  })

  test("Esc dropdown @file tidak diteruskan ke handler global", () => {
    const dd = main.slice(main.indexOf("elComposer.addEventListener(\"keydown\""))
    const esc = dd.indexOf("if (e.key === \"Escape\") {")
    expect(esc).toBeGreaterThan(-1)
    expect(dd.slice(esc, esc + 260)).toContain("e.stopPropagation()")
  })
})
