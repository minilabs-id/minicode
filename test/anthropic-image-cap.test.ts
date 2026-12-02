// [Audit 2026-12-02] >20 gambar/request memicu batas dimensi Anthropic yang
// lebih ketat. Cap jumlah: sisakan 20 gambar terbaru, ganti yang tertua teks.
import { expect, test } from "bun:test"
import { toAnthropicMessages } from "../src/providers/anthropic.ts"

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1])

test("anthropic: >20 gambar mengganti yang tertua dengan teks", () => {
  const parts = Array.from({ length: 21 }, () => ({ type: "image", data: PNG, mime: "image/png" }))
  const out = toAnthropicMessages([{ role: "user", content: parts }] as never) as {
    role: string
    content: { type: string; text?: string }[]
  }[]
  const blocks = out[0]!.content
  expect(blocks.filter((b) => b.type === "image")).toHaveLength(20)
  expect(blocks.filter((b) => b.type === "text")).toHaveLength(1)
  expect(blocks.some((b) => b.text?.includes("more than 20 images"))).toBe(true)
})
