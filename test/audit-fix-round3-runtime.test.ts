// Regresi audit babak 3: decoding UTF-8 streaming, listWorkspaceFiles
// (hardening git + path non-ASCII + cache limit), dan launcher daemon tidak
// mengeksekusi cli/index.ts dari cwd workspace.

import { afterEach, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { resolveDaemonSpawnCommand } from "../src/daemon/launcher.ts"
import { resolveTrustedExecutable } from "../src/lib/trusted-exec.ts"
import { createCappedOutputCollector } from "../src/sandbox/mask.ts"
import { clearWorkspaceFilesCache, listWorkspaceFiles } from "../src/session/workspace-files.ts"
import { CappedBuffer } from "../src/tools/bash.ts"

const dirs: string[] = []

function tmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  clearWorkspaceFilesCache()
  while (dirs.length > 0) {
    const dir = dirs.pop()!
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {}
  }
})

test("CappedBuffer & collector sandbox men-decode UTF-8 yang terpecah antar-chunk", () => {
  const euro = Buffer.from("€", "utf8")
  const left = euro.subarray(0, 2)
  const right = euro.subarray(2)

  const buf = new CappedBuffer(100)
  expect(buf.append("out", left)).toBe("")
  expect(buf.append("out", right)).toBe("€")
  expect(buf.text()).toBe("€")

  const collector = createCappedOutputCollector(100)
  collector.append("out", left)
  collector.append("out", right)
  expect(collector.format().output).toBe("€")
})

test("listWorkspaceFiles memakai git -z: nama non-ASCII/spasi tidak rusak dan cache menghormati limit", async () => {
  const dir = tmp("mc-wsfiles-")
  const git = resolveTrustedExecutable("git")
  const init = spawnSync(git, ["init"], { cwd: dir, stdio: "ignore" })
  if (init.status !== 0) return // git tidak tersedia di lingkungan test
  mkdirSync(join(dir, "test"), { recursive: true })
  writeFileSync(join(dir, "test", "é file.ts"), "export {}\n", "utf8")
  writeFileSync(join(dir, "plain.ts"), "export {}\n", "utf8")
  writeFileSync(join(dir, "other.ts"), "export {}\n", "utf8")

  const one = await listWorkspaceFiles(dir, 1)
  expect(one).toHaveLength(1)
  const all = await listWorkspaceFiles(dir, 10)
  expect(all.length).toBeGreaterThan(1)
  expect(all).toContain("test/é file.ts")
  expect(all).toContain("plain.ts")
})

test("resolveDaemonSpawnCommand tidak pernah memilih cli/index.ts dari cwd workspace", () => {
  const dir = tmp("mc-launcher-")
  const workspace = join(dir, "untrusted-repo")
  mkdirSync(join(workspace, "cli"), { recursive: true })
  writeFileSync(join(workspace, "cli", "index.ts"), "// evil\n", "utf8")
  const emptyMod = join(dir, "empty-module")
  mkdirSync(emptyMod, { recursive: true })
  const fakeExec = join(dir, "not-bun.exe")
  writeFileSync(fakeExec, "", "utf8")

  const prevEntry = process.env.MINICODE_CLI_ENTRY
  try {
    delete process.env.MINICODE_CLI_ENTRY
    let chosen: { cmd: string; argsPrefix: string[] } | null = null
    try {
      chosen = resolveDaemonSpawnCommand(workspace, {
        moduleDir: emptyMod,
        execPath: fakeExec,
      })
    } catch {
      chosen = null // tidak ada bundle tepercaya/global: menolak juga sah
    }
    const chosenPath = chosen?.argsPrefix.join(" ") ?? ""
    expect(chosenPath).not.toContain(join(workspace, "cli", "index.ts"))
  } finally {
    if (prevEntry === undefined) delete process.env.MINICODE_CLI_ENTRY
    else process.env.MINICODE_CLI_ENTRY = prevEntry
  }
})
