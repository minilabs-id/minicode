import { effectiveAssistantMargin } from "./markdown-layout.ts"
import type { MarkdownTable, PipeTableAlignment } from "./markdown-table.ts"
import { cleanUntrusted, sanitizeAnsiLine, stripSgr } from "./sanitize.ts"
import { c, getTerminalWidth, glyphs, resolveBoxStyle } from "./theme.ts"
import {
  displayWidth,
  graphemeWidth,
  padToWidth,
  segmentGraphemes,
  truncateToWidth,
  wrapByWidth,
} from "./width.ts"

export interface GridTable {
  headers: readonly string[]
  rows: readonly (readonly string[])[]
  aligns?: readonly PipeTableAlignment[]
  widths?: readonly (number | undefined)[]
}

export interface GridRenderOptions {
  width?: number
  ellipsis?: string
  maxCellWidth?: number
  minCellWidth?: number
  styleHeader?: boolean
  formatCell?: (value: string) => string
  /** Wrap isi sel ke baris berikutnya (untuk tabel markdown jawaban model)
   * alih-alih truncate dengan ellipsis — info panjang TIDAK hilang. */
  wrap?: boolean
  /** Render sebagai kotak ber-garis (opencode-like) dengan padding dalam sel. */
  box?: boolean
  /** Minimum kolom proporsional (tabel markdown jawaban model) alih-alih
   * minimum atomik 1–3 kolom. Lihat `fairMinimums`. */
  fairMinimums?: boolean
  /** Override margin kiri tabel kotak (default: `effectiveAssistantMargin(width)`).
   * TUI fullscreen memakai margin frame tersendiri sehingga meneruskan `0` agar
   * tidak kehilangan 3 kolom anggaran lebar secara ganda. */
  outerMargin?: number
}

const DEFAULT_MAX_CELL_WIDTH = 50
const MIN_CONTENT_WIDTH = 3

function cleanCell(value: unknown): string {
  return cleanUntrusted(
    sanitizeAnsiLine(value == null ? "" : String(value)),
    !!process.stdout.isTTY,
  )
    .replace(/[\t\v\f\u0085\u2028\u2029]/g, " ")
    .replace(/\r/g, " ")
}

function alignCell(value: string, width: number, align: PipeTableAlignment): string {
  if (align === "right") return padToWidth(value, width, "right")
  if (align === "center") {
    const diff = width - displayWidth(value)
    if (diff <= 0) return value
    const left = Math.floor(diff / 2)
    return `${" ".repeat(left)}${value}${" ".repeat(diff - left)}`
  }
  return padToWidth(value, width)
}

function verticalField(header: string, value: string, width: number, ellipsis: string): string {
  const safeHeader = cleanCell(header)
  const safeValue = cleanCell(value)
  const safeWidth = Math.max(1, width)
  const labelBudget = Math.max(1, safeWidth - 2)
  const label = truncateToWidth(safeHeader, labelBudget, ellipsis)
  const prefix = `${label}:`
  const valueBudget = safeWidth - displayWidth(prefix) - 1
  if (valueBudget <= 0) return truncateToWidth(prefix, safeWidth, ellipsis)
  const shown = truncateToWidth(safeValue, valueBudget, ellipsis)
  return truncateToWidth(`${prefix} ${shown}`, safeWidth, ellipsis)
}

function renderVertical(
  table: GridTable,
  width: number,
  ellipsis: string,
  opts: { wrap?: boolean; styleHeader?: boolean; formatCell?: (v: string) => string } = {},
): string[] {
  const safeWidth = Math.max(1, width)
  if (opts.wrap) {
    // Mode markdown sempit (kartu vertikal): wrap isi agar info tidak hilang
    // dan pisahkan tiap baris record dengan garis tipis agar tetap terbaca.
    const rule = c.dim(glyphs.hLine.repeat(Math.min(16, safeWidth)))
    const out: string[] = []
    const formatField = (header: string, rawVal: string): string[] => {
      const h = cleanCell(header)
      const val = opts.formatCell ? opts.formatCell(cleanCell(rawVal)) : cleanCell(rawVal)
      const plainPrefix = `${truncateToWidth(h, Math.max(1, safeWidth - 2), ellipsis)}:`
      const styledPrefix = opts.styleHeader ? c.bold(c.accent(plainPrefix)) : plainPrefix
      const prefixW = displayWidth(plainPrefix)
      const firstBudget = safeWidth - prefixW - 1
      if (firstBudget >= 4) {
        const firstLineBudget = firstBudget
        const wrapped = wrapByWidth(val, safeWidth, { hangingIndent: "  " })
        // Jika baris pertama pendek agar muat di samping `Label: `, susun inline;
        // kalau terlalu sempit, taruh isi di baris bawah dengan indent 2 spasi.
        if (wrapped.length === 1 && displayWidth(wrapped[0]!) <= firstLineBudget) {
          return [`${styledPrefix} ${wrapped[0]!}`]
        }
        const inlineLines = wrapByWidth(`${plainPrefix} ${val}`, safeWidth, { hangingIndent: "  " })
        return inlineLines.map((line, idx) => {
          if (idx === 0 && opts.styleHeader && line.startsWith(plainPrefix)) {
            return styledPrefix + line.slice(plainPrefix.length)
          }
          return line
        })
      }
      const lines = [truncateToWidth(styledPrefix, safeWidth, ellipsis)]
      if (val) lines.push(...wrapByWidth(val, safeWidth, { hangingIndent: "  " }))
      return lines
    }
    if (table.rows.length === 0) {
      for (const header of table.headers) {
        const text = opts.styleHeader
          ? c.bold(c.accent(truncateToWidth(cleanCell(header), safeWidth, ellipsis)))
          : truncateToWidth(cleanCell(header), safeWidth, ellipsis)
        out.push(text)
      }
      return out
    }
    for (let r = 0; r < table.rows.length; r++) {
      if (r > 0) out.push(rule)
      const row = table.rows[r]!
      const lines: string[] = []
      for (let i = 0; i < table.headers.length; i++) {
        lines.push(...formatField(table.headers[i] ?? "", row[i] ?? ""))
      }
      if (lines.length) out.push(lines.join("\n"))
    }
    return out
  }
  const out: string[] = []
  for (const row of table.rows) {
    const fields: string[] = []
    for (let i = 0; i < table.headers.length; i++) {
      fields.push(verticalField(table.headers[i] ?? "", row[i] ?? "", safeWidth, ellipsis))
    }
    if (fields.length) out.push(fields.join("\n"))
  }
  if (out.length === 0) {
    for (const header of table.headers)
      out.push(truncateToWidth(cleanCell(header), safeWidth, ellipsis))
  }
  return out
}

function requestedWidth(value: number | undefined): number | undefined {
  if (value == null || !Number.isFinite(value)) return undefined
  return Math.max(0, Math.trunc(value))
}

function cellPlainText(value: unknown, formatCell?: (v: string) => string): string {
  const cleaned = cleanCell(value)
  return formatCell ? stripSgr(formatCell(cleaned)) : cleaned
}

function naturalWidths(
  table: GridTable,
  maxCellWidth: number,
  formatCell?: (v: string) => string,
): number[] {
  return table.headers.map((header, i) => {
    const requested = requestedWidth(table.widths?.[i])
    if (requested != null) return requested
    let max = displayWidth(cellPlainText(header, formatCell))
    for (const row of table.rows)
      max = Math.max(max, displayWidth(cellPlainText(row[i], formatCell)))
    return Math.min(max, maxCellWidth)
  })
}

/**
 * Minimum per kolom berdasarkan ATOMIC WIDTH isinya.
 *
 * Lebar kolom 1 memotong grapheme 2 kolom (CJK/emoji) sehingga baris data
 * menjadi lebih lebar dari border — terminal membungkusnya sendiri dan tinggi
 * frame meleset (audit 2026-11-12, MEDIUM-8). Kolom yang isinya memuat
 * grapheme 2 kolom minimal 2.
 */
function atomicMinimums(table: GridTable, formatCell?: (v: string) => string): number[] {
  return table.headers.map((_, col) => {
    const cells = [table.headers[col] ?? "", ...table.rows.map((row) => row[col] ?? "")]
    for (const cell of cells) {
      for (const g of segmentGraphemes(cellPlainText(cell, formatCell))) {
        if (graphemeWidth(g) >= 2) return 2
      }
    }
    return 1
  })
}

/**
 * Lebar minimum KONTEN per kolom untuk render markdown (jawaban model).
 *
 * Minimum 1 kolom membuat kolom identifier (mis. `read_file`, path, hash)
 * terbelah di tengah token saat terminal sempit — `read_fi` / `le`. Untuk
 * tabel jawaban model lebih baik kolom pendek dikorbankan sedikit agar kolom
 * panjang punya ruang: `MIN_MD_CONTENT_WIDTH` kolom, ditambah bagian
 * proporsional (maks `min(natural, MAX)`), supaya kolom lebar tidak menyusut
 * jadi satu potongan grapheme. Ini tetap deterministik (fungsi murni nilai).
 */
const MIN_MD_CONTENT_WIDTH = 6
const MAX_MD_FAIR_MINIMUM = 14

/**
 * Minimum "pintar" untuk tabel jawaban model: lebar TOKEN terpanjang di kolom.
 *
 * `read_file` cukup 9 kolom — memberi kolom itu 9 (bukan 1, bukan 50) berarti
 * kolom identifier tak terbelah di tengah kata sementara kolom prosa tetap
 * mendapat sisa ruang. Ditutup `MAX_MD_FAIR_MINIMUM` supaya satu path panjang
 * di satu baris tidak memborong seluruh lebar terminal, dan tak pernah
 * melebihi lebar natural kolom itu sendiri.
 */
function fairMinimums(
  table: GridTable,
  natural: readonly number[],
  formatCell?: (v: string) => string,
): number[] {
  return natural.map((value, col) => {
    let longestToken = Math.min(value, MIN_MD_CONTENT_WIDTH)
    const cells = [table.headers[col] ?? "", ...table.rows.map((row) => row[col] ?? "")]
    for (const cell of cells) {
      for (const token of cellPlainText(cell, formatCell).split(/\s+/)) {
        longestToken = Math.max(longestToken, displayWidth(token))
      }
    }
    return Math.max(1, Math.min(value || 1, Math.min(longestToken, MAX_MD_FAIR_MINIMUM)))
  })
}

function fitWidths(
  natural: readonly number[],
  budget: number,
  minimums: readonly number[],
  hardFloors: readonly number[],
): number[] | null {
  const ideal = natural.map((value, i) => Math.max(hardFloors[i]!, value))
  const naturalTotal = ideal.reduce((sum, value) => sum + value, 0)
  if (naturalTotal <= budget) return ideal

  const hardSum = hardFloors.reduce((sum, value) => sum + value, 0)
  if (budget < hardSum) return null

  const boundedMins = minimums.map((m, i) => Math.max(hardFloors[i]!, Math.min(ideal[i]!, m)))
  const minSum = boundedMins.reduce((sum, value) => sum + value, 0)
  let applied: number[]
  if (minSum <= budget) {
    applied = boundedMins
  } else {
    // Budget lebih sempit dari ideal minimum bersama: susutkan kelebihan di atas
    // hardFloor secara proporsional agar CJK/emoji tetap aman dan grid tetap muat.
    const slack = budget - hardSum
    const flex = boundedMins.map((m, i) => Math.max(0, m - hardFloors[i]!))
    const flexSum = flex.reduce((sum, value) => sum + value, 0)
    applied = hardFloors.map((h, i) =>
      flexSum > 0 ? h + Math.floor((flex[i]! * slack) / flexSum) : h,
    )
  }

  const room = budget - applied.reduce((sum, value) => sum + value, 0)
  if (room <= 0) return applied

  const widths = [...applied]
  const extras = ideal.map((value, i) => Math.max(0, value - widths[i]!))
  const extraTotal = extras.reduce((sum, value) => sum + value, 0)
  if (extraTotal <= 0) return widths

  let remaining = room
  const remainders: { idx: number; rem: number }[] = []
  for (let i = 0; i < widths.length; i++) {
    const share = Math.floor((extras[i]! * room) / extraTotal)
    const add = Math.min(extras[i]!, share)
    widths[i] = widths[i]! + add
    remaining -= add
    if (widths[i]! < ideal[i]!) {
      remainders.push({ idx: i, rem: (extras[i]! * room) % extraTotal })
    }
  }
  // Bagi sisa pembulatan 1-per-1 agar ruang layar tidak terbuang.
  remainders.sort((a, b) => b.rem - a.rem || extras[b.idx]! - extras[a.idx]!)
  for (let pass = 0; remaining > 0 && remainders.length > 0; pass++) {
    let progressed = false
    for (const item of remainders) {
      if (remaining <= 0) break
      if (widths[item.idx]! < ideal[item.idx]!) {
        widths[item.idx]! += 1
        remaining -= 1
        progressed = true
      }
    }
    if (!progressed || pass > budget) break
  }
  return widths
}

/**
 * Render tabel sebagai kotak ber-garis (opencode-like) dengan padding 1 kolom
 * di dalam tiap sel — teks tidak menempel ke garis `│`. Isi sel di-wrap
 * (bukan truncate) agar info panjang tidak hilang; ANSI terjaga via
 * chunkByWidth. Fallback ASCII (`+`,`-`,`|`) saat MINICODE_ASCII/terminal non-UTF.
 */
function renderBorderedGrid(
  table: GridTable,
  widths: number[],
  aligns: readonly PipeTableAlignment[],
  styleHeader: boolean,
  options: GridRenderOptions,
  margin: number,
): string {
  const g =
    resolveBoxStyle() !== "ascii"
      ? {
          tl: "┌",
          tm: "┬",
          tr: "┐",
          ml: "├",
          mm: "┼",
          mr: "┤",
          bl: "└",
          bm: "┴",
          br: "┘",
          h: "─",
          v: "│",
        }
      : {
          tl: "+",
          tm: "+",
          tr: "+",
          ml: "+",
          mm: "+",
          mr: "+",
          bl: "+",
          bm: "+",
          br: "+",
          h: "-",
          v: "|",
        }
  const cellEllipsis = options.ellipsis ?? glyphs.ellipsis
  // Guard terakhir: baris sel TIDAK BOLEH lebih lebar dari kolomnya. Pakai
  // ellipsis runtime (bukan kosong) supaya pemotongan token tetap terbaca.
  const fitCellLine = (line: string, colWidth: number): string =>
    displayWidth(line) > colWidth ? truncateToWidth(line, colWidth, cellEllipsis) : line
  // Sel yang seluruhnya satu token tanpa spasi (identifier, path, hash, URL
  // pendek) tidak punya titik patah yang wajar untuk dibaca user.
  // `_`, `.`, `:` di dalam identifier (mis. `TERMINAL_CONTRACT.md:16`) SENGAJA
  // bukan titik putus: membelah di situ menghasilkan `TERMINAL_CONTRACT.` +
  // `md:16` yang lebih sulit dibaca daripada satu baris ber-ellipsis.
  const hasNoBreakOpportunity = (plain: string): boolean => !/[\s\-/]/.test(plain.trim())
  const cellLines = (value: unknown, col: number): string[] => {
    const colWidth = widths[col]!
    const align = aligns[col] ?? "left"
    const raw = cleanCell(value)
    const rendered = options.formatCell?.(raw) ?? raw
    // Token tanpa spasi (identifier/path/angka) TIDAK dipecah: bila ia tak
    // muat, ia melimpah keluar kolom dengan `…` alih-alih pecah jadi
    // `read_fi`/`le`. Bir-patah token bahkan lebih sulit dibaca daripada
    // ellipsis, dan memilih minimum lebih besar per kolom tak menyelesaikan
    // kasus ekstrem (lebar terminal tetap terbatas).
    const chunks = wrapByWidth(rendered, colWidth)
    const atomicOverflow =
      chunks.length > 1 &&
      hasNoBreakOpportunity(stripSgr(rendered)) &&
      displayWidth(stripSgr(rendered)) > colWidth
    const lines = atomicOverflow ? [rendered] : chunks
    return lines.map((l) => alignCell(fitCellLine(l, colWidth), colWidth, align))
  }
  const headerCols = table.headers.map((v, i) => {
    const rendered = options.formatCell?.(cleanCell(v)) ?? cleanCell(v)
    const styled = styleHeader ? c.bold(c.accent(stripSgr(rendered))) : rendered
    return wrapByWidth(styled, widths[i]!).map((l) =>
      alignCell(fitCellLine(l, widths[i]!), widths[i]!, aligns[i] ?? "left"),
    )
  })
  const rowLine = (cols: string[][], li: number): string =>
    c.dim(g.v) +
    cols.map((lines, i) => ` ${lines[li] ?? padToWidth("", widths[i]!)} `).join(c.dim(g.v)) +
    c.dim(g.v)
  const horiz = (l: string, m: string, r: string): string =>
    c.dim(l + widths.map((w) => g.h.repeat(w + 2)).join(m) + r)

  const out: string[] = [horiz(g.tl, g.tm, g.tr)]
  const headerHeight = headerCols.reduce((m, lines) => Math.max(m, lines.length), 1)
  for (let li = 0; li < headerHeight; li++) out.push(rowLine(headerCols, li))
  if (table.rows.length > 0) {
    out.push(horiz(g.ml, g.mm, g.mr))
    for (let r = 0; r < table.rows.length; r++) {
      // Garis pemisah antar-baris agar baris wrap tidak menyatu secara visual.
      if (r > 0) out.push(horiz(g.ml, g.mm, g.mr))
      const row = table.rows[r]!
      const cols = table.headers.map((_, i) => cellLines(row[i] ?? "", i))
      const height = Math.max(
        1,
        cols.reduce((m, lines) => Math.max(m, lines.length), 1),
      )
      for (let li = 0; li < height; li++) out.push(rowLine(cols, li))
    }
  }
  out.push(horiz(g.bl, g.bm, g.br))
  const pad = margin > 0 ? " ".repeat(margin) : ""
  return pad ? out.map((line) => pad + line).join("\n") : out.join("\n")
}

export function renderGridTable(table: GridTable, options: GridRenderOptions = {}): string {
  if (table.headers.length === 0) return ""
  if (table.rows.length === 0 && options.styleHeader === false) return ""
  const requestedTotalWidth = options.width ?? getTerminalWidth()
  const width = Number.isFinite(requestedTotalWidth)
    ? Math.max(1, Math.trunc(requestedTotalWidth))
    : getTerminalWidth()
  const ellipsis = options.ellipsis ?? glyphs.ellipsis
  // Margin kiri kotak tabel diselaraskan dengan margin area teks asisten,
  // kecuali pemanggil (TUI frame-padded) eksplisit menimpa via `outerMargin`.
  const resolvedMargin =
    options.outerMargin !== undefined
      ? Math.max(0, Math.trunc(options.outerMargin))
      : effectiveAssistantMargin(width)
  const boxMargin = options.box ? resolvedMargin : 0
  const overhead = options.box
    ? table.headers.length * 3 + 1 + boxMargin
    : table.headers.length * 3 - 1
  const budget = width - overhead
  // Tabel dengan wrap (jawaban model) memakai lebar penuh budget pada layar
  // lega alih-alih terkunci plafon 50 kolom.
  const defaultMaxCellW = options.wrap
    ? Math.max(DEFAULT_MAX_CELL_WIDTH, budget)
    : DEFAULT_MAX_CELL_WIDTH
  const requestedMaxCellWidth = options.maxCellWidth ?? defaultMaxCellW
  const maxCellWidth = Number.isFinite(requestedMaxCellWidth)
    ? Math.max(1, Math.trunc(requestedMaxCellWidth))
    : defaultMaxCellW
  const requestedMinCellWidth = options.minCellWidth ?? MIN_CONTENT_WIDTH
  const minCellWidth = Number.isFinite(requestedMinCellWidth)
    ? Math.max(1, Math.trunc(requestedMinCellWidth))
    : MIN_CONTENT_WIDTH
  const natural = naturalWidths(table, maxCellWidth, options.formatCell)
  const hardFloors = atomicMinimums(table, options.formatCell)
  const atomic = hardFloors.map((m) =>
    Math.max(m, Math.min(minCellWidth, ...natural.map((value) => Math.max(1, value)))),
  )
  // Tabel jawaban model memakai minimum token-aware (`fairMinimums`) serta
  // menyusut proporsional pada layar sedang alih-alih cepat menyerah ke vertikal.
  const minimums = options.fairMinimums ? fairMinimums(table, natural, options.formatCell) : atomic
  const styleHeader = options.styleHeader !== false
  const boxTooNarrow =
    options.box === true &&
    (budget < hardFloors.reduce((sum, value) => sum + value, 0) ||
      (table.headers.length > 2 && budget < table.headers.length * 4))
  const flatTooNarrow =
    !options.box &&
    ((width < 40 && table.headers.length > 3) ||
      budget < minimums.reduce((sum, value) => sum + value, 0))
  const widths =
    boxTooNarrow || flatTooNarrow ? null : fitWidths(natural, budget, minimums, hardFloors)
  if (!widths) {
    const vMargin = options.box ? resolvedMargin : 0
    const lines = renderVertical(table, Math.max(1, width - vMargin), ellipsis, {
      wrap: options.wrap,
      styleHeader,
      formatCell: options.formatCell,
    })
      .join("\n")
      .split("\n")
    const pad = vMargin > 0 ? " ".repeat(vMargin) : ""
    return (pad ? lines.map((l) => (l ? pad + l : l)) : lines).join("\n")
  }

  const aligns = table.aligns ?? table.headers.map(() => "left" as const)

  if (options.box) return renderBorderedGrid(table, widths, aligns, styleHeader, options, boxMargin)

  const separator = c.dim(widths.map((value) => glyphs.hLine.repeat(value + 2)).join(" "))

  if (options.wrap) {
    // Wrap isi sel di batas kolom (BUKAN truncate) agar info panjang tidak hilang
    // — dilanjutkan ke baris berikutnya dalam sel. ANSI terjaga via chunkByWidth
    // (mengembalikan SGR yang terbuka ke potongan berikutnya).
    const cellWrapped = (value: unknown, column: number): string[] => {
      const colWidth = widths[column]!
      const align = aligns[column] ?? "left"
      const raw = cleanCell(value)
      const rendered = options.formatCell?.(raw) ?? raw
      return wrapByWidth(rendered, colWidth).map((l) => alignCell(l, colWidth, align))
    }
    // Header bergaya bold+accent DITERAPKAN SEBELUM wrap agar baris lanjutan tetap
    // bergaya; header jarang wrap tapi tetap ditangani.
    const headerCols = table.headers.map((value, i) => {
      const colWidth = widths[i]!
      const align = aligns[i] ?? "left"
      const raw = cleanCell(value)
      const rendered = options.formatCell?.(raw) ?? raw
      const styled = styleHeader ? c.bold(c.accent(rendered)) : rendered
      return wrapByWidth(styled, colWidth).map((l) => alignCell(l, colWidth, align))
    })
    const lineOf = (cols: string[][], li: number): string =>
      cols.map((lines, ci) => ` ${lines[li] ?? padToWidth("", widths[ci]!)} `).join(" ")

    const headerHeight = headerCols.reduce((m, lines) => Math.max(m, lines.length), 1)
    const headerLines: string[] = []
    for (let li = 0; li < headerHeight; li++) headerLines.push(lineOf(headerCols, li))

    const bodyLines: string[] = []
    for (const row of table.rows) {
      const cols = row.map((_, i) => cellWrapped(row[i] ?? "", i))
      const height = cols.reduce((m, lines) => Math.max(m, lines.length), 0)
      for (let li = 0; li < height; li++) bodyLines.push(lineOf(cols, li))
    }
    return [separator, ...headerLines, ...bodyLines].join("\n")
  }

  // Mode default (tabel UI: config/sessions/skills): kolom lebar-tetap, nilai
  // kepanjangan dipotong dengan ellipsis — kolom TIDAK melebar / multi-baris.
  const cell = (value: unknown, column: number): string => {
    const colWidth = widths[column]!
    const align = aligns[column] ?? "left"
    const raw = cleanCell(value)
    const rendered = options.formatCell?.(raw) ?? raw
    return alignCell(truncateToWidth(rendered, colWidth, ellipsis), colWidth, align)
  }
  const header = table.headers.map((value, i) => {
    const rendered = cell(value, i)
    return styleHeader ? ` ${c.bold(c.accent(rendered))} ` : ` ${rendered} `
  })
  const rows = table.rows.map((row) => table.headers.map((_, i) => ` ${cell(row[i] ?? "", i)} `))
  return [separator, header.join(" "), ...rows.map((row) => row.join(" "))].join("\n")
}

export function renderMarkdownTable(
  table: MarkdownTable,
  width = getTerminalWidth(),
  formatCell?: (value: string) => string,
  outerMargin?: number,
): string {
  return renderGridTable(
    {
      headers: table.headers,
      rows: table.rows,
      aligns: table.aligns,
    },
    // v0.33: tabel jawaban model pakai kotak penuh + wrap. Dulu `box:false`
    // membuat hanya garis atas yang tampil dan `wrap` mati sehingga sel
    // panjang dipotong ellipsis — keluhan pemilik. Kotak memberi batas tiap
    // baris/kolom; wrap menjaga info panjang tidak hilang.
    {
      width,
      styleHeader: true,
      formatCell,
      box: true,
      wrap: true,
      fairMinimums: true,
      ...(outerMargin !== undefined ? { outerMargin } : {}),
    },
  )
}

export function renderMarkdownTableLines(
  table: MarkdownTable,
  width = getTerminalWidth(),
  formatCell?: (value: string) => string,
): string[] {
  const rendered = renderMarkdownTable(table, width, formatCell)
  return rendered ? rendered.split("\n") : []
}
