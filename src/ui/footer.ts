// Status bar TUI: 1 baris status (tanpa garis — keputusan clean).
//
// Modul murni render tanpa IO/timer: dipakai App TUI sebagai baris dasar.
// Frame animasi spark dan angka konteks DIKIRIM pemanggil lewat FooterStatus,
// jadi render tetap deterministik dan bisa diuji tanpa menunggu waktu.
//
// Gaya (keputusan produk): footer hampir tak terlihat; field dipisahkan
// dengan spasi dan warna, tanpa bullet separator. Work Mode ada di kiri;
// Permission Mode berwarna cyan di sisi kanan, dekat penggunaan konteks.
import { sanitizeAnsiLine } from "./render/sanitize.ts"
import { c, glyphs, supportsUtf8, themeCapabilityKey } from "./render/theme.ts"
import { displayWidth, truncateToWidth } from "./render/width.ts"

export type TimerHighlight = "seconds" | "minutes" | "hours"

export interface FooterStatus {
  /** Permission mode efektif sesi ini (umumnya AUTO atau ASK). */
  mode: string
  /** Bila true, bash dibatasi ke allow-list (lapis kapabilitas, bukan mode). */
  strictBash?: boolean
  /** WorkMode aktif sesi; identitas internal EXECUTE ditampilkan sebagai Build. */
  workMode?: string
  /** Label lokal opsional (dari i18n pemanggil); fallback ke label bawaan. */
  workModeLabel?: string
  permissionLabel?: string
  model: string
  cwd: string
  /** Jumlah konteks polos (mis. "14.2k"). Kosong = tak ditampilkan. */
  context?: string
  /**
   * F-CTX-1: metrik usage (biaya + window %), sudah diformat pemanggil
   * (mis. "$0.0601 42%"). Kosong = tak ditampilkan. Render hanya meletakkan;
   * angka dihitung di lapisan cli (bukan di sini) agar tak ada estimasi.
   */
  metrics?: string
  /**
   * Frame animasi spark: 0 = idle (spark redup statis), >0 = busy (pulse
   * putih↔abu). `TuiApp` menaikkan frame saat turn berjalan; render hanya
   * memetakan frame → glyph berwarna.
   */
  sparkFrame?: number
  /**
   * Interval kedip spark (ms) mengikuti kecepatan model — makin cepat
   * stream teks masuk, makin kecil. 0/undefined = pakai default (200ms).
   */
  streamIntervalMs?: number
  /** Jumlah job bash background hidup (dihitung di cli — batas lapisan).
   * >= 1 = badge `◷ N` berputar; 0/undefined = tanpa badge. */
  backgroundJobs?: number
  /** Frame animasi badge job (dinaikkan clock idle di app.ts, bukan turn). */
  backgroundFrame?: number
  /** Jumlah pesan/perintah menunggu di antrean saat busy. */
  queuedCount?: number
  /** Jumlah tool aktif berlebih di luar batas kap tail adaptif. */
  runningExtra?: number
  /** Badge ringkas retry penyedia saat turn terhambat (tak menimpa footer). */
  retryBadge?: string
  /** Badge ringkas saat user scroll ke atas & ada baris baru di bawah. */
  scrollBadge?: string
  activity?: string
  timer?: string
  timerActive?: boolean
  timerHighlight?: TimerHighlight
}

/** Lebar tetap kolom agar perubahan WorkMode tidak menggeser model/CWD. */
const WORK_MODE_VALUE_WIDTH = 7

/** Buang prefix provider (`acme::deepseek-v4` → `deepseek-v4`). */
export function shortModel(id: string): string {
  const i = id.lastIndexOf("::")
  return i >= 0 ? id.slice(i + 2) : id
}

function titleCaseMode(value: string, fallback: string): string {
  const clean = sanitizeAnsiLine(value).trim()
  if (!clean) return fallback
  return clean
    .toLowerCase()
    .replace(/(^|[\s_-])([a-z])/g, (_match, sep: string, letter: string) => {
      return `${sep}${letter.toUpperCase()}`
    })
}

function workModeValue(workMode?: string, label?: string): string {
  const custom = typeof label === "string" ? sanitizeAnsiLine(label).trim() : ""
  if (custom) return custom
  const normalized = (workMode || "DISCUSS").toUpperCase()
  if (normalized === "EXECUTE" || normalized === "BUILD") return "Build"
  if (normalized === "DISCUSS") return "Discuss"
  return titleCaseMode(workMode ?? "", "Build")
}

type ModeLabelStyle = "full" | "compact" | "value"

/** Work Mode memakai warna semantik; label menyusut bertahap agar model/CWD
 * bertahan lebih lama (tangga kompaksi UCLI-9): full → compact → value. */
export function paintWorkMode(
  workMode?: string,
  style: ModeLabelStyle = "full",
  label?: string,
): string {
  const full = workModeValue(workMode, label)
  const value =
    style === "value"
      ? full === "Discuss"
        ? "Di"
        : full === "Build"
          ? "Bu"
          : full.slice(0, 2)
      : style === "compact"
        ? full === "Discuss"
          ? "Disc"
          : full === "Build"
            ? "Bld"
            : full.slice(0, 4)
        : full
  const normalized = sanitizeAnsiLine(workMode || "DISCUSS").toUpperCase()
  const labelWidth = displayWidth(sanitizeAnsiLine(value))
  const width = style === "full" ? WORK_MODE_VALUE_WIDTH : style === "compact" ? 4 : 2
  // Discuss = default sesi baru (biru aksen), Build = eksekusi penuh (hijau).
  const colorValue = normalized === "DISCUSS" ? c.accent : c.success
  return `${colorValue(value)}${" ".repeat(Math.max(0, width - labelWidth))}`
}

/** Permission Mode selalu cyan agar terpisah dari Work Mode. `unrestricted`:
 * label disembunyikan — cukup titik terbuka ○ (lihat paintBashStrict).
 * Gaya compact/value ikut menyingkat label pada terminal sempit. */
export function paintPermissionMode(
  mode: string,
  style: ModeLabelStyle = "full",
  label?: string,
): string {
  const clean = sanitizeAnsiLine(mode).toLowerCase()
  const custom = typeof label === "string" ? sanitizeAnsiLine(label).trim() : ""
  // unrestricted TIDAK dikosongkan labelnya: status keamanan harus terbaca
  // walau warna/glif hilang (NO_COLOR). Label default "Unrestricted" merah.
  if (clean === "unrestricted") {
    const full = custom || "Unrestricted"
    const value =
      style === "value" ? full.slice(0, 2) : style === "compact" ? full.slice(0, 3) : full
    return c.red(value)
  }
  const full = custom || titleCaseMode(mode, "Auto")
  const value =
    style === "value"
      ? full === "Ask"
        ? "As"
        : full.slice(0, 2)
      : style === "compact"
        ? full.slice(0, 3)
        : full
  return c.info(value)
}

/** Badge pembatas bash allow-list: titik selalu tampil — terang/kuning saat
 * aktif, redup/abu saat nonaktif (lapis kapabilitas, terpisah dari mode
 * persetujuan). Saat `unrestricted` aktif, titik jadi ○ MERAH — satu-satunya
 * penanda mode itu, jadi dirender jelas (bukan redup). */
export function paintBashStrict(strictBash?: boolean, unrestricted = false): string {
  if (unrestricted) return c.red(glyphs.unlock)
  return strictBash ? c.yellow(glyphs.lock) : c.gray(glyphs.lock)
}

/** Spark glyph: redup saat idle, rotasi 4 warna saat busy.
 * `c.*` adalah GETTER runtime (theme.ts) — jangan disimpan di const module
 * scope (nilai membeku saat import). Simpan NAMA, baca getter saat dipakai.
 * Kedipan mengikuti `sparkFrame` yang sudah ada; tanpa timer/repaint tambahan. */
const SPARK_COLOR_KEYS = ["cyan", "magenta", "yellow", "white"] as const

function sparkGlyph(frame: number): string {
  const g = glyphs.thinkingIcon
  if (frame <= 0) return c.faint(g)
  const key = SPARK_COLOR_KEYS[(frame - 1) % SPARK_COLOR_KEYS.length] ?? "white"
  return c[key](g)
}

// Badge job background: jam flat berputar PELAN (fase beda dari spark),
// monokrom; fallback ASCII `[BG:n]`.
const WAITING_GLYPHS = ["◷", "◶", "◵", "◴"] as const
const WAITING_ASCII = ["[BG:", "|", "/", "-"] as const

/** Frame -> glyph badge tunggu. `count` = jumlah job hidup; 0 = string kosong. */
export function waitingGlyph(count: number, frame = 0): string {
  if (count <= 0) return ""
  const n = Math.max(1, Math.floor(count))
  if (!supportsUtf8()) return `${WAITING_ASCII[0]}${n}]`
  const phase = Math.abs(Math.floor(frame)) % WAITING_GLYPHS.length
  return `${WAITING_GLYPHS[phase]} ${n}`
}

function paintTimer(text: string, active: boolean, highlight: TimerHighlight = "seconds"): string {
  if (!active) return c.gray(text)
  const parts = text.split(".")
  if (parts.length !== 3) return c.white(text)
  const rank: Record<TimerHighlight, number> = { seconds: 1, minutes: 2, hours: 3 }
  const level = rank[highlight]
  // Pakai gray (bukan faint) agar segmen pasif & pemisah tetap terbaca setara dengan timer diam.
  const part = (value: string, required: number): string =>
    level >= required ? c.white(value) : c.gray(value)
  return `${part(parts[0]!, 3)}${c.gray(".")}${part(parts[1]!, 2)}${c.gray(".")}${part(parts[2]!, 1)}`
}

/**
 * Perpendek path agar muat di terminal sedang tanpa membuang CWD sepenuhnya.
 * Mis. "D:\git\minicode\src\ui" -> "...\src\ui"
 * atau "/home/user/projects/minicode/src" -> ".../minicode/src"
 */
export function shortenPath(p: string, maxSegments = 2): string {
  if (!p) return ""
  const isWin = p.includes("\\")
  const sep = isWin ? "\\" : "/"
  const clean = p.replace(/[\\/]+$/, "")
  const parts = clean.split(/[\\/]+/).filter(Boolean)
  if (parts.length <= maxSegments) return clean
  const tail = parts.slice(-maxSegments).join(sep)
  return `...${sep}${tail}`
}

/**
 * Cache satu-entri: footer dirender ulang SETIAP paint, padahal isinya jarang
 * berubah (idle: mode/model/cwd/konteks tetap). Key memuat SEMUA field +
 * kapabilitas tema supaya cache tak menyajikan output basi setelah env/lebar
 * berubah. Satu entri cukup: perubahan beruntun (mis. timer busy) memang selalu
 * miss, dan entri lama tak berguna lagi.
 */
export interface FooterWorkModeRegion {
  /** Offset kolom display (0-based) awal label WorkMode di dalam baris footer. */
  start: number
  /** Lebar display label WorkMode (termasuk padding kolom tetap). */
  width: number
}

export interface FooterRender {
  line: string
  workMode: FooterWorkModeRegion | null
}

let footerCache: { key: string; line: string; workMode: FooterWorkModeRegion | null } | null = null

function footerCacheKey(s: FooterStatus, cols: number): string {
  // JSON.stringify = pemisah tak ambigu; nilai model/cwd bisa memuat karakter
  // apa pun (termasuk separator buatan), dan tabrakan key = footer salah.
  return JSON.stringify([
    themeCapabilityKey(),
    cols,
    s.mode,
    s.strictBash === true,
    s.workMode ?? "",
    s.model,
    s.cwd,
    s.context ?? "",
    s.metrics ?? "",
    s.sparkFrame ?? 0,
    s.streamIntervalMs ?? 0,
    s.backgroundJobs ?? 0,
    s.backgroundFrame ?? 0,
    s.runningExtra ?? 0,
    s.queuedCount ?? 0,
    s.retryBadge ?? "",
    s.scrollBadge ?? "",
    s.activity ?? "",
    s.timer ?? "",
    s.timerActive === true,
    s.timerHighlight ?? "",
  ])
}

/**
 * Render 1 baris footer untuk lebar `columns` (+ 1 baris kosong di atasnya
 * bila dilukis lengket). Tanpa garis separator — clean (keputusan user).
 * Non-TTY/dimati diputuskan pemanggil (mekanisme), bukan di sini.
 */
export function renderFooter(s: FooterStatus, columns: number): string[] {
  return [renderFooterWithRegions(s, columns).line]
}

/** Seperti renderFooter(), tetapi juga mengembalikan offset label WorkMode untuk hit-test mouse. */
export function renderFooterWithRegions(s: FooterStatus, columns: number): FooterRender {
  const cols = Math.max(10, Math.floor(columns) || 80)
  const key = footerCacheKey(s, cols)
  const cached = footerCache
  if (cached && cached.key === key)
    return { line: cached.line, workMode: cached.workMode ? { ...cached.workMode } : null }
  const built = buildFooterLine(s, cols)
  footerCache = { key, line: built.line, workMode: built.workMode }
  // Objek baru tiap panggilan supaya pemanggil tak bisa merusak cache.
  return { line: built.line, workMode: built.workMode ? { ...built.workMode } : null }
}

function buildFooterLine(s: FooterStatus, cols: number): FooterRender {
  const finish = (line: string, start: number, width: number): FooterRender => {
    const limit = displayWidth(line)
    const clampedStart = Math.max(0, Math.min(start, limit))
    const clampedWidth = Math.max(0, Math.min(width, limit - clampedStart))
    return {
      line,
      workMode: clampedWidth > 0 ? { start: clampedStart, width: clampedWidth } : null,
    }
  }
  const spark = sparkGlyph(s.sparkFrame ?? 0)
  const badge =
    s.backgroundJobs != null && s.backgroundJobs >= 1
      ? `${c.muted(waitingGlyph(s.backgroundJobs, s.backgroundFrame ?? 0))}  `
      : ""
  const timerText = s.timer ? sanitizeAnsiLine(s.timer) : ""
  const timer = timerText
    ? `${paintTimer(timerText, s.timerActive === true, s.timerHighlight)}  `
    : ""
  const lead = `${spark}  ${badge}${timer}`
  const leadWidth = displayWidth(lead)
  const fieldGap = "  "
  // Satu-baris: cwd/model bisa berisi newline (nama dir) — sanitizeAnsiLine
  // agar \n tak memecah frame lengket ke scrollback (displayWidth menghitung
  // \n = 0 sehingga align mengira muat).
  const model = c.gray(sanitizeAnsiLine(shortModel(s.model)))
  const cwdTxt = c.muted(sanitizeAnsiLine(s.cwd))
  const shortCwdTxt = c.muted(sanitizeAnsiLine(shortenPath(s.cwd)))
  const target = Math.max(4, cols - 1)
  const ctx = s.context ? sanitizeAnsiLine(s.context) : ""
  const metrics = s.metrics ? sanitizeAnsiLine(s.metrics) : ""
  const extraParts: string[] = []
  if (s.retryBadge) extraParts.push(c.warning(sanitizeAnsiLine(s.retryBadge)))
  if ((s.runningExtra ?? 0) > 0) extraParts.push(c.warning(`+${s.runningExtra} running`))
  if ((s.queuedCount ?? 0) > 0) extraParts.push(c.accent(`${s.queuedCount} queued`))
  if (s.scrollBadge) extraParts.push(c.accent(sanitizeAnsiLine(s.scrollBadge)))
  const contextParts = [
    ...extraParts,
    ...[ctx, metrics].filter(Boolean).map((part) => c.gray(part)),
  ]
  const leftWithCwdFor = (style: ModeLabelStyle): string[] => {
    const work = paintWorkMode(s.workMode, style, s.workModeLabel)
    return [
      `${lead}${work}${fieldGap}${model}${fieldGap}${cwdTxt}`,
      ...(shortCwdTxt !== cwdTxt
        ? [`${lead}${work}${fieldGap}${model}${fieldGap}${shortCwdTxt}`]
        : []),
    ]
  }
  const leftWithoutCwdFor = (style: ModeLabelStyle): string[] => {
    const work = paintWorkMode(s.workMode, style, s.workModeLabel)
    return [`${lead}${work}${fieldGap}${model}`]
  }
  const leftModeOnlyFor = (style: ModeLabelStyle): string => {
    return `${lead}${paintWorkMode(s.workMode, style, s.workModeLabel)}`
  }
  const rightFor = (style: ModeLabelStyle): string =>
    [
      ...contextParts,
      paintPermissionMode(s.mode, style, s.permissionLabel),
      paintBashStrict(s.strictBash, s.mode === "unrestricted"),
    ]
      .filter(Boolean)
      .join(fieldGap)
  const align = (left: string, right: string): string | undefined => {
    const leftWidth = displayWidth(left)
    const rightWidth = displayWidth(right)
    const gapWidth = target - leftWidth - rightWidth
    if (gapWidth < 1) return undefined
    return `${left}${" ".repeat(gapWidth)}${right}`
  }

  // Pertahankan label penuh selama muat; jika tidak, padatkan kedua label
  // bersama-sama sebelum menghilangkan konteks atau memotong salah satu mode.
  const labelPairGroups: ReadonlyArray<ReadonlyArray<readonly [ModeLabelStyle, ModeLabelStyle]>> = [
    [
      ["full", "full"],
      ["compact", "compact"],
    ],
    [["value", "value"]],
    [
      ["full", "compact"],
      ["compact", "full"],
    ],
    [
      ["compact", "value"],
      ["value", "compact"],
    ],
    [
      ["full", "value"],
      ["value", "full"],
    ],
  ]
  // Coba SEMUA gaya label sebelum membuang CWD: tangga kompaksi harus
  // menyingkat mode dulu, bukan langsung menghapus konteks (UCLI-9).
  for (const leftCandidates of [leftWithCwdFor, leftWithoutCwdFor]) {
    for (const pairGroup of labelPairGroups) {
      for (const [workStyle, permissionStyle] of pairGroup) {
        for (const left of leftCandidates(workStyle)) {
          const line = align(left, rightFor(permissionStyle))
          if (line && displayWidth(line) <= target)
            return finish(
              line,
              leadWidth,
              displayWidth(paintWorkMode(s.workMode, workStyle, s.workModeLabel)),
            )
        }
      }
    }
  }
  for (const pairGroup of labelPairGroups) {
    for (const [workStyle, permissionStyle] of pairGroup) {
      const line = align(leftModeOnlyFor(workStyle), rightFor(permissionStyle))
      if (line && displayWidth(line) <= target)
        return finish(
          line,
          leadWidth,
          displayWidth(paintWorkMode(s.workMode, workStyle, s.workModeLabel)),
        )
    }
  }

  // Terminal sangat sempit: pertahankan spark dan dua nilai mode, hilangkan
  // timer/model/CWD/label sebelum status operasional & konteks (U3).
  const workValue = paintWorkMode(s.workMode, "value", s.workModeLabel)
  const permissionValue = paintPermissionMode(s.mode, "value", s.permissionLabel)
  const strictValue = paintBashStrict(s.strictBash, s.mode === "unrestricted")
  const shortWorkValue = workValue.trimEnd()
  const rightTail = [permissionValue, strictValue].filter(Boolean).join(" ")
  const modeOnly = rightTail
    ? `${spark} ${shortWorkValue} ${rightTail}`
    : `${spark} ${shortWorkValue}`
  const narrowWorkStart = displayWidth(spark) + 1
  const narrowWorkWidth = displayWidth(shortWorkValue)
  if (extraParts.length > 0 || ctx || metrics) {
    const budget =
      target -
      displayWidth(`${spark} ${shortWorkValue} `) -
      (rightTail ? displayWidth(rightTail) + 1 : 0)
    if (budget > 0) {
      // Prioritaskan badge operasional (retry, +running, queued, new·PgDn) di
      // atas metrik angka agar peringatan gangguan/gulir tetap terbaca di lebar sempit.
      const picked: string[] = []
      let used = 0
      for (const part of extraParts) {
        const need = displayWidth(part) + (picked.length > 0 ? 1 : 0)
        if (used + need <= budget) {
          picked.push(part)
          used += need
        }
      }
      const rem = budget - used - (picked.length > 0 ? 1 : 0)
      if (rem > 0 && (ctx || metrics)) {
        const rawMetrics = [ctx, metrics].filter(Boolean).join("  ")
        const fitMetrics = truncateToWidth(rawMetrics, rem, glyphs.ellipsis)
        if (fitMetrics) picked.push(c.gray(fitMetrics))
      }
      if (picked.length > 0) {
        const mid = picked.join(" ")
        const withMid = `${spark} ${shortWorkValue} ${mid}${rightTail ? ` ${rightTail}` : ""}`
        if (displayWidth(withMid) <= target)
          return finish(withMid, narrowWorkStart, narrowWorkWidth)
      }
    }
  }
  if (displayWidth(modeOnly) <= target) return finish(modeOnly, narrowWorkStart, narrowWorkWidth)
  return finish(
    truncateToWidth(modeOnly, target, glyphs.ellipsis),
    narrowWorkStart,
    narrowWorkWidth,
  )
}
