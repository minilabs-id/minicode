import { describe, expect, test } from "bun:test"
import { renderMorphNumberHtml } from "../src/mainview/number-morph.ts"

describe("renderMorphNumberHtml (morph angka 0–9)", () => {
  test("render pertama statis tanpa glyph ganda", () => {
    const out = renderMorphNumberHtml(7, undefined)
    expect(out.changed).toBe(false)
    expect(out.html).toContain("tool-recap-num num-morph")
    expect(out.html).not.toContain("is-morphing")
    expect(out.html).not.toContain("num-morph-old")
    expect(out.html.match(/num-morph-digit/g)?.length).toBe(1)
    expect(out.html).toContain(">7<")
  })

  test("perubahan 0 → 1 memuat glyph lama dan baru dengan arah naik", () => {
    const out = renderMorphNumberHtml(1, 0)
    expect(out.changed).toBe(true)
    expect(out.direction).toBe("up")
    expect(out.html).toContain("is-morphing")
    expect(out.html).toContain('data-morph-dir="up"')
    expect(out.html).toContain("num-morph-old\" aria-hidden=\"true\">0<")
    expect(out.html).toContain('num-morph-new">1<')
  })

  test("9 → 10 menambah digit dengan carry 9→0 / 0→1", () => {
    const out = renderMorphNumberHtml(10, 9)
    expect(out.changed).toBe(true)
    expect(out.direction).toBe("up")
    expect(out.html.match(/num-morph-digit/g)?.length).toBe(2)
    expect(out.html).toContain('num-morph-old" aria-hidden="true">0<')
    expect(out.html).toContain('num-morph-new">1<')
    expect(out.html).toContain('num-morph-old" aria-hidden="true">9<')
    expect(out.html).toContain('num-morph-new">0<')
  })

  test("penurunan memakai arah down dan digit yang sama tidak beranimasi", () => {
    const down = renderMorphNumberHtml(2, 5)
    expect(down.direction).toBe("down")
    expect(down.html).toContain('data-morph-dir="down"')
    expect(down.html).toContain('num-morph-old" aria-hidden="true">5<')
    expect(down.html).toContain('num-morph-new">2<')

    const tenToNine = renderMorphNumberHtml(9, 10)
    expect(tenToNine.direction).toBe("down")
    expect(tenToNine.html.match(/num-morph-digit/g)?.length).toBe(1)
    expect(tenToNine.html).toContain('num-morph-old" aria-hidden="true">0<')
    expect(tenToNine.html).toContain('num-morph-new">9<')

    const same = renderMorphNumberHtml(4, 4)
    expect(same.changed).toBe(false)
    expect(same.html).not.toContain("is-morphing")
  })

  test("nilai tidak valid/negatif dinormalisasi ke bilangan bulat ≥ 0", () => {
    expect(renderMorphNumberHtml(-3, undefined).html).toContain(">0<")
    expect(renderMorphNumberHtml(12.8, undefined).html).toContain(">1<")
    expect(renderMorphNumberHtml(12.8, undefined).html).toContain(">2<")
    expect(renderMorphNumberHtml(Number.NaN, undefined).html).toContain(">0<")
  })
})
