// [Audit 2026-12-02 / R7] Early microcompact opt-in: pemicu pemangkasan hasil
// tool lama SEBELUM tekanan jendela, tanpa notice transkrip. Kontrak lama
// (default nonaktif) harus tetap utuh.
import { expect, test } from "bun:test"
import * as tk from "#minicore"
import { collectEvents, FakeProvider, finish, text, tool, toolCall } from "#minicore/test/fakes.ts"

const { createSession, defaultTokenEstimator } = tk
const allowAll = { check: async () => "allow" as const, describeDenial: () => undefined }

function microCompaction(trimmed: string) {
  return {
    kind: "test-micro",
    compact(store: { messages: unknown[] }) {
      return store.messages as never
    },
    microcompact(store: { messages: { role: string }[] }) {
      return store.messages.map((m) =>
        m.role === "tool" ? { ...m, content: trimmed } : m,
      ) as never
    },
  }
}

function bigToolResponses() {
  return [
    { events: [toolCall("bash", {}, "c1"), finish("tool_calls")] },
    { events: [text("selesai"), finish("stop")] },
  ]
}

test("earlyMicrocompactTokens memangkas hasil tool lama tanpa notice tekanan", async () => {
  const provider = new FakeProvider(bigToolResponses() as never)
  const s = createSession({
    provider,
    permissions: allowAll,
    tools: [tool("bash", async () => "a".repeat(20_000)) as never],
    contextWindowTokens: 200_000,
    earlyMicrocompactTokens: 1_000,
    estimator: defaultTokenEstimator,
    compaction: microCompaction("[hasil tool lama dipangkas]") as never,
  })
  const { events, unsubscribe } = collectEvents(s.events)
  try {
    await s.run("pakai tool", {})
    await s.run("lanjut", {})
  } finally {
    unsubscribe()
  }
  const second = provider.requests[1] as { messages: { role: string; content: unknown }[] }
  const toolMsgs = second.messages.filter((m) => m.role === "tool")
  expect(toolMsgs.length).toBeGreaterThan(0)
  expect(toolMsgs.some((m) => String(m.content) === "[hasil tool lama dipangkas]")).toBe(true)
  // Early micro tidak boleh mengaku sebagai kompaksi penuh ke UI.
  const notices = events.filter(
    (e) =>
      e.type === "context:compacted" &&
      String((e as { reason?: string }).reason ?? "").startsWith("microcompact:"),
  )
  expect(notices.length).toBe(0)
})

test("tanpa earlyMicrocompactTokens hasil tool lama tidak dipangkas lebih awal", async () => {
  const provider = new FakeProvider(bigToolResponses() as never)
  const s = createSession({
    provider,
    permissions: allowAll,
    tools: [tool("bash", async () => "a".repeat(20_000)) as never],
    contextWindowTokens: 200_000,
    estimator: defaultTokenEstimator,
    compaction: microCompaction("[hasil tool lama dipangkas]") as never,
  })
  await s.run("pakai tool", {})
  await s.run("lanjut", {})
  const second = provider.requests[1] as { messages: { role: string; content: unknown }[] }
  const toolMsgs = second.messages.filter((m) => m.role === "tool")
  expect(toolMsgs.some((m) => String(m.content).startsWith("a".repeat(100)))).toBe(true)
})
