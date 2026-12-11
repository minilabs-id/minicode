import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { removeSessionAttachmentDir } from "../src/bun/daemon-manager.ts"

let dir: string | null = null

afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true })
  dir = null
})

describe("Desktop attachment cleanup", () => {
  test("hapus sesi target tanpa menyentuh sesi lain", () => {
    dir = mkdtempSync(join(tmpdir(), "mc-attach-clean-"))
    const root = join(dir, ".minicode", "attachments")
    const doomed = join(root, "sid-lama")
    const kept = join(root, "sid-lain")
    mkdirSync(doomed, { recursive: true })
    mkdirSync(kept, { recursive: true })
    writeFileSync(join(doomed, "a.txt"), "x")
    writeFileSync(join(kept, "b.txt"), "y")

    removeSessionAttachmentDir(dir, "sid-lama")

    expect(existsSync(doomed)).toBe(false)
    expect(existsSync(join(kept, "b.txt"))).toBe(true)
  })
})
