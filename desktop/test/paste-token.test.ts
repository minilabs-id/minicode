import { describe, expect, test } from "bun:test"
import {
  expandPasteHit,
  findPasteHitAtCaret,
  findPasteHitForSelection,
  type PasteBlock,
} from "../src/mainview/paste-token.ts"

const token = "{paste text 3 lines}"
const block: PasteBlock = { token, raw: "baris satu\nbaris dua\nbaris tiga" }

describe("paste-token: Backspace/Delete mengekspansi token", () => {
  const prefix = "halo "
  const suffix = " dunia"
  const value = prefix + token + suffix
  const start = prefix.length
  const end = start + token.length

  test("Backspace di ujung kanan token mendeteksi token", () => {
    const hit = findPasteHitAtCaret(value, end, "backspace", [block])
    expect(hit).not.toBeNull()
    expect(hit!.start).toBe(start)
    expect(hit!.end).toBe(end)
    expect(hit!.block.raw).toBe(block.raw)
  })

  test("Backspace di dalam token mendeteksi token; di awal token tidak", () => {
    expect(findPasteHitAtCaret(value, start + 4, "backspace", [block])?.block).toBe(block)
    expect(findPasteHitAtCaret(value, start, "backspace", [block])).toBeNull()
  })

  test("Delete di awal/dalam token mendeteksi token; di ujung kanan token tidak", () => {
    expect(findPasteHitAtCaret(value, start, "delete", [block])?.start).toBe(start)
    expect(findPasteHitAtCaret(value, start + 4, "delete", [block])?.start).toBe(start)
    expect(findPasteHitAtCaret(value, end, "delete", [block])).toBeNull()
  })

  test("token bersufiks (#2) dikenali dan dipilih sesuai posisi kursor", () => {
    const token2 = "{paste text 3 lines #2}"
    const blocks: PasteBlock[] = [
      block,
      { token: token2, raw: "x\ny\nz" },
    ]
    const val = `a ${token} b ${token2} c`
    const start2 = val.indexOf(token2)
    const end2 = start2 + token2.length
    const hit = findPasteHitAtCaret(val, end2, "backspace", blocks)
    expect(hit?.block.token).toBe(token2)
    expect(hit?.start).toBe(start2)
  })

  test("kursor di luar token tidak menghasilkan hit", () => {
    expect(findPasteHitAtCaret(value, 0, "backspace", [block])).toBeNull()
    expect(findPasteHitAtCaret(value, value.length, "delete", [block])).toBeNull()
  })
})

describe("paste-token: seleksi token", () => {
  const block2: PasteBlock = { token: "{paste text 2 lines}", raw: "a\nb" }
  const val = `awal ${block.token} tengah ${block2.token} akhir`
  const t1Start = val.indexOf(block.token)
  const t1End = t1Start + block.token.length

  test("seleksi tepat satu token → hit (ekspansi)", () => {
    const hit = findPasteHitForSelection(val, t1Start, t1End, [block, block2])
    expect(hit?.block).toBe(block)
    expect(hit?.start).toBe(t1Start)
    expect(hit?.end).toBe(t1End)
  })

  test("seleksi sebagian token → hit agar token tidak rusak", () => {
    const partial = findPasteHitForSelection(val, t1Start + 2, t1Start + 8, [block, block2])
    expect(partial?.block).toBe(block)
    expect(partial?.start).toBe(t1Start)
  })

  test("seleksi token utuh plus teks lain → null (hapus seleksi native)", () => {
    expect(findPasteHitForSelection(val, 0, t1End, [block, block2])).toBeNull()
    expect(findPasteHitForSelection(val, t1Start, val.length, [block, block2])).toBeNull()
  })

  test("seleksi tanpa token → null; seleksi terbalik tetap dinormalkan", () => {
    expect(findPasteHitForSelection("teks biasa", 0, 4, [block])).toBeNull()
    const reversed = findPasteHitForSelection(val, t1End, t1Start, [block, block2])
    expect(reversed?.block).toBe(block)
  })
})

describe("paste-token: ekspansi nilai & caret", () => {
  const prefix = "awal "
  const suffix = " akhir"
  const value = prefix + token + suffix
  const start = prefix.length
  const hit = { block, start, end: start + token.length }

  test("placement after: token diganti teks penuh, caret di akhir teks asli", () => {
    const res = expandPasteHit(value, hit, "after")
    expect(res.value).toBe(prefix + block.raw + suffix)
    expect(res.caret).toBe(prefix.length + block.raw.length)
  })

  test("placement before: caret di awal teks asli", () => {
    const res = expandPasteHit(value, hit, "before")
    expect(res.value).toBe(prefix + block.raw + suffix)
    expect(res.caret).toBe(prefix.length)
  })

  test("nilai asli tidak dimutasi dan token lain tetap utuh", () => {
    const other = "{paste text 2 lines}"
    const val = `${token} dan ${other}`
    const start2 = val.indexOf(token)
    const res = expandPasteHit(
      val,
      { block, start: start2, end: start2 + token.length },
      "after",
    )
    expect(val).toBe(`${token} dan ${other}`)
    expect(res.value).toBe(`${block.raw} dan ${other}`)
  })
})
