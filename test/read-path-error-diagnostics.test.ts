import { afterEach, expect, mock, spyOn, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as safeOpen from "../src/lib/safe-open.ts"
import { openSafeToolReadHandle, readSafeTextForEdit } from "../src/tools/context.ts"

const dirs: string[] = []
function workspace(): string {
  const dir = mkdtempSync(join(tmpdir(), "minicode-read-errors-"))
  dirs.push(dir)
  return dir
}

function errorWithCode(code: string): NodeJS.ErrnoException {
  const error = new Error(code) as NodeJS.ErrnoException
  error.code = code
  return error
}

afterEach(() => {
  mock.restore()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

test("read helper distinguishes missing path from permission denial", async () => {
  const dir = workspace()
  const ctx = { cwd: dir }
  await expect(openSafeToolReadHandle("missing.txt", ctx)).rejects.toThrow(
    "file not found: missing.txt",
  )

  spyOn(safeOpen, "safeOpenRead").mockRejectedValue(errorWithCode("EACCES"))
  await expect(openSafeToolReadHandle("locked.txt", ctx)).rejects.toThrow(
    "permission denied reading: locked.txt (EACCES)",
  )
})

test("edit read helper preserves permission errors instead of masking them as missing files", async () => {
  const dir = workspace()
  writeFileSync(join(dir, "locked.txt"), "contents", "utf8")
  spyOn(safeOpen, "safeReadFile").mockRejectedValue(errorWithCode("EACCES"))

  await expect(readSafeTextForEdit("locked.txt", { cwd: dir })).rejects.toThrow(
    "permission denied reading: locked.txt (EACCES)",
  )
})
