import { afterEach, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Tool } from "#minicore"
import { FakeProvider, finish, text, tool, toolCall } from "#minicore/test/fakes.ts"
import { createMinicodeSession } from "../src/app/session.ts"

// [Audit 2026-12-01] Gate failure (permission deny) tidak mengemit
// `execution:*`; sebelum perbaikan, 100+ denial identik tidak pernah memicu
// LOOP_GUARD. Test ini mengunci jalur lengkap: `step:completed` → detektor →
// pra-cek permission. Panggilan ke-6 harus diblokir SEBELUM handler base
// dipanggil lagi.
const roots: string[] = []
afterEach(() => {
  for (const d of roots.splice(0)) {
    try {
      rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    } catch {}
  }
})

test("6 denial berturut-turut: panggilan ke-6 diblokir sebelum permission base", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mc-loop-gate-"))
  roots.push(dir)

  let baseChecks = 0
  const handler = {
    async check() {
      baseChecks += 1
      return "deny" as const
    },
    describeDenial() {
      return "uji-denial"
    },
  }

  const responses = Array.from({ length: 6 }, (_, i) => ({
    events: [toolCall("bash", { cmd: `echo ${i}` }, `call-${i}`), finish("tool_calls")],
  }))
  responses.push({ events: [text("selesai"), finish("stop")] })
  const provider = new FakeProvider(responses as never)

  const session = await createMinicodeSession({
    provider,
    tools: [tool("bash", async () => "ok") as Tool],
    cwd: dir,
    permissionMode: "auto",
    permissionHandler: handler as never,
  })
  const result = await session.run("ulangi")

  // Lima call pertama sampai ke handler base; call ke-6 diblokir pra-cek.
  expect(baseChecks).toBe(5)
  const results = result.steps.flatMap((s) => s.results)
  expect(results.length).toBe(6)
  const blocked = String(results[results.length - 1]?.content ?? "")
  expect(blocked).toContain("[LOOP_GUARD kind=NO_PROGRESS")
  expect(blocked).toContain("permission denied")
})

test("blok berturut-turut ke-3 memperkuat pesan dengan STOP", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mc-loop-streak-"))
  roots.push(dir)

  const handler = {
    async check() {
      return "deny" as const
    },
    describeDenial() {
      return "uji-denial"
    },
  }
  // 5 denial awal (diizinkan detektor) + 3 blok berturut-turut.
  const responses = Array.from({ length: 8 }, (_, i) => ({
    events: [toolCall("bash", { cmd: `echo ${i}` }, `call-${i}`), finish("tool_calls")],
  }))
  responses.push({ events: [text("selesai"), finish("stop")] })
  const provider = new FakeProvider(responses as never)

  const session = await createMinicodeSession({
    provider,
    tools: [tool("bash", async () => "ok") as Tool],
    cwd: dir,
    permissionMode: "auto",
    permissionHandler: handler as never,
  })
  const result = await session.run("ulangi terus")
  const results = result.steps.flatMap((s) => s.results)
  const last = String(results[results.length - 1]?.content ?? "")
  expect(last).toContain("STOP after 3 consecutive blocks")
})

test("MINICODE_LOOP_GUARD_OFF=1 melewati pra-cek LOOP_GUARD", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mc-loop-off-"))
  roots.push(dir)
  const previous = process.env.MINICODE_LOOP_GUARD_OFF
  process.env.MINICODE_LOOP_GUARD_OFF = "1"
  try {
    let baseChecks = 0
    const handler = {
      async check() {
        baseChecks += 1
        return "deny" as const
      },
      describeDenial() {
        return "uji-denial"
      },
    }
    const responses = Array.from({ length: 6 }, (_, i) => ({
      events: [toolCall("bash", { cmd: `echo ${i}` }, `call-${i}`), finish("tool_calls")],
    }))
    responses.push({ events: [text("selesai"), finish("stop")] })
    const provider = new FakeProvider(responses as never)

    const session = await createMinicodeSession({
      provider,
      tools: [tool("bash", async () => "ok") as Tool],
      cwd: dir,
      permissionMode: "auto",
      permissionHandler: handler as never,
    })
    const result = await session.run("ulangi")
    // Semua 6 panggilan mencapai handler; tak ada blok pra-cek.
    expect(baseChecks).toBe(6)
    const results = result.steps.flatMap((s) => s.results)
    expect(String(results[results.length - 1]?.content ?? "")).not.toContain("[LOOP_GUARD")
  } finally {
    if (previous === undefined) delete process.env.MINICODE_LOOP_GUARD_OFF
    else process.env.MINICODE_LOOP_GUARD_OFF = previous
  }
})
