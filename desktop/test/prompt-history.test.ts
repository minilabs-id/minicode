import { afterEach, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import {
  appendSharedPromptHistory,
  flushSharedPromptHistory,
  loadSharedPromptHistory,
} from "../src/bun/daemon-manager.ts"

const dirs: string[] = []
const originalHome = process.env.MINICODE_HOME

afterEach(() => {
  if (originalHome === undefined) delete process.env.MINICODE_HOME
  else process.env.MINICODE_HOME = originalHome
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {}
  }
})

test("appendSharedPromptHistory atomik: entri tersimpan, lock/tmp bersih", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mc-desktop-history-"))
  dirs.push(dir)
  process.env.MINICODE_HOME = dir
  appendSharedPromptHistory("pertama")
  appendSharedPromptHistory("kedua")
  appendSharedPromptHistory("pertama")
  await flushSharedPromptHistory()
  expect(loadSharedPromptHistory()).toEqual(["kedua", "pertama"])
  const file = join(dir, ".minicode", "history")
  expect(existsSync(`${file}.lock`)).toBe(false)
})

test("appendSharedPromptHistory merebut lock basi lewat guard dan membersihkan bekasnya", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mc-desktop-history-stale-"))
  dirs.push(dir)
  process.env.MINICODE_HOME = dir
  const file = join(dir, ".minicode", "history")
  const lock = `${file}.lock`
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(lock, "owner-lama", "utf8")
  const old = new Date(Date.now() - 60_000)
  utimesSync(lock, old, old)

  appendSharedPromptHistory("setelah-lock-basi")
  await flushSharedPromptHistory()

  expect(loadSharedPromptHistory()).toEqual(["setelah-lock-basi"])
  expect(existsSync(lock)).toBe(false)
  expect(existsSync(`${lock}.reclaim`)).toBe(false)
})
