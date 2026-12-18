// Regresi: `ask_user` di host daemon/desktop non-TTY tidak boleh ditolak oleh
// jalur gated (yang mensyaratkan TTY) sebelum dialog pertanyaan tampil. Host
// menyuntik jembatan tanya (AskBroker) lewat `allowNonTtyAsk`; dialog itulah
// persetujuan manusianya, jadi permission layer tidak boleh meminta izin ganda.

import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createPermissionHandler } from "../src/policy/permission.ts"

const roots: string[] = []

afterEach(() => {
  for (const d of roots.splice(0)) {
    try {
      rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    } catch {}
  }
})

function ws(): string {
  const dir = mkdtempSync(join(tmpdir(), "minicode-ask-bridge-"))
  roots.push(dir)
  mkdirSync(join(dir, ".minicode"), { recursive: true })
  return dir
}

/** Deps minimal untuk `PermissionHandler.check` (kernel hanya butuh bentuknya). */
function depsFor(cwd: string): never {
  return {
    registry: { get: () => undefined, list: () => [] },
    permissions: {} as never,
    events: { emit: () => {}, on: () => () => {} },
    signal: new AbortController().signal,
    state: { messages: [], turnCount: 0, stepCount: 0 },
    maxResultTokens: 1000,
    cwd,
  } as never
}

const CALL = {
  id: "ask-bridge-1",
  name: "ask_user",
  args: { question: "Pilih satu", options: ["Ya", "Tidak"] },
}

describe("ask_user di host non-TTY dengan bridge tanya", () => {
  test("allowNonTtyAsk: lolos ke dialog tanpa prompt izin ganda", async () => {
    const dir = ws()
    let asked = 0
    const handler = createPermissionHandler({
      mode: "ask",
      root: dir,
      allowNonTtyAsk: true,
      ask: async () => {
        asked++
        return "deny"
      },
    })
    expect(await handler.check(CALL as never, depsFor(dir))).toBe("allow")
    // Tidak ada kartu approval "Izinkan ask_user?" terpisah.
    expect(asked).toBe(0)
  })

  test("tanpa bridge tetap fail-closed", async () => {
    const dir = ws()
    const handler = createPermissionHandler({
      mode: "ask",
      root: dir,
      ask: async () => "allow",
    })
    expect(await handler.check(CALL as never, depsFor(dir))).toBe("deny")
  })
})
