// Fase 1 P3: jalur peek WAJIB read-only. Loader lama memakai `openSessionHandle`
// yang membuat DB + DDL, sehingga membaca sesi meninggalkan `.minicode/` di
// workspace baru dan menulis WAL di workspace lama. Test ini mengunci janji itu.
import { expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  loadSession,
  loadSessionModel,
  loadSessionPermissionMode,
  loadSessionUsageSummary,
  loadSessionWorkMode,
  saveSession,
} from "../src/session/persistence.ts"
import { listUserTurns } from "../src/session/rewind.ts"

// Windows kerap menahan handle WAL sesaat setelah saveSession; pembersihan
// temp bukan bagian dari asersi, jadi jangan sampai menggagalkan test.
function cleanup(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {}
}

test("peek di workspace kosong tidak membuat .minicode", () => {
  const dir = mkdtempSync(join(tmpdir(), "mc-peek-empty-"))
  try {
    // Paksa resolusi lokal: tanpa `.minicode` di sini, `resolveDbPath` jatuh ke
    // DB global mesin ini dan test tidak lagi membuktikan "tidak membuat apa pun".
    mkdirSync(join(dir, ".minicode"), { recursive: true })
    expect(loadSession("sid-x", dir, { readOnly: true })).toBeNull()
    expect(loadSessionUsageSummary("sid-x", dir, { readOnly: true }).turnCount).toBe(0)
    expect(loadSessionWorkMode("sid-x", dir, { readOnly: true })).toBeUndefined()
    expect(loadSessionModel("sid-x", dir, { readOnly: true })).toBeUndefined()
    expect(loadSessionPermissionMode("sid-x", dir, { readOnly: true })).toBeUndefined()
    expect(listUserTurns("sid-x", dir, { readOnly: true, includeMessages: false })).toEqual([])
    expect(existsSync(join(dir, ".minicode", "sessions.db"))).toBe(false)
  } finally {
    cleanup(dir)
  }
})

test("peek membaca data yang sama dengan loader tulis tanpa mengubah DB", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mc-peek-existing-"))
  try {
    mkdirSync(join(dir, ".minicode"), { recursive: true })
    const sid = "sid-peek"
    await saveSession(
      sid,
      dir,
      "system-prompt",
      [
        { role: "user", content: "halo" },
        { role: "assistant", content: "hai" },
      ],
      { inputTokens: 10, outputTokens: 5 },
      { workMode: "EXECUTE", model: "model-x", permissionMode: "auto" },
    )
    const dbFile = join(dir, ".minicode", "sessions.db")
    expect(existsSync(dbFile)).toBe(true)
    // Sidik semua berkas DB SEBELUM peek. Jalur tulis (saveSession) memang
    // meninggalkan WAL/SHM; yang diuji adalah peek tidak menambah/mengubahnya.
    const stampOf = (p: string) => {
      const st = existsSync(p) ? statSync(p) : null
      return st ? `${st.size}:${st.mtimeMs}` : "absent"
    }
    const files = [dbFile, `${dbFile}-wal`, `${dbFile}-shm`]
    const before = files.map(stampOf)

    const peek = loadSession(sid, dir, { readOnly: true, hydrate: false })
    expect(peek).not.toBeNull()
    expect(peek!.messages).toEqual([
      { role: "user", content: "halo" },
      { role: "assistant", content: "hai" },
    ])
    expect(peek!.system).toBe("system-prompt")
    expect(peek!.workMode).toBe("EXECUTE")
    expect(peek!.model).toBe("model-x")
    expect(peek!.permissionMode).toBe("auto")

    expect(loadSessionWorkMode(sid, dir, { readOnly: true })).toBe("EXECUTE")
    expect(loadSessionModel(sid, dir, { readOnly: true })).toBe("model-x")
    expect(loadSessionPermissionMode(sid, dir, { readOnly: true })).toBe("auto")
    const usage = loadSessionUsageSummary(sid, dir, { readOnly: true })
    expect(usage.inputTokens).toBe(10)
    expect(usage.outputTokens).toBe(5)
    expect(usage.turnCount).toBe(1)

    expect(files.map(stampOf)).toEqual(before)
  } finally {
    cleanup(dir)
  }
})
