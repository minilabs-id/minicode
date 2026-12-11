// Fase 2 P3: peek harus memberi transkrip/mode/usage yang cukup untuk render
// Desktop tanpa daemon, dan tetap tidak menyentuh berkas DB.
import { expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { peekLatestSession, peekSession } from "../src/session/peek.ts"
import { saveSession } from "../src/session/persistence.ts"

function cleanup(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {}
}

test("peekSession memproyeksikan sesi tersimpan tanpa menulis DB", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mc-peek-"))
  writeFileSync(join(dir, "catatan.md"), "halo\n")
  mkdirSync(join(dir, ".minicode"), { recursive: true })
  try {
    await saveSession(
      "sid-a",
      dir,
      "sys",
      [
        { role: "user", content: "pertanyaan" },
        { role: "assistant", content: "jawaban" },
      ],
      { inputTokens: 7, outputTokens: 3 },
      { workMode: "DISCUSS", model: "model-a", permissionMode: "auto" },
    )
    const dbFile = join(dir, ".minicode", "sessions.db")
    const before = `${statSync(dbFile).size}:${statSync(dbFile).mtimeMs}`

    const peeked = await peekSession({ cwd: dir, sid: "sid-a" })
    expect(peeked).not.toBeNull()
    expect(peeked!.sid).toBe("sid-a")
    expect(peeked!.cwd).toBe(dir)
    expect(peeked!.workMode).toBe("DISCUSS")
    expect(peeked!.permissionMode).toBe("auto")
    expect(peeked!.model).toBe("model-a")
    expect(peeked!.messages.map((m) => (m as { role: string }).role)).toEqual(["user", "assistant"])
    expect(peeked!.turns).toHaveLength(1)
    expect(peeked!.turns[0]!.prompt).toBe("pertanyaan")
    expect(peeked!.usageSummary.inputTokens).toBe(7)
    expect(peeked!.runState).toEqual({ runId: null, status: null })
    expect(peeked!.owner).toBeUndefined()

    expect(`${statSync(dbFile).size}:${statSync(dbFile).mtimeMs}`).toBe(before)
  } finally {
    cleanup(dir)
  }
})

test("peekSession mengembalikan null untuk sid yang tidak ada", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mc-peek-miss-"))
  try {
    mkdirSync(join(dir, ".minicode"), { recursive: true })
    expect(await peekSession({ cwd: dir, sid: "tidak-ada" })).toBeNull()
  } finally {
    cleanup(dir)
  }
})

test("peekLatestSession memilih sesi terbaru yang berisi", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mc-peek-latest-"))
  try {
    mkdirSync(join(dir, ".minicode"), { recursive: true })
    await saveSession("sid-lama", dir, "sys", [{ role: "user", content: "lama" }], {})
    // `updated_at` memakai Date.now(); jeda kecil agar urutan tidak seri.
    await Bun.sleep(5)
    await saveSession("sid-baru", dir, "sys", [{ role: "user", content: "baru" }], {})
    const latest = await peekLatestSession({ cwd: dir })
    expect(latest?.sid).toBe("sid-baru")
    const preferred = await peekLatestSession({ cwd: dir, preferSid: "sid-lama" })
    expect(preferred?.sid).toBe("sid-lama")
  } finally {
    cleanup(dir)
  }
})
