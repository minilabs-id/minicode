import { afterEach, expect, test } from "bun:test"
import { extractMcpContent, extractMcpText } from "../src/mcp/client.ts"
import { toAnthropicMessages } from "../src/providers/anthropic.ts"
import { visionCapabilityFor } from "../src/providers/vision.ts"

// [Audit 2026-12-02 / R10b] Konten image dari MCP tidak boleh dibuang menjadi
// teks "binary skipped"; capability gambar menentukan batas/encoding.

const PNG_1X1 = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
])

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64")

afterEach(() => {
  delete process.env.MINICODE_VISION_DISABLE
  delete process.env.MINICODE_VISION_MAX_BYTES
  delete process.env.MINICODE_VISION_MAX_SIDE
  delete process.env.MINICODE_VISION_MAX_PATCHES
})

test("extractMcpContent: image block menjadi content part, teks tetap", () => {
  const result = {
    content: [
      { type: "text", text: "screenshot" },
      { type: "image", data: b64(PNG_1X1), mimeType: "image/png" },
    ],
  }
  const parts = extractMcpContent(result)
  expect(Array.isArray(parts)).toBe(true)
  const list = parts as { type: string; text?: string; data?: Uint8Array; mime?: string }[]
  expect(list[0]).toEqual({ type: "text", text: "screenshot" })
  expect(list[1]?.type).toBe("image")
  expect(list[1]?.mime).toBe("image/png")
  expect(Array.from(list[1]!.data!)).toEqual(Array.from(PNG_1X1))
})

test("extractMcpContent: tanpa image tetap string (jalur lama)", () => {
  const result = { content: [{ type: "text", text: "halo" }] }
  expect(extractMcpContent(result)).toBe("halo")
  expect(extractMcpText(result)).toBe("halo")
})

test("extractMcpContent: image > 1MB jatuh ke descriptor teks", () => {
  const big = b64(new Uint8Array(1024 * 1024 + 1))
  const result = { content: [{ type: "image", data: big, mimeType: "image/png" }] }
  const out = extractMcpContent(result)
  expect(typeof out).toBe("string")
  expect(String(out)).toContain("binary skipped")
})

test("toAnthropicMessages: content part image menjadi blok image", () => {
  const out = toAnthropicMessages([
    {
      role: "tool",
      toolCallId: "t1",
      name: "srv.screenshot",
      content: [
        { type: "text", text: "ok" },
        { type: "image", data: PNG_1X1, mime: "image/png" },
      ],
    },
  ] as never) as { content: { content: unknown }[] }[]
  const blocks = out[0]?.content?.[0] as { content: unknown[] }
  const inner = blocks.content as { type: string; source?: { media_type?: string } }[]
  expect(inner.some((b) => b.type === "text")).toBe(true)
  const image = inner.find((b) => b.type === "image")
  expect(image?.source?.media_type).toBe("image/png")
})

test("visionCapabilityFor: keluarga model dan override env", () => {
  const claude = visionCapabilityFor("claude-sonnet-4", "anthropic")
  expect(claude.image).toBe(true)
  expect(claude.imageEncoding).toBe("data-url")
  expect(claude.maxImageSide).toBe(8_000)
  expect(claude.maxImagePatches).toBeGreaterThan(1_000_000)

  const openai = visionCapabilityFor("gpt-4o", "openai-compat")
  expect(openai.maxImagePatches).toBe(30_000)

  const local = visionCapabilityFor("llava:13b", "ollama")
  expect(local.imageEncoding).toBe("base64")

  process.env.MINICODE_VISION_MAX_BYTES = "2048"
  process.env.MINICODE_VISION_MAX_SIDE = "1024"
  process.env.MINICODE_VISION_MAX_PATCHES = "100"
  const overridden = visionCapabilityFor("gpt-4o")
  expect(overridden.maxImageBytes).toBe(2048)
  expect(overridden.maxImageSide).toBe(1024)
  expect(overridden.maxImagePatches).toBe(100)

  process.env.MINICODE_VISION_DISABLE = "1"
  expect(visionCapabilityFor("gpt-4o").image).toBe(false)
})
