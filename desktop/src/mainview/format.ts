// Utilitas pemformatan tampilan Desktop yang murni (mudah diuji unit tanpa DOM):
// - Ekstraksi nama website ringkas untuk provider (mis. `providerkita.com` -> `providerkita`).
// - Pemformatan label model + provider di footer/dropdown/Settings.
// - Perhitungan prioritas elemen footer satu baris saat jendela menyempit.
import { deriveFallbackSessionTitle, normalizeSessionTitle } from "../../../src/session/title.ts"
import type { DesktopLang } from "../shared/rpc.ts"
import type { DesktopActivityItem, DesktopTurnSegment, DesktopTurnView } from "./store.ts"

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

/** Status akhir turn singkat untuk live region, tanpa membaca ulang isi transkrip. */
export function formatTranscriptTurnAnnouncement(
  status: "running" | "completed" | "failed" | "cancelled" | "interrupted",
  lang: DesktopLang,
): string | null {
  if (lang === "en") {
    if (status === "running") return "Response started. Waiting for the answer."
    if (status === "completed") return "Response complete. Read the latest answer in the transcript."
    if (status === "failed") return "Response failed. Details are available in the transcript."
    return "Response stopped. Check the transcript for the latest state."
  }
  if (status === "running") return "Jawaban sedang dibuat."
  if (status === "completed") return "Jawaban selesai. Baca jawaban terbaru di transkrip."
  if (status === "failed") return "Jawaban gagal. Detail tersedia di transkrip."
  return "Jawaban dihentikan. Periksa transkrip untuk melihat keadaan terakhir."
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
  "f-permmode",
  "f-model",
  "f-workmode",
  "f-timer",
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
  cwd?: string
  title?: string
  preview?: string
  pinned?: boolean
  archived?: boolean
  turnCount?: number
  running?: boolean
}

export interface SidebarSessionGroup {
  key: string
  label: string
  path: string
  current: boolean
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

/** Filter sesi lalu kelompokkan berdasarkan workspace/proyek. */
export function groupSidebarSessions(
  sessions: ReadonlyArray<SidebarSessionInput>,
  query = "",
  _nowMs = Date.now(),
  opts?: { includeArchived?: boolean; lang?: DesktopLang; currentCwd?: string },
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
        (s.preview ?? "").toLowerCase().includes(q) ||
        (s.cwd ?? "").toLowerCase().includes(q)
      )
    })
    .sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || b.updatedAt - a.updatedAt)

  const currentPath = normalizeSidebarWorkspacePath(opts?.currentCwd ?? "")
  const groups = new Map<string, SidebarSessionGroup>()
  for (const item of sorted) {
    if (item.archived && !showArchived) continue
    const path = (item.cwd ?? "").trim() || opts?.currentCwd?.trim() || ""
    const normalized = normalizeSidebarWorkspacePath(path)
    const key = normalized.toLowerCase() || "__unknown_workspace__"
    let group = groups.get(key)
    if (!group) {
      const parts = normalized.split("/").filter(Boolean)
      group = {
        key,
        label: parts[parts.length - 1] || (isEn ? "Other workspace" : "Workspace lain"),
        path: normalized,
        current: Boolean(currentPath && normalized.toLowerCase() === currentPath.toLowerCase()),
        items: [],
      }
      groups.set(key, group)
    }
    group.items.push(item)
  }

  const result = [...groups.values()]
  const labelCounts = new Map<string, number>()
  for (const group of result) {
    const labelKey = group.label.toLowerCase()
    labelCounts.set(labelKey, (labelCounts.get(labelKey) ?? 0) + 1)
  }
  for (const group of result) {
    if ((labelCounts.get(group.label.toLowerCase()) ?? 0) < 2 || !group.path) continue
    const parts = group.path.split("/").filter(Boolean)
    if (parts.length > 1) group.label = group.label + " · " + parts[parts.length - 2]
  }

  return result.sort((a, b) => {
    if (a.current !== b.current) return a.current ? -1 : 1
    return (b.items[0]?.updatedAt ?? 0) - (a.items[0]?.updatedAt ?? 0)
  })
}

function normalizeSidebarWorkspacePath(path: string): string {
  return path.trim().replace(/\\/g, "/").replace(/\/+$/, "")
}

export const SIDEBAR_DEFAULT_WIDTH = 280
export const SIDEBAR_MIN_WIDTH = 180
export const SIDEBAR_MAX_WIDTH = 440
export const SIDEBAR_SNAP_CLOSE_PX = 125
export const SIDEBAR_NARROW_BREAKPOINT = 780

export function isSidebarNarrowViewport(viewportWidth: number): boolean {
  return viewportWidth < SIDEBAR_NARROW_BREAKPOINT
}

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

export function computeKeyboardSidebarWidth(
  key: string,
  currentWidth: number,
  viewportWidth: number,
  step = 16,
): number | undefined {
  const width = clampSidebarWidth(currentWidth, viewportWidth)
  if (key === "ArrowLeft") return clampSidebarWidth(width - step, viewportWidth)
  if (key === "ArrowRight") return clampSidebarWidth(width + step, viewportWidth)
  if (key === "Home") return SIDEBAR_MIN_WIDTH
  if (key === "End") return clampSidebarWidth(SIDEBAR_MAX_WIDTH, viewportWidth)
  return undefined
}

export interface TurnActivityCluster {
  index: number
  thinkingTexts: string[]
  rootTools: DesktopActivityItem[]
  subagents: DesktopActivityItem[]
  childTools: DesktopActivityItem[]
}

export type TurnDisplayBlock =
  | { kind: "cluster"; cluster: TurnActivityCluster }
  | { kind: "text"; seg: Extract<DesktopTurnSegment, { kind: "text" }> }

/**
 * Mengelompokkan segmen non-narasi yang berurutan (`thinking` / `tools` / `subagent` / `child tool`)
 * tanpa jeda narasi menjadi 1 cluster ringkas agar tampil sebaris tanpa bertumpuk ke bawah.
 */
export function buildTurnDisplayBlocks(
  turn: Pick<DesktopTurnView, "segments" | "childActivities">,
): TurnDisplayBlock[] {
  const blocks: TurnDisplayBlock[] = []
  let clusterIndex = 0
  let pending: TurnActivityCluster | null = null

  const ensurePending = (): TurnActivityCluster => {
    if (!pending) {
      pending = {
        index: clusterIndex++,
        thinkingTexts: [],
        rootTools: [],
        subagents: [],
        childTools: [],
      }
    }
    return pending
  }

  const flushPending = (): void => {
    if (!pending) return
    blocks.push({ kind: "cluster", cluster: pending })
    pending = null
  }

  for (const seg of turn.segments) {
    if (seg.kind === "thinking") {
      if (seg.text.trim().length > 0) {
        ensurePending().thinkingTexts.push(seg.text)
      }
      continue
    }
    if (seg.kind === "tools") {
      if (seg.items.length === 0) continue
      const c = ensurePending()
      for (const item of seg.items) {
        if (item.name === "delegate_task") c.subagents.push(item)
        else c.rootTools.push(item)
      }
      continue
    }
    if (seg.text.trim().length > 0) {
      flushPending()
      blocks.push({ kind: "text", seg })
    }
  }
  flushPending()

  if (turn.childActivities.length === 0) return blocks

  const ownerById = new Map<string, TurnActivityCluster>()
  let lastSubCluster: TurnActivityCluster | null = null
  let lastAnyCluster: TurnActivityCluster | null = null
  for (const b of blocks) {
    if (b.kind !== "cluster") continue
    lastAnyCluster = b.cluster
    if (b.cluster.subagents.length > 0) {
      lastSubCluster = b.cluster
      for (const s of b.cluster.subagents) {
        ownerById.set(s.toolCallId, b.cluster)
      }
    }
  }

  let fallback = lastSubCluster ?? lastAnyCluster
  if (!fallback) {
    fallback = {
      index: clusterIndex++,
      thinkingTexts: [],
      rootTools: [],
      subagents: [],
      childTools: [],
    }
    blocks.push({ kind: "cluster", cluster: fallback })
  }

  for (const child of turn.childActivities) {
    const owner = (child.parentToolCallId && ownerById.get(child.parentToolCallId)) || fallback
    owner.childTools.push(child)
  }

  return blocks
}
