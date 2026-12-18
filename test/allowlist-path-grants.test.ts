// Grant "always" path-scoped untuk tool file-write: edit/write besar (>2 KB)
// tidak lagi selalu bertanya ulang, tetapi grant tetap terikat ke path target
// (bukan isi args) dan tidak keluar dari root workspace.

import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, sep } from "node:path"
import { matchAllowlist, pathGrantKeys } from "../src/policy/allowlist.ts"

function tmpRoot(): string {
  return mkdtempSync(join(tmpdir(), "mc-allowlist-path-"))
}

function abs(root: string, rel: string): string {
  const norm = join(root, rel).split(sep).join("/")
  return process.platform === "win32" ? norm.toLowerCase() : norm
}

describe("pathGrantKeys", () => {
  test("write_file/edit/apply_patch/delete_file memakai args.path", () => {
    const root = tmpRoot()
    try {
      for (const tool of ["write_file", "edit", "apply_patch", "delete_file"]) {
        const keys = pathGrantKeys(
          { id: "1", name: tool, args: { path: "src/a.ts", content: "x" } },
          root,
        )
        expect(keys).toEqual([`${tool}:${abs(root, "src/a.ts")}`])
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("move_file butuh source dan destination; keduanya di-key", () => {
    const root = tmpRoot()
    try {
      const keys = pathGrantKeys(
        { id: "1", name: "move_file", args: { path: "a.txt", destination: "b.txt" } },
        root,
      )
      expect(keys).toEqual([`move_file:${abs(root, "a.txt")}`, `move_file:${abs(root, "b.txt")}`])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("path di luar root atau kosong → tidak ada grant path", () => {
    const root = tmpRoot()
    try {
      expect(
        pathGrantKeys({ id: "1", name: "write_file", args: { path: "../luar.txt" } }, root),
      ).toEqual([])
      expect(pathGrantKeys({ id: "2", name: "write_file", args: { path: "" } }, root)).toEqual([])
      expect(
        pathGrantKeys(
          { id: "3", name: "move_file", args: { path: "a.txt", destination: "../luar.txt" } },
          root,
        ),
      ).toEqual([])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("tool non-path → []", () => {
    const root = tmpRoot()
    try {
      expect(pathGrantKeys({ id: "1", name: "bash", args: { cmd: "ls" } }, root)).toEqual([])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe("matchAllowlist entri path:", () => {
  test("cocok untuk path sama meski isi args berbeda; path lain tidak cocok", () => {
    const root = tmpRoot()
    try {
      const entry = `path:write_file:${abs(root, "src/a.ts")}`
      const allow = [entry]
      expect(
        matchAllowlist(
          { id: "1", name: "write_file", args: { path: "src/a.ts", content: "x".repeat(5000) } },
          allow,
          { root },
        ),
      ).toBe(true)
      expect(
        matchAllowlist(
          { id: "2", name: "write_file", args: { path: "src/a.ts", content: "isi berbeda" } },
          allow,
          { root },
        ),
      ).toBe(true)
      expect(
        matchAllowlist(
          { id: "3", name: "write_file", args: { path: "src/b.ts", content: "isi sama" } },
          allow,
          { root },
        ),
      ).toBe(false)
      // Tool lain ke path yang sama tidak ikut lolos oleh key write_file.
      expect(
        matchAllowlist({ id: "4", name: "edit", args: { path: "src/a.ts" } }, allow, { root }),
      ).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("tanpa root, entri path: tidak pernah cocok (fail-closed)", () => {
    expect(
      matchAllowlist({ id: "1", name: "write_file", args: { path: "src/a.ts", content: "x" } }, [
        "path:write_file:/some/where/src/a.ts",
      ]),
    ).toBe(false)
  })
})
