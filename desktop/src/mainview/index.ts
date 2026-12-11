// Controller Webview minimalis ala CLI dengan Settings terpusat, navigasi
// keyboard identik CLI (`Enter`, `Tab`, `Shift+Tab`, `↑/↓`, `Ctrl+R`, `Esc`,
// `PgUp/PgDn`, `Ctrl+,`), serta dukungan klik/scroll mouse penuh.

import { Electroview } from "electrobun/view"
import {
  formatFriendlyError,
  formatRetryBanner,
  redactErrorSecrets,
  sanitizeSingleLine,
} from "../shared/errors.ts"
import { validateAttachmentSizes } from "../shared/attachments.ts"
import type {
  DesktopApprovalDto,
  DesktopAttachmentSelectionDto,
  DesktopAskDto,
  DesktopRecentWorkspaceDto,
  DesktopSessionListDto,
  DesktopSessionStateDto,
  DesktopUpdateStatusDto,
  DesktopWorkspaceMetaDto,
  MinicodeDesktopRPC,
} from "../shared/rpc.ts"
import {
  renderDeviconImgHtml,
  resolveDeviconForPath,
} from "./devicons.ts"
import {
  buildTurnDisplayBlocks,
  clampContextMenuPosition,
  clampSidebarWidth,
  computeDraggedSidebarWidth,
  computeKeyboardSidebarWidth,
  deriveProviderIdFromBaseUrl,
  FOOTER_HIDE_ORDER,
  formatCompactCategoryLabel,
  formatDesktopAppVersion,
  formatToolDuration,
  formatTranscriptTurnAnnouncement,
  formatTurnDuration,
  formatModelDisplay,
  formatProviderDisplayName,
  groupSidebarSessions,
  groupSubagentHierarchy,
  hasSidebarSessionContent,
  listArchivedSidebarSessions,
  shouldShowHostedSidebarSession,
  resolveSidebarAutoOpen,
  sidebarAutoZone,
  resolveRunningBannerView,
  resolveSidebarSessionTitle,
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  type SidebarAutoZone,
  type DesktopStatusNotice,
  type DesktopStatusNoticeTone,
  type SidebarSessionInput,
  summarizeTurnFooter,
  type TurnActivityCluster,
} from "./format.ts"
import {
  escapeHtml,
  formatApprovalSummaryHtml,
  renderMarkdownHtml,
  renderMarkdownHtmlCached,
} from "./markdown.ts"
import {
  applyApprovalSettledToStore,
  applyAskSettledToStore,
  applyDomainEventToStore,
  applyLiveDeltaToStore,
  applyReplayBatchToStore,
  collectPromptHistory,
  createInitialDesktopStore,
  dropOptimisticUserTurn,
  findLatestRunningTurn,
  findTurnActivity,
  formatElapsed,
  hydrateFromSessionState,
  markDaemonDisconnectedInStore,
  pushOptimisticUserTurn,
  reconcileLiveRunState,
  removeTurnById,
  resetForReplay,
  resolveActiveRunStartedAt,
  setStreamPhase,
  summarizeToolGroup,
  turnHasVisibleWork,
  type DesktopActivityItem,
  type DesktopTurnView,
} from "./store.ts"

const state = createInitialDesktopStore()

// Placeholder paste besar (identik gaya composer CLI)
interface PasteBlock {
  token: string
  raw: string
}
let pasteBlocks: PasteBlock[] = []
let attachedFiles: DesktopAttachmentSelectionDto[] = []
let promptHistory: string[] = []
let historyCursor = -1
// Draft yang belum dikirim, disimpan saat mulai menelusuri riwayat.
let savedPromptDraft = ""
let draftUndoStack: string[] = []
let lastEscAt = 0
let toastTimer: ReturnType<typeof setTimeout> | null = null
let activeStatusNotice: DesktopStatusNotice | null = null
let statusNoticeSeq = 0
let outageTickTimer: ReturnType<typeof setInterval> | null = null
let runtimeTtlTimer: ReturnType<typeof setInterval> | null = null
let activeModal:
  | { kind: "settings"; tab: "workspace" | "models" | "providers" | "sessions" | "status" | "help" }
  | { kind: "histSearch"; query: string; idx: number }
  | null = null
let cachedMeta: DesktopWorkspaceMetaDto | null = null
let cachedSessions: DesktopSessionListDto | null = null
let cachedRecentWorkspaces: DesktopRecentWorkspaceDto[] = []
let cachedHiddenProjects: string[] = []
let daemonActionPending = false
let projectPickerOpen = false
let expectedSwitchSid: string | null = null
let switchingSessionDepth = 0
let activeSwitchEpoch = 0
let loadingSidebarTarget: { sid?: string; projectKey?: string } | null = null
let deferredReplayRenderTimer: ReturnType<typeof setTimeout> | null = null
let lastBootHadNoProvider = false
let ddItems: Array<{ kind: "file"; label: string; desc: string; value: string }> = []
let ddIndex = 0
let turnTickTimer: ReturnType<typeof setInterval> | null = null
let modelFilterQuery = ""
let modelNavIdx = 0
let modelSearchOpen = false
let providerFormOpen = false
let editingProviderId: string | null = null
let providerSaving = false
let providerFormError = ""
let permissionModeBusy = false
let providerDraft = {
  baseUrl: "",
  apiKey: "",
}

function resetProviderFormState(): void {
  providerFormOpen = false
  editingProviderId = null
  providerSaving = false
  providerFormError = ""
  providerDraft = { baseUrl: "", apiKey: "" }
}
type ClusterPanelKind = "thinking" | "tools" | "subagent"
const expandedClusterPanels = new Map<string, ClusterPanelKind>()
// Beberapa detail tool boleh terbuka bersamaan dalam satu cluster.
const expandedActivityDetails = new Map<string, Set<string>>()
type ClusterFilterMode = "all" | "failed"
const expandedClusterFilters = new Map<string, ClusterFilterMode>()
interface PendingPromptRecovery {
  prompt: string
  attachments: DesktopAttachmentSelectionDto[]
  steers: Array<{ prompt: string }>
  restored: boolean
}
const promptRecoveries = new WeakMap<DesktopTurnView, PendingPromptRecovery>()
let liveRenderScheduled = false
let pendingLiveScroll = false
let footerReflowScheduled = false
let lastSendStopMode = ""
let lastSendStopDisabled = false
let submitPending = false
let modeToggleInFlight = false
let lastSidebarSig = ""
let lastFooterSig = ""
let desktopAppVersion = ""
let desktopUpdateStatus: DesktopUpdateStatusDto = { state: "checking" }
let lastStopAttemptSid = ""
let lastStopAttemptAt = 0
let stopRequestInFlight = false
let submitInFlightSid = ""
let pendingStopAfterSubmitSid = ""
let pendingStopRetryTimer: ReturnType<typeof setTimeout> | null = null
/** Retry submit ambigu memakai key yang sama agar daemon tidak menduplikasi turn. */
let lastAmbiguousSubmit: { sid: string; prompt: string; key: string; at: number } | null = null
const AMBIGUOUS_SUBMIT_TTL_MS = 10 * 60_000
const TRANSCRIPT_INITIAL_WINDOW = 14
const TRANSCRIPT_LOAD_STEP = 14
let visibleTurnsLimit = TRANSCRIPT_INITIAL_WINDOW
let pinBottomUntilUserScroll = false
let pinBottomFrameSeq = 0
let lastProgrammaticScrollAt = 0
let lastFocusSyncAt = 0
let externalSyncInFlight = false
let lastWatchedSnapshotSig = ""
const footerHtmlCache = new Map<string, string>()
let lastComposerVal = ""
let lastComposerWidth = -1

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T
const elLayout = $<HTMLElement>("layout")
const elSidebar = $<HTMLElement>("sidebar")
const elSidebarUpdate = $<HTMLButtonElement>("sb-update")
const elSidebarUpdateLabel = $<HTMLElement>("sb-update-label")
const elSidebarHeadLabel = $<HTMLElement>("sb-head-label")
const elSidebarAddProject = $<HTMLButtonElement>("sb-add-project")
const elSidebarSearchToggle = $<HTMLButtonElement>("sb-search-toggle")
const elSidebarSearchWrap = $<HTMLElement>("sb-search-wrap")
const elSidebarSessions = $<HTMLElement>("sb-sessions")
const elSidebarSearch = $<HTMLInputElement>("sb-search")
const elSidebarToggle = $<HTMLButtonElement>("sb-toggle")
const elSidebarResizer = $<HTMLElement>("sb-resizer")
const elTbNewSession = $<HTMLButtonElement>("tb-new-session")
const elTbDrag = $<HTMLElement>("tb-drag")
const elWinMin = $<HTMLButtonElement>("win-min")
const elWinMax = $<HTMLButtonElement>("win-max")
const elWinClose = $<HTMLButtonElement>("win-close")
const elTranscript = $<HTMLElement>("transcript")
const elTranscriptLiveStatus = $<HTMLElement>("transcript-live-status")
const elScrollBottom = $<HTMLButtonElement>("btn-scroll-bottom")
const elDropdown = $<HTMLElement>("dropdown")
const elOutageBanner = $<HTMLElement>("outage-banner")
const elFailureBanner = $<HTMLElement>("failure-banner")
const elWatchBanner = $<HTMLElement>("watch-banner")
const elRunningBanner = $<HTMLElement>("running-banner")
const elComposer = $<HTMLTextAreaElement>("composer")
const elAttachments = $<HTMLElement>("attachments")
const elFooter = $<HTMLElement>("footer")
const elModalBackdrop = $<HTMLElement>("modal-backdrop")
const elRuntimeBackdrop = $<HTMLElement>("runtime-backdrop")
const elConfirmBackdrop = $<HTMLElement>("confirm-backdrop")
const elContextMenu = $<HTMLElement>("app-context-menu")

const smoothVisibilityState = new WeakMap<
  HTMLElement,
  { seq: number; timer: ReturnType<typeof setTimeout> | null }
>()

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  )
}

/**
 * Kelola tampil/sembunyi elemen dengan fade/scale keluar (.closing) tanpa
 * bentrok saat elemen dibuka-tutup cepat berulang kali.
 */
function setSmoothVisible(
  el: HTMLElement,
  visible: boolean,
  closeMs = 150,
  onAfterHide?: () => void,
): void {
  const prev = smoothVisibilityState.get(el) ?? { seq: 0, timer: null }
  const nextSeq = prev.seq + 1
  if (prev.timer) clearTimeout(prev.timer)
  smoothVisibilityState.set(el, { seq: nextSeq, timer: null })

  if (visible) {
    el.classList.remove("closing", "hidden")
    return
  }

  if (el.classList.contains("hidden")) {
    el.classList.remove("closing")
    onAfterHide?.()
    return
  }

  if (closeMs <= 0 || prefersReducedMotion()) {
    el.classList.remove("closing")
    el.classList.add("hidden")
    onAfterHide?.()
    return
  }

  el.classList.add("closing")
  const timer = setTimeout(() => {
    const cur = smoothVisibilityState.get(el)
    if (!cur || cur.seq !== nextSeq) return
    cur.timer = null
    el.classList.remove("closing")
    el.classList.add("hidden")
    onAfterHide?.()
  }, closeMs)
  smoothVisibilityState.set(el, { seq: nextSeq, timer })
}

let activeConfirmResolve: ((confirmed: boolean) => void) | null = null
let confirmReturnFocusEl: HTMLElement | null = null

function closeConfirmModal(confirmed: boolean): void {
  const resolve = activeConfirmResolve
  const returnFocus = confirmReturnFocusEl
  activeConfirmResolve = null
  confirmReturnFocusEl = null
  elConfirmBackdrop.onclick = null
  setSmoothVisible(elConfirmBackdrop, false, 160, () => {
    elConfirmBackdrop.innerHTML = ""
  })
  if (returnFocus && returnFocus.isConnected) {
    try {
      returnFocus.focus()
    } catch {}
  }
  if (resolve) resolve(confirmed)
}

/** Dialog konfirmasi internal bergaya desktop native (pengganti `window.confirm` browser). */
function openConfirmModal(opts: {
  title: string
  message: string
  confirmLabel: string
  cancelLabel?: string
  danger?: boolean
}): Promise<boolean> {
  if (activeConfirmResolve) closeConfirmModal(false)
  confirmReturnFocusEl = document.activeElement instanceof HTMLElement ? document.activeElement : null
  const cancelLabel = opts.cancelLabel ?? tr("Batal", "Cancel")
  const headIcon = opts.danger ? biIcon("exclamation-triangle") : biIcon("info-circle")
  return new Promise<boolean>((resolve) => {
    activeConfirmResolve = resolve
    elConfirmBackdrop.innerHTML =
      `<div class="modal confirm-modal${opts.danger ? " is-danger" : ""}" role="alertdialog" aria-modal="true" aria-label="${escapeHtml(opts.title)}">` +
      `<div class="modal-head"><span class="confirm-modal-title">${headIcon}<strong>${escapeHtml(opts.title)}</strong></span></div>` +
      `<div class="modal-body"><p class="confirm-modal-msg">${escapeHtml(opts.message)}</p></div>` +
      `<div class="confirm-modal-actions">` +
      `<button type="button" class="btn" data-confirm-cancel>${escapeHtml(cancelLabel)}</button>` +
      `<button type="button" class="btn ${opts.danger ? "danger" : "primary"}" data-confirm-ok>${escapeHtml(opts.confirmLabel)}</button>` +
      `</div></div>`
    setSmoothVisible(elConfirmBackdrop, true, 160)
    const cancelBtn = elConfirmBackdrop.querySelector<HTMLButtonElement>("[data-confirm-cancel]")
    const okBtn = elConfirmBackdrop.querySelector<HTMLButtonElement>("[data-confirm-ok]")
    if (cancelBtn) cancelBtn.onclick = () => closeConfirmModal(false)
    if (okBtn) okBtn.onclick = () => closeConfirmModal(true)
    elConfirmBackdrop.onclick = (ev) => {
      if (ev.target === elConfirmBackdrop) closeConfirmModal(false)
    }
    ;(opts.danger ? cancelBtn : okBtn)?.focus()
  })
}

const STORAGE_SIDEBAR_WIDTH = "minicode.desktop.sidebarWidth"
const STORAGE_SIDEBAR_OPEN = "minicode.desktop.sidebarOpen"
const STORAGE_SIDEBAR_AUTO = "minicode.desktop.sidebarAuto"
let transcriptAnnouncementSid = ""
let pendingTranscriptAnnouncementTurnKey: string | null = null

function resetTranscriptAnnouncement(sid: string): void {
  transcriptAnnouncementSid = sid
  pendingTranscriptAnnouncementTurnKey = null
  elTranscriptLiveStatus.textContent = ""
}

function updateTranscriptLiveAnnouncement(sid: string, event: { type?: string; turnId?: number }): void {
  if (sid !== transcriptAnnouncementSid) resetTranscriptAnnouncement(sid)
  if (state.streamPhase === "replay" || typeof event.turnId !== "number") return

  const turnKey = `${sid}:${event.turnId}`
  if (event.type === "turn.started") {
    pendingTranscriptAnnouncementTurnKey = turnKey
    const message = formatTranscriptTurnAnnouncement("running", state.lang)
    if (message) elTranscriptLiveStatus.textContent = message
    return
  }

  const terminalStatus =
    event.type === "turn.completed"
      ? "completed"
      : event.type === "turn.failed"
        ? "failed"
        : event.type === "turn.cancelled"
          ? "cancelled"
          : null
  if (!terminalStatus || pendingTranscriptAnnouncementTurnKey !== turnKey) return

  const message = formatTranscriptTurnAnnouncement(terminalStatus, state.lang)
  if (message) elTranscriptLiveStatus.textContent = message
  pendingTranscriptAnnouncementTurnKey = null
}

let hasLocalSidebarWidth = false
let hasLocalSidebarOpen = false

function loadSidebarWidth(): number {
  try {
    const raw = Number(localStorage.getItem(STORAGE_SIDEBAR_WIDTH))
    if (Number.isFinite(raw) && raw > 0) {
      hasLocalSidebarWidth = true
      // Simpan preferensi mentah dalam rentang [MIN, MAX] tanpa memerasnya ke
      // `window.innerWidth` transien saat WebView2 baru boot (yang bisa 0px).
      return Math.max(SIDEBAR_MIN_WIDTH, Math.min(SIDEBAR_MAX_WIDTH, Math.round(raw)))
    }
  } catch {
    // Abaikan error penyimpanan privat browser/WebView.
  }
  return SIDEBAR_DEFAULT_WIDTH
}

function saveSidebarWidth(width: number): void {
  const clean = Math.max(SIDEBAR_MIN_WIDTH, Math.min(SIDEBAR_MAX_WIDTH, Math.round(width)))
  hasLocalSidebarWidth = true
  try {
    localStorage.setItem(STORAGE_SIDEBAR_WIDTH, String(clean))
  } catch {
    // Abaikan error penyimpanan privat browser/WebView.
  }
  try {
    void rpc.request.saveUiPrefs({ sidebarWidth: clean }).catch(() => {})
  } catch {}
}

function loadSidebarOpen(): boolean {
  try {
    const raw = localStorage.getItem(STORAGE_SIDEBAR_OPEN)
    if (raw === "false") {
      hasLocalSidebarOpen = true
      return false
    }
    if (raw === "true") {
      hasLocalSidebarOpen = true
      return true
    }
  } catch {
    // Abaikan error penyimpanan privat browser/WebView.
  }
  return true
}

function saveSidebarOpen(open: boolean): void {
  hasLocalSidebarOpen = true
  try {
    localStorage.setItem(STORAGE_SIDEBAR_OPEN, open ? "true" : "false")
  } catch {
    // Abaikan error penyimpanan privat browser/WebView.
  }
  try {
    void rpc.request.saveUiPrefs({ sidebarOpen: open }).catch(() => {})
  } catch {}
}

function loadSidebarAuto(): boolean {
  try {
    // Default ON: perilaku otomatis adalah bawaan Desktop.
    return localStorage.getItem(STORAGE_SIDEBAR_AUTO) !== "false"
  } catch {
    return true
  }
}

let sidebarWidth = loadSidebarWidth()
// Satu state buka untuk mode docked maupun drawer: pilihan pengguna bertahan
// saat jendela melewati ambang sempit (mis. snap separuh layar).
let sidebarOpen = loadSidebarOpen()
let sidebarAuto = loadSidebarAuto()
let sidebarManualZone: SidebarAutoZone | null = null
let lastAutoOpen = sidebarOpen
let sidebarResizeActive = false
let sidebarSearchQuery = ""
let sidebarSearchOpen = false

function biIcon(name: string, extraCls = ""): string {
  const cls = ["bi", `bi-${name}`, "bi-icon", extraCls].filter(Boolean).join(" ")
  return `<i class="${cls}" aria-hidden="true"></i>`
}

function tr(idText: string, enText: string): string {
  return state.lang === "en" ? enText : idText
}

function syncDesktopUpdateButton(): void {
  const available = desktopUpdateStatus.state === "available" || desktopUpdateStatus.state === "updating"
  const updating = desktopUpdateStatus.state === "updating"
  elSidebarUpdate.classList.toggle("hidden", !available)
  elSidebarUpdate.disabled = updating

  const phaseLabel =
    desktopUpdateStatus.phase === "installing"
      ? tr("Memasang…", "Installing…")
      : desktopUpdateStatus.phase === "downloading"
        ? tr("Mengunduh…", "Downloading…")
        : tr("Memeriksa…", "Checking…")
  const label = updating ? phaseLabel : tr("Pasang pembaruan", "Install update")
  const version = desktopUpdateStatus.version ? " (" + desktopUpdateStatus.version + ")" : ""
  elSidebarUpdate.title = label + version
  elSidebarUpdate.setAttribute("aria-label", label + version)
  elSidebarUpdateLabel.textContent = updating ? phaseLabel : ""

  const icon = elSidebarUpdate.querySelector<HTMLElement>(".bi-icon")
  if (icon) {
    icon.className = ["bi", "bi-icon", updating ? "bi-arrow-repeat spin" : "bi-arrow-down-circle"].join(" ")
  }
}

function buildDesktopVersionMeta(isEn: boolean): string {
  if (desktopUpdateStatus.state === "available" && desktopUpdateStatus.version) {
    const nextVersion = formatDesktopAppVersion(desktopUpdateStatus.version)
    return isEn
      ? `MiniCode Desktop · Update ${nextVersion} available`
      : `MiniCode Desktop · Pembaruan ${nextVersion} tersedia`
  }
  if (desktopUpdateStatus.state === "updating") {
    return isEn ? "MiniCode Desktop · Updating…" : "MiniCode Desktop · Memperbarui…"
  }
  return "MiniCode Desktop"
}

function syncSettingsAppVersionUi(): void {
  if (activeModal?.kind !== "settings" || activeModal.tab !== "workspace") return
  const versionEl = elModalBackdrop.querySelector<HTMLElement>("#settings-app-version")
  const metaEl = elModalBackdrop.querySelector<HTMLElement>("#settings-app-version-meta")
  if (versionEl) {
    versionEl.textContent = formatDesktopAppVersion(desktopAppVersion || desktopUpdateStatus.currentVersion)
  }
  if (metaEl) {
    metaEl.textContent = buildDesktopVersionMeta(state.lang === "en")
  }
}

const reportedUpdateFailureTxIds = new Set<string>()

function applyDesktopUpdateStatus(status: DesktopUpdateStatusDto): void {
  if (status.currentVersion?.trim()) desktopAppVersion = status.currentVersion.trim()
  desktopUpdateStatus = status
  syncDesktopUpdateButton()
  syncSettingsAppVersionUi()
  const failure = status.lastFailure
  if (failure && !reportedUpdateFailureTxIds.has(failure.transactionId)) {
    reportedUpdateFailureTxIds.add(failure.transactionId)
    const verLabel = failure.version ? ` v${failure.version}` : ""
    const reason = [failure.phase, failure.message].filter(Boolean).join(": ")
    showToast(
      tr(
        `Pembaruan sebelumnya ke${verLabel} gagal dipasang${reason ? ` (${reason})` : ""}. Pastikan tidak ada proses latar yang mengunci aplikasi.`,
        `Previous update to${verLabel} failed to install${reason ? ` (${reason})` : ""}. Ensure no background process is locking the app folder.`,
      ),
      8_000,
      "error",
    )
  }
}

function formatContextWindow(tokens: number): string {
  if (tokens >= 1_000_000) {
    const value = Number((tokens / 1_000_000).toFixed(1))
    return `${value}M`
  }
  if (tokens >= 1_000) {
    const value = Number.isInteger(tokens / 1_024) ? tokens / 1_024 : Math.round(tokens / 1_000)
    return `${value}K`
  }
  return tokens.toLocaleString()
}

function syncStaticLangUi(): void {
  const isEn = state.lang === "en"
  document.documentElement.lang = isEn ? "en" : "id"
  elComposer.placeholder = isEn
    ? "Type a message or @file..."
    : "Ketik pesan atau @file..."
  const sbSearch = document.getElementById("sb-search") as HTMLInputElement | null
  if (sbSearch) {
    sbSearch.placeholder = isEn ? "Search sessions..." : "Cari sesi..."
  }
  elSidebarHeadLabel.textContent = isEn ? "Projects" : "Proyek"
  const searchTitle = sidebarSearchOpen
    ? isEn ? "Close search" : "Tutup pencarian"
    : isEn ? "Search sessions" : "Cari sesi"
  elSidebarSearchToggle.title = searchTitle
  elSidebarSearchToggle.setAttribute("aria-label", searchTitle)
  elSidebarSearchToggle.setAttribute("aria-expanded", String(sidebarSearchOpen))
  elSidebarSearch.setAttribute("aria-label", isEn ? "Search sessions" : "Cari sesi")
  const searchIcon = elSidebarSearchToggle.querySelector<HTMLElement>(".bi-icon")
  if (searchIcon) {
    searchIcon.className = `bi bi-icon ${sidebarSearchOpen ? "bi-x-lg" : "bi-search"}`
  }
  elSidebarAddProject.title = isEn ? "Add project folder (Ctrl+Shift+O)" : "Tambah folder proyek (Ctrl+Shift+O)"
  elSidebarAddProject.setAttribute("aria-label", isEn ? "Add project folder" : "Tambah folder proyek")
  const tbNewSess = document.getElementById("tb-new-session") as HTMLButtonElement | null
  if (tbNewSess) {
    tbNewSess.title = isEn ? "Start new session (/new)" : "Mulai sesi baru (/new)"
    tbNewSess.setAttribute("aria-label", isEn ? "New session" : "Sesi baru")
  }
  elSidebarSessions.setAttribute("aria-label", isEn ? "Projects" : "Proyek")
  const sbResizer = document.getElementById("sb-resizer")
  if (sbResizer) {
    sbResizer.setAttribute("aria-label", isEn ? "Resize sidebar" : "Ubah lebar sidebar")
    sbResizer.title = isEn
      ? "Drag to resize sidebar (double-click to reset)"
      : "Seret untuk ubah lebar sidebar (klik ganda untuk reset)"
  }
  elScrollBottom.title = isEn ? "Scroll to latest message" : "Gulir ke pesan terbaru"
  elScrollBottom.setAttribute("aria-label", elScrollBottom.title)
  const attachBtn = document.getElementById("btn-attach") as HTMLButtonElement | null
  if (attachBtn) {
    attachBtn.title = isEn
      ? "Attach files (or Ctrl+V screenshot)"
      : "Lampirkan file (atau Ctrl+V screenshot)"
    attachBtn.setAttribute("aria-label", isEn ? "Attach files" : "Lampirkan file")
  }
  $("f-workmode").title = isEn ? "Switch WorkMode (Tab)" : "Ganti WorkMode (Tab)"
  $("f-model").title = isEn ? "Select Model" : "Pilih Model"
  $("f-bg").title = isEn
    ? "Open session running in background"
    : "Buka sesi yang sedang berjalan di latar belakang"
  $("f-permmode").title = isEn
    ? "Switch PermissionMode (Shift+Tab)"
    : "Ganti PermissionMode (Shift+Tab)"
  elWinMin.title = isEn ? "Minimize" : "Perkecil"
  elWinMin.setAttribute("aria-label", isEn ? "Minimize window" : "Perkecil jendela")
  elWinClose.title = isEn ? "Close" : "Tutup"
  elWinClose.setAttribute("aria-label", isEn ? "Close window" : "Tutup jendela")
  footerHtmlCache.clear()
  lastSendStopMode = ""
  lastFooterSig = ""
  lastSidebarSig = ""
  syncDesktopUpdateButton()
  renderOutageBanner()
  renderFailureBanner()
}

function scheduleLiveRender(scrollToBottom: boolean): void {
  if (scrollToBottom) pendingLiveScroll = true
  if (liveRenderScheduled) return
  liveRenderScheduled = true
  const flush = () => {
    liveRenderScheduled = false
    const shouldScroll = pendingLiveScroll || isNearBottom()
    pendingLiveScroll = false
    renderTranscript(shouldScroll)
    renderFooter()
    renderOutageBanner()
  }
  if (typeof requestAnimationFrame === "function") {
    requestAnimationFrame(flush)
  } else {
    flush()
  }
}

function scheduleFooterReflow(): void {
  if (footerReflowScheduled) return
  footerReflowScheduled = true
  const run = () => {
    footerReflowScheduled = false
    layoutResponsiveFooter()
  }
  if (typeof requestAnimationFrame === "function") {
    requestAnimationFrame(run)
  } else {
    run()
  }
}

const rpc = Electroview.defineRPC<MinicodeDesktopRPC>({
  maxRequestTime: 120_000,
  handlers: {
    requests: {},
    messages: {
      updateStatus: (status) => {
        applyDesktopUpdateStatus(status)
      },
      daemonStatus: (info) => {
        const wasRunning = state.live?.runState.status === "RUNNING"
        markDaemonDisconnectedInStore(state, info)
        if (activeModal?.kind === "settings" && activeModal.tab === "workspace") {
          renderSettingsPane("workspace", true)
        }
        if (wasRunning && (!info.alive || !info.connected)) {
          // Event terminal tidak akan datang saat putus; pulihkan prompt dari jalur status.
          recoverPromptsAfterDaemonLoss()
          renderTranscript(false)
          syncTurnTimer()
        }
        renderFooter()
        renderSidebarSessionsList()
        renderRuntimeDialogs()
        if (!info.alive && info.reason && info.reason !== "desktop-user") {
          toastError(info.reason, tr("Koneksi daemon terputus", "Daemon connection closed"))
        }
        if (info.reconnectExhausted) {
          showToast(
            tr(
              "Sambungan otomatis ke daemon berhenti. Buka ulang sesi atau mulai ulang daemon untuk menyambung lagi.",
              "Automatic daemon reconnection stopped. Reopen the session or restart the daemon to reconnect.",
            ),
            6_000,
            "warn",
          )
        }
      },
      windowState: ({ maximized }) => {
        updateWindowMaxBtn(maximized)
      },
      streamReset: (p) => {
        const canAcceptReset =
          !state.live ||
          p.sid === state.live.sid ||
          p.sid === expectedSwitchSid ||
          switchingSessionDepth > 0
        if (!canAcceptReset) return
        resetTranscriptAnnouncement(p.sid)
        resetForReplay(state, p.phase, p.sid)
        if (p.phase !== "replay") renderTranscript(true)
      },
      domainEvent: (p) => {
        const activeSid = state.pendingSid ?? state.live?.sid
        if (activeSid && p.sid !== activeSid) return
        const ev = p.event as { type?: string; toolCallId?: string; turnId?: number } | undefined
        applyDomainEventToStore(state, p.seq, p.provenance, p.event)
        if (
          state.streamPhase !== "replay" &&
          ev &&
          typeof ev.turnId === "number" &&
          (ev.type === "turn.completed" || ev.type === "turn.failed" || ev.type === "turn.cancelled")
        ) {
          recoverPromptAfterTerminalTurn(ev.type, ev.turnId)
        }
        if (state.streamPhase !== "replay") {
          updateTranscriptLiveAnnouncement(p.sid, ev ?? {})
          if (ev?.type === "approval.settled") renderRuntimeDialogs()
          if (ev?.type === "tool.completed" && typeof ev.toolCallId === "string") {
            const lastTurn = state.turns[state.turns.length - 1]
            const act = lastTurn ? findTurnActivity(lastTurn, ev.toolCallId) : undefined
            if (act && MUTATING_TOOLS.has(act.name)) void refreshWorkspaceMeta(true)
          }
          if (
            ev?.type === "turn.started" ||
            ev?.type === "turn.completed" ||
            ev?.type === "turn.failed" ||
            ev?.type === "turn.cancelled"
          ) {
            renderSidebarSessionsList()
            renderOutageBanner()
            renderFailureBanner()
          }
          if (
            ev?.type === "turn.completed" ||
            ev?.type === "turn.failed" ||
            ev?.type === "turn.cancelled"
          ) {
            lastStopAttemptSid = ""
            lastStopAttemptAt = 0
            renderRuntimeDialogs()
            void refreshSidebarSessions()
          }
          syncTurnTimer()
          scheduleLiveRender(isNearBottom())
        }
      },
      replayBatch: (p) => {
        const activeSid = state.pendingSid ?? state.live?.sid
        if (activeSid && p.sid !== activeSid) return
        applyReplayBatchToStore(state, p.events)
      },
      streamPhase: (p) => {
        const activeSid = state.pendingSid ?? state.live?.sid
        if (activeSid && p.sid !== activeSid) return
        setStreamPhase(state, p.phase)
        syncTurnTimer()
        if (p.phase === "live") {
          if (deferredReplayRenderTimer) {
            clearTimeout(deferredReplayRenderTimer)
            deferredReplayRenderTimer = null
          }
          promptHistory = collectPromptHistory(state, promptHistory)
          pinBottomUntilUserScroll = true
          renderTranscript(true)
          beginTranscriptBottomPin()
          renderFooter()
          renderOutageBanner()
          renderFailureBanner()
          renderWatchBanner()
          renderSidebarSessionsList()
          renderRuntimeDialogs()
        }
      },
      liveDelta: (d) => {
        const activeSid = state.pendingSid ?? state.live?.sid
        if (d.sessionTitle) {
          const item = cachedSessions?.stored.find((s) => s.sid === d.sid)
          if (item) {
            item.title = d.sessionTitle
            renderSidebarSessionsList()
          }
        }
        if (d.sessionReleased && (!activeSid || d.sessionReleased.sid === activeSid)) {
          showToast(
            tr(
              "Sesi diambil alih oleh CLI — beralih ke mode pantau",
              "Session handed off to CLI — switching to watch mode",
            ),
            2_500,
          )
          void syncExternalSessionUpdates(true)
        }
        if (activeSid && d.sid !== activeSid) return
        applyLiveDeltaToStore(state, d)
        if (
          d.textDelta ||
          d.thinkingDelta ||
          d.progress ||
          d.retry ||
          d.metrics ||
          d.notice
        ) {
          scheduleLiveRender(isNearBottom())
        }
      },
      approvalRequested: (a) => {
        const activeSid = state.pendingSid ?? state.live?.sid
        if (activeSid && a.sid !== activeSid) return
        if (!state.pendingApprovals.some((x) => x.approvalId === a.approvalId)) {
          state.pendingApprovals.push(a)
        }
        renderRuntimeDialogs()
      },
      approvalSettled: (p) => {
        const activeSid = state.pendingSid ?? state.live?.sid
        if (activeSid && p.sid !== activeSid) return
        applyApprovalSettledToStore(state, p.approvalId)
        renderRuntimeDialogs()
      },
      askRequested: (a) => {
        const activeSid = state.pendingSid ?? state.live?.sid
        if (activeSid && a.sid !== activeSid) return
        if (!state.pendingAsks.some((x) => x.askId === a.askId)) {
          state.pendingAsks.push(a)
        }
        renderRuntimeDialogs()
      },
      askSettled: (p) => {
        const activeSid = state.pendingSid ?? state.live?.sid
        if (activeSid && p.sid !== activeSid) return
        applyAskSettledToStore(state, p.askId)
        renderRuntimeDialogs()
      },
      stateChanged: (p) => {
        const activeSid = state.pendingSid ?? state.live?.sid
        if (p.kind === "session_state" && p.live && (!activeSid || p.sid === activeSid)) {
          if (state.live) {
            state.live = {
              ...state.live,
              ...p.live,
              usage: p.live.usage ?? state.live.usage,
              runState: p.live.runState ?? state.live.runState,
            }
            const reconciled = p.live.runState
              ? reconcileLiveRunState(state, p.live.runState)
              : false
            syncTurnTimer()
            renderFooter()
            renderSendStopBtn()
            renderRunningBanner()
            renderWatchBanner()
            renderSidebarSessionsList()
            if (reconciled) renderTranscript(isNearBottom())
            renderRuntimeDialogs()
          }
          return
        }
        if (p.kind === "sessions_changed") {
          void refreshSidebarSessions()
          return
        }
        if (p.kind === "config_changed") {
          if ((p.lang === "id" || p.lang === "en") && state.lang !== p.lang) {
            state.lang = p.lang
            syncStaticLangUi()
            renderFooter()
            renderSidebarSessionsList()
          }
          if (p.providersChanged) {
            void refreshWorkspaceMeta(true)
          }
        }
      },
    },
  },
})

new Electroview({ rpc })

function isNearBottom(): boolean {
  return elTranscript.scrollHeight - elTranscript.scrollTop - elTranscript.clientHeight < 60
}

function updateScrollBottomBtn(): void {
  const dist = elTranscript.scrollHeight - elTranscript.scrollTop - elTranscript.clientHeight
  const dropdownHidden =
    elDropdown.classList.contains("hidden") || elDropdown.classList.contains("closing")
  const canShow = state.turns.length > 0 && dist > 120 && dropdownHidden
  setSmoothVisible(elScrollBottom, canShow, 140)
  elScrollBottom.classList.toggle("running", canShow && state.live?.runState.status === "RUNNING")
}

const MUTATING_TOOLS = new Set([
  "write_file",
  "edit",
  "apply_patch",
  "delete_file",
  "move_file",
  "bash",
  "todo_write",
])

async function refreshWorkspaceMeta(refresh = false): Promise<void> {
  try {
    cachedMeta = await rpc.request.getWorkspaceMeta(refresh ? { refresh: true } : undefined)
    renderFooter()
  } catch {}
}

function noticeIconForTone(tone: DesktopStatusNoticeTone): string {
  if (tone === "error") return biIcon("exclamation-circle")
  if (tone === "warn") return biIcon("exclamation-triangle")
  return biIcon("info-circle")
}

/**
 * Tampilkan notifikasi/peringatan status sekilas di SATU slot tunggal `#running-banner`:
 * bila turn sedang running, menggantikan sementara teks+timer lalu otomatis kembali
 * setelah TTL selesai (tidak pernah digandakan ke lokasi kedua).
 */
function showToast(msg: string, ms = 3_500, tone: DesktopStatusNoticeTone = "info"): void {
  const clean = msg.trim()
  if (!clean) return
  activeStatusNotice = { id: ++statusNoticeSeq, msg: clean, tone }
  if (toastTimer) clearTimeout(toastTimer)
  toastTimer = setTimeout(() => {
    toastTimer = null
    activeStatusNotice = null
    renderRunningBanner()
  }, ms)
  renderRunningBanner()
}

/** Tampilkan pesan error/kegagalan yang sudah diringkas menjadi bahasa sederhana. */
function toastError(err: unknown, fallback?: string, ms = 4_500): void {
  const friendly = formatFriendlyError(err, { lang: state.lang, fallback })
  const text = friendly.hint ? `${friendly.summary} — ${friendly.hint}` : friendly.summary
  showToast(text, ms, "error")
}

async function installDesktopUpdateFromUi(): Promise<void> {
  if (desktopUpdateStatus.state !== "available") return
  const previousVersion = desktopUpdateStatus.version
  applyDesktopUpdateStatus({
    state: "updating",
    phase: "checking",
    ...(previousVersion ? { version: previousVersion } : {}),
  })
  showToast(tr("Memulai pembaruan aplikasi…", "Starting app update…"), 5_000)

  try {
    const result = await rpc.request.installUpdate(undefined)
    if (result.ok) {
      showToast(
        tr(
          "Pembaruan sedang dipasang. Aplikasi akan terbuka kembali otomatis.",
          "Installing update. The app will reopen automatically.",
        ),
        8_000,
      )
      return
    }

    const latest = await rpc.request.getUpdateStatus(undefined).catch(() => null)
    if (latest) applyDesktopUpdateStatus(latest)
    else {
      applyDesktopUpdateStatus({
        state: result.reason === "unavailable" ? "none" : "available",
        ...(previousVersion ? { version: previousVersion } : {}),
      })
    }
    showToast(
      result.reason === "unavailable"
        ? tr("Versi terbaru sudah terpasang.", "The latest version is already installed.")
        : tr("Pembaruan gagal dipasang. Coba lagi nanti.", "The update could not be installed. Try again later."),
      5_000,
    )
  } catch (error) {
    applyDesktopUpdateStatus({ state: "available", ...(previousVersion ? { version: previousVersion } : {}) })
    toastError(error, tr("Pembaruan gagal dipasang. Coba lagi nanti.", "The update could not be installed. Try again later."))
  }
}

function renderOutageBanner(): void {
  const rt = state.retryToast
  if (!rt || Date.now() > rt.expiresAt) {
    const hadBanner =
      !elOutageBanner.classList.contains("hidden") && !elOutageBanner.classList.contains("closing")
    state.retryToast = null
    setSmoothVisible(elOutageBanner, false, 140, () => {
      elOutageBanner.innerHTML = ""
    })
    if (outageTickTimer) {
      clearInterval(outageTickTimer)
      outageTickTimer = null
    }
    if (hadBanner) renderRunningBanner()
    return
  }
  const { main, hint } = formatRetryBanner(rt, Date.now(), state.lang)
  const stopLabel = tr("Hentikan", "Stop")
  elOutageBanner.innerHTML =
    `<span class="inline-flex-row">${biIcon("exclamation-triangle")}<span>${escapeHtml(main)}</span></span>` +
    `<span class="outage-banner-actions"><span class="f-meta">${escapeHtml(hint)}</span>` +
    `<button type="button" class="banner-action-btn" data-outage-stop>${biIcon("stop-circle")}<span>${escapeHtml(stopLabel)}</span></button></span>`
  const stopBtn = elOutageBanner.querySelector<HTMLButtonElement>("[data-outage-stop]")
  if (stopBtn) {
    stopBtn.onclick = () => {
      void requestStopActiveRun()
    }
  }
  setSmoothVisible(elOutageBanner, true, 140)
  if (!outageTickTimer) {
    outageTickTimer = setInterval(() => renderOutageBanner(), 1_000)
  }
}

function renderFailureBanner(): void {
  const fb = state.failureBanner
  if (!fb || !fb.message.trim()) {
    setSmoothVisible(elFailureBanner, false, 140, () => {
      elFailureBanner.innerHTML = ""
    })
    return
  }
  const text = fb.hint ? `${fb.message} — ${fb.hint}` : fb.message
  const canRetryNow = fb.canRetry && (Boolean(fb.prompt?.trim()) || Boolean(elComposer.value.trim()))
  const retryBtnHtml = canRetryNow
    ? `<button type="button" class="banner-action-btn" data-failure-retry>${biIcon("arrow-clockwise")}<span>${tr("Coba lagi", "Retry")}</span></button>`
    : ""
  elFailureBanner.innerHTML =
    `<span class="failure-banner-main">${biIcon("exclamation-circle")}<span>${escapeHtml(text)}</span></span>` +
    `<span class="failure-banner-actions">${retryBtnHtml}` +
    `<button type="button" class="banner-dismiss-btn" data-failure-dismiss title="${tr("Tutup", "Dismiss")}" aria-label="${tr("Tutup", "Dismiss")}">${biIcon("x-lg")}</button></span>`
  setSmoothVisible(elFailureBanner, true, 140)
  const retryBtn = elFailureBanner.querySelector<HTMLButtonElement>("[data-failure-retry]")
  if (retryBtn) {
    retryBtn.onclick = () => {
      const prompt = fb.prompt?.trim() ?? ""
      if (!elComposer.value.trim() && prompt) {
        restorePromptToComposer(prompt)
      }
      state.failureBanner = null
      renderFailureBanner()
      void submitComposer()
    }
  }
  const dismissBtn = elFailureBanner.querySelector<HTMLButtonElement>("[data-failure-dismiss]")
  if (dismissBtn) {
    dismissBtn.onclick = () => {
      state.failureBanner = null
      renderFailureBanner()
    }
  }
}

/**
 * Hentikan run aktif secara andal:
 * - Klik pertama mengirim `run.interrupt`; bila daemon menolak `RUN_TERMINAL` (run sebenarnya
 *   sudah berakhir, mis. sisa replay CLI mati), UI langsung merekondisikan state lokal.
 * - Klik kedua saat run asli masih menggantung mengeskalasi ke `session.forceStop`.
 */
async function requestStopActiveRun(): Promise<void> {
  const sid = state.live?.sid
  if (!sid || stopRequestInFlight) return
  if (submitInFlightSid === sid && !state.live?.runState.runId) {
    pendingStopAfterSubmitSid = sid
    showToast(tr("Menghentikan…", "Stopping…"), 1_800)
    return
  }
  stopRequestInFlight = true
  try {
    const now = Date.now()
    const shouldForce =
      lastStopAttemptSid === sid &&
      lastStopAttemptAt > 0 &&
      now - lastStopAttemptAt >= 800 &&
      now - lastStopAttemptAt <= 20_000
    const res = await rpc.request.interruptRun({
      sid,
      runId: state.live?.runState.runId ?? null,
      ...(shouldForce ? { force: true } : {}),
    })
    if (res.ok) {
      if (shouldForce || (res.runState && res.runState.status !== "RUNNING")) {
        lastStopAttemptSid = ""
        lastStopAttemptAt = 0
        if (res.runState && res.runState.status !== "RUNNING") {
          reconcileLiveRunState(state, res.runState)
          syncTurnTimer()
          renderTranscript(false)
          renderFooter()
          renderOutageBanner()
          renderSidebarSessionsList()
        }
        showToast(
          res.forced
            ? tr("Proses dihentikan paksa", "Run force-stopped")
            : tr("Permintaan hentikan dikirim", "Stop requested"),
          2_200,
        )
      } else {
        lastStopAttemptSid = sid
        lastStopAttemptAt = now
        showToast(
          tr("Menghentikan… klik Stop lagi untuk paksa henti", "Stopping… click Stop again to force stop"),
          2_600,
        )
      }
      return
    }

    const terminalOrMismatch =
      (res.code === "RUN_TERMINAL" && res.runState?.status !== "RUNNING") ||
      res.code === "SESSION_MISMATCH" ||
      res.code === "LEASE_LOST" ||
      (res.runState !== undefined && res.runState.status !== "RUNNING")
    if (res.runState?.status === "RUNNING") {
      reconcileLiveRunState(state, res.runState)
      lastStopAttemptSid = sid
      lastStopAttemptAt = now
    }
    if (terminalOrMismatch) {
      lastStopAttemptSid = ""
      lastStopAttemptAt = 0
      reconcileLiveRunState(state, res.runState ?? { runId: null, status: null })
      syncTurnTimer()
      renderTranscript(false)
      renderFooter()
      renderOutageBanner()
      renderSidebarSessionsList()
      void refreshSidebarSessions()
      showToast(
        tr("Proses sudah berakhir — status tampilan disinkronkan", "Run already ended — display synced"),
        2_400,
      )
      return
    }
    toastError(res.message, tr("Gagal menghentikan proses", "Failed to stop run"))
  } catch (e) {
    toastError(e, tr("Gagal menghentikan proses", "Failed to stop run"))
  } finally {
    stopRequestInFlight = false
  }
}

/**
 * Strip mode pantau baca-saja saat sesi dibuka di CLI hidup atau saat daemon proyek
 * sedang menjalankan sesi lain. Mengunci composer agar tidak mengirim prompt ke sesi read-only.
 */
function renderWatchBanner(): void {
  const watch = state.readOnlyWatch
  const btnAttach = document.getElementById("btn-attach") as HTMLButtonElement | null
  const btnSendStop = document.getElementById("btn-send-stop") as HTMLButtonElement | null
  if (!watch) {
    setSmoothVisible(elWatchBanner, false, 140, () => {
      elWatchBanner.innerHTML = ""
    })
    elComposer.disabled = false
    if (btnAttach) btnAttach.disabled = false
    if (btnSendStop) btnSendStop.disabled = false
    elComposer.placeholder = tr("Ketik pesan atau @file...", "Type a message or @file...")
    return
  }

  const isEn = state.lang === "en"
  elComposer.disabled = true
  if (btnAttach) btnAttach.disabled = true
  if (btnSendStop) btnSendStop.disabled = true

  if (watch.mode === "cli-active") {
    elComposer.placeholder = isEn
      ? "Read-only watch mode (session active in CLI)..."
      : "Mode pantau baca-saja (sesi aktif di CLI)..."
    const pidLabel = typeof watch.pid === "number" ? ` (PID ${watch.pid})` : ""
    const msg = watch.running
      ? isEn
        ? `Running in CLI${pidLabel} · Read-only watch`
        : `Sedang berjalan di CLI${pidLabel} · Mode pantau`
      : isEn
        ? `Open in CLI${pidLabel} · Read-only watch`
        : `Sedang dibuka di CLI${pidLabel} · Mode pantau`
    const refreshBtn = `<button type="button" class="banner-action-btn" data-watch-refresh>${biIcon("arrow-clockwise")}<span>${isEn ? "Refresh" : "Segarkan"}</span></button>`
    const stopBtn =
      typeof watch.pid === "number"
        ? `<button type="button" class="banner-action-btn" data-watch-stop-cli>${biIcon("stop-circle")}<span>${isEn ? "Stop CLI & Take Over" : "Hentikan & Ambil Alih"}</span></button>`
        : ""
    elWatchBanner.innerHTML =
      `<span class="watch-banner-main">${biIcon("terminal")}<span>${escapeHtml(msg)}</span></span>` +
      `<span class="watch-banner-actions">${refreshBtn}${stopBtn}</span>`
    const elRef = elWatchBanner.querySelector<HTMLButtonElement>("[data-watch-refresh]")
    if (elRef) {
      elRef.onclick = () => {
        if (state.live?.sid) void openSessionFromSidebar(state.live.sid, state.live.cwd, true)
      }
    }
    const elStop = elWatchBanner.querySelector<HTMLButtonElement>("[data-watch-stop-cli]")
    if (elStop && typeof watch.pid === "number") {
      const targetPid = watch.pid
      elStop.onclick = async () => {
        const sid = state.live?.sid
        if (!sid) return
        const confirmed = await openConfirmModal({
          title: isEn ? "Stop CLI and take over?" : "Hentikan CLI dan ambil alih sesi?",
          message: isEn
            ? `This will terminate the CLI process (PID ${targetPid}) and open this session interactively in Desktop.`
            : `Tindakan ini akan menghentikan proses CLI (PID ${targetPid}) dan membuka sesi ini secara interaktif di Desktop.`,
          confirmLabel: isEn ? "Stop & Take Over" : "Hentikan & Ambil Alih",
          danger: true,
        })
        if (!confirmed) return
        try {
          const res = await rpc.request.terminateExternalCli({
            sid,
            cwd: state.live?.cwd,
            pid: targetPid,
          })
          if (!res.ok) {
            toastError(res.error, tr("Gagal menghentikan proses CLI", "Failed to stop CLI process"))
            return
          }
          if (res.state) {
            applySessionSnapshot(res.state)
            schedulePostSnapshotTranscriptRender(res.state.live.sid)
            renderFooter()
            renderWatchBanner()
            renderSidebarSessionsList()
            renderRuntimeDialogs()
          }
          showToast(tr("Sesi berhasil diambil alih dari CLI", "Session taken over from CLI"), 2_400)
        } catch (err) {
          toastError(err, tr("Gagal menghentikan proses CLI", "Failed to stop CLI process"))
        }
      }
    }
  } else {
    elComposer.placeholder = isEn
      ? "Read-only preview (another session is running in this project)..."
      : "Pratinjau baca-saja (sesi lain sedang berjalan di proyek ini)..."
    const msg = isEn
      ? "Another session is running in this project · Read-only view"
      : "Sesi lain sedang berjalan di proyek ini · Mode baca"
    const jumpBtn = watch.busySid
      ? `<button type="button" class="banner-action-btn" data-watch-jump-busy>${biIcon("arrow-right-circle")}<span>${isEn ? "Open running session" : "Buka sesi berjalan"}</span></button>`
      : ""
    elWatchBanner.innerHTML =
      `<span class="watch-banner-main">${biIcon("eye")}<span>${escapeHtml(msg)}</span></span>` +
      `<span class="watch-banner-actions">${jumpBtn}</span>`
    const elJump = elWatchBanner.querySelector<HTMLButtonElement>("[data-watch-jump-busy]")
    if (elJump && watch.busySid) {
      const targetBusySid = watch.busySid
      elJump.onclick = () => {
        void openSessionFromSidebar(targetBusySid, state.live?.cwd)
      }
    }
  }
  setSmoothVisible(elWatchBanner, true, 140)
}

/**
 * Slot tunggal di atas composer untuk status proses berjalan & notifikasi sekilas.
 * Notifikasi sekilas menggantikan sementara status running selama TTL-nya, lalu
 * kembali ke status running + timer akurat tanpa mereset animasi shimmer tiap detik.
 */
function renderRunningBanner(): void {
  const cliWatchingRunning =
    state.readOnlyWatch?.mode === "cli-active" && state.readOnlyWatch.running === true
  const running = (state.live?.runState.status === "RUNNING" || cliWatchingRunning) && !state.retryToast
  const active = running ? findLatestRunningTurn(state) : undefined
  const label = active
    ? summarizeTurnFooter(active, state.lang).liveLabel
    : tr("Memproses…", "Working…")
  const startedAt = running ? resolveActiveRunStartedAt(state, active) : 0
  const view = resolveRunningBannerView({
    notice: activeStatusNotice,
    running,
    runningLabel: label,
    startedAt,
  })
  if (view.kind === "hidden") {
    if (!elRunningBanner.classList.contains("hidden") || elRunningBanner.dataset.sig) {
      elRunningBanner.classList.add("hidden")
      elRunningBanner.classList.remove("running-banner--notice")
      elRunningBanner.innerHTML = ""
      delete elRunningBanner.dataset.sig
    }
    return
  }
  if (view.kind === "notice") {
    const sig = `notice:${view.id}:${view.tone}:${view.msg}`
    if (elRunningBanner.dataset.sig !== sig) {
      elRunningBanner.classList.add("running-banner--notice")
      elRunningBanner.innerHTML =
        `<span class="running-banner-notice tone-${view.tone}" title="${escapeHtml(view.msg)}">${noticeIconForTone(view.tone)}<span>${escapeHtml(view.msg)}</span></span>`
      elRunningBanner.dataset.sig = sig
    }
    elRunningBanner.classList.remove("hidden")
    return
  }
  const sig = `running:${view.label}:${view.startedAt}`
  if (elRunningBanner.dataset.sig !== sig) {
    elRunningBanner.classList.remove("running-banner--notice")
    const durHtml =
      view.startedAt > 0
        ? `<span class="running-banner-dur" data-seg-timer="${view.startedAt}">${formatElapsed(Math.max(0, Date.now() - view.startedAt))}</span>`
        : ""
    elRunningBanner.innerHTML = `<span class="running-banner-text">${escapeHtml(view.label)}</span>${durHtml}`
    elRunningBanner.dataset.sig = sig
  }
  elRunningBanner.classList.remove("hidden")
}

function syncTurnTimer(): void {
  const running =
    state.live?.runState.status === "RUNNING" ||
    (state.readOnlyWatch?.mode === "cli-active" && state.readOnlyWatch.running === true)
  if (running && !turnTickTimer) {
    turnTickTimer = setInterval(() => {
      renderFooter()
      // Segarkan timer tool berjalan & rekap segmen di tempat tanpa rebuild DOM transkrip.
      const now = Date.now()
      for (const span of document.querySelectorAll<HTMLElement>("[data-running-timer], [data-seg-timer]")) {
        const started = Number(span.dataset.runningTimer ?? span.dataset.segTimer)
        if (Number.isFinite(started) && started > 0) {
          span.textContent = formatElapsed(now - started)
        }
      }
    }, 1_000)
  } else if (!running && turnTickTimer) {
    clearInterval(turnTickTimer)
    turnTickTimer = null
  }
}

function splitWorkspacePath(path: string): { name: string; parentPath: string } {
  const clean = path.replace(/[\\/]+$/, "")
  if (!clean) return { name: "—", parentPath: "" }
  const norm = clean.replace(/\\/g, "/")
  const parts = norm.split("/").filter(Boolean)
  const name = parts[parts.length - 1] || norm
  const idx = norm.lastIndexOf("/")
  const parentPath = idx > 0 ? norm.slice(0, idx) : ""
  return { name, parentPath }
}

function sameWorkspaceCwd(a?: string | null, b?: string | null): boolean {
  if (!a || !b) return false
  const na = a.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase()
  const nb = b.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase()
  return na === nb
}

function formatContextTokenCount(rawCount: number): string {
  const count = Number.isFinite(rawCount) ? Math.max(0, Math.floor(rawCount)) : 0
  if (count < 1_000) return String(count)
  if (count < 1_000_000) {
    const thousands = Math.round(count / 1_000)
    if (thousands < 1_000) return `${thousands}K`
  }
  const millions = Math.round((count / 1_000_000) * 10) / 10
  return `${Number.isInteger(millions) ? millions.toFixed(0) : millions}M`
}

function renderSendStopBtn(): void {
  const btn = document.getElementById("btn-send-stop") as HTMLButtonElement | null
  if (!btn) return
  const running = state.live?.runState.status === "RUNNING"
  const hasDraft = elComposer.value.trim().length > 0 || attachedFiles.length > 0
  const mode = running && !hasDraft ? "stop" : running && hasDraft ? "steer" : "send"
  // Tombol kirim kosong tidak boleh tampak aktif; saat RPC berjalan tombol
  // juga dikunci agar klik ganda tidak mengirim dua prompt (UDSK-5).
  const disabled = mode === "send" && (!hasDraft || submitPending)
  if (mode === lastSendStopMode && disabled === lastSendStopDisabled) return
  lastSendStopMode = mode
  lastSendStopDisabled = disabled
  btn.disabled = disabled
  btn.setAttribute("aria-busy", submitPending ? "true" : "false")
  if (mode === "stop") {
    btn.innerHTML = biIcon("stop-fill")
    btn.title = tr("Hentikan run (Esc)", "Stop run (Esc)")
    btn.setAttribute("aria-label", tr("Hentikan run", "Stop run"))
    btn.classList.add("stop")
  } else if (mode === "steer") {
    btn.innerHTML = biIcon("arrow-return-right")
    btn.title = tr("Steer ke langkah berikutnya (Enter)", "Steer next step (Enter)")
    btn.setAttribute("aria-label", tr("Arahkan langkah berikutnya", "Steer next step"))
    btn.classList.remove("stop")
  } else {
    btn.innerHTML = submitPending ? biIcon("hourglass-split") : biIcon("play-fill")
    btn.title = submitPending
      ? tr("Mengirim pesan…", "Sending message…")
      : hasDraft
        ? tr("Kirim pesan (Enter)", "Send message (Enter)")
        : tr("Tulis pesan dulu", "Write a message first")
    if (submitPending) btn.setAttribute("aria-label", tr("Mengirim pesan", "Sending message"))
    else btn.setAttribute("aria-label", tr("Kirim pesan", "Send message"))
    btn.classList.remove("stop")
  }
}

function setCachedInnerHtml(key: string, el: HTMLElement, html: string): boolean {
  if (footerHtmlCache.get(key) === html) return false
  footerHtmlCache.set(key, html)
  el.innerHTML = html
  return true
}

function permissionModeLabel(pm: string): string {
  switch (pm) {
    case "auto":
      return tr("Otomatis", "Auto")
    case "ask":
      return tr("Tanya", "Ask")
    case "unrestricted":
      return tr("Bebas", "Unrestricted")
    case "readonly":
      return tr("Hanya baca", "Read-only")
    case "plan":
      return tr("Rencana", "Plan")
    case "allow-all":
      return tr("Semua", "Allow all")
    case "allowlist":
      return tr("Daftar izin", "Allowlist")
    default:
      return pm || "auto"
  }
}

function renderFooter(): void {
  renderRunningBanner()
  const running = state.live?.runState.status === "RUNNING"
  // Timer aktif dipusatkan di #running-banner atas composer agar tidak ada dua timer berjalan bersamaan.
  const fTimer = $("f-timer")
  fTimer.classList.remove("active")
  fTimer.classList.add("hidden")

  const wm = state.live?.workMode ?? "DISCUSS"
  const fWm = $("f-workmode")
  const workModeLabel = wm === "BUILD" ? tr("Bangun", "Build") : tr("Diskusi", "Discuss")
  setCachedInnerHtml("f-workmode", fWm, `${biIcon(wm === "BUILD" ? "code" : "chat-right")}<span>${workModeLabel}</span>`)
  fWm.title = tr(
    "Ganti mode kerja (Tab saat composer kosong)",
    "Switch work mode (Tab when composer is empty)",
  )
  fWm.setAttribute("aria-label", tr(`Mode kerja: ${workModeLabel}`, `Work mode: ${workModeLabel}`))
  fWm.classList.toggle("build", wm === "BUILD")

  const fModel = $("f-model")
  const rawModel = state.live?.model || ""
  const modelDisplay = formatModelDisplay(rawModel, cachedMeta?.providers)
  setCachedInnerHtml("f-model", fModel, `${biIcon("robot")}<span class="f-btn-label">${escapeHtml(modelDisplay.displayText)}</span>`)
  const modelTitle = rawModel || "no-model"
  if (fModel.title !== modelTitle) fModel.title = modelTitle

  const curSid = state.live?.sid ?? ""
  const bgRunningCount = (cachedSessions?.hosted ?? []).filter(
    (h) => h.hosted && h.runStatus === "RUNNING" && h.sid !== curSid,
  ).length
  const fBg = $("f-bg")
  if (bgRunningCount > 0) {
    fBg.classList.remove("hidden")
    const bgLabel =
      state.lang === "en"
        ? bgRunningCount === 1
          ? "1 background run"
          : `${bgRunningCount} background runs`
        : bgRunningCount === 1
          ? "1 proses latar"
          : `${bgRunningCount} proses latar`
    setCachedInnerHtml(
      "f-bg",
      fBg,
      `${biIcon("arrow-repeat", "spin")}<span id="f-bg-label">${escapeHtml(bgLabel)}</span>`,
    )
  } else {
    fBg.classList.add("hidden")
  }

  const ctx = state.live?.contextTokens ?? 0
  const ctxText = formatContextTokenCount(ctx)
  const fContext = $("f-context")
  const fullContextCount = (Number.isFinite(ctx) ? Math.max(0, Math.floor(ctx)) : 0).toLocaleString(
    state.lang === "en" ? "en-US" : "id-ID",
  )
  const contextLabel = tr(`${fullContextCount} token konteks`, `${fullContextCount} context tokens`)
  setCachedInnerHtml("f-context", fContext, escapeHtml(ctxText))
  fContext.title = contextLabel
  fContext.setAttribute("aria-label", contextLabel)

  const pm = state.live?.permissionMode ?? "auto"
  const pmLabel = permissionModeLabel(pm)
  const fPermissionMode = $("f-permmode")
  setCachedInnerHtml("f-permmode", fPermissionMode, escapeHtml(pmLabel))
  fPermissionMode.title = tr("Ganti mode akses alat (Shift+Tab)", "Change tool access mode (Shift+Tab)")
  fPermissionMode.setAttribute("aria-label", tr(`Akses alat: ${pmLabel}`, `Tool access: ${pmLabel}`))

  renderSendStopBtn()
  const footerSig = `${elFooter.clientWidth}|${running ? 1 : 0}|${wm}|${modelDisplay.displayText}|${bgRunningCount}|${ctxText}|${pmLabel}`
  if (footerSig !== lastFooterSig) {
    lastFooterSig = footerSig
    layoutResponsiveFooter()
  }
}

function updateWindowMaxBtn(maximized: boolean): void {
  const isEn = state.lang === "en"
  elWinMax.title = maximized ? (isEn ? "Restore" : "Pulihkan") : isEn ? "Maximize" : "Perbesar"
  elWinMax.setAttribute(
    "aria-label",
    maximized
      ? isEn
        ? "Restore window size"
        : "Pulihkan ukuran jendela"
      : isEn
        ? "Maximize window"
        : "Perbesar jendela",
  )
  const iconEl = elWinMax.querySelector(".bi-icon")
  if (iconEl) {
    iconEl.className = `bi bi-icon ${maximized ? "bi-fullscreen-exit" : "bi-square"}`
  }
}

async function invokeWindowAction(
  action: "state" | "minimize" | "toggleMaximize" | "close",
): Promise<void> {
  try {
    const res = await rpc.request.windowAction({ action })
    if (action !== "close") updateWindowMaxBtn(res.maximized)
  } catch {
    // Abaikan kegagalan RPC bila jendela sedang ditutup.
  }
}

function applySidebarWidth(width: number): void {
  const clamped = clampSidebarWidth(width, window.innerWidth)
  elSidebar.style.setProperty("--sidebar-width", `${clamped}px`)
  elSidebarResizer.setAttribute("aria-valuenow", String(clamped))
  elSidebarResizer.setAttribute("aria-valuemax", String(clampSidebarWidth(SIDEBAR_MAX_WIDTH, window.innerWidth)))
}

function currentScreenWidth(): number {
  const width = window.screen?.availWidth ?? 0
  return Number.isFinite(width) && width > 0 ? width : window.innerWidth
}

/** Terapkan kebijakan sidebar otomatis; dipanggil dari resize, boot, dan akhir drag. */
function syncSidebarAutoLayout(): boolean {
  if (!sidebarAuto || sidebarResizeActive) return false
  const width = window.innerWidth
  if (!Number.isFinite(width) || width <= 0) return false
  const next = resolveSidebarAutoOpen({
    windowWidth: width,
    screenWidth: currentScreenWidth(),
    currentOpen: sidebarOpen,
    manualZone: sidebarManualZone,
    lastAutoOpen,
  })
  sidebarManualZone = next.manualZone
  lastAutoOpen = next.lastAutoOpen
  if (sidebarOpen === next.open) return false
  sidebarOpen = next.open
  saveSidebarOpen(sidebarOpen)
  return true
}

function syncSidebarLayout(): void {
  if (!sidebarResizeActive) {
    applySidebarWidth(sidebarWidth)
  }

  const expanded = sidebarOpen
  const isEn = state.lang === "en"
  elSidebar.classList.toggle("collapsed", !expanded)
  elSidebarToggle.title = expanded
    ? isEn
      ? "Hide sidebar (Ctrl+B)"
      : "Sembunyikan sidebar (Ctrl+B)"
    : isEn
      ? "Show sidebar (Ctrl+B)"
      : "Tampilkan sidebar (Ctrl+B)"
  elSidebarToggle.setAttribute(
    "aria-label",
    expanded
      ? isEn
        ? "Hide sidebar"
        : "Sembunyikan sidebar"
      : isEn
        ? "Show sidebar"
        : "Tampilkan sidebar",
  )
  elSidebarToggle.setAttribute("aria-expanded", String(expanded))
  const toggleIcon = elSidebarToggle.querySelector(".bi-icon")
  if (toggleIcon) {
    // Ikon panel (bukan panah) agar tombol terbaca sebagai kontrol sidebar.
    toggleIcon.className = "bi bi-icon bi-layout-sidebar"
  }
  elTbNewSession.classList.toggle("hidden", expanded)
  if (typeof requestAnimationFrame !== "undefined") {
    requestAnimationFrame(() => layoutResponsiveFooter())
  }
}

function toggleSidebar(force?: boolean): void {
  // Satu state buka yang persisten; sidebar selalu docked sehingga toggle
  // berlaku sama saat jendela penuh maupun separuh.
  sidebarOpen = force ?? !sidebarOpen
  if (sidebarAuto) {
    const width = window.innerWidth
    if (Number.isFinite(width) && width > 0) {
      sidebarManualZone = sidebarAutoZone(width, currentScreenWidth())
    }
    // Manual mengalahkan auto hanya di zona ini; pindah zona = auto kembali.
    lastAutoOpen = sidebarOpen
  }
  saveSidebarOpen(sidebarOpen)
  syncSidebarLayout()
}

function setSidebarLoadingTarget(target: { sid?: string; projectKey?: string } | null): void {
  loadingSidebarTarget = target
  for (const el of elSidebarSessions.querySelectorAll<HTMLElement>(".sb-sess-item.loading, .sb-group.loading")) {
    el.classList.remove("loading")
  }
  if (!target) return
  if (target.sid) {
    const btn = elSidebarSessions.querySelector<HTMLElement>(`.sb-sess-open[data-sb-sid="${CSS.escape(target.sid)}"]`)
    btn?.closest(".sb-sess-item")?.classList.add("loading")
  } else if (target.projectKey) {
    for (const grp of elSidebarSessions.querySelectorAll<HTMLElement>(".sb-group[data-project-key]")) {
      if (grp.dataset.projectKey === target.projectKey) grp.classList.add("loading")
    }
  }
}

/**
 * Hindari render Markdown penuh 2x berturut-turut saat switch sesi:
 * jika replay batch sedang masuk, beri jeda singkat 120ms agar `streamPhase("live")`
 * yang merender sekali saja; bila replay kosong/lambat, fallback tetap tampil segera.
 */
function schedulePostSnapshotTranscriptRender(sid: string): void {
  if (deferredReplayRenderTimer) {
    clearTimeout(deferredReplayRenderTimer)
    deferredReplayRenderTimer = null
  }
  if (state.streamPhase !== "replay") {
    renderTranscript(true)
    return
  }
  deferredReplayRenderTimer = setTimeout(() => {
    deferredReplayRenderTimer = null
    if ((state.live?.sid ?? state.pendingSid) === sid) {
      renderTranscript(true)
    }
  }, 120)
}

function ensureProjectExpanded(cwd?: string | null): void {
  const key = (cwd ?? "").trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase()
  if (!key || !collapsedSidebarProjects.has(key)) return
  collapsedSidebarProjects.delete(key)
  saveCollapsedProjects()
}

async function openWorkspaceProject(
  targetCwd: string,
  opts?: { createNew?: boolean; resumeId?: string },
): Promise<void> {
  if (!targetCwd) return
  const curCwd = state.live?.cwd ?? state.daemon?.cwd
  if (sameWorkspaceCwd(targetCwd, curCwd) && opts?.createNew) {
    ensureProjectExpanded(targetCwd)
    await startNewSession()
    return
  }
  const myEpoch = ++activeSwitchEpoch
  const targetKey = targetCwd.trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase()
  setSidebarLoadingTarget({ projectKey: targetKey })
  switchingSessionDepth++
  try {
    const dto = await rpc.request.openWorkspace({
      cwd: targetCwd,
      ...(opts?.createNew ? { createNew: true } : {}),
      ...(opts?.resumeId ? { resumeId: opts.resumeId } : {}),
    })
    if (dto.superseded || myEpoch !== activeSwitchEpoch) return
    ensureProjectExpanded(dto.live.cwd)
    applySessionSnapshot(dto, Boolean(opts?.createNew))
    activeModal = null
    renderModal()
    schedulePostSnapshotTranscriptRender(dto.live.sid)
    renderFooter()
    renderWatchBanner()
    renderSidebarSessionsList()
    renderRuntimeDialogs()
    if (!dto.meta) void refreshWorkspaceMeta()
    if (!dto.sessions) void refreshSidebarSessions()
    if (dto.noProvider) {
      showToast(
        tr(
          "Belum ada provider aktif — tambahkan provider & model dulu",
          "No active provider yet — add a provider & model first",
        ),
        5_000,
      )
      void openSettings("models")
      return
    }
    if (opts?.createNew) {
      showToast(`${tr("Sesi baru di proyek", "New session in project")}: ${splitWorkspacePath(dto.live.cwd).name}`)
    } else if (!opts?.resumeId) {
      showToast(`${tr("Proyek dibuka", "Project opened")}: ${splitWorkspacePath(dto.live.cwd).name}`)
    }
    elComposer.focus()
  } catch (e) {
    if (myEpoch !== activeSwitchEpoch) return
    toastError(
      e,
      opts?.createNew
        ? tr("Gagal membuat sesi proyek", "Failed to create project session")
        : tr("Gagal membuka proyek", "Failed to open project"),
    )
  } finally {
    switchingSessionDepth--
    if (myEpoch === activeSwitchEpoch) setSidebarLoadingTarget(null)
  }
}

async function startNewSessionInProject(targetCwd: string): Promise<void> {
  await openWorkspaceProject(targetCwd, { createNew: true })
}

const COLLAPSED_PROJECTS_KEY = "minicode.desktop.collapsedProjects"

function loadCollapsedProjects(): Set<string> {
  try {
    const raw = window.localStorage.getItem(COLLAPSED_PROJECTS_KEY)
    if (!raw) return new Set()
    const parsed = JSON.parse(raw)
    if (Array.isArray(parsed)) {
      return new Set(parsed.filter((item): item is string => typeof item === "string" && item.length > 0))
    }
  } catch {}
  return new Set()
}

function saveCollapsedProjects(): void {
  try {
    window.localStorage.setItem(COLLAPSED_PROJECTS_KEY, JSON.stringify([...collapsedSidebarProjects]))
  } catch {}
}

let bgSessionPollTimer: ReturnType<typeof setInterval> | null = null
let showArchivedSessions = false
const pendingSidebarActionSids = new Set<string>()
const collapsedSidebarProjects = loadCollapsedProjects()

async function runSessionManageAction(
  sid: string,
  action: "pin" | "unpin" | "archive" | "unarchive" | "delete",
  targetCwd?: string,
): Promise<void> {
  if (pendingSidebarActionSids.has(sid)) return
  const storedSession = cachedSessions?.stored.find((s) => s.sid === sid)
  const effectiveCwd = targetCwd?.trim() || storedSession?.cwd?.trim() || undefined
  const wasPinned = Boolean(storedSession?.pinned)
  const isPinAction = action === "pin" || action === "unpin"
  pendingSidebarActionSids.add(sid)
  if (storedSession && isPinAction) storedSession.pinned = action === "pin"
  lastSidebarSig = ""
  renderSidebarSessionsList()
  switchingSessionDepth++
  try {
    const res = await rpc.request.manageSession({
      sid,
      ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
      action,
    })
    if (!res.ok) {
      if (storedSession && isPinAction) storedSession.pinned = wasPinned
      lastSidebarSig = ""
      renderSidebarSessionsList()
      toastError(res.error, "Gagal memperbarui sesi")
      return
    }
    if (res.sessions) cachedSessions = res.sessions
    if (res.replacement) {
      applySessionSnapshot(res.replacement)
      renderTranscript(true)
      renderFooter()
      renderRuntimeDialogs()
    }
    renderSidebarSessionsList()
    const isEn = state.lang === "en"
    const labels: Record<typeof action, string> = isEn
      ? {
          pin: "Session pinned",
          unpin: "Session unpinned",
          archive: "Session archived",
          unarchive: "Session unarchived",
          delete: "Session deleted",
        }
      : {
          pin: "Sesi disematkan",
          unpin: "Sematan dilepas",
          archive: "Sesi diarsipkan",
          unarchive: "Sesi dipulihkan dari arsip",
          delete: "Sesi dihapus",
        }
    showToast(labels[action], 1_800)
  } catch (e) {
    toastError(e, tr("Gagal memperbarui sesi", "Failed to update session"))
  } finally {
    pendingSidebarActionSids.delete(sid)
    lastSidebarSig = ""
    renderSidebarSessionsList()
    switchingSessionDepth--
  }
}

function syncBackgroundSessionPoll(shouldPoll: boolean): void {
  if (shouldPoll && !bgSessionPollTimer) {
    bgSessionPollTimer = setInterval(() => {
      if (document.visibilityState !== "visible") return
      void syncExternalSessionUpdates(false)
    }, 3_000)
  } else if (!shouldPoll && bgSessionPollTimer) {
    clearInterval(bgSessionPollTimer)
    bgSessionPollTimer = null
  }
}

/**
 * Sinkronkan daftar sesi (termasuk multi-proyek & status CLI/daemon), metadata config,
 * serta status sesi aktif / mode pantau secara otomatis (saat window fokus atau polling ringan).
 */
async function syncExternalSessionUpdates(includeMeta = false): Promise<void> {
  if (externalSyncInFlight || switchingSessionDepth > 0) return
  externalSyncInFlight = true
  try {
    const nextSessions = await rpc.request.listSessions()
    cachedSessions = nextSessions
    renderSidebarSessionsList()
    renderFooter()
    if (includeMeta) {
      void refreshWorkspaceMeta()
    }
    const curSid = state.live?.sid
    const curCwd = state.live?.cwd
    if (!curSid) return
    const curStored = nextSessions.stored.find((s) => s.sid === curSid)
    const owner = curStored?.activeOwner
    const watch = state.readOnlyWatch

    if (watch?.mode === "cli-active") {
      if (!owner?.alive || owner.source !== "cli") {
        // CLI sudah menutup sesi: promosikan otomatis ke sesi interaktif Desktop.
        void openSessionFromSidebar(curSid, curCwd, true)
        return
      }
      const nextWatchSig = `${curStored?.updatedAt ?? 0}:${curStored?.turnCount ?? 0}:${owner.running ? 1 : 0}:${owner.pid}`
      if (nextWatchSig !== lastWatchedSnapshotSig) {
        lastWatchedSnapshotSig = nextWatchSig
        void openSessionFromSidebar(curSid, curCwd, true)
      }
      return
    }

    if (watch?.mode === "daemon-busy") {
      const busyRunning = nextSessions.hosted.some(
        (h) => h.sid === watch.busySid && h.runStatus === "RUNNING",
      )
      if (!busyRunning) {
        void openSessionFromSidebar(curSid, curCwd, true)
      }
      return
    }

    // Sesi sedang terbuka interaktif & idle, namun CLI baru saja mengambil alih sesi ini.
    if (
      state.live?.runState.status !== "RUNNING" &&
      owner?.alive &&
      owner.source === "cli"
    ) {
      void openSessionFromSidebar(curSid, curCwd, true)
    }
  } catch {
  } finally {
    externalSyncInFlight = false
  }
}

function renderSidebarSessionsList(): void {
  const curSid = state.live?.sid ?? ""
  const currentHasPrompt =
    state.turns.some((turn) => turn.userPrompt.trim().length > 0) ||
    state.durableTurns.some((turn) => turn.prompt.trim().length > 0)
  const isCurRunning = state.live?.runState.status === "RUNNING"
  const isEn = state.lang === "en"
  const hostedBySid = new Map<string, DesktopSessionListDto["hosted"][number]>()
  for (const h of cachedSessions?.hosted ?? []) {
    if (h.hosted) hostedBySid.set(h.sid, h)
  }

  let hasOtherRunning = false
  let hasExternalCliActive = false
  const bySid = new Map<string, SidebarSessionInput>()

  for (const s of cachedSessions?.stored ?? []) {
    const hasPrompt = hasSidebarSessionContent({
      title: s.title,
      preview: s.preview,
      turnCount: s.turnCount,
      hasContent: s.hasContent,
      running: Boolean(s.activeOwner?.running),
    })
    const cliAlive = Boolean(s.activeOwner?.alive && s.activeOwner.source === "cli")
    // Sesi kosong tidak pernah masuk daftar, termasuk yang sedang dipegang CLI:
    // barisnya hanya akan tampil dengan hex sid sebagai judul.
    if (!hasPrompt && !(s.sid === curSid && currentHasPrompt)) continue
    const h = hostedBySid.get(s.sid)
    const isCur = s.sid === curSid
    const daemonRunning =
      Boolean(h && h.runStatus === "RUNNING") ||
      Boolean(s.activeOwner?.alive && s.activeOwner.source === "daemon" && s.activeOwner.running)
    const cliRunning = Boolean(cliAlive && s.activeOwner?.running)
    const running = isCur
      ? isCurRunning || (state.readOnlyWatch?.mode === "cli-active" && state.readOnlyWatch.running === true)
      : daemonRunning || cliRunning
    if (running && !isCur) hasOtherRunning = true
    if (cliAlive) hasExternalCliActive = true
    bySid.set(s.sid, {
      sid: s.sid,
      updatedAt: s.updatedAt,
      cwd: s.cwd,
      ...(s.title ? { title: s.title } : isCur && state.live?.title ? { title: state.live.title } : {}),
      preview: s.preview,
      ...(s.pinned ? { pinned: true } : {}),
      ...(s.archived ? { archived: true } : {}),
      turnCount: s.turnCount,
      ...(s.hasContent ? { hasContent: true } : {}),
      running,
      ...(cliAlive ? { ownerSource: "cli" as const } : {}),
    })
  }

  for (const h of hostedBySid.values()) {
    if (bySid.has(h.sid)) continue
    if (
      !shouldShowHostedSidebarSession({
        sid: h.sid,
        currentSid: curSid,
        currentHasPrompt,
        runStatus: h.runStatus,
      })
    )
      continue
    const running = h.sid === curSid ? isCurRunning : h.runStatus === "RUNNING"
    if (running && h.sid !== curSid) hasOtherRunning = true
    bySid.set(h.sid, {
      sid: h.sid,
      updatedAt: Date.now(),
      cwd: state.live?.cwd ?? "",
      ...(h.sid === curSid && state.live?.title ? { title: state.live.title } : {}),
      // Hosted yang lolos guard punya run aktif atau prompt; jangan sampai
      // filter format membuang baris running yang belum sempat dipersist.
      hasContent: true,
      running,
    })
  }

  if (curSid && currentHasPrompt) {
    const existing = bySid.get(curSid)
    const livePreview = state.turns[0]?.userPrompt ?? state.durableTurns[0]?.prompt
    const lastTurnTs = state.turns[state.turns.length - 1]?.startedAt
    if (existing) {
      if (!existing.cwd && state.live?.cwd) existing.cwd = state.live.cwd
      if (!existing.title && state.live?.title) existing.title = state.live.title
      if (!existing.preview && livePreview) existing.preview = livePreview
      existing.turnCount = Math.max(existing.turnCount ?? 0, state.turns.length, state.durableTurns.length)
      existing.running = isCurRunning
      if (lastTurnTs && lastTurnTs > existing.updatedAt) existing.updatedAt = lastTurnTs
    } else {
      bySid.set(curSid, {
        sid: curSid,
        updatedAt: lastTurnTs ?? Date.now(),
        cwd: state.live?.cwd ?? "",
        ...(state.live?.title ? { title: state.live.title } : {}),
        preview: livePreview,
        turnCount: Math.max(state.turns.length, state.durableTurns.length),
        hasContent: true,
        running: isCurRunning,
      })
    }
  }

  syncBackgroundSessionPoll(hasOtherRunning || hasExternalCliActive || state.readOnlyWatch !== null)

  const allValues = [...bySid.values()]
  const hasSearch = sidebarSearchQuery.trim().length > 0
  const liveFallback = state.turns[0]?.userPrompt ?? state.durableTurns[0]?.prompt
  // Proyek aktif dan recent workspace tetap ditampilkan walau belum memiliki sesi.
  const knownWorkspaces: string[] = []
  if (state.live?.cwd) knownWorkspaces.push(state.live.cwd)
  for (const rw of cachedRecentWorkspaces) {
    if (!rw.cwd) continue
    if (state.live?.cwd && sameWorkspaceCwd(rw.cwd, state.live.cwd)) {
      knownWorkspaces.push(rw.cwd)
      continue
    }
    if (cachedHiddenProjects.some((p) => sameWorkspaceCwd(p, rw.cwd))) continue
    knownWorkspaces.push(rw.cwd)
  }
  const groups = groupSidebarSessions(allValues, sidebarSearchQuery, Date.now(), {
    includeArchived: hasSearch,
    lang: state.lang,
    currentCwd: state.live?.cwd,
    ...(hasSearch ? {} : { knownWorkspaces }),
    hiddenWorkspaces: cachedHiddenProjects,
  })
  const archivedItems = !hasSearch
    ? listArchivedSidebarSessions(allValues, {
        lang: state.lang,
        currentCwd: state.live?.cwd,
        hiddenWorkspaces: cachedHiddenProjects,
      })
    : []
  // Hitung dari daftar yang sudah difilter agar badge arsip tidak menghitung
  // sesi milik proyek yang disembunyikan.
  const archivedCount = archivedItems.length
  const nextSig = groups
    .map(
      (g) =>
        `${g.key}:${g.current ? 1 : 0}:${g.label}:${g.path}:${collapsedSidebarProjects.has(g.key) ? "c" : "o"}:${g.items
          .map(
            (s) =>
              `${s.sid}|${s.sid === curSid ? 1 : 0}|${s.running ? 1 : 0}|${s.ownerSource ?? ""}|${s.pinned ? 1 : 0}|${s.archived ? 1 : 0}|${s.updatedAt}|${s.cwd ?? ""}|${s.title ?? ""}|${pendingSidebarActionSids.has(s.sid) ? 1 : 0}`,
          )
          .join(",")}`,
    )
    .join(";")
  const archivedSig = showArchivedSessions
    ? archivedItems
        .map(
          (s) =>
            `${s.sid}|${s.sid === curSid ? 1 : 0}|${s.updatedAt}|${s.projectLabel}|${s.title ?? ""}|${pendingSidebarActionSids.has(s.sid) ? 1 : 0}`,
        )
        .join(",")
    : ""
  const fullSig = `${state.lang}:${hasSearch ? "q" : showArchivedSessions ? "A" : "a"}:${sidebarSearchOpen ? "s" : "h"}:${archivedCount}:${cachedHiddenProjects.join("|")}:${nextSig}#${archivedSig}`
  elSidebarHeadLabel.textContent = tr("Proyek", "Projects")
  if (fullSig === lastSidebarSig) return
  lastSidebarSig = fullSig

  if (groups.length === 0 && (hasSearch || archivedCount === 0)) {
    elSidebarSessions.innerHTML = `<div class="sb-empty">${
      hasSearch
        ? tr("Tidak ada sesi cocok", "No matching sessions")
        : tr("Belum ada proyek", "No projects yet")
    }</div>`
    return
  }

  const renderSessionRow = (s: SidebarSessionInput, projectTag?: string): string => {
    const active = s.sid === curSid
    const actionPending = pendingSidebarActionSids.has(s.sid)
    const title = resolveSidebarSessionTitle({
      title: s.title,
      preview: s.preview,
      fallbackPrompt: active ? liveFallback : undefined,
      lang: state.lang,
    })
    const itemClasses = [
      "sb-sess-item",
      active ? "active" : "",
      s.running ? "running" : "",
      s.archived ? "archived" : "",
      actionPending ? "busy" : "",
    ]
      .filter(Boolean)
      .join(" ")
    const pinBadge = s.pinned && !s.archived ? biIcon("pin-angle-fill", "sb-sess-pin") : ""
    const cliBadge =
      s.ownerSource === "cli"
        ? `<span class="sb-sess-cli" title="${isEn ? "Active in CLI" : "Aktif di CLI"}">CLI</span>`
        : ""
    const projBadge = projectTag ? `<span class="sb-sess-proj">${escapeHtml(projectTag)}</span>` : ""
    return (
      `<div class="${itemClasses}" role="listitem" data-sb-pinned="${s.pinned ? "1" : "0"}"${actionPending ? ' aria-busy="true"' : ""}>` +
      `<button type="button" class="sb-sess-open" data-sb-sid="${escapeHtml(s.sid)}" data-sb-cwd="${escapeHtml(s.cwd ?? "")}" title="${escapeHtml(title)}"${active ? ' aria-current="page"' : ""}>` +
      `<span class="sb-sess-title">${escapeHtml(title)}</span>` +
      `${cliBadge}${projBadge}${pinBadge}` +
      `</button>` +
      `</div>`
    )
  }

  const groupsHtml = groups
    .map((g) => {
      const rows =
        g.items.length > 0
          ? g.items.map((s) => renderSessionRow(s)).join("")
          : `<div class="sb-project-empty">${isEn ? "No sessions yet" : "Belum ada sesi"}</div>`
      const collapsed = collapsedSidebarProjects.has(g.key)
      const addSessionLabel = isEn ? `New session in ${g.label}` : `Sesi baru di ${g.label}`
      const projectToggleLabel = collapsed
        ? isEn
          ? `Expand ${g.label}`
          : `Tampilkan ${g.label}`
        : isEn
          ? `Collapse ${g.label}`
          : `Sembunyikan ${g.label}`
      return (
        `<div class="sb-group${g.current ? " current" : ""}" data-project-key="${escapeHtml(g.key)}" data-project-path="${escapeHtml(g.path)}" data-project-empty="${g.items.length === 0 ? "1" : "0"}">` +
        `<div class="sb-project-head">` +
        `<button type="button" class="sb-project-toggle" data-project-toggle="${escapeHtml(g.key)}" data-project-path="${escapeHtml(g.path)}" title="${escapeHtml(g.path || projectToggleLabel)}" aria-label="${escapeHtml(projectToggleLabel)}" aria-expanded="${collapsed ? "false" : "true"}">` +
        `${biIcon(collapsed ? "chevron-right" : "chevron-down", "sb-project-chevron")}` +
        `${biIcon(collapsed ? "folder" : "folder2-open", "sb-project-folder")}` +
        `<span class="sb-project-label">${escapeHtml(g.label)}</span>` +
        `<span class="sb-project-count">${g.items.length}</span>` +
        `</button>` +
        `<button type="button" class="sb-project-add" data-project-add="${escapeHtml(g.path)}" title="${escapeHtml(addSessionLabel)}" aria-label="${escapeHtml(addSessionLabel)}">${biIcon("plus-lg")}</button>` +
        `</div>` +
        `<div class="sb-project-sessions"${collapsed ? " hidden" : ""}>${rows}</div>` +
        `</div>`
      )
    })
    .join("")

  // Sesi arsip dipisahkan di bagian khusus bawah agar tidak menyusup ke folder proyek aktif.
  const archiveSectionHtml =
    !hasSearch && archivedItems.length > 0
      ? `<div class="sb-archived-section">` +
        `<button type="button" class="sb-archive-toggle" data-toggle-archived="1" aria-expanded="${showArchivedSessions ? "true" : "false"}">` +
        `${biIcon(showArchivedSessions ? "chevron-down" : "chevron-right")}` +
        `<span>${isEn ? `Archived (${archivedItems.length})` : `Diarsipkan (${archivedItems.length})`}</span>` +
        `</button>` +
        `${showArchivedSessions ? `<div class="sb-archived-list">${archivedItems.map((s) => renderSessionRow(s, s.projectLabel)).join("")}</div>` : ""}` +
        `</div>`
      : ""

  elSidebarSessions.innerHTML = groupsHtml + archiveSectionHtml
  if (loadingSidebarTarget) setSidebarLoadingTarget(loadingSidebarTarget)
}

async function refreshSidebarSessions(): Promise<void> {
  try {
    cachedSessions = await rpc.request.listSessions()
    renderSidebarSessionsList()
  } catch {}
}

/** Terapkan snapshot sesi baru sekaligus konsolidasi cache meta/sessions & bersihkan ekspansi saat pindah sid. */
function applySessionSnapshot(dto: DesktopSessionStateDto, mergePromptHistory = false): void {
  const prevSid = state.live?.sid
  resetTranscriptAnnouncement(dto.live.sid)
  if (prevSid !== dto.live.sid) {
    visibleTurnsLimit = TRANSCRIPT_INITIAL_WINDOW
  }
  pinBottomUntilUserScroll = true
  if (prevSid && prevSid !== dto.live.sid) {
    expandedClusterPanels.clear()
    expandedActivityDetails.clear()
    expandedClusterFilters.clear()
  }
  lastBootHadNoProvider = Boolean(dto.noProvider)
  if (dto.appVersion?.trim()) desktopAppVersion = dto.appVersion.trim()
  if (dto.uiPrefs) {
    let sidebarPrefChanged = false
    if (
      !hasLocalSidebarWidth &&
      typeof dto.uiPrefs.sidebarWidth === "number" &&
      Number.isFinite(dto.uiPrefs.sidebarWidth)
    ) {
      sidebarWidth = Math.max(
        SIDEBAR_MIN_WIDTH,
        Math.min(SIDEBAR_MAX_WIDTH, Math.round(dto.uiPrefs.sidebarWidth)),
      )
      hasLocalSidebarWidth = true
      try {
        localStorage.setItem(STORAGE_SIDEBAR_WIDTH, String(sidebarWidth))
      } catch {}
      sidebarPrefChanged = true
    }
    if (!hasLocalSidebarOpen && typeof dto.uiPrefs.sidebarOpen === "boolean") {
      sidebarOpen = dto.uiPrefs.sidebarOpen
      hasLocalSidebarOpen = true
      try {
        localStorage.setItem(STORAGE_SIDEBAR_OPEN, sidebarOpen ? "true" : "false")
      } catch {}
      sidebarPrefChanged = true
    }
    if (sidebarPrefChanged) {
      applySidebarWidth(sidebarWidth)
      // Pref tersimpan bisa berasal dari lebar lama; auto tetap yang menentukan
      // state akhir pada lebar jendela saat ini.
      syncSidebarAutoLayout()
      syncSidebarLayout()
    }
  }
  hydrateFromSessionState(state, dto)
  syncStaticLangUi()
  syncSettingsAppVersionUi()
  if (dto.meta) cachedMeta = dto.meta
  if (dto.sessions) cachedSessions = dto.sessions
  if (Array.isArray(dto.recentWorkspaces)) cachedRecentWorkspaces = dto.recentWorkspaces
  if (Array.isArray(dto.hiddenProjects)) cachedHiddenProjects = dto.hiddenProjects
  lastStopAttemptSid = ""
  lastStopAttemptAt = 0
  const basePromptSeed = Array.isArray(dto.promptHistory)
    ? [...dto.promptHistory, ...(mergePromptHistory ? promptHistory : [])]
    : mergePromptHistory
      ? promptHistory
      : []
  promptHistory = collectPromptHistory(state, basePromptSeed)
  if (dto.readOnlyWatch?.mode === "cli-active") {
    const curStored = dto.sessions?.stored.find((s) => s.sid === dto.live.sid)
    lastWatchedSnapshotSig = `${curStored?.updatedAt ?? 0}:${curStored?.turnCount ?? 0}:${dto.readOnlyWatch.running ? 1 : 0}:${dto.readOnlyWatch.pid ?? ""}`
  } else {
    lastWatchedSnapshotSig = ""
  }
  renderWatchBanner()
}

async function openSessionFromSidebar(sid: string, targetCwd?: string, forceReload = false): Promise<void> {
  if (!sid) return
  const sessionCwd =
    targetCwd?.trim() || cachedSessions?.stored.find((s) => s.sid === sid)?.cwd?.trim() || ""
  const curCwd = state.live?.cwd ?? state.daemon?.cwd
  const crossWorkspace = Boolean(sessionCwd && !sameWorkspaceCwd(sessionCwd, curCwd))
  if (forceReload || sid !== state.live?.sid || crossWorkspace) {
    const myEpoch = ++activeSwitchEpoch
    expectedSwitchSid = sid
    setSidebarLoadingTarget({ sid })
    switchingSessionDepth++
    try {
      // Sesi lintas proyek harus membuka workspace daemon tujuan agar cwd & judul jendela ikut berpindah.
      const dto = crossWorkspace
        ? await rpc.request.openWorkspace({ cwd: sessionCwd, resumeId: sid })
        : await rpc.request.openSession({ resumeId: sid })
      if (dto.superseded || myEpoch !== activeSwitchEpoch) return
      ensureProjectExpanded(dto.live.cwd)
      applySessionSnapshot(dto)
      schedulePostSnapshotTranscriptRender(dto.live.sid)
      renderFooter()
      renderWatchBanner()
      renderSidebarSessionsList()
      renderRuntimeDialogs()
      if (!dto.meta) void refreshWorkspaceMeta()
      if (!dto.sessions) void refreshSidebarSessions()
    } catch (e) {
      if (myEpoch !== activeSwitchEpoch) return
      toastError(e, tr("Gagal membuka sesi terpilih", "Failed to open selected session"))
      return
    } finally {
      switchingSessionDepth--
      if (myEpoch === activeSwitchEpoch) {
        expectedSwitchSid = null
        setSidebarLoadingTarget(null)
      }
    }
  }
  elComposer.focus()
}

async function pickAndOpenWorkspaceFolder(): Promise<void> {
  if (projectPickerOpen) return
  projectPickerOpen = true
  elSidebarAddProject.disabled = true
  const myEpoch = ++activeSwitchEpoch
  switchingSessionDepth++
  try {
    const res = await rpc.request.pickWorkspaceFolder()
    if (res.cancelled || !res.state || res.state.superseded || myEpoch !== activeSwitchEpoch) {
      return
    }
    ensureProjectExpanded(res.state.live.cwd)
    applySessionSnapshot(res.state)
    activeModal = null
    renderModal()
    schedulePostSnapshotTranscriptRender(res.state.live.sid)
    renderFooter()
    renderSidebarSessionsList()
    renderRuntimeDialogs()
    if (!res.state.meta) void refreshWorkspaceMeta()
    if (!res.state.sessions) void refreshSidebarSessions()
    if (res.state.noProvider) {
      showToast(
        tr(
          "Belum ada provider aktif — tambahkan provider & model dulu",
          "No active provider yet — add a provider & model first",
        ),
        5_000,
      )
      void openSettings("models")
      return
    }
    showToast(`${tr("Proyek dibuka", "Project opened")}: ${splitWorkspacePath(res.state.live.cwd).name}`)
  } catch (e) {
    if (myEpoch !== activeSwitchEpoch) return
    toastError(e, tr("Gagal membuka folder workspace", "Failed to open workspace folder"))
  } finally {
    switchingSessionDepth--
    projectPickerOpen = false
    elSidebarAddProject.disabled = false
  }
}

function layoutResponsiveFooter(): void {
  const avail = elFooter.clientWidth
  if (avail <= 0) return

  for (const id of FOOTER_HIDE_ORDER) {
    document.getElementById(id)?.classList.remove("f-hidden-item")
  }
  elFooter.classList.remove("f-compact-model", "f-overflow")

  if (elFooter.scrollWidth <= avail + 1) return

  for (const id of FOOTER_HIDE_ORDER) {
    if (id === "f-model") {
      elFooter.classList.add("f-compact-model")
      if (elFooter.scrollWidth <= avail + 1) break
    }
    document.getElementById(id)?.classList.add("f-hidden-item")
    if (elFooter.scrollWidth <= avail + 1) break
  }
  // Fallback terlihat: jangan biarkan sisa konten terpotong seolah-olah utuh.
  if (elFooter.scrollWidth > avail + 1) elFooter.classList.add("f-overflow")
}

function renderAttachments(): void {
  if (attachedFiles.length === 0) {
    elAttachments.classList.add("hidden")
    elAttachments.innerHTML = ""
    return
  }
  elAttachments.classList.remove("hidden")
  elAttachments.innerHTML = attachedFiles
    .map((file, idx) => {
      const name = file.name
      return `<span class="attach-chip" title="${escapeHtml(name)}">${attachmentIconHtml(name)}<span class="attach-name">${escapeHtml(name)}</span><button type="button" class="attach-rm" data-rm-file="${idx}" title="Hapus lampiran">${biIcon("x-lg")}</button></span>`
    })
    .join("")
}

function discardAttachmentSelections(files: readonly DesktopAttachmentSelectionDto[]): void {
  for (const file of files) {
    void rpc.request.discardAttachment({ sid: file.sid, selectionId: file.selectionId }).catch(() => {})
  }
}

function appendAttachmentSelections(files: readonly DesktopAttachmentSelectionDto[], expectedSid: string): boolean {
  if (files.length === 0) return true
  if (state.live?.sid !== expectedSid || files.some((file) => file.sid !== expectedSid)) {
    discardAttachmentSelections(files)
    showToast(tr("Sesi berubah; pilih lampiran lagi", "Session changed; attach the files again"))
    return false
  }
  const combined = [...attachedFiles, ...files]
  const quotaError = validateAttachmentSizes(combined.map((file) => file.sizeBytes))
  if (quotaError) {
    discardAttachmentSelections(files)
    toastError(quotaError)
    return false
  }
  const byId = new Map<string, DesktopAttachmentSelectionDto>()
  for (const file of combined) byId.set(file.selectionId, file)
  attachedFiles = [...byId.values()]
  renderAttachments()
  renderSendStopBtn()
  return true
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer)
  let binary = ""
  const chunkSize = 0x6000 // kelipatan tiga agar setiap potongan tetap sejajar encoding Base64.
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const chunk = bytes.subarray(offset, Math.min(bytes.length, offset + chunkSize))
    binary += String.fromCharCode(...chunk)
  }
  return btoa(binary)
}

function attachmentIconHtml(name: string): string {
  const ext = name.includes(".") ? name.slice(name.lastIndexOf(".")).toLowerCase() : ""
  if ([".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".svg", ".avif"].includes(ext)) {
    return biIcon("image")
  }
  if (ext === ".pdf") return biIcon("file-earmark-pdf")
  if ([".zip", ".7z", ".rar", ".tar", ".gz"].includes(ext)) return biIcon("file-earmark-zip")
  if ([".ts", ".tsx", ".js", ".jsx", ".json", ".py", ".rs", ".go", ".css", ".html", ".md"].includes(ext)) {
    return biIcon("file-earmark-code")
  }
  return biIcon("file-earmark")
}

function buildActivityClusterHtml(turn: DesktopTurnView, cluster: TurnActivityCluster): string {
  const hasThinking = cluster.thinkingTexts.length > 0
  const hasTools = cluster.rootTools.length > 0
  const hasSubagent = cluster.subagents.length > 0 || cluster.childTools.length > 0
  if (!hasThinking && !hasTools && !hasSubagent) return ""

  const isEn = state.lang === "en"
  const clusterKey = `${turn.turnId}:${cluster.index}`
  let openTab = expandedClusterPanels.get(clusterKey) ?? null
  if (openTab === "thinking" && !hasThinking) openTab = null
  if (openTab === "tools" && !hasTools) openTab = null
  if (openTab === "subagent" && !hasSubagent) openTab = null

  const chips: string[] = []

  if (hasThinking) {
    const isOpen = openTab === "thinking"
    chips.push(
      `<button type="button" class="act-chip act-chip-think${isOpen ? " open" : ""}" data-toggle-cluster="${escapeHtml(clusterKey)}" data-cluster-tab="thinking" aria-expanded="${isOpen ? "true" : "false"}">` +
        biIcon(isOpen ? "chevron-down" : "chevron-right", "act-chip-chev") +
        `<span class="act-chip-text">${isEn ? "Thinking" : "Berpikir"}</span>` +
        `</button>`,
    )
  }

  if (hasTools) {
    // Chip ringkas per kategori (selaras CLI); nama tool mentah hanya di tooltip/aria.
    const nameCounts = new Map<string, number>()
    for (const item of cluster.rootTools) {
      nameCounts.set(item.name, (nameCounts.get(item.name) ?? 0) + 1)
    }
    const recapLabel = [...nameCounts.entries()].map(([name, count]) => `${count} ${name}`).join(", ")
    const toolSummary = summarizeToolGroup(cluster.rootTools)
    const issueFailCount = toolSummary.failedCount + toolSummary.deniedCount
    const unconfirmedCount = cluster.rootTools.filter((a) => a.outcome === "timeout_unknown").length
    const partHtml = (count: number, label: string, index: number, extra = ""): string =>
      `<span class="tool-recap-part${extra}">${index > 0 ? `<span class="tool-recap-sep">·</span>` : ""}<span class="tool-recap-num">${count}</span><span class="tool-recap-cat">${escapeHtml(label)}</span></span>`
    let catHtml = toolSummary.categoryParts
      .map((p, index) => partHtml(p.count, formatCompactCategoryLabel(p.category, state.lang), index))
      .join("")
    const extraIndex = toolSummary.categoryParts.length
    if (issueFailCount > 0) {
      catHtml += partHtml(issueFailCount, isEn ? "failed" : "gagal", extraIndex, " tool-recap-issue")
    } else if (unconfirmedCount > 0) {
      catHtml += partHtml(unconfirmedCount, isEn ? "unconfirmed" : "belum pasti", extraIndex, " tool-recap-warn")
    }
    const isOpen = openTab === "tools"
    chips.push(
      `<button type="button" class="act-chip act-chip-tools${isOpen ? " open" : ""}" data-toggle-cluster="${escapeHtml(clusterKey)}" data-cluster-tab="tools" aria-expanded="${isOpen ? "true" : "false"}" aria-label="${escapeHtml(recapLabel)}" title="${escapeHtml(recapLabel)}">` +
        biIcon(isOpen ? "chevron-down" : "chevron-right", "act-chip-chev") +
        `<span class="act-chip-text"><span class="tool-recap-categories">${catHtml}</span></span>` +
        `</button>`,
    )
  }

  if (hasSubagent) {
    const subCount = Math.max(cluster.subagents.length, cluster.childTools.length > 0 ? 1 : 0)
    const childCount = cluster.childTools.length
    const subRunning =
      cluster.subagents.some((a) => a.status === "running") || cluster.childTools.some((a) => a.status === "running")
    const subFailedCount = [...cluster.subagents, ...cluster.childTools].filter(
      (a) => a.status === "failed" || a.status === "denied",
    ).length
    const subIconHtml = subRunning
      ? biIcon("stars", "act-chip-status subagent-sparkle")
      : ""
    const childWord = isEn ? "child tool" : "alat anak"
    const baseSubLabel =
      childCount > 0 ? `${subCount} subagent · ${childCount} ${childWord}` : `${subCount} subagent`
    const subLabel =
      subFailedCount > 0 ? `${baseSubLabel} · ${subFailedCount} ${isEn ? "failed" : "gagal"}` : baseSubLabel
    const isOpen = openTab === "subagent"
    chips.push(
      `<button type="button" class="act-chip act-chip-sub${isOpen ? " open" : ""}" data-toggle-cluster="${escapeHtml(clusterKey)}" data-cluster-tab="subagent" aria-expanded="${isOpen ? "true" : "false"}">` +
        biIcon(isOpen ? "chevron-down" : "chevron-right", "act-chip-chev") +
        subIconHtml +
        `<span class="act-chip-text">${escapeHtml(subLabel)}</span>` +
        `</button>`,
    )
  }

  let panelHtml = ""
  if (openTab) {
    const expandKey = `${clusterKey}:${openTab}`
    if (openTab === "thinking") {
      panelHtml =
        `<div class="turn-expand-panel" data-expand-scroll="${escapeHtml(expandKey)}">` +
        `<div class="turn-expand-think">${escapeHtml(cluster.thinkingTexts.join("\n\n"))}</div>` +
        `</div>`
    } else if (openTab === "tools") {
      const isBad = (a: DesktopActivityItem): boolean =>
        a.status === "failed" ||
        a.status === "denied" ||
        a.outcome === "failure" ||
        a.outcome === "timeout_unknown"
      const badCount = cluster.rootTools.filter(isBad).length
      let filterMode = expandedClusterFilters.get(clusterKey) ?? "all"
      if (filterMode === "failed" && badCount === 0) filterMode = "all"
      const visibleTools = filterMode === "failed" ? cluster.rootTools.filter(isBad) : cluster.rootTools
      const filterBtn = (mode: ClusterFilterMode, label: string): string =>
        `<button type="button" class="turn-expand-filter${filterMode === mode ? " active" : ""}" data-cluster-filter="${escapeHtml(clusterKey)}" data-filter-mode="${mode}" aria-pressed="${filterMode === mode ? "true" : "false"}">${label}</button>`
      const barHtml =
        badCount > 0
          ? `<div class="turn-expand-bar">${filterBtn("all", `${isEn ? "All" : "Semua"} (${cluster.rootTools.length})`)}${filterBtn("failed", `${isEn ? "Failed" : "Gagal"} (${badCount})`)}</div>`
          : ""
      panelHtml =
        `<div class="turn-expand-panel" data-expand-scroll="${escapeHtml(expandKey)}">` +
        barHtml +
        `<div class="turn-expand-list">${visibleTools.map((item) => renderActivityRecapHtml(item, clusterKey)).join("")}</div>` +
        `</div>`
    } else {
      const groups = groupSubagentHierarchy(cluster.subagents, cluster.childTools)
      const groupsHtml = groups
        .map((g) => {
          const kids = g.children.length > 0
            ? `<div class="subagent-children">${g.children.map((c) => renderActivityRecapHtml(c, clusterKey)).join("")}</div>`
            : ""
          return `<div class="subagent-group">${g.parent ? renderActivityRecapHtml(g.parent, clusterKey) : ""}${kids}</div>`
        })
        .join("")
      panelHtml =
        `<div class="turn-expand-panel" data-expand-scroll="${escapeHtml(expandKey)}">` +
        `<div class="turn-expand-list">${groupsHtml}</div>` +
        `</div>`
    }
  }

  return (
    `<div class="turn-act-block">` +
    `<div class="turn-act-strip">${chips.join("")}</div>` +
    panelHtml +
    `</div>`
  )
}

function renderTextSegmentHtml(seg: { id: string; text: string }, isTailStreamingText = false): string {
  let html: string
  if (isTailStreamingText) {
    const split = splitCompletedMarkdownPrefix(seg.text)
    if (split) {
      if (streamMdPrefixCacheKey !== split.prefix) {
        streamMdPrefixCacheHtml = renderMarkdownHtml(split.prefix)
        streamMdPrefixCacheKey = split.prefix
      }
      html = streamMdPrefixCacheHtml + renderMarkdownHtml(split.tail)
    } else {
      html = renderMarkdownHtml(seg.text)
    }
  } else {
    html = renderMarkdownHtmlCached(seg.text)
  }
  return `<div class="assistant-md">${html}</div>`
}

let streamMdPrefixCacheKey = ""
let streamMdPrefixCacheHtml = ""

function splitCompletedMarkdownPrefix(raw: string): { prefix: string; tail: string } | null {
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

function safeActivityText(value: string | undefined, max = 360): string {
  if (!value) return ""
  return sanitizeSingleLine(redactErrorSecrets(value)).slice(0, max)
}

function activityStatusLabel(a: DesktopActivityItem, isEn: boolean): string {
  if (a.status === "running") return isEn ? "Running" : "Berjalan"
  if (a.status === "failed" || a.outcome === "failure") return isEn ? "Failed" : "Gagal"
  if (a.status === "denied") return isEn ? "Denied" : "Ditolak"
  if (a.status === "cancelled" || a.outcome === "cancelled") return isEn ? "Cancelled" : "Dibatalkan"
  if (a.status === "interrupted") return isEn ? "Interrupted" : "Terhenti"
  if (a.outcome === "empty") return isEn ? "No result" : "Tanpa hasil"
  if (a.outcome === "timeout_unknown") return isEn ? "Unconfirmed" : "Belum pasti"
  return isEn ? "Succeeded" : "Berhasil"
}

function activityStatusTone(a: DesktopActivityItem): string {
  if (a.status === "denied") return "denied"
  if (a.status === "failed" || a.outcome === "failure") return "failed"
  if (a.status === "running") return "running"
  if (a.outcome === "empty" || a.outcome === "timeout_unknown" || a.outcome === "cancelled") {
    return "neutral"
  }
  if (a.status === "completed" && (!a.outcome || a.outcome === "success")) return "completed"
  return a.status
}

function renderActivityRecapHtml(a: DesktopActivityItem, clusterKey: string): string {
  const isEn = state.lang === "en"
  const expanded = expandedActivityDetails.get(clusterKey)?.has(a.toolCallId) ?? false
  const status = activityStatusLabel(a, isEn)
  const target = safeActivityText(a.target, 220)
  const summary = safeActivityText(a.summary, 240)
  const intent = safeActivityText(a.intent || a.label, 180)
  const detailRows: Array<[string, string]> = []
  detailRows.push([isEn ? "Status" : "Status", status])
  if (intent) detailRows.push([isEn ? "Action" : "Tujuan", intent])
  if (target) detailRows.push([isEn ? "Target" : "Target", target])
  if (summary) detailRows.push([isEn ? "Result" : "Hasil", summary])
  const progress = safeActivityText(a.progressMessage, 240)
  if (progress && a.status === "running") detailRows.push([isEn ? "Progress" : "Progres", progress])
  const reason = safeActivityText(a.errorMessage || a.denyReason, 280)
  if (reason) detailRows.push([isEn ? "Reason" : "Alasan", reason])
  if (a.outcomeCode) detailRows.push([isEn ? "Code" : "Kode", safeActivityText(a.outcomeCode, 64)])
  if (typeof a.durationMs === "number") {
    detailRows.push([isEn ? "Duration" : "Durasi", formatToolDuration(a.durationMs)])
  }
  const paths = [...new Set(a.receiptPaths.map((path) => safeActivityText(path, 220)).filter(Boolean))]
  if (paths.length > 0) detailRows.push([isEn ? "Recorded files" : "File tercatat", paths.join("\n")])
  if (detailRows.length === 1) {
    detailRows.push([
      isEn ? "Details" : "Detail",
      isEn ? "No additional activity details were recorded." : "Tidak ada detail aktivitas tambahan yang terekam.",
    ])
  }
  const visibleTarget = target || summary || intent || (isEn ? "Details unavailable" : "Detail belum tersedia")
  const accessibleLabel = `${safeActivityText(a.name, 100)} · ${status} · ${visibleTarget}`
  const detailId = `activity-detail-${clusterKey}-${a.toolCallId}`
  const statusTone = activityStatusTone(a)
  const detailHtml = expanded
    ? `<div class="tool-recap-detail" id="${escapeHtml(detailId)}">${detailRows
        .map(([label, value]) => {
          const copyable = label === "Target" || label === "File tercatat" || label === "Recorded files"
          const copyBtn = copyable
            ? `<button type="button" class="tool-recap-copy-btn" data-copy-text="${escapeHtml(value)}" title="${isEn ? "Copy" : "Salin"}" aria-label="${isEn ? "Copy" : "Salin"}">${biIcon("copy")}</button>`
            : ""
          return `<div class="tool-recap-detail-row"><span class="tool-recap-detail-label">${escapeHtml(label)}</span><span class="tool-recap-detail-value">${escapeHtml(value)}${copyBtn}</span></div>`
        })
        .join("")}</div>`
    : ""
  const durHtml =
    typeof a.durationMs === "number" && a.status !== "running"
      ? `<span class="tool-recap-dur">${formatToolDuration(a.durationMs)}</span>`
      : ""
  return (
    `<div class="tool-recap-entry">` +
    `<button type="button" class="tool-recap-row" data-toggle-activity-detail="${escapeHtml(clusterKey)}" data-activity-id="${escapeHtml(a.toolCallId)}" aria-expanded="${expanded ? "true" : "false"}"${expanded ? ` aria-controls="${escapeHtml(detailId)}"` : ""} aria-label="${escapeHtml(accessibleLabel)}">` +
    `${biIcon(expanded ? "chevron-down" : "chevron-right", "tool-recap-chevron")}<span class="tool-recap-name">${escapeHtml(safeActivityText(a.name, 100))}</span>` +
    `<span class="tool-recap-row-meta">${escapeHtml(visibleTarget)}</span>${durHtml}` +
    `<span class="tool-recap-status" data-activity-status="${escapeHtml(statusTone)}">${escapeHtml(status)}</span>` +
    `</button>${detailHtml}</div>`
  )
}

function buildTurnInnerHtml(turn: DesktopTurnView): string {
  const isEn = state.lang === "en"
  const turnOrdinal = state.durableTurns.find((record) => record.turnId === turn.turnId)?.ordinal
  const isRewindable = Boolean(
    state.live?.sid && turn.status !== "running" && !turn.optimistic && turnOrdinal !== undefined,
  )
  const undoTitle = isEn ? "Undo from this prompt" : "Undo mulai dari prompt ini"
  const hasUserPrompt = turn.userPrompt.trim().length > 0
  // Jangan pernah merender blok `.user-row` kosong + tombol Salin menggantung bila prompt absen.
  const userHtml = hasUserPrompt
    ? `<div class="user-row">` +
      `<div class="user-prompt-block">` +
      `<div class="user-line"><span class="user-text">${escapeHtml(turn.userPrompt)}</span></div>` +
      `<div class="user-prompt-actions">` +
      `<button type="button" class="user-prompt-action" data-copy-prompt="${turn.turnId}" title="${isEn ? "Copy prompt" : "Salin prompt"}" aria-label="${isEn ? "Copy prompt" : "Salin prompt"}">${biIcon("copy")}</button>` +
      `${isRewindable ? `<button type="button" class="user-prompt-action" data-undo-prompt="${turnOrdinal}" title="${undoTitle}" aria-label="${undoTitle}">${biIcon("arrow-counterclockwise")}</button>` : ""}` +
      `</div></div></div>`
    : ""

  // Render blok tampilan kronologis: rangkaian non-narasi tanpa jeda teks dijadikan 1 baris sejajar.
  // Timer/durasi sengaja TIDAK per-segmen; satu footer turn di bawah jadi sumber tunggal waktu.
  const blocks = buildTurnDisplayBlocks(turn)
  const lastIdx = blocks.length - 1
  const segmentsHtml = blocks
    .map((b, idx) =>
      b.kind === "cluster"
        ? buildActivityClusterHtml(turn, b.cluster)
        : renderTextSegmentHtml(b.seg, turn.status === "running" && idx === lastIdx),
    )
    .join("")

  const turnStatusText =
    turn.errorText ||
    (turn.status === "cancelled"
      ? tr("Turn dibatalkan", "Turn cancelled")
      : "")
  const isLatestTurn = state.turns[state.turns.length - 1]?.turnId === turn.turnId
  const canContinueTurn =
    isLatestTurn &&
    (turn.status === "failed" || turn.status === "cancelled") &&
    turnHasVisibleWork(turn) &&
    state.live?.runState.status !== "RUNNING"
  const errHtml = turnStatusText
    ? `<div class="turn-error-row">` +
      `<div class="turn-error">${biIcon("x-lg")}<span>${escapeHtml(turnStatusText)}</span></div>` +
      `${canContinueTurn ? `<button type="button" class="turn-continue-btn" data-continue-turn="${turn.turnId}">${biIcon("arrow-clockwise")}<span>${isEn ? "Continue" : "Lanjutkan"}</span></button>` : ""}` +
      `</div>`
    : ""
  const hasCopyable = turn.status !== "running" && turn.assistantText.trim().length > 0
  const footerSummary = summarizeTurnFooter(turn, state.lang)
  let footerHtml = ""
  if (turn.status === "running") {
    // Status proses berjalan tidak masuk riwayat chat; ditampilkan di #running-banner atas composer.
    footerHtml = ""
  } else {
    const metaParts: string[] = []
    if (footerSummary.durationMs !== undefined && footerSummary.durationMs > 0) {
      metaParts.push(formatTurnDuration(footerSummary.durationMs))
    }
    const edited = footerSummary.editedFileCount
    if (edited > 0) {
      metaParts.push(
        isEn ? `${edited} ${edited === 1 ? "file" : "files"} edited` : `${edited} berkas diubah`,
      )
    }
    if (hasCopyable || metaParts.length > 0) {
      const copyBtn = hasCopyable
        ? `<button type="button" class="turn-copy-btn" data-copy-turn="${turn.turnId}" title="${isEn ? "Copy full response for this turn" : "Salin seluruh jawaban turn ini"}">${biIcon("copy")}<span>${isEn ? "Copy" : "Salin"}</span></button>`
        : ""
      const metaHtml =
        metaParts.length > 0
          ? `${hasCopyable ? `<span class="turn-footer-meta">·</span>` : ""}<span class="turn-footer-meta">${escapeHtml(metaParts.join(" · "))}</span>`
          : ""
      footerHtml = `<div class="turn-footer">${copyBtn}${metaHtml}</div>`
    }
  }

  return `${userHtml}${segmentsHtml}${errHtml}${footerHtml}`
}

let deferredSelectionRender = false

function selectionIntersectsNode(sel: Selection, node: Node): boolean {
  if (sel.rangeCount === 0) return false
  try {
    return sel.containsNode(node, true)
  } catch {
    return node.contains(sel.anchorNode)
  }
}

function buildWelcomeHtml(): string {
  const isEn = state.lang === "en"
  return (
    `<section class="welcome-empty" data-lang="${state.lang}" aria-label="MiniCode Desktop">` +
    `<div class="welcome-head">` +
    `<img class="welcome-logo" src="./icons/app-icon.svg" width="38" height="38" alt="MiniCode" />` +
    `<div><div class="welcome-title">minicode</div>` +
    `<div class="welcome-sub">${isEn ? "Open a project folder to get started." : "Buka folder proyek untuk mulai."}</div></div>` +
    `</div>` +
    `<div class="welcome-actions">` +
    `<button type="button" class="btn primary welcome-project-btn" data-quick-cmd="project">${biIcon("folder-plus")}<span>${isEn ? "Open project" : "Buka proyek"}</span></button>` +
    `<button type="button" class="btn" data-quick-cmd="models">${biIcon("robot")}<span>${isEn ? "Choose model" : "Pilih model"}</span></button>` +
    `</div></section>`
  )
}

function snapTranscriptToBottomNow(): void {
  lastProgrammaticScrollAt = Date.now()
  elTranscript.scrollTop = elTranscript.scrollHeight
  updateScrollBottomBtn()
}

function beginTranscriptBottomPin(): void {
  pinBottomUntilUserScroll = true
  const seq = ++pinBottomFrameSeq
  snapTranscriptToBottomNow()
  if (typeof requestAnimationFrame === "function") {
    requestAnimationFrame(() => {
      if (seq !== pinBottomFrameSeq || !pinBottomUntilUserScroll) return
      snapTranscriptToBottomNow()
      requestAnimationFrame(() => {
        if (seq !== pinBottomFrameSeq || !pinBottomUntilUserScroll) return
        snapTranscriptToBottomNow()
      })
    })
  }
  setTimeout(() => {
    if (seq !== pinBottomFrameSeq || !pinBottomUntilUserScroll) return
    snapTranscriptToBottomNow()
  }, 90)
}

function renderTranscript(scrollToBottom: boolean): void {
  renderRunningBanner()
  const prevScroll = elTranscript.scrollTop
  if (state.turns.length === 0) {
    for (const m of elTranscript.querySelectorAll(".transcript-history-more")) m.remove()
    const welcome = elTranscript.querySelector<HTMLElement>(".welcome-empty")
    if (!welcome || welcome.dataset.lang !== state.lang) {
      elTranscript.innerHTML = buildWelcomeHtml()
    }
    updateScrollBottomBtn()
    return
  }

  for (const w of elTranscript.querySelectorAll(".welcome-empty")) w.remove()

  const sel = window.getSelection()
  const hasSel = Boolean(sel && !sel.isCollapsed)

  const startIdx = Math.max(0, state.turns.length - visibleTurnsLimit)
  let moreBox = elTranscript.querySelector<HTMLElement>(".transcript-history-more")
  if (startIdx > 0) {
    if (!moreBox) {
      moreBox = document.createElement("div")
      moreBox.className = "transcript-history-more"
    }
    const stepCount = Math.min(TRANSCRIPT_LOAD_STEP, startIdx)
    const label = tr(
      `Tampilkan ${stepCount} dari ${startIdx} pesan sebelumnya`,
      `Show ${stepCount} of ${startIdx} earlier turns`,
    )
    const btnHtml = `<button type="button" class="transcript-load-more-btn" data-load-earlier-turns>${biIcon("chevron-up")}<span>${label}</span></button>`
    if (moreBox.innerHTML !== btnHtml) moreBox.innerHTML = btnHtml
    if (elTranscript.firstElementChild !== moreBox) {
      elTranscript.insertBefore(moreBox, elTranscript.firstChild)
    }
  } else if (moreBox) {
    moreBox.remove()
  }

  const existingById = new Map<string, HTMLElement>()
  for (const child of elTranscript.children) {
    const el = child as HTMLElement
    const tid = el.dataset.turnId
    if (tid) existingById.set(tid, el)
  }

  const offset = startIdx > 0 ? 1 : 0
  const keepIds = new Set<string>()
  for (let i = startIdx; i < state.turns.length; i++) {
    const turn = state.turns[i]!
    const tidKey = String(turn.turnId)
    keepIds.add(tidKey)
    let article = existingById.get(tidKey)
    if (!article) {
      article = document.createElement("article")
      article.className = "turn"
      article.dataset.turnId = tidKey
      article.dataset.rev = ""
    }

    const domIdx = i - startIdx + offset
    const refNode = elTranscript.children[domIdx] ?? null
    if (article.parentElement !== elTranscript || article !== refNode) {
      elTranscript.insertBefore(article, refNode)
    }

    const openPanelsSig = [...expandedClusterPanels.entries()]
      .filter(([k]) => k.startsWith(`${tidKey}:`))
      .map(([k, v]) => `${k}=${v}`)
      .join(",")
    const openDetailsSig = [...expandedActivityDetails.entries()]
      .filter(([k]) => k.startsWith(`${tidKey}:`))
      .map(([k, v]) => `${k}=${[...v].sort().join("+")}`)
      .join(",")
    const openFiltersSig = [...expandedClusterFilters.entries()]
      .filter(([k]) => k.startsWith(`${tidKey}:`))
      .map(([k, v]) => `${k}=${v}`)
      .join(",")
    const continueSig =
      i === state.turns.length - 1 &&
      (turn.status === "failed" || turn.status === "cancelled") &&
      state.live?.runState.status !== "RUNNING"
        ? "1"
        : "0"
    const sig = `${turn.revision}:${state.lang}:${continueSig}:${openPanelsSig}:${openDetailsSig}:${openFiltersSig}`
    if (article.dataset.rev !== sig) {
      if (hasSel && sel && selectionIntersectsNode(sel, article)) {
        deferredSelectionRender = true
        continue
      }
      // Pertahankan posisi scroll internal panel expand yang sedang dibuka agar tidak jitter saat update live.
      const panelScrolls = new Map<string, { top: number; atBottom: boolean }>()
      for (const box of article.querySelectorAll<HTMLElement>("[data-expand-scroll]")) {
        const sid = box.dataset.expandScroll
        if (sid) {
          panelScrolls.set(sid, {
            top: box.scrollTop,
            atBottom: box.scrollHeight - box.scrollTop - box.clientHeight < 12,
          })
        }
      }

      article.innerHTML = buildTurnInnerHtml(turn)
      article.dataset.rev = sig

      for (const box of article.querySelectorAll<HTMLElement>("[data-expand-scroll]")) {
        const sid = box.dataset.expandScroll
        const prev = sid ? panelScrolls.get(sid) : undefined
        if (prev) {
          box.scrollTop = prev.atBottom ? box.scrollHeight : prev.top
        }
      }
    }
  }

  for (const [tid, el] of existingById) {
    if (!keepIds.has(tid)) el.remove()
  }

  if (scrollToBottom || pinBottomUntilUserScroll) {
    snapTranscriptToBottomNow()
    if (scrollToBottom && pinBottomUntilUserScroll) {
      const seq = ++pinBottomFrameSeq
      if (typeof requestAnimationFrame === "function") {
        requestAnimationFrame(() => {
          if (seq === pinBottomFrameSeq && pinBottomUntilUserScroll) snapTranscriptToBottomNow()
        })
      }
    }
  } else {
    lastProgrammaticScrollAt = Date.now()
    elTranscript.scrollTop = prevScroll
    updateScrollBottomBtn()
  }
}

function autoResizeComposer(): void {
  const val = elComposer.value
  const w = elComposer.clientWidth
  if (val === lastComposerVal && w === lastComposerWidth) {
    renderSendStopBtn()
    return
  }
  lastComposerVal = val
  lastComposerWidth = w
  if (!val) {
    elComposer.style.height = "28px"
    renderSendStopBtn()
    return
  }
  elComposer.style.height = "auto"
  const maxH = Math.max(44, Math.min(140, Math.round(window.innerHeight * 0.28)))
  elComposer.style.height = `${Math.min(maxH, Math.max(28, elComposer.scrollHeight))}px`
  renderSendStopBtn()
}

function expandPasteTokens(text: string): string {
  let out = text
  for (const b of pasteBlocks) {
    out = out.split(b.token).join(b.raw)
  }
  return out
}

function updateDropdown(): void {
  const val = elComposer.value
  const pos = elComposer.selectionStart ?? val.length
  const before = val.slice(0, pos)

  const atMatch = before.match(/(?:^|\s)@([^\s]*)$/)
  if (atMatch && cachedMeta?.files) {
    const q = atMatch[1]!.toLowerCase()
    ddItems = cachedMeta.files
      .filter((f) => f.toLowerCase().includes(q))
      .slice(0, 14)
      .map((f) => ({ kind: "file", label: `@${f}`, desc: "file", value: f }))
  } else {
    ddItems = []
  }

  if (ddItems.length === 0) {
    setSmoothVisible(elDropdown, false, 100, () => {
      elDropdown.innerHTML = ""
      updateScrollBottomBtn()
    })
    ddIndex = 0
    updateScrollBottomBtn()
    return
  }
  if (ddIndex >= ddItems.length) ddIndex = 0
  setSmoothVisible(elDropdown, true, 100)
  updateScrollBottomBtn()
  elDropdown.innerHTML = ddItems
    .map((item, idx) => {
      const dev = resolveDeviconForPath(item.value)
      const iconHtml = dev ? renderDeviconImgHtml(dev, 15) : biIcon("file-earmark-text")
      return (
        `<div class="dd-item ${idx === ddIndex ? "active" : ""}" data-dd-idx="${idx}">` +
        `<span class="dd-main">${iconHtml}<span>${escapeHtml(item.label)}</span></span>` +
        `<span class="dd-desc">${escapeHtml(item.desc)}</span></div>`
      )
    })
    .join("")
  elDropdown.querySelector<HTMLElement>(".dd-item.active")?.scrollIntoView({ block: "nearest" })
}

function applyDropdownItem(idx: number): boolean {
  const item = ddItems[idx]
  if (!item) return false
  const val = elComposer.value
  const pos = elComposer.selectionStart ?? val.length
  const before = val.slice(0, pos)
  const after = val.slice(pos)
  const replaced = before.replace(/@([^\s]*)$/, `@${item.value} `)
  elComposer.value = replaced + after
  elComposer.selectionStart = elComposer.selectionEnd = replaced.length
  updateDropdown()
  autoResizeComposer()
  elComposer.focus()
  return true
}

function getPromptRecovery(turn: DesktopTurnView): PendingPromptRecovery {
  const existing = promptRecoveries.get(turn)
  if (existing) return existing
  const recovery: PendingPromptRecovery = {
    prompt: turn.userPrompt,
    attachments: [],
    steers: [],
    restored: false,
  }
  promptRecoveries.set(turn, recovery)
  return recovery
}

function restorePromptToComposer(
  prompt: string,
  attachments: readonly DesktopAttachmentSelectionDto[] = [],
  focus = false,
): void {
  const current = elComposer.value
  const selectionStart = elComposer.selectionStart ?? current.length
  const selectionEnd = elComposer.selectionEnd ?? selectionStart
  let prefixLength = 0
  if (prompt.trim() && current.trim() !== prompt.trim() && !current.startsWith(`${prompt}\n\n`)) {
    const separator = current.length > 0 ? "\n\n" : ""
    elComposer.value = `${prompt}${separator}${current}`
    prefixLength = prompt.length + separator.length
  }
  if (attachments.length > 0) {
    const byId = new Map<string, DesktopAttachmentSelectionDto>()
    for (const file of [...attachments, ...attachedFiles]) byId.set(file.selectionId, file)
    attachedFiles = [...byId.values()]
    renderAttachments()
  }
  autoResizeComposer()
  updateDropdown()
  const cursorStart = prefixLength > 0 ? selectionStart + prefixLength : selectionStart
  const cursorEnd = prefixLength > 0 ? selectionEnd + prefixLength : selectionEnd
  elComposer.setSelectionRange(cursorStart, cursorEnd)
  if (focus) elComposer.focus()
}

function setFailureBannerFromError(
  error: unknown,
  fallback: string,
  opts?: { prompt?: string; canRetry?: boolean },
): void {
  const friendly = formatFriendlyError(error, { lang: state.lang, fallback })
  state.failureBanner = {
    message: friendly.summary,
    ...(friendly.hint ? { hint: friendly.hint } : {}),
    ...(opts?.prompt ? { prompt: opts.prompt } : {}),
    canRetry: opts?.canRetry ?? true,
  }
  renderFailureBanner()
}

function newSubmitIdempotencyKey(): string {
  const c: Crypto | undefined = globalThis.crypto
  if (c && typeof c.randomUUID === "function") return c.randomUUID()
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`
}

/**
 * Key submit per logical kirim; retry submit ambigu (respons jaringan hilang) dengan
 * sid+prompt identik memakai ulang key yang sama sehingga daemon menolak duplikat turn.
 */
function submitIdempotencyKeyFor(sid: string, prompt: string): string {
  if (
    lastAmbiguousSubmit &&
    lastAmbiguousSubmit.sid === sid &&
    lastAmbiguousSubmit.prompt === prompt &&
    Date.now() - lastAmbiguousSubmit.at <= AMBIGUOUS_SUBMIT_TTL_MS
  ) {
    return lastAmbiguousSubmit.key
  }
  lastAmbiguousSubmit = null
  return newSubmitIdempotencyKey()
}

const PENDING_STOP_FLUSH_MS = 400
const PENDING_STOP_TTL_MS = 15_000

function clearPendingStopRetry(): void {
  if (pendingStopRetryTimer) {
    clearTimeout(pendingStopRetryTimer)
    pendingStopRetryTimer = null
  }
}

/**
 * Stop yang diminta saat submit masih in-flight tidak dibuang: dicoba ulang sampai
 * run terlihat RUNNING, run berakhir, atau TTL habis (dengan peringatan ke user).
 */
function schedulePendingStopFlush(sid: string): void {
  clearPendingStopRetry()
  const deadline = Date.now() + PENDING_STOP_TTL_MS
  const tick = (): void => {
    pendingStopRetryTimer = null
    if (pendingStopAfterSubmitSid !== sid) return
    const live = state.live
    if (live?.sid === sid && live.runState.status === "RUNNING") {
      pendingStopAfterSubmitSid = ""
      void requestStopActiveRun()
      return
    }
    if (
      live?.sid === sid &&
      (live.runState.status === "COMPLETED" ||
        live.runState.status === "FAILED" ||
        live.runState.status === "INTERRUPTED")
    ) {
      // Run berakhir cepat; stop tidak lagi diperlukan.
      pendingStopAfterSubmitSid = ""
      return
    }
    if (Date.now() >= deadline) {
      pendingStopAfterSubmitSid = ""
      showToast(
        tr("Stop tidak terkirim — tidak ada proses berjalan di sesi ini", "Stop was not sent — no running process in this session"),
        3_000,
        "warn",
      )
      return
    }
    pendingStopRetryTimer = setTimeout(tick, PENDING_STOP_FLUSH_MS)
    pendingStopRetryTimer.unref?.()
  }
  pendingStopRetryTimer = setTimeout(tick, PENDING_STOP_FLUSH_MS)
  pendingStopRetryTimer.unref?.()
}

/** Daemon putus di tengah turn: event terminal tak akan datang, pulihkan prompt dari jalur status. */
function recoverPromptsAfterDaemonLoss(): void {
  if (!state.live) return
  for (let i = state.turns.length - 1; i >= 0; i--) {
    const turn = state.turns[i]!
    const recovery = promptRecoveries.get(turn)
    if (!recovery || recovery.restored) continue
    const prompts = [recovery.prompt, ...recovery.steers.map((item) => item.prompt)].filter(
      (value) => value.trim().length > 0,
    )
    const prompt = prompts.join("\n\n") || turn.userPrompt.trim()
    if (!prompt && recovery.attachments.length === 0) continue
    recovery.restored = true
    restorePromptToComposer(prompt, recovery.attachments)
    turn.promptRestored = true
    // Turn tanpa visible work tidak ditumpuk di transkrip; banner memberi jalur retry.
    if (!turnHasVisibleWork(turn)) removeTurnById(state, turn.turnId)
    state.failureBanner = {
      message: tr(
        "Koneksi daemon terputus saat proses berjalan. Prompt dikembalikan; kirim ulang aman dari duplikat turn.",
        "Daemon connection dropped mid-run. Your prompt was restored; resending is safe from duplicate turns.",
      ),
      ...(prompt ? { prompt } : {}),
      canRetry: true,
    }
    renderFailureBanner()
    return
  }
}

function recoverPromptAfterTerminalTurn(type: string, turnId: number): void {
  const turn = state.turns.find((item) => item.turnId === turnId)
  if (!turn) return
  const recovery = getPromptRecovery(turn)
  if (type === "turn.completed" || recovery.restored) return

  if (turnHasVisibleWork(turn)) return

  const prompts = [recovery.prompt, ...recovery.steers.map((item) => item.prompt)].filter(
    (value) => value.trim().length > 0,
  )
  const prompt = prompts.join("\n\n") || turn.userPrompt.trim()
  if (prompt || recovery.attachments.length > 0) {
    recovery.restored = true
    restorePromptToComposer(prompt, recovery.attachments)
    turn.promptRestored = true
  }
  // Turn gagal/dibatalkan tanpa output dihapus dari transkrip agar histori tidak menumpuk sampah;
  // pesan error ditampilkan di satu banner sementara di atas composer.
  removeTurnById(state, turnId)
  if (type === "turn.failed" || turn.errorText) {
    state.failureBanner = {
      message: turn.errorText || tr("Permintaan gagal diproses.", "Request failed."),
      ...(prompt ? { prompt } : {}),
      canRetry: Boolean(prompt || recovery.attachments.length > 0),
    }
    renderFailureBanner()
  }
}

async function submitDirectPromptText(text: string): Promise<void> {
  const raw = text.trim()
  if (!raw || !state.live?.sid || state.live.runState.status === "RUNNING") return
  state.failureBanner = null
  renderFailureBanner()
  promptHistory.push(raw)
  historyCursor = -1
  const optimisticTurn = pushOptimisticUserTurn(state, raw)
  promptRecoveries.set(optimisticTurn, {
    prompt: raw,
    attachments: [],
    steers: [],
    restored: false,
  })
  renderTranscript(true)
  renderSidebarSessionsList()
  renderSendStopBtn()
  const directSubmitSid = state.live.sid
  const directIdemKey = submitIdempotencyKeyFor(directSubmitSid, raw)
  try {
    const res = await rpc.request.submitPrompt({
      sid: directSubmitSid,
      prompt: raw,
      idempotencyKey: directIdemKey,
    })
    if (lastAmbiguousSubmit?.key === directIdemKey) lastAmbiguousSubmit = null
    if (!res.ok) {
      if (optimisticTurn.optimistic) dropOptimisticUserTurn(state)
      renderTranscript(false)
      renderSidebarSessionsList()
      setFailureBannerFromError(
        res.error ?? tr("Pengiriman ditolak", "Submission rejected"),
        tr("Gagal mengirim pesan", "Failed to send message"),
        { prompt: raw, canRetry: true },
      )
    } else if (res.mentionNotes?.length) {
      showToast(res.mentionNotes.join(" · "))
    }
  } catch (e) {
    // Ambigu: daemon mungkin sudah accept; simpan key agar retry tidak menduplikasi turn.
    lastAmbiguousSubmit = { sid: directSubmitSid, prompt: raw, key: directIdemKey, at: Date.now() }
    if (optimisticTurn.optimistic) dropOptimisticUserTurn(state)
    renderTranscript(false)
    renderSidebarSessionsList()
    setFailureBannerFromError(e, tr("Gagal mengirim pesan", "Failed to send message"), {
      prompt: raw,
      canRetry: true,
    })
  }
}

async function submitComposer(): Promise<void> {
  if (submitPending) return
  if (state.readOnlyWatch) {
    showToast(
      tr(
        "Sesi sedang dalam mode pantau baca-saja.",
        "Session is currently in read-only watch mode.",
      ),
      2_000,
    )
    return
  }
  const raw = expandPasteTokens(elComposer.value).trim()
  if (!raw && attachedFiles.length === 0) {
    showToast(
      state.live?.runState.status === "RUNNING"
        ? tr(
            "Ketik pesan untuk mengarahkan langkah berikutnya",
            "Type a message to steer the next step",
          )
        : tr("Tulis pesan dulu sebelum mengirim", "Write a message before sending"),
      1_800,
      "warn",
    )
    return
  }

  if (!state.live?.sid) {
    if (lastBootHadNoProvider) {
      showToast(
        tr(
          "Tambahkan provider & model dulu sebelum mengirim pesan",
          "Add a provider & model before sending a message",
        ),
        3_500,
      )
      void openSettings("models")
    } else {
      showToast(tr("Sesi workspace belum siap", "Workspace session is not ready yet"))
    }
    return
  }
  if (attachedFiles.some((file) => file.sid !== state.live?.sid)) {
    showToast(
      tr(
        "Lampiran dibuat di sesi lain; hapus lalu lampirkan ulang di sesi ini",
        "These attachments belong to another session; remove and attach them again here",
      ),
      3_500,
    )
    return
  }

  if (state.live.runState.status === "RUNNING") {
    if (!raw) {
      showToast(
        tr(
          "Kirim atau lepas lampiran setelah proses selesai",
          "Send or remove attachments after the current run finishes",
        ),
        2_500,
      )
      return
    }
    const runningTurn = [...state.turns].reverse().find((turn) => turn.status === "running")
    const recovery = runningTurn ? getPromptRecovery(runningTurn) : undefined
    const steerAttempt = { prompt: raw }
    recovery?.steers.push(steerAttempt)
    promptHistory.push(raw)
    historyCursor = -1
    elComposer.value = ""
    pasteBlocks = []
    autoResizeComposer()
    updateDropdown()
    renderSendStopBtn()
    try {
      const res = await rpc.request.steerTurn({ sid: state.live.sid, text: raw })
      if (!res.steered) {
        if (recovery) {
          const idx = recovery.steers.indexOf(steerAttempt)
          if (idx >= 0) recovery.steers.splice(idx, 1)
        }
        if (!recovery?.restored) restorePromptToComposer(raw)
      }
      showToast(
        res.steered
          ? attachedFiles.length > 0
            ? tr(
                "Steer disisipkan (lampiran disimpan untuk turn berikutnya)",
                "Steer queued (attachments kept for the next turn)",
              )
            : tr("Steer disisipkan ke step berikutnya", "Steer queued for the next step")
          : (res.refusal ?? tr("Gagal menyisipkan steer", "Failed to queue steer")),
      )
    } catch (e) {
      if (recovery) {
        const idx = recovery.steers.indexOf(steerAttempt)
        if (idx >= 0) recovery.steers.splice(idx, 1)
      }
      if (!recovery?.restored) restorePromptToComposer(raw)
      toastError(e, tr("Gagal menyisipkan steer", "Failed to queue steer"))
    }
    return
  }

  state.failureBanner = null
  renderFailureBanner()
  promptHistory.push(raw)
  historyCursor = -1
  const files = [...attachedFiles]
  elComposer.value = ""
  pasteBlocks = []
  attachedFiles = []
  renderAttachments()
  autoResizeComposer()
  updateDropdown()

  const submitSid = state.live.sid
  const optimisticTurn = pushOptimisticUserTurn(state, raw)
  promptRecoveries.set(optimisticTurn, {
    prompt: raw,
    attachments: files,
    steers: [],
    restored: false,
  })
  syncTurnTimer()
  renderTranscript(true)
  renderFooter()
  renderSidebarSessionsList()
  renderSendStopBtn()

  submitInFlightSid = submitSid
  submitPending = true
  renderSendStopBtn()
  const idemKey = submitIdempotencyKeyFor(submitSid, raw)
  try {
    const res = await rpc.request.submitPrompt({
      sid: submitSid,
      prompt: raw,
      idempotencyKey: idemKey,
      ...(files.length > 0 ? { attachmentSelectionIds: files.map((file) => file.selectionId) } : {}),
    })
    if (submitInFlightSid === submitSid) submitInFlightSid = ""
    if (lastAmbiguousSubmit?.key === idemKey) lastAmbiguousSubmit = null
    if (!res.ok) {
      if (pendingStopAfterSubmitSid === submitSid) {
        pendingStopAfterSubmitSid = ""
        clearPendingStopRetry()
      }
      if (optimisticTurn.optimistic) {
        const recovery = promptRecoveries.get(optimisticTurn)
        if (recovery) recovery.restored = true
        dropOptimisticUserTurn(state)
        restorePromptToComposer(raw, files)
      }
      syncTurnTimer()
      renderTranscript(false)
      renderFooter()
      renderSidebarSessionsList()
      renderSendStopBtn()
      setFailureBannerFromError(
        res.error ?? tr("Pengiriman ditolak", "Submission rejected"),
        tr("Gagal mengirim pesan", "Failed to send message"),
        { prompt: raw, canRetry: true },
      )
    } else {
      if (res.mentionNotes?.length) showToast(res.mentionNotes.join(" · "))
      if (pendingStopAfterSubmitSid === submitSid) {
        schedulePendingStopFlush(submitSid)
      }
    }
  } catch (e) {
    if (submitInFlightSid === submitSid) submitInFlightSid = ""
    // Ambigu: daemon mungkin sudah accept; simpan key agar retry tidak menduplikasi turn.
    lastAmbiguousSubmit = { sid: submitSid, prompt: raw, key: idemKey, at: Date.now() }
    if (pendingStopAfterSubmitSid === submitSid) {
      pendingStopAfterSubmitSid = ""
      clearPendingStopRetry()
    }
    if (optimisticTurn.optimistic) {
      const recovery = promptRecoveries.get(optimisticTurn)
      if (recovery) recovery.restored = true
      dropOptimisticUserTurn(state)
      restorePromptToComposer(raw, files)
    }
    syncTurnTimer()
    renderTranscript(false)
    renderFooter()
    renderSidebarSessionsList()
    setFailureBannerFromError(e, tr("Gagal mengirim pesan", "Failed to send message"), {
      prompt: raw,
      canRetry: true,
    })
  } finally {
    submitPending = false
    renderSendStopBtn()
  }
}

async function startNewSession(): Promise<void> {
  if (!state.daemon?.cwd) return
  const myEpoch = ++activeSwitchEpoch
  switchingSessionDepth++
  try {
    const dto = await rpc.request.openSession({ createNew: true })
    if (dto.superseded || myEpoch !== activeSwitchEpoch) return
    applySessionSnapshot(dto, true)
    schedulePostSnapshotTranscriptRender(dto.live.sid)
    renderFooter()
    renderSidebarSessionsList()
    if (!dto.meta) void refreshWorkspaceMeta()
    if (!dto.sessions) void refreshSidebarSessions()
    showToast(tr("Sesi baru siap", "New session ready"))
    elComposer.focus()
  } catch (e) {
    if (myEpoch !== activeSwitchEpoch) return
    toastError(e, tr("Gagal membuat sesi baru", "Failed to create new session"))
  } finally {
    switchingSessionDepth--
  }
}

async function doRewind(action: "undo" | "redo", turnOrdinal?: number): Promise<void> {
  if (!state.live?.sid) return
  switchingSessionDepth++
  try {
    const res = await rpc.request.rewindTurn({
      sid: state.live.sid,
      action,
      ...(turnOrdinal !== undefined ? { turnOrdinal } : {}),
    })
    if (!res.ok || !res.state) {
      toastError(res.error, tr(`Gagal menjalankan ${action}`, `Failed to run ${action}`))
      return
    }
    ensureProjectExpanded(res.state.live.cwd)
    applySessionSnapshot(res.state)
    if (action === "undo" && res.prompt !== undefined) {
      restorePromptToComposer(res.prompt, [], true)
    }
    activeModal = null
    renderModal()
    renderTranscript(true)
    renderFooter()
    renderSidebarSessionsList()
    if (!res.state.meta) void refreshWorkspaceMeta()
    const files = res.restoredFiles?.length ?? 0
    showToast(
      tr(
        `${action.toUpperCase()} selesai (${files} file dipulihkan)`,
        `${action.toUpperCase()} completed (${files} files restored)`,
      ),
    )
  } catch (e) {
    toastError(e, tr(`Gagal menjalankan ${action}`, `Failed to run ${action}`))
  } finally {
    switchingSessionDepth--
  }
}

function copyLastAssistant(): void {
  const last = [...state.turns].reverse().find((t) => t.assistantText.trim().length > 0)
  if (!last) {
    showToast(tr("Belum ada jawaban asisten untuk disalin", "No assistant response to copy yet"))
    return
  }
  void navigator.clipboard
    .writeText(last.assistantText)
    .then(() => showToast(tr("Disalin ke clipboard", "Copied to clipboard")))
    .catch((e) => toastError(e, tr("Gagal menyalin ke clipboard", "Failed to copy to clipboard")))
}

function clearTranscriptView(): void {
  state.turns = []
  renderTranscript(true)
}

async function toggleWorkMode(): Promise<void> {
  if (!state.live?.sid) {
    showToast(tr("Sesi workspace belum siap", "Workspace session is not ready yet"), 1_800, "warn")
    return
  }
  // Satu toggle dalam satu waktu: dua Tab cepat tidak boleh menghitung
  // `next` dari state yang sama lalu mengirim RPC paralel (UDSK-9).
  if (modeToggleInFlight) return
  modeToggleInFlight = true
  const next = state.live.workMode === "BUILD" ? "DISCUSS" : "BUILD"
  try {
    const res = await rpc.request.setMode({ sid: state.live.sid, workMode: next })
    if (res.ok && res.live) {
      state.live = res.live
      renderFooter()
      const modeLabel =
        res.live.workMode === "BUILD"
          ? tr("Mode kerja: Bangun", "Work mode: Build")
          : tr("Mode kerja: Diskusi", "Work mode: Discuss")
      showToast(modeLabel, 2_000)
    } else if (res.error) toastError(res.error)
  } catch (e) {
    toastError(e, tr("Gagal mengubah WorkMode", "Failed to switch WorkMode"))
  } finally {
    modeToggleInFlight = false
  }
}

async function togglePermissionMode(): Promise<void> {
  if (!state.live?.sid) {
    showToast(tr("Sesi workspace belum siap", "Workspace session is not ready yet"), 1_800, "warn")
    return
  }
  if (modeToggleInFlight) return
  modeToggleInFlight = true
  const current = state.live.permissionMode
  let next: "auto" | "ask"
  if (current === "auto") next = "ask"
  else if (current === "ask") next = "auto"
  else if (current === "unrestricted") next = "ask"
  else {
    showToast(
      tr(
        "Mode akses saat ini hanya bisa diubah di Pengaturan",
        "Tool access mode can only be changed in Settings",
      ),
      2_000,
    )
    modeToggleInFlight = false
    return
  }
  try {
    const res = await rpc.request.setMode({
      sid: state.live.sid,
      permissionMode: next,
    })
    if (res.ok && res.live) {
      state.live = res.live
      renderFooter()
      const permLabel =
        res.live.permissionMode === "auto"
          ? tr("Akses alat: Otomatis", "Tool access: Auto")
          : tr("Akses alat: Tanya dulu", "Tool access: Ask first")
      showToast(permLabel, 2_000)
      if (activeModal?.kind === "settings" && activeModal.tab === "workspace") {
        renderSettingsPane("workspace", true)
      }
    } else if (res.error) toastError(res.error)
  } catch (e) {
    toastError(e, tr("Gagal mengubah PermissionMode", "Failed to switch PermissionMode"))
  } finally {
    modeToggleInFlight = false
  }
}

type SettingsTab = "workspace" | "models" | "providers" | "sessions" | "status" | "help"

function getSettingsTabs(): Array<{ id: SettingsTab; label: string; key: string; icon: string }> {
  const isEn = state.lang === "en"
  return [
    { id: "workspace", label: isEn ? "General" : "Umum", key: "1", icon: "sliders" },
    {
      id: "models",
      label: isEn ? "Models" : "Model",
      key: "2",
      icon: "robot",
    },
    { id: "providers", label: isEn ? "Providers" : "Provider", key: "3", icon: "plug" },
    { id: "help", label: isEn ? "Shortcuts" : "Pintasan", key: "4", icon: "keyboard" },
    // Pane ini sudah dirender tetapi dulu tak pernah bisa dibuka. Jadikan tab
    // nyata agar kode tidak mati dan Alt+N tetap jujur (UDSK-10).
    { id: "sessions", label: isEn ? "Sessions" : "Sesi", key: "5", icon: "collection" },
    { id: "status", label: isEn ? "Status" : "Status", key: "6", icon: "activity" },
  ]
}

function restoreFocusAfterModal(): void {
  if (elRuntimeBackdrop.classList.contains("hidden")) {
    if (activeModal?.kind === "settings") {
      const pane = elModalBackdrop.querySelector<HTMLElement>(".side-btn.active")
      pane?.focus()
    } else if (!activeModal) {
      elComposer.focus()
    }
  }
}

// Konten tab Settings memanggil renderFooter/renderModal saat state berubah.

function syncRuntimeTtlTimer(): void {
  const hasRuntime = state.pendingApprovals.length > 0 || state.pendingAsks.length > 0
  if (hasRuntime && !runtimeTtlTimer) {
    runtimeTtlTimer = setInterval(() => {
      for (const el of elRuntimeBackdrop.querySelectorAll<HTMLElement>("[data-ttl-expires]")) {
        const exp = Number(el.dataset.ttlExpires)
        if (!Number.isFinite(exp) || exp <= 0) continue
        const rem = Math.max(0, Math.ceil((exp - Date.now()) / 1000))
        el.textContent = rem > 0 ? `${rem}s` : "expired"
      }
    }, 1_000)
  } else if (!hasRuntime && runtimeTtlTimer) {
    clearInterval(runtimeTtlTimer)
    runtimeTtlTimer = null
  }
}

function renderRuntimeDialogs(): void {
  const isEn = state.lang === "en"
  // Re-render tidak boleh mencuri fokus atau menghapus jawaban yang diketik.
  const previousFocusId =
    document.activeElement instanceof HTMLElement ? document.activeElement.id : ""
  const previousAskValue =
    (document.getElementById("ask-input") as HTMLInputElement | null)?.value ?? ""
  const restoreDialogFocus = (fallbackId: string): void => {
    const preferred = previousFocusId ? document.getElementById(previousFocusId) : null
    const target = preferred ?? document.getElementById(fallbackId)
    if (target instanceof HTMLElement) target.focus()
  }
  const pendingApproval: DesktopApprovalDto | undefined = state.pendingApprovals[0]
  if (pendingApproval) {
    const queueLabel =
      state.pendingApprovals.length > 1
        ? ` (${state.pendingApprovals.length} ${isEn ? "queued" : "antrean"})`
        : ""
    const ttlSec = pendingApproval.expiresAt
      ? Math.max(0, Math.ceil((pendingApproval.expiresAt - Date.now()) / 1000))
      : null
    setSmoothVisible(elRuntimeBackdrop, true, 160)
    elRuntimeBackdrop.innerHTML =
      `<div class="modal" role="dialog" aria-modal="true" aria-label="${isEn ? "Tool Approval" : "Persetujuan Tool"}">` +
      `<div class="modal-head"><span class="inline-flex-row">${biIcon("shield-check")}<span>${isEn ? "Tool Approval" : "Persetujuan Tool"}: ${escapeHtml(pendingApproval.tool)}${escapeHtml(queueLabel)}</span></span>` +
      `<span class="f-meta" ${pendingApproval.expiresAt ? `data-ttl-expires="${pendingApproval.expiresAt}"` : ""}>${ttlSec !== null ? `${ttlSec}s` : ""}</span></div>` +
      `<div class="modal-body">` +
      `<div class="act-detail">${formatApprovalSummaryHtml(pendingApproval.summary || "")}</div>` +
      `<div class="dialog-actions">` +
      `<button type="button" class="btn danger" id="apr-deny">${biIcon("x-lg")}<span>${isEn ? "Deny (Esc)" : "Tolak (Esc)"}</span></button>` +
      `${pendingApproval.canAlways ? `<button type="button" class="btn" id="apr-always">${biIcon("check-all")}<span>Allow Always (A)</span></button>` : ""}` +
      `<button type="button" class="btn primary" id="apr-allow">${biIcon("check-lg")}<span>Allow Once (Enter)</span></button>` +
      `</div></div></div>`
    $("apr-deny").onclick = () => void sendApprovalDecision(pendingApproval, "deny")
    $("apr-allow").onclick = () => void sendApprovalDecision(pendingApproval, "accept")
    if (pendingApproval.canAlways) {
      $("apr-always").onclick = () => void sendApprovalDecision(pendingApproval, "always")
    }
    restoreDialogFocus("apr-allow")
    syncRuntimeTtlTimer()
    return
  }

  const pendingAsk: DesktopAskDto | undefined = state.pendingAsks[0]
  if (pendingAsk) {
    const queueLabel =
      state.pendingAsks.length > 1
        ? ` (${state.pendingAsks.length} ${isEn ? "queued" : "antrean"})`
        : ""
    const ttlSec = pendingAsk.expiresAt
      ? Math.max(0, Math.ceil((pendingAsk.expiresAt - Date.now()) / 1000))
      : null
    setSmoothVisible(elRuntimeBackdrop, true, 160)
    const opts = pendingAsk.options ?? []
    const optsHtml = opts.length
      ? `<div class="dialog-options">${opts
          .map(
            (o, idx) =>
              `<button type="button" class="btn" data-ask-opt="${escapeHtml(o)}"><kbd>${idx + 1}</kbd> ${escapeHtml(o)}</button>`,
          )
          .join("")}</div>`
      : ""
    elRuntimeBackdrop.innerHTML =
      `<div class="modal" role="dialog" aria-modal="true" aria-label="${isEn ? "Agent Question" : "Pertanyaan Agen"}">` +
      `<div class="modal-head"><span class="inline-flex-row">${biIcon("question-circle")}<span>${isEn ? "Agent Question" : "Pertanyaan Agen"}${escapeHtml(queueLabel)}</span></span>` +
      `<div class="dialog-head-meta">` +
      `<span class="f-meta" ${pendingAsk.expiresAt ? `data-ttl-expires="${pendingAsk.expiresAt}"` : ""}>${ttlSec !== null ? `${ttlSec}s` : ""}</span>` +
      `<button type="button" class="btn" id="ask-cancel">${biIcon("x-lg")}<span>${isEn ? "Cancel (Esc)" : "Batal (Esc)"}</span></button></div></div>` +
      `<div class="modal-body">` +
      `<div>${escapeHtml(pendingAsk.question)}</div>${optsHtml}` +
      `<input id="ask-input" class="input-box" placeholder="${opts.length ? (isEn ? `Press 1-${opts.length} or type custom answer...` : `Tekan 1-${opts.length} atau ketik jawaban kustom...`) : isEn ? "Your answer..." : "Jawaban Anda..."}" />` +
      `<div class="dialog-actions"><button type="button" class="btn primary" id="ask-submit">${biIcon("send")}<span>${isEn ? "Send (Enter)" : "Kirim (Enter)"}</span></button></div>` +
      `</div></div>`
    const askInput = $<HTMLInputElement>("ask-input")
    askInput.value = previousAskValue
    restoreDialogFocus("ask-input")
    for (const btn of elRuntimeBackdrop.querySelectorAll<HTMLButtonElement>("[data-ask-opt]")) {
      btn.onclick = () => void sendAskAnswer(pendingAsk, btn.dataset.askOpt ?? "")
    }
    $("ask-cancel").onclick = () => void sendAskAnswer(pendingAsk, null)
    const submitCustomAsk = () => {
      const val = askInput.value.trim()
      if (!val) {
        if (opts.length > 0) {
          showToast(
            isEn ? `Choose 1-${opts.length} or type an answer` : `Pilih 1-${opts.length} atau ketik jawaban`,
            2_000,
            "warn",
          )
          return
        }
        showToast(
          isEn ? "Enter an answer or press Esc to cancel" : "Isi jawaban atau tekan Esc untuk batal",
          2_000,
          "warn",
        )
        return
      }
      void sendAskAnswer(pendingAsk, askInput.value)
    }
    $("ask-submit").onclick = submitCustomAsk
    askInput.onkeydown = (e) => {
      if (e.key === "Enter") {
        e.preventDefault()
        submitCustomAsk()
      }
    }
    syncRuntimeTtlTimer()
    return
  }

  setSmoothVisible(elRuntimeBackdrop, false, 160, () => {
    elRuntimeBackdrop.innerHTML = ""
  })
  syncRuntimeTtlTimer()
}

function isEditingProviderForm(): boolean {
  if (providerFormOpen || Boolean(editingProviderId)) return true
  const ae = document.activeElement as HTMLElement | null
  if (!ae) return false
  return ae.id === "p-url" || ae.id === "p-key" || ae.id === "model-filter"
}

async function openSettings(tab: SettingsTab): Promise<void> {
  const previousSettingsTab = activeModal?.kind === "settings" ? activeModal.tab : null
  const wasSameSettings = activeModal?.kind === "settings" && elModalBackdrop.querySelector(".settings-modal") !== null
  if (previousSettingsTab === "providers" && tab !== "providers") {
    resetProviderFormState()
  }
  if (tab === "models" && previousSettingsTab !== "models") {
    modelSearchOpen = false
    modelFilterQuery = ""
  }
  activeModal = { kind: "settings", tab }
  if (wasSameSettings) {
    updateSettingsSidebarSelection(tab)
    renderSettingsPane(tab)
  } else {
    renderModal()
  }
  try {
    const [meta, sessions] = await Promise.all([
      rpc.request.getWorkspaceMeta(),
      rpc.request.listSessions(),
    ])
    cachedMeta = meta
    cachedSessions = sessions
    if (meta.live) state.live = meta.live
    if (Array.isArray(meta.turns)) state.durableTurns = meta.turns
    renderFooter()
    if (activeModal?.kind === "settings" && activeModal.tab === tab) {
      // Jangan timpa input pengguna bila sedang mengetik di form provider atau filter.
      if (!isEditingProviderForm()) {
        renderSettingsPane(tab, true)
      }
    }
  } catch {}
}

function updateSettingsSidebarSelection(tab: SettingsTab): void {
  for (const btn of elModalBackdrop.querySelectorAll<HTMLButtonElement>("[data-stab]")) {
    const on = btn.dataset.stab === tab
    btn.classList.toggle("active", on)
    btn.setAttribute("aria-selected", on ? "true" : "false")
    btn.tabIndex = on ? 0 : -1
  }
}

function renderSettingsPane(tab: SettingsTab, preservePaneScroll = false): void {
  const pane = elModalBackdrop.querySelector<HTMLElement>("#settings-pane")
  if (!pane) return
  if (activeModal?.kind === "settings" && activeModal.tab !== tab) return
  pane.setAttribute("role", "tabpanel")
  pane.setAttribute("aria-labelledby", `settings-tab-${tab}`)
  const prevScroll = preservePaneScroll ? pane.scrollTop : 0
  const isEn = state.lang === "en"

  if (tab === "workspace") {
    const cwd = state.live?.cwd ?? state.daemon?.cwd ?? "—"
    const wm = state.live?.workMode ?? "DISCUSS"
    const pm = (state.live?.permissionMode ?? "auto").toLowerCase()
    const hasSession = Boolean(state.live?.sid)
    const pmSelectable = pm === "auto" || pm === "ask" || pm === "unrestricted"
    pane.innerHTML =
       `<div class="pane-section-title">${isEn ? "Workspace" : "Ruang kerja"}</div>` +
       `<div class="field-row"><div><strong>${isEn ? "Active repository" : "Repositori aktif"}</strong><div class="f-meta settings-path">${escapeHtml(cwd)}</div>${(state.live?.workspaceRoots?.length ?? 0) > 0 ? `<div class="f-meta settings-path">${isEn ? `Additional roots: ${state.live!.workspaceRoots!.map((r) => escapeHtml(r.path)).join(", ")}` : `Root tambahan: ${state.live!.workspaceRoots!.map((r) => escapeHtml(r.path)).join(", ")}`}</div>` : ""}</div></div>` +
       `<div class="field-row"><div><strong>${isEn ? "Background service" : "Layanan latar"}</strong><div class="f-meta" id="daemon-status-label">${daemonActionPending ? (isEn ? "Working…" : "Sedang diproses…") : state.daemon?.alive ? `${state.daemon.connected ? (isEn ? "Running · connected" : "Aktif · terhubung") : (isEn ? "Running · disconnected" : "Aktif · koneksi terputus")}${state.daemon.pid ? ` · PID ${state.daemon.pid}` : ""}` : (isEn ? "Stopped" : "Berhenti")}</div></div><button type="button" class="btn ${state.daemon?.alive ? "danger" : "primary"}" data-daemon-action="${state.daemon?.alive ? "stop" : "start"}" ${daemonActionPending ? "disabled" : ""}>${daemonActionPending ? (isEn ? "Please wait…" : "Sedang diproses…") : state.daemon?.alive ? (isEn ? "Stop" : "Hentikan") : (isEn ? "Start" : "Mulai")}</button></div>` +
      `<div class="field-row"><div><strong>${isEn ? "Work mode" : "Mode kerja"}</strong><div class="f-meta">${isEn ? "Discuss reads only; Build can edit files and run tools." : "Diskusi hanya membaca; Bangun dapat mengubah berkas dan menjalankan alat."}</div></div>` +
      `<div class="seg-group" role="group" aria-label="${isEn ? "Work mode" : "Mode kerja"}">` +
      `<button type="button" class="seg-btn ${wm === "DISCUSS" ? "active" : ""}" data-set-wm="DISCUSS" aria-pressed="${wm === "DISCUSS"}" ${!hasSession || permissionModeBusy ? "disabled" : ""}>${isEn ? "Discuss" : "Diskusi"}</button>` +
      `<button type="button" class="seg-btn ${wm === "BUILD" ? "active" : ""}" data-set-wm="BUILD" aria-pressed="${wm === "BUILD"}" ${!hasSession || permissionModeBusy ? "disabled" : ""}>${isEn ? "Build" : "Bangun"}</button>` +
      `</div></div>` +
      `<div class="field-row access-row"><div><strong>${isEn ? "Tool access" : "Akses alat"}</strong><div class="f-meta">${isEn ? "Controls what tools may read, change, or run in this workspace." : "Mengatur alat yang boleh membaca, mengubah, atau menjalankan perintah di workspace ini."}</div>${!pmSelectable ? `<div class="f-meta">${isEn ? "Current: " : "Aktif: "}${escapeHtml(permissionModeLabel(pm))}</div>` : ""}</div>` +
      `<div class="seg-group" role="group" aria-label="${isEn ? "Tool access mode" : "Mode akses alat"}">` +
      `${(["auto", "ask", "unrestricted"] as const)
        .map((m) => {
          const label = isEn
            ? m === "auto" ? "Auto" : m === "ask" ? "Ask first" : "Unrestricted"
            : m === "auto" ? "Otomatis" : m === "ask" ? "Tanya dulu" : "Bebas"
          return `<button type="button" class="seg-btn ${pm === m ? "active" : ""}" data-set-pm="${m}" aria-pressed="${pm === m}" ${!hasSession || permissionModeBusy ? "disabled" : ""}>${label}</button>`
        })
        .join("")}` +
      `</div></div>` +
      `<div class="field-row"><div><strong>${isEn ? "Language" : "Bahasa"}</strong><div class="f-meta">${isEn ? "Interface and assistant response language." : "Bahasa antarmuka dan respons asisten."}</div></div>` +
      `<div class="seg-group" role="group" aria-label="${isEn ? "Interface language" : "Bahasa antarmuka"}">` +
      `<button type="button" class="seg-btn ${state.lang === "id" ? "active" : ""}" data-set-lang="id" aria-pressed="${state.lang === "id"}">Indonesia</button>` +
      `<button type="button" class="seg-btn ${state.lang === "en" ? "active" : ""}" data-set-lang="en" aria-pressed="${state.lang === "en"}">English</button>` +
      `</div></div>` +
      `<div class="field-row"><div><strong>${isEn ? "App version" : "Versi aplikasi"}</strong><div class="f-meta" id="settings-app-version-meta">${escapeHtml(buildDesktopVersionMeta(isEn))}</div></div>` +
      `<span class="settings-version-value" id="settings-app-version">${escapeHtml(formatDesktopAppVersion(desktopAppVersion || desktopUpdateStatus.currentVersion))}</span></div>`

      const daemonButton = pane.querySelector<HTMLButtonElement>("[data-daemon-action]")
      if (daemonButton) {
        daemonButton.onclick = async () => {
          if (daemonActionPending) return
          const action = daemonButton.dataset.daemonAction as "stop" | "start"
          if (action === "stop") {
            const confirmed = await openConfirmModal({
              title: isEn ? "Stop the background daemon?" : "Hentikan daemon latar?",
              message: isEn
                ? "The current Desktop connection will be interrupted."
                : "Koneksi Desktop saat ini akan terputus.",
              confirmLabel: isEn ? "Stop" : "Hentikan",
              danger: true,
            })
            if (!confirmed) return
          }

          daemonActionPending = true
          renderSettingsPane("workspace", true)
          try {
            if (action === "start") {
              const cwd = state.live?.cwd ?? state.daemon?.cwd
              if (!cwd || cwd === "—") {
                throw new Error(tr("Pilih workspace terlebih dahulu", "Select a workspace first"))
              }
              const current = await rpc.request.daemonAction({ action: "status" })
              state.daemon = current.daemon
              if (current.daemon.alive) {
                showToast(tr("Daemon sudah aktif", "Daemon is already running"))
              } else {
                const result = await rpc.request.openWorkspace({ cwd })
                state.live = result.live
                state.daemon = result.daemon
                showToast(tr("Daemon aktif", "Daemon started"))
              }
            } else {
              const result = await rpc.request.daemonAction({ action: "stop" })
              state.daemon = result.daemon
              if (result.state) {
                state.live = result.state.live
                state.daemon = result.state.daemon
              } else {
                markDaemonDisconnectedInStore(state, result.daemon)
              }
              if (!result.ok) toastError(result.error ?? tr("Aksi daemon gagal", "Daemon action failed"))
              else showToast(tr("Daemon berhenti", "Daemon stopped"))
            }
          } catch (error) {
            toastError(error, tr("Aksi daemon gagal", "Daemon action failed"))
          } finally {
            daemonActionPending = false
            renderSettingsPane("workspace", true)
            renderFooter()
          }
        }
      }
      for (const btn of pane.querySelectorAll<HTMLButtonElement>("[data-set-wm]")) {
        btn.onclick = async () => {
          if (!state.live?.sid) return
          const workMode = btn.dataset.setWm as "DISCUSS" | "BUILD"
          try {
            const res = await rpc.request.setMode({ sid: state.live.sid, workMode })
            if (res.ok && res.live) {
              state.live = res.live
              renderFooter()
              renderSettingsPane("workspace", true)
            } else if (res.error) toastError(res.error)
          } catch (e) {
            toastError(e, tr("Gagal mengubah WorkMode", "Failed to switch WorkMode"))
          }
        }
      }
    // Mode bebas langsung aktif 1 klik seperti `/unrestric` di CLI (shell + path luar langsung terbuka di mode BUILD).
    const applyUnrestrictedMode = async (): Promise<void> => {
      const currentLive = state.live
      const sid = currentLive?.sid
      if (!currentLive || !sid || permissionModeBusy) return
      if (currentLive.permissionMode === "unrestricted") return
      permissionModeBusy = true
      renderSettingsPane("workspace", true)
      try {
        const changed = await rpc.request.setMode({
          sid,
          permissionMode: "unrestricted",
        })
        if (!changed.ok) throw new Error(changed.error || "Mode change failed")
        if (changed.live) state.live = changed.live
        showToast(tr("Akses bebas aktif", "Unrestricted access enabled"))
      } catch (error) {
        toastError(error, tr("Gagal mengubah akses alat", "Failed to change tool access"))
      } finally {
        permissionModeBusy = false
        renderFooter()
        renderSettingsPane("workspace", true)
      }
    }
    for (const btn of pane.querySelectorAll<HTMLButtonElement>("[data-set-pm]")) {
      btn.onclick = async () => {
        if (!state.live?.sid || permissionModeBusy) return
        const permissionMode = btn.dataset.setPm as "auto" | "ask" | "unrestricted"
        if (permissionMode === "unrestricted") {
          await applyUnrestrictedMode()
          return
        }

        permissionModeBusy = true
        renderSettingsPane("workspace", true)
        try {
          const res = await rpc.request.setMode({
            sid: state.live.sid,
            permissionMode,
          })
          if (res.ok && res.live) state.live = res.live
          else if (res.error) throw new Error(res.error)
        } catch (error) {
          toastError(error, tr("Gagal mengubah akses alat", "Failed to change tool access"))
        } finally {
          permissionModeBusy = false
          renderFooter()
          renderSettingsPane("workspace", true)
        }
      }
    }
    for (const btn of pane.querySelectorAll<HTMLButtonElement>("[data-set-lang]")) {
      btn.onclick = async () => {
        const lang = btn.dataset.setLang === "en" ? "en" : "id"
        try {
          const res = await rpc.request.saveConfig({ action: "lang", lang })
          if (res.ok) {
            state.lang = lang
            syncStaticLangUi()
            renderModal()
            renderTranscript(false)
            renderFooter()
            renderSidebarSessionsList()
          } else if (res.error) {
            toastError(res.error)
          }
        } catch (e) {
          toastError(e, tr("Gagal mengganti bahasa", "Failed to switch language"))
        }
      }
    }
  } else if (tab === "models" || tab === "providers") {
    const providers = cachedMeta?.providers ?? []
    const isProviderFormVisible = providerFormOpen || Boolean(editingProviderId)
    const provList = providers
      .map((p) => {
        const provSite = formatProviderDisplayName(p.id, p.baseUrl)
        const removeLabel = isEn ? `Remove ${provSite}` : `Hapus ${provSite}`
        const keyStatus = p.hasApiKey
          ? isEn ? "key ready" : "kunci siap"
          : isEn ? "no key" : "tanpa kunci"
        return (
          `<div class="provider-row"><div class="provider-info"><strong title="${escapeHtml(p.id)}">${escapeHtml(provSite)}</strong>` +
          `<span class="provider-meta">${escapeHtml(p.baseUrl)} · ${keyStatus}</span></div>` +
          `<div class="provider-actions">` +
          `<button type="button" class="provider-action" data-edit-prov="${escapeHtml(p.id)}" title="${isEn ? `Edit ${escapeHtml(provSite)}` : `Ubah ${escapeHtml(provSite)}`}" aria-label="${isEn ? `Edit ${escapeHtml(provSite)}` : `Ubah ${escapeHtml(provSite)}`}">${biIcon("pencil")}</button>` +
          `<button type="button" class="provider-action danger" data-rm-prov="${escapeHtml(p.id)}" title="${escapeHtml(removeLabel)}" aria-label="${escapeHtml(removeLabel)}">${biIcon("trash")}</button>` +
          `</div></div>`
        )
      })
      .join("")

    const editingLabel = editingProviderId
      ? formatProviderDisplayName(
          editingProviderId,
          providers.find((x) => x.id === editingProviderId)?.baseUrl,
        )
      : ""
    // Saat menambah/mengubah provider, sembunyikan daftar agar pengisian fokus dan tidak menumpuk.
    const providerPanelBody = isProviderFormVisible
      ? `<div class="provider-form">` +
        `<div class="provider-form-heading">` +
        `<div><div class="pane-section-title">${editingProviderId ? (isEn ? `Edit ${escapeHtml(editingLabel)}` : `Ubah ${escapeHtml(editingLabel)}`) : isEn ? "New provider" : "Provider baru"}</div>` +
        `<div class="f-meta">${isEn ? "Name and models are detected automatically from the endpoint." : "Nama dan daftar model terdeteksi otomatis dari endpoint."}</div></div>` +
        `<button type="button" class="btn" id="p-cancel-edit" ${providerSaving ? "disabled" : ""}>${biIcon("arrow-left")}<span>${isEn ? "Back" : "Kembali"}</span></button></div>` +
        `<div class="provider-field">` +
        `<label class="provider-field-label" for="p-url">Base URL</label>` +
        `<input id="p-url" class="input-box mono" type="url" autocomplete="off" spellcheck="false" value="${escapeHtml(providerDraft.baseUrl)}" ${providerSaving ? "disabled" : ""} placeholder="${isEn ? "https://api.provider.com/v1" : "https://api.provider.com/v1"}" />` +
        `</div>` +
        `<div class="provider-field">` +
        `<label class="provider-field-label" for="p-key">API Key</label>` +
        `<input id="p-key" class="input-box mono" type="password" autocomplete="off" spellcheck="false" value="${escapeHtml(providerDraft.apiKey)}" ${providerSaving ? "disabled" : ""} placeholder="${editingProviderId ? (isEn ? "Leave blank to keep current key" : "Kosongkan untuk tetap memakai kunci lama") : "sk-..."}" />` +
        `</div>` +
        `${providerFormError ? `<div class="provider-form-error" role="alert">${escapeHtml(providerFormError)}</div>` : ""}` +
        `<div class="provider-form-actions">` +
        `<button type="button" class="btn primary" id="p-save" ${providerSaving ? "disabled" : ""}>${biIcon(providerSaving ? "arrow-repeat spin" : "floppy")}<span>${providerSaving ? (isEn ? "Saving…" : "Menyimpan…") : editingProviderId ? (isEn ? "Save changes" : "Simpan perubahan") : isEn ? "Save provider" : "Simpan provider"}</span></button>` +
        `</div></div>`
      : `<div class="providers-heading"><div><div class="pane-section-title">${isEn ? "Providers" : "Provider"}</div><div class="f-meta">${isEn ? "Connect API endpoints with a Base URL and API key." : "Hubungkan endpoint API dengan Base URL dan API key."}</div></div>` +
        `<div class="settings-inline-actions"><button type="button" class="btn primary" id="p-add">${biIcon("plus-lg")}<span>${isEn ? "Add provider" : "Tambah"}</span></button>` +
        `${providers.length > 0 ? `<button type="button" class="provider-action" id="p-sync" title="${isEn ? "Sync models" : "Sinkronkan model"}" aria-label="${isEn ? "Sync models" : "Sinkronkan model"}">${biIcon("arrow-repeat")}</button>` : ""}</div></div>` +
        `<div class="provider-list">${provList || `<span class="f-meta">${isEn ? "No providers added yet." : "Belum ada provider."}</span>`}</div>`
    pane.innerHTML =
      `<section id="model-panel-models" aria-labelledby="settings-tab-models" ${tab === "models" ? "" : "hidden"}>` +
      `<div class="model-picker-heading"><strong class="model-picker-title ${modelSearchOpen ? "hidden" : ""}">${isEn ? "Choose model" : "Pilih Model"}</strong>` +
      `<div class="model-search-control ${modelSearchOpen ? "" : "hidden"}">${biIcon("search")}<input id="model-filter" class="sb-search-input model-search-input" value="${escapeHtml(modelFilterQuery)}" aria-label="${isEn ? "Search models" : "Cari model"}" placeholder="${isEn ? "Search models or providers..." : "Cari model atau provider..."}" /></div>` +
      `<button type="button" class="model-search-toggle" data-toggle-model-search aria-expanded="${modelSearchOpen}" title="${modelSearchOpen ? (isEn ? "Close model search" : "Tutup pencarian model") : (isEn ? "Search models" : "Cari model")}" aria-label="${modelSearchOpen ? (isEn ? "Close model search" : "Tutup pencarian model") : (isEn ? "Search models" : "Cari model")}">${biIcon(modelSearchOpen ? "x-lg" : "search")}</button></div>` +
      `<div id="model-active-pinned" class="model-active-pinned"></div>` +
      `<div id="model-list" class="model-list"></div></section>` +
      `<section id="model-panel-providers" aria-labelledby="settings-tab-providers" ${tab === "providers" ? "" : "hidden"}>` +
      `${providerPanelBody}</section>`

    const filterInp = $<HTMLInputElement>("model-filter")
    const pinnedBox = $<HTMLElement>("model-active-pinned")
    const listBox = $<HTMLElement>("model-list")
    const searchToggle = pane.querySelector<HTMLButtonElement>("[data-toggle-model-search]")
    if (searchToggle) {
      searchToggle.onclick = () => {
        modelSearchOpen = !modelSearchOpen
        if (!modelSearchOpen) {
          modelFilterQuery = ""
          modelNavIdx = 0
        }
        renderSettingsPane("models", true)
        if (modelSearchOpen) {
          const nextFilter = pane.querySelector<HTMLInputElement>("#model-filter")
          nextFilter?.focus()
          nextFilter?.setSelectionRange(nextFilter.value.length, nextFilter.value.length)
        } else {
          pane.querySelector<HTMLButtonElement>("[data-toggle-model-search]")?.focus()
        }
      }
    }
    const applyModelChoice = async (m: string) => {
      if (!state.live?.sid || !m) return
      try {
        const res = await rpc.request.setModel({ sid: state.live.sid, model: m })
        if (res.ok && res.live) {
          state.live = res.live
          renderFooter()
          const { flat } = getFiltered()
          const clickedIdx = flat.indexOf(res.live.model)
          if (clickedIdx >= 0) modelNavIdx = clickedIdx
          // Pertahankan posisi scroll daftar agar model yang baru diklik tidak melompat/jitter ke atas.
          paintModels(false)
          const label = formatModelDisplay(res.live.model, cachedMeta?.providers).displayText
          showToast(`${tr("Model aktif", "Active model")}: ${label}`, 2_200)
        } else if (res.error) {
          toastError(res.error)
        }
      } catch (e) {
        toastError(e, tr("Gagal mengganti model", "Failed to switch model"))
      }
    }
    const saveModelReasoning = async (providerId: string, model: string, effort: string) => {
      try {
        const res = await rpc.request.saveConfig({
          action: "model.reasoning",
          providerId,
          model,
          effort: effort as "default" | "low" | "medium" | "high",
        })
        if (!res.ok) {
          if (res.error) toastError(res.error)
          renderSettingsPane("models", true)
          return
        }
        cachedMeta = await rpc.request.getWorkspaceMeta({ refresh: true })
        renderSettingsPane("models", true)
        const selector = pane.querySelector<HTMLSelectElement>(
          `[data-model-reasoning="${CSS.escape(`${providerId}::${model}`)}"]`,
        )
        selector?.focus()
      } catch (e) {
        renderSettingsPane("models", true)
        toastError(e, tr("Gagal menyimpan mode reasoning", "Failed to save reasoning mode"))
      }
    }
    type ModelOptionItem = {
      provider: string
      providerId: string
      model: string
      qualified: string
      active: boolean
      detail?: NonNullable<(typeof providers)[number]["modelDetails"]>[string]
    }
    const getFiltered = () => {
      const q = modelFilterQuery.trim().toLowerCase()
      const current = state.live?.model ?? ""
      const unqualifiedActiveProvider = providers.find((provider) => provider.models.includes(current))?.id
      const allItems: ModelOptionItem[] = []
      const items: ModelOptionItem[] = []
      for (const p of providers) {
        const label = formatProviderDisplayName(p.id, p.baseUrl)
        for (const model of p.models) {
          const qualified = `${p.id}::${model}`
          const entry: ModelOptionItem = {
            provider: label,
            providerId: p.id,
            model,
            qualified,
            active: current === qualified || (current === model && p.id === unqualifiedActiveProvider),
            detail: p.modelDetails?.[model],
          }
          allItems.push(entry)
          const searchable = `${p.id} ${label} ${model} ${qualified}`.toLowerCase()
          if (searchable.includes(q)) {
            items.push(entry)
          }
        }
      }
      // Pertahankan urutan stabil (provider + model) tanpa memindahkan item aktif ke atas agar tidak jitter saat klik.
      items.sort(
        (a, b) =>
          a.provider.localeCompare(b.provider) ||
          a.model.localeCompare(b.model),
      )
      const activeItem = allItems.find((item) => item.active)
      return { items, flat: items.map((item) => item.qualified), activeItem }
    }
    const renderModelEntryHtml = (item: ModelOptionItem, idx: number, isPinnedCard: boolean): string => {
      const focused = !isPinnedCard && idx === modelNavIdx
      const detail = item.detail
      const hasContextWindow =
        typeof detail?.contextWindowTokens === "number" && detail.contextWindowTokens > 0
      const contextFallback = detail?.contextWindowSource?.startsWith("safe-default") === true
      const contextText = hasContextWindow
        ? `${formatContextWindow(detail!.contextWindowTokens!)}${contextFallback ? " · fallback" : ""}`
        : `${isEn ? "Context unknown" : "Konteks tidak diketahui"}`
      const contextTitle = contextFallback
        ? `${isEn ? "Fallback context window; model metadata unavailable" : "Jendela konteks fallback; metadata model tidak tersedia"}: ${formatContextWindow(detail!.contextWindowTokens!)}`
        : detail?.contextWindowSource
          ? `${isEn ? "Context window" : "Jendela konteks"}: ${formatContextWindow(detail!.contextWindowTokens!)} · ${isEn ? "source" : "sumber"} ${detail.contextWindowSource}`
          : (isEn ? "Exact context window is not known" : "Jendela konteks pasti belum diketahui")
      const reasoningOptions = detail?.reasoningOptions ?? ["default"]
      const canSetReasoning = reasoningOptions.length > 1
      const selectedEffort = detail?.reasoningEffort ?? "default"
      const reasoningLabel = isEn ? "Reasoning" : "Mode reasoning"
      const inheritedTitle = detail?.providerReasoningEffort
        ? `${isEn ? "Default inherits provider setting" : "Default mengikuti pengaturan provider"}: ${detail.providerReasoningEffort}`
        : (isEn ? "Use the model or provider default" : "Gunakan default model atau provider")
      const reasoningControl = canSetReasoning
        ? `<label class="model-reasoning" title="${escapeHtml(inheritedTitle)}"><span>${reasoningLabel}</span><select data-model-reasoning="${escapeHtml(item.qualified)}" aria-label="${escapeHtml(`${reasoningLabel}: ${item.model}`)}">${reasoningOptions.map((effort) => `<option value="${effort}" ${effort === selectedEffort ? "selected" : ""}>${effort === "default" ? (isEn ? "Default" : "Default") : effort[0]!.toUpperCase() + effort.slice(1)}</option>`).join("")}</select></label>`
        : ""
      const reasoningMeta = canSetReasoning ? `<div class="model-option-meta">${reasoningControl}</div>` : ""
      if (isPinnedCard) {
        return `<div class="model-pinned-card"><div class="model-pinned-head"><span class="model-pinned-badge">${biIcon("pin-angle-fill")}<span>${isEn ? "Active model" : "Model aktif"}</span></span></div><div class="model-option active"><span class="model-option-text"><strong>${escapeHtml(item.model)}</strong><span class="model-provider-row"><span class="model-provider-name">${escapeHtml(item.provider)}</span><span class="model-context${contextFallback ? " fallback" : ""}" title="${escapeHtml(contextTitle)}" aria-label="${escapeHtml(contextTitle)}">${escapeHtml(contextText)}</span></span></span>${biIcon("check-lg")}</div>${reasoningMeta}</div>`
      }
      return `<div class="model-entry${item.active ? " active" : ""}"><button type="button" class="model-option ${item.active ? "active" : ""} ${focused ? "focused" : ""}" data-focus="${focused ? "1" : "0"}" data-pick-model="${escapeHtml(item.qualified)}" aria-pressed="${item.active}"><span class="model-option-text"><strong>${escapeHtml(item.model)}</strong><span class="model-provider-row"><span class="model-provider-name">${escapeHtml(item.provider)}</span><span class="model-context${contextFallback ? " fallback" : ""}" title="${escapeHtml(contextTitle)}" aria-label="${escapeHtml(contextTitle)}">${escapeHtml(contextText)}</span></span></span>${item.active ? biIcon("check-lg") : ""}</button>${reasoningMeta}</div>`
    }
    const wireReasoningControls = (rootEl: HTMLElement) => {
      for (const select of rootEl.querySelectorAll<HTMLSelectElement>("[data-model-reasoning]")) {
        select.onchange = () => {
          const qualified = select.dataset.modelReasoning ?? ""
          const sep = qualified.indexOf("::")
          if (sep > 0) {
            void saveModelReasoning(qualified.slice(0, sep), qualified.slice(sep + 2), select.value)
          }
        }
      }
    }
    const paintModels = (scrollFocused = false) => {
      const prevPaneScroll = pane.scrollTop
      const prevPinnedHeight = pinnedBox.offsetHeight
      const { flat, items, activeItem } = getFiltered()
      if (flat.length === 0) modelNavIdx = 0
      else modelNavIdx = Math.max(0, Math.min(flat.length - 1, modelNavIdx))
      pinnedBox.innerHTML = activeItem ? renderModelEntryHtml(activeItem, 0, true) : ""
      pinnedBox.classList.toggle("hidden", !activeItem)
      const html = items.map((item, idx) => renderModelEntryHtml(item, idx, false)).join("")
      listBox.innerHTML =
        html || (
          providers.length === 0
            ? `<div class="model-empty"><span class="f-meta">${isEn ? "No models yet. Add a provider to get started." : "Belum ada model. Tambahkan provider untuk memulai."}</span><button type="button" class="settings-link" data-open-providers>${isEn ? "Open providers" : "Buka provider"}</button></div>`
            : `<span class="f-meta">${isEn ? "No matching models" : "Tidak ada model cocok"}</span>`
        )
      for (const btn of listBox.querySelectorAll<HTMLButtonElement>("[data-pick-model]")) {
        btn.onclick = () => void applyModelChoice(btn.dataset.pickModel ?? "")
      }
      wireReasoningControls(pinnedBox)
      wireReasoningControls(listBox)
      if (scrollFocused) {
        listBox.querySelector<HTMLElement>("[data-focus=\"1\"]")?.scrollIntoView({ block: "nearest" })
      } else {
        const pinnedDelta = pinnedBox.offsetHeight - prevPinnedHeight
        pane.scrollTop = Math.max(0, prevPaneScroll + pinnedDelta)
      }
    }
    paintModels(false)
    if (!preservePaneScroll && tab === "models" && modelSearchOpen) {
      filterInp.focus()
      filterInp.setSelectionRange(filterInp.value.length, filterInp.value.length)
    }
    listBox.querySelector<HTMLButtonElement>("[data-open-providers]")?.addEventListener("click", () => void openSettings("providers"))
    filterInp.oninput = () => {
      modelFilterQuery = filterInp.value
      modelNavIdx = 0
      paintModels(false)
    }
    filterInp.onkeydown = (e) => {
      const { flat } = getFiltered()
      if (flat.length === 0) return
      if (e.key === "ArrowDown") {
        e.preventDefault()
        modelNavIdx = (modelNavIdx + 1) % flat.length
        paintModels(true)
      } else if (e.key === "ArrowUp") {
        e.preventDefault()
        modelNavIdx = (modelNavIdx - 1 + flat.length) % flat.length
        paintModels(true)
      } else if (e.key === "Enter") {
        e.preventDefault()
        void applyModelChoice(flat[modelNavIdx] ?? flat[0]!)
      }
    }

    const clearInlineProviderError = (): void => {
      if (!providerFormError) return
      providerFormError = ""
      pane.querySelector(".provider-form-error")?.remove()
    }
    const pUrlEl = document.getElementById("p-url") as HTMLInputElement | null
    const pKeyEl = document.getElementById("p-key") as HTMLInputElement | null
    if (pUrlEl) {
      pUrlEl.oninput = () => {
        providerDraft.baseUrl = pUrlEl.value
        clearInlineProviderError()
      }
      pUrlEl.onkeydown = (e) => {
        if (e.key === "Enter") {
          e.preventDefault()
          if (pKeyEl && !pKeyEl.value.trim() && !editingProviderId) pKeyEl.focus()
          else void submitProviderForm()
        }
      }
    }
    if (pKeyEl) {
      pKeyEl.oninput = () => {
        providerDraft.apiKey = pKeyEl.value
        clearInlineProviderError()
      }
      pKeyEl.onkeydown = (e) => {
        if (e.key === "Enter") {
          e.preventDefault()
          void submitProviderForm()
        }
      }
    }

    const addProviderBtn = pane.querySelector<HTMLButtonElement>("#p-add")
    if (addProviderBtn) {
      addProviderBtn.onclick = () => {
        resetProviderFormState()
        providerFormOpen = true
        renderSettingsPane("providers")
        pane.querySelector<HTMLInputElement>("#p-url")?.focus()
      }
    }

    const cancelBtn = document.getElementById("p-cancel-edit")
    if (cancelBtn) {
      cancelBtn.onclick = () => {
        if (providerSaving) return
        resetProviderFormState()
        renderSettingsPane("providers")
      }
    }
    for (const btn of pane.querySelectorAll<HTMLButtonElement>("[data-edit-prov]")) {
      btn.onclick = () => {
        const pid = btn.dataset.editProv ?? ""
        const found = providers.find((x) => x.id === pid)
        if (!found) return
        editingProviderId = found.id
        providerFormOpen = true
        providerSaving = false
        providerFormError = ""
        providerDraft = {
          baseUrl: found.baseUrl,
          apiKey: "",
        }
        renderSettingsPane("providers")
        document.getElementById("p-url")?.focus()
      }
    }
    const syncBtn = document.getElementById("p-sync") as HTMLButtonElement | null
    if (syncBtn) {
      syncBtn.onclick = async () => {
        syncBtn.disabled = true
        try {
          const res = await rpc.request.saveConfig({ action: "provider.sync" })
          if (!res.ok) {
            toastError(res.error, tr("Gagal sinkronkan model", "Failed to sync models"))
            return
          }
          const updatedCount = res.updated?.length ?? 0
          const failedList = res.failed ?? []
          if (failedList.length > 0 && updatedCount === 0) {
            showToast(
              `${tr("Sinkron gagal", "Sync failed")}: ${failedList.map((f) => `${f.id} (${f.reason})`).join(", ")}`,
              4_500,
            )
          } else {
            showToast(
              isEn
                ? `Models synced (${updatedCount} updated${failedList.length ? `, ${failedList.length} failed` : ""})`
                : `Model disinkronkan (${updatedCount} diperbarui${failedList.length ? `, ${failedList.length} gagal` : ""})`,
              2_800,
            )
          }
          await openSettings("providers")
        } catch (e) {
          toastError(e, tr("Gagal sinkronkan model", "Failed to sync models"))
        } finally {
          syncBtn.disabled = false
        }
      }
    }
    for (const btn of pane.querySelectorAll<HTMLButtonElement>("[data-rm-prov]")) {
      btn.onclick = async () => {
        const pid = btn.dataset.rmProv ?? ""
        const removedEntry = providers.find((x) => x.id === pid)
        const provLabel = formatProviderDisplayName(pid, removedEntry?.baseUrl)
        const confirmed = await openConfirmModal({
          title: isEn ? `Remove provider ${provLabel}?` : `Hapus provider ${provLabel}?`,
          message: isEn
            ? "Saved API key and model configuration for this provider will be removed from local settings."
            : "API key dan konfigurasi model milik provider ini akan dihapus dari pengaturan lokal.",
          confirmLabel: isEn ? "Remove" : "Hapus",
          danger: true,
        })
        if (!confirmed) return
        try {
          const curModel = state.live?.model ?? ""
          const activeOwnedByRemoved =
            Boolean(curModel) &&
            (curModel === pid ||
              curModel.startsWith(`${pid}::`) ||
              Boolean(
                removedEntry?.models.includes(curModel) &&
                  !providers.some((x) => x.id !== pid && x.models.includes(curModel)),
              ))
          const res = await rpc.request.saveConfig({ action: "provider.remove", id: pid })
          if (!res.ok) {
            toastError(res.error, tr("Gagal menghapus provider", "Failed to remove provider"))
            return
          }
          if (editingProviderId === pid) {
            resetProviderFormState()
          }
          if (activeOwnedByRemoved) {
            showToast(
              isEn
                ? `Provider ${provLabel} removed — please select another active model`
                : `Provider ${provLabel} dihapus — silakan pilih model aktif lain`,
              4_000,
              "warn",
            )
          } else {
            showToast(
              isEn ? `Provider ${provLabel} removed` : `Provider ${provLabel} dihapus`,
              2_500,
            )
          }
          await openSettings("providers")
        } catch (e) {
          toastError(e, tr("Gagal menghapus provider", "Failed to remove provider"))
        }
      }
    }
    const submitProviderForm = async (): Promise<void> => {
      if (providerSaving) return
      const baseUrl = providerDraft.baseUrl.trim()
      const id = editingProviderId ?? deriveProviderIdFromBaseUrl(baseUrl)
      const apiKey = providerDraft.apiKey.trim()
      if (!baseUrl || !id) {
        providerFormError = tr("Masukkan Base URL yang valid.", "Enter a valid Base URL.")
        renderSettingsPane("providers", true)
        pane.querySelector<HTMLInputElement>("#p-url")?.focus()
        return
      }
      const keepExistingKey = Boolean(editingProviderId && !apiKey)
      if (!apiKey && !keepExistingKey) {
        providerFormError = tr("Masukkan API key.", "Enter an API key.")
        renderSettingsPane("providers", true)
        pane.querySelector<HTMLInputElement>("#p-key")?.focus()
        return
      }
      providerFormError = ""
      providerSaving = true
      renderSettingsPane("providers", true)
      try {
        const res = await rpc.request.saveConfig({
          action: "provider.save",
          keepExistingKey,
          provider: {
            id,
            baseUrl,
            ...(apiKey ? { apiKey } : {}),
            models: [],
            auth: "apikey",
          },
        })
        if (!res.ok) {
          providerSaving = false
          const friendly = formatFriendlyError(res.error, {
            lang: state.lang,
            fallback: tr("Gagal menyimpan pengaturan provider", "Failed to save provider"),
          })
          providerFormError = friendly.hint ? `${friendly.summary} — ${friendly.hint}` : friendly.summary
          renderSettingsPane("providers", true)
          return
        }
        resetProviderFormState()
        const detectedNote =
          res.models && res.models.length > 0
            ? isEn
              ? ` (${res.models.length} models detected)`
              : ` (${res.models.length} model terdeteksi)`
            : ""
        showToast(
          `${tr("Provider tersimpan", "Provider saved")}: ${formatProviderDisplayName(id, baseUrl)}${detectedNote}`,
          2_400,
        )
        if (!state.live?.sid) {
          try {
            const nextDto = await rpc.request.bootstrap(
              state.daemon?.cwd ? { cwd: state.daemon.cwd } : undefined,
            )
            if (!nextDto.noProvider && nextDto.live.sid) {
              applySessionSnapshot(nextDto, true)
              renderTranscript(true)
              renderFooter()
              renderSidebarSessionsList()
              renderRuntimeDialogs()
              if (!nextDto.meta) void refreshWorkspaceMeta()
            }
          } catch {}
        }
        await openSettings("providers")
      } catch (e) {
        providerSaving = false
        const friendly = formatFriendlyError(e, {
          lang: state.lang,
          fallback: tr("Gagal menyimpan pengaturan provider", "Failed to save provider"),
        })
        providerFormError = friendly.hint ? `${friendly.summary} — ${friendly.hint}` : friendly.summary
        renderSettingsPane("providers", true)
      }
    }
    const saveProviderBtn = pane.querySelector<HTMLButtonElement>("#p-save")
    if (saveProviderBtn) saveProviderBtn.onclick = () => void submitProviderForm()
  } else if (tab === "sessions") {
    const stored = cachedSessions?.stored ?? []
    const turns = state.durableTurns ?? []
    const isBuild = state.live?.workMode === "BUILD"
    pane.innerHTML =
      `<div style="display:flex;justify-content:space-between;align-items:center;"><strong>${isEn ? `Saved Sessions (${stored.length})` : `Sesi Tersimpan (${stored.length})`}</strong>` +
      `<button type="button" class="btn primary" id="s-new-sess">${biIcon("plus-lg")}<span>${isEn ? "New Session" : "Sesi Baru"}</span></button></div>` +
      `<div style="display:flex;flex-direction:column;gap:6px;">${stored
        .slice(0, 20)
        .map((s) => {
          const isCur = s.sid === state.live?.sid
          const label = resolveSidebarSessionTitle({ title: s.title, preview: s.preview })
          const statusNote = s.pinned
            ? isEn
              ? "pinned"
              : "disematkan"
            : s.archived
              ? isEn
                ? "archived"
                : "diarsipkan"
              : ""
          const metaLine = [
            statusNote,
            new Date(s.updatedAt).toLocaleString(),
            s.turnCount !== undefined ? `${s.turnCount} turn` : "",
          ]
            .filter(Boolean)
            .join(" · ")
          return (
            `<div class="list-item ${isCur ? "selected" : ""}">` +
            `<div style="min-width:0;flex:1;">` +
            `<div style="display:flex;gap:8px;align-items:baseline;"><strong>${escapeHtml(label)}</strong><span class="f-meta">${escapeHtml(metaLine)}</span></div>` +
            `${s.preview && s.preview !== label ? `<div class="hist-preview f-meta">${escapeHtml(s.preview)}</div>` : ""}` +
            `</div>` +
            `<button type="button" class="btn ${isCur ? "primary" : ""}" data-open-sid="${escapeHtml(s.sid)}">${biIcon(isCur ? "check-lg" : "box-arrow-up-right")}<span>${isCur ? (isEn ? "Active" : "Aktif") : isEn ? "Open" : "Buka"}</span></button></div>`
          )
        })
        .join("") || `<span class="f-meta">${isEn ? "No saved sessions yet" : "Belum ada sesi tersimpan"}</span>`}</div>` +
      `<div class="settings-card">` +
      `<div style="display:flex;justify-content:space-between;align-items:center;">` +
      `<div><strong>${isEn ? "Rewind / Undo Per Turn" : "Rewind / Undo Per Turn"}</strong><div class="f-meta">${isBuild ? (isEn ? "BUILD mode: undo also restores disk files" : "Mode BUILD: undo juga memulihkan berkas disk") : isEn ? "DISCUSS mode: rewinds chat history" : "Mode DISCUSS: rewind riwayat percakapan"}</div></div>` +
      `<button type="button" class="btn" id="s-redo">${biIcon("arrow-clockwise")}<span>Redo</span></button></div>` +
      `<div style="display:flex;flex-direction:column;gap:6px;">${[...turns]
        .reverse()
        .slice(0, 12)
        .map(
          (t) =>
            `<div class="list-item nested"><span class="hist-preview">#${t.ordinal} ${escapeHtml(t.prompt)}</span>` +
            `<button type="button" class="btn" style="flex-shrink:0;" data-undo-ord="${t.ordinal}">${biIcon("arrow-counterclockwise")}<span>${isEn ? "Undo here" : "Undo ke sini"}</span></button></div>`,
        )
        .join("") || `<span class="f-meta">${isEn ? "No saved turns yet" : "Belum ada turn tersimpan"}</span>`}</div></div>`

    $("s-new-sess").onclick = async () => {
      activeModal = null
      renderModal()
      await startNewSession()
    }
    $("s-redo").onclick = () => void doRewind("redo")
    for (const btn of pane.querySelectorAll<HTMLButtonElement>("[data-open-sid]")) {
      btn.onclick = async () => {
        activeModal = null
        renderModal()
        await openSessionFromSidebar(btn.dataset.openSid ?? "")
      }
    }
    for (const btn of pane.querySelectorAll<HTMLButtonElement>("[data-undo-ord]")) {
      btn.onclick = async () => {
        const ord = Number(btn.dataset.undoOrd)
        const confirmed = await openConfirmModal({
          title: isEn ? `Undo to turn #${ord}?` : `Undo ke turn #${ord}?`,
          message: isBuild
            ? isEn
              ? "Conversation history and workspace disk files will be rewound to before this turn."
              : "Riwayat percakapan dan berkas disk workspace akan dikembalikan ke kondisi sebelum turn ini."
            : isEn
              ? "Conversation history will be rewound to before this turn."
              : "Riwayat percakapan akan dikembalikan ke kondisi sebelum turn ini.",
          confirmLabel: isEn ? "Undo" : "Undo",
          danger: true,
        })
        if (!confirmed) return
        void doRewind("undo", ord)
      }
    }
  } else if (tab === "status") {
    const u = state.live?.usage
    const ctx = state.live?.contextTokens ?? 0
    const win = state.live?.contextWindow ?? 0
    const pct = win > 0 ? Math.min(100, Math.round((ctx / win) * 100)) : 0
    const costStr = u?.cost != null ? `$${u.cost.toFixed(4)}` : "—"
    const tasks = cachedMeta?.tasks ?? []
    const mcp = cachedMeta?.mcpServers ?? []
    const lsp = cachedMeta?.lspServers ?? []
    const modelShown = state.live?.model
      ? formatModelDisplay(state.live.model, cachedMeta?.providers).displayText
      : "—"
    const diagText = [
      `Session: ${state.live?.sid ?? "—"}`,
      `Workspace: ${state.live?.cwd ?? "—"}`,
      `Model: ${modelShown}`,
      `Context: ${ctx.toLocaleString()} / ${win.toLocaleString()} (${pct}%)`,
      `Tokens (in/out/total): ${u?.inputTokens ?? 0} / ${u?.outputTokens ?? 0} / ${u?.totalTokens ?? 0}`,
      `Cache (read/write): ${u?.cacheReadTokens ?? 0} / ${u?.cacheWriteTokens ?? 0}`,
      `Cost: ${costStr}`,
      `Tools: ${state.live?.toolsCount ?? 0} · MCP: ${mcp.length} · LSP: ${lsp.length}`,
    ].join("\n")

    pane.innerHTML =
      `<div><strong>${isEn ? "Session Summary & Cost" : "Ringkasan Sesi & Biaya"}</strong>` +
      `<div class="ctx-bar" style="margin:6px 0 8px;"><div class="ctx-bar-fill" style="width:${pct}%"></div></div>` +
      `<div class="act-detail" style="margin:0;">${escapeHtml(diagText)}</div></div>` +
      `<div><strong>MCP & LSP Servers</strong><div class="act-detail" style="margin:4px 0 0;">` +
      `${mcp.length || lsp.length
        ? escapeHtml([
            ...mcp.map((m) => `[MCP] ${m.id}${m.command ? ` (${m.command})` : ""}`),
            ...lsp.map((l) => `[LSP] ${l.ext} -> ${l.command}`),
          ].join("\n"))
        : isEn
          ? "(no active MCP/LSP)"
          : "(tidak ada MCP/LSP aktif)"}</div></div>` +
      `<div><strong>Tasks (${tasks.length})</strong><div class="act-detail" style="margin:4px 0 0;">${tasks.length ? escapeHtml(tasks.map((t) => `[${t.status}] ${t.title}`).join("\n")) : isEn ? "(empty)" : "(kosong)"}</div></div>` +
      `<div><strong>Logs (${state.logs.length})</strong><div class="act-detail" style="margin:4px 0 0;max-height:150px;overflow-y:auto;">${state.logs.length ? escapeHtml(state.logs.slice(-60).join("\n")) : isEn ? "(no logs yet)" : "(belum ada log)"}</div></div>` +
      `<div style="display:flex;flex-wrap:wrap;gap:8px;">` +
      `<button type="button" class="btn primary" id="s-copy-diag">${biIcon("copy")}<span>Copy Diagnostics</span></button>` +
      `<button type="button" class="btn" id="s-copy-last">${biIcon("copy")}<span>${isEn ? "Copy Answer" : "Copy Jawaban"}</span></button>` +
      `<button type="button" class="btn" id="s-clear-logs">${biIcon("trash3")}<span>Clear Logs</span></button>` +
      `<button type="button" class="btn" id="s-clear-view">${biIcon("brush")}<span>Clear View</span></button></div>`

    $("s-copy-diag").onclick = () => {
      const full = `${diagText}\n\nLogs:\n${state.logs.slice(-60).join("\n")}`
      void navigator.clipboard
        .writeText(full)
        .then(() => showToast(tr("Diagnostik disalin", "Diagnostics copied")))
        .catch((e) => toastError(e, tr("Gagal menyalin diagnostik", "Failed to copy diagnostics")))
    }
    $("s-copy-last").onclick = () => copyLastAssistant()
    $("s-clear-logs").onclick = () => {
      state.logs = []
      renderSettingsPane("status", true)
    }
    $("s-clear-view").onclick = () => {
      clearTranscriptView()
      activeModal = null
      renderModal()
      elComposer.focus()
    }
  } else {
    const rows: Array<[string, string]> = isEn
      ? [
          ["Enter", "Send prompt / steer during active run"],
          ["Shift+Enter / Ctrl+J", "New line in composer"],
          ["Ctrl+V", "Paste long text (>160 chars) or screenshot image"],
          ["Ctrl+A", "Select full transcript when composer is empty"],
          ["Tab / Shift+Tab", "Toggle WorkMode (when empty) / switch auto ↔ ask"],
          ["Up / Down", "Navigate prompt history or dropdown items"],
          ["Ctrl+R", "Search prompt history (↑/↓ select, Enter use)"],
          ["Ctrl+B", "Show / hide left sidebar"],
          ["Ctrl+Shift+O", "Add a project folder"],
          ["Ctrl+,", "Open / close Settings dialog"],
          ["Alt+1..6 / arrows / Home / End", "Switch category in Settings"],
          ["Enter / A / Esc", "Approval: Allow Once / Allow Always / Deny"],
          ["1..9 / Esc", "Ask User: quick-pick option / cancel"],
          ["Esc / Esc x2", "Close modal / stop active run / clear draft"],
        ]
      : [
          ["Enter", "Kirim prompt / steer saat run aktif"],
          ["Shift+Enter / Ctrl+J", "Baris baru di composer"],
          ["Ctrl+V", "Tempel teks panjang (>160 char) atau gambar screenshot"],
          ["Ctrl+A", "Pilih seluruh transkrip saat composer kosong"],
          ["Tab / Shift+Tab", "Putar WorkMode (saat kosong) / ganti auto ↔ ask"],
          ["Up / Down", "Navigasi histori prompt atau item dropdown"],
          ["Ctrl+R", "Buka pencarian histori prompt (↑/↓ pilih, Enter pakai)"],
          ["Ctrl+B", "Tampilkan / sembunyikan sidebar halaman depan"],
          ["Ctrl+Shift+O", "Tambah folder proyek"],
          ["Ctrl+,", "Buka / tutup Pengaturan"],
          ["Alt+1..6 / panah / Home / End", "Pindah kategori Settings"],
          ["Enter / A / Esc", "Approval: Allow Once / Allow Always / Deny"],
          ["1..9 / Esc", "Ask User: pilih opsi cepat / batal"],
          ["Esc / Esc x2", "Tutup modal / hentikan run aktif / bersihkan draft"],
        ]
    pane.innerHTML =
      `<div class="pane-section-title inline-flex-row">${biIcon("keyboard")}<span>${isEn ? "Desktop Keyboard Shortcuts" : "Pintasan Keyboard Desktop"}</span></div>` +
      `<div class="kbd-grid">${rows
        .map(
          ([k, d]) =>
            `<div class="kbd-row"><span>${escapeHtml(d)}</span><kbd>${escapeHtml(k)}</kbd></div>`,
        )
        .join("")}</div>`
  }

  pane.scrollTop = prevScroll
}

function renderModal(): void {
  if (!activeModal) {
    setSmoothVisible(elModalBackdrop, false, 160, () => {
      elModalBackdrop.innerHTML = ""
    })
    return
  }

  const isEn = state.lang === "en"
  setSmoothVisible(elModalBackdrop, true, 160)

  if (activeModal.kind === "histSearch") {
    promptHistory = collectPromptHistory(state, promptHistory)
    const computeHits = (query: string) => {
      const ql = query.toLowerCase()
      return [...promptHistory].reverse().filter((h) => h.toLowerCase().includes(ql)).slice(0, 15)
    }
    elModalBackdrop.innerHTML =
      `<div class="modal" role="dialog" aria-modal="true" aria-label="${isEn ? "Search Prompt History" : "Cari Histori Prompt"}">` +
      `<div class="modal-head"><span class="inline-flex-row">${biIcon("clock-history")}<span>${isEn ? "Search Prompt History (Ctrl+R)" : "Cari Histori Prompt (Ctrl+R)"}</span></span><button type="button" class="btn" id="m-close">${biIcon("x-lg")}<span>Esc</span></button></div>` +
      `<div class="modal-body">` +
      `<input id="hist-q" class="input-box" value="${escapeHtml(activeModal.query)}" placeholder="${isEn ? "Type keywords... (↑/↓ select · Enter use)" : "Ketik kata kunci... (↑/↓ pilih · Enter pakai)"}" />` +
      `<div id="hist-hits" style="display:flex;flex-direction:column;gap:6px;"></div>` +
      `</div></div>`

    const inp = $<HTMLInputElement>("hist-q")
    const hitsBox = $<HTMLElement>("hist-hits")
    const pickHist = (val: string) => {
      elComposer.value = val
      activeModal = null
      renderModal()
      autoResizeComposer()
      elComposer.focus()
    }
    const paintHits = () => {
      const modal = activeModal
      if (modal?.kind !== "histSearch") return
      const hits = computeHits(modal.query)
      if (hits.length === 0) modal.idx = 0
      else modal.idx = Math.max(0, Math.min(hits.length - 1, modal.idx))
      const selIdx = modal.idx
      hitsBox.innerHTML =
        hits
          .map(
            (h, i) =>
              `<div class="list-item ${i === selIdx ? "selected" : ""}" data-hist-pick="${escapeHtml(h)}"><span class="hist-preview">${escapeHtml(h)}</span></div>`,
          )
          .join("") || `<div class="f-meta">${isEn ? "No matching history" : "Belum ada histori cocok"}</div>`
      for (const row of hitsBox.querySelectorAll<HTMLElement>("[data-hist-pick]")) {
        row.onclick = () => pickHist(row.dataset.histPick ?? "")
      }
      hitsBox.querySelector<HTMLElement>(".list-item.selected")?.scrollIntoView({ block: "nearest" })
    }
    paintHits()
    inp.focus()
    inp.setSelectionRange(inp.value.length, inp.value.length)
    inp.oninput = () => {
      if (activeModal?.kind === "histSearch") {
        activeModal.query = inp.value
        activeModal.idx = 0
        paintHits()
      }
    }
    inp.onkeydown = (e) => {
      if (activeModal?.kind !== "histSearch") return
      const hits = computeHits(activeModal.query)
      if (e.key === "ArrowDown" && hits.length > 0) {
        e.preventDefault()
        activeModal.idx = (activeModal.idx + 1) % hits.length
        paintHits()
        return
      }
      if (e.key === "ArrowUp" && hits.length > 0) {
        e.preventDefault()
        activeModal.idx = (activeModal.idx - 1 + hits.length) % hits.length
        paintHits()
        return
      }
      if (e.key === "Enter" && hits.length > 0) {
        e.preventDefault()
        pickHist(hits[activeModal.idx] ?? hits[0]!)
      }
    }
    $("m-close").onclick = () => {
      activeModal = null
      renderModal()
      elComposer.focus()
    }
    return
  }

  const tab = activeModal.tab
  const sideNavHtml = getSettingsTabs().map(
    (t) =>
      `<button type="button" id="settings-tab-${t.id}" role="tab" aria-controls="settings-pane" aria-keyshortcuts="Alt+${t.key}" title="Alt+${t.key}" aria-selected="${t.id === tab ? "true" : "false"}" tabindex="${t.id === tab ? "0" : "-1"}" class="side-btn ${t.id === tab ? "active" : ""}" data-stab="${t.id}">` +
      `<span class="side-main">${biIcon(t.icon)}<span>${t.label}</span></span></button>`,
  ).join("")
  const settingsNavOrientation = window.matchMedia("(max-width: 680px)").matches ? "horizontal" : "vertical"

  elModalBackdrop.innerHTML =
    `<div class="modal settings-modal" role="dialog" aria-modal="true" aria-label="${isEn ? "Settings" : "Pengaturan"}">` +
    `<div class="modal-head"><span class="inline-flex-row settings-title">${biIcon("gear")}<span>${isEn ? "Settings" : "Pengaturan"}</span></span><button type="button" class="settings-close" id="m-close" title="${isEn ? "Close settings (Esc)" : "Tutup pengaturan (Esc)"}" aria-label="${isEn ? "Close settings" : "Tutup pengaturan"}">${biIcon("x-lg")}</button></div>` +
    `<div class="settings-shell">` +
    `<aside class="settings-sidebar">` +
    `<nav class="side-nav" role="tablist" aria-orientation="${settingsNavOrientation}">${sideNavHtml}</nav>` +
    `</aside>` +
    `<div id="settings-pane" class="settings-pane" role="tabpanel" aria-labelledby="settings-tab-${tab}"></div>` +
    `</div></div>`

  $("m-close").onclick = () => {
    activeModal = null
    resetProviderFormState()
    renderModal()
    elComposer.focus()
  }
  const sideBtns = [...elModalBackdrop.querySelectorAll<HTMLButtonElement>("[data-stab]")]
  for (let i = 0; i < sideBtns.length; i++) {
    const btn = sideBtns[i]!
    btn.onclick = () => void openSettings(btn.dataset.stab as SettingsTab)
    btn.onkeydown = (e) => {
      const orientation = window.matchMedia("(max-width: 680px)").matches ? "horizontal" : "vertical"
      const forwardKeys = orientation === "vertical" ? ["ArrowDown"] : ["ArrowRight"]
      const backwardKeys = orientation === "vertical" ? ["ArrowUp"] : ["ArrowLeft"]
      let targetIndex = i
      if (forwardKeys.includes(e.key)) targetIndex = (i + 1) % sideBtns.length
      else if (backwardKeys.includes(e.key)) targetIndex = (i - 1 + sideBtns.length) % sideBtns.length
      else if (e.key === "Home") targetIndex = 0
      else if (e.key === "End") targetIndex = sideBtns.length - 1
      else return
      e.preventDefault()
      const nextBtn = sideBtns[targetIndex]!
      void openSettings(nextBtn.dataset.stab as SettingsTab)
      elModalBackdrop.querySelector<HTMLButtonElement>(`#${nextBtn.id}`)?.focus()
    }
  }
  renderSettingsPane(tab)
  if (!elModalBackdrop.contains(document.activeElement)) {
    const initialFocus =
      tab === "models"
        ? elModalBackdrop.querySelector<HTMLButtonElement>("#model-list [data-pick-model]")
        : null
    const focusTarget = initialFocus ?? elModalBackdrop.querySelector<HTMLElement>(".side-btn.active")
    focusTarget?.focus()
  }
}

async function sendApprovalDecision(
  a: DesktopApprovalDto,
  decision: "accept" | "deny" | "always",
): Promise<void> {
  state.pendingApprovals = state.pendingApprovals.filter((x) => x.approvalId !== a.approvalId)
  renderRuntimeDialogs()
  restoreFocusAfterModal()
  try {
    const res = await rpc.request.decideApproval({
      sid: a.sid,
      approvalId: a.approvalId,
      decision,
    })
    if (!res.ok && res.error) toastError(res.error)
  } catch (e) {
    toastError(e, tr("Gagal mengirim keputusan approval", "Failed to send approval decision"))
  }
}

async function sendAskAnswer(a: DesktopAskDto, answer: string | null): Promise<void> {
  state.pendingAsks = state.pendingAsks.filter((x) => x.askId !== a.askId)
  renderRuntimeDialogs()
  restoreFocusAfterModal()
  try {
    const res = await rpc.request.answerAsk({
      sid: a.sid,
      askId: a.askId,
      answer,
    })
    if (!res.ok && res.error) toastError(res.error)
  } catch (e) {
    toastError(e, tr("Gagal mengirim jawaban", "Failed to send answer"))
  }
}

// ── Event Listener DOM & Keyboard Mirip CLI ─────────────────────────────────

elTranscript.addEventListener("click", (e) => {
  const target = e.target as HTMLElement
  const loadMoreBtn = target.closest<HTMLElement>("[data-load-earlier-turns]")
  if (loadMoreBtn) {
    pinBottomUntilUserScroll = false
    const prevHeight = elTranscript.scrollHeight
    const prevTop = elTranscript.scrollTop
    visibleTurnsLimit += TRANSCRIPT_LOAD_STEP
    renderTranscript(false)
    lastProgrammaticScrollAt = Date.now()
    elTranscript.scrollTop = prevTop + (elTranscript.scrollHeight - prevHeight)
    updateScrollBottomBtn()
    return
  }
  const quickBtn = target.closest<HTMLElement>("[data-quick-cmd]")
  if (quickBtn) {
    const act = quickBtn.dataset.quickCmd
    if (act === "project") void pickAndOpenWorkspaceFolder()
    else if (act === "settings") void openSettings("workspace")
    else if (act === "models") void openSettings("models")
    else if (act === "sessions") focusSidebarSessions()
    else if (act === "mention") {
      const pos = elComposer.selectionStart ?? elComposer.value.length
      elComposer.setRangeText("@", pos, pos, "end")
      autoResizeComposer()
      updateDropdown()
      elComposer.focus()
    }
    return
  }
  const activityDetailBtn = target.closest<HTMLElement>("[data-toggle-activity-detail]")
  if (activityDetailBtn) {
    const clusterKey = activityDetailBtn.dataset.toggleActivityDetail
    const toolCallId = activityDetailBtn.dataset.activityId
    const turnEl = activityDetailBtn.closest<HTMLElement>("[data-turn-id]")
    if (clusterKey && toolCallId && turnEl) {
      const open = expandedActivityDetails.get(clusterKey) ?? new Set<string>()
      if (open.has(toolCallId)) open.delete(toolCallId)
      else open.add(toolCallId)
      if (open.size === 0) expandedActivityDetails.delete(clusterKey)
      else expandedActivityDetails.set(clusterKey, open)
      const turnId = Number(turnEl.dataset.turnId)
      const turn = state.turns.find((item) => item.turnId === turnId)
      if (turn) turn.revision++
      renderTranscript(false)
    }
    return
  }
  const copyTextBtn = target.closest<HTMLElement>("[data-copy-text]")
  if (copyTextBtn) {
    const text = copyTextBtn.dataset.copyText ?? ""
    if (text) {
      void navigator.clipboard
        .writeText(text)
        .then(() => showToast(tr("Disalin", "Copied")))
        .catch((err) => toastError(err, tr("Gagal menyalin", "Failed to copy")))
    }
    return
  }
  const filterBtn = target.closest<HTMLElement>("[data-cluster-filter]")
  if (filterBtn) {
    const key = filterBtn.dataset.clusterFilter
    const mode = filterBtn.dataset.filterMode === "failed" ? "failed" : "all"
    const turnEl = filterBtn.closest<HTMLElement>("[data-turn-id]")
    if (key) {
      expandedClusterFilters.set(key, mode)
      const tid = turnEl ? Number(turnEl.dataset.turnId) : NaN
      const t = state.turns.find((x) => x.turnId === tid)
      if (t) t.revision++
      renderTranscript(false)
    }
    return
  }
  const clusterBtn = target.closest<HTMLElement>("[data-toggle-cluster]")
  if (clusterBtn) {
    const key = clusterBtn.dataset.toggleCluster
    const tab = clusterBtn.dataset.clusterTab as ClusterPanelKind | undefined
    const turnEl = clusterBtn.closest<HTMLElement>("[data-turn-id]")
    if (key && tab) {
      if (expandedClusterPanels.get(key) === tab) {
        expandedClusterPanels.delete(key)
      } else {
        expandedClusterPanels.set(key, tab)
      }
      const tid = turnEl ? Number(turnEl.dataset.turnId) : NaN
      const t = state.turns.find((x) => x.turnId === tid)
      if (t) t.revision++
      renderTranscript(false)
    }
    return
  }
  const copyPromptBtn = target.closest<HTMLElement>("[data-copy-prompt]")
  if (copyPromptBtn) {
    const tid = Number(copyPromptBtn.dataset.copyPrompt)
    const turn = state.turns.find((x) => x.turnId === tid)
    if (turn?.userPrompt) {
      void navigator.clipboard
        .writeText(turn.userPrompt)
        .then(() => showToast(tr("Prompt disalin", "Prompt copied")))
        .catch((err) => toastError(err, tr("Gagal menyalin prompt", "Failed to copy prompt")))
    }
    return
  }
  const undoPromptBtn = target.closest<HTMLElement>("[data-undo-prompt]")
  if (undoPromptBtn) {
    const ordinal = Number(undoPromptBtn.dataset.undoPrompt)
    const turn = state.durableTurns.find((record) => record.ordinal === ordinal)
    const view = turn && state.turns.find((item) => item.turnId === turn.turnId)
    if (!turn || !view || view.status === "running" || !state.live?.sid || view.optimistic) return
    const isBuild = state.live.workMode === "BUILD"
    void openConfirmModal({
      title: tr(`Undo mulai dari prompt #${ordinal}?`, `Undo from prompt #${ordinal}?`),
      message: isBuild
        ? tr(
            "Riwayat percakapan setelah prompt ini dan perubahan berkas disk akan dikembalikan, lalu teks prompt dipulihkan ke composer.",
            "Conversation history from this prompt onward and disk file changes will be rewound, and the prompt text will be restored to the composer.",
          )
        : tr(
            "Riwayat percakapan mulai dari prompt ini akan dikembalikan, lalu teks prompt dipulihkan ke composer.",
            "Conversation history from this prompt onward will be rewound, and the prompt text will be restored to the composer.",
          ),
      confirmLabel: tr("Undo", "Undo"),
      danger: true,
    }).then((confirmed) => {
      if (confirmed) void doRewind("undo", ordinal)
    })
    return
  }
  const continueBtn = target.closest<HTMLElement>("[data-continue-turn]")
  if (continueBtn) {
    void submitDirectPromptText(
      tr(
        "Lanjutkan dari progres terakhir yang sudah selesai.",
        "Continue from the last completed progress.",
      ),
    )
    return
  }
  const copyTurnBtn = target.closest<HTMLElement>("[data-copy-turn]")
  if (copyTurnBtn) {
    const tid = Number(copyTurnBtn.dataset.copyTurn)
    const t = state.turns.find((x) => x.turnId === tid)
    if (t?.assistantText.trim()) {
      void navigator.clipboard
        .writeText(t.assistantText)
        .then(() => showToast(tr("Jawaban disalin", "Answer copied")))
        .catch((err) => toastError(err, tr("Gagal menyalin jawaban", "Failed to copy answer")))
    }
    return
  }
  const copyBtn = target.closest<HTMLElement>("[data-copy-text]")
  if (copyBtn) {
    void navigator.clipboard
      .writeText(copyBtn.dataset.copyText ?? "")
      .then(() => showToast(tr("Kode disalin", "Code copied")))
      .catch((err) => toastError(err, tr("Gagal menyalin kode", "Failed to copy code")))
    return
  }
  const link = target.closest<HTMLElement>("[data-external-url]")
  if (link) {
    e.preventDefault()
    void rpc.request.openExternalUrl({ url: link.dataset.externalUrl ?? "" })
  }
})

document.addEventListener("selectionchange", () => {
  if (!deferredSelectionRender) return
  const sel = window.getSelection()
  if (!sel || sel.isCollapsed) {
    deferredSelectionRender = false
    renderTranscript(isNearBottom())
  }
})

elDropdown.addEventListener("click", (e) => {
  const item = (e.target as HTMLElement).closest<HTMLElement>("[data-dd-idx]")
  if (item) applyDropdownItem(Number(item.dataset.ddIdx))
})

elAttachments.addEventListener("click", (e) => {
  const btn = (e.target as HTMLElement).closest<HTMLElement>("[data-rm-file]")
  if (!btn) return
  const [removed] = attachedFiles.splice(Number(btn.dataset.rmFile), 1)
  if (removed) discardAttachmentSelections([removed])
  renderAttachments()
  renderSendStopBtn()
})

$("btn-attach").onclick = async () => {
  const sid = state.live?.sid
  if (!sid) {
    showToast(tr("Sesi workspace belum siap", "Workspace session is not ready yet"))
    return
  }
  try {
    const res = await rpc.request.pickFiles({ sid })
    if (res.error) toastError(res.error)
    else appendAttachmentSelections(res.selections, sid)
  } catch (e) {
    toastError(e, tr("Gagal memilih berkas", "Failed to pick files"))
  }
}

$("btn-send-stop").onclick = () => {
  if (state.readOnlyWatch) return
  const running = state.live?.runState.status === "RUNNING"
  const hasDraft = elComposer.value.trim().length > 0 || attachedFiles.length > 0
  if (running && !hasDraft && state.live?.sid) {
    void requestStopActiveRun()
    return
  }
  void submitComposer()
}

$("f-workmode").onclick = () => void toggleWorkMode()
$("f-permmode").onclick = () => void togglePermissionMode()
$("f-model").onclick = () => void openSettings("models")
$("f-bg").onclick = () => {
  const curSid = state.live?.sid ?? ""
  const bg = (cachedSessions?.hosted ?? []).find(
    (h) => h.hosted && h.runStatus === "RUNNING" && h.sid !== curSid,
  )
  if (bg?.sid) void openSessionFromSidebar(bg.sid, bg.cwd)
}

elSidebarToggle.onclick = () => toggleSidebar()
elTbNewSession.onclick = () => void startNewSession()
elTbDrag.ondblclick = () => {
  void invokeWindowAction("toggleMaximize")
}
elWinMin.onclick = () => void invokeWindowAction("minimize")
elWinMax.onclick = () => void invokeWindowAction("toggleMaximize")
elWinClose.onclick = () => void invokeWindowAction("close")
elSidebarAddProject.onclick = () => void pickAndOpenWorkspaceFolder()
$("sb-settings").onclick = () => void openSettings("workspace")
elSidebarUpdate.onclick = () => void installDesktopUpdateFromUi()

function syncSidebarSearchUi(): void {
  elSidebarHeadLabel.classList.toggle("hidden", sidebarSearchOpen)
  elSidebarSearchWrap.classList.toggle("hidden", !sidebarSearchOpen)
  elSidebarSearchToggle.setAttribute("aria-expanded", String(sidebarSearchOpen))
  const isEn = state.lang === "en"
  const title = sidebarSearchOpen
    ? isEn ? "Close search" : "Tutup pencarian"
    : isEn ? "Search sessions" : "Cari sesi"
  elSidebarSearchToggle.title = title
  elSidebarSearchToggle.setAttribute("aria-label", title)
  const icon = elSidebarSearchToggle.querySelector(".bi-icon")
  if (icon) icon.className = `bi bi-icon ${sidebarSearchOpen ? "bi-x-lg" : "bi-search"}`
}

function openSidebarSearch(): void {
  sidebarSearchOpen = true
  syncSidebarSearchUi()
  renderSidebarSessionsList()
  elSidebarSearch.focus()
  elSidebarSearch.select()
}

function focusSidebarSessions(): void {
  if (elSidebar.classList.contains("collapsed")) toggleSidebar(true)
  const sessionButtons = [...elSidebarSessions.querySelectorAll<HTMLButtonElement>("[data-sb-sid]")]
  const activeSid = state.live?.sid
  const target = sessionButtons.find((button) => button.dataset.sbSid === activeSid) ?? sessionButtons[0]
  if (target) {
    target.focus()
    target.scrollIntoView({ block: "nearest" })
  } else {
    elSidebarAddProject.focus()
  }
}

function closeSidebarSearch(clearQuery = true): void {
  if (!sidebarSearchOpen && !sidebarSearchQuery) return
  sidebarSearchOpen = false
  if (clearQuery) {
    sidebarSearchQuery = ""
    elSidebarSearch.value = ""
  }
  syncSidebarSearchUi()
  renderSidebarSessionsList()
}

elSidebarSearchToggle.onclick = (e) => {
  e.stopPropagation()
  if (sidebarSearchOpen) closeSidebarSearch(true)
  else openSidebarSearch()
}
elSidebarSearch.oninput = () => {
  sidebarSearchQuery = elSidebarSearch.value
  renderSidebarSessionsList()
}
elSidebarSearch.onkeydown = (e) => {
  if (e.key === "Escape") {
    e.preventDefault()
    e.stopPropagation()
    closeSidebarSearch(true)
    elSidebarSearchToggle.focus()
  }
}
elSidebarSessions.addEventListener("click", (e) => {
  const tgt = e.target as HTMLElement
  const projectAddBtn = tgt.closest<HTMLElement>("[data-project-add]")
  if (projectAddBtn?.dataset.projectAdd) {
    e.stopPropagation()
    void startNewSessionInProject(projectAddBtn.dataset.projectAdd)
    return
  }
  const projectBtn = tgt.closest<HTMLElement>("[data-project-toggle]")
  if (projectBtn?.dataset.projectToggle) {
    e.stopPropagation()
    const key = projectBtn.dataset.projectToggle
    const group = projectBtn.closest<HTMLElement>(".sb-group")
    const path = projectBtn.dataset.projectPath ?? group?.dataset.projectPath ?? ""
    // Proyek kosong yang bukan workspace aktif langsung berpindah saat diklik agar tak perlu 2 langkah.
    if (group?.dataset.projectEmpty === "1" && !group.classList.contains("current") && path) {
      void startNewSessionInProject(path)
      return
    }
    const collapsed = !collapsedSidebarProjects.has(key)
    if (collapsed) collapsedSidebarProjects.add(key)
    else collapsedSidebarProjects.delete(key)
    saveCollapsedProjects()
    const sessions = group?.querySelector<HTMLElement>(".sb-project-sessions")
    if (sessions) sessions.hidden = collapsed
    if (sessions) {
      if (!collapsed) {
        sessions.classList.remove("just-expanded")
        void sessions.offsetWidth
        sessions.classList.add("just-expanded")
        sessions.addEventListener(
          "animationend",
          () => sessions.classList.remove("just-expanded"),
          { once: true },
        )
      } else {
        sessions.classList.remove("just-expanded")
      }
    }
    projectBtn.setAttribute("aria-expanded", String(!collapsed))
    const chevron = projectBtn.querySelector<HTMLElement>(".sb-project-chevron")
    chevron?.classList.toggle("bi-chevron-right", collapsed)
    chevron?.classList.toggle("bi-chevron-down", !collapsed)
    const folderIcon = projectBtn.querySelector<HTMLElement>(".sb-project-folder")
    folderIcon?.classList.toggle("bi-folder", collapsed)
    folderIcon?.classList.toggle("bi-folder2-open", !collapsed)
    const label = projectBtn.querySelector<HTMLElement>(".sb-project-label")?.textContent?.trim() ?? ""
    const toggleLabel = collapsed
      ? (state.lang === "en" ? "Expand " : "Tampilkan ") + label
      : (state.lang === "en" ? "Collapse " : "Sembunyikan ") + label
    projectBtn.setAttribute("aria-label", toggleLabel)
    return
  }
  const archBtn = tgt.closest<HTMLElement>("[data-toggle-archived]")
  if (archBtn) {
    showArchivedSessions = !showArchivedSessions
    lastSidebarSig = ""
    renderSidebarSessionsList()
    return
  }
  const btn = tgt.closest<HTMLElement>("[data-sb-sid]")
  if (btn?.dataset.sbSid) {
    void openSessionFromSidebar(btn.dataset.sbSid, btn.dataset.sbCwd)
  }
})

function setupSidebarResizer(): void {
  let prevWidth = sidebarWidth
  let dragCollapsed = false
  let activePointerId: number | null = null

  const finishDrag = (commit: boolean, pointerId?: number) => {
    if (!sidebarResizeActive) return
    sidebarResizeActive = false
    elLayout.classList.remove("sidebar-resizing")
    elSidebar.classList.remove("drag-snap-close")
    elSidebarResizer.classList.remove("resizing")
    window.removeEventListener("pointermove", handleWindowMove)
    window.removeEventListener("pointerup", handleWindowUp)
    window.removeEventListener("pointercancel", handleWindowCancel)
    window.removeEventListener("blur", handleWindowBlur)
    const releaseId = pointerId ?? activePointerId
    activePointerId = null
    if (releaseId !== null) {
      try {
        elSidebarResizer.releasePointerCapture(releaseId)
      } catch {
        // Abaikan bila pointer sudah dilepas oleh WebView.
      }
    }
    if (commit) {
      if (dragCollapsed) {
        sidebarWidth = prevWidth
        saveSidebarWidth(prevWidth)
        applySidebarWidth(prevWidth)
        toggleSidebar(false)
      } else {
        saveSidebarWidth(sidebarWidth)
      }
    } else {
      sidebarWidth = prevWidth
      applySidebarWidth(prevWidth)
    }
    // Drag lebar adalah aksi manual: jangan biarkan auto langsung menutup
    // sidebar yang baru saja dibuka/dilebarkan di zona sempit.
    if (commit && sidebarOpen && sidebarAuto) {
      const width = window.innerWidth
      if (Number.isFinite(width) && width > 0) {
        sidebarManualZone = sidebarAutoZone(width, currentScreenWidth())
        lastAutoOpen = true
      }
    }
    syncSidebarAutoLayout()
    syncSidebarLayout()
    layoutResponsiveFooter()
  }

  const handleWindowMove = (e: PointerEvent) => {
    if (!sidebarResizeActive) return
    const next = computeDraggedSidebarWidth(e.clientX, window.innerWidth, prevWidth)
    dragCollapsed = next.collapsed
    if (next.collapsed) {
      elSidebar.classList.add("drag-snap-close")
      elSidebar.style.setProperty("--sidebar-width", "0px")
    } else {
      elSidebar.classList.remove("drag-snap-close")
      sidebarWidth = next.width
      applySidebarWidth(next.width)
    }
    scheduleFooterReflow()
  }

  const handleWindowUp = (e: PointerEvent) => finishDrag(true, e.pointerId)
  const handleWindowCancel = (e: PointerEvent) => finishDrag(false, e.pointerId)
  const handleWindowBlur = () => finishDrag(true)

  elSidebarResizer.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return
    e.preventDefault()
    prevWidth = sidebarWidth
    dragCollapsed = false
    sidebarResizeActive = true
    activePointerId = e.pointerId
    elLayout.classList.add("sidebar-resizing")
    elSidebarResizer.classList.add("resizing")
    try {
      elSidebarResizer.setPointerCapture(e.pointerId)
    } catch {
      // Beberapa host WebView tidak mendukung capture; listener window tetap menangani drag.
    }
    window.addEventListener("pointermove", handleWindowMove)
    window.addEventListener("pointerup", handleWindowUp)
    window.addEventListener("pointercancel", handleWindowCancel)
    window.addEventListener("blur", handleWindowBlur)
  })

  elSidebarResizer.addEventListener("keydown", (e) => {
    const nextWidth = computeKeyboardSidebarWidth(e.key, sidebarWidth, window.innerWidth)
    if (nextWidth === undefined) return
    e.preventDefault()
    sidebarWidth = nextWidth
    saveSidebarWidth(nextWidth)
    applySidebarWidth(nextWidth)
    layoutResponsiveFooter()
  })

  elSidebarResizer.addEventListener("dblclick", () => {
    sidebarWidth = SIDEBAR_DEFAULT_WIDTH
    saveSidebarWidth(SIDEBAR_DEFAULT_WIDTH)
    applySidebarWidth(SIDEBAR_DEFAULT_WIDTH)
    if (!sidebarOpen) toggleSidebar(true)
    layoutResponsiveFooter()
  })
}

setupSidebarResizer()

function scrollTranscriptTo(top: number): void {
  elTranscript.scrollTo({
    top,
    behavior: prefersReducedMotion() ? "auto" : "smooth",
  })
}

function scrollTranscriptBy(delta: number): void {
  elTranscript.scrollBy({
    top: delta,
    behavior: prefersReducedMotion() ? "auto" : "smooth",
  })
}

elTranscript.addEventListener(
  "wheel",
  (e) => {
    if (e.deltaY < 0) pinBottomUntilUserScroll = false
  },
  { passive: true },
)
elTranscript.addEventListener(
  "pointerdown",
  () => {
    pinBottomUntilUserScroll = false
  },
  { passive: true },
)
elTranscript.addEventListener(
  "scroll",
  () => {
    if (Date.now() - lastProgrammaticScrollAt > 80 && !isNearBottom()) {
      pinBottomUntilUserScroll = false
    }
    updateScrollBottomBtn()
  },
  { passive: true },
)
elScrollBottom.onclick = () => {
  beginTranscriptBottomPin()
  elComposer.focus()
}

elModalBackdrop.addEventListener("click", (e) => {
  if (e.target === elModalBackdrop && activeModal) {
    activeModal = null
    resetProviderFormState()
    renderModal()
    elComposer.focus()
  }
})

elComposer.addEventListener("input", () => {
  draftUndoStack.push(elComposer.value)
  if (draftUndoStack.length > 50) draftUndoStack.shift()
  autoResizeComposer()
  updateDropdown()
  renderSendStopBtn()
})

function attachClipboardImageBlob(blob: Blob, mimeType: string, name = "screenshot"): void {
  const sid = state.live?.sid
  if (!sid) {
    showToast(tr("Sesi workspace belum siap", "Workspace session is not ready yet"))
    return
  }
  const reader = new FileReader()
  reader.onload = async () => {
    const base64 = typeof reader.result === "string" ? reader.result : ""
    if (!base64) return
    try {
      const res = await rpc.request.stageClipboardImage({
        sid,
        mimeType,
        base64,
        name,
      })
      if (res.ok && res.selection) {
        if (!appendAttachmentSelections([res.selection], sid)) return
        showToast(tr("Gambar dari clipboard dilampirkan", "Image attached from clipboard"), 1_800)
      } else if (res.error) {
        toastError(res.error)
      }
    } catch (err) {
      toastError(err, tr("Gagal menempel gambar clipboard", "Failed to paste clipboard image"))
    }
  }
  reader.readAsDataURL(blob)
}

function insertComposerPastedText(text: string, start: number, end: number): boolean {
  const lineCount = text.split(/\r?\n/).length
  if (lineCount < 2 && text.length < 160) return false
  const baseToken = `{paste text ${lineCount} line${lineCount === 1 ? "" : "s"}}`
  let token = baseToken
  let suffix = 2
  while (pasteBlocks.some((b) => b.token === token) || elComposer.value.includes(token)) {
    token = `{paste text ${lineCount} line${lineCount === 1 ? "" : "s"} #${suffix}}`
    suffix++
  }
  pasteBlocks.push({ token, raw: text })
  elComposer.setRangeText(token, start, end, "end")
  // Jangan diam-diam mengganti teks besar dengan token: beri tahu bahwa isi
  // asli tetap disimpan dan akan dikirim utuh (UDSK-15).
  showToast(
    tr(
      `Teks ${text.length.toLocaleString("id-ID")} karakter ditempel sebagai ${token}`,
      `${text.length.toLocaleString("en-US")} characters pasted as ${token}`,
    ),
    2_500,
  )
  draftUndoStack.push(elComposer.value)
  if (draftUndoStack.length > 50) draftUndoStack.shift()
  autoResizeComposer()
  updateDropdown()
  renderSendStopBtn()
  return true
}

elComposer.addEventListener("paste", (e) => {
  const items = e.clipboardData?.items
  if (items) {
    for (const item of items) {
      if (item.type.startsWith("image/")) {
        const blob = item.getAsFile()
        if (!blob) continue
        e.preventDefault()
        attachClipboardImageBlob(blob, item.type, blob.name || "screenshot")
        return
      }
    }
  }

  const text = e.clipboardData?.getData("text/plain")
  if (!text) return
  const start = elComposer.selectionStart ?? elComposer.value.length
  const end = elComposer.selectionEnd ?? elComposer.value.length
  if (insertComposerPastedText(text, start, end)) {
    e.preventDefault()
  }
})

elComposer.addEventListener("keydown", (e) => {
  if (ddItems.length > 0) {
    if (e.key === "ArrowDown") {
      e.preventDefault()
      ddIndex = (ddIndex + 1) % ddItems.length
      updateDropdown()
      return
    }
    if (e.key === "ArrowUp") {
      e.preventDefault()
      ddIndex = (ddIndex - 1 + ddItems.length) % ddItems.length
      updateDropdown()
      return
    }
    if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) {
      e.preventDefault()
      applyDropdownItem(ddIndex)
      return
    }
    if (e.key === "Escape") {
      e.preventDefault()
      ddItems = []
      setSmoothVisible(elDropdown, false, 100, () => {
        elDropdown.innerHTML = ""
        updateScrollBottomBtn()
      })
      return
    }
  }

  if (e.key === "Enter" && !e.shiftKey && !e.ctrlKey && !e.metaKey) {
    e.preventDefault()
    void submitComposer()
    return
  }
  if (e.ctrlKey && e.key.toLowerCase() === "j") {
    e.preventDefault()
    const pos = elComposer.selectionStart ?? elComposer.value.length
    elComposer.setRangeText("\n", pos, pos, "end")
    autoResizeComposer()
    return
  }
  if (e.key === "Tab" && e.shiftKey) {
    e.preventDefault()
    void togglePermissionMode()
    return
  }
  if (e.key === "Tab" && !e.shiftKey) {
    // Tab bukan tombol fokus saat composer berisi draft: jangan biarkan fokus
    // meninggalkan textarea tanpa penjelasan. Shift+Tab tetap untuk akses alat.
    e.preventDefault()
    if (elComposer.value === "") void toggleWorkMode()
    else
      showToast(
        tr(
          "Tab memutar WorkMode saat composer kosong; Shift+Tab mengganti akses alat",
          "Tab switches WorkMode when the composer is empty; Shift+Tab changes tool access",
        ),
        2_200,
        "warn",
      )
    return
  }
  const browsingHistory =
    historyCursor >= 0 && elComposer.value === promptHistory[historyCursor]
  if (
    e.key === "ArrowUp" &&
    (elComposer.selectionStart === 0 || browsingHistory) &&
    promptHistory.length > 0
  ) {
    e.preventDefault()
    if (historyCursor < 0) {
      savedPromptDraft = elComposer.value
      historyCursor = promptHistory.length - 1
    } else if (historyCursor > 0) historyCursor--
    elComposer.value = promptHistory[historyCursor] ?? ""
    elComposer.setSelectionRange(elComposer.value.length, elComposer.value.length)
    autoResizeComposer()
    return
  }
  if (e.key === "ArrowDown" && historyCursor >= 0) {
    e.preventDefault()
    if (historyCursor < promptHistory.length - 1) {
      historyCursor++
      elComposer.value = promptHistory[historyCursor] ?? ""
    } else {
      historyCursor = -1
      // Kembalikan draft yang belum dikirim, bukan mengosongkannya.
      elComposer.value = savedPromptDraft
      savedPromptDraft = ""
    }
    elComposer.setSelectionRange(elComposer.value.length, elComposer.value.length)
    autoResizeComposer()
    return
  }
  if (e.ctrlKey && e.key.toLowerCase() === "r") {
    e.preventDefault()
    activeModal = { kind: "histSearch", query: "", idx: 0 }
    renderModal()
    return
  }
  if (e.ctrlKey && e.key.toLowerCase() === "z" && !e.shiftKey) {
    if (draftUndoStack.length > 1) {
      e.preventDefault()
      draftUndoStack.pop()
      elComposer.value = draftUndoStack[draftUndoStack.length - 1] ?? ""
      autoResizeComposer()
    }
    return
  }
  if (e.key === "PageUp") {
    e.preventDefault()
    scrollTranscriptBy(-elTranscript.clientHeight * 0.75)
    return
  }
  if (e.key === "PageDown") {
    e.preventDefault()
    scrollTranscriptBy(elTranscript.clientHeight * 0.75)
    return
  }
  if (e.ctrlKey && e.key.toLowerCase() === "a" && elComposer.value === "" && !activeModal) {
    if (state.turns.length > 0) {
      e.preventDefault()
      const sel = window.getSelection()
      sel?.removeAllRanges()
      sel?.selectAllChildren(elTranscript)
    }
    return
  }
  if ((e.key === "Home" || e.key === "End") && elComposer.value === "") {
    e.preventDefault()
    if (e.key === "Home") {
      pinBottomUntilUserScroll = false
      scrollTranscriptTo(0)
    } else {
      scrollTranscriptTo(elTranscript.scrollHeight)
    }
  }
})

window.addEventListener("keydown", (e) => {
  const hasConfirmDialog = activeConfirmResolve !== null
  const hasRuntimeDialog = state.pendingApprovals.length > 0 || state.pendingAsks.length > 0
  const focusContainer = hasConfirmDialog
    ? elConfirmBackdrop
    : hasRuntimeDialog
      ? elRuntimeBackdrop
      : activeModal
        ? elModalBackdrop
        : null

  if (focusContainer && e.key === "Tab") {
    const focusables = [
      ...focusContainer.querySelectorAll<HTMLElement>(
        "button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex='-1'])",
      ),
    ].filter((el) => el.offsetParent !== null)
    if (focusables.length > 0) {
      const idx = focusables.indexOf(document.activeElement as HTMLElement)
      const next = e.shiftKey
        ? (idx <= 0 ? focusables.length - 1 : idx - 1)
        : (idx < 0 || idx >= focusables.length - 1 ? 0 : idx + 1)
      e.preventDefault()
      focusables[next]!.focus()
    }
    return
  }

  // Modal konfirmasi (z-index tertinggi) memblokir seluruh shortcut & dialog di belakangnya.
  if (hasConfirmDialog) {
    if (e.key === "Escape") {
      e.preventDefault()
      closeConfirmModal(false)
    } else if ((e.ctrlKey && e.key.toLowerCase() === "r") || e.key === "F5") {
      e.preventDefault()
    }
    return
  }

  if (state.pendingApprovals.length > 0) {
    const a = state.pendingApprovals[0]!
    if (e.key === "Enter") {
      // Hormati tombol yang sedang fokus: biarkan aktivasi native (Deny/Always/
      // Allow) berjalan. preventDefault lama membuat Enter selalu = Allow.
      const active = document.activeElement
      if (active instanceof HTMLButtonElement && elRuntimeBackdrop.contains(active)) return
      e.preventDefault()
      void sendApprovalDecision(a, "accept")
    } else if (e.key === "Escape") {
      e.preventDefault()
      void sendApprovalDecision(a, "deny")
    } else if (e.key.toLowerCase() === "a" && a.canAlways) {
      e.preventDefault()
      void sendApprovalDecision(a, "always")
    }
    return
  }

  if (state.pendingAsks.length > 0) {
    const ask = state.pendingAsks[0]!
    if (e.key === "Escape") {
      e.preventDefault()
      void sendAskAnswer(ask, null)
      return
    }
    if (ask.options && ask.options.length > 0 && e.key >= "1" && e.key <= "9") {
      const askInput = document.getElementById("ask-input") as HTMLInputElement | null
      const canQuickPick = e.altKey || !askInput || document.activeElement !== askInput || askInput.value === ""
      const opt = ask.options[Number(e.key) - 1]
      if (canQuickPick && opt !== undefined) {
        e.preventDefault()
        void sendAskAnswer(ask, opt)
        return
      }
    }
    return
  }

  if (e.ctrlKey && e.key.toLowerCase() === "b") {
    e.preventDefault()
    toggleSidebar()
    return
  }
  if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === "o") {
    e.preventDefault()
    void pickAndOpenWorkspaceFolder()
    return
  }
  if (e.ctrlKey && e.key === ",") {
    e.preventDefault()
    if (activeModal?.kind === "settings") {
      activeModal = null
      resetProviderFormState()
      renderModal()
      elComposer.focus()
    } else {
      void openSettings("workspace")
    }
    return
  }
  if (activeModal?.kind === "settings") {
    const order = getSettingsTabs().map((t) => t.id)
    if (e.altKey && /^[1-9]$/.test(e.key)) {
      e.preventDefault()
      const nextTab = order[Number(e.key) - 1]
      if (nextTab) {
        void openSettings(nextTab)
        elModalBackdrop.querySelector<HTMLButtonElement>(`#settings-tab-${nextTab}`)?.focus()
      }
      return
    }
  }
  if ((e.ctrlKey && e.key.toLowerCase() === "r") || e.key === "F5") {
    e.preventDefault()
    if (e.ctrlKey && !e.shiftKey && !activeModal && !hasRuntimeDialog) {
      activeModal = { kind: "histSearch", query: "", idx: 0 }
      renderModal()
    }
    return
  }
  if (e.ctrlKey && e.key.toLowerCase() === "l") {
    e.preventDefault()
    clearTranscriptView()
    return
  }
  if (e.key === "Escape") {
    if (!elContextMenu.classList.contains("hidden") && !elContextMenu.classList.contains("closing")) {
      e.preventDefault()
      closeContextMenu()
      return
    }
    if (activeModal) {
      e.preventDefault()
      if (
        activeModal.kind === "settings" &&
        activeModal.tab === "providers" &&
        (providerFormOpen || editingProviderId)
      ) {
        if (!providerSaving) {
          resetProviderFormState()
          renderSettingsPane("providers")
        }
        return
      }
      activeModal = null
      resetProviderFormState()
      renderModal()
      elComposer.focus()
      return
    }
    if (sidebarSearchOpen) {
      e.preventDefault()
      closeSidebarSearch(true)
      elSidebarSearchToggle.focus()
      return
    }
    if (state.live?.runState.status === "RUNNING") {
      e.preventDefault()
      void requestStopActiveRun()
      return
    }
    if (elComposer.value.length > 0) {
      const now = Date.now()
      if (now - lastEscAt < 1_000) {
        elComposer.value = ""
        pasteBlocks = []
        autoResizeComposer()
        showToast(tr("Draft dibersihkan", "Draft cleared"), 1_500)
      } else {
        lastEscAt = now
        showToast(tr("Tekan Esc lagi untuk menghapus draft", "Press Esc again to clear draft"), 1_200)
      }
    }
  }
})

const composerBox = $("composer-box")
const composerDropOverlay = $("composer-drop-overlay")
function dragHasFiles(e: DragEvent): boolean {
  return Array.from(e.dataTransfer?.types ?? []).includes("Files")
}

composerBox.addEventListener("dragenter", (e: DragEvent) => {
  if (!dragHasFiles(e)) return
  e.preventDefault()
  if (e.dataTransfer) e.dataTransfer.dropEffect = "copy"
  composerDropOverlay.textContent = tr("Lepaskan file untuk melampirkan", "Drop files to attach")
  composerBox.classList.add("drag-over")
})
composerBox.addEventListener("dragover", (e: DragEvent) => {
  if (!dragHasFiles(e)) return
  e.preventDefault()
  if (e.dataTransfer) e.dataTransfer.dropEffect = "copy"
  composerBox.classList.add("drag-over")
})
composerBox.addEventListener("dragleave", (e: DragEvent) => {
  const related = e.relatedTarget
  if (related instanceof Node && composerBox.contains(related)) return
  composerBox.classList.remove("drag-over")
})
composerBox.addEventListener("drop", (e: DragEvent) => {
  if (!dragHasFiles(e)) return
  e.preventDefault()
  composerBox.classList.remove("drag-over")
  // Salin FileList sebelum async karena DataTransfer.files hanya tersedia saat drop.
  const files = Array.from(e.dataTransfer?.files ?? [])
  if (files.length === 0) return
  const sid = state.live?.sid
  if (!sid) {
    showToast(tr("Sesi workspace belum siap", "Workspace session is not ready yet"))
    return
  }
  const quotaError = validateAttachmentSizes([
    ...attachedFiles.map((file) => file.sizeBytes),
    ...files.map((file) => file.size),
  ])
  if (quotaError) {
    toastError(quotaError)
    return
  }
  void (async () => {
    try {
      const payload = []
      for (const file of files) {
        payload.push({
          name: file.name,
          sizeBytes: file.size,
          base64: arrayBufferToBase64(await file.arrayBuffer()),
        })
      }
      const res = await rpc.request.stageDroppedFiles({ sid, files: payload })
      if (res.error) toastError(res.error)
      else appendAttachmentSelections(res.selections, sid)
    } catch (err) {
      toastError(err, tr("Gagal membaca berkas yang dijatuhkan", "Failed to read dropped files"))
    }
  })()
})

// Cegah WebView menavigasi keluar ketika berkas dijatuhkan di luar composer.
window.addEventListener("dragover", (e) => e.preventDefault())
window.addEventListener("drop", (e) => {
  composerBox.classList.remove("drag-over")
  e.preventDefault()
})

interface DesktopContextMenuItem {
  id: string
  label: string
  icon: string
  danger?: boolean
  disabled?: boolean
  separatorBefore?: boolean
  action: () => void | Promise<void>
}

let contextMenuActions: Array<() => void | Promise<void>> = []

function closeContextMenu(): void {
  if (elContextMenu.classList.contains("hidden") || elContextMenu.classList.contains("closing")) {
    return
  }
  contextMenuActions = []
  setSmoothVisible(elContextMenu, false, 110, () => {
    elContextMenu.innerHTML = ""
  })
}

function isEditableTextControl(el: Element | null): el is HTMLInputElement | HTMLTextAreaElement {
  if (!el) return false
  if (el instanceof HTMLTextAreaElement) return true
  if (el instanceof HTMLInputElement) {
    const nonText = new Set(["button", "checkbox", "color", "file", "hidden", "image", "radio", "range", "reset", "submit"])
    return !nonText.has(el.type.toLowerCase())
  }
  return false
}

async function copyTextSafe(text: string): Promise<boolean> {
  if (!text) return false
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    try {
      return document.execCommand("copy")
    } catch {
      return false
    }
  }
}

async function pasteIntoTextControl(
  el: HTMLInputElement | HTMLTextAreaElement,
  start: number,
  end: number,
): Promise<void> {
  if (el.disabled || el.readOnly) return
  el.focus()
  // Pada composer, dukung tempel gambar clipboard seperti Ctrl+V sebelum jatuh ke teks.
  if (el === elComposer && typeof navigator.clipboard?.read === "function") {
    try {
      const clipItems = await navigator.clipboard.read()
      for (const item of clipItems) {
        const imgType = item.types.find((t) => t.startsWith("image/"))
        if (!imgType) continue
        const blob = await item.getType(imgType)
        attachClipboardImageBlob(blob, imgType, "screenshot")
        return
      }
    } catch {
      // Lanjut ke readText bila izin clipboard.read() tidak tersedia.
    }
  }
  try {
    const text = await navigator.clipboard.readText()
    if (el === elComposer && insertComposerPastedText(text, start, end)) return
    el.setRangeText(text, start, end, "end")
    el.dispatchEvent(new Event("input", { bubbles: true }))
  } catch {
    try {
      el.setSelectionRange(start, end)
      document.execCommand("paste")
    } catch {
      showToast(tr("Gunakan Ctrl+V untuk menempel", "Use Ctrl+V to paste"), 2_000)
    }
  }
}

function buildContextMenuItems(target: HTMLElement | null): DesktopContextMenuItem[] {
  const isEn = state.lang === "en"
  const editable = target?.closest("input, textarea") ?? null
  if (isEditableTextControl(editable)) {
    const start = editable.selectionStart ?? 0
    const end = editable.selectionEnd ?? 0
    const hasSelection = end > start
    const selectedText = hasSelection ? editable.value.slice(start, end) : ""
    const readOnlyOrDisabled = editable.disabled || editable.readOnly
    return [
      {
        id: "cut",
        label: isEn ? "Cut" : "Potong",
        icon: "scissors",
        disabled: !hasSelection || readOnlyOrDisabled,
        action: async () => {
          if (!selectedText || readOnlyOrDisabled) return
          const copied = await copyTextSafe(selectedText)
          if (!copied) return
          editable.focus()
          editable.setRangeText("", start, end, "end")
          editable.dispatchEvent(new Event("input", { bubbles: true }))
        },
      },
      {
        id: "copy",
        label: isEn ? "Copy" : "Salin",
        icon: "clipboard",
        disabled: !hasSelection,
        action: async () => {
          if (await copyTextSafe(selectedText)) {
            showToast(tr("Disalin ke clipboard", "Copied to clipboard"), 1_600)
          }
        },
      },
      {
        id: "paste",
        label: isEn ? "Paste" : "Tempel",
        icon: "clipboard-plus",
        disabled: readOnlyOrDisabled,
        action: () => pasteIntoTextControl(editable, start, end),
      },
      {
        id: "select-all",
        label: isEn ? "Select all" : "Pilih semua",
        icon: "check2-square",
        disabled: editable.value.length === 0,
        separatorBefore: true,
        action: () => {
          editable.focus()
          editable.select()
        },
      },
    ]
  }

  const sidebarItem = target?.closest<HTMLElement>(".sb-sess-item") ?? null
  if (sidebarItem) {
    const openBtn = sidebarItem.querySelector<HTMLButtonElement>(".sb-sess-open[data-sb-sid]")
    const sid = openBtn?.dataset.sbSid ?? ""
    const sbCwd = openBtn?.dataset.sbCwd ?? ""
    if (sid) {
      const stored = cachedSessions?.stored.find((s) => s.sid === sid)
      const pinned = Boolean(stored?.pinned ?? (sidebarItem.dataset.sbPinned === "1"))
      const archived = Boolean(stored?.archived ?? sidebarItem.classList.contains("archived"))
      const busy = pendingSidebarActionSids.has(sid)
      return [
        {
          id: pinned ? "unpin" : "pin",
          label: pinned
            ? isEn ? "Unpin session" : "Lepas sematan"
            : isEn ? "Pin session" : "Sematkan sesi",
          icon: pinned ? "pin-angle-fill" : "pin-angle",
          disabled: busy,
          action: () => runSessionManageAction(sid, pinned ? "unpin" : "pin", sbCwd),
        },
        {
          id: archived ? "unarchive" : "archive",
          label: archived
            ? isEn ? "Restore session" : "Pulihkan sesi"
            : isEn ? "Archive session" : "Arsipkan sesi",
          icon: archived ? "archive-fill" : "archive",
          disabled: busy,
          action: () => runSessionManageAction(sid, archived ? "unarchive" : "archive", sbCwd),
        },
        {
          id: "delete",
          label: isEn ? "Delete session" : "Hapus sesi",
          icon: "trash",
          danger: true,
          disabled: busy,
          separatorBefore: true,
          action: async () => {
            const confirmed = await openConfirmModal({
              title: isEn ? "Delete session?" : "Hapus sesi?",
              message: isEn
                ? "This session and its history will be permanently removed."
                : "Sesi ini beserta riwayatnya akan dihapus secara permanen.",
              confirmLabel: isEn ? "Delete" : "Hapus",
              danger: true,
            })
            if (confirmed) await runSessionManageAction(sid, "delete", sbCwd)
          },
        },
      ]
    }
  }

  const sidebarProject = target?.closest<HTMLElement>(".sb-group[data-project-path]") ?? null
  if (sidebarProject) {
    const path = sidebarProject.dataset.projectPath ?? ""
    if (path) {
      const isEmpty = sidebarProject.dataset.projectEmpty === "1"
      const isCurrent = sidebarProject.classList.contains("current")
      const projItems: DesktopContextMenuItem[] = []
      if (!isCurrent && !isEmpty) {
        projItems.push({
          id: "project-open",
          label: isEn ? "Open this project" : "Buka proyek ini",
          icon: "folder2-open",
          action: () => openWorkspaceProject(path),
        })
      }
      projItems.push(
        {
          id: "project-new-session",
          label: isEn ? "New session in this project" : "Sesi baru di proyek ini",
          icon: "plus-lg",
          action: () => startNewSessionInProject(path),
        },
        {
          id: "project-copy-path",
          label: isEn ? "Copy folder path" : "Salin path folder",
          icon: "clipboard",
          action: async () => {
            if (await copyTextSafe(path)) {
              showToast(tr("Path folder disalin", "Folder path copied"), 1_600)
            }
          },
        },
      )
      // Proyek aktif tidak boleh hilang dari sidebar; run aktif juga ditahan agar
      // proses latar tidak menjadi tak terlihat.
      if (!isCurrent) {
        const hasRunning = Boolean(sidebarProject.querySelector(".sb-sess-item.running"))
        projItems.push({
          id: "project-hide",
          label: hasRunning
            ? tr("Sembunyikan proyek (run aktif)", "Hide project (run active)")
            : tr("Sembunyikan proyek", "Hide project"),
          icon: "x-lg",
          disabled: hasRunning,
          separatorBefore: true,
          action: async () => {
            try {
              const res = await rpc.request.setProjectHidden({ cwd: path, hidden: true })
              cachedRecentWorkspaces = res.recentWorkspaces
              cachedHiddenProjects = res.hiddenProjects
              lastSidebarSig = ""
              renderSidebarSessionsList()
              showToast(
                tr(
                  "Proyek disembunyikan. Buka folder untuk memunculkannya lagi.",
                  "Project hidden. Open the folder to bring it back.",
                ),
                4_500,
              )
            } catch (err) {
              toastError(err, tr("Gagal menyembunyikan proyek", "Failed to hide project"))
            }
          },
        })
      }
      return projItems
    }
  }

  const items: DesktopContextMenuItem[] = []
  const selText = window.getSelection()?.toString() ?? ""
  const linkEl = target?.closest<HTMLElement>("[data-external-url]") ?? null
  const externalUrl = linkEl?.dataset.externalUrl ?? ""
  if (externalUrl) {
    items.push(
      {
        id: "open-link",
        label: isEn ? "Open link" : "Buka tautan",
        icon: "box-arrow-up-right",
        action: () => {
          void rpc.request.openExternalUrl({ url: externalUrl })
        },
      },
      {
        id: "copy-link",
        label: isEn ? "Copy link" : "Salin tautan",
        icon: "link-45deg",
        action: async () => {
          if (await copyTextSafe(externalUrl)) {
            showToast(tr("Tautan disalin", "Link copied"), 1_600)
          }
        },
      },
    )
  }

  if (selText.length > 0) {
    items.push({
      id: "copy-selection",
      label: isEn ? "Copy" : "Salin",
      icon: "clipboard",
      separatorBefore: items.length > 0,
      action: async () => {
        if (await copyTextSafe(selText)) {
          showToast(tr("Disalin ke clipboard", "Copied to clipboard"), 1_600)
        }
      },
    })
  }

  const codeBlock = target?.closest<HTMLElement>(".md-code-block") ?? null
  if (codeBlock) {
    const codeText = codeBlock.querySelector("pre code")?.textContent ?? ""
    if (codeText) {
      items.push({
        id: "copy-code",
        label: isEn ? "Copy code" : "Salin kode",
        icon: "code-slash",
        separatorBefore: items.length > 0 && selText.length === 0,
        action: async () => {
          if (await copyTextSafe(codeText)) {
            showToast(tr("Kode disalin", "Code copied"), 1_600)
          }
        },
      })
    }
  }

  const inTranscript = Boolean(target?.closest("#transcript"))
  if (inTranscript && elTranscript.textContent?.trim()) {
    items.push({
      id: "select-transcript",
      label: isEn ? "Select all" : "Pilih semua",
      icon: "check2-square",
      separatorBefore: items.length > 0,
      action: () => {
        const selection = window.getSelection()
        if (!selection) return
        const range = document.createRange()
        range.selectNodeContents(elTranscript)
        selection.removeAllRanges()
        selection.addRange(range)
      },
    })
  }

  return items
}

function openContextMenu(clientX: number, clientY: number, items: DesktopContextMenuItem[]): void {
  if (items.length === 0) {
    closeContextMenu()
    return
  }
  contextMenuActions = items.map((item) => item.action)
  elContextMenu.innerHTML = items
    .map(
      (item, idx) =>
        `${item.separatorBefore ? '<div class="ctx-menu-sep" role="separator"></div>' : ""}` +
        `<button type="button" class="ctx-menu-item${item.danger ? " danger" : ""}" role="menuitem" data-ctx-idx="${idx}" data-ctx-id="${escapeHtml(item.id)}"${item.disabled ? " disabled" : ""}>` +
        `${biIcon(item.icon)}<span>${escapeHtml(item.label)}</span></button>`,
    )
    .join("")
  elContextMenu.style.left = "0px"
  elContextMenu.style.top = "0px"
  setSmoothVisible(elContextMenu, true, 110)
  const rect = elContextMenu.getBoundingClientRect()
  const pos = clampContextMenuPosition(
    clientX,
    clientY,
    rect.width,
    rect.height,
    window.innerWidth,
    window.innerHeight,
  )
  elContextMenu.style.left = `${pos.left}px`
  elContextMenu.style.top = `${pos.top}px`
}

// Intercept klik kanan di seluruh WebView agar menu browser bawaan tidak muncul seperti situs web.
document.addEventListener("contextmenu", (e) => {
  e.preventDefault()
  const target = e.target instanceof HTMLElement ? e.target : null
  const items = buildContextMenuItems(target)
  openContextMenu(e.clientX, e.clientY, items)
})

// Tahan mousedown agar klik mouse pada menu tidak menghapus seleksi teks/fokus sebelum aksi jalan.
elContextMenu.addEventListener("mousedown", (e) => {
  e.preventDefault()
})

elContextMenu.addEventListener("click", (e) => {
  if (elContextMenu.classList.contains("closing")) return
  const btn = (e.target as HTMLElement | null)?.closest<HTMLButtonElement>("[data-ctx-idx]")
  if (!btn || btn.disabled) return
  const idx = Number(btn.dataset.ctxIdx)
  const action = contextMenuActions[idx]
  closeContextMenu()
  if (action) void action()
})

// Tangani navigasi keyboard menu di tingkat dokumen agar bekerja langsung setelah klik kanan
// tanpa perlu mencuri fokus dan menghapus highlight seleksi pada input/transkrip.
document.addEventListener("keydown", (e) => {
  if (elContextMenu.classList.contains("hidden") || elContextMenu.classList.contains("closing")) return
  const enabled = [...elContextMenu.querySelectorAll<HTMLButtonElement>(".ctx-menu-item:not(:disabled)")]
  if (enabled.length === 0) return
  const curIdx = enabled.indexOf(document.activeElement as HTMLButtonElement)
  if (e.key === "ArrowDown") {
    e.preventDefault()
    e.stopPropagation()
    enabled[curIdx < 0 ? 0 : (curIdx + 1) % enabled.length]?.focus()
  } else if (e.key === "ArrowUp") {
    e.preventDefault()
    e.stopPropagation()
    enabled[curIdx < 0 ? enabled.length - 1 : (curIdx - 1 + enabled.length) % enabled.length]?.focus()
  } else if (e.key === "Home") {
    e.preventDefault()
    e.stopPropagation()
    enabled[0]?.focus()
  } else if (e.key === "End") {
    e.preventDefault()
    e.stopPropagation()
    enabled[enabled.length - 1]?.focus()
  }
}, true)

document.addEventListener("pointerdown", (e) => {
  if (elContextMenu.classList.contains("hidden") || elContextMenu.classList.contains("closing")) return
  const target = e.target as Node | null
  if (target && elContextMenu.contains(target)) return
  closeContextMenu()
})

document.addEventListener(
  "scroll",
  (e) => {
    if (elContextMenu.classList.contains("hidden") || elContextMenu.classList.contains("closing")) return
    if (e.target instanceof Node && elContextMenu.contains(e.target)) return
    closeContextMenu()
  },
  true,
)

window.addEventListener("blur", closeContextMenu)

const triggerFocusSync = () => {
  const now = Date.now()
  if (now - lastFocusSyncAt < 1_500) return
  lastFocusSyncAt = now
  void syncExternalSessionUpdates(true)
}
window.addEventListener("focus", triggerFocusSync)
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") triggerFocusSync()
})

if (typeof ResizeObserver !== "undefined") {
  const ro = new ResizeObserver(() => scheduleFooterReflow())
  ro.observe(elFooter)
}
let windowResizeScheduled = false
function applyWindowResizeLayout(): void {
  windowResizeScheduled = false
  closeContextMenu()
  const settingsNav = elModalBackdrop.querySelector<HTMLElement>(".side-nav")
  if (settingsNav) {
    settingsNav.setAttribute(
      "aria-orientation",
      window.matchMedia("(max-width: 680px)").matches ? "horizontal" : "vertical",
    )
  }
  // syncSidebarLayout sudah menjadwalkan layoutResponsiveFooter pada frame
  // berikutnya; jangan ukur footer dua kali di frame yang sama.
  syncSidebarAutoLayout()
  syncSidebarLayout()
  autoResizeComposer()
  updateScrollBottomBtn()
}
function scheduleWindowResizeLayout(): void {
  // Resize native membanjiri event; setiap pass membaca clientWidth/scrollWidth
  // dan membangun ulang layout. Satu pass per frame membuat tarikan jendela
  // mulus tanpa mengubah hasil akhir (event terakhir tetap diproses).
  if (windowResizeScheduled) return
  windowResizeScheduled = true
  if (typeof requestAnimationFrame === "function") {
    requestAnimationFrame(applyWindowResizeLayout)
  } else {
    setTimeout(applyWindowResizeLayout, 0)
  }
}
window.addEventListener("resize", scheduleWindowResizeLayout)
// Pindah monitor bisa mengubah screen.availWidth tanpa resize; evaluasi ulang
// saat jendela kembali fokus, dan hanya repaint bila state benar-benar berubah.
window.addEventListener("focus", () => {
  if (syncSidebarAutoLayout()) syncSidebarLayout()
})

let bootSplashDismissed = false

function setBootSplashStatus(text: string): void {
  const el = document.getElementById("boot-splash-status")
  if (el) el.textContent = text
}

function dismissBootSplash(): void {
  if (bootSplashDismissed) return
  bootSplashDismissed = true
  const splash = document.getElementById("boot-splash")
  if (!splash) return
  setSmoothVisible(splash, false, 230, () => {
    splash.setAttribute("aria-hidden", "true")
  })
}

async function boot(): Promise<void> {
  applySidebarWidth(sidebarWidth)
  syncSidebarAutoLayout()
  syncSidebarLayout()
  setBootSplashStatus(tr("Menyiapkan workspace…", "Preparing workspace…"))
  void invokeWindowAction("state")
  switchingSessionDepth++
  try {
    setBootSplashStatus(tr("Menghubungkan sesi…", "Connecting session…"))
    const dto = await rpc.request.bootstrap(undefined)
    void rpc.request
      .getUpdateStatus(undefined)
      .then(applyDesktopUpdateStatus)
      .catch(() => {})
    applySessionSnapshot(dto, true)
    renderTranscript(true)
    renderFooter()
    renderSidebarSessionsList()
    renderOutageBanner()
    renderFailureBanner()
    renderWatchBanner()
    renderModal()
    renderRuntimeDialogs()
    dismissBootSplash()
    if (!dto.sessions) void refreshSidebarSessions()
    if (!dto.meta) await refreshWorkspaceMeta()
    if (dto.noProvider) {
      showToast(
        tr(
          "Belum ada provider aktif — tambahkan provider & model dulu",
          "No active provider yet — add a provider & model first",
        ),
        5_000,
      )
      await openSettings("models")
      return
    }
    elComposer.focus()
  } catch (e) {
    dismissBootSplash()
    toastError(e, tr("Sesi gagal dimuat. Coba muat ulang aplikasi.", "Failed to load session. Try restarting."), 10_000)
  } finally {
    switchingSessionDepth--
  }
}

void boot()
