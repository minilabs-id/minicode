// Morph angka 0–9 untuk hitungan yang berubah (mis. rekap pemakaian tool).
// HTML deterministik: tiap digit punya sel 1em; saat berubah sel berisi glyph
// lama + baru yang dianimasikan CSS slide vertikal (kelas .is-morphing).

export type MorphDirection = "up" | "down"

export interface MorphNumberHtml {
  html: string
  changed: boolean
  direction: MorphDirection
}

function normalizeCount(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.trunc(value))
}

function digitCell(toDigit: string, fromDigit: string | null): string {
  if (fromDigit === null || fromDigit === toDigit) {
    return `<span class="num-morph-digit"><span class="num-morph-glyph">${toDigit}</span></span>`
  }
  return (
    `<span class="num-morph-digit">` +
    `<span class="num-morph-glyph num-morph-old" aria-hidden="true">${fromDigit}</span>` +
    `<span class="num-morph-glyph num-morph-new">${toDigit}</span>` +
    `</span>`
  )
}

/**
 * Render hitungan menjadi span `.num-morph`. Bila `previous` berbeda, digit
 * yang berubah berisi glyph lama & baru dengan arah naik/turun; pemanggil
 * cukup mengganti HTML elemen (reflow tidak diperlukan).
 */
export function renderMorphNumberHtml(
  value: number,
  previous?: number | null,
  className = "tool-recap-num",
): MorphNumberHtml {
  const to = normalizeCount(value)
  const hasPrevious = typeof previous === "number" && Number.isFinite(previous)
  const from = hasPrevious ? normalizeCount(previous) : to
  const changed = hasPrevious && from !== to
  const direction: MorphDirection = changed && to < from ? "down" : "up"
  const toText = String(to)
  const fromText = String(from)
  let digits = ""
  for (let i = 0; i < toText.length; i++) {
    const toDigit = toText[i]!
    const oldIndex = fromText.length - toText.length + i
    const fromDigit = !changed
      ? null
      : oldIndex >= 0
        ? fromText[oldIndex]!
        : "0"
    digits += digitCell(toDigit, fromDigit)
  }
  const cls = `${className} num-morph${changed ? " is-morphing" : ""}`
  const dirAttr = changed ? ` data-morph-dir="${direction}"` : ""
  return {
    html: `<span class="${cls}"${dirAttr}>${digits}</span>`,
    changed,
    direction,
  }
}
