// [Audit 2026-12-02] Router tidak boleh mengubah Uint8Array menjadi base64
// untuk provider yang native gambar (anthropic, openai-compat, responses).
// Regresi ini membuat cabang input_image Responses menjadi dead code.
import { expect, test } from "bun:test"
import type { ModelProvider } from "#minicore/core/provider.ts"
import { createRouterProvider } from "../src/providers/router.ts"

function provider(kind: string, seen: { content?: unknown }[]): ModelProvider & { kind: string } {
  return {
    id: `p-${kind}`,
    kind,
    models: ["m"],
    async *stream(req) {
      seen.push(...req.messages.map((m) => ({ content: (m as { content?: unknown }).content })))
      yield { type: "finish", reason: "stop" } as never
    },
  }
}

async function run(kind: string): Promise<{ content?: unknown }[]> {
  const seen: { content?: unknown }[] = []
  const router = createRouterProvider({ providers: [provider(kind, seen)] })
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3])
  const ac = new AbortController()
  for await (const _ of router.stream(
    {
      messages: [{ role: "tool", toolCallId: "t1", name: "read_image", content: png }],
      model: "m",
    },
    ac.signal,
  )) {
  }
  return seen
}

test("router: responses mempertahankan Uint8Array (input_image native)", async () => {
  const seen = await run("responses")
  expect(seen[0]?.content).toBeInstanceOf(Uint8Array)
})

test("router: anthropic + openai-compat mempertahankan Uint8Array", async () => {
  expect((await run("anthropic"))[0]?.content).toBeInstanceOf(Uint8Array)
  expect((await run("openai-compat"))[0]?.content).toBeInstanceOf(Uint8Array)
})

test("router: provider kustom tetap dikonversi base64 teks", async () => {
  const seen = await run("custom")
  expect(typeof seen[0]?.content).toBe("string")
})
