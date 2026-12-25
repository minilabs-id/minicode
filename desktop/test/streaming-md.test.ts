import { expect, test } from "bun:test"
import { renderStreamingCodeBlockHtml } from "../src/mainview/markdown"
import { renderStreamingTextSegment } from "../src/mainview/streaming-md"

test("streaming fence: struktur blok kode aman & tanpa data-copy-text", () => {
  const html = renderStreamingCodeBlockHtml({
    lang: "ts",
    marker: "```",
    id: '0:```:3:ts"<x>',
    doneHtml: "<span>const a = 1</span>\n",
    liveHtml: "const b = 2",
  })
  expect(html).toContain('class="md-code-block"')
  expect(html).toContain("data-md-stream-fence=")
  expect(html).toContain("data-md-code-done")
  expect(html).toContain("data-md-code-live")
  expect(html).not.toContain("data-copy-text=")
  expect(html).toContain("&lt;x&gt;")
  expect(html).toContain("const b = 2")
})

const plain = (html: string): string => html.replace(/<[^>]+>/g, "")

test("streaming fence: baris selesai bertambah inkremental & prefix stabil", () => {
  const seg = { id: "s1", text: "Pembuka paragraf.\n\n```ts\n" }
  const first = renderStreamingTextSegment(seg)
  expect(first.streaming?.fence).toBeDefined()
  expect(first.streaming?.prefixHtml).toContain("Pembuka")
  const firstFence = first.streaming!.fence!
  expect(firstFence.doneLen).toBe(0)

  seg.text += "const a = 1\nconst b = 2\nconst c"
  const second = renderStreamingTextSegment(seg)
  const secondFence = second.streaming!.fence!
  expect(second.streaming?.prefixHtml).toBe(first.streaming?.prefixHtml)
  expect(secondFence.id).toBe(firstFence.id)
  expect(secondFence.doneHtml.startsWith(firstFence.doneHtml)).toBe(true)
  expect(plain(secondFence.doneHtml)).toContain("const a = 1")
  expect(plain(secondFence.doneHtml)).toContain("const b = 2")
  expect(plain(secondFence.liveHtml)).toContain("const c")
  expect(secondFence.doneLen).toBeGreaterThan(firstFence.doneLen)

  seg.text += " = 3\n```"
  const closed = renderStreamingTextSegment(seg)
  expect(closed.streaming?.fence).toBeUndefined()
  expect(closed.html).toContain("md-code-block")
  expect(plain(closed.html)).toContain("const c = 3")
})

test("streaming fence: teks berubah/rollback mereset cache fence", () => {
  const seg = { id: "s2", text: "```ts\nconst lama = 1\nconst dua = 2\n" }
  const before = renderStreamingTextSegment(seg).streaming!.fence!
  seg.text = "```ts\nconst baru = 9\nconst aktif"
  const after = renderStreamingTextSegment(seg).streaming!.fence!
  expect(after.id).not.toBe(before.id)
  expect(plain(after.doneHtml)).toContain("const baru = 9")
  expect(plain(after.doneHtml)).not.toContain("const lama")
})

test("teks pendek tetap memakai wrapper streaming agar delta dipatch di tempat", () => {
  const seg = { id: "short-prose", text: "Halo dunia yang mengalir" }
  const first = renderStreamingTextSegment(seg)
  expect(first.streaming).toBeDefined()
  expect(first.streaming?.prefixHtml).toBe("")
  expect(first.streaming?.tailHtml).toContain("Halo dunia yang mengalir")
  expect(first.html).toContain('data-md-stream="1"')
  expect(first.html).toContain("data-md-tail")
})

test("streaming panjang: prefix tetap stabil saat ekor berupa list panjang tanpa split aman", () => {
  const intro =
    `${"Paragraf pembuka pertama yang cukup panjang untuk melewati batas awal. ".repeat(14)}\n\n` +
    `${"Paragraf pembuka kedua agar ada batas split aman sebelum daftar. ".repeat(6)}\n\n`
  const listStart = Array.from({ length: 12 }, (_, i) => `- Item daftar ke-${i + 1} dengan penjelasan cukup panjang`).join("\n")
  const seg = { id: "long-list", text: intro + listStart }
  const first = renderStreamingTextSegment(seg)
  expect(first.streaming?.prefixHtml.length).toBeGreaterThan(0)
  const initialPrefix = first.streaming!.prefixHtml

  seg.text += "\n- Item daftar ke-13 tambahan kecil"
  const second = renderStreamingTextSegment(seg)
  expect(second.streaming?.prefixHtml).toBe(initialPrefix)
  expect(second.streaming?.tailHtml).toContain("Item daftar ke-13")
})
