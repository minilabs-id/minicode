// P1: mount memakai build prompt cepat (tanpa repo map), tetapi turn pertama
// harus menunggu warm penuh agar model tetap menerima peta repo yang sama.
import { expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { FakeProvider } from "#minicore/test/fakes.ts"
import { createMinicodeSession } from "../src/app/session.ts"
import { readFileTool } from "../src/tools/read_file.ts"

test("abort saat warm belum selesai membatalkan turn tanpa request", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mc-lazy-abort-"))
  try {
    const provider = new FakeProvider([])
    const session = await createMinicodeSession({
      provider,
      tools: [],
      cwd: dir,
      permissionMode: "auto",
    })
    const pending = session.run("halo")
    session.abort()
    await expect(pending).rejects.toThrow("aborted")
    expect(provider.requests).toHaveLength(0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("prompt penuh (repo map) siap sebelum turn pertama", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mc-lazy-prompt-"))
  try {
    mkdirSync(join(dir, "src"), { recursive: true })
    writeFileSync(
      join(dir, "src", "core.ts"),
      "export const CORE = 1\nexport function initCore() {}\n",
    )
    const provider = new FakeProvider([])
    const session = await createMinicodeSession({
      provider,
      tools: [readFileTool],
      cwd: dir,
      permissionMode: "auto",
    })
    await session.run("halo")
    const sys = String(provider.requests[0]?.system ?? "")
    expect(sys).toContain("# Repo map (symbols)")
    expect(sys).toContain("src/core.ts")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
