import { describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  capacityHintFor,
  fitSystemWithHints,
  permissionModeHint,
  sessionLabelHint,
  workModeHint,
} from "../src/app/session.ts"
import { buildSystemPrompt } from "../src/policy/context.ts"

// Kontrak ekosistem konteks (audit 2026-12-14):
//  - hint live worst-case tidak boleh melewati cap system prompt;
//  - MEMORY.md yang memuat rahasia tidak boleh masuk prompt mentah.

describe("cap system prompt di worst case hint", () => {
  test("fitSystemWithHints memotong dengan penanda, bukan melewati cap", () => {
    const base = "b".repeat(7_900)
    const hints = "h".repeat(500)
    const fitted = fitSystemWithHints(base, hints, 8_000)
    expect(fitted.length).toBeLessThanOrEqual(8_000 + 80)
    expect(fitted.startsWith(base.slice(0, 80))).toBe(true)
    expect(fitted).toContain("[truncated: system prompt cap 8000 chars]")
    expect(fitted.endsWith(hints.slice(-40))).toBe(false)
  })

  test("EXECUTE + unrestricted + label 80 char: total tetap ≤ cap", async () => {
    const dir = mkdtempSync(join(tmpdir(), "minicode-cap-"))
    try {
      const base = await buildSystemPrompt({ cwd: dir, reserveForLiveHints: 0, maxChars: 8_000 })
      const hints =
        workModeHint("EXECUTE", "unrestricted") +
        permissionModeHint("unrestricted", "EXECUTE", [{ id: "w1", path: dir }]) +
        sessionLabelHint("x".repeat(80)) +
        capacityHintFor(131_072)
      expect(base.length + hints.length).toBeLessThanOrEqual(8_000)
      expect(fitSystemWithHints(base, hints, 8_000)).toBe(base + hints)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("MEMORY.md tidak membocorkan rahasia ke prompt", () => {
  test("blok private key diredaksi sebelum dikirim", async () => {
    const dir = mkdtempSync(join(tmpdir(), "minicode-mem-secret-"))
    try {
      mkdirSync(join(dir, ".minicode"), { recursive: true })
      writeFileSync(
        join(dir, ".minicode", "MEMORY.md"),
        "-----BEGIN RSA PRIVATE KEY-----\nMIIabcSECRET\n-----END RSA PRIVATE KEY-----\nfakta aman\n",
      )
      const sys = await buildSystemPrompt({ cwd: dir, maxChars: 16_000 })
      expect(sys).toContain("fakta aman")
      expect(sys).toContain("[REDACTED]")
      expect(sys).not.toContain("MIIabcSECRET")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
