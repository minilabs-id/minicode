import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ProviderError } from "#minicore/core/errors.ts"
import type { ModelProvider, StreamRequest } from "#minicore/core/provider.ts"
import type { Message } from "#minicore/core/types.ts"
import { createOpenAICompatProvider } from "#minicore/providers/openai-compat.ts"
import { createChildCompaction } from "../cli/bootstrap/presentation-bridge.ts"
import { createCliSession } from "../cli/setup.ts"
import { globalConfigPath, writeConfigAtomic } from "../src/config.ts"
import { LIMITS } from "../src/constants.ts"
import {
  compactWithLlm,
  createLlmCompaction,
  isSyntheticSummary,
} from "../src/policy/compaction.ts"
import { validateCompactionSummary } from "../src/policy/compaction-validate.ts"
import { getRecoveryProfile } from "../src/policy/recovery-budget.ts"
import { createAnthropicProvider } from "../src/providers/anthropic.ts"
import { __resetEffortMemoryForTest, withEffortFallback } from "../src/providers/effort.ts"
import { withStreamGuards } from "../src/providers/guards.ts"
import { createResponsesProvider } from "../src/providers/responses.ts"
import { createRouterProvider } from "../src/providers/router.ts"
import { isolateHomeForTests } from "./helpers/hermetic-home.ts"

isolateHomeForTests()

const STREAM_ACTIVITY_SYMBOL = Symbol.for("minicode.streamActivity")
const storeOf = (messages: Message[]) => ({ messages }) as never
const servers: Array<ReturnType<typeof Bun.serve>> = []
const tempDirs: string[] = []

function makeTempDir(prefix = "minicode-compact-audit-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (servers.length > 0) {
    try {
      servers.pop()?.stop(true)
    } catch {}
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!
    try {
      rmSync(d, { recursive: true, force: true })
    } catch {}
  }
})

function verboseConvo(pairs = 12): Message[] {
  const out: Message[] = []
  for (let i = 0; i < pairs; i++) {
    out.push({ role: "user", content: `pertanyaan ke-${i} ${"x".repeat(250)}` })
    out.push({ role: "assistant", content: `jawaban ke-${i} ${"y".repeat(250)}` })
  }
  return out
}

describe("Compaction resilience, thinking suppression, validation, and anti-thrash", () => {
  test("withStreamGuards forwards SSE keepalive wire activity upward and compactWithLlm arms STREAM_ACTIVITY_SYMBOL", async () => {
    let parentPulses = 0
    const parentCtl = new AbortController()
    Object.defineProperty(parentCtl.signal, STREAM_ACTIVITY_SYMBOL, {
      value: () => {
        parentPulses++
      },
      configurable: true,
    })

    const server = Bun.serve({
      port: 0,
      fetch() {
        const enc = new TextEncoder()
        const body = new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(enc.encode(": OPENROUTER PROCESSING\n\n"))
            await Bun.sleep(20)
            controller.enqueue(
              enc.encode(
                `data: ${JSON.stringify({ choices: [{ delta: { content: "Ringkasan keepalive" } }] })}\n\n`,
              ),
            )
            controller.enqueue(
              enc.encode(
                `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`,
              ),
            )
            controller.enqueue(enc.encode("data: [DONE]\n\n"))
            controller.close()
          },
        })
        return new Response(body, { headers: { "content-type": "text/event-stream" } })
      },
    })
    servers.push(server)

    const compat = createOpenAICompatProvider({
      id: "compat-keepalive",
      baseUrl: `http://127.0.0.1:${server.port}/v1`,
      apiKey: "k",
      models: ["m1"],
      defaultModel: "m1",
    })
    const guarded = withStreamGuards(compat, { firstByteTimeoutMs: 500, idleTimeoutMs: 500 })
    const events: string[] = []
    for await (const ev of guarded.stream(
      { messages: [{ role: "user", content: "hi" }], model: "m1" },
      parentCtl.signal,
    )) {
      if (ev.type === "text") events.push(ev.text)
    }
    expect(events.join("")).toBe("Ringkasan keepalive")
    expect(parentPulses).toBeGreaterThanOrEqual(2)

    let sawActivityHook = false
    let capturedUsage: Record<string, unknown> | undefined
    const spyingProvider: ModelProvider = {
      id: "spy",
      models: ["gpt-5"],
      async *stream(req, sig) {
        const hook = (sig as unknown as Record<symbol, unknown>)[STREAM_ACTIVITY_SYMBOL]
        sawActivityHook = typeof hook === "function"
        if (typeof hook === "function") (hook as () => void)()
        expect(req.disableThinking).toBe(true)
        expect(req.purpose).toBe("compaction")
        yield {
          type: "extension",
          kind: "effective-model",
          data: { effective: "m2", provider: "p2" },
        }
        yield { type: "text", text: "RINGKASAN OK" }
        yield { type: "finish", reason: "stop" }
        // Usage setelah finish tetap tertangkap.
        yield {
          type: "extension",
          kind: "usage",
          data: { inputTokens: 210, outputTokens: 45, totalTokens: 255 },
        }
      },
    }
    const out = await compactWithLlm(storeOf(verboseConvo()), {
      keepRecentTurns: 1,
      provider: spyingProvider,
      getModel: () => "gpt-5",
      onUsage: (u) => {
        capturedUsage = u
      },
    })
    expect(sawActivityHook).toBe(true)
    expect(String(out[0]!.content)).toContain("RINGKASAN OK")
    expect(capturedUsage).toMatchObject({ inputTokens: 210, outputTokens: 45, model: "gpt-5" })
  })

  test("router emits activity pulses across Retry-After wait and compactAsync retries 429 & shrinks input on stall", async () => {
    let pulses = 0
    const sigCtl = new AbortController()
    Object.defineProperty(sigCtl.signal, STREAM_ACTIVITY_SYMBOL, {
      value: () => {
        pulses++
      },
      configurable: true,
    })

    let calls = 0
    const rateLimitedProvider: ModelProvider = {
      id: "rl",
      models: ["m1"],
      async *stream() {
        calls++
        if (calls === 1) throw new ProviderError("rate_limit", "429 slow down", 15)
        yield { type: "text", text: "RINGKASAN RL" }
        yield { type: "finish", reason: "stop" }
      },
    }
    const router = createRouterProvider({
      providers: [rateLimitedProvider],
      maxRetryAfterMs: 2_000,
    })
    const texts: string[] = []
    for await (const ev of router.stream(
      { messages: [{ role: "user", content: "hi" }], model: "rl::m1" },
      sigCtl.signal,
    )) {
      if (ev.type === "text") texts.push(ev.text)
    }
    expect(calls).toBe(2)
    expect(texts.join("")).toBe("RINGKASAN RL")
    expect(pulses).toBeGreaterThanOrEqual(2)

    // compactAsync: retry 429 (non-permanent) dan shrink input pasca-stall.
    const seenPromptLens: number[] = []
    let attempt = 0
    const flakyProvider: ModelProvider = {
      id: "flaky",
      models: ["m1"],
      async *stream(req) {
        attempt++
        seenPromptLens.push(String(req.messages[0]?.content ?? "").length)
        if (attempt === 1) throw new ProviderError("rate_limit", "429 busy")
        if (attempt === 2) {
          throw new ProviderError(
            "server",
            "provider sent nothing for 25000ms (connection stalled)",
          )
        }
        yield { type: "text", text: "RINGKASAN PULIH" }
        yield { type: "finish", reason: "stop" }
      },
    }
    const strategy = createLlmCompaction({
      provider: flakyProvider,
      model: "m1",
      getContextWindowTokens: () => 200_000,
      recoveryProfile: getRecoveryProfile("resilient"),
    })
    const compacted = await strategy.compactAsync!(
      storeOf(verboseConvo(45)),
      { keepRecentTurns: 1 },
      new AbortController().signal,
    )
    expect(attempt).toBe(3)
    expect(seenPromptLens[2]!).toBeLessThan(seenPromptLens[1]!)
    expect(String(compacted[0]!.content)).toContain("RINGKASAN PULIH")

    // Kuota permanen tetap fail-fast (1 attempt).
    let permanentCalls = 0
    const permanentStrategy = createLlmCompaction({
      provider: {
        id: "perm",
        models: ["m1"],
        async *stream() {
          permanentCalls++
          if (permanentCalls >= 1) {
            throw new ProviderError(
              "rate_limit",
              "Daily usage limit exceeded: at most 1 pt per day",
            )
          }
          yield* []
        },
      },
      model: "m1",
      recoveryProfile: getRecoveryProfile("patient"),
    })
    await expect(
      permanentStrategy.compactAsync!(
        storeOf(verboseConvo()),
        { keepRecentTurns: 1 },
        new AbortController().signal,
      ),
    ).rejects.toThrow(/Daily usage limit exceeded/)
    expect(permanentCalls).toBe(1)
  })

  test("disableThinking & purpose:'compaction' isolate Anthropic, Responses, Effort, OpenAI-compat, dan memberi headroom wire maxTokens", async () => {
    __resetEffortMemoryForTest()
    const anthropicBodies: Record<string, unknown>[] = []
    const anthropicHeaders: string[] = []
    const anthServer = Bun.serve({
      port: 0,
      async fetch(req) {
        anthropicHeaders.push(req.headers.get("anthropic-beta") ?? "")
        anthropicBodies.push((await req.json()) as Record<string, unknown>)
        return new Response(
          'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"OK"}}\n\nevent: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n',
          { headers: { "content-type": "text/event-stream" } },
        )
      },
    })
    servers.push(anthServer)
    const anth = createAnthropicProvider({
      apiKey: "ant-k",
      baseUrl: `http://127.0.0.1:${anthServer.port}`,
      models: ["claude-sonnet-4-5", "claude-sonnet-4-6"],
      reasoningEffort: "high",
    })
    for await (const _ of anth.stream(
      {
        messages: [{ role: "user", content: "ringkas" }],
        model: "claude-sonnet-4-5",
        maxTokens: 1500,
        disableThinking: true,
        purpose: "compaction",
      },
      new AbortController().signal,
    )) {
    }
    expect(anthropicBodies[0]?.thinking).toBeUndefined()
    expect(anthropicBodies[0]?.output_config).toBeUndefined()
    expect(anthropicHeaders[0]).not.toContain("thinking-2024-12-16")

    // Responses API: side-call compaction tidak memutus previous_response_id sesi utama & turunkan effort ke low.
    const responsesBodies: Record<string, unknown>[] = []
    let respSeq = 0
    const respServer = Bun.serve({
      port: 0,
      async fetch(req) {
        responsesBodies.push((await req.json()) as Record<string, unknown>)
        const id = `resp_${++respSeq}`
        return new Response(
          `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "hi" })}\n\ndata: ${JSON.stringify({ type: "response.completed", response: { id } })}\n\n`,
          { headers: { "content-type": "text/event-stream" } },
        )
      },
    })
    servers.push(respServer)
    const resp = createResponsesProvider({
      baseUrl: `http://127.0.0.1:${respServer.port}/v1`,
      apiKey: "oa-k",
      models: ["gpt-5"],
      reasoningEffort: "high",
    })
    const m1: Message = { role: "user", content: "turn 1" }
    const m2: Message = { role: "assistant", content: "jawab 1" }
    const m3: Message = { role: "user", content: "turn 2" }
    for await (const _ of resp.stream(
      { messages: [m1], model: "gpt-5" },
      new AbortController().signal,
    )) {
    }
    for await (const _ of resp.stream(
      {
        messages: [{ role: "user", content: "ringkas" }],
        model: "gpt-5",
        maxTokens: 2048,
        disableThinking: true,
        purpose: "compaction",
      },
      new AbortController().signal,
    )) {
    }
    for await (const _ of resp.stream(
      { messages: [m1, m2, m3], model: "gpt-5" },
      new AbortController().signal,
    )) {
    }
    expect((responsesBodies[1]?.reasoning as { effort?: string } | undefined)?.effort).toBe("low")
    expect(responsesBodies[1]?.previous_response_id).toBeUndefined()
    expect(responsesBodies[2]?.previous_response_id).toBe("resp_1")

    // withEffortFallback melewati primary effort bila disableThinking:true.
    let primaryCalls = 0
    let fallbackCalls = 0
    const effortWrapped = withEffortFallback(
      {
        id: "p",
        models: ["m"],
        async *stream() {
          primaryCalls++
          yield { type: "text" as const, text: "primary" }
          yield { type: "finish" as const, reason: "stop" as const }
        },
      },
      {
        id: "p",
        models: ["m"],
        async *stream() {
          fallbackCalls++
          yield { type: "text" as const, text: "fallback" }
          yield { type: "finish" as const, reason: "stop" as const }
        },
      },
      { providerId: "p", effort: "high" },
    )
    for await (const _ of effortWrapped.stream(
      { messages: [{ role: "user", content: "c" }], model: "m", disableThinking: true },
      new AbortController().signal,
    )) {
    }
    expect(primaryCalls).toBe(0)
    expect(fallbackCalls).toBe(1)

    // OpenAI-compat langsung tidak mengirim reasoning_effort bila disableThinking:true.
    const compatBodies: Record<string, unknown>[] = []
    const compatServer = Bun.serve({
      port: 0,
      async fetch(req) {
        compatBodies.push((await req.json()) as Record<string, unknown>)
        return new Response(
          `data: ${JSON.stringify({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
          { headers: { "content-type": "text/event-stream" } },
        )
      },
    })
    servers.push(compatServer)
    const directCompat = createOpenAICompatProvider({
      baseUrl: `http://127.0.0.1:${compatServer.port}/v1`,
      apiKey: "k",
      models: ["gpt-5"],
      reasoningEffort: "high",
    })
    for await (const _ of directCompat.stream(
      {
        messages: [{ role: "user", content: "ringkas" }],
        model: "gpt-5",
        disableThinking: true,
      },
      new AbortController().signal,
    )) {
    }
    expect(compatBodies[0]?.reasoning_effort).toBeUndefined()

    // compactWithLlm memberi headroom wireMaxTokens untuk reasoning model bila maxSummaryTokens tak dikunci.
    const seenReq: StreamRequest[] = []
    await compactWithLlm(storeOf(verboseConvo()), {
      keepRecentTurns: 1,
      model: "deepseek-reasoner",
      provider: {
        id: "ds",
        models: ["deepseek-reasoner"],
        async *stream(req) {
          seenReq.push(req)
          yield { type: "text", text: "RINGKASAN REASONER" }
          yield { type: "finish", reason: "stop" }
        },
      },
    })
    expect(seenReq[0]?.maxTokens).toBeGreaterThanOrEqual(4_096)
  })

  test("scrubbedPrefix mempertahankan ekor terbaru, grounding memvalidasi tool args > 60 char & XML terpotong", async () => {
    const deepPath = "src/very/deep/nested/directory/structure/real_feature_module.ts"
    let sentPrompt = ""
    const messages: Message[] = [
      { role: "user", content: "Awal masalah A" },
      { role: "assistant", content: `Menginvestigasi bagian awal ${"a".repeat(240)}` },
      ...verboseConvo(15),
      {
        role: "assistant",
        content: "",
        toolCalls: [
          {
            id: "tc-long",
            name: "read_file",
            args: { extraPadding: "z".repeat(80), path: deepPath },
          },
        ],
      },
      {
        role: "tool",
        toolCallId: "tc-long",
        name: "read_file",
        content: "TERBARU_BUKTI_AUDIT_XYZ",
      },
      { role: "user", content: "Turn aktif terakhir" },
    ]
    const out = await compactWithLlm(storeOf(messages), {
      keepRecentTurns: 1,
      maxInputChars: 3_000,
      provider: {
        id: "p",
        models: ["m"],
        async *stream(req) {
          sentPrompt = String(req.messages[0]?.content ?? "")
          yield {
            type: "text",
            text: `<goal>Selesaikan audit</goal>\n<files>${deepPath}: read</files>\n<findings>TERBARU_BUKTI_AUDIT_XYZ</findings>`,
          }
          yield { type: "finish", reason: "stop" }
        },
      },
    })
    expect(sentPrompt).toContain("TERBARU_BUKTI_AUDIT_XYZ")
    expect(sentPrompt).toContain("[...middle context omitted...]")
    expect(String(out[0]!.content)).toContain(deepPath)

    // XML terpotong sebelum </open> tetap valid bila tag >= 2 dan isi efektif lebih pendek.
    const shortPrefix =
      "- user: ringkas perubahan pada src/tools/bash.ts dan src/app/session.ts segera"
    const truncatedXml =
      "<goal>ringkas perubahan</goal>\n" +
      "<steering>unknown</steering>\n" +
      "<files>src/tools/bash.ts</files>\n" +
      "[LLM summary truncated; remaining content elided]"
    expect(truncatedXml.length).toBeGreaterThan(shortPrefix.length)
    const checked = validateCompactionSummary(truncatedXml, shortPrefix)
    expect(checked.ok).toBe(true)

    // Penyebutan "Previous context (" di tengah kalimat bukan duplikasi header baris.
    const inlineQuote =
      "RINGKASAN: audit mendeteksi marker `Previous context (` dan juga string `Previous context (` pada log."
    expect(validateCompactionSummary(inlineQuote, "x".repeat(500)).ok).toBe(true)
  })

  test("anti-thrash membandingkan prior + prefix agar siklus ke-2+ dengan 1 pesan prefix tidak mematikan LLM", async () => {
    let callCount = 0
    const strategy = createLlmCompaction({
      provider: {
        id: "steady",
        models: ["m"],
        async *stream() {
          callCount++
          yield { type: "text", text: `RINGKASAN SIKLUS ${callCount}` }
          yield { type: "finish", reason: "stop" }
        },
      },
    })
    let history: Message[] = [...verboseConvo(4), { role: "user", content: "tail 0" }]
    for (let i = 1; i <= 4; i++) {
      history = [
        ...(await strategy.compactAsync!(
          storeOf(history),
          { keepRecentTurns: 1 },
          new AbortController().signal,
        )),
        { role: "user", content: `turn baru ${i}` },
      ]
      expect(isSyntheticSummary(history[0]!)).toBe(true)
    }
    expect(callCount).toBe(4)
  })

  test("createChildCompaction memakai resolved contextModelIdentity dan DEEPSEEK_API_KEY tidak membajak router sesi", async () => {
    const requestedModelsForWindow: Array<string | undefined> = []
    const seenCompactionModels: Array<string | undefined> = []
    const childCompaction = createChildCompaction({
      provider: {
        id: "router",
        models: ["claude-sonnet-4"],
        async *stream(req: StreamRequest) {
          seenCompactionModels.push(req.model)
          yield { type: "text" as const, text: "CHILD RINGKASAN" }
          yield { type: "finish" as const, reason: "stop" as const }
        },
      },
      model: "claude-sonnet-4",
      contextWindowTokensForModel: (m) => {
        requestedModelsForWindow.push(m)
        return 200_000
      },
      getContextModel: () => "anthropic::claude-sonnet-4",
    })
    await childCompaction.compactAsync!(
      storeOf(verboseConvo()),
      { keepRecentTurns: 1 },
      new AbortController().signal,
    )
    expect(requestedModelsForWindow).toContain("anthropic::claude-sonnet-4")
    expect(seenCompactionModels).toEqual(["anthropic::claude-sonnet-4"])

    // Verifikasi createCliSession tidak ter-hijack oleh DEEPSEEK_API_KEY saat env opt-in tidak diset.
    const ws = makeTempDir()
    const origDeepSeekKey = process.env.DEEPSEEK_API_KEY
    const origDeepSeekUrl = process.env.DEEPSEEK_BASE_URL
    const origUseDs = process.env.MINICODE_COMPACTION_USE_DEEPSEEK
    const origCompKey = process.env.MINICODE_COMPACTION_API_KEY

    let sessionHits = 0
    let compactionHits = 0
    let hijackHits = 0
    const sessionServer = Bun.serve({
      port: 0,
      async fetch(req) {
        sessionHits++
        const body = (await req.json()) as { messages?: Array<{ content?: unknown }> }
        const firstText = String(body.messages?.[0]?.content ?? "")
        const isCompactionCall = firstText.includes("<INPUT>")
        if (isCompactionCall) compactionHits++
        const reply = isCompactionCall
          ? "RINGKASAN ROUTER SESI"
          : `JAWABAN PANJANG ${"z".repeat(4_000)}`
        const enc = new TextEncoder()
        return new Response(
          enc.encode(
            `data: ${JSON.stringify({ choices: [{ delta: { content: reply }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
          ),
          { headers: { "content-type": "text/event-stream" } },
        )
      },
    })
    const hijackServer = Bun.serve({
      port: 0,
      fetch() {
        hijackHits++
        return new Response("forbidden hijack", { status: 401 })
      },
    })
    servers.push(sessionServer, hijackServer)

    try {
      await writeConfigAtomic(globalConfigPath(), {
        providers: [
          {
            id: "local-mock",
            baseUrl: `http://127.0.0.1:${sessionServer.port}/v1`,
            apiKey: "test-key",
            models: ["mock-1"],
            contextWindows: { "mock-1": 16_000 },
          },
        ],
      })
      process.env.DEEPSEEK_API_KEY = "ds-hijack-key"
      process.env.DEEPSEEK_BASE_URL = `http://127.0.0.1:${hijackServer.port}/v1`
      delete process.env.MINICODE_COMPACTION_USE_DEEPSEEK
      delete process.env.MINICODE_COMPACTION_API_KEY

      const cliSess = await createCliSession({
        cwd: ws,
        sessionId: "compaction-routing-audit",
        prompt: "p",
        enterRepl: false,
        verbose: false,
        allowAll: false,
        ask: false,
        allowlist: false,
        verify: false,
        contextWindowTokens: 16_000,
      })
      try {
        const compactedEvents: string[] = []
        cliSess.session.events.on("context:compacted", (e) => {
          compactedEvents.push(e.reason)
        })
        await cliSess.session.run(`Turn 1: ${"audit-konteks-panjang ".repeat(500)}`)
        await cliSess.session.run(`Turn 2: ${"lanjutan-konteks-audit ".repeat(500)}`)
        await cliSess.session.run(`Turn 3: ${"verifikasi-router-sesi ".repeat(500)}`)
        await cliSess.session.run(`Turn 4: ${"kompaksi-harus-jalan ".repeat(500)}`)
        expect(hijackHits).toBe(0)
        expect(compactedEvents.some((r) => r.startsWith("llm-failed:"))).toBe(false)
        expect(compactedEvents.some((r) => r.startsWith("pressure:"))).toBe(true)
        expect(compactionHits).toBeGreaterThanOrEqual(1)
        expect(sessionHits).toBeGreaterThanOrEqual(5)
      } finally {
        await cliSess.close()
      }
    } finally {
      if (origDeepSeekKey === undefined) delete process.env.DEEPSEEK_API_KEY
      else process.env.DEEPSEEK_API_KEY = origDeepSeekKey
      if (origDeepSeekUrl === undefined) delete process.env.DEEPSEEK_BASE_URL
      else process.env.DEEPSEEK_BASE_URL = origDeepSeekUrl
      if (origUseDs === undefined) delete process.env.MINICODE_COMPACTION_USE_DEEPSEEK
      else process.env.MINICODE_COMPACTION_USE_DEEPSEEK = origUseDs
      if (origCompKey === undefined) delete process.env.MINICODE_COMPACTION_API_KEY
      else process.env.MINICODE_COMPACTION_API_KEY = origCompKey
    }
  })

  test("LIMITS compaction timeout bernilai proporsional dan aman terhadap payload besar", () => {
    expect(LIMITS.COMPACTION_LLM_FIRST_BYTE_TIMEOUT_MS).toBeGreaterThanOrEqual(60_000)
    expect(LIMITS.COMPACTION_LLM_IDLE_TIMEOUT_MS).toBeGreaterThanOrEqual(30_000)
    expect(LIMITS.COMPACTION_LLM_TIMEOUT_MS).toBeGreaterThanOrEqual(120_000)
    expect(LIMITS.COMPACTION_LLM_BUDGET_MS).toBeGreaterThanOrEqual(180_000)
  })

  test("2 turn besar dengan keepRecentTurns=3 melakukan step-down ke LLM, bukan jatuh senyap ke mekanikal", async () => {
    let llmCalls = 0
    const strategy = createLlmCompaction({
      provider: {
        id: "stepdown",
        models: ["m"],
        async *stream() {
          llmCalls++
          yield { type: "text", text: "RINGKASAN STEPDOWN LLM" }
          yield { type: "finish", reason: "stop" }
        },
      },
    })
    const twoTurns: Message[] = [
      { role: "user", content: `turn pertama panjang ${"a".repeat(600)}` },
      { role: "assistant", content: `jawaban pertama panjang ${"b".repeat(600)}` },
      { role: "user", content: "turn kedua aktif" },
    ]
    const out = await strategy.compactAsync!(
      storeOf(twoTurns),
      { keepRecentTurns: 3 },
      new AbortController().signal,
    )
    expect(llmCalls).toBe(1)
    expect(String(out[0]!.content)).toContain("RINGKASAN STEPDOWN LLM")
    expect(out).toHaveLength(2)
  })
})
