// Segmentasi Markdown streaming Desktop: cache prefix blok selesai dan render
// inkremental fence kode yang masih terbuka (baris selesai di-highlight sekali).

import {
  escapeHtml,
  highlightCodeHtml,
  renderMarkdownHtml,
  renderStreamingCodeBlockHtml,
} from "./markdown.ts"

export interface StreamMdFencePatch {
  id: string
  doneHtml: string
  doneLen: number
  liveHtml: string
}

export interface StreamMdPart {
  prefixHtml: string
  tailHtml: string
  fence?: StreamMdFencePatch
}

interface OpenMarkdownFence {
  start: number
  char: string
  len: number
  lang: string
  marker: string
  codeStart: number
}

const streamMdPrefixCache = new WeakMap<object, { prefix: string; html: string }>()
const streamSplitCache = new WeakMap<
  object,
  { raw: string; splitLen: number; lastCheckedLen: number }
>()
const streamFenceCache = new WeakMap<
  object,
  { baseId: string; generation: number; completed: number; doneHtml: string; rawLen: number; lastDoneLine: string }
>()

function updateStreamPrefixHtml(seg: object, prefix: string): string {
  const cache = streamMdPrefixCache.get(seg)
  let prefixHtml: string
  if (cache && prefix.startsWith(cache.prefix)) {
    const delta = prefix.slice(cache.prefix.length)
    prefixHtml = delta ? cache.html + renderMarkdownHtml(delta) : cache.html
  } else {
    prefixHtml = renderMarkdownHtml(prefix)
  }
  streamMdPrefixCache.set(seg, { prefix, html: prefixHtml })
  return prefixHtml
}

/** Deteksi fence yang masih terbuka di ekor teks streaming (tanpa tutup). */
export function findUnclosedMarkdownFence(raw: string): OpenMarkdownFence | null {
  const lines = raw.split("\n")
  let offset = 0
  let open: Omit<OpenMarkdownFence, "codeStart"> | null = null
  let codeStart = 0
  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i]!
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine
    const lineStart = offset
    offset += rawLine.length + (i < lines.length - 1 ? 1 : 0)
    if (open) {
      const close = /^\s{0,3}(`{3,}|~{3,})\s*$/.exec(line)
      if (close && close[1]![0] === open.char && close[1]!.length >= open.len) open = null
      continue
    }
    const match = /^\s{0,3}(`{3,}|~{3,})\s*([A-Za-z0-9_+.-]*)\s*$/.exec(line)
    if (match) {
      const marker = match[1]!
      open = {
        start: lineStart,
        char: marker[0]!,
        len: marker.length,
        lang: match[2] ?? "",
        marker,
      }
      codeStart = offset
    }
  }
  return open ? { ...open, codeStart } : null
}

/** Render fence terbuka secara inkremental: baris selesai di-highlight sekali. */
function renderStreamingFenceSegment(
  seg: object,
  raw: string,
  open: OpenMarkdownFence,
): { prefixHtml: string; tailHtml: string; fence: StreamMdFencePatch } {
  const prefixHtml = updateStreamPrefixHtml(seg, raw.slice(0, open.start))
  const codeRaw = raw.slice(open.codeStart)
  const lines = codeRaw.split("\n")
  const completedCount = Math.max(0, lines.length - 1)
  const baseId = `${open.start}:${open.char}:${open.len}:${open.lang}`
  let cache = streamFenceCache.get(seg)
  const appendSafe =
    cache !== undefined &&
    cache.baseId === baseId &&
    completedCount >= cache.completed &&
    codeRaw.length >= cache.rawLen &&
    (cache.completed === 0 || lines[cache.completed - 1] === cache.lastDoneLine)
  if (!appendSafe) {
    const generation = cache && cache.baseId === baseId ? cache.generation + 1 : 1
    cache = {
      baseId,
      generation,
      completed: 0,
      doneHtml: "",
      rawLen: 0,
      lastDoneLine: "",
    }
  }
  const fenceCache = cache!
  if (completedCount > fenceCache.completed) {
    let added = ""
    for (let i = fenceCache.completed; i < completedCount; i++) {
      added += highlightCodeHtml(lines[i] ?? "", open.lang) + "\n"
    }
    fenceCache.doneHtml += added
    fenceCache.completed = completedCount
  }
  fenceCache.lastDoneLine = completedCount > 0 ? (lines[completedCount - 1] ?? "") : ""
  fenceCache.rawLen = codeRaw.length
  streamFenceCache.set(seg, fenceCache)
  const liveLine = lines[lines.length - 1] ?? ""
  // Baris aktif raksasa (mis. JSON minified) jangan di-highlight ulang tiap frame.
  const liveHtml =
    liveLine.length > 8_192 ? escapeHtml(liveLine) : highlightCodeHtml(liveLine, open.lang)
  const id = `${baseId}:${fenceCache.generation}`
  const tailHtml = renderStreamingCodeBlockHtml({
    lang: open.lang,
    marker: open.marker,
    id,
    doneHtml: fenceCache.doneHtml,
    liveHtml,
  })
  return {
    prefixHtml,
    tailHtml,
    fence: { id, doneHtml: fenceCache.doneHtml, doneLen: fenceCache.doneHtml.length, liveHtml },
  }
}


interface FenceScanState {
  raw: string
  offset: number
  open: Omit<OpenMarkdownFence, "codeStart"> | null
  codeStart: number
}

const streamFenceScanCache = new WeakMap<object, FenceScanState>()

function scanFenceLines(
  raw: string,
  startOffset: number,
  startOpen: Omit<OpenMarkdownFence, "codeStart"> | null,
  startCodeStart: number,
): {
  open: Omit<OpenMarkdownFence, "codeStart"> | null
  codeStart: number
  saved: FenceScanState
} {
  let open = startOpen
  let codeStart = startCodeStart
  let i = startOffset
  let savedOffset = startOffset
  let savedOpen = startOpen
  let savedCodeStart = startCodeStart
  while (i < raw.length) {
    const nl = raw.indexOf("\n", i)
    const hasNewline = nl !== -1
    const lineStart = i
    const lineEnd = hasNewline ? nl : raw.length
    const rawLine = raw.slice(lineStart, lineEnd)
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine
    if (!hasNewline) {
      // Baris parsial: simpan state SEBELUM baris ini agar bisa diproses ulang
      // saat delta berikutnya menambahkan karakter.
      savedOffset = lineStart
      savedOpen = open
      savedCodeStart = codeStart
    }
    if (open) {
      const close = /^\s{0,3}(\x60{3,}|~{3,})\s*$/.exec(line)
      if (close && close[1]![0] === open.char && close[1]!.length >= open.len) open = null
    } else {
      const match = /^\s{0,3}(\x60{3,}|~{3,})\s*([A-Za-z0-9_+.-]*)\s*$/.exec(line)
      if (match) {
        const marker = match[1]!
        open = {
          start: lineStart,
          char: marker[0]!,
          len: marker.length,
          lang: match[2] ?? "",
          marker,
        }
        codeStart = hasNewline ? nl + 1 : raw.length
      }
    }
    i = hasNewline ? nl + 1 : raw.length
  }
  if (raw.length === 0 || raw.endsWith("\n")) {
    savedOffset = raw.length
    savedOpen = open
    savedCodeStart = codeStart
  }
  return {
    open,
    codeStart,
    saved: { raw, offset: savedOffset, open: savedOpen, codeStart: savedCodeStart },
  }
}

/** Versi ber-cache per segmen: hanya memindai baris ekor saat teks bertambah. */
function findUnclosedMarkdownFenceFor(seg: object, raw: string): OpenMarkdownFence | null {
  const state = streamFenceScanCache.get(seg)
  const result =
    state && raw.startsWith(state.raw)
      ? scanFenceLines(raw, state.offset, state.open, state.codeStart)
      : scanFenceLines(raw, 0, null, 0)
  streamFenceScanCache.set(seg, result.saved)
  return result.open ? { ...result.open, codeStart: result.codeStart } : null
}

/** Render segmen streaming: prefix blok selesai di-cache inkremental per segmen. */
export function renderStreamingTextSegment(seg: { id: string; text: string }): {
  html: string
  streaming?: StreamMdPart
} {
  const openFence = findUnclosedMarkdownFenceFor(seg, seg.text)
  if (openFence) {
    const { prefixHtml, tailHtml, fence } = renderStreamingFenceSegment(seg, seg.text, openFence)
    return {
      html:
        `<div class="assistant-md" data-md-stream="1">${prefixHtml}` +
        `<div data-md-tail style="display:contents">${tailHtml}</div></div>`,
      streaming: { prefixHtml, tailHtml, fence },
    }
  }
  // Cache split per segmen: boundary lama tetap sah saat teks bertambah;
  // saat ekor > 512, tahan pemindaian ulang sampai ada >= 160 karakter baru
  // agar list/tabel panjang tidak dipindai ulang tiap token delta.
  const cachedSplit = streamSplitCache.get(seg)
  let split: { prefix: string; tail: string } | null = null
  if (cachedSplit && seg.text.startsWith(cachedSplit.raw)) {
    const tailLen = seg.text.length - cachedSplit.splitLen
    const sinceCheck = seg.text.length - cachedSplit.lastCheckedLen
    if (tailLen <= 512 || sinceCheck < 160) {
      split = {
        prefix: seg.text.slice(0, cachedSplit.splitLen),
        tail: seg.text.slice(cachedSplit.splitLen),
      }
    }
  }
  if (!split) {
    split = splitCompletedMarkdownPrefix(seg.text)
    if (split) {
      streamSplitCache.set(seg, {
        raw: seg.text,
        splitLen: split.prefix.length,
        lastCheckedLen: seg.text.length,
      })
    }
  }
  if (!split) {
    // Tetap bungkus dengan tail streaming agar delta pendek dipatch di tempat
    // (tanpa mengganti seluruh .assistant-md tiap chunk).
    const tailHtml = renderMarkdownHtml(seg.text)
    return {
      html:
        `<div class="assistant-md" data-md-stream="1">` +
        `<div data-md-tail style="display:contents">${tailHtml}</div></div>`,
      streaming: { prefixHtml: "", tailHtml },
    }
  }
  const prefixHtml = updateStreamPrefixHtml(seg, split.prefix)
  const tailHtml = renderMarkdownHtml(split.tail)
  return {
    html:
      `<div class="assistant-md" data-md-stream="1">${prefixHtml}` +
      `<div data-md-tail style="display:contents">${tailHtml}</div></div>`,
    streaming: { prefixHtml, tailHtml },
  }
}

export function splitCompletedMarkdownPrefix(raw: string): { prefix: string; tail: string } | null {
  if (raw.length < 1800) return null
  const lines = raw.split("\n")
  let inFence = false
  let fenceChar = ""
  let offset = 0
  let bestSplit = -1
  const maxPrefixEnd = raw.length - 280

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const trimmed = line.trim()
    const fenceMatch = trimmed.match(/^(`{3,}|~{3,})/)
    if (fenceMatch) {
      const marker = fenceMatch[1]![0]!
      if (!inFence) {
        inFence = true
        fenceChar = marker
      } else if (marker === fenceChar && trimmed === fenceMatch[1]) {
        inFence = false
        fenceChar = ""
      }
    }
    offset += line.length + (i < lines.length - 1 ? 1 : 0)
    if (!inFence && trimmed === "" && offset >= 800 && offset <= maxPrefixEnd) {
      const prevTrim = (lines[i - 1] ?? "").trim()
      const nextTrim = (lines[i + 1] ?? "").trim()
      const unsafeContinuation =
        /^[-*+]\s+|^\d+[.)]\s+|^>\s?|^\|/.test(nextTrim) || /^\|/.test(prevTrim)
      if (!unsafeContinuation) bestSplit = offset
    }
  }
  if (bestSplit <= 0) return null
  return { prefix: raw.slice(0, bestSplit), tail: raw.slice(bestSplit) }
}
