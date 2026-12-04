import { afterEach, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createLiveAuthorizedTools } from "../src/app/session.ts"
import { writeEndpoint } from "../src/daemon/discovery.ts"
import { appendMemory } from "../src/memory/files.ts"
import { addMemory } from "../src/memory/vector.ts"
import { composeBoundedSummary } from "../src/policy/compaction.ts"
import { selectContext } from "../src/session/context-selector.ts"

const dirs: string[] = []
function tmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "mc-wc-"))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const d of dirs.splice(0)) {
    try {
      rmSync(d, { recursive: true, force: true })
    } catch {}
  }
})

test("C3: selectContext menjaga blok <goal>/<steering>/<decisions> saat ringkasan XML dipotong", () => {
  const xmlHead =
    "<goal>Bangun API kompatibel</goal>\n<steering>Jangan ubah kontrak publik.</steering>\n<decisions>Pakai SQLite</decisions>"
  const filler = `<observations>${"detail observasi panjang ".repeat(120)}</observations>\n<open>Verifikasi akhir</open>`
  const summaryText = `${xmlHead}\n${filler}`

  const rows = [
    { seq: 0, message: { role: "user", content: "p1" } },
    { seq: 1, message: { role: "assistant", content: "a1" } },
    { seq: 2, message: { role: "user", content: "p2" } },
    { seq: 3, message: { role: "assistant", content: "a2" } },
  ]
  const sel = selectContext({
    sessionId: "s-c3",
    threadId: "th_default",
    rows: rows as never,
    revision: 0,
    projection: {
      baseSeq: 2,
      summaryText,
    },
    policy: {
      budgetTokens: 450,
      estimator: (m: { content?: unknown }) => {
        const c = typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "")
        return Math.ceil(c.length / 4)
      },
    },
  })

  expect(sel.selectionBasis).toBe("summary-plus-tail")
  const firstText = String(sel.messages[0]?.content ?? "")
  expect(firstText).toContain("<goal>Bangun API kompatibel</goal>")
  expect(firstText).toContain("<steering>Jangan ubah kontrak publik.</steering>")
})

test("C3: composeBoundedSummary mempertahankan blok <goal>/<steering> dari prior lintas siklus", () => {
  const prior =
    "Previous context (mechanical):\n<goal>Fix bug X</goal>\n<steering>Pertahankan kompatibilitas</steering>\n<observations>lama</observations>"
  const fresh = `<goal>Fix bug X</goal>\n<observations>${"baru ".repeat(300)}</observations>`
  const out = composeBoundedSummary(prior, fresh, 700)
  expect(out.length).toBeLessThanOrEqual(700)
  expect(out).toContain("<steering>Pertahankan kompatibilitas</steering>")
})

test("C3: addMemory dengan supersedesId menyinkronkan penghapusan di MEMORY.md", async () => {
  const cwd = tmpDir()
  const memFile = await appendMemory("Database: SQLite", cwd)
  const oldId = await addMemory("Database: SQLite", { cwd })
  await addMemory("Database: PostgreSQL", { cwd, supersedesId: oldId })
  const content = readFileSync(memFile, "utf8")
  expect(content).not.toContain("Database: SQLite")
  expect(content).toContain("[supersession]")
})

test("F-8: createLiveAuthorizedTools mendeteksi mutasi array walau panjang sama", () => {
  const tA = { name: "read_file" }
  const tB = { name: "write_file" }
  const live = [tA]
  const auth = createLiveAuthorizedTools(live)
  expect(auth.hasAuthorizedTool("read_file")).toBe(true)
  expect(auth.hasAuthorizedTool("write_file")).toBe(false)

  // Mutasi in-place dengan panjang TETAP 1
  live[0] = tB
  expect(auth.hasAuthorizedTool("write_file")).toBe(true)
  expect(auth.hasAuthorizedTool("read_file")).toBe(false)
})

test("F-9: writeEndpoint menyapu file .tmp basi dari PID mati", () => {
  const cwd = tmpDir()
  const dir = join(cwd, ".minicode")
  mkdirSync(dir, { recursive: true })
  const staleTmp = join(dir, "daemon-endpoint.json.999999.abcdef123456.tmp")
  writeFileSync(staleTmp, '{"secret":"stale"}', "utf8")
  expect(existsSync(staleTmp)).toBe(true)

  writeEndpoint(
    {
      version: 1,
      port: 12345,
      host: "127.0.0.1",
      incarnation: "inc-1",
      bootstrap: "a".repeat(32),
      workspace: cwd,
      startedAt: Date.now(),
    },
    cwd,
  )
  expect(existsSync(staleTmp)).toBe(false)
})
