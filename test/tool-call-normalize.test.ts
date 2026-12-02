import { describe, expect, test } from "bun:test"
import { normalizeBashToolCallArgs } from "../src/app/tool-call-normalize.ts"

// [Audit 2026-12-01] Model yang mengirim `bash({command})` harus dinormalkan
// ke `cmd` sebelum permission/validasi; `command` wajib dibuang agar
// `additionalProperties:false` tetap lolos.
describe("normalizeBashToolCallArgs", () => {
  test("command -> cmd dan command dibuang", () => {
    expect(normalizeBashToolCallArgs({ command: "git status" })).toEqual({ cmd: "git status" })
  })

  test("cmd valid menang bila keduanya ada", () => {
    expect(normalizeBashToolCallArgs({ cmd: "dir", command: "rm -rf /" })).toEqual({ cmd: "dir" })
  })

  test("cmd kosong diisi dari command", () => {
    expect(normalizeBashToolCallArgs({ cmd: "", command: "echo hi" })).toEqual({ cmd: "echo hi" })
  })

  test("argumen non-objek/array tidak berubah", () => {
    expect(normalizeBashToolCallArgs("x")).toBe("x")
    expect(normalizeBashToolCallArgs(null)).toBeNull()
    const arr = [{ command: "x" }]
    expect(normalizeBashToolCallArgs(arr)).toBe(arr)
  })

  test("command non-string dibiarkan agar validasi memberi pesan tipe", () => {
    const input = { command: 123 }
    expect(normalizeBashToolCallArgs(input)).toBe(input)
  })

  test("tanpa command tidak berubah (referensi sama)", () => {
    const input = { cmd: "ls" }
    expect(normalizeBashToolCallArgs(input)).toBe(input)
  })
})
