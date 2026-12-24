// Renderer Markdown aman (bebas XSS) untuk narasi model di Webview.
// Meng-escape HTML lebih dulu sebelum memproses blok kode dengan syntax
// highlighting aman, tabel bersekat, heading, list bersarang, blockquote,
// dan tautan aman (`http:`/`https:`, termasuk URL dengan tanda kurung & autolink).

import { renderDeviconImgHtml, resolveDeviconForLang } from "./devicons.ts"

export function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
}

const CODE_KEYWORDS = new Set([
  "as", "async", "await", "break", "case", "catch", "class", "const", "continue",
  "debugger", "default", "def", "defer", "delete", "do", "elif", "else", "enum",
  "except", "export", "extends", "false", "finally", "fn", "for", "from", "func",
  "function", "global", "go", "if", "impl", "implements", "import", "in",
  "instanceof", "interface", "is", "lambda", "let", "loop", "match", "mod", "mut",
  "namespace", "new", "nil", "none", "not", "null", "of", "or", "pass", "pub",
  "raise", "return", "select", "self", "struct", "super", "switch", "then",
  "this", "throw", "trait", "true", "try", "type", "typeof", "undefined", "use",
  "var", "void", "where", "while", "with", "yield", "SELECT", "FROM", "WHERE",
  "INSERT", "INTO", "VALUES", "UPDATE", "SET", "DELETE", "JOIN", "ON", "AND",
  "OR", "ORDER", "BY", "GROUP", "LIMIT", "CREATE", "TABLE", "ALTER", "DROP",
  "True", "False", "None", "fi", "done", "esac",
])

function highlightDiff(rawCode: string): string {
  return rawCode
    .split("\n")
    .map((line) => {
      const esc = escapeHtml(line)
      if (line.startsWith("+") && !line.startsWith("+++")) {
        return `<span class="tok-add">${esc}</span>`
      }
      if (line.startsWith("-") && !line.startsWith("---")) {
        return `<span class="tok-del">${esc}</span>`
      }
      if (line.startsWith("@@")) {
        return `<span class="tok-kw">${esc}</span>`
      }
      return esc
    })
    .join("\n")
}

/**
 * Pewarnaan sintaks ringan bebas dependensi dan tetap aman XSS:
 * setiap token selalu di-escape lewat `escapeHtml` sebelum dibungkus `<span>`.
 */
export function highlightCodeHtml(rawCode: string, rawLang: string): string {
  const lang = rawLang.trim().toLowerCase()
  if (lang === "diff" || lang === "patch") return highlightDiff(rawCode)
  if (!lang || lang === "text" || lang === "txt" || lang === "plain") {
    return escapeHtml(rawCode)
  }

  const hashCommentLang =
    lang === "py" ||
    lang === "python" ||
    lang === "sh" ||
    lang === "bash" ||
    lang === "zsh" ||
    lang === "yaml" ||
    lang === "yml" ||
    lang === "toml" ||
    lang === "ini" ||
    lang === "pwsh" ||
    lang === "powershell"
  const isJson = lang === "json" || lang === "jsonc"
  const sqlComment = lang === "sql" || lang === "lua"

  const out: string[] = []
  let i = 0
  const n = rawCode.length

  while (i < n) {
    const ch = rawCode[i]!
    const next = rawCode[i + 1] ?? ""

    // Komentar satu baris (//, #, atau --)
    if (
      (ch === "/" && next === "/") ||
      (hashCommentLang && ch === "#") ||
      (sqlComment && ch === "-" && next === "-")
    ) {
      const nl = rawCode.indexOf("\n", i)
      const end = nl < 0 ? n : nl
      out.push(`<span class="tok-com">${escapeHtml(rawCode.slice(i, end))}</span>`)
      i = end
      continue
    }

    // Komentar blok /* ... */
    if (ch === "/" && next === "*") {
      const close = rawCode.indexOf("*/", i + 2)
      const end = close < 0 ? n : close + 2
      out.push(`<span class="tok-com">${escapeHtml(rawCode.slice(i, end))}</span>`)
      i = end
      continue
    }

    // String (", ', `)
    if (ch === '"' || ch === "'" || (ch === "`" && !hashCommentLang)) {
      let j = i + 1
      while (j < n) {
        const c = rawCode[j]!
        if (c === "\\") {
          j += 2
          continue
        }
        if (c === ch) {
          j++
          break
        }
        if (ch !== "`" && c === "\n") break
        j++
      }
      const slice = rawCode.slice(i, j)
      if (isJson && ch === '"') {
        // Key properti JSON jika diikuti `:`
        let k = j
        while (k < n && (rawCode[k] === " " || rawCode[k] === "\t")) k++
        const cls = rawCode[k] === ":" ? "tok-key" : "tok-str"
        out.push(`<span class="${cls}">${escapeHtml(slice)}</span>`)
      } else {
        out.push(`<span class="tok-str">${escapeHtml(slice)}</span>`)
      }
      i = j
      continue
    }

    // Angka
    if (
      (ch >= "0" && ch <= "9") &&
      (i === 0 || !/[A-Za-z0-9_$]/.test(rawCode[i - 1]!))
    ) {
      let j = i + 1
      while (j < n && /[0-9a-fA-FxXoObB._]/.test(rawCode[j]!)) j++
      out.push(`<span class="tok-num">${escapeHtml(rawCode.slice(i, j))}</span>`)
      i = j
      continue
    }

    // Identifier / keyword
    if (/[A-Za-z_$@]/.test(ch)) {
      let j = i + 1
      while (j < n && /[A-Za-z0-9_$-]/.test(rawCode[j]!)) j++
      const word = rawCode.slice(i, j)
      if (CODE_KEYWORDS.has(word)) {
        out.push(`<span class="tok-kw">${escapeHtml(word)}</span>`)
      } else {
        out.push(escapeHtml(word))
      }
      i = j
      continue
    }

    // Akumulasi teks biasa tanpa spasi regex per karakter
    let j = i + 1
    while (
      j < n &&
      !/[A-Za-z0-9_$"'`/#@-]/.test(rawCode[j]!)
    ) {
      j++
    }
    out.push(escapeHtml(rawCode.slice(i, j)))
    i = j
  }

  return out.join("")
}

/** Ambil tautan Markdown `[label](url)` dengan keseimbangan tanda kurung di URL. */
function replaceMarkdownLinks(
  input: string,
  pushLink: (label: string, escapedUrl: string) => string,
): string {
  let out = ""
  let i = 0
  while (i < input.length) {
    if (input[i] === "[") {
      const closeBracket = input.indexOf("]", i + 1)
      if (closeBracket > i + 1 && input[closeBracket + 1] === "(") {
        const label = input.slice(i + 1, closeBracket)
        if (!label.includes("[") && !label.includes("\n")) {
          let depth = 1
          let j = closeBracket + 2
          while (j < input.length && depth > 0) {
            const c = input[j]!
            if (c === "\n" || c === " " || c === "\t") break
            if (c === "(") depth++
            else if (c === ")") {
              depth--
              if (depth === 0) break
            }
            j++
          }
          if (depth === 0) {
            const url = input.slice(closeBracket + 2, j)
            if (/^https?:\/\/\S+$/i.test(url)) {
              out += pushLink(label, url)
              i = j + 1
              continue
            }
          }
        }
      }
    }
    out += input[i]!
    i++
  }
  return out
}

function renderInline(escaped: string): string {
  // Ekstrak span inline code lebih dulu agar markup di dalamnya tidak ikut diparse.
  const codes: string[] = []
  let s = escaped.replace(/`([^`\n]+)`/g, (_m, inner: string) => {
    const idx = codes.length
    codes.push(`<code class="md-inline-code">${inner}</code>`)
    return `\u0000C${idx}\u0000`
  })

  // Ekstrak tautan `[label](http/https)` (mendukung tanda kurung seimbang di URL).
  const links: string[] = []
  const stashLink = (labelHtml: string, escapedUrl: string): string => {
    const idx = links.length
    links.push(`<a class="md-link" href="#" data-external-url="${escapedUrl}">${labelHtml}</a>`)
    return `\u0000L${idx}\u0000`
  }
  s = replaceMarkdownLinks(s, stashLink)

  // Autolink URL telanjang (`https://...` atau `http://...`) di luar tautan yang sudah diparse.
  s = s.replace(/https?:\/\/[^\s<>"'`]+/g, (rawUrl) => {
    let url = rawUrl
    let trail = ""
    let changed = true
    while (changed && url.length > 0) {
      changed = false
      const ent = url.match(/(&quot;|&gt;|&lt;|&#39;|&apos;)$/)
      if (ent) {
        trail = ent[1]! + trail
        url = url.slice(0, -ent[1]!.length)
        changed = true
        continue
      }
      if (/[.,;:!?]/.test(url[url.length - 1]!)) {
        trail = url[url.length - 1]! + trail
        url = url.slice(0, -1)
        changed = true
        continue
      }
      if (url.endsWith(")")) {
        const opens = (url.match(/\(/g) ?? []).length
        const closes = (url.match(/\)/g) ?? []).length
        if (closes > opens) {
          trail = ")" + trail
          url = url.slice(0, -1)
          changed = true
        }
      }
    }
    if (!/^https?:\/\/\S+$/i.test(url)) return rawUrl
    return stashLink(url, url) + trail
  })

  // Format penekanan (tetap aman terhadap `snake_case_identifier`).
  s = s.replace(/\*\*\*([^*\n]+)\*\*\*/g, "<strong><em>$1</em></strong>")
  s = s.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
  s = s.replace(/__([^_\n]+)__/g, "<strong>$1</strong>")
  s = s.replace(/(^|[\s(>])\*([^*\n]+)\*(?=[\s).,!?:;<]|$)/g, "$1<em>$2</em>")
  s = s.replace(/(^|[\s(>])_([^_\n]+)_(?=[\s).,!?:;<]|$)/g, "$1<em>$2</em>")
  s = s.replace(/~~([^~\n]+)~~/g, "<del>$1</del>")

  s = s.replace(/\u0000L(\d+)\u0000/g, (_m, i: string) => links[Number(i)] ?? "")
  return s.replace(/\u0000C(\d+)\u0000/g, (_m, i: string) => codes[Number(i)] ?? "")
}

function isTableSeparator(line: string): boolean {
  const t = line.trim()
  if (!t.includes("|") || !t.includes("-")) return false
  const cells = t.replace(/^\||\|$/g, "").split("|")
  return cells.length >= 1 && cells.every((c) => /^\s*:?-{2,}:?\s*$/.test(c))
}

function splitTableRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\||\|$/g, "")
    .split("|")
    .map((c) => c.trim())
}

interface ParsedListItem {
  indent: number
  ordered: boolean
  start: number | null
  lines: string[]
}

const LIST_ITEM_RE = /^(\s*)(?:([-*+])|(\d+)[.)])\s+(.*)$/

function parseListBlock(lines: string[], start: number): { html: string; nextIndex: number } {
  const items: ParsedListItem[] = []
  let i = start

  while (i < lines.length) {
    const line = lines[i]!
    const m = LIST_ITEM_RE.exec(line)
    if (m) {
      const startNumber = m[3] ? Number(m[3]) : null
      items.push({
        indent: m[1]!.length,
        ordered: startNumber !== null,
        start: startNumber,
        lines: [m[4]!],
      })
      i++
      continue
    }
    const trimmed = line.trim()
    const prev = items[items.length - 1]
    if (!trimmed && prev) {
      // Baris kosong di antara item sejenis tetap bagian dari daftar yang sama.
      // Pemisah kosong yang diikuti blok lain dibiarkan untuk parser luar.
      let nextIndex = i
      while (nextIndex < lines.length && !lines[nextIndex]!.trim()) nextIndex++
      const nextMatch = LIST_ITEM_RE.exec(lines[nextIndex] ?? "")
      const first = items[0]
      const nextIndent = nextMatch?.[1]?.length
      const continuesList =
        first &&
        nextMatch &&
        nextIndent !== undefined &&
        (nextIndent > first.indent ||
          (nextIndent === first.indent && Boolean(nextMatch[3]) === first.ordered))
      if (continuesList) {
        i = nextIndex
        continue
      }
      break
    }
    // Baris lanjutan menjorok milik item terakhir jika bukan awal blok baru.
    if (
      prev &&
      trimmed &&
      /^\s{2,}/.test(line) &&
      !trimmed.startsWith("```") &&
      !trimmed.startsWith("~~~") &&
      !/^\s{0,3}#{1,4}\s+/.test(line)
    ) {
      prev.lines.push(trimmed)
      i++
      continue
    }
    break
  }

  function renderLevel(idx: number, minIndent: number): { html: string; next: number } {
    if (idx >= items.length) return { html: "", next: idx }
    const ordered = items[idx]!.ordered
    const tag = ordered ? "ol" : "ul"
    // Hormati nomor awal markdown saat daftar terputus blok lain (mis. 2., 3.)
    // agar penomoran tidak selalu kembali ke 1.
    const startNumber = ordered ? items[idx]!.start : null
    const startAttr =
      typeof startNumber === "number" && Number.isFinite(startNumber) && startNumber !== 1
        ? ` start="${startNumber}"`
        : ""
    const chunks: string[] = [`<${tag} class="md-list"${startAttr}>`]
    let k = idx
    while (k < items.length) {
      const it = items[k]!
      if (it.indent < minIndent || (it.indent === minIndent && it.ordered !== ordered)) {
        break
      }
      if (it.indent > minIndent) {
        const sub = renderLevel(k, it.indent)
        if (chunks.length > 1 && chunks[chunks.length - 1]!.endsWith("</li>")) {
          const prevLi = chunks.pop()!
          chunks.push(prevLi.slice(0, -5) + sub.html + "</li>")
        } else {
          chunks.push(sub.html)
        }
        k = sub.next
        continue
      }
      const body = it.lines.map((l) => renderInline(escapeHtml(l))).join("<br>")
      k++
      let childHtml = ""
      if (k < items.length && items[k]!.indent > it.indent) {
        const sub = renderLevel(k, items[k]!.indent)
        childHtml = sub.html
        k = sub.next
      }
      chunks.push(`<li>${body}${childHtml}</li>`)
    }
    chunks.push(`</${tag}>`)
    return { html: chunks.join(""), next: k }
  }

  const htmlParts: string[] = []
  let k = 0
  while (k < items.length) {
    const rendered = renderLevel(k, items[k]!.indent)
    htmlParts.push(rendered.html)
    k = rendered.next > k ? rendered.next : k + 1
  }
  return { html: htmlParts.join(""), nextIndex: i }
}

const MAX_CODE_CACHE = 128
const MAX_MD_CACHE = 96
/** Batas total karakter source+HTML di cache Markdown (LRU) agar tetap hemat memori. */
const MAX_MD_CACHE_CHARS = 4_000_000
const codeHighlightCache = new Map<string, string>()
const markdownCache = new Map<string, { html: string; cost: number }>()
let markdownCacheChars = 0

/** Diagnostik test: apakah source ini tersimpan di cache Markdown. */
export function __markdownCacheHasForTest(source: string): boolean {
  return markdownCache.has(source)
}

function highlightCodeHtmlCached(rawCode: string, lang: string): string {
  if (rawCode.length > 24_000) return highlightCodeHtml(rawCode, lang)
  const key = `${lang}\0${rawCode}`
  const hit = codeHighlightCache.get(key)
  if (hit !== undefined) return hit
  const rendered = highlightCodeHtml(rawCode, lang)
  if (codeHighlightCache.size >= MAX_CODE_CACHE) {
    const oldest = codeHighlightCache.keys().next().value
    if (oldest !== undefined) codeHighlightCache.delete(oldest)
  }
  codeHighlightCache.set(key, rendered)
  return rendered
}

/**
 * Kerangka blok kode untuk fence yang MASIH terbuka saat streaming. Isi kode
 * dipecah dua span (`done` = baris selesai, `live` = baris aktif) supaya patch
 * DOM bisa menambah baris selesai secara inkremental tanpa render ulang O(n²).
 * Tombol salin sengaja tanpa `data-copy-text` (besar & berubah tiap delta);
 * handler salin membacanya dari `pre code` saat diklik.
 */
export function renderStreamingCodeBlockHtml(opts: {
  lang: string
  marker: string
  id: string
  doneHtml: string
  liveHtml: string
}): string {
  const lang = opts.lang || "text"
  const dev = resolveDeviconForLang(lang)
  const langIcon = dev
    ? renderDeviconImgHtml(dev, 14)
    : `<i class="bi bi-code bi-icon" aria-hidden="true"></i>`
  return (
    `<div class="md-code-block" data-md-stream-fence="${escapeHtml(opts.id)}" data-fence-marker="${escapeHtml(opts.marker)}">` +
    `<div class="md-code-head"><span class="md-code-title">${langIcon}<span class="md-code-lang">${escapeHtml(lang)}</span></span>` +
    `<button type="button" class="md-copy-btn" title="Copy code"><i class="bi bi-copy bi-icon" aria-hidden="true"></i><span>copy</span></button></div>` +
    `<pre><code><span data-md-code-done>${opts.doneHtml}</span><span data-md-code-live>${opts.liveHtml}</span></code></pre></div>`
  )
}

/** Ubah Markdown teks polos menjadi HTML aman yang siap dipasang ke elemen narasi. */
export function renderMarkdownHtml(source: string): string {
  const lines = source.replace(/\r\n/g, "\n").split("\n")
  const out: string[] = []
  let i = 0

  while (i < lines.length) {
    const line = lines[i]!
    const trimmed = line.trim()

    // Blok kode berpagar (``` / ```` / ~~~)
    const fence = line.match(/^\s{0,3}(`{3,}|~{3,})\s*([A-Za-z0-9_+.-]*)\s*$/)
    if (fence) {
      const marker = fence[1]!
      const fenceChar = marker[0]!
      const fenceLen = marker.length
      const lang = fence[2] || "text"
      const closeRe = new RegExp(`^\\s{0,3}${fenceChar === "`" ? "`" : "~"}{${fenceLen},}\\s*$`)
      const codeLines: string[] = []
      i++
      while (i < lines.length && !closeRe.test(lines[i]!)) {
        codeLines.push(lines[i]!)
        i++
      }
      const isClosedFence = i < lines.length
      if (isClosedFence) i++
      const rawCode = codeLines.join("\n")
      const encodedCopy = escapeHtml(rawCode)
      const bodyHtml = isClosedFence
        ? highlightCodeHtmlCached(rawCode, lang)
        : highlightCodeHtml(rawCode, lang)
      const dev = resolveDeviconForLang(lang)
      const langIcon = dev
        ? renderDeviconImgHtml(dev, 14)
        : `<i class="bi bi-code bi-icon" aria-hidden="true"></i>`
      out.push(
        `<div class="md-code-block">` +
          `<div class="md-code-head"><span class="md-code-title">${langIcon}<span class="md-code-lang">${escapeHtml(lang)}</span></span>` +
          `<button type="button" class="md-copy-btn" data-copy-text="${encodedCopy}" title="Copy code"><i class="bi bi-copy bi-icon" aria-hidden="true"></i><span>copy</span></button></div>` +
          `<pre><code>${bodyHtml}</code></pre></div>`,
      )
      continue
    }

    if (!trimmed) {
      i++
      continue
    }

    // Garis pemisah horizontal
    if (/^(\*{3,}|-{3,}|_{3,})$/.test(trimmed)) {
      out.push(`<hr class="md-hr" />`)
      i++
      continue
    }

    // Tabel pipe
    if (trimmed.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1]!)) {
      const headers = splitTableRow(line)
      i += 2
      const rows: string[][] = []
      while (i < lines.length && lines[i]!.trim().includes("|") && lines[i]!.trim() !== "") {
        rows.push(splitTableRow(lines[i]!))
        i++
      }
      const headHtml = headers
        .map((h) => `<th>${renderInline(escapeHtml(h))}</th>`)
        .join("")
      const bodyHtml = rows
        .map((r) => {
          const cells = headers
            .map((_, idx) => `<td>${renderInline(escapeHtml(r[idx] ?? ""))}</td>`)
            .join("")
          return `<tr>${cells}</tr>`
        })
        .join("")
      out.push(
        `<div class="md-table-wrap"><table class="md-table"><thead><tr>${headHtml}</tr></thead>` +
          `${rows.length > 0 ? `<tbody>${bodyHtml}</tbody>` : ""}</table></div>`,
      )
      continue
    }

    // Heading
    const heading = line.match(/^\s{0,3}(#{1,4})\s+(.+)$/)
    if (heading) {
      const lvl = heading[1]!.length
      out.push(`<h${lvl} class="md-h md-h${lvl}">${renderInline(escapeHtml(heading[2]!))}</h${lvl}>`)
      i++
      continue
    }

    // Blockquote
    if (trimmed.startsWith(">")) {
      const qLines: string[] = []
      while (i < lines.length && lines[i]!.trim().startsWith(">")) {
        qLines.push(lines[i]!.trim().replace(/^>\s?/, ""))
        i++
      }
      out.push(
        `<blockquote class="md-quote">${qLines.map((l) => renderInline(escapeHtml(l))).join("<br>")}</blockquote>`,
      )
      continue
    }

    // List (bullet / numbered, mendukung sub-list & baris lanjutan menjorok)
    if (LIST_ITEM_RE.test(line)) {
      const list = parseListBlock(lines, i)
      out.push(list.html)
      i = list.nextIndex
      continue
    }

    // Paragraf biasa
    const para: string[] = []
    while (i < lines.length) {
      const cur = lines[i]!
      const ct = cur.trim()
      if (
        !ct ||
        /^\s{0,3}(`{3,}|~{3,})/.test(cur) ||
        /^(\*{3,}|-{3,}|_{3,})$/.test(ct) ||
        /^\s{0,3}#{1,4}\s+/.test(cur) ||
        ct.startsWith(">") ||
        LIST_ITEM_RE.test(cur) ||
        (ct.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1]!))
      ) {
        break
      }
      para.push(renderInline(escapeHtml(cur)))
      i++
    }
    out.push(`<p class="md-p">${para.join("<br>")}</p>`)
  }

  return out.join("")
}

/** Versi ter-cache untuk segmen Markdown statis agar re-render dan perpindahan sesi instan. */
export function renderMarkdownHtmlCached(source: string): string {
  const hit = markdownCache.get(source)
  if (hit !== undefined) {
    // Touch MRU.
    markdownCache.delete(source)
    markdownCache.set(source, hit)
    return hit.html
  }
  const html = renderMarkdownHtml(source)
  const cost = source.length + html.length
  // Cache jawaban panjang juga (dulu >48k selalu bypass → outerHTML/reflow
  // streaming menjadi mahal), tetapi tetap dibatasi total karakter (LRU).
  if (cost <= MAX_MD_CACHE_CHARS) {
    while (
      markdownCache.size > 0 &&
      (markdownCache.size >= MAX_MD_CACHE || markdownCacheChars + cost > MAX_MD_CACHE_CHARS)
    ) {
      const oldest = markdownCache.keys().next().value
      if (oldest === undefined) break
      const old = markdownCache.get(oldest)
      markdownCache.delete(oldest)
      markdownCacheChars -= old?.cost ?? 0
    }
    markdownCache.set(source, { html, cost })
    markdownCacheChars += cost
  }
  return html
}

/** Sorot baris diff (+/-) dan baris perintah shell ($) secara aman-XSS di dialog approval. */
export function formatApprovalSummaryHtml(raw: string): string {
  const txt = raw.trim() || "(tanpa detail)"
  return txt
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => {
      const esc = escapeHtml(line)
      if (line.startsWith("+") && !line.startsWith("+++")) {
        return `<span class="diff-line add">${esc}</span>`
      }
      if (line.startsWith("-") && !line.startsWith("---")) {
        return `<span class="diff-line del">${esc}</span>`
      }
      if (/^\s*\$\s+/.test(line)) {
        return `<span class="diff-line cmd">${esc}</span>`
      }
      return `<span class="diff-line">${esc}</span>`
    })
    .join("")
}
