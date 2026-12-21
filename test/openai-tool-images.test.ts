// [Audit 2026-12-02] OpenAI Chat Completions tidak menerima gambar di role
// `tool`. Adapter harus memindahkannya ke synthetic `user` message setelah
// seluruh run tool, dengan placeholder di tool result.
import { expect, test } from "bun:test"
import { createOpenAICompatProvider } from "#minicore/providers/openai-compat.ts"

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])
const NOT_IMAGE = new Uint8Array([1, 2, 3, 4])

async function capture(messages: unknown[]): Promise<Record<string, unknown>[]> {
  let body: { messages?: Record<string, unknown>[] } = {}
  const srv = Bun.serve({
    port: 0,
    fetch: async (req) => {
      body = (await req.json()) as typeof body
      return new Response(
        [
          `data: ${JSON.stringify({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] })}`,
          "",
          "data: [DONE]",
          "",
        ].join("\n"),
        { headers: { "content-type": "text/event-stream" } },
      )
    },
  })
  try {
    const provider = createOpenAICompatProvider({
      baseUrl: `http://127.0.0.1:${srv.port}/v1`,
      models: ["m"],
    })
    const ac = new AbortController()
    for await (const _ of provider.stream({ messages: messages as never, model: "m" }, ac.signal)) {
      // drain
    }
  } finally {
    srv.stop(true)
  }
  return body.messages ?? []
}

test("openai-compat: gambar tool dipindah ke synthetic user", async () => {
  const out = await capture([{ role: "tool", toolCallId: "t1", name: "read_image", content: PNG }])
  expect(out).toHaveLength(2)
  expect(out[0]?.role).toBe("tool")
  expect(JSON.stringify(out[0])).not.toContain("image_url")
  expect(JSON.stringify(out[0])).toContain("image omitted from tool result")
  expect(out[1]?.role).toBe("user")
  const user = JSON.stringify(out[1])
  expect(user).toContain("image_url")
  expect(user).toContain("Image from tool")
})

test("openai-compat: run tool paralel → semua tool dulu, satu user berisi 2 gambar", async () => {
  const out = await capture([
    { role: "tool", toolCallId: "t1", name: "shot", content: PNG },
    { role: "tool", toolCallId: "t2", name: "shot", content: PNG },
  ])
  expect(out.map((m) => m.role)).toEqual(["tool", "tool", "user"])
  const user = JSON.stringify(out[2])
  expect(user.match(/data:image\/png/g)?.length).toBe(2)
})

test("openai-compat: tool teks array tidak berubah dan tanpa user sintetis", async () => {
  const out = await capture([
    {
      role: "tool",
      toolCallId: "t1",
      name: "bash",
      content: [{ type: "text", text: "hasil" }],
    },
  ])
  expect(out).toHaveLength(1)
  expect(out[0]?.role).toBe("tool")
  expect(JSON.stringify(out[0])).toContain("hasil")
})

test("openai-compat: biner non-gambar tetap placeholder teks", async () => {
  const out = await capture([{ role: "tool", toolCallId: "t1", name: "bin", content: NOT_IMAGE }])
  expect(out).toHaveLength(1)
  expect(JSON.stringify(out[0])).toContain("[binary: 4 bytes]")
})
