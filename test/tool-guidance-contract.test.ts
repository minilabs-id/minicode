import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { buildSystemPrompt } from "../src/policy/context.ts"
import { EXCLUSIVE_TOOLS, WRITE_TOOLS } from "../src/policy/tool-contract.ts"
import { bashTool } from "../src/tools/bash.ts"
import { grepTool } from "../src/tools/grep.ts"
import { applyPatchTool } from "../src/tools/patch.ts"

// Kontrak bimbingan (audit 2026-12-14): kesalahan yang berulang di BANYAK sesi
// bukan kebetulan model, melainkan aturan yang tidak terlihat saat memilih tool.
// Test ini menjaga aturan-aturan itu tetap ada di permukaan yang dibaca model
// (deskripsi tool / system prompt), bukan hanya di pesan error setelah gagal.

describe("aturan shell terlihat sebelum eksekusi", () => {
  const cmd = bashTool.parameters?.properties?.cmd?.description ?? ""
  test("cmd menjelaskan chaining &&, larangan -e/-c, dan wildcard reader", () => {
    expect(cmd).toContain("&&")
    expect(cmd).toMatch(/inline -e\/-c is denied/)
    expect(cmd).toMatch(/wildcards/)
  })
})

describe("aturan pencarian terlihat di deskripsi", () => {
  test("grep menunjuk `include` dan menolak wildcard di path", () => {
    expect(grepTool.description).toContain("include")
    expect(grepTool.description).toContain("NOT expanded")
  })

  test("apply_patch menyebut bentuk patches array dan tidak ada field patch", () => {
    expect(applyPatchTool.description).toContain("patches:[")
    expect(applyPatchTool.description).toContain("no top-level")
  })
})

describe("aturan todo ada di system prompt, bukan hanya di tool", () => {
  test("prompt menyebut todo_read + taskId + delta", async () => {
    const dir = mkdtempSync(join(tmpdir(), "minicode-guidance-"))
    try {
      const sys = await buildSystemPrompt({ cwd: dir })
      expect(sys).toContain("todo_read")
      expect(sys).toContain("taskId")
      expect(sys).toMatch(/updates.*add|add.*updates/)
      expect(sys).toContain("never invent IDs")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("kontrol konkurensi WorkspaceEdit", () => {
  // Controller: WRITE_TOOLS dikunci per `args.path`; tool yang mengedit BANYAK
  // berkas tidak boleh masuk sana, karena berkas target lain tak terlindungi.
  test("edit multi-berkas eksklusif; format satu berkas tetap path-locked", () => {
    for (const name of ["lsp_rename", "lsp_code_action"]) {
      expect(EXCLUSIVE_TOOLS.has(name)).toBe(true)
      expect(WRITE_TOOLS.has(name)).toBe(false)
    }
    expect(WRITE_TOOLS.has("lsp_format")).toBe(true)
  })
})
