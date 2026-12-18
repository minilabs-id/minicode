import { describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  capMemoryToolOutput,
  MEMORY_TOOL_OUTPUT_MAX_CHARS,
  pageMemoryToolOutput,
  readMemoryTool,
} from "../src/tools/memory.ts"

// Audit konteks: jalur baca memory harus menjangkau fakta di ekor MEMORY.md
// (bukan hanya 6 KB pertama), memotong output sendiri dengan penanda, dan
// menyediakan paging offset/limit agar bagian tengah bisa diambil lagi.

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "minicode-mem-page-"))
}

describe("read_memory menjangkau seluruh file", () => {
  test("query menemukan fakta setelah 6 KB pertama", async () => {
    const dir = tmp()
    try {
      mkdirSync(join(dir, ".minicode"), { recursive: true })
      const filler = Array.from(
        { length: 140 },
        (_, i) => `- baris pengisi ${i} ${"x".repeat(80)}`,
      ).join("\n")
      writeFileSync(
        join(dir, ".minicode", "MEMORY.md"),
        `${filler}\n- fakta ekor ZEBRA-UNIK yang wajib ditemukan\n`,
      )
      const ctx = { signal: new AbortController().signal, cwd: dir } as never
      const out = (await readMemoryTool.execute({ query: "ZEBRA-UNIK" }, ctx)) as string
      expect(out).toContain("ZEBRA-UNIK")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("paging tool: halaman pertama menyebut total dan offset berikutnya", async () => {
    const dir = tmp()
    try {
      mkdirSync(join(dir, ".minicode"), { recursive: true })
      writeFileSync(join(dir, ".minicode", "MEMORY.md"), `- awal ${"p".repeat(20_000)}\n- ekor\n`)
      const ctx = { signal: new AbortController().signal, cwd: dir } as never
      const out = (await readMemoryTool.execute(
        { query: "", offset: 0, limit: 100 },
        ctx,
      )) as string
      expect(out).toContain("chars 0-100 of")
      expect(out).toContain("continue with offset=100")
      const past = (await readMemoryTool.execute({ query: "", offset: 999_999 }, ctx)) as string
      expect(past).toContain("past the end")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("rahasia di ekor file tetap diredaksi saat tool membaca seluruh file", async () => {
    const dir = tmp()
    try {
      mkdirSync(join(dir, ".minicode"), { recursive: true })
      const filler = Array.from({ length: 120 }, (_, i) => `- baris ${i} ${"x".repeat(80)}`).join(
        "\n",
      )
      writeFileSync(
        join(dir, ".minicode", "MEMORY.md"),
        `${filler}\n-----BEGIN PRIVATE KEY-----\nMIIEsecretmaterial\n-----END PRIVATE KEY-----\n`,
      )
      const ctx = { signal: new AbortController().signal, cwd: dir } as never
      const page = (await readMemoryTool.execute({ query: "", offset: 9_000 }, ctx)) as string
      const preview = (await readMemoryTool.execute({ query: "" }, ctx)) as string
      for (const out of [page, preview]) {
        expect(out).not.toContain("BEGIN PRIVATE KEY")
        expect(out).not.toContain("MIIEsecretmaterial")
        expect(out).toContain("[REDACTED")
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("output kosong dipotong dengan penanda + mempertahankan ekor", async () => {
    const dir = tmp()
    try {
      mkdirSync(join(dir, ".minicode"), { recursive: true })
      writeFileSync(
        join(dir, ".minicode", "MEMORY.md"),
        `- awal file ${"a".repeat(30_000)}\n- fakta terakhir TAIL-MARKER\n`,
      )
      const ctx = { signal: new AbortController().signal, cwd: dir } as never
      const out = (await readMemoryTool.execute({ query: "" }, ctx)) as string
      expect(out.length).toBeLessThanOrEqual(MEMORY_TOOL_OUTPUT_MAX_CHARS + 160)
      expect(out).toContain("TAIL-MARKER")
      expect(out).toContain("truncated middle")
      expect(out).toContain("pass offset=")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("pageMemoryToolOutput", () => {
  test("offset mengambil bagian tengah tanpa kehilangan isi", () => {
    const text = `HEAD-${"a".repeat(20_000)}-MIDDLE-${"b".repeat(10_000)}-END`
    const out = pageMemoryToolOutput(text, 20_000, 100)
    expect(out).toContain("MIDDLE-")
    expect(out).toContain("chars 20000-20100")
    expect(out).toContain("offset=20100")
  })

  test("offset melewati akhir memberi pesan, bukan halaman kosong", () => {
    expect(pageMemoryToolOutput("short", 999)).toContain("past the end")
  })

  test("offset negatif/limit 0 tetap aman", () => {
    expect(pageMemoryToolOutput("abcdef", -5, 2)).toContain("ab")
    expect(pageMemoryToolOutput("abcdef", 0, 0)).toContain("chars 0-1 of 6")
  })

  test("tanpa offset = teks utuh bila muat", () => {
    expect(pageMemoryToolOutput("ok")).toBe("ok")
  })
})

describe("capMemoryToolOutput", () => {
  test("teks pendek tidak diubah", () => {
    expect(capMemoryToolOutput("ok")).toBe("ok")
  })

  test("teks panjang: head + penanda + tail", () => {
    const text = `HEAD-${"h".repeat(20_000)}-TAIL`
    const out = capMemoryToolOutput(text)
    expect(out.length).toBeLessThanOrEqual(MEMORY_TOOL_OUTPUT_MAX_CHARS + 160)
    expect(out.startsWith("HEAD-")).toBe(true)
    expect(out).toContain("truncated middle")
    expect(out.endsWith("-TAIL")).toBe(true)
  })
})
