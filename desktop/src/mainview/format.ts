// Utilitas pemformatan tampilan Desktop yang murni (mudah diuji unit tanpa DOM):
// - Ekstraksi nama website ringkas untuk provider (mis. `providerkita.com` -> `providerkita`).
// - Pemformatan label model + provider di footer/dropdown/Settings.
// - Perhitungan prioritas elemen footer satu baris saat jendela menyempit.
import { resolveSessionDisplayName } from "../../../src/session/title.ts"
import { formatUsd } from "../../../src/ui/render/money.ts"
import type { DesktopLang, DesktopLiveSummary } from "../shared/rpc.ts"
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

/**
 * Urutan item footer yang disembunyikan satu per satu saat lebar jendela
 * menyusut. Hanya item teks footer yang boleh hilang — `.composer-actions`
 * (tombol +/➤) tidak pernah masuk daftar ini karena harus selalu bisa diklik.
 * Urutannya: label model (paling panjang) → konteks → mode kerja (paling penting,
 * karena itu indikator mode yang sedang aktif).
 */
export const FOOTER_HIDE_ORDER = ["f-model", "f-context", "f-workmode"] as const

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

/**
 * Sesi dianggap live HANYA bila ada turn/run aktif yang terkonfirmasi:
 * - hosted daemon dengan `runStatus === "RUNNING"` (bukan sekadar daemon hidup/mounted);
 * - pemilik CLI yang prosesnya hidup dan sedang menjalankan run;
 * - sesi aktif yang status turn live-nya RUNNING (atau watch CLI aktif).
 * Aktivitas daemon tanpa turn (daemon idle, background job, sisa lease) tidak dihitung.
 */
export function sessionHasActiveTurn(input: {
  isCurrent: boolean
  currentRunning: boolean
  watchRunning?: boolean
  hosted?: boolean
  hostedRunStatus?: string | null
  owner?: { alive?: boolean; running?: boolean; source?: "daemon" | "cli" } | null
}): boolean {
  if (input.isCurrent) return input.currentRunning || input.watchRunning === true
  if (input.hosted === true && input.hostedRunStatus === "RUNNING") return true
  const owner = input.owner
  // Sumber `daemon` hanya sah bila ada hosted RUNNING di atas; jangan percaya
  // activeOwner daemon tanpa sesi hosted (itu daemon hidup tanpa turn).
  return Boolean(owner?.alive && owner.source === "cli" && owner.running)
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
  // Rumus tunggal dengan host (`src/session/title.ts`): sidebar, tray, CLI, dan
  // system prompt model selalu menampilkan nama yang SAMA. Default label netral
  // tetap milik UI karena hanya UI yang tahu bahasanya.
  const name = resolveSessionDisplayName({
    title: input.title,
    preview: input.preview,
    fallbackPrompt: input.fallbackPrompt,
  })
  return name || (input.lang === "en" ? "New session" : "Sesi baru")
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

/** Rapikan satu kata: kapital di awal, kecuali akronim kapital pendek (≤3). */
function properProjectWord(word: string): string {
  const hasLower = /\p{Ll}/u.test(word)
  if (!hasLower && /\p{Lu}/u.test(word)) {
    if (word.length <= 3) return word
    return word.charAt(0) + word.slice(1).toLowerCase()
  }
  return word.charAt(0).toUpperCase() + word.slice(1)
}

/**
 * Nama proyek yang enak dibaca dari path workspace — folder adalah identitas,
 * bukan nama variabel: `minicode-core` → `Minicode Core`, `myApp` → `MyApp`,
 * `OPENAI_API` → `OpenAI API`, `desktop` → `Desktop`. Segmen dipisah pada
 * spasi/titik/garis bawah/strip; akronim kapital ≤3 huruf dibiarkan utuh
 * supaya "UI"/"API" tidak jadi "Ui"/"Api".
 */
export function projectDisplayName(path: string): string {
  const normalized = path.trim().replace(/\\/g, "/").replace(/\/+$/, "")
  const segment = normalized.split("/").filter(Boolean).pop() ?? ""
  // Akar drive ("D:") bukan nama proyek: biarkan pemanggil yang memberi fallback.
  if (/^[a-zA-Z]:$/.test(segment)) return ""
  const words = segment.split(/[\s._-]+/).filter(Boolean)
  if (words.length === 0) return ""
  return words.map(properProjectWord).join(" ")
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
      return {
        ...item,
        projectPath: normalized,
        projectLabel: projectDisplayName(normalized) || (isEn ? "Other workspace" : "Workspace lain"),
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
      group = {
        key,
        // Nama tampil dirapikan dari path; folder proyek bukan nama variabel.
        label: projectDisplayName(normalized) || (isEn ? "Other workspace" : "Workspace lain"),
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
    if (parts.length > 1) group.label = group.label + " · " + projectDisplayName(parts.slice(0, -1).join("/"))
  }

  return result.sort((a, b) => {
    // Proyek bersesi tampil lebih dulu (recency), proyek kosong (baru/aktif)
    // menyusul sesuai urutan insert knownWorkspaces — tidak merebut posisi atas
    // hanya karena menjadi proyek aktif.
    const aHas = a.items.length > 0 ? 1 : 0
    const bHas = b.items.length > 0 ? 1 : 0
    if (aHas !== bHas) return bHas - aHas
    if (aHas === 0) return 0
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

// ── Kerja nyata, section Live, order proyek, dan ringkasan status ───────────
// Bagian ini dipulihkan ulang dari kontrak pemakaian (index.ts) + test desktop.

export interface RealWorkHostedSession {
  sid: string
  hosted?: boolean
  runStatus?: string | null
  backgroundJobs?: number
  schedulerActive?: boolean
  cwd?: string
  title?: string
}

export interface RealWorkCount {
  current: number
  background: number
  backgroundSessions: number
  total: number
}

/** Satu sumber kebenaran indikator kerja: turn aktif + sesi latar (bukan heartbeat). */
export function countRealWork(input: {
  curSid: string
  currentRunning: boolean
  hosted: readonly RealWorkHostedSession[]
  externalRunning?: readonly string[]
}): RealWorkCount {
  let background = 0
  let backgroundSessions = 0
  const seen = new Set<string>()
  for (const h of input.hosted) {
    if (h.hosted === false) continue
    if (!h.sid || h.sid === input.curSid || seen.has(h.sid)) continue
    const units =
      (h.runStatus === "RUNNING" ? 1 : 0) +
      ((h.backgroundJobs ?? 0) > 0 ? 1 : 0) +
      (h.schedulerActive === true ? 1 : 0)
    if (units > 0) {
      // Tandai sudah dihitung HANYA bila sesi ini benar-benar bekerja: sesi
      // hosted yang idle tidak boleh menelan sid yang sama di externalRunning
      // (audit 2026-12-14 H4).
      seen.add(h.sid)
      background += units
      backgroundSessions++
    }
  }
  for (const sid of input.externalRunning ?? []) {
    if (!sid || sid === input.curSid || seen.has(sid)) continue
    seen.add(sid)
    background++
    backgroundSessions++
  }
  const current = input.currentRunning ? 1 : 0
  return { current, background, backgroundSessions, total: current + background }
}

/**
 * Guard hotkey dialog runtime (audit 2026-12-14 H1): ketikan pengguna di kontrol
 * teks tidak boleh dibaca sebagai keputusan izin. Fokus di dalam dialog
 * runtime dikecualikan karena di sanalah hotkey memang berlaku.
 *
 * Dipisah sebagai predikat murni supaya bisa diuji tanpa DOM.
 */
export interface RuntimeHotkeyFocus {
  tag: string
  isContentEditable: boolean
  insideRuntimeDialog: boolean
}

export function shouldIgnoreRuntimeHotkey(focus: RuntimeHotkeyFocus): boolean {
  if (focus.insideRuntimeDialog) return false
  const tag = focus.tag.toUpperCase()
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || focus.isContentEditable
}

/**
 * Quick-pick angka (1–9) untuk dialog Ask User: aktif hanya bila fokus tidak
 * berada di textarea jawaban kustom, kecuali Alt ditekan. Tanpa ini jawaban
 * kustom yang diawali angka ("2 jam lagi") langsung terkirim sebagai opsi.
 * Predikat murni agar bisa diuji tanpa DOM.
 */
export interface AskQuickPickKey {
  key: string
  altKey: boolean
  focusOnAskInput: boolean
}

export function isAskQuickPickKey(input: AskQuickPickKey): boolean {
  if (input.key.length !== 1 || input.key < "1" || input.key > "9") return false
  return input.altKey || !input.focusOnAskInput
}

export interface ProviderDraftLike {
  baseUrl: string
  apiKey: string
}

/** Form provider "kotor": baseUrl/apiKey berubah dari nilai baseline (baru maupun edit). */
export function isProviderDraftDirty(
  baseline: ProviderDraftLike,
  draft: ProviderDraftLike,
): boolean {
  return draft.baseUrl !== baseline.baseUrl || draft.apiKey !== baseline.apiKey
}

/** Maksimum model yang ditampilkan di daftar "terakhir dipakai" pada tab Models. */
export const MAX_RECENT_MODELS = 5

/** Dorong model ke urutan teratas daftar terakhir-dipakai (dedupe, cap 5). */
export function pushRecentModel(
  list: readonly string[],
  model: string,
  max = MAX_RECENT_MODELS,
): string[] {
  const m = model.trim()
  const clean = list.map((x) => x.trim()).filter(Boolean)
  if (!m) return clean.slice(0, max)
  return [m, ...clean.filter((x) => x !== m)].slice(0, max)
}

/** Parse daftar model terakhir-dipakai dari JSON localStorage; rusak = []. */
export function parseRecentModels(raw: string | null): string[] {
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    const out: string[] = []
    for (const item of parsed) {
      if (typeof item !== "string") continue
      const m = item.trim()
      if (!m || out.includes(m)) continue
      out.push(m)
      if (out.length >= MAX_RECENT_MODELS) break
    }
    return out
  } catch {
    return []
  }
}

/**
 * Teks status pembaruan untuk baris "Versi aplikasi" (audit V1–V4).
 *
 * Empat fakta berbeda tidak boleh tampil sama: sudah terbaru, ada pembaruan,
 * gagal memeriksa, dan paket ditolak pin keamanan. `tone` dipakai UI untuk
 * warna teks (bukan satu-satunya kanal: teksnya juga berbeda).
 */
export interface UpdateStatusLike {
  state: "checking" | "available" | "updating" | "none" | "error"
  version?: string
  phase?: "checking" | "downloading" | "installing"
  lastCheckedAt?: number
  lastCheckError?: string
  trustRejected?: boolean
  lastFailure?: { phase?: string; message?: string }
  progress?: number
  bytesDownloaded?: number
  totalBytes?: number
}

export type UpdateStatusTone = "muted" | "ok" | "warn" | "err"

export type UpdateInstallMode = "hidden" | "install" | "choice" | "pending"

/**
 * Aksi pemasangan di baris versi (keputusan pemilik 2026-12-14 K1):
 * - tidak ada turn berjalan → "install" (langsung, tanpa dialog);
 * - ada turn berjalan → "install" dulu, lalu "choice" (Restart sekarang / Nanti);
 * - "Nanti" sudah dipilih → "pending" (dipasang otomatis saat turn selesai).
 */
export function resolveUpdateInstallMode(input: {
  state: UpdateStatusLike["state"]
  running: boolean
  pendingAfterIdle: boolean
  choiceOpen: boolean
}): UpdateInstallMode {
  if (input.pendingAfterIdle) {
    return input.state === "available" || input.state === "updating" ? "pending" : "hidden"
  }
  if (input.state !== "available") return "hidden"
  if (input.running && input.choiceOpen) return "choice"
  return "install"
}

export interface UpdateStatusDescription {
  /** Baris kedua di bawah versi terpasang. */
  meta: string
  tone: UpdateStatusTone
  /** true = UI boleh menawarkan "Periksa sekarang". */
  canCheck: boolean
}

function formatCheckedAt(ts: number | undefined, isEn: boolean): string {
  if (typeof ts !== "number" || !Number.isFinite(ts) || ts <= 0) return ""
  const time = new Date(ts).toLocaleTimeString(isEn ? "en-US" : "id-ID", {
    hour: "2-digit",
    minute: "2-digit",
  })
  return isEn ? ` · checked ${time}` : ` · dicek ${time}`
}

/** Ukuran paket untuk label update; cukup MB, tanpa presisi byte. */
function formatUpdateMegabytes(bytes: number): string {
  const mb = bytes / (1024 * 1024)
  return `${mb >= 100 ? Math.round(mb) : Math.round(mb * 10) / 10} MB`
}

export function describeUpdateStatus(
  status: UpdateStatusLike,
  isEn: boolean,
): UpdateStatusDescription {
  const checked = formatCheckedAt(status.lastCheckedAt, isEn)
  const failure = status.lastFailure
    ? [status.lastFailure.phase, status.lastFailure.message].filter(Boolean).join(": ")
    : ""
  if (status.state === "error") {
    const reason = status.lastCheckError ?? failure
    if (status.trustRejected) {
      return {
        meta: `${isEn ? "Update rejected: security pin mismatch" : "Pembaruan ditolak: pin keamanan tidak cocok"}${reason ? ` — ${reason}` : ""}${checked}`,
        tone: "err",
        canCheck: true,
      }
    }
    return {
      meta: `${isEn ? "Could not check for updates" : "Gagal memeriksa pembaruan"}${reason ? ` — ${reason}` : ""}${checked}`,
      tone: "err",
      canCheck: true,
    }
  }
  if (status.state === "available") {
    const next = status.version ? ` v${status.version.replace(/^v/i, "")}` : ""
    const rejected = status.trustRejected ? (isEn ? " (pin rejected)" : " (pin ditolak)") : ""
    return {
      meta: `${isEn ? `Update${next} available` : `Pembaruan${next} tersedia`}${rejected}${status.lastCheckError ? ` — ${status.lastCheckError}` : ""}${checked}`,
      tone: status.trustRejected || status.lastCheckError ? "err" : "warn",
      canCheck: false,
    }
  }
  if (status.state === "updating") {
    const phase =
      status.phase === "installing"
        ? isEn ? "installing" : "memasang"
        : status.phase === "downloading"
          ? isEn ? "downloading" : "mengunduh"
          : isEn ? "checking" : "memeriksa"
    // Progres terukur dari updater (progress/bytes) → tampilkan angka. Fase pasang
    // tidak punya angka, jadi cukup label fase: jangan berpura-pura mengukur.
    // Number.isFinite wajib: progres dari sidecar/bridge bisa NaN (mis. total 0),
    // dan tanpa guard label menampilkan "NaN%" serta aria-valuenow="NaN".
    const pct =
      typeof status.progress === "number" && Number.isFinite(status.progress)
        ? Math.round(Math.min(1, Math.max(0, status.progress)) * 100)
        : null
    const size =
      typeof status.bytesDownloaded === "number" &&
      Number.isFinite(status.bytesDownloaded) &&
      typeof status.totalBytes === "number" &&
      Number.isFinite(status.totalBytes) &&
      status.totalBytes > 0
        ? ` · ${formatUpdateMegabytes(status.bytesDownloaded)}/${formatUpdateMegabytes(status.totalBytes)}`
        : ""
    const detail = pct === null ? "" : ` · ${pct}%${size}`
    return {
      meta: `${isEn ? "Updating" : "Memperbarui"}${status.version ? ` v${status.version.replace(/^v/i, "")}` : ""} · ${phase}${detail}`,
      tone: "warn",
      canCheck: false,
    }
  }
  if (status.state === "none") {
    return {
      meta: `${isEn ? "Up to date" : "Sudah versi terbaru"}${checked}`,
      tone: "ok",
      canCheck: true,
    }
  }
  const stale = failure ? ` — ${failure}` : ""
  return {
    meta: `${isEn ? "Checking for updates…" : "Memeriksa pembaruan…"}${checked}${stale}`,
    tone: "muted",
    canCheck: false,
  }
}

export type BackgroundWorkKind = "turn" | "job" | "scheduler"

export interface BackgroundWorkItem {
  sid: string
  title: string
  cwd: string
  projectLabel: string
  cliOwned: boolean
  kinds: BackgroundWorkKind[]
}

export interface BackgroundWorkStoredSession {
  sid: string
  cwd?: string
  title?: string
  preview?: string
  activeOwner?: { alive?: boolean; running?: boolean; source?: "daemon" | "cli" } | null
}

/** Daftar kerja latar untuk popover chip footer (sesi aktif & idle dilewati). */
export function deriveBackgroundWorkItems(input: {
  curSid: string
  currentCwd?: string
  lang?: DesktopLang
  hosted: readonly RealWorkHostedSession[]
  stored: readonly BackgroundWorkStoredSession[]
}): BackgroundWorkItem[] {
  const isEn = input.lang === "en"
  const items: BackgroundWorkItem[] = []
  const seen = new Set<string>([input.curSid])
  for (const h of input.hosted) {
    if (h.hosted === false) continue
    if (!h.sid || seen.has(h.sid)) continue
    const kinds: BackgroundWorkKind[] = []
    if (h.runStatus === "RUNNING") kinds.push("turn")
    if ((h.backgroundJobs ?? 0) > 0) kinds.push("job")
    if (h.schedulerActive === true) kinds.push("scheduler")
    if (kinds.length === 0) continue
    seen.add(h.sid)
    const stored = input.stored.find((s) => s.sid === h.sid)
    items.push({
      sid: h.sid,
      title: resolveSidebarSessionTitle({
        ...(stored?.title ? { title: stored.title } : {}),
        ...(stored?.preview ? { preview: stored.preview } : {}),
        lang: input.lang,
      }) || (isEn ? "Background session" : "Sesi latar"),
      cwd: h.cwd ?? stored?.cwd ?? "",
      projectLabel: liveSidebarProjectLabel(h.cwd ?? stored?.cwd ?? "", input.currentCwd),
      cliOwned: false,
      kinds,
    })
  }
  for (const s of input.stored) {
    if (!s.sid || seen.has(s.sid)) continue
    const owner = s.activeOwner
    if (!owner?.alive || !owner.running) continue
    seen.add(s.sid)
    items.push({
      sid: s.sid,
      title: resolveSidebarSessionTitle({
        ...(s.title ? { title: s.title } : {}),
        ...(s.preview ? { preview: s.preview } : {}),
        lang: input.lang,
      }) || (isEn ? "Background session" : "Sesi latar"),
      cwd: s.cwd ?? "",
      projectLabel: liveSidebarProjectLabel(s.cwd, input.currentCwd),
      cliOwned: owner.source === "cli",
      kinds: ["turn"],
    })
  }
  return items
}

export interface LiveSidebarItem {
  sid: string
  title: string
  cwd: string
  projectLabel: string
  isCurrent: boolean
  cliOwned: boolean
}

const normalizePathForCompare = (p: string): string =>
  p.trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase()

/** Label proyek di baris Live hanya saat run berasal dari proyek lain. */
export function liveSidebarProjectLabel(cwd: string | undefined, currentCwd?: string): string {
  const path = (cwd ?? "").trim()
  const cur = (currentCwd ?? "").trim()
  if (!path || !cur) return ""
  if (normalizePathForCompare(path) === normalizePathForCompare(cur)) return ""
  return projectDisplayName(path)
}

/** Derivasikan sesi yang berjalan untuk section Live (sesi aktif default dikecualikan). */
export function deriveLiveSidebarItems(
  items: readonly SidebarSessionInput[],
  opts: {
    curSid: string
    currentCwd?: string
    lang?: DesktopLang
    includeCurrent?: boolean
    liveFallbackPrompt?: string
  },
): LiveSidebarItem[] {
  const rows = items
    .filter(
      (s) =>
        s.running === true &&
        !s.archived &&
        (opts.includeCurrent === true || s.sid !== opts.curSid),
    )
    .slice()
    .sort((a, b) => {
      const ac = a.sid === opts.curSid ? 0 : 1
      const bc = b.sid === opts.curSid ? 0 : 1
      if (ac !== bc) return ac - bc
      return b.updatedAt - a.updatedAt
    })
  return rows.map((s) => ({
    sid: s.sid,
    title: resolveSidebarSessionTitle({
      ...(s.title ? { title: s.title } : {}),
      ...(s.preview ? { preview: s.preview } : {}),
      ...(s.sid === opts.curSid && opts.liveFallbackPrompt
        ? { fallbackPrompt: opts.liveFallbackPrompt }
        : {}),
      lang: opts.lang,
    }),
    cwd: s.cwd ?? "",
    projectLabel: liveSidebarProjectLabel(s.cwd, opts.currentCwd),
    isCurrent: s.sid === opts.curSid,
    cliOwned: s.ownerSource === "cli",
  }))
}

/** Urutan proyek persisten: proyek baru di atas, proyek lama tidak berpindah. */
export function reconcileProjectOrder(
  inputKeys: readonly string[],
  prevKeys: readonly string[] | null,
): { keys: string[]; added: string[] } {
  const input = [...new Set(inputKeys.filter((k) => k.length > 0))]
  if (!prevKeys) return { keys: input, added: [] }
  const inputSet = new Set(input)
  const prevSet = new Set(prevKeys)
  const added = input.filter((k) => !prevSet.has(k))
  const kept = prevKeys.filter((k) => inputSet.has(k))
  return { keys: [...added, ...kept], added }
}

/** Urutkan grup sesuai daftar kunci; kunci tak dikenal ditempel di bawah. */
export function orderSidebarGroupsByKeys<T extends { key: string }>(
  groups: readonly T[],
  keys: readonly string[],
): T[] {
  const byKey = new Map(groups.map((g) => [g.key, g]))
  const out: T[] = []
  for (const key of keys) {
    const g = byKey.get(key)
    if (!g) continue
    out.push(g)
    byKey.delete(key)
  }
  for (const g of groups) if (byKey.has(g.key)) out.push(g)
  return out
}

/** Pindahkan satu kunci dengan clamp indeks (drag folder). */
export function moveKeyInOrder(keys: readonly string[], from: number, to: number): string[] {
  const out = [...keys]
  if (out.length === 0) return out
  const f = Math.max(0, Math.min(out.length - 1, Math.trunc(from)))
  const t = Math.max(0, Math.min(out.length - 1, Math.trunc(to)))
  const [item] = out.splice(f, 1)
  if (item === undefined) return out
  out.splice(t, 0, item)
  return out
}

/** Kunci urutan proyek dari path workspace (Windows case-insensitive). */
export function normalizeProjectOrderKey(path: string): string {
  const trimmed = path.trim().replace(/\\/g, "/").replace(/\/+$/, "")
  if (!trimmed) return ""
  return /^[a-z]:/i.test(trimmed) || process.platform === "win32" ? trimmed.toLowerCase() : trimmed
}

export interface SidebarOrderState {
  currentKey: string | null
  groups: Array<{ key: string; items: Array<{ sid: string; pinned: boolean }> }>
}

function sidebarOrderStructureEqual(
  prev: SidebarOrderState,
  groups: readonly SidebarSessionGroup[],
): boolean {
  if (prev.groups.length !== groups.length) return false
  const prevByKey = new Map(prev.groups.map((g) => [g.key, g]))
  return groups.every((g) => {
    const p = prevByKey.get(g.key)
    if (!p || p.items.length !== g.items.length) return false
    const pins = new Map(p.items.map((i) => [i.sid, i.pinned]))
    return g.items.every((i) => pins.get(i.sid) === Boolean(i.pinned))
  })
}

/**
 * Bekukan urutan item di dalam grup; grup sendiri mengikuti urutan input
 * (order proyek persisten/drag). Re-beku hanya saat struktur/pin/current berubah,
 * sehingga polling & toggle running tidak membuat baris naik-turun.
 */
export function stabilizeSidebarOrder(
  groups: readonly SidebarSessionGroup[],
  prev: SidebarOrderState | null,
): { groups: SidebarSessionGroup[]; state: SidebarOrderState } {
  const currentKey = groups.find((g) => g.current)?.key ?? null
  const nextState: SidebarOrderState = {
    currentKey,
    groups: groups.map((g) => ({
      key: g.key,
      items: g.items.map((i) => ({ sid: i.sid, pinned: Boolean(i.pinned) })),
    })),
  }
  if (!prev || prev.currentKey !== currentKey || !sidebarOrderStructureEqual(prev, groups)) {
    return { groups: [...groups], state: nextState }
  }
  const orderByKey = new Map(prev.groups.map((g) => [g.key, g.items.map((i) => i.sid)]))
  const ordered = groups.map((g) => {
    const order = orderByKey.get(g.key)
    if (!order) return g
    const bySid = new Map(g.items.map((i) => [i.sid, i]))
    const items = order.flatMap((sid) => {
      const it = bySid.get(sid)
      return it ? [it] : []
    })
    return { ...g, items }
  })
  return { groups: ordered, state: nextState }
}

export interface StatusUsageMetric {
  text: string
}

export interface StatusUsageView {
  unknown: boolean
  contextPct: number | null
  contextLevel: "ok" | "warn" | "err"
  contextLine: string
  input: StatusUsageMetric
  output: StatusUsageMetric
  total: StatusUsageMetric
  cost: StatusUsageMetric
  cacheRead: StatusUsageMetric
  cacheWrite: StatusUsageMetric
  cacheVisible: boolean
}


/**
 * Angka ribuan di halaman Status memakai pengelompokan penuh sesuai bahasa UI
 * (bukan `83k`/`1.0M`): footer dan teks diagnostik sudah menulis `83.343`, dan
 * satu layar tidak boleh memakai dua gaya angka untuk nilai yang sama.
 */
function formatUsageCount(n: number | null | undefined, lang: DesktopLang): string {
  if (typeof n !== "number" || !Number.isFinite(n) || n < 0) return "—"
  return Math.trunc(n).toLocaleString(lang === "en" ? "en-US" : "id-ID")
}

/**
 * Biaya memakai formatter bersama CLI (`formatUsd`): di bawah $1 tampil 4 desimal,
 * karena biaya per-run memang sekecil itu dan `toFixed(2)` akan menampilkannya
 * sebagai `$0.00`.
 */
function formatUsageCost(n: number | null | undefined): string {
  if (typeof n !== "number" || !Number.isFinite(n) || n < 0) return "—"
  return formatUsd(n)
}
export function resolveStatusUsage(input: {
  live: DesktopLiveSummary | null
  kernelKnown: boolean
  lang?: DesktopLang
}): StatusUsageView {
  const isEn = input.lang === "en"
  const lang: DesktopLang = input.lang === "en" ? "en" : "id"
  const live = input.live
  const unknown = !input.kernelKnown || !live
  if (unknown) {
    const dash = { text: "—" }
    return {
      unknown: true,
      contextPct: null,
      contextLevel: "ok",
      contextLine: isEn ? "Context unknown" : "Konteks tidak diketahui",
      input: dash,
      output: dash,
      total: dash,
      cost: dash,
      cacheRead: dash,
      cacheWrite: dash,
      cacheVisible: false,
    }
  }
  const used = typeof live.contextTokens === "number" ? live.contextTokens : null
  const windowSize = typeof live.contextWindow === "number" ? live.contextWindow : 0
  const pct = used !== null && windowSize > 0 ? Math.round((used / windowSize) * 100) : null
  const level: StatusUsageView["contextLevel"] =
    pct === null ? "ok" : pct >= 90 ? "err" : pct >= 70 ? "warn" : "ok"
  const cacheReadTokens = live.usage?.cacheReadTokens ?? 0
  const cacheWriteTokens = live.usage?.cacheWriteTokens ?? 0
  return {
    unknown: false,
    contextPct: pct,
    contextLevel: level,
    contextLine:
      pct === null
        ? isEn
          ? "Context size unknown"
          : "Ukuran konteks tidak diketahui"
        : `${formatUsageCount(used, lang)} / ${formatUsageCount(windowSize, lang)} ${isEn ? "tokens" : "token"} (${pct}%)`,
    input: { text: formatUsageCount(live.usage?.inputTokens, lang) },
    output: { text: formatUsageCount(live.usage?.outputTokens, lang) },
    total: { text: formatUsageCount(live.usage?.totalTokens, lang) },
    cost: { text: formatUsageCost(live.usage?.cost) },
    cacheRead: { text: formatUsageCount(cacheReadTokens, lang) },
    cacheWrite: { text: formatUsageCount(cacheWriteTokens, lang) },
    cacheVisible: cacheReadTokens > 0 || cacheWriteTokens > 0,
  }
}

export interface ApprovalDisplay {
  title: string
  subject: string
  detail: string
  tier: string | null
}

function parseApprovalJson(text: string): Record<string, unknown> | null {
  if (!text.trim().startsWith("{")) return null
  try {
    const parsed: unknown = JSON.parse(text)
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

function approvalStringField(obj: Record<string, unknown> | null, ...keys: string[]): string {
  for (const key of keys) {
    const value = obj?.[key]
    if (typeof value === "string" && value.trim()) return value.trim()
  }
  return ""
}

function approvalShortLine(text: string, max = 96): string {
  const line = text.split("\n")[0]?.trim() ?? ""
  return line.length > max ? `${line.slice(0, Math.max(0, max - 1))}…` : line
}

function approvalUrlHost(rawUrl: string): string {
  try {
    return new URL(rawUrl).host
  } catch {
    // Bukan URL absolut: tampilkan apa adanya (sudah di-scrub), jangan mengarang host.
    return rawUrl.trim()
  }
}

/**
 * Ringkasan approval yang manusiawi. Input = ringkasan broker `[TIER] body`
 * (sudah di-scrub policy); fungsi ini hanya menata tampilan.
 */
export function describeApproval(
  tool: string,
  summary: string,
  lang?: DesktopLang,
): ApprovalDisplay {
  const isEn = lang === "en"
  const tierMatch = summary.match(/^\[([A-Z_]+)\]\s*([\s\S]*)$/)
  const tier = tierMatch?.[1] ?? null
  const body = (tierMatch ? (tierMatch[2] ?? "") : summary).trim()
  const obj = parseApprovalJson(body)

  if (tool === "web_fetch") {
    const url = approvalStringField(obj, "url") || body.match(/https?:\/\/[^\s"']+/)?.[0] || ""
    const host = url ? approvalUrlHost(url) : ""
    return {
      title: host
        ? isEn
          ? `Allow web access to ${host}?`
          : `Izinkan akses web ke ${host}?`
        : isEn
          ? "Allow web access?"
          : "Izinkan akses web?",
      subject: url ? `web_fetch · GET ${url}` : "web_fetch",
      detail: body,
      tier,
    }
  }
  if (tool === "web_search") {
    const query = approvalStringField(obj, "query", "q")
    return {
      title: isEn ? "Allow a web search?" : "Izinkan pencarian web?",
      subject: query ? `web_search · “${approvalShortLine(query, 80)}”` : "web_search",
      detail: body,
      tier,
    }
  }
  if (tool === "bash") {
    const command = approvalShortLine(body.replace(/^\$\s*/, ""), 96)
    return {
      title: isEn ? "Run this command?" : "Jalankan perintah ini?",
      subject: command ? `bash · ${command}` : "bash",
      detail: body,
      tier,
    }
  }
  if (tool === "edit" || tool === "write_file" || tool === "multi_edit" || tool === "apply_patch") {
    const path = approvalStringField(obj, "path", "file_path")
    const base = path ? (path.split(/[\\/]/).pop() ?? path) : ""
    return {
      title: base
        ? isEn
          ? `Apply changes to ${base}?`
          : `Terapkan perubahan ke ${base}?`
        : isEn
          ? "Apply these changes?"
          : "Terapkan perubahan ini?",
      subject: base ? `${tool} · ${base}` : tool,
      detail: body,
      tier,
    }
  }
  const fallback = approvalShortLine(body)
  return {
    title: isEn ? `Allow ${tool}?` : `Izinkan ${tool}?`,
    subject: fallback ? `${tool} · ${fallback}` : tool,
    detail: body,
    tier,
  }
}

/**
 * Keputusan mengikuti dasar transkrip saat snapshot sesi diterapkan.
 * Pin hanya untuk sesi baru, transkrip kosong, atau saat user memang sudah di
 * dasar — poll berkala tidak boleh menarik user yang sedang membaca riwayat.
 */
export function shouldPinTranscriptBottom(input: {
  prevSid: string | undefined
  nextSid: string
  hasTurns: boolean
  wasNearBottom: boolean
}): boolean {
  if (!input.prevSid || input.prevSid !== input.nextSid) return true
  if (!input.hasTurns) return true
  return input.wasNearBottom
}
