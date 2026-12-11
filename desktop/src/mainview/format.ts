// Utilitas pemformatan tampilan Desktop yang murni (mudah diuji unit tanpa DOM):
// - Ekstraksi nama website ringkas untuk provider (mis. `providerkita.com` -> `providerkita`).
// - Pemformatan label model + provider di footer/dropdown/Settings.
// - Perhitungan prioritas elemen footer satu baris saat jendela menyempit.
import { deriveFallbackSessionTitle, normalizeSessionTitle } from "../../../src/session/title.ts"
import type { DesktopLang } from "../shared/rpc.ts"
import {
  type CompactToolCategory,
  compactDesktopCategory,
  formatElapsed,
  type DesktopActivityItem,
  type DesktopTurnSegment,
  type DesktopTurnView,
} from "./store.ts"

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
  /** Sinyal daemon: sesi punya pesan/turn durable (menutup sesi legacy). */
  hasContent?: boolean
  running?: boolean
  /** Sumber pemilik aktif bila sesi sedang dibuka di CLI/daemon lain. */
  ownerSource?: "daemon" | "cli"
}

/**
 * Sesi tanpa isi TIDAK boleh tampil di sidebar: satu-satunya labelnya adalah
 * hex sid ("Sesi 1a2b3c4d") yang terbaca user sebagai nama kode.
 *
 * `hasContent` dari daemon adalah sinyal utama karena sesi legacy bisa punya
 * histori di `messages` tanpa baris turn_ledger/preview. Heuristik lain tetap
 * dipakai sebagai fallback untuk snapshot lama yang belum membawa field itu.
 */
export function hasSidebarSessionContent(input: {
  title?: string
  preview?: string
  turnCount?: number
  hasContent?: boolean
  running?: boolean
}): boolean {
  return (
    input.hasContent === true ||
    (input.turnCount ?? 0) > 0 ||
    Boolean(input.preview?.trim()) ||
    Boolean(input.title?.trim()) ||
    input.running === true
  )
}

/**
 * Baris `hosted` hanya menambah sesi ke sidebar bila punya run aktif atau
 * merupakan sesi aktif yang sudah punya prompt. Hosted tanpa baris `stored`
 * adalah mount baru yang belum pernah menerima prompt — sembunyikan.
 */
export function shouldShowHostedSidebarSession(input: {
  sid: string
  currentSid?: string
  currentHasPrompt: boolean
  runStatus?: string | null
}): boolean {
  if (input.runStatus === "RUNNING") return true
  return input.currentSid === input.sid && input.currentHasPrompt
}

export interface SidebarSessionGroup {
  key: string
  label: string
  path: string
  current: boolean
  items: SidebarSessionInput[]
}

/**
 * Pilih judul sidebar paling rapi: judul model -> heuristik prompt -> label
 * netral. Sid sengaja TIDAK dipakai sebagai fallback: hex sid bocor ke UI dan
 * terbaca sebagai "nama sesi kode".
 */
export function resolveSidebarSessionTitle(input: {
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
  return cleanRaw || (input.lang === "en" ? "New session" : "Sesi baru")
}

/** Hitung jumlah sesi yang sedang diarsipkan di sidebar. */
export function countArchivedSessions(sessions: ReadonlyArray<SidebarSessionInput>): number {
  let count = 0
  for (const s of sessions) {
    if (s.archived) count++
  }
  return count
}

export interface SidebarArchivedItem extends SidebarSessionInput {
  projectLabel: string
  projectPath: string
}

/** Pisahkan sesi arsip untuk bagian khusus "Diarsipkan" di bawah sidebar tanpa mencampurnya ke folder proyek. */
export function listArchivedSidebarSessions(
  sessions: ReadonlyArray<SidebarSessionInput>,
  opts?: {
    lang?: DesktopLang
    currentCwd?: string
    hiddenWorkspaces?: ReadonlyArray<string>
  },
): SidebarArchivedItem[] {
  const isEn = opts?.lang === "en"
  const currentKey = normalizeSidebarWorkspacePath(opts?.currentCwd ?? "").toLowerCase()
  const hiddenKeys = sidebarHiddenKeys(opts?.hiddenWorkspaces)
  return sessions
    .filter((s) => Boolean(s.archived) && hasSidebarSessionContent(s))
    .filter((s) => {
      const path = (s.cwd ?? "").trim() || opts?.currentCwd?.trim() || ""
      const key = normalizeSidebarWorkspacePath(path).toLowerCase()
      if (!key || key === currentKey) return true
      return !hiddenKeys.has(key)
    })
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .map((item) => {
      const path = (item.cwd ?? "").trim() || opts?.currentCwd?.trim() || ""
      const normalized = normalizeSidebarWorkspacePath(path)
      const parts = normalized.split("/").filter(Boolean)
      return {
        ...item,
        projectPath: normalized,
        projectLabel: parts[parts.length - 1] || (isEn ? "Other workspace" : "Workspace lain"),
      }
    })
}

/** Filter sesi lalu kelompokkan berdasarkan workspace/proyek. */
export function groupSidebarSessions(
  sessions: ReadonlyArray<SidebarSessionInput>,
  query = "",
  _nowMs = Date.now(),
  opts?: {
    includeArchived?: boolean
    lang?: DesktopLang
    currentCwd?: string
    /** Daftar path workspace aktif/terakhir agar proyek baru yang masih kosong tetap terlihat di sidebar. */
    knownWorkspaces?: ReadonlyArray<string>
    /** Proyek yang disembunyikan; pencarian tetap menembusnya. */
    hiddenWorkspaces?: ReadonlyArray<string>
  },
): SidebarSessionGroup[] {
  const q = query.trim().toLowerCase()
  const showArchived = Boolean(q) || opts?.includeArchived === true
  const isEn = opts?.lang === "en"
  const hiddenKeys = sidebarHiddenKeys(opts?.hiddenWorkspaces)
  // Filter di format (bukan hanya di pemanggil) agar semua permukaan sidebar
  // aman: sesi kosong tidak pernah dirender sebagai baris tanpa judul.
  const visible = sessions.filter((s) => hasSidebarSessionContent(s))
  const sorted = [...visible]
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
  const shouldHide = (rawPath: string): boolean => {
    // Hidden hanya menyaring tampilan default; search dan proyek aktif selalu menang.
    if (q || hiddenKeys.size === 0) return false
    const key = normalizeSidebarWorkspacePath(rawPath).toLowerCase()
    if (!key) return false
    if (currentPath && key === currentPath.toLowerCase()) return false
    return hiddenKeys.has(key)
  }
  const groups = new Map<string, SidebarSessionGroup>()
  const ensureGroup = (rawPath: string): SidebarSessionGroup => {
    const normalized = normalizeSidebarWorkspacePath(rawPath)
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
    return group
  }

  for (const item of sorted) {
    if (item.archived && !showArchived) continue
    const path = (item.cwd ?? "").trim() || opts?.currentCwd?.trim() || ""
    if (shouldHide(path)) continue
    ensureGroup(path).items.push(item)
  }

  // Catat workspace yang semua sesinya diarsipkan agar proyek non-aktif tidak tampil kosong "0" di atas.
  const archivedOnlyKeys = new Set<string>()
  const activeSessionKeys = new Set<string>()
  for (const s of visible) {
    const k = normalizeSidebarWorkspacePath((s.cwd ?? "").trim() || opts?.currentCwd?.trim() || "").toLowerCase()
    if (!k) continue
    if (s.archived) archivedOnlyKeys.add(k)
    else activeSessionKeys.add(k)
  }

  // Saat tidak sedang mencari, pastikan proyek aktif dan recent workspace tetap tampil walau 0 sesi.
  if (!q && opts?.knownWorkspaces) {
    for (const rawPath of opts.knownWorkspaces) {
      if (!rawPath.trim()) continue
      const normalized = normalizeSidebarWorkspacePath(rawPath)
      const k = normalized.toLowerCase()
      const isCurrent = Boolean(currentPath && k === currentPath.toLowerCase())
      if (!isCurrent && archivedOnlyKeys.has(k) && !activeSessionKeys.has(k)) continue
      if (shouldHide(rawPath)) continue
      ensureGroup(rawPath)
    }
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

function sidebarHiddenKeys(paths?: ReadonlyArray<string>): Set<string> {
  const out = new Set<string>()
  for (const path of paths ?? []) {
    const key = normalizeSidebarWorkspacePath(path).toLowerCase()
    if (key) out.add(key)
  }
  return out
}

export const SIDEBAR_DEFAULT_WIDTH = 312
export const SIDEBAR_MIN_WIDTH = 180
export const SIDEBAR_MAX_WIDTH = 440
export const SIDEBAR_SNAP_CLOSE_PX = 125

// Sidebar otomatis: muncul saat jendela mendekati separuh layar, mengecil saat
// jauh di bawahnya. Dua rasio (bukan satu) memberi hysteresis agar tarikan
// jendela di sekitar ambang tidak membuat sidebar berkedip.
export type SidebarAutoZone = "wide" | "narrow" | "mid"
export const SIDEBAR_AUTO_EXPAND_RATIO = 0.48
export const SIDEBAR_AUTO_COLLAPSE_RATIO = 0.42
export const SIDEBAR_AUTO_MIN_EXPAND_PX = 720
export const SIDEBAR_AUTO_MIN_COLLAPSE_PX = 640

export function sidebarAutoThresholds(screenWidth: number): {
  expandAt: number
  collapseAt: number
} {
  // Layar tak terbaca (boot awal WebView) → pakai lebar desktop umum agar
  // keputusan awal tidak jatuh ke mode sempit yang salah.
  const width = Number.isFinite(screenWidth) && screenWidth > 0 ? screenWidth : 1280
  return {
    expandAt: Math.max(SIDEBAR_AUTO_MIN_EXPAND_PX, Math.round(width * SIDEBAR_AUTO_EXPAND_RATIO)),
    collapseAt: Math.max(
      SIDEBAR_AUTO_MIN_COLLAPSE_PX,
      Math.round(width * SIDEBAR_AUTO_COLLAPSE_RATIO),
    ),
  }
}

export function sidebarAutoZone(windowWidth: number, screenWidth: number): SidebarAutoZone {
  const { expandAt, collapseAt } = sidebarAutoThresholds(screenWidth)
  if (windowWidth >= expandAt) return "wide"
  if (windowWidth < collapseAt) return "narrow"
  return "mid"
}

/**
 * Putuskan state buka sidebar tanpa efek samping. Manual override hanya berlaku
 * pada zona tempat user menekan toggle; begitu jendela pindah zona, auto kembali
 * mengambil alih (atau mempertahankan state auto terakhir di zona hysteresis).
 */
export function resolveSidebarAutoOpen(input: {
  windowWidth: number
  screenWidth: number
  currentOpen: boolean
  manualZone: SidebarAutoZone | null
  lastAutoOpen: boolean
}): {
  open: boolean
  zone: SidebarAutoZone
  manualZone: SidebarAutoZone | null
  lastAutoOpen: boolean
} {
  const zone = sidebarAutoZone(input.windowWidth, input.screenWidth)
  let manualZone = input.manualZone
  if (manualZone !== null && manualZone !== zone) manualZone = null
  if (manualZone === zone) {
    return { open: input.currentOpen, zone, manualZone, lastAutoOpen: input.lastAutoOpen }
  }
  const open = zone === "wide" ? true : zone === "narrow" ? false : input.lastAutoOpen
  return { open, zone, manualZone: null, lastAutoOpen: open }
}

/** Batasi lebar sidebar terhadap batas minimum/maksimum dan lebar viewport agar konten chat tetap leluasa. */
export function clampSidebarWidth(rawWidth: number, viewportWidth = 1280): number {
  // Saat boot awal WebView2 sebelum jendela selesai layout/maximize, `window.innerWidth`
  // dapat terbaca 0 — jangan pernah memeras lebar sidebar ke 180px karenanya.
  const effectiveViewport =
    Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 1280
  const maxAllowed = Math.max(
    SIDEBAR_MIN_WIDTH,
    Math.min(SIDEBAR_MAX_WIDTH, Math.floor(effectiveViewport * 0.48)),
  )
  if (!Number.isFinite(rawWidth)) return Math.min(maxAllowed, SIDEBAR_DEFAULT_WIDTH)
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

/** Label kategori rekap tool mengikuti bahasa UI agar chip tidak campur bahasa. */
export function formatCompactCategoryLabel(category: CompactToolCategory, lang: DesktopLang): string {
  if (lang === "en") return category
  const id: Record<CompactToolCategory, string> = {
    command: "perintah",
    edit: "edit",
    read: "baca",
    subagent: "subagent",
    web: "web",
    mcp: "mcp",
    other: "lainnya",
  }
  return id[category]
}

export interface SubagentTreeGroup {
  parent: DesktopActivityItem | null
  children: DesktopActivityItem[]
}

/** Kelompokkan tool anak di bawah induk `delegate_task` agar subagent paralel tidak tercampur. */
export function groupSubagentHierarchy(
  subagents: readonly DesktopActivityItem[],
  childTools: readonly DesktopActivityItem[],
): SubagentTreeGroup[] {
  const parents = [...subagents].sort((a, b) => a.tsStart - b.tsStart)
  const byId = new Map<string, SubagentTreeGroup>()
  const groups: SubagentTreeGroup[] = parents.map((parent) => {
    const g: SubagentTreeGroup = { parent, children: [] }
    byId.set(parent.toolCallId, g)
    return g
  })
  const orphans: DesktopActivityItem[] = []
  for (const child of [...childTools].sort((a, b) => a.tsStart - b.tsStart)) {
    const owner = child.parentToolCallId ? byId.get(child.parentToolCallId) : undefined
    if (owner) owner.children.push(child)
    else orphans.push(child)
  }
  if (orphans.length > 0) groups.push({ parent: null, children: orphans })
  return groups
}

export interface TurnFooterSummary {
  durationMs?: number
  editedFileCount: number
  liveLabel: string
}

/** Ringkasan footer turn tunggal: durasi total, berkas diubah, dan label aksi live. */
export function summarizeTurnFooter(turn: DesktopTurnView, lang: DesktopLang): TurnFooterSummary {
  const isEn = lang === "en"
  const durationMs =
    turn.durationMs ?? (turn.endedAt !== undefined ? Math.max(0, turn.endedAt - turn.startedAt) : undefined)

  const files = new Set<string>()
  for (const a of [...turn.activities, ...turn.childActivities]) {
    if (compactDesktopCategory(a.name) !== "edit" || a.name === "todo_write") continue
    if (a.status === "failed" || a.status === "denied" || a.status === "cancelled") continue
    const paths = a.receiptPaths.filter((p) => p.trim().length > 0)
    if (paths.length > 0) for (const p of paths) files.add(p.replace(/\\/g, "/"))
    else if (a.target?.trim()) files.add(a.target.trim().replace(/\\/g, "/"))
  }

  let liveLabel = isEn ? "Working…" : "Memproses…"
  const running = [...turn.activities, ...turn.childActivities]
    .filter((a) => a.status === "running")
    .sort((a, b) => b.tsStart - a.tsStart)
  // Anak (tool subagent) lebih spesifik daripada induk delegate_task yang juga running.
  const pick = running.find((a) => a.parentToolCallId) ?? running[0]
  if (pick) {
    const target = (pick.target ?? "").replace(/\s+/g, " ").trim().slice(0, 48)
    liveLabel = `${isEn ? "Running" : "Menjalankan"} ${pick.name}${target ? ` · ${target}` : ""}`
  } else {
    const last = turn.segments[turn.segments.length - 1]
    if (last?.kind === "thinking") liveLabel = isEn ? "Thinking…" : "Berpikir…"
    else if (last?.kind === "text") liveLabel = isEn ? "Writing response…" : "Menulis jawaban…"
  }

  return {
    ...(durationMs !== undefined ? { durationMs } : {}),
    editedFileCount: files.size,
    liveLabel,
  }
}

/** Format durasi tool: tampilkan milidetik untuk aksi cepat (<1 dtk) agar tidak berderet `0s`. */
export function formatToolDuration(ms: number): string {
  const safe = Math.max(0, ms)
  if (safe < 1_000) return `${Math.max(1, Math.round(safe))}ms`
  return formatElapsed(safe)
}

/** Format durasi total turn untuk footer: `<1s` bila di bawah 1 detik agar tidak tampil `0s`. */
export function formatTurnDuration(ms: number): string {
  const safe = Math.max(0, ms)
  if (safe < 1_000) return "<1s"
  return formatElapsed(safe)
}

/** Normalisasi label versi aplikasi Desktop (mis. `0.70.4` -> `v0.70.4`) untuk tab Umum di Pengaturan. */
export function formatDesktopAppVersion(version?: string | null): string {
  const trimmed = (version ?? "").trim()
  if (!trimmed) return "—"
  return /^v/i.test(trimmed) ? `v${trimmed.slice(1)}` : `v${trimmed}`
}

/**
 * Turunkan ID provider otomatis dari Base URL.
 * Memakai nama situs ringkas untuk domain publik, dan fallback aman (`host`/`host-port`)
 * untuk alamat lokal seperti `http://localhost:11434/v1` atau IP agar form cukup meminta Base URL + API key.
 */
export function deriveProviderIdFromBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim()
  if (!trimmed) return ""
  const site = extractProviderSiteName(trimmed)
  if (site) return site
  try {
    const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`
    const parsed = new URL(withScheme)
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "")
    if (!host) return ""
    const rawId = parsed.port ? `${host}-${parsed.port}` : host
    return rawId
      .replace(/[^a-z0-9-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 64)
  } catch {
    return ""
  }
}

/**
 * Hitung koordinat popup context menu agar selalu berada di dalam viewport
 * dan membalik arah bila ruang di kanan atau bawah tidak cukup.
 */
export function clampContextMenuPosition(
  clientX: number,
  clientY: number,
  menuWidth: number,
  menuHeight: number,
  viewportWidth: number,
  viewportHeight: number,
  margin = 8,
): { left: number; top: number } {
  const safeW = Math.max(0, viewportWidth)
  const safeH = Math.max(0, viewportHeight)
  const maxLeft = Math.max(margin, safeW - menuWidth - margin)
  const maxTop = Math.max(margin, safeH - menuHeight - margin)
  const preferredLeft = clientX + menuWidth + margin > safeW ? clientX - menuWidth : clientX
  const preferredTop = clientY + menuHeight + margin > safeH ? clientY - menuHeight : clientY
  return {
    left: Math.min(maxLeft, Math.max(margin, Math.round(preferredLeft))),
    top: Math.min(maxTop, Math.max(margin, Math.round(preferredTop))),
  }
}

export type DesktopStatusNoticeTone = "info" | "warn" | "error"

export interface DesktopStatusNotice {
  id: number
  msg: string
  tone: DesktopStatusNoticeTone
}

export type RunningBannerView =
  | { kind: "hidden" }
  | { kind: "notice"; id: number; msg: string; tone: DesktopStatusNoticeTone }
  | { kind: "running"; label: string; startedAt: number }

/**
 * Resolusi satu slot tunggal `#running-banner`:
 * notifikasi/peringatan status sekilas menggantikan sementara status running,
 * lalu otomatis kembali ke status running + timer aktif begitu TTL habis.
 */
export function resolveRunningBannerView(input: {
  notice: DesktopStatusNotice | null
  running: boolean
  runningLabel: string
  startedAt: number
}): RunningBannerView {
  if (input.notice && input.notice.msg.trim().length > 0) {
    return {
      kind: "notice",
      id: input.notice.id,
      msg: input.notice.msg,
      tone: input.notice.tone,
    }
  }
  if (input.running) {
    return {
      kind: "running",
      label: input.runningLabel,
      startedAt: input.startedAt,
    }
  }
  return { kind: "hidden" }
}
