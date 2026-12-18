import { beforeEach, describe, expect, test } from "bun:test"
import {
  clearSubmittedResult,
  getNeedsInput,
  getSubmittedResult,
  submitResultTool,
} from "../src/tools/submit_result.ts"

// I7 (audit harness M4): jalur eskalasi terstruktur untuk mode AUTO tanpa
// dialog di tengah tool. `blocked_on_user` mengakhiri turn sebagai
// `needs_input` — sukses, bukan error — dan pertanyaannya terlihat operator.

const ctx = (sessionId: string) => ({ sessionId, signal: new AbortController().signal }) as never

beforeEach(() => clearSubmittedResult())

describe("submit_result blocked_on_user", () => {
  test("menyimpan pertanyaan + opsi dan mengembalikan needs_input", async () => {
    const out = (await submitResultTool.execute(
      {
        result: {
          status: "blocked",
          blocked_on_user: {
            question: "Lanjut hapus tabel users?",
            options: ["ya", "tidak"],
            context: "Migrasi sudah jalan di staging.",
          },
        },
      },
      ctx("s1"),
    )) as string
    expect(out).toContain("needs_input: Lanjut hapus tabel users?")
    expect(out).toContain("options: ya | tidak")
    expect(getNeedsInput("s1")).toEqual({
      question: "Lanjut hapus tabel users?",
      options: ["ya", "tidak"],
      context: "Migrasi sudah jalan di staging.",
    })
    // Hasil mentah tetap tersimpan verbatim (pipeline tak menebak batas).
    expect(getSubmittedResult("s1")?.result).toMatchObject({ status: "blocked" })
  })

  test("tanpa blocked_on_user = perilaku lama (bukan needs_input)", async () => {
    await submitResultTool.execute({ result: { status: "ok" } }, ctx("s2"))
    expect(getNeedsInput("s2")).toBeNull()
    expect(getSubmittedResult("s2")?.needsInput).toBeUndefined()
  })

  test("question kosong / bukan objek ditolak (fail-closed)", async () => {
    await expect(
      submitResultTool.execute({ result: { blocked_on_user: { question: "  " } } }, ctx("s3")),
    ).rejects.toThrow(/question is required/)
    await expect(
      submitResultTool.execute({ result: { blocked_on_user: "hapus?" } }, ctx("s3")),
    ).rejects.toThrow(/must be an object/)
    expect(getNeedsInput("s3")).toBeNull()
  })

  test("opsi berlebih / item kepanjangan ditolak", async () => {
    await expect(
      submitResultTool.execute(
        {
          result: {
            blocked_on_user: {
              question: "q",
              options: Array.from({ length: 11 }, (_, i) => `o${i}`),
            },
          },
        },
        ctx("s4"),
      ),
    ).rejects.toThrow(/options too many/)
    await expect(
      submitResultTool.execute(
        { result: { blocked_on_user: { question: "q", options: ["x".repeat(201)] } } },
        ctx("s4"),
      ),
    ).rejects.toThrow(/options item too long/)
  })

  test("isolasi per sesi + clear menghapus needs_input", async () => {
    await submitResultTool.execute(
      { result: { blocked_on_user: { question: "A?" } }, summary: "A" },
      ctx("s-a"),
    )
    await submitResultTool.execute(
      { result: { blocked_on_user: { question: "B?" } }, summary: "B" },
      ctx("s-b"),
    )
    expect(getNeedsInput("s-a")?.question).toBe("A?")
    expect(getNeedsInput("s-b")?.question).toBe("B?")
    clearSubmittedResult("s-a")
    expect(getNeedsInput("s-a")).toBeNull()
    expect(getNeedsInput("s-b")?.question).toBe("B?")
  })

  test("mode mesin menyuruh model memanggil submit_result", async () => {
    const { composeSessionSystemExtra } = await import("../cli/setup.ts")
    const on = composeSessionSystemExtra({
      runtimeStateHeader: "HEADER",
      systemExtra: "EXTRA",
      machineOutput: true,
    })
    expect(on).toContain("Machine output")
    expect(on).toContain("submit_result")
    expect(on).toContain("blocked_on_user")
    // Run interaktif tidak dipaksa: perilaku lama tidak berubah.
    const off = composeSessionSystemExtra({ systemExtra: "EXTRA" })
    expect(off).toBe("EXTRA")
  })
})
