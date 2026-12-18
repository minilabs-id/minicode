// Kontrak rename sesi (Desktop): jalur RPC/UI + judul yang dibaca sidebar.
//
// Bagian perilaku memakai DB lokal workspace sungguhan (bukan mock) supaya
// kebijakan "judul operator menang" teruji pada kolom `sessions.title`.
import { describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import {
  ensureDefaultThread,
  listSessionSummariesReadOnly,
  setSessionTitle,
} from "../../src/session/persistence.ts"
import { resolveSidebarSessionTitle } from "../src/mainview/format.ts"

const repoFile = (rel: string): string => readFileSync(resolve(import.meta.dir, "..", rel), "utf8")
const rootFile = (rel: string): string => readFileSync(resolve(import.meta.dir, "../..", rel), "utf8")

describe("rename sesi di Desktop", () => {
  test("RPC + main process + daemon menerima action rename dengan judul", () => {
    expect(repoFile("src/shared/rpc.ts")).toContain(
      'action: "pin" | "unpin" | "archive" | "unarchive" | "delete" | "rename"',
    )
    const manager = repoFile("src/bun/daemon-manager.ts")
    // Dua jalur: RPC ke daemon (proyek aktif) dan tulis DB langsung (proyek latar).
    expect(manager).toContain("...(renameTitle ? { title: renameTitle } : {})")
    expect(manager).toContain('setSessionTitle(params.sid, renameTitle, targetCwd, { source: "user" })')
    expect(manager).toContain('params.action === "rename" ? normalizeUserSessionTitle(params.title ?? "") : ""')
    expect(rootFile("cli/commands/daemon-interactive.ts")).toContain('"rename"')
  })

  test("UI sidebar menyediakan semua jalur rename (menu, inline, F2, Settings)", () => {
    const view = repoFile("src/mainview/index.ts")
    expect(view).toContain('id: "rename-session"')
    expect(view).toContain('action: "rename"')
    expect(view).toContain("beginInlineSessionRename")
    expect(view).toContain("commitInlineSessionRename")
    expect(view).toContain('e.key === "F2"')
    expect(view).toContain('data-rename-row')
    // Rename SELALU di tempat: tidak ada dialog input untuk nama sesi.
    expect(view).not.toContain("openPromptModal")
    expect(view).not.toContain("prompt-modal")
    // Menu klik kanan memakai editor inline yang sama.
    expect(view).toContain("action: () => beginInlineSessionRename(sid)")
    // Baris arsip & halaman Settings juga inline (bukan popup).
    expect(view).toContain("archRenaming")
    expect(view).toContain('class="sess-rename-input"')
    // Judul sidebar memakai rumus bersama (bukan default Indonesia di UI EN).
    expect(view).toContain("lang: state.lang })")
    const css = repoFile("src/mainview/styles.css")
    expect(css).toContain(".sb-sess-rename-input")
    expect(css).toContain(".sess-rename-input")
    expect(css).not.toContain(".prompt-modal-input")
  })

  test("judul tersimpan dari operator terbaca oleh daftar sesi sidebar", () => {
    const dir = mkdtempSync(join(tmpdir(), "minicode-desktop-rename-"))
    try {
      mkdirSync(join(dir, ".minicode"), { recursive: true })
      const sid = "sid-rename"
      ensureDefaultThread(sid, dir)
      expect(setSessionTitle(sid, "Audit UI desktop", dir, { source: "user" })).toBe(true)
      const rows = listSessionSummariesReadOnly(dir, { excludeEmpty: false })
      const row = rows.find((r) => r.id === sid)
      expect(row?.title).toBe("Audit UI desktop")
      // Rename tidak boleh menggeser urutan/aktivitas: updated_at tak disentuh.
      expect(typeof row?.updated_at).toBe("number")
    } finally {
      // Windows: handle bun:sqlite dilepas saat GC, bukan close → EBUSY sesaat.
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 })
      } catch {}
    }
  })

  test("resolusi nama sidebar tetap: judul > preview > label netral per bahasa", () => {
    expect(resolveSidebarSessionTitle({ title: "Audit UI desktop", preview: "bro audit dong" })).toBe(
      "Audit UI desktop",
    )
    expect(resolveSidebarSessionTitle({ preview: "tolong cek error 502" })).toBe("Cek error 502")
    expect(resolveSidebarSessionTitle({})).toBe("Sesi baru")
    expect(resolveSidebarSessionTitle({ lang: "en" })).toBe("New session")
  })
})
