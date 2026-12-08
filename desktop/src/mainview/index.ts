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
  DesktopSessionListDto,
  DesktopSessionStateDto,
  DesktopUpdateStatusDto,
  DesktopWorkMode,
  DesktopWorkspaceMetaDto,
  MinicodeDesktopRPC,
} from "../shared/rpc.ts"
import {
  renderDeviconImgHtml,
  resolveDeviconForPath,
} from "./devicons.ts"
import {
  buildTurnDisplayBlocks,
  clampSidebarWidth,
  computeDraggedSidebarWidth,
  computeKeyboardSidebarWidth,
  countArchivedSessions,
  extractProviderSiteName,
  FOOTER_HIDE_ORDER,
  formatTranscriptTurnAnnouncement,
  formatModelDisplay,
  formatProviderDisplayName,
  groupSidebarSessions,
  isSidebarNarrowViewport,
  resolveSidebarSessionTitle,
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MAX_WIDTH,
  type SidebarSessionInput,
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
  collectPromptHistory,
  createInitialDesktopStore,
  findTurnActivity,
  formatElapsed,
  hydrateFromSessionState,
  markDaemonDisconnectedInStore,
  pushOptimisticUserTurn,
  resetForReplay,
  setStreamPhase,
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
let draftUndoStack: string[] = []
let lastEscAt = 0
let toastTimer: ReturnType<typeof setTimeout> | null = null
let outageTickTimer: ReturnType<typeof setInterval> | null = null
let runtimeTtlTimer: ReturnType<typeof setInterval> | null = null
let activeModal:
  | { kind: "settings"; tab: "workspace" | "models" | "providers" | "sessions" | "status" | "help" }
  | { kind: "histSearch"; query: string; idx: number }
  | null = null
let cachedMeta: DesktopWorkspaceMetaDto | null = null
let cachedSessions: DesktopSessionListDto | null = null
let daemonActionPending = false
let workModeBeforeUnrestricted: DesktopWorkMode | null = null
let projectPickerOpen = false
let expectedSwitchSid: string | null = null
let switchingSessionDepth = 0
let lastBootHadNoProvider = false
let ddItems: Array<{ kind: "file"; label: string; desc: string; value: string }> = []
let ddIndex = 0
let turnTickTimer: ReturnType<typeof setInterval> | null = null
let modelFilterQuery = ""
let modelNavIdx = 0
let modelSearchOpen = false
let providerFormOpen = false
let confirmActionKey: string | null = null
let editingProviderId: string | null = null
let providerIdAutoDerived = true
let confirmUnrestrictedMode = false
let permissionModeBusy = false
let pendingWorkspaceGrant: { path: string; selectionId: string } | null = null
let providerDraft = {
  id: "",
  baseUrl: "",
  apiKey: "",
  models: "",
  auth: "apiKey" as "apiKey" | "oauth",
}
type ClusterPanelKind = "thinking" | "tools" | "subagent"
const expandedClusterPanels = new Map<string, ClusterPanelKind>()
const expandedActivityDetails = new Map<string, string>()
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
let lastSidebarSig = ""
let lastFooterSig = ""
let desktopUpdateStatus: DesktopUpdateStatusDto = { state: "checking" }
const footerHtmlCache = new Map<string, string>()
let lastComposerVal = ""
let lastComposerWidth = -1

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T
const elLayout = $<HTMLElement>("layout")
const elSidebar = $<HTMLElement>("sidebar")
const elSidebarUpdate = $<HTMLButtonElement>("sb-update")
const elSidebarUpdateLabel = $<HTMLElement>("sb-update-label")
const elSidebarBackdrop = $<HTMLElement>("sidebar-backdrop")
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
const elToast = $<HTMLElement>("toast")
const elComposer = $<HTMLTextAreaElement>("composer")
const elAttachments = $<HTMLElement>("attachments")
const elFooter = $<HTMLElement>("footer")
const elModalBackdrop = $<HTMLElement>("modal-backdrop")
const elRuntimeBackdrop = $<HTMLElement>("runtime-backdrop")

const STORAGE_SIDEBAR_WIDTH = "minicode.desktop.sidebarWidth"
const STORAGE_SIDEBAR_OPEN = "minicode.desktop.sidebarOpen"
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

function loadSidebarWidth(): number {
  try {
    const raw = Number(localStorage.getItem(STORAGE_SIDEBAR_WIDTH))
    if (Number.isFinite(raw) && raw > 0) {
      return clampSidebarWidth(raw, window.innerWidth)
    }
  } catch {
    // Abaikan error penyimpanan privat browser/WebView.
  }
  return SIDEBAR_DEFAULT_WIDTH
}

function saveSidebarWidth(width: number): void {
  try {
    localStorage.setItem(STORAGE_SIDEBAR_WIDTH, String(Math.round(width)))
  } catch {
    // Abaikan error penyimpanan privat browser/WebView.
  }
}

function loadSidebarOpen(): boolean {
  try {
    const raw = localStorage.getItem(STORAGE_SIDEBAR_OPEN)
    if (raw === "false") return false
    if (raw === "true") return true
  } catch {
    // Abaikan error penyimpanan privat browser/WebView.
  }
  return true
}

function saveSidebarOpen(open: boolean): void {
  try {
    localStorage.setItem(STORAGE_SIDEBAR_OPEN, open ? "true" : "false")
  } catch {
    // Abaikan error penyimpanan privat browser/WebView.
  }
}

let sidebarWidth = loadSidebarWidth()
let sidebarOpenDesktop = loadSidebarOpen()
let sidebarDrawerOpen = false
let sidebarResizeActive = false
let wasNarrowMode = isSidebarNarrowViewport(window.innerWidth)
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

function applyDesktopUpdateStatus(status: DesktopUpdateStatusDto): void {
  desktopUpdateStatus = status
  syncDesktopUpdateButton()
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
          renderTranscript(false)
          syncTurnTimer()
        }
        renderFooter()
        renderSidebarSessionsList()
        renderRuntimeDialogs()
        if (!info.alive && info.reason && info.reason !== "desktop-user") {
          toastError(info.reason, tr("Koneksi daemon terputus", "Daemon connection closed"))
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
          }
          if (
            ev?.type === "turn.completed" ||
            ev?.type === "turn.failed" ||
            ev?.type === "turn.cancelled"
          ) {
            renderRuntimeDialogs()
            void refreshSidebarSessions()
          }
          syncTurnTimer()
          scheduleLiveRender(isNearBottom())
        }
      },
      streamPhase: (p) => {
        const activeSid = state.pendingSid ?? state.live?.sid
        if (activeSid && p.sid !== activeSid) return
        setStreamPhase(state, p.phase)
        syncTurnTimer()
        if (p.phase === "live") {
          promptHistory = collectPromptHistory(state, promptHistory)
          renderTranscript(true)
          renderFooter()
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
    },
  },
})

new Electroview({ rpc })

function isNearBottom(): boolean {
  return elTranscript.scrollHeight - elTranscript.scrollTop - elTranscript.clientHeight < 60
}

function updateScrollBottomBtn(): void {
  const dist = elTranscript.scrollHeight - elTranscript.scrollTop - elTranscript.clientHeight
  const canShow =
    state.turns.length > 0 && dist > 120 && elDropdown.classList.contains("hidden")
  elScrollBottom.classList.toggle("hidden", !canShow)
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

function showToast(msg: string, ms = 3_500): void {
  elToast.textContent = msg
  elToast.classList.remove("hidden")
  if (toastTimer) clearTimeout(toastTimer)
  toastTimer = setTimeout(() => {
    elToast.classList.add("hidden")
  }, ms)
}

/** Tampilkan pesan error/kegagalan yang sudah diringkas menjadi bahasa sederhana. */
function toastError(err: unknown, fallback?: string, ms = 4_500): void {
  const friendly = formatFriendlyError(err, { lang: state.lang, fallback })
  const text = friendly.hint ? `${friendly.summary} — ${friendly.hint}` : friendly.summary
  showToast(text, ms)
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
    state.retryToast = null
    elOutageBanner.classList.add("hidden")
    elOutageBanner.innerHTML = ""
    if (outageTickTimer) {
      clearInterval(outageTickTimer)
      outageTickTimer = null
    }
    return
  }
  const { main, hint } = formatRetryBanner(rt, Date.now(), state.lang)
  elOutageBanner.innerHTML =
    `<span class="inline-flex-row">${biIcon("exclamation-triangle")}<span>${escapeHtml(main)}</span></span>` +
    `<span class="f-meta">${escapeHtml(hint)}</span>`
  elOutageBanner.classList.remove("hidden")
  if (!outageTickTimer) {
    outageTickTimer = setInterval(() => renderOutageBanner(), 1_000)
  }
}

function syncTurnTimer(): void {
  const running = state.live?.runState.status === "RUNNING"
  if (running && !turnTickTimer) {
    turnTickTimer = setInterval(() => {
      renderFooter()
      // Segarkan timer tool berjalan & rekap segmen di tempat tanpa rebuild DOM transkrip.
      const now = Date.now()
      for (const span of elTranscript.querySelectorAll<HTMLElement>("[data-running-timer], [data-seg-timer]")) {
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

function formatTimerClock(): string {
  const active = state.turns.find((t) => t.status === "running")
  if (!active) return "00:00:00"
  const sec = Math.max(0, Math.floor((Date.now() - active.startedAt) / 1000))
  const h = String(Math.floor(sec / 3600)).padStart(2, "0")
  const m = String(Math.floor((sec % 3600) / 60)).padStart(2, "0")
  const s = String(sec % 60).padStart(2, "0")
  return `${h}:${m}:${s}`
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
  if (mode === lastSendStopMode) return
  lastSendStopMode = mode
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
    btn.innerHTML = biIcon("play-fill")
    btn.title = tr("Kirim pesan (Enter)", "Send message (Enter)")
    btn.setAttribute("aria-label", tr("Kirim pesan", "Send message"))
    btn.classList.remove("stop")
  }
}

function setCachedInnerHtml(key: string, el: HTMLElement, html: string): boolean {
  if (footerHtmlCache.get(key) === html) return false
  footerHtmlCache.set(key, html)
  el.innerHTML = html
  return true
}

function renderFooter(): void {
  const fTimer = $("f-timer")
  const running = state.live?.runState.status === "RUNNING"
  const timerHtml = `<span class="timer-value">${formatTimerClock()}</span>`
  setCachedInnerHtml("f-timer", fTimer, timerHtml)
  fTimer.classList.toggle("active", running)
  fTimer.classList.toggle("hidden", !running)

  const wm = state.live?.workMode ?? "DISCUSS"
  const fWm = $("f-workmode")
  const workModeLabel = wm === "BUILD" ? tr("Bangun", "Build") : tr("Diskusi", "Discuss")
  setCachedInnerHtml("f-workmode", fWm, `${biIcon(wm === "BUILD" ? "hammer" : "chat-dots")}<span>${workModeLabel}</span>`)
  fWm.title = tr("Ganti mode kerja (Tab)", "Switch work mode (Tab)")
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
  const pmLabel = pm === "auto" ? tr("Otomatis", "Auto") : pm === "ask" ? tr("Tanya", "Ask") : tr("Bebas", "Unrestricted")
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

function isNarrowSidebarMode(): boolean {
  return isSidebarNarrowViewport(window.innerWidth)
}

function applySidebarWidth(width: number): void {
  const clamped = clampSidebarWidth(width, window.innerWidth)
  elSidebar.style.setProperty("--sidebar-width", `${clamped}px`)
  elSidebarResizer.setAttribute("aria-valuenow", String(clamped))
  elSidebarResizer.setAttribute("aria-valuemax", String(clampSidebarWidth(SIDEBAR_MAX_WIDTH, window.innerWidth)))
}

function syncSidebarLayout(): void {
  const narrow = isNarrowSidebarMode()
  if (narrow && !wasNarrowMode) {
    // Saat jendela menyempit ke mode overlay, mulai dalam keadaan tertutup agar ruang chat utuh.
    sidebarDrawerOpen = false
  }
  wasNarrowMode = narrow
  elLayout.classList.toggle("sidebar-narrow", narrow)
  if (!narrow && !sidebarResizeActive) {
    applySidebarWidth(sidebarWidth)
  }

  const expanded = narrow ? sidebarDrawerOpen : sidebarOpenDesktop
  const isEn = state.lang === "en"
  elSidebar.classList.toggle("collapsed", !expanded)
  elSidebarBackdrop.classList.toggle("hidden", !(narrow && expanded))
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
    toggleIcon.className = `bi bi-icon ${expanded ? "bi-chevron-left" : "bi-chevron-right"}`
  }
  elTbNewSession.classList.toggle("hidden", expanded)
  if (typeof requestAnimationFrame !== "undefined") {
    requestAnimationFrame(() => layoutResponsiveFooter())
  }
}

function toggleSidebar(force?: boolean): void {
  if (isNarrowSidebarMode()) {
    sidebarDrawerOpen = force ?? !sidebarDrawerOpen
  } else {
    sidebarOpenDesktop = force ?? !sidebarOpenDesktop
    saveSidebarOpen(sidebarOpenDesktop)
  }
  syncSidebarLayout()
}

async function startNewSessionInProject(targetCwd: string): Promise<void> {
  if (!targetCwd) return
  const curCwd = state.live?.cwd ?? state.daemon?.cwd
  if (sameWorkspaceCwd(targetCwd, curCwd)) {
    await startNewSession()
    return
  }
  const prevMeta = cachedMeta
  const prevSessions = cachedSessions
  cachedMeta = null
  cachedSessions = null
  switchingSessionDepth++
  try {
    const dto = await rpc.request.openWorkspace({ cwd: targetCwd, createNew: true })
    applySessionSnapshot(dto, true)
    activeModal = null
    confirmActionKey = null
    renderModal()
    renderTranscript(true)
    renderFooter()
    renderSidebarSessionsList()
    renderRuntimeDialogs()
    if (!dto.meta) void refreshWorkspaceMeta()
    if (!dto.sessions) void refreshSidebarSessions()
    if (isNarrowSidebarMode()) {
      sidebarDrawerOpen = false
      syncSidebarLayout()
    }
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
    showToast(`${tr("Sesi baru di proyek", "New session in project")}: ${splitWorkspacePath(dto.live.cwd).name}`)
    elComposer.focus()
  } catch (e) {
    cachedMeta = prevMeta
    cachedSessions = prevSessions
    toastError(e, tr("Gagal membuat sesi proyek", "Failed to create project session"))
  } finally {
    switchingSessionDepth--
  }
}

let bgSessionPollTimer: ReturnType<typeof setInterval> | null = null
let showArchivedSessions = false
let confirmDeleteSessionSid: string | null = null
const pendingSidebarActionSids = new Set<string>()
const collapsedSidebarProjects = new Set<string>()

function clearDeleteConfirmation(): void {
  if (!confirmDeleteSessionSid) return
  confirmDeleteSessionSid = null
  lastSidebarSig = ""
  renderSidebarSessionsList()
}

async function runSessionManageAction(
  sid: string,
  action: "pin" | "unpin" | "archive" | "unarchive" | "delete",
): Promise<void> {
  if (pendingSidebarActionSids.has(sid)) return
  clearDeleteConfirmation()
  const storedSession = cachedSessions?.stored.find((s) => s.sid === sid)
  const wasPinned = Boolean(storedSession?.pinned)
  const isPinAction = action === "pin" || action === "unpin"
  pendingSidebarActionSids.add(sid)
  if (storedSession && isPinAction) storedSession.pinned = action === "pin"
  lastSidebarSig = ""
  renderSidebarSessionsList()
  switchingSessionDepth++
  try {
    const res = await rpc.request.manageSession({ sid, action })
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

function syncBackgroundSessionPoll(hasOtherRunning: boolean): void {
  if (hasOtherRunning && !bgSessionPollTimer) {
    bgSessionPollTimer = setInterval(() => {
      void refreshSidebarSessions()
    }, 3_000)
  } else if (!hasOtherRunning && bgSessionPollTimer) {
    clearInterval(bgSessionPollTimer)
    bgSessionPollTimer = null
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
  const bySid = new Map<string, SidebarSessionInput>()

  for (const s of cachedSessions?.stored ?? []) {
    const hasPrompt = (s.turnCount ?? 0) > 0 || Boolean(s.preview?.trim())
    if (!hasPrompt && !(s.sid === curSid && currentHasPrompt)) continue
    const h = hostedBySid.get(s.sid)
    const isCur = s.sid === curSid
    const running = isCur ? isCurRunning : Boolean(h && h.runStatus === "RUNNING")
    if (running && !isCur) hasOtherRunning = true
    bySid.set(s.sid, {
      sid: s.sid,
      updatedAt: s.updatedAt,
      cwd: s.cwd,
      ...(s.title ? { title: s.title } : isCur && state.live?.title ? { title: state.live.title } : {}),
      preview: s.preview,
      ...(s.pinned ? { pinned: true } : {}),
      ...(s.archived ? { archived: true } : {}),
      turnCount: s.turnCount,
      running,
    })
  }

  for (const h of hostedBySid.values()) {
    if (bySid.has(h.sid)) continue
    if (h.sid === curSid && !currentHasPrompt) continue
    const running = h.sid === curSid ? isCurRunning : h.runStatus === "RUNNING"
    if (running && h.sid !== curSid) hasOtherRunning = true
    bySid.set(h.sid, {
      sid: h.sid,
      updatedAt: Date.now(),
      cwd: state.live?.cwd ?? "",
      ...(h.sid === curSid && state.live?.title ? { title: state.live.title } : {}),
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
        running: isCurRunning,
      })
    }
  }

  syncBackgroundSessionPoll(hasOtherRunning)

  const allValues = [...bySid.values()]
  const archivedCount = countArchivedSessions(allValues)
  const hasSearch = sidebarSearchQuery.trim().length > 0
  const includeArchived = showArchivedSessions || hasSearch
  const liveFallback = state.turns[0]?.userPrompt ?? state.durableTurns[0]?.prompt
  const groups = groupSidebarSessions(allValues, sidebarSearchQuery, Date.now(), {
    includeArchived,
    lang: state.lang,
    currentCwd: state.live?.cwd,
  })
  const nextSig = groups
    .map(
      (g) =>
        `${g.key}:${g.label}:${g.path}:${collapsedSidebarProjects.has(g.key) ? "c" : "o"}:${g.items
          .map(
            (s) =>
              `${s.sid}|${s.sid === curSid ? 1 : 0}|${s.running ? 1 : 0}|${s.pinned ? 1 : 0}|${s.archived ? 1 : 0}|${s.updatedAt}|${s.cwd ?? ""}|${s.title ?? ""}|${confirmDeleteSessionSid === s.sid ? 1 : 0}`,
          )
          .join(",")}`,
    )
    .join(";")
  const fullSig = `${state.lang}:${hasSearch ? "q" : showArchivedSessions ? "A" : "a"}:${sidebarSearchOpen ? "s" : "h"}:${archivedCount}:${nextSig}`
  elSidebarHeadLabel.textContent = tr("Proyek", "Projects")
  if (fullSig === lastSidebarSig) return
  lastSidebarSig = fullSig

  if (groups.length === 0 && (hasSearch || archivedCount === 0 || showArchivedSessions)) {
    elSidebarSessions.innerHTML = `<div class="sb-empty">${
      hasSearch
        ? tr("Tidak ada sesi cocok", "No matching sessions")
        : tr("Belum ada proyek", "No projects yet")
    }</div>`
    return
  }

  const groupsHtml = groups
    .map((g) => {
      const rows = g.items
        .map((s) => {
          const active = s.sid === curSid
          const deleteConfirm = s.sid === confirmDeleteSessionSid
          const actionPending = pendingSidebarActionSids.has(s.sid)
          const title = resolveSidebarSessionTitle({
            sid: s.sid,
            title: s.title,
            preview: s.preview,
            fallbackPrompt: active ? liveFallback : undefined,
            lang: state.lang,
          })
          const pinAction = s.pinned ? "unpin" : "pin"
          const archiveAction = s.archived ? "unarchive" : "archive"
          const pinLabel = s.pinned
            ? isEn ? "Unpin session" : "Lepas sematan sesi"
            : isEn ? "Pin session" : "Sematkan sesi"
          const archiveLabel = s.archived
            ? isEn ? "Restore session" : "Pulihkan sesi"
            : isEn ? "Archive session" : "Arsipkan sesi"
          const deleteLabel = isEn ? "Delete session" : "Hapus sesi"
          const deleteButton = deleteConfirm
            ? `<button type="button" class="sb-sess-action danger confirm" data-sb-act="delete" data-sb-action-sid="${escapeHtml(s.sid)}" title="${isEn ? "Confirm delete" : "Konfirmasi hapus"}" aria-label="${isEn ? "Confirm delete" : "Konfirmasi hapus"}">${biIcon("trash3")}<span>${isEn ? "Delete?" : "Hapus?"}</span></button>`
            : `<button type="button" class="sb-sess-action danger" data-sb-act="delete" data-sb-action-sid="${escapeHtml(s.sid)}" title="${deleteLabel}" aria-label="${deleteLabel}">${biIcon("trash")}</button>`
          const itemClasses = [
            "sb-sess-item",
            active ? "active" : "",
            s.running ? "running" : "",
            s.archived ? "archived" : "",
            deleteConfirm ? "delete-confirm" : "",
            actionPending ? "busy" : "",
          ]
            .filter(Boolean)
            .join(" ")
          return (
            `<div class="${itemClasses}" role="listitem"${actionPending ? ' aria-busy="true"' : ""}>` +
            `<button type="button" class="sb-sess-open" data-sb-sid="${escapeHtml(s.sid)}" title="${escapeHtml(title)}"${active ? ' aria-current="page"' : ""}>` +
            `<span class="sb-sess-title">${escapeHtml(title)}</span>` +
            `</button>` +
            `<div class="sb-sess-actions" data-sb-actions="${escapeHtml(s.sid)}">` +
            `<button type="button" class="sb-sess-action${s.pinned ? " pinned" : ""}" data-sb-act="${pinAction}" data-sb-action-sid="${escapeHtml(s.sid)}" title="${pinLabel}" aria-label="${pinLabel}" aria-pressed="${s.pinned ? "true" : "false"}"${actionPending ? " disabled" : ""}>${biIcon(s.pinned ? "pin-angle-fill" : "pin-angle")}</button>` +
            `<button type="button" class="sb-sess-action" data-sb-act="${archiveAction}" data-sb-action-sid="${escapeHtml(s.sid)}" title="${archiveLabel}" aria-label="${archiveLabel}"${actionPending ? " disabled" : ""}>${biIcon(s.archived ? "archive-fill" : "archive")}</button>` +
            (actionPending ? deleteButton.replace('<button type="button"', '<button type="button" disabled') : deleteButton) +
            `</div>` +
            `</div>`
          )
        })
        .join("")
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
        `<div class="sb-group">` +
        `<div class="sb-project-head">` +
        `<div class="sb-project-info" title="${escapeHtml(g.path || g.label)}">` +
        `${biIcon(collapsed ? "folder" : "folder2-open")}<span class="sb-project-label">${escapeHtml(g.label)}</span><span class="sb-project-count">${g.items.length}</span>` +
        `</div>` +
        `<button type="button" class="sb-project-toggle" data-project-toggle="${escapeHtml(g.key)}" title="${escapeHtml(projectToggleLabel)}" aria-label="${escapeHtml(projectToggleLabel)}" aria-expanded="${collapsed ? "false" : "true"}">` +
        `${biIcon(collapsed ? "chevron-right" : "chevron-down", "sb-project-chevron")}` +
        `</button>` +
        `<button type="button" class="sb-project-add" data-project-add="${escapeHtml(g.path)}" title="${escapeHtml(addSessionLabel)}" aria-label="${escapeHtml(addSessionLabel)}">${biIcon("plus-lg")}</button>` +
        `</div>` +
        `<div class="sb-project-sessions"${collapsed ? " hidden" : ""}>${rows}</div>` +
        `</div>`
      )
    })
    .join("")

  const archiveToggleHtml =
    !hasSearch && archivedCount > 0
      ? `<button type="button" class="sb-archive-toggle" data-toggle-archived="1">` +
        `${biIcon(showArchivedSessions ? "chevron-down" : "chevron-right")}` +
        `<span>${isEn ? `Archived (${archivedCount})` : `Diarsipkan (${archivedCount})`}</span>` +
        `</button>`
      : ""

  elSidebarSessions.innerHTML = groupsHtml + archiveToggleHtml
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
  if (prevSid && prevSid !== dto.live.sid) {
    expandedClusterPanels.clear()
  }
  lastBootHadNoProvider = Boolean(dto.noProvider)
  hydrateFromSessionState(state, dto)
  syncStaticLangUi()
  if (dto.meta) cachedMeta = dto.meta
  if (dto.sessions) cachedSessions = dto.sessions
  promptHistory = collectPromptHistory(state, mergePromptHistory ? promptHistory : [])
}

async function openSessionFromSidebar(sid: string): Promise<void> {
  if (!sid) return
  if (sid !== state.live?.sid) {
    expectedSwitchSid = sid
    switchingSessionDepth++
    try {
      const dto = await rpc.request.openSession({ resumeId: sid })
      applySessionSnapshot(dto)
      renderTranscript(true)
      renderFooter()
      renderSidebarSessionsList()
      renderRuntimeDialogs()
      if (!dto.meta) void refreshWorkspaceMeta()
      if (!dto.sessions) void refreshSidebarSessions()
    } catch (e) {
      toastError(e, tr("Gagal membuka sesi terpilih", "Failed to open selected session"))
      return
    } finally {
      expectedSwitchSid = null
      switchingSessionDepth--
    }
  }
  if (isNarrowSidebarMode()) {
    sidebarDrawerOpen = false
    syncSidebarLayout()
  }
  elComposer.focus()
}

async function pickAndOpenWorkspaceFolder(): Promise<void> {
  if (projectPickerOpen) return
  projectPickerOpen = true
  elSidebarAddProject.disabled = true
  const prevMeta = cachedMeta
  const prevSessions = cachedSessions
  cachedMeta = null
  cachedSessions = null
  switchingSessionDepth++
  try {
    const res = await rpc.request.pickWorkspaceFolder()
    if (res.cancelled || !res.state) {
      cachedMeta = prevMeta
      cachedSessions = prevSessions
      return
    }
    applySessionSnapshot(res.state)
    activeModal = null
    confirmActionKey = null
    renderModal()
    renderTranscript(true)
    renderFooter()
    renderSidebarSessionsList()
    renderRuntimeDialogs()
    if (!res.state.meta) void refreshWorkspaceMeta()
    if (!res.state.sessions) void refreshSidebarSessions()
    if (isNarrowSidebarMode()) {
      sidebarDrawerOpen = false
      syncSidebarLayout()
    }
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
    cachedMeta = prevMeta
    cachedSessions = prevSessions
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
  elFooter.classList.remove("f-compact-model")

  if (elFooter.scrollWidth <= avail + 1) return

  for (const id of FOOTER_HIDE_ORDER) {
    if (id === "f-model") {
      elFooter.classList.add("f-compact-model")
      if (elFooter.scrollWidth <= avail + 1) break
    }
    document.getElementById(id)?.classList.add("f-hidden-item")
    if (elFooter.scrollWidth <= avail + 1) break
  }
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

function buildActivityClusterHtml(
  turn: DesktopTurnView,
  cluster: TurnActivityCluster,
  interval?: { startAt?: number; endAt?: number; live?: boolean },
): string {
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
  let toolChipIndex = -1

  if (hasThinking) {
    const isOpen = openTab === "thinking"
    chips.push(
      `<button type="button" class="act-chip act-chip-think${isOpen ? " open" : ""}" data-toggle-cluster="${escapeHtml(clusterKey)}" data-cluster-tab="thinking" aria-expanded="${isOpen ? "true" : "false"}">` +
        biIcon(isOpen ? "chevron-down" : "chevron-right", "act-chip-chev") +
        `<span class="act-chip-text">thinking</span>` +
        `</button>`,
    )
  }

  if (hasTools) {
    toolChipIndex = chips.length
    const nameCounts = new Map<string, number>()
    for (const item of cluster.rootTools) {
      nameCounts.set(item.name, (nameCounts.get(item.name) ?? 0) + 1)
    }
    const toolParts = [...nameCounts.entries()]
    const catHtml = toolParts
      .map(([name, count], index) =>
        `<span class="tool-recap-part">${index > 0 ? `<span class="tool-recap-sep">·</span>` : ""}<span class="tool-recap-num">${count}</span><span class="tool-recap-cat">${escapeHtml(name)}</span></span>`,
      )
      .join("")
    const recapLabel = toolParts.map(([name, count]) => `${count} ${name}`).join(", ")
    const isOpen = openTab === "tools"
    chips.push(
      `<button type="button" class="act-chip act-chip-tools${isOpen ? " open" : ""}" data-toggle-cluster="${escapeHtml(clusterKey)}" data-cluster-tab="tools" aria-expanded="${isOpen ? "true" : "false"}" aria-label="${escapeHtml(recapLabel)}">` +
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
    const baseSubLabel =
      childCount > 0 ? `${subCount} subagent · ${childCount} child tool` : `${subCount} subagent`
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

  let durHtml = ""
  if (interval?.startAt && interval.live) {
    const label = isEn ? "Response time" : "Waktu respons"
    durHtml = `<span class="act-strip-dur" data-seg-timer="${interval.startAt}" aria-label="${label}" title="${label}">${formatElapsed(Date.now() - interval.startAt)}</span>`
  } else if (interval?.startAt && interval.endAt !== undefined) {
    const label = isEn ? "Response time" : "Waktu respons"
    durHtml = `<span class="act-strip-dur" aria-label="${label}" title="${label}">${formatElapsed(Math.max(0, interval.endAt - interval.startAt))}</span>`
  }
  if (durHtml) chips.splice(toolChipIndex >= 0 ? toolChipIndex + 1 : chips.length, 0, durHtml)

  let panelHtml = ""
  if (openTab) {
    const expandKey = `${clusterKey}:${openTab}`
    if (openTab === "thinking") {
      panelHtml =
        `<div class="turn-expand-panel" data-expand-scroll="${escapeHtml(expandKey)}">` +
        `<div class="turn-expand-think">${escapeHtml(cluster.thinkingTexts.join("\n\n"))}</div>` +
        `</div>`
    } else if (openTab === "tools") {
      panelHtml =
        `<div class="turn-expand-panel" data-expand-scroll="${escapeHtml(expandKey)}">` +
        `<div class="turn-expand-list">${cluster.rootTools.map((item) => renderActivityRecapHtml(item, clusterKey)).join("")}</div>` +
        `</div>`
    } else {
      const subItems = [...cluster.subagents, ...cluster.childTools].sort((a, b) => a.tsStart - b.tsStart)
      panelHtml =
        `<div class="turn-expand-panel" data-expand-scroll="${escapeHtml(expandKey)}">` +
        `<div class="turn-expand-list">${subItems.map((item) => renderActivityRecapHtml(item, clusterKey)).join("")}</div>` +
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

function renderNarrativeDurationHtml(startAt: number, endAt?: number, live = false): string {
  const label = state.lang === "en" ? "Response time" : "Waktu respons"
  const duration = live ? Date.now() - startAt : Math.max(0, (endAt ?? startAt) - startAt)
  const timer = live ? ` data-seg-timer="${startAt}"` : ""
  return `<div class="narrative-footer"><span class="narrative-duration"${timer} aria-label="${label}" title="${label}">${formatElapsed(duration)}</span></div>`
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
  const expanded = expandedActivityDetails.get(clusterKey) === a.toolCallId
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
    detailRows.push([isEn ? "Duration" : "Durasi", formatElapsed(Math.max(0, a.durationMs))])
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
        .map(([label, value]) => `<div class="tool-recap-detail-row"><span class="tool-recap-detail-label">${escapeHtml(label)}</span><span class="tool-recap-detail-value">${escapeHtml(value)}</span></div>`)
        .join("")}</div>`
    : ""
  return (
    `<div class="tool-recap-entry">` +
    `<button type="button" class="tool-recap-row" data-toggle-activity-detail="${escapeHtml(clusterKey)}" data-activity-id="${escapeHtml(a.toolCallId)}" aria-expanded="${expanded ? "true" : "false"}"${expanded ? ` aria-controls="${escapeHtml(detailId)}"` : ""} aria-label="${escapeHtml(accessibleLabel)}">` +
    `<span class="tool-recap-row-main">${biIcon(expanded ? "chevron-down" : "chevron-right", "tool-recap-chevron")}<span class="tool-recap-name">${escapeHtml(safeActivityText(a.name, 100))}</span><span class="tool-recap-status" data-activity-status="${escapeHtml(statusTone)}">${escapeHtml(status)}</span></span>` +
    `<span class="tool-recap-row-meta">${escapeHtml(visibleTarget)}</span>` +
    `</button>${detailHtml}</div>`
  )
}

function buildTurnInnerHtml(turn: DesktopTurnView): string {
  const prov = turn.provenance ? `<span class="badge-prov">[${turn.provenance}]</span>` : ""
  const isEn = state.lang === "en"
  const turnOrdinal = state.durableTurns.find((record) => record.turnId === turn.turnId)?.ordinal
  const isRewindable = Boolean(
    state.live?.sid && turn.status !== "running" && !turn.optimistic && turnOrdinal !== undefined,
  )
  const undoKey = `undo:${turnOrdinal}`
  const undoConfirm = confirmActionKey === undoKey
  const userHtml =
    `<div class="user-row">` +
    `<div class="user-prompt-block">` +
    `<div class="user-line"><span class="user-text">${escapeHtml(turn.userPrompt)}${prov}</span></div>` +
    `<div class="user-prompt-actions">` +
    `<button type="button" class="user-prompt-action" data-copy-prompt="${turn.turnId}" title="${isEn ? "Copy prompt" : "Salin prompt"}" aria-label="${isEn ? "Copy prompt" : "Salin prompt"}">${biIcon("copy")}</button>` +
    `${isRewindable ? `<button type="button" class="user-prompt-action ${undoConfirm ? "confirm" : ""}" data-undo-prompt="${turnOrdinal}" title="${undoConfirm ? (isEn ? "Confirm undo" : "Konfirmasi undo") : (isEn ? "Undo from this prompt" : "Undo mulai dari prompt ini")}" aria-label="${undoConfirm ? (isEn ? "Confirm undo" : "Konfirmasi undo") : (isEn ? "Undo from this prompt" : "Undo mulai dari prompt ini")}">${biIcon(undoConfirm ? "check-lg" : "arrow-counterclockwise")}${undoConfirm ? `<span>${isEn ? "Confirm?" : "Yakin?"}</span>` : ""}</button>` : ""}` +
    `</div></div></div>`

  // Render blok tampilan kronologis: rangkaian non-narasi tanpa jeda teks dijadikan 1 baris sejajar.
  const blocks = buildTurnDisplayBlocks(turn)
  const lastIdx = blocks.length - 1
  const textIndexBefore = (index: number): number => {
    for (let i = index - 1; i >= 0; i--) {
      if (blocks[i]?.kind === "text") return i
    }
    return -1
  }
  const nextTextIndex = (index: number): number => {
    for (let i = index + 1; i < blocks.length; i++) {
      if (blocks[i]?.kind === "text") return i
    }
    return -1
  }
  const segmentsHtml = blocks.map((b, idx) => {
    if (b.kind === "cluster") {
      const nextIdx = nextTextIndex(idx)
      let interval: { startAt?: number; endAt?: number; live?: boolean } | undefined
      if (nextIdx >= 0 && !blocks.slice(idx + 1, nextIdx).some((item) => item.kind === "cluster")) {
        const previousIdx = textIndexBefore(idx)
        const previousText = previousIdx >= 0 ? blocks[previousIdx] : undefined
        const nextText = blocks[nextIdx]
        if (nextText?.kind === "text") {
          const startAt =
            previousText?.kind === "text"
              ? previousText.seg.completedAt ?? previousText.seg.endedAt ?? turn.startedAt
              : turn.startedAt
          const endAt = nextText.seg.completedAt
          const live = turn.status === "running" && endAt === undefined && nextTextIndex(nextIdx) < 0
          if (endAt !== undefined || live) interval = { startAt, ...(endAt !== undefined ? { endAt } : {}), live }
        }
      }
      return buildActivityClusterHtml(turn, b.cluster, interval)
    }

    const previousIdx = textIndexBefore(idx)
    const previousText = previousIdx >= 0 ? blocks[previousIdx] : undefined
    const startAt =
      previousText?.kind === "text"
        ? previousText.seg.completedAt ?? previousText.seg.endedAt ?? turn.startedAt
        : turn.startedAt
    const hasInterveningCluster = blocks
      .slice(previousIdx + 1, idx)
      .some((item) => item.kind === "cluster")
    const live = turn.status === "running" && b.seg.completedAt === undefined && nextTextIndex(idx) < 0
    const durationHtml =
      !hasInterveningCluster && (b.seg.completedAt !== undefined || live)
        ? renderNarrativeDurationHtml(startAt, b.seg.completedAt, live)
        : ""
    return renderTextSegmentHtml(b.seg, turn.status === "running" && idx === lastIdx) + durationHtml
  }).join("")

  const turnStatusText =
    turn.errorText ||
    (turn.status === "cancelled"
      ? turn.promptRestored
        ? tr("Turn dibatalkan · prompt dikembalikan ke kolom chat", "Turn cancelled · prompt returned to composer")
        : tr("Turn dibatalkan", "Turn cancelled")
      : "")
  const errHtml = turnStatusText
    ? `<div class="turn-error">${biIcon("x-lg")}<span>${escapeHtml(turnStatusText)}</span></div>`
    : ""
  const hasCopyable = turn.status !== "running" && turn.assistantText.trim().length > 0
  const footerHtml =
    hasCopyable
      ? `<div class="turn-footer">` +
        `${hasCopyable ? `<button type="button" class="turn-copy-btn" data-copy-turn="${turn.turnId}" title="${isEn ? "Copy full response for this turn" : "Salin seluruh jawaban turn ini"}">${biIcon("copy")}<span>copy</span></button>` : ""}` +
        `</div>`
      : ""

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
    `<img class="welcome-logo" src="./icons/minilabs.svg" width="38" height="38" alt="MiniLabs" />` +
    `<div><div class="welcome-title">minicode</div>` +
    `<div class="welcome-sub">${isEn ? "Open a project folder to get started." : "Buka folder proyek untuk mulai."}</div></div>` +
    `</div>` +
    `<div class="welcome-actions">` +
    `<button type="button" class="btn primary welcome-project-btn" data-quick-cmd="project">${biIcon("folder-plus")}<span>${isEn ? "Open project" : "Buka proyek"}</span></button>` +
    `<button type="button" class="btn" data-quick-cmd="models">${biIcon("robot")}<span>${isEn ? "Choose model" : "Pilih model"}</span></button>` +
    `</div></section>`
  )
}

function renderTranscript(scrollToBottom: boolean): void {
  const prevScroll = elTranscript.scrollTop
  if (state.turns.length === 0) {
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

  const existingById = new Map<string, HTMLElement>()
  for (const child of elTranscript.children) {
    const el = child as HTMLElement
    const tid = el.dataset.turnId
    if (tid) existingById.set(tid, el)
  }

  const keepIds = new Set<string>()
  for (let i = 0; i < state.turns.length; i++) {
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

    const refNode = elTranscript.children[i] ?? null
    if (article.parentElement !== elTranscript || article !== refNode) {
      elTranscript.insertBefore(article, refNode)
    }

    const openPanelsSig = [...expandedClusterPanels.entries()]
      .filter(([k]) => k.startsWith(`${tidKey}:`))
      .map(([k, v]) => `${k}=${v}`)
      .join(",")
    const openDetailsSig = [...expandedActivityDetails.entries()]
      .filter(([k]) => k.startsWith(`${tidKey}:`))
      .map(([k, v]) => `${k}=${v}`)
      .join(",")
    const sig = `${turn.revision}:${openPanelsSig}:${openDetailsSig}`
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

  if (scrollToBottom) {
    elTranscript.scrollTop = elTranscript.scrollHeight
  } else {
    elTranscript.scrollTop = prevScroll
  }
  updateScrollBottomBtn()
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
    elDropdown.classList.add("hidden")
    elDropdown.innerHTML = ""
    ddIndex = 0
    updateScrollBottomBtn()
    return
  }
  if (ddIndex >= ddItems.length) ddIndex = 0
  elDropdown.classList.remove("hidden")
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

function markOptimisticPromptFailed(turn: DesktopTurnView, error: unknown): void {
  if (!turn.optimistic) return
  const endedAt = Date.now()
  turn.optimistic = false
  turn.status = "failed"
  turn.endedAt = endedAt
  turn.durationMs = Math.max(0, endedAt - turn.startedAt)
  turn.errorText = formatFriendlyError(error, { lang: state.lang }).summary
  turn.revision++
}

function recoverPromptAfterTerminalTurn(type: string, turnId: number): void {
  const turn = state.turns.find((item) => item.turnId === turnId)
  if (!turn) return
  const recovery = getPromptRecovery(turn)
  if (type === "turn.completed" || recovery.restored) return

  const producedOutput =
    turn.assistantText.trim().length > 0 || turn.activities.length > 0 || turn.childActivities.length > 0
  if (producedOutput) return

  const prompts = [recovery.prompt, ...recovery.steers.map((item) => item.prompt)].filter(
    (value) => value.trim().length > 0,
  )
  const prompt = prompts.join("\n\n")
  if (!prompt && recovery.attachments.length === 0) return

  recovery.restored = true
  restorePromptToComposer(prompt, recovery.attachments)
  turn.promptRestored = true
  turn.revision++
}

async function submitComposer(): Promise<void> {
  const raw = expandPasteTokens(elComposer.value).trim()
  if (!raw && attachedFiles.length === 0) return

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
          : tr("Gagal menyisipkan steer", "Failed to queue steer"),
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

  promptHistory.push(raw)
  historyCursor = -1
  const files = [...attachedFiles]
  elComposer.value = ""
  pasteBlocks = []
  attachedFiles = []
  renderAttachments()
  autoResizeComposer()
  updateDropdown()

  const optimisticTurn = pushOptimisticUserTurn(state, raw)
  promptRecoveries.set(optimisticTurn, {
    prompt: raw,
    attachments: files,
    steers: [],
    restored: false,
  })
  renderTranscript(true)
  renderSidebarSessionsList()
  renderSendStopBtn()

  try {
    const res = await rpc.request.submitPrompt({
      sid: state.live.sid,
      prompt: raw,
      ...(files.length > 0 ? { attachmentSelectionIds: files.map((file) => file.selectionId) } : {}),
    })
    if (!res.ok) {
      if (optimisticTurn.optimistic) {
        const recovery = promptRecoveries.get(optimisticTurn)
        if (recovery) recovery.restored = true
        restorePromptToComposer(raw, files)
        markOptimisticPromptFailed(optimisticTurn, res.error ?? tr("Pengiriman ditolak", "Submission rejected"))
      }
      renderTranscript(false)
      renderSidebarSessionsList()
      toastError(res.error, tr("Gagal mengirim pesan", "Failed to send message"))
    } else {
      if (res.mentionNotes?.length) showToast(res.mentionNotes.join(" · "))
    }
  } catch (e) {
    if (optimisticTurn.optimistic) {
      const recovery = promptRecoveries.get(optimisticTurn)
      if (recovery) recovery.restored = true
      restorePromptToComposer(raw, files)
      markOptimisticPromptFailed(optimisticTurn, e)
    }
    renderTranscript(false)
    renderSidebarSessionsList()
    toastError(e, tr("Gagal mengirim pesan", "Failed to send message"))
  }
}

async function startNewSession(): Promise<void> {
  if (!state.daemon?.cwd) return
  switchingSessionDepth++
  try {
    const dto = await rpc.request.openSession({ createNew: true })
    applySessionSnapshot(dto, true)
    renderTranscript(true)
    renderFooter()
    renderSidebarSessionsList()
    if (!dto.meta) void refreshWorkspaceMeta()
    if (!dto.sessions) void refreshSidebarSessions()
    if (isNarrowSidebarMode()) {
      sidebarDrawerOpen = false
      syncSidebarLayout()
    }
    showToast(tr("Sesi baru siap", "New session ready"))
    elComposer.focus()
  } catch (e) {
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
    applySessionSnapshot(res.state)
    if (action === "undo" && res.prompt !== undefined) {
      restorePromptToComposer(res.prompt, [], true)
    }
    activeModal = null
    confirmActionKey = null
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
  if (!state.live?.sid) return
  const next = state.live.workMode === "BUILD" ? "DISCUSS" : "BUILD"
  try {
    const res = await rpc.request.setMode({ sid: state.live.sid, workMode: next })
    if (res.ok && res.live) {
      state.live = res.live
      renderFooter()
    } else if (res.error) toastError(res.error)
  } catch (e) {
    toastError(e, tr("Gagal mengubah WorkMode", "Failed to switch WorkMode"))
  }
}

async function togglePermissionMode(): Promise<void> {
  if (!state.live?.sid) return
  const next = state.live.permissionMode === "ask" ? "auto" : "ask"
  try {
    const res = await rpc.request.setMode({ sid: state.live.sid, permissionMode: next })
    if (res.ok && res.live) {
      state.live = res.live
      renderFooter()
    } else if (res.error) toastError(res.error)
  } catch (e) {
    toastError(e, tr("Gagal mengubah PermissionMode", "Failed to switch PermissionMode"))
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
  const pendingApproval: DesktopApprovalDto | undefined = state.pendingApprovals[0]
  if (pendingApproval) {
    const queueLabel =
      state.pendingApprovals.length > 1
        ? ` (${state.pendingApprovals.length} ${isEn ? "queued" : "antrean"})`
        : ""
    const ttlSec = pendingApproval.expiresAt
      ? Math.max(0, Math.ceil((pendingApproval.expiresAt - Date.now()) / 1000))
      : null
    elRuntimeBackdrop.classList.remove("hidden")
    elRuntimeBackdrop.innerHTML =
      `<div class="modal" role="dialog" aria-modal="true" aria-label="${isEn ? "Tool Approval" : "Persetujuan Tool"}">` +
      `<div class="modal-head"><span class="inline-flex-row">${biIcon("shield-check")}<span>${isEn ? "Tool Approval" : "Persetujuan Tool"}: ${escapeHtml(pendingApproval.tool)}${escapeHtml(queueLabel)}</span></span>` +
      `<span class="f-meta" ${pendingApproval.expiresAt ? `data-ttl-expires="${pendingApproval.expiresAt}"` : ""}>${ttlSec !== null ? `${ttlSec}s` : ""}</span></div>` +
      `<div class="modal-body">` +
      `<div class="act-detail">${formatApprovalSummaryHtml(pendingApproval.summary || "")}</div>` +
      `<div style="display:flex;gap:8px;justify-content:flex-end;">` +
      `<button type="button" class="btn danger" id="apr-deny">${biIcon("x-lg")}<span>${isEn ? "Deny (Esc)" : "Tolak (Esc)"}</span></button>` +
      `${pendingApproval.canAlways ? `<button type="button" class="btn" id="apr-always">${biIcon("check-all")}<span>Allow Always (A)</span></button>` : ""}` +
      `<button type="button" class="btn primary" id="apr-allow">${biIcon("check-lg")}<span>Allow Once (Enter)</span></button>` +
      `</div></div></div>`
    $("apr-deny").onclick = () => void sendApprovalDecision(pendingApproval, "deny")
    $("apr-allow").onclick = () => void sendApprovalDecision(pendingApproval, "accept")
    if (pendingApproval.canAlways) {
      $("apr-always").onclick = () => void sendApprovalDecision(pendingApproval, "always")
    }
    $("apr-allow").focus()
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
    elRuntimeBackdrop.classList.remove("hidden")
    const opts = pendingAsk.options ?? []
    const optsHtml = opts.length
      ? `<div style="display:flex;flex-wrap:wrap;gap:6px;">${opts
          .map(
            (o, idx) =>
              `<button type="button" class="btn" data-ask-opt="${escapeHtml(o)}"><kbd>${idx + 1}</kbd> ${escapeHtml(o)}</button>`,
          )
          .join("")}</div>`
      : ""
    elRuntimeBackdrop.innerHTML =
      `<div class="modal" role="dialog" aria-modal="true" aria-label="${isEn ? "Agent Question" : "Pertanyaan Agen"}">` +
      `<div class="modal-head"><span class="inline-flex-row">${biIcon("question-circle")}<span>${isEn ? "Agent Question" : "Pertanyaan Agen"}${escapeHtml(queueLabel)}</span></span>` +
      `<div style="display:flex;align-items:center;gap:8px;">` +
      `<span class="f-meta" ${pendingAsk.expiresAt ? `data-ttl-expires="${pendingAsk.expiresAt}"` : ""}>${ttlSec !== null ? `${ttlSec}s` : ""}</span>` +
      `<button type="button" class="btn" id="ask-cancel">${biIcon("x-lg")}<span>${isEn ? "Cancel (Esc)" : "Batal (Esc)"}</span></button></div></div>` +
      `<div class="modal-body">` +
      `<div>${escapeHtml(pendingAsk.question)}</div>${optsHtml}` +
      `<input id="ask-input" class="input-box" placeholder="${opts.length ? (isEn ? `Press 1-${opts.length} or type custom answer...` : `Tekan 1-${opts.length} atau ketik jawaban kustom...`) : isEn ? "Your answer..." : "Jawaban Anda..."}" />` +
      `<div style="display:flex;justify-content:flex-end;"><button type="button" class="btn primary" id="ask-submit">${biIcon("send")}<span>${isEn ? "Send (Enter)" : "Kirim (Enter)"}</span></button></div>` +
      `</div></div>`
    const askInput = $<HTMLInputElement>("ask-input")
    askInput.focus()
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
          )
          return
        }
        showToast(
          isEn ? "Enter an answer or press Esc to cancel" : "Isi jawaban atau tekan Esc untuk batal",
          2_000,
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

  elRuntimeBackdrop.classList.add("hidden")
  elRuntimeBackdrop.innerHTML = ""
  syncRuntimeTtlTimer()
}

function isEditingProviderForm(): boolean {
  const ae = document.activeElement as HTMLElement | null
  if (!ae) return false
  return ae.id === "p-id" || ae.id === "p-url" || ae.id === "p-key" || ae.id === "p-models" || ae.id === "model-filter"
}

async function openSettings(tab: SettingsTab): Promise<void> {
  confirmActionKey = null
  const previousSettingsTab = activeModal?.kind === "settings" ? activeModal.tab : null
  const wasSameSettings = activeModal?.kind === "settings" && elModalBackdrop.querySelector(".settings-modal") !== null
  if (previousSettingsTab === "workspace" && tab !== "workspace") {
    confirmUnrestrictedMode = false
    pendingWorkspaceGrant = null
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
    const permissionStepHtml = permissionModeBusy
      ? `<div class="settings-inline-confirm" role="status">${isEn ? "Opening folder access…" : "Memproses akses folder…"}</div>`
      : pendingWorkspaceGrant
        ? `<div class="settings-inline-confirm" role="group" aria-label="${isEn ? "Confirm folder access" : "Konfirmasi akses folder"}">` +
          `<div>${isEn ? `Add <strong>${escapeHtml(pendingWorkspaceGrant.path)}</strong> as an explicit path alias for file and search tools? Unrestricted shell access remains host-trusted.` : `Tambahkan <strong>${escapeHtml(pendingWorkspaceGrant.path)}</strong> sebagai alias path eksplisit untuk alat berkas dan pencarian? Akses shell unrestricted tetap dipercaya penuh di host.`}</div>` +
          `<div class="settings-inline-actions">` +
          `<button type="button" class="btn primary" data-grant-access>${isEn ? "Allow folder" : "Izinkan folder"}</button>` +
          `<button type="button" class="btn" data-skip-access>${isEn ? "Continue without folder" : "Lanjut tanpa folder"}</button>` +
          `<button type="button" class="btn" data-cancel-access>${isEn ? "Cancel" : "Batal"}</button></div></div>`
        : confirmUnrestrictedMode
          ? `<div class="settings-inline-confirm" role="group" aria-label="${isEn ? "Confirm unrestricted access" : "Konfirmasi akses bebas"}">` +
            `<div>${isEn ? "Unrestricted access enables host-trusted shell actions and switches Work mode to Build. Extra folders are optional aliases for file and search tools; they do not restrict the shell. code_run still needs an available sandbox." : "Akses bebas mengizinkan aksi shell tepercaya penuh di host dan mengubah mode kerja ke Bangun. Folder tambahan menjadi alias opsional untuk alat berkas dan pencarian; folder itu tidak membatasi shell. code_run tetap memerlukan sandbox yang tersedia."}</div>` +
            `<div class="settings-inline-actions"><button type="button" class="btn primary" data-activate-unrestricted>${isEn ? "Enable for this workspace" : "Aktifkan di workspace ini"}</button><button type="button" class="btn" data-continue-unrestricted>${isEn ? "Add a folder" : "Tambah folder"}</button><button type="button" class="btn" data-cancel-access>${isEn ? "Cancel" : "Batal"}</button></div></div>`
          : ""
    pane.innerHTML =
       `<div class="pane-section-title">${isEn ? "Workspace" : "Ruang kerja"}</div>` +
       `<div class="field-row"><div><strong>${isEn ? "Active repository" : "Repositori aktif"}</strong><div class="f-meta settings-path">${escapeHtml(cwd)}</div>${(state.live?.workspaceRoots?.length ?? 0) > 0 ? `<div class="f-meta settings-path">${isEn ? `Additional roots: ${state.live!.workspaceRoots!.map((r) => escapeHtml(r.path)).join(", ")}` : `Root tambahan: ${state.live!.workspaceRoots!.map((r) => escapeHtml(r.path)).join(", ")}`}</div>` : ""}</div></div>` +
       `<div class="field-row"><div><strong>${isEn ? "Background service" : "Layanan latar"}</strong><div class="f-meta" id="daemon-status-label">${daemonActionPending ? (isEn ? "Working…" : "Sedang diproses…") : state.daemon?.alive ? `${state.daemon.connected ? (isEn ? "Running · connected" : "Aktif · terhubung") : (isEn ? "Running · disconnected" : "Aktif · koneksi terputus")}${state.daemon.pid ? ` · PID ${state.daemon.pid}` : ""}` : (isEn ? "Stopped" : "Berhenti")}</div></div><button type="button" class="btn ${state.daemon?.alive ? "danger" : "primary"}" data-daemon-action="${state.daemon?.alive ? "stop" : "start"}" ${daemonActionPending ? "disabled" : ""}>${daemonActionPending ? (isEn ? "Please wait…" : "Sedang diproses…") : state.daemon?.alive ? (isEn ? "Stop" : "Hentikan") : (isEn ? "Start" : "Mulai")}</button></div>` +
      `<div class="field-row"><div><strong>${isEn ? "Work mode" : "Mode kerja"}</strong><div class="f-meta">${isEn ? "Discuss reads only; Build can edit files and run tools." : "Diskusi hanya membaca; Bangun dapat mengubah berkas dan menjalankan alat."}</div></div>` +
      `<div class="seg-group" role="group" aria-label="${isEn ? "Work mode" : "Mode kerja"}">` +
      `<button type="button" class="seg-btn ${wm === "DISCUSS" ? "active" : ""}" data-set-wm="DISCUSS" aria-pressed="${wm === "DISCUSS"}" ${!hasSession || permissionModeBusy || confirmUnrestrictedMode || pendingWorkspaceGrant ? "disabled" : ""}>${isEn ? "Discuss" : "Diskusi"}</button>` +
      `<button type="button" class="seg-btn ${wm === "BUILD" ? "active" : ""}" data-set-wm="BUILD" aria-pressed="${wm === "BUILD"}" ${!hasSession || permissionModeBusy || confirmUnrestrictedMode || pendingWorkspaceGrant ? "disabled" : ""}>${isEn ? "Build" : "Bangun"}</button>` +
      `</div></div>` +
      `<div class="field-row access-row"><div><strong>${isEn ? "Tool access" : "Akses alat"}</strong><div class="f-meta">${isEn ? "Controls what tools may read, change, or run in this workspace." : "Mengatur alat yang boleh membaca, mengubah, atau menjalankan perintah di workspace ini."}</div></div>` +
      `<div class="seg-group" role="group" aria-label="${isEn ? "Tool access mode" : "Mode akses alat"}">` +
      `${(["auto", "ask", "unrestricted"] as const)
        .map((m) => {
          const label = isEn
            ? m === "auto" ? "Auto" : m === "ask" ? "Ask first" : "Unrestricted"
            : m === "auto" ? "Otomatis" : m === "ask" ? "Tanya dulu" : "Bebas"
          return `<button type="button" class="seg-btn ${pm === m ? "active" : ""}" data-set-pm="${m}" aria-pressed="${pm === m}" ${!hasSession || permissionModeBusy ? "disabled" : ""}>${label}</button>`
        })
        .join("")}` +
      `</div>${permissionStepHtml}</div>` +
      `<div class="field-row"><div><strong>${isEn ? "Language" : "Bahasa"}</strong><div class="f-meta">${isEn ? "Interface and assistant response language." : "Bahasa antarmuka dan respons asisten."}</div></div>` +
      `<div class="seg-group" role="group" aria-label="${isEn ? "Interface language" : "Bahasa antarmuka"}">` +
      `<button type="button" class="seg-btn ${state.lang === "id" ? "active" : ""}" data-set-lang="id" aria-pressed="${state.lang === "id"}">Indonesia</button>` +
      `<button type="button" class="seg-btn ${state.lang === "en" ? "active" : ""}" data-set-lang="en" aria-pressed="${state.lang === "en"}">English</button>` +
      `</div></div>`

      const daemonButton = pane.querySelector<HTMLButtonElement>("[data-daemon-action]")
      if (daemonButton) {
        daemonButton.onclick = async () => {
          if (daemonActionPending) return
          const action = daemonButton.dataset.daemonAction as "stop" | "start"
          if (action === "stop") {
            const confirmed = window.confirm(
              isEn
                ? "Stop the background daemon? The current Desktop connection will be interrupted."
                : "Hentikan daemon latar? Koneksi Desktop saat ini akan terputus.",
            )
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
    const applyUnrestrictedMode = async (
      root: { path: string; selectionId: string } | null = null,
    ): Promise<void> => {
      const currentLive = state.live
      const sid = currentLive?.sid
      if (!currentLive || !sid || permissionModeBusy) return
      const wasAlreadyUnrestricted = currentLive.permissionMode === "unrestricted"
      const previousWorkMode = currentLive.workMode
      permissionModeBusy = true
      confirmUnrestrictedMode = false
      pendingWorkspaceGrant = null
      renderSettingsPane("workspace", true)
      try {
        if (workModeBeforeUnrestricted === null) workModeBeforeUnrestricted = previousWorkMode
        const changed = await rpc.request.setMode({
          sid,
          permissionMode: "unrestricted",
          workMode: "BUILD",
        })
        if (!changed.ok) throw new Error(changed.error || "Mode change failed")
        if (changed.live) state.live = changed.live
        if (root) {
          const grant = await rpc.request.grantAdditionalWorkspaceFolder({
            sid,
            selectionId: root.selectionId,
          })
          if (!grant.ok) throw new Error(grant.error || "Workspace grant failed")
          if (grant.roots && state.live) state.live.workspaceRoots = grant.roots
          showToast(tr("Folder tambahan diizinkan", "Additional folder allowed"))
        }
        showToast(tr("Akses bebas aktif · mode kerja Bangun", "Unrestricted access enabled · Build mode active"))
      } catch (error) {
        if (!wasAlreadyUnrestricted && state.live?.permissionMode === "unrestricted") {
          try {
            const rollback = await rpc.request.setMode({
              sid,
              permissionMode: "auto",
              workMode: previousWorkMode,
            })
            if (rollback.live) state.live = rollback.live
          } catch {}
        }
        if (!wasAlreadyUnrestricted) workModeBeforeUnrestricted = null
        toastError(error, tr("Gagal mengubah akses alat", "Failed to change tool access"))
      } finally {
        permissionModeBusy = false
        renderFooter()
        renderSettingsPane("workspace", true)
      }
    }
    const beginUnrestrictedModeChange = async (): Promise<void> => {
      const sid = state.live?.sid
      if (!sid || permissionModeBusy) return
      permissionModeBusy = true
      confirmUnrestrictedMode = false
      pendingWorkspaceGrant = null
      renderSettingsPane("workspace", true)
      let root: { path: string; selectionId: string } | null = null
      try {
        const selected = await rpc.request.pickAdditionalWorkspaceFolder({ sid })
        if (activeModal?.kind !== "settings" || activeModal.tab !== "workspace") return
        if (!selected.cancelled && selected.path && selected.selectionId) {
          root = { path: selected.path, selectionId: selected.selectionId }
        }
      } catch (error) {
        toastError(error, tr("Gagal membuka pemilih folder", "Failed to open folder picker"))
      } finally {
        permissionModeBusy = false
        if (activeModal?.kind === "settings" && activeModal.tab === "workspace") {
          if (root) pendingWorkspaceGrant = root
          else confirmUnrestrictedMode = true
        } else {
          pendingWorkspaceGrant = null
          confirmUnrestrictedMode = false
        }
        renderSettingsPane("workspace", true)
      }
      if (root) pane.querySelector<HTMLButtonElement>("[data-grant-access]")?.focus()
    }
    const cancelAccessChange = (): void => {
      confirmUnrestrictedMode = false
      pendingWorkspaceGrant = null
      renderSettingsPane("workspace", true)
    }
    for (const btn of pane.querySelectorAll<HTMLButtonElement>("[data-set-pm]")) {
      btn.onclick = async () => {
        if (!state.live?.sid || permissionModeBusy) return
        const permissionMode = btn.dataset.setPm as "auto" | "ask" | "unrestricted"
        if (permissionMode === "unrestricted") {
          confirmUnrestrictedMode = true
          pendingWorkspaceGrant = null
          renderSettingsPane("workspace", true)
          pane.querySelector<HTMLButtonElement>("[data-continue-unrestricted]")?.focus()
          return
        }

        confirmUnrestrictedMode = false
        pendingWorkspaceGrant = null
        permissionModeBusy = true
        renderSettingsPane("workspace", true)
        try {
          const workMode =
            state.live.permissionMode === "unrestricted" && workModeBeforeUnrestricted !== null
              ? workModeBeforeUnrestricted
              : undefined
          const res = await rpc.request.setMode({
            sid: state.live.sid,
            permissionMode,
            ...(workMode ? { workMode } : {}),
          })
          if (res.ok && res.live) state.live = res.live
          else if (res.error) throw new Error(res.error)
          if (state.live.permissionMode !== "unrestricted") workModeBeforeUnrestricted = null
        } catch (error) {
          toastError(error, tr("Gagal mengubah akses alat", "Failed to change tool access"))
        } finally {
          permissionModeBusy = false
          renderFooter()
          renderSettingsPane("workspace", true)
        }
      }
    }
    pane.querySelector<HTMLButtonElement>("[data-continue-unrestricted]")?.addEventListener("click", () => {
      void beginUnrestrictedModeChange()
    })
    pane.querySelector<HTMLButtonElement>("[data-activate-unrestricted]")?.addEventListener("click", () => {
      void applyUnrestrictedMode()
    })
    pane.querySelector<HTMLButtonElement>("[data-grant-access]")?.addEventListener("click", () => {
      const root = pendingWorkspaceGrant
      if (root) void applyUnrestrictedMode(root)
    })
    pane.querySelector<HTMLButtonElement>("[data-skip-access]")?.addEventListener("click", () => {
      void applyUnrestrictedMode()
    })
    for (const btn of pane.querySelectorAll<HTMLButtonElement>("[data-cancel-access]")) {
      btn.onclick = cancelAccessChange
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
    const provList = providers
      .map((p) => {
        const rmKey = `rm-prov:${p.id}`
        const isConfirm = confirmActionKey === rmKey
        const provSite = formatProviderDisplayName(p.id, p.baseUrl)
        const authLabel = p.auth === "oauth" ? "oauth" : "apiKey"
        const removeLabel = isConfirm
          ? isEn ? `Konfirmasi hapus ${provSite}` : `Confirm removal of ${provSite}`
          : isEn ? `Remove ${provSite}` : `Hapus ${provSite}`
        return (
          `<div class="provider-row"><div class="provider-info"><strong title="${escapeHtml(p.id)}">${escapeHtml(provSite)}</strong>` +
          `<span class="provider-meta">${escapeHtml(p.baseUrl)} · ${escapeHtml(authLabel)} · ${p.hasApiKey ? (isEn ? "key ready" : "kunci siap") : isEn ? "no key" : "tanpa kunci"}</span></div>` +
          `<div class="provider-actions">` +
          `<button type="button" class="provider-action" data-edit-prov="${escapeHtml(p.id)}" title="${isEn ? `Edit ${escapeHtml(provSite)}` : `Ubah ${escapeHtml(provSite)}`}" aria-label="${isEn ? `Edit ${escapeHtml(provSite)}` : `Ubah ${escapeHtml(provSite)}`}">${biIcon("pencil")}</button>` +
          `<button type="button" class="provider-action ${isConfirm ? "confirm" : "danger"}" data-rm-prov="${escapeHtml(p.id)}" title="${escapeHtml(removeLabel)}" aria-label="${escapeHtml(removeLabel)}">${biIcon(isConfirm ? "check-lg" : "trash")}</button>` +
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
    pane.innerHTML =
      `<section id="model-panel-models" aria-labelledby="settings-tab-models" ${tab === "models" ? "" : "hidden"}>` +
      `<div class="model-picker-heading"><strong class="model-picker-title ${modelSearchOpen ? "hidden" : ""}">${isEn ? "Choose model" : "Pilih Model"}</strong>` +
      `<div class="model-search-control ${modelSearchOpen ? "" : "hidden"}">${biIcon("search")}<input id="model-filter" class="sb-search-input model-search-input" value="${escapeHtml(modelFilterQuery)}" aria-label="${isEn ? "Search models" : "Cari model"}" placeholder="${isEn ? "Search models or providers..." : "Cari model atau provider..."}" /></div>` +
      `<button type="button" class="model-search-toggle" data-toggle-model-search aria-expanded="${modelSearchOpen}" title="${modelSearchOpen ? (isEn ? "Close model search" : "Tutup pencarian model") : (isEn ? "Search models" : "Cari model")}" aria-label="${modelSearchOpen ? (isEn ? "Close model search" : "Tutup pencarian model") : (isEn ? "Search models" : "Cari model")}">${biIcon(modelSearchOpen ? "x-lg" : "search")}</button></div>` +
      `<div id="model-list" class="model-list"></div></section>` +
      `<section id="model-panel-providers" aria-labelledby="settings-tab-providers" ${tab === "providers" ? "" : "hidden"}>` +
      `<div class="providers-heading"><div><div class="pane-section-title">${isEn ? "Providers" : "Provider"}</div><div class="f-meta">${isEn ? "Manage model connections and credentials." : "Atur koneksi model dan kredensialnya."}</div></div>` +
      `<div class="settings-inline-actions">${providerFormOpen || editingProviderId ? "" : `<button type="button" class="btn primary" id="p-add">${biIcon("plus-lg")}<span>${isEn ? "Add provider" : "Tambah provider"}</span></button>`}` +
      `${providers.length > 0 && !providerFormOpen && !editingProviderId ? `<button type="button" class="provider-action" id="p-sync" title="${isEn ? "Sync providers" : "Sinkronkan provider"}" aria-label="${isEn ? "Sync providers" : "Sinkronkan provider"}">${biIcon("arrow-repeat")}</button>` : ""}</div></div>` +
      `${providerFormOpen || editingProviderId ? `<div class="settings-card">` +
      `<div class="provider-form-heading"><strong>${editingProviderId ? (isEn ? `Edit ${escapeHtml(editingLabel)}` : `Ubah ${escapeHtml(editingLabel)}`) : isEn ? "New provider" : "Provider baru"}</strong>` +
      `<button type="button" class="btn" id="p-cancel-edit">${biIcon("x-lg")}<span>${isEn ? "Cancel" : "Batal"}</span></button></div>` +
      `<input id="p-url" class="input-box mono" value="${escapeHtml(providerDraft.baseUrl)}" aria-label="${isEn ? "Provider API URL" : "URL API provider"}" placeholder="${isEn ? "API URL (e.g. https://provider.example/v1)" : "URL API (mis. https://provider.example/v1)"}" />` +
      `<input id="p-id" class="input-box mono" value="${escapeHtml(providerDraft.id)}" ${editingProviderId ? "readonly" : ""} aria-label="${isEn ? "Provider name" : "Nama provider"}" placeholder="${isEn ? "Provider name (detected from URL)" : "Nama provider (dideteksi dari URL)"}" />` +
      `<div class="provider-auth"><span class="f-meta">${isEn ? "Authentication" : "Autentikasi"}</span><div class="seg-group" role="group" aria-label="${isEn ? "Authentication method" : "Metode autentikasi"}">` +
      `<button type="button" class="seg-btn ${providerDraft.auth === "apiKey" ? "active" : ""}" data-p-auth="apiKey" aria-pressed="${providerDraft.auth === "apiKey"}">${isEn ? "API key" : "Kunci API"}</button>` +
      `<button type="button" class="seg-btn ${providerDraft.auth === "oauth" ? "active" : ""}" data-p-auth="oauth" aria-pressed="${providerDraft.auth === "oauth"}">OAuth</button>` +
      `</div></div>` +
      `${providerDraft.auth === "apiKey" ? `<input id="p-key" class="input-box mono" type="password" value="${escapeHtml(providerDraft.apiKey)}" aria-label="API key" placeholder="${editingProviderId ? (isEn ? "New API key (blank keeps current key)" : "Kunci API baru (kosongkan untuk memakai yang lama)") : "API key"}" />` : ""}` +
      `<input id="p-models" class="input-box mono" value="${escapeHtml(providerDraft.models)}" aria-label="${isEn ? "Model names" : "Nama model"}" placeholder="${isEn ? "Model names, comma-separated (blank to detect automatically)" : "Nama model, pisahkan dengan koma (kosongkan untuk deteksi otomatis)"}" />` +
      `<div><button type="button" class="btn primary" id="p-save">${biIcon("floppy")}<span>${editingProviderId ? (isEn ? "Save changes" : "Simpan perubahan") : isEn ? "Save provider" : "Simpan provider"}</span></button></div>` +
      `</div>` : ""}` +
      `<div class="provider-list">${provList || `<span class="f-meta">${isEn ? "No providers added yet." : "Belum ada provider."}</span>`}</div></section>`

    const filterInp = $<HTMLInputElement>("model-filter")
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
          modelNavIdx = 0
          paintModels()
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
    const getFiltered = () => {
      const q = modelFilterQuery.trim().toLowerCase()
      const current = state.live?.model ?? ""
      const unqualifiedActiveProvider = providers.find((provider) => provider.models.includes(current))?.id
      const items: Array<{
        provider: string
        providerId: string
        model: string
        qualified: string
        active: boolean
        detail?: NonNullable<(typeof providers)[number]["modelDetails"]>[string]
      }> = []
      for (const p of providers) {
        const label = formatProviderDisplayName(p.id, p.baseUrl)
        for (const model of p.models) {
          const qualified = `${p.id}::${model}`
          const searchable = `${p.id} ${label} ${model} ${qualified}`.toLowerCase()
          if (searchable.includes(q)) {
            items.push({
              provider: label,
              providerId: p.id,
              model,
              qualified,
              active: current === qualified || (current === model && p.id === unqualifiedActiveProvider),
              detail: p.modelDetails?.[model],
            })
          }
        }
      }
      items.sort(
        (a, b) =>
          Number(b.active) - Number(a.active) ||
          a.provider.localeCompare(b.provider) ||
          a.model.localeCompare(b.model),
      )
      return { items, flat: items.map((item) => item.qualified) }
    }
    const paintModels = () => {
      const { flat, items } = getFiltered()
      if (flat.length === 0) modelNavIdx = 0
      else modelNavIdx = Math.max(0, Math.min(flat.length - 1, modelNavIdx))
      const html = items
        .map((item, idx) => {
          const focused = idx === modelNavIdx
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
          return `<div class="model-entry"><button type="button" class="model-option ${item.active ? "active" : ""} ${focused ? "focused" : ""}" data-focus="${focused ? "1" : "0"}" data-pick-model="${escapeHtml(item.qualified)}" aria-pressed="${item.active}"><span class="model-option-text"><strong>${escapeHtml(item.model)}</strong><span class="model-provider-row"><span class="model-provider-name">${escapeHtml(item.provider)}</span><span class="model-context${contextFallback ? " fallback" : ""}" title="${escapeHtml(contextTitle)}" aria-label="${escapeHtml(contextTitle)}">${escapeHtml(contextText)}</span></span></span>${item.active ? biIcon("check-lg") : ""}</button>${reasoningMeta}</div>`
        })
        .join("")
      listBox.innerHTML =
        html || (
          providers.length === 0
            ? `<div class="model-empty"><span class="f-meta">${isEn ? "No models yet. Add a provider to get started." : "Belum ada model. Tambahkan provider untuk memulai."}</span><button type="button" class="settings-link" data-open-providers>${isEn ? "Open providers" : "Buka provider"}</button></div>`
            : `<span class="f-meta">${isEn ? "No matching models" : "Tidak ada model cocok"}</span>`
        )
      for (const btn of listBox.querySelectorAll<HTMLButtonElement>("[data-pick-model]")) {
        btn.onclick = () => void applyModelChoice(btn.dataset.pickModel ?? "")
      }
      for (const select of listBox.querySelectorAll<HTMLSelectElement>("[data-model-reasoning]")) {
        select.onchange = () => {
          const qualified = select.dataset.modelReasoning ?? ""
          const sep = qualified.indexOf("::")
          if (sep > 0) {
            void saveModelReasoning(qualified.slice(0, sep), qualified.slice(sep + 2), select.value)
          }
        }
      }
      listBox.querySelector<HTMLElement>("[data-focus=\"1\"]")?.scrollIntoView({ block: "nearest" })
    }
    paintModels()
    if (!preservePaneScroll && tab === "models" && modelSearchOpen) {
      filterInp.focus()
      filterInp.setSelectionRange(filterInp.value.length, filterInp.value.length)
    }
    listBox.querySelector<HTMLButtonElement>("[data-open-providers]")?.addEventListener("click", () => void openSettings("providers"))
    filterInp.oninput = () => {
      modelFilterQuery = filterInp.value
      modelNavIdx = 0
      paintModels()
    }
    filterInp.onkeydown = (e) => {
      const { flat } = getFiltered()
      if (flat.length === 0) return
      if (e.key === "ArrowDown") {
        e.preventDefault()
        modelNavIdx = (modelNavIdx + 1) % flat.length
        paintModels()
      } else if (e.key === "ArrowUp") {
        e.preventDefault()
        modelNavIdx = (modelNavIdx - 1 + flat.length) % flat.length
        paintModels()
      } else if (e.key === "Enter") {
        e.preventDefault()
        void applyModelChoice(flat[modelNavIdx] ?? flat[0]!)
      }
    }

    const pIdEl = document.getElementById("p-id") as HTMLInputElement | null
    const pUrlEl = document.getElementById("p-url") as HTMLInputElement | null
    const pKeyEl = document.getElementById("p-key") as HTMLInputElement | null
    const pModEl = document.getElementById("p-models") as HTMLInputElement | null
    if (pIdEl) {
      pIdEl.oninput = () => {
        providerDraft.id = pIdEl.value
        providerIdAutoDerived = pIdEl.value.trim() === ""
      }
    }
    if (pUrlEl) {
      pUrlEl.oninput = () => {
        providerDraft.baseUrl = pUrlEl.value
        if (!editingProviderId && (providerIdAutoDerived || providerDraft.id.trim() === "")) {
          const derived = extractProviderSiteName(pUrlEl.value)
          if (derived) {
            providerDraft.id = derived
            if (pIdEl) pIdEl.value = derived
            providerIdAutoDerived = true
          } else if (providerIdAutoDerived) {
            providerDraft.id = ""
            if (pIdEl) pIdEl.value = ""
          }
        }
      }
    }
    if (pKeyEl) pKeyEl.oninput = () => { providerDraft.apiKey = pKeyEl.value }
    if (pModEl) pModEl.oninput = () => { providerDraft.models = pModEl.value }

    const addProviderBtn = pane.querySelector<HTMLButtonElement>("#p-add")
    if (addProviderBtn) {
      addProviderBtn.onclick = () => {
        providerFormOpen = true
        editingProviderId = null
        providerIdAutoDerived = true
        providerDraft = { id: "", baseUrl: "", apiKey: "", models: "", auth: "apiKey" }
        renderSettingsPane("providers")
        pane.querySelector<HTMLInputElement>("#p-url")?.focus()
      }
    }

    for (const btn of pane.querySelectorAll<HTMLButtonElement>("[data-p-auth]")) {
      btn.onclick = () => {
        providerDraft.auth = btn.dataset.pAuth === "oauth" ? "oauth" : "apiKey"
        renderSettingsPane("providers", true)
      }
    }
    const cancelBtn = document.getElementById("p-cancel-edit")
    if (cancelBtn) {
      cancelBtn.onclick = () => {
        editingProviderId = null
        providerIdAutoDerived = true
        providerFormOpen = false
        providerDraft = { id: "", baseUrl: "", apiKey: "", models: "", auth: "apiKey" }
        renderSettingsPane("providers", true)
      }
    }
    for (const btn of pane.querySelectorAll<HTMLButtonElement>("[data-edit-prov]")) {
      btn.onclick = () => {
        const pid = btn.dataset.editProv ?? ""
        const found = providers.find((x) => x.id === pid)
        if (!found) return
        editingProviderId = found.id
        providerFormOpen = true
        providerIdAutoDerived = false
        providerDraft = {
          id: found.id,
          baseUrl: found.baseUrl,
          apiKey: "",
          models: found.models.join(", "),
          auth: found.auth === "oauth" ? "oauth" : "apiKey",
        }
        renderSettingsPane("providers", true)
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
        const rmKey = `rm-prov:${pid}`
        if (confirmActionKey !== rmKey) {
          confirmActionKey = rmKey
          renderSettingsPane("providers", true)
          return
        }
        confirmActionKey = null
        try {
          const curModel = state.live?.model ?? ""
          const removedEntry = providers.find((x) => x.id === pid)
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
            editingProviderId = null
            providerIdAutoDerived = true
            providerFormOpen = false
            providerDraft = { id: "", baseUrl: "", apiKey: "", models: "", auth: "apiKey" }
          }
          if (activeOwnedByRemoved) {
            showToast(
              isEn
                ? `Provider ${pid} removed — please select another active model`
                : `Provider ${pid} dihapus — silakan pilih model aktif lain`,
              4_000,
            )
          }
          await openSettings("providers")
        } catch (e) {
          toastError(e, tr("Gagal menghapus provider", "Failed to remove provider"))
        }
      }
    }
    const saveProviderBtn = pane.querySelector<HTMLButtonElement>("#p-save")
    if (saveProviderBtn) saveProviderBtn.onclick = async () => {
      const baseUrl = providerDraft.baseUrl.trim()
      const id = providerDraft.id.trim() || extractProviderSiteName(baseUrl) || ""
      const apiKey = providerDraft.apiKey.trim()
      const models = providerDraft.models
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
      const keepExistingKey = Boolean(editingProviderId && editingProviderId === id && !apiKey)
      try {
        const res = await rpc.request.saveConfig({
          action: "provider.save",
          keepExistingKey,
          provider: {
            id,
            baseUrl,
            ...(apiKey ? { apiKey } : {}),
            models,
            auth: providerDraft.auth,
          },
        })
        if (!res.ok) {
          toastError(res.error, tr("Gagal menyimpan pengaturan provider", "Failed to save provider"))
          return
        }
        editingProviderId = null
        providerIdAutoDerived = true
        providerFormOpen = false
        providerDraft = { id: "", baseUrl: "", apiKey: "", models: "", auth: "apiKey" }
        const detectedNote =
          models.length === 0 && res.models && res.models.length > 0
            ? isEn
              ? ` (${res.models.length} models detected)`
              : ` (${res.models.length} model terdeteksi)`
            : ""
        showToast(
          `${tr("Provider tersimpan", "Provider saved")}: ${formatProviderDisplayName(id, baseUrl)}${detectedNote}`,
          2_200,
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
        toastError(e, tr("Gagal menyimpan pengaturan provider", "Failed to save provider"))
      }
    }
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
          const label = resolveSidebarSessionTitle({ sid: s.sid, title: s.title, preview: s.preview })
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
        .map((t) => {
          const uk = `undo:${t.ordinal}`
          const isConfirm = confirmActionKey === uk
          return (
            `<div class="list-item nested"><span class="hist-preview">#${t.ordinal} ${escapeHtml(t.prompt)}</span>` +
            `<button type="button" class="btn ${isConfirm ? "confirm" : ""}" style="flex-shrink:0;" data-undo-ord="${t.ordinal}">${biIcon("arrow-counterclockwise")}<span>${isConfirm ? (isEn ? "Confirm Undo?" : "Konfirmasi Undo?") : isEn ? "Undo here" : "Undo ke sini"}</span></button></div>`
          )
        })
        .join("") || `<span class="f-meta">${isEn ? "No saved turns yet" : "Belum ada turn tersimpan"}</span>`}</div></div>`

    $("s-new-sess").onclick = async () => {
      activeModal = null
      confirmActionKey = null
      renderModal()
      await startNewSession()
    }
    $("s-redo").onclick = () => void doRewind("redo")
    for (const btn of pane.querySelectorAll<HTMLButtonElement>("[data-open-sid]")) {
      btn.onclick = async () => {
        activeModal = null
        confirmActionKey = null
        renderModal()
        await openSessionFromSidebar(btn.dataset.openSid ?? "")
      }
    }
    for (const btn of pane.querySelectorAll<HTMLButtonElement>("[data-undo-ord]")) {
      btn.onclick = () => {
        const ord = Number(btn.dataset.undoOrd)
        const uk = `undo:${ord}`
        if (confirmActionKey !== uk) {
          confirmActionKey = uk
          renderSettingsPane("sessions", true)
          return
        }
        confirmActionKey = null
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
          ["Alt+1..3 / arrows / Home / End", "Switch category in Settings"],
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
          ["Alt+1..3 / panah / Home / End", "Pindah kategori Settings"],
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
    confirmActionKey = null
    confirmUnrestrictedMode = false
    pendingWorkspaceGrant = null
    elModalBackdrop.classList.add("hidden")
    elModalBackdrop.innerHTML = ""
    return
  }

  const isEn = state.lang === "en"
  elModalBackdrop.classList.remove("hidden")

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
    confirmActionKey = null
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
      if (expandedActivityDetails.get(clusterKey) === toolCallId) {
        expandedActivityDetails.delete(clusterKey)
      } else {
        expandedActivityDetails.set(clusterKey, toolCallId)
      }
      const turnId = Number(turnEl.dataset.turnId)
      const turn = state.turns.find((item) => item.turnId === turnId)
      if (turn) turn.revision++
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
    const undoKey = `undo:${ordinal}`
    if (confirmActionKey !== undoKey) {
      confirmActionKey = undoKey
      view.revision++
      renderTranscript(false)
      return
    }
    confirmActionKey = null
    void doRewind("undo", ordinal)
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
  const running = state.live?.runState.status === "RUNNING"
  const hasDraft = elComposer.value.trim().length > 0 || attachedFiles.length > 0
  if (running && !hasDraft && state.live?.sid) {
    void rpc.request
      .interruptRun({
        sid: state.live.sid,
        runId: state.live.runState.runId,
      })
      .catch((e) => toastError(e, tr("Gagal menghentikan proses", "Failed to stop run")))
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
  if (bg?.sid) void openSessionFromSidebar(bg.sid)
}

elSidebarToggle.onclick = () => toggleSidebar()
elTbNewSession.onclick = () => void startNewSession()
elTbDrag.ondblclick = () => {
  void invokeWindowAction("toggleMaximize")
}
elWinMin.onclick = () => void invokeWindowAction("minimize")
elWinMax.onclick = () => void invokeWindowAction("toggleMaximize")
elWinClose.onclick = () => void invokeWindowAction("close")
elSidebarBackdrop.onclick = () => {
  sidebarDrawerOpen = false
  syncSidebarLayout()
}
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
    confirmDeleteSessionSid = null
    void startNewSessionInProject(projectAddBtn.dataset.projectAdd)
    return
  }
  const actionBtn = tgt.closest<HTMLElement>("[data-sb-act][data-sb-action-sid]")
  if (actionBtn?.dataset.sbAct && actionBtn.dataset.sbActionSid) {
    e.stopPropagation()
    const sid = actionBtn.dataset.sbActionSid
    const action = actionBtn.dataset.sbAct as "pin" | "unpin" | "archive" | "unarchive" | "delete"
    if (action === "delete" && confirmDeleteSessionSid !== sid) {
      confirmDeleteSessionSid = sid
      lastSidebarSig = ""
      renderSidebarSessionsList()
      return
    }
    void runSessionManageAction(sid, action)
    return
  }
  const projectBtn = tgt.closest<HTMLElement>("[data-project-toggle]")
  if (projectBtn?.dataset.projectToggle) {
    e.stopPropagation()
    const key = projectBtn.dataset.projectToggle
    const collapsed = !collapsedSidebarProjects.has(key)
    if (collapsed) collapsedSidebarProjects.add(key)
    else collapsedSidebarProjects.delete(key)
    const group = projectBtn.closest<HTMLElement>(".sb-group")
    const sessions = group?.querySelector<HTMLElement>(".sb-project-sessions")
    if (sessions) sessions.hidden = collapsed
    projectBtn.setAttribute("aria-expanded", String(!collapsed))
    const chevron = projectBtn.querySelector<HTMLElement>(".sb-project-chevron")
    chevron?.classList.toggle("bi-chevron-right", collapsed)
    chevron?.classList.toggle("bi-chevron-down", !collapsed)
    const folderIcon = group?.querySelector<HTMLElement>(".sb-project-info > .bi-icon")
    folderIcon?.classList.toggle("bi-folder", collapsed)
    folderIcon?.classList.toggle("bi-folder2-open", !collapsed)
    const label = group?.querySelector<HTMLElement>(".sb-project-label")?.textContent?.trim() ?? ""
    const toggleLabel = collapsed
      ? (state.lang === "en" ? "Expand " : "Tampilkan ") + label
      : (state.lang === "en" ? "Collapse " : "Sembunyikan ") + label
    projectBtn.title = toggleLabel
    projectBtn.setAttribute("aria-label", toggleLabel)
    return
  }
  const archBtn = tgt.closest<HTMLElement>("[data-toggle-archived]")
  if (archBtn) {
    confirmDeleteSessionSid = null
    showArchivedSessions = !showArchivedSessions
    lastSidebarSig = ""
    renderSidebarSessionsList()
    return
  }
  const btn = tgt.closest<HTMLElement>("[data-sb-sid]")
  if (btn?.dataset.sbSid) {
    confirmDeleteSessionSid = null
    void openSessionFromSidebar(btn.dataset.sbSid)
  }
})
elSidebarSessions.addEventListener("scroll", () => {
  if (confirmDeleteSessionSid) clearDeleteConfirmation()
})
document.addEventListener("click", (e) => {
  if (confirmDeleteSessionSid) {
    const target = e.target as HTMLElement
    const actionGroup = target.closest<HTMLElement>("[data-sb-actions]")
    if (actionGroup?.dataset.sbActions !== confirmDeleteSessionSid) clearDeleteConfirmation()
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
    if (e.button !== 0 || isNarrowSidebarMode()) return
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
    if (isNarrowSidebarMode()) return
    const nextWidth = computeKeyboardSidebarWidth(e.key, sidebarWidth, window.innerWidth)
    if (nextWidth === undefined) return
    e.preventDefault()
    sidebarWidth = nextWidth
    saveSidebarWidth(nextWidth)
    applySidebarWidth(nextWidth)
    layoutResponsiveFooter()
  })

  elSidebarResizer.addEventListener("dblclick", () => {
    if (isNarrowSidebarMode()) return
    sidebarWidth = SIDEBAR_DEFAULT_WIDTH
    saveSidebarWidth(SIDEBAR_DEFAULT_WIDTH)
    applySidebarWidth(SIDEBAR_DEFAULT_WIDTH)
    if (!sidebarOpenDesktop) toggleSidebar(true)
    layoutResponsiveFooter()
  })
}

setupSidebarResizer()

elTranscript.addEventListener("scroll", updateScrollBottomBtn, { passive: true })
elScrollBottom.onclick = () => {
  elTranscript.scrollTo({ top: elTranscript.scrollHeight, behavior: "smooth" })
  elComposer.focus()
}

elModalBackdrop.addEventListener("click", (e) => {
  if (e.target === elModalBackdrop && activeModal) {
    activeModal = null
    confirmActionKey = null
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

elComposer.addEventListener("paste", (e) => {
  const items = e.clipboardData?.items
  if (items) {
    for (const item of items) {
      if (item.type.startsWith("image/")) {
        const blob = item.getAsFile()
        if (!blob) continue
        e.preventDefault()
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
              mimeType: item.type,
              base64,
              name: blob.name || "screenshot",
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
        return
      }
    }
  }

  const text = e.clipboardData?.getData("text/plain")
  if (!text) return
  const lineCount = text.split(/\r?\n/).length
  if (lineCount >= 2 || text.length >= 160) {
    e.preventDefault()
    const baseToken = `{paste text ${lineCount} line${lineCount === 1 ? "" : "s"}}`
    let token = baseToken
    let suffix = 2
    while (pasteBlocks.some((b) => b.token === token) || elComposer.value.includes(token)) {
      token = `{paste text ${lineCount} line${lineCount === 1 ? "" : "s"} #${suffix}}`
      suffix++
    }
    pasteBlocks.push({ token, raw: text })
    const start = elComposer.selectionStart ?? elComposer.value.length
    const end = elComposer.selectionEnd ?? elComposer.value.length
    elComposer.setRangeText(token, start, end, "end")
    autoResizeComposer()
    updateDropdown()
    renderSendStopBtn()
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
      elDropdown.classList.add("hidden")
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
  if (e.key === "Tab" && !e.shiftKey && elComposer.value === "") {
    e.preventDefault()
    void toggleWorkMode()
    return
  }
  if (e.key === "ArrowUp" && elComposer.selectionStart === 0 && promptHistory.length > 0) {
    e.preventDefault()
    if (historyCursor < 0) historyCursor = promptHistory.length - 1
    else if (historyCursor > 0) historyCursor--
    elComposer.value = promptHistory[historyCursor] ?? ""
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
      elComposer.value = ""
    }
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
    elTranscript.scrollTop -= elTranscript.clientHeight * 0.75
    return
  }
  if (e.key === "PageDown") {
    e.preventDefault()
    elTranscript.scrollTop += elTranscript.clientHeight * 0.75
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
    elTranscript.scrollTop = e.key === "Home" ? 0 : elTranscript.scrollHeight
  }
})

window.addEventListener("keydown", (e) => {
  const hasRuntimeDialog = state.pendingApprovals.length > 0 || state.pendingAsks.length > 0
  const focusContainer = hasRuntimeDialog
    ? elRuntimeBackdrop
    : activeModal
      ? elModalBackdrop
      : null

  if (focusContainer && e.key === "Tab") {
    const focusables = [
      ...focusContainer.querySelectorAll<HTMLElement>(
        "button:not([disabled]), input:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex='-1'])",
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

  if (state.pendingApprovals.length > 0) {
    const a = state.pendingApprovals[0]!
    if (e.key === "Enter") {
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
      confirmActionKey = null
      renderModal()
      elComposer.focus()
    } else {
      void openSettings("workspace")
    }
    return
  }
  if (activeModal?.kind === "settings") {
    const order = getSettingsTabs().map((t) => t.id)
    if (e.altKey && e.key >= "1" && e.key <= "3") {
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
    if (confirmDeleteSessionSid) {
      e.preventDefault()
      clearDeleteConfirmation()
      return
    }
    if (activeModal) {
      e.preventDefault()
      activeModal = null
      confirmActionKey = null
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
    if (isNarrowSidebarMode() && sidebarDrawerOpen) {
      e.preventDefault()
      sidebarDrawerOpen = false
      syncSidebarLayout()
      elComposer.focus()
      return
    }
    if (state.live?.runState.status === "RUNNING") {
      e.preventDefault()
      void rpc.request
        .interruptRun({
          sid: state.live.sid,
          runId: state.live.runState.runId,
        })
        .catch((err) => toastError(err, tr("Gagal menghentikan proses", "Failed to stop run")))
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

if (typeof ResizeObserver !== "undefined") {
  const ro = new ResizeObserver(() => scheduleFooterReflow())
  ro.observe(elFooter)
}
window.addEventListener("resize", () => {
  if (confirmDeleteSessionSid) clearDeleteConfirmation()
  const settingsNav = elModalBackdrop.querySelector<HTMLElement>(".side-nav")
  if (settingsNav) {
    settingsNav.setAttribute(
      "aria-orientation",
      window.matchMedia("(max-width: 680px)").matches ? "horizontal" : "vertical",
    )
  }
  syncSidebarLayout()
  autoResizeComposer()
  layoutResponsiveFooter()
  updateScrollBottomBtn()
})

async function boot(): Promise<void> {
  applySidebarWidth(sidebarWidth)
  syncSidebarLayout()
  void invokeWindowAction("state")
  switchingSessionDepth++
  try {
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
    renderModal()
    renderRuntimeDialogs()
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
    toastError(e, tr("Sesi gagal dimuat. Coba muat ulang aplikasi.", "Failed to load session. Try restarting."), 10_000)
  } finally {
    switchingSessionDepth--
  }
}

void boot()
