// P1 (2026-12-21): reasoning_content lintas-turn tidak boleh dipantulkan semua,
// dan jawaban kosong dari openai-compat (mis. reasoning-only + finish stop)
// tidak boleh lolos sebagai turn selesai yang sukses.
import { afterEach, expect, test } from "bun:test"
import * as minicore from "#minicore"
import type { Message } from "#minicore/core/types.ts"
import type { ProviderEvent } from "#minicore/core/provider.ts"
import { createOpenAICompatProvider } from "#minicore/providers/openai-compat.ts"

const origFetch = globalThis.fetch
const origReasoningEnv = process.env.MINICORE_REASONING_HISTORY
const origReasoningEnvLegacy = process.env.MINICODE_REASONING_HISTORY

afterEach(() => {
  globalThis.fetch = origFetch
  if (origReasoningEnv === undefined) delete process.env.MINICORE_REASONING_HISTORY
  else process.env.MINICORE_REASONING_HISTORY = origReasoningEnv
  if (origReasoningEnvLegacy === undefined) delete process.env.MINICODE_REASONING_HISTORY
  else process.env.MINICODE_REASONING_HISTORY = origReasoningEnvLegacy
})

function sseResponse(chunks: string[]): Response {
  return new Response(chunks.join(""), {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  })
}

function okSse(): Response {
  return sseResponse([
    'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n',
    "data: [DONE]\n\n",
  ])
}

function emptyReasoningSse(): Response {
  return sseResponse([
    'data: {"choices":[{"delta":{"reasoning_content":"berpikir"},"finish_reason":null}]}\n\n',
    'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
    "data: [DONE]\n\n",
  ])
}

function wireMessages(): Message[] {
  return [
    { role: "user", content: "turn lama" },
    { role: "assistant", content: "jawaban lama", reasoning: "OLD-REASON" },
    { role: "user", content: "turn baru" },
    {
      role: "assistant",
      content: "",
      reasoning: "CURRENT-REASON",
      toolCalls: [{ id: "call_1", name: "bash", args: { cmd: "echo hi" } }],
    },
    { role: "tool", toolCallId: "call_1", name: "bash", content: "hi" },
  ]
}

async function captureRequest(
  opts: {
    reasoningHistory?: "current-turn" | "all" | "none"
    disableThinking?: boolean
  } = {},
): Promise<Array<Record<string, unknown>>> {
  let captured: Array<Record<string, unknown>> = []
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    const parsed = JSON.parse(String(init?.body ?? "{}")) as {
      messages?: Array<Record<string, unknown>>
    }
    captured = parsed.messages ?? []
    return okSse()
  }) as unknown as typeof fetch
  const provider = createOpenAICompatProvider({
    id: "test-wire",
    baseUrl: "https://example.test/v1",
    models: ["m"],
    apiKey: "k",
    ...(opts.reasoningHistory ? { reasoningHistory: opts.reasoningHistory } : {}),
  })
  const ac = new AbortController()
  for await (const _ev of provider.stream(
    {
      messages: wireMessages(),
      model: "m",
      ...(opts.disableThinking ? { disableThinking: true } : {}),
    },
    ac.signal,
  )) {
    // habiskan stream
  }
  return captured
}

test("provider: reasoning_content turn lama tidak dikirim; tool-loop turn aktif tetap dikirim", async () => {
  delete process.env.MINICORE_REASONING_HISTORY
  delete process.env.MINICODE_REASONING_HISTORY
  const wire = await captureRequest()
  expect(wire).toHaveLength(5)
  expect(wire[1]!.reasoning_content).toBeUndefined()
  expect(wire[3]!.reasoning_content).toBe("CURRENT-REASON")
})

test("provider: mode env all mempertahankan reasoning seluruh history, none menghapus semua", async () => {
  process.env.MINICORE_REASONING_HISTORY = "all"
  const allWire = await captureRequest()
  expect(allWire[1]!.reasoning_content).toBe("OLD-REASON")
  expect(allWire[3]!.reasoning_content).toBe("CURRENT-REASON")

  delete process.env.MINICORE_REASONING_HISTORY
  const noneWire = await captureRequest({ reasoningHistory: "none" })
  expect(noneWire[1]!.reasoning_content).toBeUndefined()
  expect(noneWire[3]!.reasoning_content).toBeUndefined()
})

test("provider: panggilan sampingan disableThinking tidak membawa reasoning_content", async () => {
  const wire = await captureRequest({ reasoningHistory: "all", disableThinking: true })
  expect(wire[1]!.reasoning_content).toBeUndefined()
  expect(wire[3]!.reasoning_content).toBeUndefined()
})

test("openai-compat: reasoning-only finish stop ditolak sebagai empty response", async () => {
  globalThis.fetch = (async () => emptyReasoningSse()) as unknown as typeof fetch
  const provider = createOpenAICompatProvider({
    id: "empty-compat",
    baseUrl: "https://example.test/v1",
    models: ["m"],
    apiKey: "k",
  })
  const ac = new AbortController()
  const events: ProviderEvent[] = []
  let error: unknown
  try {
    for await (const ev of provider.stream(
      { messages: [{ role: "user", content: "halo" }], model: "m" },
      ac.signal,
    )) {
      events.push(ev)
    }
  } catch (e) {
    error = e
  }
  expect(error).toMatchObject({ category: "server" })
  expect((error as Error).message).toMatch(/empty response/)
  expect(events.some((ev) => ev.type === "finish")).toBe(false)
})

test("kernel: empty response openai-compat di-retry lalu sukses bila percobaan berikutnya berisi", async () => {
  let fetchCalls = 0
  globalThis.fetch = (async () => {
    fetchCalls++
    return fetchCalls === 1 ? emptyReasoningSse() : okSse()
  }) as unknown as typeof fetch
  const provider = createOpenAICompatProvider({
    id: "retry-compat",
    baseUrl: "https://example.test/v1",
    models: ["m"],
    apiKey: "k",
  })
  const session = minicore.createSession({
    provider,
    permissions: { check: async () => "allow" as const },
    contextWindowTokens: 30_000,
    recovery: {
      onError: (_e, attempt) => (attempt > 3 ? { type: "throw" } : { type: "retry", delayMs: 0 }),
      onLength: () => ({ type: "throw" }),
    },
  })
  const result = await session.run("halo", {})
  expect(result.finalText).toBe("ok")
  expect(fetchCalls).toBe(2)
})
