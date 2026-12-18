// Quick-pick angka dialog Ask User: fokus di textarea jawaban kustom tidak boleh
// membajak digit pertama jawaban ("2 jam lagi" → opsi #2).

import { describe, expect, test } from "bun:test"
import { isAskQuickPickKey } from "../src/mainview/format.ts"

describe("isAskQuickPickKey", () => {
  test("fokus di textarea jawaban kustom + digit → false (digit diketik biasa)", () => {
    expect(isAskQuickPickKey({ key: "2", altKey: false, focusOnAskInput: true })).toBe(false)
  })

  test("fokus di textarea + Alt+digit tetap quick-pick", () => {
    expect(isAskQuickPickKey({ key: "2", altKey: true, focusOnAskInput: true })).toBe(true)
  })

  test("fokus di luar textarea + digit → true", () => {
    expect(isAskQuickPickKey({ key: "1", altKey: false, focusOnAskInput: false })).toBe(true)
  })

  test("bukan digit 1–9 → false", () => {
    expect(isAskQuickPickKey({ key: "0", altKey: false, focusOnAskInput: false })).toBe(false)
    expect(isAskQuickPickKey({ key: "a", altKey: false, focusOnAskInput: false })).toBe(false)
    expect(isAskQuickPickKey({ key: "Enter", altKey: false, focusOnAskInput: false })).toBe(false)
  })
})
