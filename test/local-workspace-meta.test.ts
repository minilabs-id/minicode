// Fase 2 P3: meta yang bisa dijawab config + filesystem harus sama bentuknya
// dengan `workspace.meta` daemon, tetapi ditandai parsial (skills/live kosong).
import { expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { loadLocalWorkspaceMeta } from "../src/session/local-meta.ts"

function cleanup(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {}
}

test("meta lokal memuat files/providers dan menandai kekurangan kernel", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mc-local-meta-"))
  try {
    writeFileSync(join(dir, "catatan.md"), "halo\n")
    const meta = await loadLocalWorkspaceMeta({ cwd: dir, langFallback: "id" })
    expect(meta.cwd).toBe(dir)
    expect(meta.metaPartial).toBe(true)
    expect(meta.live).toBeNull()
    expect(meta.skills).toEqual([])
    expect(meta.tasks).toEqual([])
    expect(meta.files).toContain("catatan.md")
    expect(Array.isArray(meta.providers)).toBe(true)
    expect(meta.lang === "id" || meta.lang === "en").toBe(true)
    for (const provider of meta.providers) {
      expect(typeof provider.id).toBe("string")
      expect(Array.isArray(provider.models)).toBe(true)
      for (const model of provider.models) {
        const detail = provider.modelDetails?.[model]
        expect(detail).toBeDefined()
        expect(Array.isArray(detail!.reasoningOptions)).toBe(true)
      }
    }
  } finally {
    cleanup(dir)
  }
})
