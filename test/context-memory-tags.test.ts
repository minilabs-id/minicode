import { describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { buildSystemPrompt, stripMemoryPromptTags } from "../src/policy/context.ts"

// Audit efisiensi konteks 2026-12-14: tag provenance di MEMORY memakan ~19%
// region memory di prompt. Strip hanya untuk render; file tetap utuh.

describe("stripMemoryPromptTags", () => {
  test("membuang tag di akhir baris, mempertahankan isi", () => {
    const mem = [
      '- Fakta penting tentang repo. [tags: ["a","b"]]',
      "- Tanpa tag",
      "- Isi dengan [tags: bukan-di-akhir] di tengah.",
    ].join("\n")
    const out = stripMemoryPromptTags(mem)
    expect(out).toBe(
      [
        "- Fakta penting tentang repo.",
        "- Tanpa tag",
        "- Isi dengan [tags: bukan-di-akhir] di tengah.",
      ].join("\n"),
    )
  })

  test("tidak mengubah teks tanpa tag", () => {
    expect(stripMemoryPromptTags("a\nb")).toBe("a\nb")
  })
})

describe("prompt: MEMORY dirender tanpa tag", () => {
  test("tag hilang dari system prompt, isi tetap ada", async () => {
    const dir = mkdtempSync(join(tmpdir(), "minicode-mem-tags-"))
    try {
      mkdirSync(join(dir, ".minicode"), { recursive: true })
      writeFileSync(
        join(dir, ".minicode", "MEMORY.md"),
        '- Fakta arsitektur penting. [tags: ["arch","session:abc","turn:2"]]\n',
      )
      const sys = await buildSystemPrompt({ cwd: dir })
      expect(sys).toContain("Fakta arsitektur penting.")
      expect(sys).not.toContain("[tags:")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
