// Deteksi & ekspansi token placeholder paste di composer Desktop.
//
// Token `{paste text N line(s)}` (dan sufiks `#2`, `#3`, …) adalah teks biasa di
// textarea. Tanpa penjagaan, Backspace/Delete di ujung/dalam token hanya memotong
// beberapa karakter sehingga token rusak dan payload aslinya tak bisa diekspansi.
// Helper murni di sini memutuskan kapan token harus diekspansi menjadi teks penuh
// yang bisa diedit (bukan dihapus sebagian).

export interface PasteBlock {
  token: string
  raw: string
}

export interface PasteTokenHit {
  block: PasteBlock
  /** Rentang token di value (indeks karakter JS). */
  start: number
  end: number
}

export type PasteDeleteKey = "backspace" | "delete"
export type PasteCaretPlacement = "after" | "before"

export interface PasteExpansionResult {
  value: string
  caret: number
}

function occurrences(value: string, token: string): number[] {
  if (!token) return []
  const out: number[] = []
  let from = 0
  while (from <= value.length) {
    const idx = value.indexOf(token, from)
    if (idx === -1) break
    out.push(idx)
    from = idx + token.length
  }
  return out
}

/**
 * Token paste yang terdampak Backspace/Delete pada kursor collapsed:
 * - Backspace: kursor di dalam token atau tepat di ujung kanannya.
 * - Delete: kursor di dalam token atau tepat di ujung kirinya.
 */
export function findPasteHitAtCaret(
  value: string,
  caret: number,
  key: PasteDeleteKey,
  blocks: ReadonlyArray<PasteBlock>,
): PasteTokenHit | null {
  const pos = Math.max(0, Math.min(value.length, caret))
  let best: PasteTokenHit | null = null
  for (const block of blocks) {
    if (!block.token) continue
    for (const start of occurrences(value, block.token)) {
      const end = start + block.token.length
      const affected =
        key === "backspace" ? pos > start && pos <= end : pos >= start && pos < end
      if (!affected) continue
      // Pilih token yang paling dekat/di kanan kursor bila ada lebih dari satu.
      if (!best || start > best.start || (start === best.start && end < best.end)) {
        best = { block, start, end }
      }
    }
  }
  return best
}

/**
 * Token paste yang terdampak seleksi sebelum Backspace/Delete:
 * - Seleksi tepat sama dengan satu token → hit (ekspansi, bukan hapus).
 * - Seleksi memotong sebagian token (tidak menutup penuh) → hit agar token tak rusak.
 * - Seleksi menutup token utuh plus teks lain → null (hapus seleksi native).
 */
export function findPasteHitForSelection(
  value: string,
  start: number,
  end: number,
  blocks: ReadonlyArray<PasteBlock>,
): PasteTokenHit | null {
  const s = Math.max(0, Math.min(value.length, Math.min(start, end)))
  const e = Math.max(0, Math.min(value.length, Math.max(start, end)))
  if (s === e) return null

  // Seleksi tepat satu token diutamakan.
  for (const block of blocks) {
    if (!block.token) continue
    for (const pos of occurrences(value, block.token)) {
      const tokenEnd = pos + block.token.length
      if (pos === s && tokenEnd === e) return { block, start: pos, end: tokenEnd }
    }
  }

  // Seleksi yang memotong sebagian token: ekspansi agar token tidak rusak.
  for (const block of blocks) {
    if (!block.token) continue
    for (const pos of occurrences(value, block.token)) {
      const tokenEnd = pos + block.token.length
      const overlaps = s < tokenEnd && e > pos
      const coversWhole = s <= pos && e >= tokenEnd
      if (overlaps && !coversWhole) return { block, start: pos, end: tokenEnd }
    }
  }
  return null
}

/** Ganti token pada hit dengan teks asli; caret di akhir (after) atau awal (before) hasil. */
export function expandPasteHit(
  value: string,
  hit: PasteTokenHit,
  placement: PasteCaretPlacement = "after",
): PasteExpansionResult {
  const next = value.slice(0, hit.start) + hit.block.raw + value.slice(hit.end)
  const caret = placement === "before" ? hit.start : hit.start + hit.block.raw.length
  return { value: next, caret }
}
