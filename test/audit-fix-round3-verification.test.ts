// Regresi audit babak 3: tamper guard hapus test, delete/move_file, dan path
// porcelain Git yang di-quote (non-ASCII/oktal).

import { afterEach, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { JournalRecord } from "../src/session/journal.ts"
import {
  collectModifiedFilesFromJournal,
  detectEvaluationTampering,
  parseDirtyPorcelain,
} from "../src/session/verification.ts"

const dirs: string[] = []

function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "mc-round3-verify-"))
  mkdirSync(join(dir, ".minicode"), { recursive: true })
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {}
  }
})

function rec(
  seq: number,
  tool: string,
  paths: string[],
  state: "committed" | "pending" = "committed",
): JournalRecord {
  return {
    v: 1,
    id: `s:${seq}`,
    session: "s",
    seq,
    tool,
    cwd: "/tmp/ws",
    ts: 1,
    state,
    paths,
  }
}

test("parseDirtyPorcelain men-decode path ber-oktal Git (non-ASCII)", () => {
  const out = parseDirtyPorcelain(' M "test/\\303\\251.test.ts"\n')
  expect(out).toEqual(["test/é.test.ts"])
  // Rename dengan kutip di kedua sisi: ambil tujuan dan decode.
  const renamed = parseDirtyPorcelain('R  "old name" -> "test/\\303\\251.test.ts"\n')
  expect(renamed).toEqual(["test/é.test.ts"])
  // Nama dengan spasi/backslash escape tetap utuh.
  expect(parseDirtyPorcelain('?? "src/a b.ts"\n')).toEqual(["src/a b.ts"])
})

test("detectEvaluationTampering: test yang dihapus terdeteksi (bukan di-skip)", async () => {
  const dir = tmp()
  const report = await detectEvaluationTampering(["test/deleted.test.ts"], dir)
  expect(report.tampered).toBe(true)
  expect(report.offendingFiles).toContain("test/deleted.test.ts")
})

test("detectEvaluationTampering: package.json hilang fail-closed", async () => {
  const dir = tmp()
  const report = await detectEvaluationTampering(["package.json"], dir)
  expect(report.tampered).toBe(true)
  expect(report.offendingFiles).toContain("package.json")
})

test("collectModifiedFilesFromJournal mempertahankan path delete_file & source move_file", () => {
  const deleted = collectModifiedFilesFromJournal([rec(0, "delete_file", ["test/gone.test.ts"])])
  expect(deleted).toContain("test/gone.test.ts")

  const moved = collectModifiedFilesFromJournal([
    rec(1, "move_file", ["test/source.test.ts", "test/renamed.test.ts"]),
  ])
  expect(moved).toContain("test/source.test.ts")
  expect(moved).toContain("test/renamed.test.ts")
})

test("delete_file committed pada test membuat tamper guard gagal-closed", async () => {
  const dir = tmp()
  const paths = collectModifiedFilesFromJournal([rec(2, "delete_file", ["test/x.test.ts"])])
  const report = await detectEvaluationTampering(paths, dir)
  expect(report.tampered).toBe(true)
})
