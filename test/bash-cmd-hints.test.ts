import { describe, expect, test } from "bun:test"
import { cmdShellHint } from "../src/tools/bash.ts"

// Audit 2026-12-14: sintaks POSIX di cmd.exe berulang di 5–7 sesi berbeda.
// Hint hanya menempel pada hasil GAGAL, dan hanya untuk pola yang jelas —
// jangan menebak pada perintah yang sukses.

describe("cmdShellHint", () => {
  test("kutip tunggal yang gagal → hint double quote/skrip", () => {
    const hint = cmdShellHint(
      "node -e 'console.log(1)'",
      "'console.log' is not recognized as an internal or external command",
      1,
      "win32",
    )
    expect(hint).toContain("single quotes")
    expect(hint).toContain("script file")
  })

  test("chaining ';' yang gagal → hint &&", () => {
    const hint = cmdShellHint(
      "bun x tsc --noEmit; bun test",
      "error TS5023: Unknown compiler option '--noEmit;'.",
      1,
      "win32",
    )
    expect(hint).toContain("';'")
    expect(hint).toContain("&&")
  })

  test("sukses / platform non-Windows / error tak dikenal = tanpa hint", () => {
    expect(cmdShellHint("node -e 'x'", "ok", 0, "win32")).toBeNull()
    expect(cmdShellHint("node -e 'x'", "not recognized", 1, "linux")).toBeNull()
    expect(cmdShellHint("bun test", "3 fail", 1, "win32")).toBeNull()
    // Tanpa kutip tunggal di command, pesan "not recognized" bukan soal quoting.
    expect(cmdShellHint("foo", "'foo' is not recognized", 1, "win32")).toBeNull()
  })
})
