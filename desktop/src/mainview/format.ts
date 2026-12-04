// Utilitas pemformatan tampilan Desktop yang murni (mudah diuji unit tanpa DOM):
// - Ekstraksi nama website ringkas untuk provider (mis. `providerkita.com` -> `providerkita`).
// - Pemformatan label model + provider di footer/dropdown/Settings.
// - Perhitungan prioritas elemen footer satu baris saat jendela menyempit.
import { deriveFallbackSessionTitle, normalizeSessionTitle } from "../../../src/session/title.ts"
import type { DesktopLang } from "../shared/rpc.ts"

const MULTI_PART_TLDS = new Set([
  "co.id",
  "or.id",
  "ac.id",
  "web.id",
  "my.id",
  "sch.id",
  "go.id",
  "net.id",
  "com.cn",
  "net.cn",
  "org.cn",
  "gov.cn",
  "edu.cn",
  "co.uk",
  "org.uk",
  "me.uk",
  "ac.uk",
  "gov.uk",
  "com.au",
  "net.au",
  "org.au",
  "co.jp",
  "ne.jp",
  "or.jp",
  "ac.jp",
  "com.sg",
  "edu.sg",
  "com.my",
  "co.kr",
  "com.tw",
  "com.hk",
  "co.in",
  "com.br",
  "com.mx",
  "co.nz",
  "co.za",
  "co.th",
  "com.vn",
  "com.ph",
])

function isIpOrLocalhost(host: string): boolean {
  if (!host || host === "localhost" || host.endsWith(".localhost")) return true
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return true
  if (host.includes(":")) return true
  return false
}

/**
 * Ambil nama website inti dari URL/host provider.
 * Contoh: `https://api.providerkita.com/v1` -> `providerkita`,
 * `https://developer.amd.com.cn/rad` -> `amd`.
 */
export function extractProviderSiteName(rawUrl: string): string | null {
  const trimmed = rawUrl.trim()
  if (!trimmed) return null
  let host = ""
  try {
    const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`
    host = new URL(withScheme).hostname.toLowerCase().replace(/\.+$/, "")
  } catch {
    host = trimmed
      .replace(/^[a-z][a-z0-9+.-]*:\/\//i, "")
      .split(/[/?#:]/)[0]!
      .toLowerCase()
      .replace(/\.+$/, "")
  }
  if (!host || isIpOrLocalhost(host)) return null

  const parts = host.split(".").filter(Boolean)
  if (parts.length === 0) return null

  if (parts.length >= 3) {
    const tail2 = `${parts[parts.length - 2]}.${parts[parts.length - 1]}`
    if (MULTI_PART_TLDS.has(tail2)) {
      parts.length -= 2
    } else {
      parts.pop()
    }
  } else if (parts.length === 2) {
    parts.pop()
  }

  return parts[parts.length - 1] ?? null
}

/**
 * Format nama provider untuk tampilan UI agar ringkas memakai nama situsnya.
 * Tetap mengembalikan `id` apa adanya untuk konfigurasi lokal/localhost.
 */
export function formatProviderDisplayName(id: string, baseUrl?: string): string {
  const fromUrl = baseUrl ? extractProviderSiteName(baseUrl) : null
  if (fromUrl) return fromUrl

  const cleanId = id.trim()
  if (!cleanId) return "provider"
  if (cleanId.includes(".")) {
    const fromHostId = extractProviderSiteName(cleanId)
    if (fromHostId) return fromHostId
  }

  // Deteksi pola slug domain hasil konversi tanda titik ke hubung (mis. `providerkita-com`, `developer-amd-com-cn-rad`).
  const ccMatch = cleanId.match(/^(.+?)-(?:co|com|net|org|ac|or)-(?:id|cn|uk|au|jp|sg|my|kr|tw|hk|in|br)(?:-[a-z0-9-]+)?$/i)
  if (ccMatch?.[1]) {
    const segs = ccMatch[1].split("-").filter(Boolean)
    const last = segs[segs.length - 1]
    if (last) return last
  }
  const tldMatch = cleanId.match(/^(.+?)-(?:com|net|org|io|ai|dev|app|co|xyz|cloud)$/i)
  if (tldMatch?.[1]) {
    const segs = tldMatch[1].split("-").filter(Boolean)
    const last = segs[segs.length - 1]
    if (last) return last
  }

  return cleanId
}

export interface ProviderSummaryRef {
  id: string
  baseUrl?: string
}

export interface FormattedModelLabel {
  providerLabel: string
  modelLabel: string
  displayText: string
}

/** Format string `provider::model` menjadi label ringkas berdasar nama situs provider. */
export function formatModelDisplay(
  rawModel: string,
  providers?: ReadonlyArray<ProviderSummaryRef>,
): FormattedModelLabel {
  const trimmed = rawModel.trim()
  if (!trimmed) {
    return { providerLabel: "", modelLabel: "no-model", displayText: "no-model" }
  }
  const sep = trimmed.indexOf("::")
  if (sep < 0) {
    return { providerLabel: "", modelLabel: trimmed, displayText: trimmed }
  }
  const providerId = trimmed.slice(0, sep)
  const modelLabel = trimmed.slice(sep + 2) || trimmed
  const matched = providers?.find((p) => p.id === providerId)
  const providerLabel = formatProviderDisplayName(providerId, matched?.baseUrl)
  const displayText = providerLabel ? `${providerLabel} · ${modelLabel}` : modelLabel
  return { providerLabel, modelLabel, displayText }
}

export interface FooterMeasureItem {
  id: string
  width: number
}

/** Urutan item footer yang disembunyikan satu per satu saat lebar jendela menyusut. */
export const FOOTER_HIDE_ORDER = [
  "f-bg",
  "f-context",
  "f-timer",
  "f-permmode",
  "f-model",
  "f-workmode",
] as const

/**
 * Pilih ID elemen footer yang harus disembunyikan agar baris footer tetap satu baris
 * dan tidak membungkus ke bawah saat `availableWidth` menyempit.
 */
export function selectHiddenFooterIds(
  availableWidth: number,
  items: ReadonlyArray<FooterMeasureItem>,
  gapPx = 8,
  hideOrder: ReadonlyArray<string> = FOOTER_HIDE_ORDER,
): Set<string> {
  const hidden = new Set<string>()
  const totalWidth = () => {
    const visible = items.filter((it) => !hidden.has(it.id))
    const sum = visible.reduce((acc, it) => acc + it.width, 0)
    return sum + Math.max(0, visible.length - 1) * gapPx
  }

  for (const id of hideOrder) {
    if (totalWidth() <= availableWidth) break
    if (items.some((it) => it.id === id)) {
      hidden.add(id)
    }
  }
  return hidden
}

export interface SidebarSessionInput {
  sid: string
  updatedAt: number
  title?: string
  preview?: string
  pinned?: boolean
  archived?: boolean
  turnCount?: number
  running?: boolean
}

export interface SidebarSessionGroup {
  label: string
  items: SidebarSessionInput[]
}

/** Pilih judul sidebar paling rapi: judul model tersimpan -> heuristik bersih -> fallback ID sesi. */
export function resolveSidebarSessionTitle(input: {
  sid: string
  title?: string
  preview?: string
  fallbackPrompt?: string
  lang?: DesktopLang
}): string {
  const curated = input.title ? normalizeSessionTitle(input.title, "") : ""
  if (curated) return curated

  const fromPreview = deriveFallbackSessionTitle(input.preview)
  if (fromPreview) return fromPreview

  const fromLive = deriveFallbackSessionTitle(input.fallbackPrompt)
  if (fromLive) return fromLive

  const cleanRaw = input.preview ? normalizeSessionTitle(input.preview, "") : ""
  return cleanRaw || `${input.lang === "en" ? "Session" : "Sesi"} ${input.sid}`
}

/** Hitung jumlah sesi yang sedang diarsipkan di sidebar. */
export function countArchivedSessions(sessions: ReadonlyArray<SidebarSessionInput>): number {
  let count = 0
  for (const s of sessions) {
    if (s.archived) count++
  }
  return count
}

/**
 * Filter dan kelompokkan riwayat sesi ke kategori Disematkan, kategori waktu relatif, dan opsional Diarsipkan.
 */
export function groupSidebarSessions(
  sessions: ReadonlyArray<SidebarSessionInput>,
  query = "",
  nowMs = Date.now(),
  opts?: { includeArchived?: boolean; lang?: DesktopLang },
): SidebarSessionGroup[] {
  const q = query.trim().toLowerCase()
  const showArchived = Boolean(q) || opts?.includeArchived === true
  const isEn = opts?.lang === "en"
  const sorted = [...sessions]
    .filter((s) => {
      if (!q) return showArchived || !s.archived
      return (
        s.sid.toLowerCase().includes(q) ||
        (s.title ?? "").toLowerCase().includes(q) ||
        (s.preview ?? "").toLowerCase().includes(q)
      )
    })
    .sort((a, b) => b.updatedAt - a.updatedAt)

  const now = new Date(nowMs)
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const startYesterday = startToday - 86_400_000
  const startWeek = startToday - 7 * 86_400_000

  const labels = isEn
    ? {
        pinned: "Pinned",
        today: "Today",
        yesterday: "Yesterday",
        week: "Last 7 Days",
        older: "Older",
        archived: "Archived",
      }
    : {
        pinned: "Disematkan",
        today: "Hari Ini",
        yesterday: "Kemarin",
        week: "7 Hari Terakhir",
        older: "Lebih Lama",
        archived: "Diarsipkan",
      }

  const buckets: Record<string, SidebarSessionInput[]> = {
    [labels.pinned]: [],
    [labels.today]: [],
    [labels.yesterday]: [],
    [labels.week]: [],
    [labels.older]: [],
    [labels.archived]: [],
  }
  for (const item of sorted) {
    if (item.archived) buckets[labels.archived]!.push(item)
    else if (item.pinned) buckets[labels.pinned]!.push(item)
    else if (item.updatedAt >= startToday) buckets[labels.today]!.push(item)
    else if (item.updatedAt >= startYesterday) buckets[labels.yesterday]!.push(item)
    else if (item.updatedAt >= startWeek) buckets[labels.week]!.push(item)
    else buckets[labels.older]!.push(item)
  }

  return Object.entries(buckets)
    .filter(([, items]) => items.length > 0)
    .map(([label, items]) => ({ label, items }))
}

export const SIDEBAR_DEFAULT_WIDTH = 248
export const SIDEBAR_MIN_WIDTH = 180
export const SIDEBAR_MAX_WIDTH = 440
export const SIDEBAR_SNAP_CLOSE_PX = 125

/** Batasi lebar sidebar terhadap batas minimum/maksimum dan lebar viewport agar konten chat tetap leluasa. */
export function clampSidebarWidth(rawWidth: number, viewportWidth = 1280): number {
  const maxAllowed = Math.max(
    SIDEBAR_MIN_WIDTH,
    Math.min(SIDEBAR_MAX_WIDTH, Math.floor(viewportWidth * 0.48)),
  )
  if (!Number.isFinite(rawWidth)) return SIDEBAR_DEFAULT_WIDTH
  return Math.max(SIDEBAR_MIN_WIDTH, Math.min(maxAllowed, Math.round(rawWidth)))
}

/** Hitung hasil drag pinggir sidebar: snap-collapse bila terlalu sempit (< 125px), atau lebar ter-clamp. */
export function computeDraggedSidebarWidth(
  pointerX: number,
  viewportWidth: number,
  previousWidth: number,
): { collapsed: boolean; width: number } {
  if (Number.isFinite(pointerX) && pointerX < SIDEBAR_SNAP_CLOSE_PX) {
    return { collapsed: true, width: clampSidebarWidth(previousWidth, viewportWidth) }
  }
  return { collapsed: false, width: clampSidebarWidth(pointerX, viewportWidth) }
}
