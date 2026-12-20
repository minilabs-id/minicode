// Phase 2: auto-continue nyata lewat composition root — dua segmen melewati
// step limit, ledger CONTINUED → continuation, usage delta per segmen, prompt
// internal tidak tampil sebagai user.message, dan stop path tetap jujur.

import { Database } from "bun:sqlite"
import { afterEach, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createCliSession } from "../cli/setup.ts"
import {
  planStepLimitContinuation,
  STEP_LIMIT_CONTINUE_PROMPT,
} from "../src/policy/step-escalation.ts"
import { listSessionTurns, loadPresentationEvents } from "../src/session/persistence.ts"
import { listUserTurns } from "../src/session/rewind.ts"
import { startFakeProvider } from "./helpers/fake-provider.ts"

const dirs: string[] = []
const savedEnv = {
  HOME: process.env.HOME,
  USERPROFILE: process.env.USERPROFILE,
  MINICODE_HOME: process.env.MINICODE_HOME,
}

function tempDir(tag: string): string {
  const d = mkdtempSync(join(tmpdir(), `mc-cont-p2-${tag}-`))
  dirs.push(d)
  return d
}

afterEach(() => {
  for (const d of dirs.splice(0)) {
    try {
      rmSync(d, { recursive: true, force: true })
    } catch {}
  }
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
})

function writeConfig(cwd: string, baseUrl: string): void {
  mkdirSync(join(cwd, ".minicode"), { recursive: true })
  writeFileSync(
    join(cwd, ".minicode", "config.json"),
    JSON.stringify({
      providers: [
        {
          id: "fake",
          baseUrl,
          apiKey: "test-key",
          models: ["gpt-4o-mini"],
          providerHint: "openai",
        },
      ],
    }),
  )
}

async function withSession(opts: { cwd: string; sessionId: string; maxSteps: number }) {
  return createCliSession({
    cwd: opts.cwd,
    allowLocalConfig: true,
    sessionId: opts.sessionId,
    prompt: "root task",
    enterRepl: false,
    verbose: false,
    allowAll: false,
    auto: true,
    ask: false,
    allowlist: false,
    verify: false,
    workMode: "EXECUTE",
    modelOverride: "gpt-4o-mini",
    maxSteps: opts.maxSteps,
    timeoutMs: 30_000,
  })
}

test("auto-continue dua segmen: tanpa turn.failed, ledger/rewind benar, usage delta per segmen", async () => {
  const cwd = tempDir("cwd")
  const home = tempDir("home")
  writeFileSync(join(cwd, "baca.txt"), "isi berkas uji\n")
  const provider = startFakeProvider([
    {
      kind: "tool",
      id: "baca_seg1",
      name: "read_file",
      args: { path: "baca.txt" },
      usage: { inputTokens: 120, outputTokens: 30 },
    },
    { kind: "text", text: "selesai segmen dua", usage: { inputTokens: 240, outputTokens: 40 } },
  ])
  writeConfig(cwd, provider.baseUrl)
  process.env.HOME = home
  process.env.USERPROFILE = home
  process.env.MINICODE_HOME = home

  const sid = "cont-p2"
  let ctx: Awaited<ReturnType<typeof createCliSession>> | null = null
  const domain: Array<{ type: string; text?: string }> = []
  try {
    ctx = await withSession({ cwd, sessionId: sid, maxSteps: 1 })
    ctx.onDomainEvent((event) => domain.push(event as unknown as { type: string; text?: string }))

    const onStepLimit = ({ error }: { error: unknown }) => {
      const plan = planStepLimitContinuation(error, ctx!.effectiveMaxSteps())
      if (!plan) return { action: "stop" as const, error }
      return { action: "continue" as const, info: { ...plan, segmentIndex: 2 } }
    }
    const first = await ctx.runPromptWithVerify("root task", undefined, {
      kind: "user",
      onStepLimit,
    })
    expect(first).toMatchObject({ outcome: "continued", ordinal: 1, nextStepLimit: 200 })
    expect(ctx.effectiveMaxSteps()).toBe(200)
    const firstUsage = ctx.usage.get(ctx.modelRef.current)
    expect([firstUsage.inputTokens, firstUsage.outputTokens]).toEqual([120, 30])

    // Batas turn di-reset seperti TUI/daemon; total sesi tetap kumulatif.
    ctx.usage.reset()
    const second = await ctx.runPromptWithVerify(STEP_LIMIT_CONTINUE_PROMPT, undefined, {
      kind: "continuation",
      continuedFrom: first?.outcome === "continued" ? first.ordinal : null,
      onStepLimit,
    })
    expect(second?.outcome).toBe("completed")
    const secondUsage = ctx.usage.get(ctx.modelRef.current)
    expect([secondUsage.inputTokens, secondUsage.outputTokens]).toEqual([240, 40])
    expect(ctx.usage.getSession(ctx.modelRef.current).inputTokens).toBe(360)
    await ctx.persistCurrent(secondUsage)
    await ctx.close()
    ctx = null

    // Provider menerima prompt internal lanjutan pada request kedua.
    expect(provider.requestCount()).toBe(2)
    const secondReqMessages = provider.requests()[1]?.messages as
      | Array<{ role?: string; content?: unknown }>
      | undefined
    expect(JSON.stringify(secondReqMessages)).toContain("reached the tool-step limit")

    // Presentasi: one user.message (root), turn.continued ada, tidak ada turn.failed.
    expect(domain.filter((e) => e.type === "user.message")).toHaveLength(1)
    expect(domain.find((e) => e.type === "user.message")?.text).toBe("root task")
    expect(domain.some((e) => e.type === "turn.continued")).toBe(true)
    expect(domain.some((e) => e.type === "turn.failed")).toBe(false)
    expect(domain.some((e) => e.type === "turn.completed")).toBe(true)
    const durable = loadPresentationEvents(sid, cwd)
    expect(durable.some((e) => e.type === "turn.continued")).toBe(true)
    expect(durable.filter((e) => e.type === "user.message")).toHaveLength(1)

    const turns = listSessionTurns(sid, cwd)
    expect(turns.map((t) => [t.status, t.kind, t.continuedFrom])).toEqual([
      ["CONTINUED", "user", null],
      ["COMPLETED", "continuation", 1],
    ])
    expect(listUserTurns(sid, cwd).map((t) => t.prompt)).toEqual(["root task"])

    // Baris `turns` = delta tiap segmen, bukan kumulatif.
    const db = new Database(join(cwd, ".minicode", "sessions.db"), { readonly: true })
    try {
      const rows = db
        .prepare("SELECT turn_idx, usage FROM turns WHERE session_id = ? ORDER BY turn_idx")
        .all(sid) as { turn_idx: number; usage: string | null }[]
      const parsed = rows.map((r) => JSON.parse(r.usage ?? "{}") as Record<string, unknown>)
      expect(rows.length).toBe(2)
      expect(parsed.map((u) => u.inputTokens)).toEqual([120, 240])
      expect(parsed.map((u) => u.outputTokens)).toEqual([30, 40])
    } finally {
      db.close()
    }
  } finally {
    if (ctx) await ctx.close().catch(() => {})
    provider.close()
  }
}, 60_000)

test("resume dengan sisa turns legacy: user.message dan turn.* tetap satu turnId ledger", async () => {
  const cwd = tempDir("resume-cwd")
  const home = tempDir("resume-home")
  const provider = startFakeProvider([
    { kind: "text", text: "jawaban satu", usage: { inputTokens: 10, outputTokens: 5 } },
    { kind: "text", text: "jawaban dua", usage: { inputTokens: 20, outputTokens: 8 } },
  ])
  writeConfig(cwd, provider.baseUrl)
  process.env.HOME = home
  process.env.USERPROFILE = home
  process.env.MINICODE_HOME = home

  const sid = "resume-legacy-turncount"
  let ctx: Awaited<ReturnType<typeof createCliSession>> | null = null
  try {
    ctx = await withSession({ cwd, sessionId: sid, maxSteps: 8 })
    await ctx.runPromptWithVerify("prompt satu", undefined, { kind: "user" })
    await ctx.persistCurrent(ctx.usage.get(ctx.modelRef.current))
    await ctx.close()
    ctx = null

    // Sisa baris `turns` legacy membuat resumeTurnCount (count) > ledgerMax.
    const db = new Database(join(cwd, ".minicode", "sessions.db"))
    try {
      const insert = db.prepare(
        "INSERT INTO turns (session_id, turn_idx, usage, ts) VALUES (?, ?, NULL, ?)",
      )
      for (const idx of [100, 101, 102]) insert.run(sid, idx, Date.now())
    } finally {
      db.close()
    }

    const before = loadPresentationEvents(sid, cwd)
    ctx = await withSession({ cwd, sessionId: sid, maxSteps: 8 })
    await ctx.runPromptWithVerify("prompt dua", undefined, { kind: "user" })
    await ctx.persistCurrent(ctx.usage.get(ctx.modelRef.current))
    await ctx.close()
    ctx = null

    const after = loadPresentationEvents(sid, cwd)
    const fresh = after.slice(before.length)
    expect(fresh.filter((e) => e.type === "user.message").map((e) => e.turnId)).toEqual([1])
    expect(fresh.filter((e) => e.type === "turn.started").map((e) => e.turnId)).toEqual([1])
    expect(fresh.filter((e) => e.type === "turn.completed").map((e) => e.turnId)).toEqual([1])
    expect(fresh.filter((e) => e.type === "model.completed").every((e) => e.turnId === 1)).toBe(
      true,
    )
  } finally {
    if (ctx) await ctx.close().catch(() => {})
    provider.close()
  }
}, 60_000)

test("stop decision: error diteruskan, ledger FAILED, tanpa turn.continued", async () => {
  const cwd = tempDir("stop-cwd")
  const home = tempDir("stop-home")
  const provider = startFakeProvider([
    {
      kind: "tool",
      id: "baca_stop",
      name: "read_file",
      args: { path: "tidak-ada.txt" },
    },
  ])
  writeConfig(cwd, provider.baseUrl)
  process.env.HOME = home
  process.env.USERPROFILE = home
  process.env.MINICODE_HOME = home

  const sid = "cont-stop"
  let ctx: Awaited<ReturnType<typeof createCliSession>> | null = null
  const domain: Array<{ type: string }> = []
  try {
    ctx = await withSession({ cwd, sessionId: sid, maxSteps: 1 })
    ctx.onDomainEvent((event) => domain.push(event as unknown as { type: string }))
    let rejected: unknown = null
    try {
      await ctx.runPromptWithVerify("root stop", undefined, {
        kind: "user",
        onStepLimit: ({ error }) => ({ action: "stop", error }),
      })
    } catch (err) {
      rejected = err
    }
    expect((rejected as { kind?: string } | null)?.kind).toBe("max_steps_exceeded")
    await ctx.close()
    ctx = null
    expect(domain.some((e) => e.type === "turn.continued")).toBe(false)
    expect(domain.some((e) => e.type === "turn.failed")).toBe(true)
    expect(loadPresentationEvents(sid, cwd).some((e) => e.type === "turn.failed")).toBe(true)
    expect(listSessionTurns(sid, cwd).map((t) => t.status)).toEqual(["FAILED"])
    expect(listUserTurns(sid, cwd).map((t) => t.prompt)).toEqual(["root stop"])
  } finally {
    if (ctx) await ctx.close().catch(() => {})
    provider.close()
  }
}, 60_000)
