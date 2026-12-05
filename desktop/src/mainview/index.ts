// Controller Webview minimalis ala CLI dengan Settings terpusat, navigasi
// keyboard identik CLI (`Enter`, `Tab`, `Shift+Tab`, `↑/↓`, `Ctrl+R`, `Esc`,
// `PgUp/PgDn`, `Ctrl+,`), serta dukungan klik/scroll mouse penuh.

import { Electroview } from "electrobun/view"
import {
  formatCompactErrorDetail,
  formatDenyReason,
  formatFriendlyError,
  formatRetryBanner,
  formatToolFailureTag,
} from "../shared/errors.ts"
import type {
  DesktopApprovalDto,
  DesktopAskDto,
  DesktopRecentWorkspaceDto,
  DesktopSessionListDto,
  DesktopSessionStateDto,
  DesktopWorkMode,
  DesktopWorkspaceMetaDto,
  MinicodeDesktopRPC,
} from "../shared/rpc.ts"
import {
  renderDeviconImgHtml,
  resolveDeviconForPath,
  resolveDeviconForTool,
} from "./devicons.ts"
import {
  buildTurnDisplayBlocks,
  clampSidebarWidth,
  computeDraggedSidebarWidth,
  computeKeyboardSidebarWidth,
  countArchivedSessions,
  extractProviderSiteName,
  FOOTER_HIDE_ORDER,
  formatModelDisplay,
  formatProviderDisplayName,
  groupSidebarSessions,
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
  compactDesktopCategory,
  createInitialDesktopStore,
  dropOptimisticUserTurn,
  findTurnActivity,
  formatElapsed,
  hydrateFromSessionState,
  markDaemonDisconnectedInStore,
  pushOptimisticUserTurn,
  resetForReplay,
  setStreamPhase,
  summarizeToolGroup,
  type ActivityStatus,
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
let attachedImages: string[] = []
let promptHistory: string[] = []
let historyCursor = -1
let draftUndoStack: string[] = []
let lastEscAt = 0
let toastTimer: ReturnType<typeof setTimeout> | null = null
let outageTickTimer: ReturnType<typeof setInterval> | null = null
let runtimeTtlTimer: ReturnType<typeof setInterval> | null = null
let activeModal:
  | { kind: "settings"; tab: "workspace" | "models" | "sessions" | "status" | "help" }
  | { kind: "histSearch"; query: string; idx: number }
  | null = null
let cachedMeta: DesktopWorkspaceMetaDto | null = null
let cachedSessions: DesktopSessionListDto | null = null
let daemonActionPending = false
let workModeBeforeUnrestricted: DesktopWorkMode | null = null
let recentWorkspaces: DesktopRecentWorkspaceDto[] = []
let repoMenuOpen = false
let repoSwitching = false
let expectedSwitchSid: string | null = null
let switchingSessionDepth = 0
let lastBootHadNoProvider = false
let ddItems: Array<{ kind: "cmd" | "cmdArg" | "file"; label: string; desc: string; value: string }> = []
let ddIndex = 0
let turnTickTimer: ReturnType<typeof setInterval> | null = null
let modelFilterQuery = ""
let modelNavIdx = 0
let confirmActionKey: string | null = null
let editingProviderId: string | null = null
let providerIdAutoDerived = true
let providerDraft = {
  id: "",
  baseUrl: "",
  apiKey: "",
  models: "",
  auth: "apiKey" as "apiKey" | "oauth",
}
type ClusterPanelKind = "thinking" | "tools" | "subagent"
const expandedActs = new Set<string>()
const expandedClusterPanels = new Map<string, ClusterPanelKind>()
let liveRenderScheduled = false
let pendingLiveScroll = false
let footerReflowScheduled = false
let lastSendStopMode = ""
let lastSidebarSig = ""
let lastFooterSig = ""
const footerHtmlCache = new Map<string, string>()
let lastComposerVal = ""
let lastComposerWidth = -1

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T
const elLayout = $<HTMLElement>("layout")
const elSidebar = $<HTMLElement>("sidebar")
const elSidebarBackdrop = $<HTMLElement>("sidebar-backdrop")
const elSidebarHistory = $<HTMLElement>("sb-history")
const elSidebarHead = $<HTMLElement>("sb-head")
const elSidebarHeadLabel = $<HTMLElement>("sb-head-label")
const elSidebarHeadActions = $<HTMLElement>("sb-head-actions")
const elSidebarSearchToggle = $<HTMLButtonElement>("sb-search-toggle")
const elSidebarSearchWrap = $<HTMLElement>("sb-search-wrap")
const elSidebarSearchClose = $<HTMLButtonElement>("sb-search-close")
const elSidebarSessions = $<HTMLElement>("sb-sessions")
const elSidebarMenu = $<HTMLElement>("sb-menu")
const elRepoMenu = $<HTMLElement>("repo-menu")
const elSidebarSearch = $<HTMLInputElement>("sb-search")
const elSidebarWorkspace = $<HTMLButtonElement>("sb-workspace")
const elSidebarCwdLabel = $<HTMLElement>("sb-cwd-label")
const elSidebarCwdPath = $<HTMLElement>("sb-cwd-path")
const elSidebarToggle = $<HTMLButtonElement>("sb-toggle")
const elSidebarResizer = $<HTMLElement>("sb-resizer")
const elTbNewSession = $<HTMLButtonElement>("tb-new-session")
const elTbDrag = $<HTMLElement>("tb-drag")
const elWinMin = $<HTMLButtonElement>("win-min")
const elWinMax = $<HTMLButtonElement>("win-max")
const elWinClose = $<HTMLButtonElement>("win-close")
const elTranscript = $<HTMLElement>("transcript")
const elScrollBottom = $<HTMLButtonElement>("btn-scroll-bottom")
const elDropdown = $<HTMLElement>("dropdown")
const elOutageBanner = $<HTMLElement>("outage-banner")
const elToast = $<HTMLElement>("toast")
const elComposer = $<HTMLTextAreaElement>("composer")
const elAttachments = $<HTMLElement>("attachments")
const elFooter = $<HTMLElement>("footer")
const elModalBackdrop = $<HTMLElement>("modal-backdrop")
const elRuntimeBackdrop = $<HTMLElement>("runtime-backdrop")

const SIDEBAR_NARROW_BREAKPOINT = 780
const STORAGE_SIDEBAR_WIDTH = "minicode.desktop.sidebarWidth"
const STORAGE_SIDEBAR_OPEN = "minicode.desktop.sidebarOpen"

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
let wasNarrowMode = window.innerWidth < SIDEBAR_NARROW_BREAKPOINT
let sidebarSearchQuery = ""
let sidebarSearchOpen = false

function msIcon(name: string, extraCls = ""): string {
  const cls = extraCls ? `ms-icon ${extraCls}` : "ms-icon"
  return `<span class="${cls}" aria-hidden="true">${name}</span>`
}

function tr(idText: string, enText: string): string {
  return state.lang === "en" ? enText : idText
}

function syncStaticLangUi(): void {
  const isEn = state.lang === "en"
  document.documentElement.lang = isEn ? "en" : "id"
  elComposer.placeholder = isEn
    ? "Type a message, /command, or @file..."
    : "Ketik pesan, /command, atau @file..."
  const sbSearch = document.getElementById("sb-search") as HTMLInputElement | null
  if (sbSearch) {
    sbSearch.placeholder = isEn ? "Search sessions..." : "Cari riwayat sesi..."
  }
  const sbSearchToggle = document.getElementById("sb-search-toggle") as HTMLButtonElement | null
  if (sbSearchToggle) {
    sbSearchToggle.title = isEn ? "Search session history" : "Cari riwayat sesi"
    sbSearchToggle.setAttribute("aria-label", sbSearchToggle.title)
  }
  const sbSearchClose = document.getElementById("sb-search-close") as HTMLButtonElement | null
  if (sbSearchClose) {
    sbSearchClose.title = isEn ? "Close search (Esc)" : "Tutup pencarian (Esc)"
    sbSearchClose.setAttribute("aria-label", isEn ? "Close search" : "Tutup pencarian")
  }
  const newSessBtn = document.getElementById("sb-new-session") as HTMLButtonElement | null
  if (newSessBtn) {
    newSessBtn.title = isEn ? "Start new session (/new)" : "Mulai sesi baru (/new)"
    newSessBtn.setAttribute("aria-label", isEn ? "New session" : "Sesi baru")
  }
  const tbNewSess = document.getElementById("tb-new-session") as HTMLButtonElement | null
  if (tbNewSess) {
    tbNewSess.title = isEn ? "Start new session (/new)" : "Mulai sesi baru (/new)"
    tbNewSess.setAttribute("aria-label", isEn ? "New session" : "Sesi baru")
  }
  elSidebarSessions.setAttribute("aria-label", isEn ? "Session History" : "Riwayat Sesi")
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
      ? "Attach image (or Ctrl+V screenshot)"
      : "Lampirkan gambar (atau Ctrl+V screenshot)"
    attachBtn.setAttribute("aria-label", isEn ? "Attach image" : "Lampirkan gambar")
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
}

function getSlashCommands(): Array<{ cmd: string; desc: string; run: () => void }> {
  const isEn = state.lang === "en"
  return [
    {
      cmd: "/settings",
      desc: isEn ? "Open centralized Settings (Ctrl+,)" : "Buka menu Settings terpusat (Ctrl+,)",
      run: () => openSettings("workspace"),
    },
    {
      cmd: "/repo",
      desc: isEn
        ? "Switch or open repository folder (Ctrl+Shift+O)"
        : "Pindah atau pilih folder repositori (Ctrl+Shift+O)",
      run: () => openRepoSwitcherFromCommand(),
    },
    {
      cmd: "/model",
      desc: isEn ? "Select active model & provider" : "Pilih model & provider aktif",
      run: () => openSettings("models"),
    },
    {
      cmd: "/provider",
      desc: isEn ? "Manage providers & API keys" : "Kelola provider & API key",
      run: () => openSettings("models"),
    },
    {
      cmd: "/sessions",
      desc: isEn ? "Create new or resume session" : "Buat baru atau resume sesi",
      run: () => openSettings("sessions"),
    },
    {
      cmd: "/new",
      desc: isEn ? "Start a new session in this workspace" : "Mulai sesi baru di workspace ini",
      run: () => void startNewSession(),
    },
    {
      cmd: "/undo",
      desc: isEn ? "Rewind workspace & chat 1 turn" : "Rewind workspace & percakapan 1 turn",
      run: () => void doRewind("undo"),
    },
    {
      cmd: "/redo",
      desc: isEn ? "Restore rewind target" : "Pulihkan target rewind",
      run: () => void doRewind("redo"),
    },
    {
      cmd: "/status",
      desc: isEn ? "Context usage, cost, tasks & logs" : "Detail context, biaya, tasks & logs",
      run: () => openSettings("status"),
    },
    {
      cmd: "/logs",
      desc: isEn ? "View session diagnostic logs" : "Lihat log diagnostik sesi",
      run: () => openSettings("status"),
    },
    {
      cmd: "/mode",
      desc: isEn ? "Switch Discuss/Build & Auto/Ask" : "Ganti Discuss/Build & Auto/Ask",
      run: () => openSettings("workspace"),
    },
    {
      cmd: "/copy",
      desc: isEn ? "Copy last assistant response" : "Salin jawaban asisten terakhir",
      run: () => copyLastAssistant(),
    },
    {
      cmd: "/clear",
      desc: isEn ? "Clear local transcript view" : "Bersihkan tampilan transkrip lokal",
      run: () => clearTranscriptView(),
    },
    {
      cmd: "/help",
      desc: isEn ? "Keyboard shortcuts & navigation" : "Pintasan keyboard & navigasi",
      run: () => openSettings("help"),
    },
  ]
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
        resetForReplay(state, p.phase, p.sid)
        if (p.phase !== "replay") renderTranscript(true)
      },
      domainEvent: (p) => {
        const activeSid = state.pendingSid ?? state.live?.sid
        if (activeSid && p.sid !== activeSid) return
        const ev = p.event as { type?: string; toolCallId?: string } | undefined
        applyDomainEventToStore(state, p.seq, p.provenance, p.event)
        if (state.streamPhase !== "replay") {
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
    `<span class="inline-flex-row">${msIcon("sync_problem")}<span>${escapeHtml(main)}</span></span>` +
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

function renderSendStopBtn(): void {
  const btn = document.getElementById("btn-send-stop") as HTMLButtonElement | null
  if (!btn) return
  const running = state.live?.runState.status === "RUNNING"
  const hasDraft = elComposer.value.trim().length > 0 || attachedImages.length > 0
  const mode = running && !hasDraft ? "stop" : running && hasDraft ? "steer" : "send"
  if (mode === lastSendStopMode) return
  lastSendStopMode = mode
  if (mode === "stop") {
    btn.innerHTML = msIcon("stop")
    btn.title = tr("Hentikan run (Esc)", "Stop run (Esc)")
    btn.setAttribute("aria-label", tr("Hentikan run", "Stop run"))
    btn.classList.add("stop")
  } else if (mode === "steer") {
    btn.innerHTML = msIcon("subdirectory_arrow_right")
    btn.title = tr("Steer ke langkah berikutnya (Enter)", "Steer next step (Enter)")
    btn.setAttribute("aria-label", tr("Arahkan langkah berikutnya", "Steer next step"))
    btn.classList.remove("stop")
  } else {
    btn.innerHTML = msIcon("play_arrow")
    btn.title = tr("Kirim pesan (Enter)", "Send message (Enter)")
    btn.setAttribute("aria-label", tr("Kirim pesan", "Send message"))
    btn.classList.remove("stop")
  }
}

function permModeIcon(pm: string): string {
  switch (pm) {
    case "auto":
      return "verified_user"
    case "ask":
      return "pan_tool"
    case "readonly":
      return "visibility"
    case "plan":
      return "architecture"
    case "unrestricted":
      return "lock_open"
    default:
      return "shield"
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
  const timerHtml = `${msIcon(running ? "auto_awesome" : "schedule", running ? "footer-sparkle" : "")}<span>${formatTimerClock()}</span>`
  setCachedInnerHtml("f-timer", fTimer, timerHtml)
  fTimer.classList.toggle("active", running)

  const wm = state.live?.workMode ?? "DISCUSS"
  const fWm = $("f-workmode")
  setCachedInnerHtml("f-workmode", fWm, `${msIcon(wm === "BUILD" ? "build" : "chat_bubble")}<span>${wm === "BUILD" ? "Build" : "Discuss"}</span>`)
  fWm.classList.toggle("build", wm === "BUILD")

  const fModel = $("f-model")
  const rawModel = state.live?.model || ""
  const modelDisplay = formatModelDisplay(rawModel, cachedMeta?.providers)
  setCachedInnerHtml("f-model", fModel, `${msIcon("smart_toy")}<span class="f-btn-label">${escapeHtml(modelDisplay.displayText)}</span>`)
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
      `${msIcon("progress_activity", "spin")}<span id="f-bg-label">${escapeHtml(bgLabel)}</span>`,
    )
  } else {
    fBg.classList.add("hidden")
  }

  const ctx = state.live?.contextTokens ?? 0
  const win = state.live?.contextWindow ?? 0
  const pct = win > 0 ? Math.min(100, Math.round((ctx / win) * 100)) : 0
  const cost = state.live?.usage.cost
  const ctxText = cost != null ? `${pct}% · $${cost.toFixed(4)}` : `${pct}%`
  setCachedInnerHtml("f-context", $("f-context"), `${msIcon("donut_large")}<span>${escapeHtml(ctxText)}</span>`)

  const pm = state.live?.permissionMode ?? "auto"
  const pmLabel = `${pm.charAt(0).toUpperCase()}${pm.slice(1)}`
  setCachedInnerHtml("f-permmode", $("f-permmode"), `${msIcon(permModeIcon(pm))}<span>${escapeHtml(pmLabel)}</span>`)

  renderSendStopBtn()
  const footerSig = `${elFooter.clientWidth}|${running ? 1 : 0}|${wm}|${modelDisplay.displayText}|${bgRunningCount}|${ctxText}|${pmLabel}`
  if (footerSig !== lastFooterSig) {
    lastFooterSig = footerSig
    layoutResponsiveFooter()
  }
  renderSidebarMeta()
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
  const iconEl = elWinMax.querySelector(".ms-icon")
  if (iconEl) iconEl.textContent = maximized ? "filter_none" : "crop_square"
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
  return window.innerWidth < SIDEBAR_NARROW_BREAKPOINT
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
  const toggleIcon = elSidebarToggle.querySelector(".ms-icon")
  if (toggleIcon) toggleIcon.textContent = expanded ? "chevron_left" : "chevron_right"
  elTbNewSession.classList.toggle("hidden", expanded)
  if (!expanded) closeRepoMenu()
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

function renderSidebarMeta(): void {
  const isEn = state.lang === "en"
  const fullCwd = state.live?.cwd ?? state.daemon?.cwd ?? ""
  const { name, parentPath } = splitWorkspacePath(fullCwd)
  elSidebarCwdLabel.textContent = repoSwitching ? (isEn ? "Opening..." : "Membuka...") : name
  elSidebarCwdPath.textContent = repoSwitching ? fullCwd : parentPath
  elSidebarWorkspace.title = fullCwd
    ? isEn
      ? `Repository: ${fullCwd} (click or Ctrl+Shift+O to switch)`
      : `Repositori: ${fullCwd} (klik atau Ctrl+Shift+O untuk pindah)`
    : isEn
      ? "Switch repository"
      : "Pindah repositori"
  elSidebarWorkspace.disabled = repoSwitching
}

function closeRepoMenu(): void {
  if (!repoMenuOpen) return
  repoMenuOpen = false
  elRepoMenu.classList.add("hidden")
  elRepoMenu.innerHTML = ""
  elSidebarWorkspace.setAttribute("aria-expanded", "false")
}

function renderRepoMenu(): void {
  closeSessionMenu()
  const isEn = state.lang === "en"
  const activeCwd = state.live?.cwd ?? state.daemon?.cwd ?? ""
  // Tampilkan hanya repositori lain agar tidak menduplikasi repo aktif yang sudah terlihat di tombol atas.
  const others = recentWorkspaces.filter((w) => !sameWorkspaceCwd(w.cwd, activeCwd))

  const rowsHtml = others
    .map(
      (w) =>
        `<div class="repo-menu-row">` +
        `<button type="button" class="repo-menu-item" role="menuitem" data-repo-cwd="${escapeHtml(w.cwd)}" title="${escapeHtml(w.cwd)}">` +
        `${msIcon("folder")}` +
        `<span class="repo-menu-info">` +
        `<span class="repo-menu-name">${escapeHtml(w.name)}</span>` +
        `${w.parentPath ? `<span class="repo-menu-path">${escapeHtml(w.parentPath)}</span>` : ""}` +
        `</span>` +
        `</button>` +
        `<button type="button" class="repo-menu-rm" data-repo-rm="${escapeHtml(w.cwd)}" title="${isEn ? "Remove from recent" : "Hapus dari daftar"}" aria-label="${isEn ? "Remove from recent" : "Hapus dari daftar"}">${msIcon("close")}</button>` +
        `</div>`,
    )
    .join("")

  elRepoMenu.innerHTML =
    rowsHtml +
    `${others.length > 0 ? `<div class="repo-menu-sep" aria-hidden="true"></div>` : ""}` +
    `<button type="button" class="repo-menu-item" role="menuitem" data-repo-browse="1">` +
    `${msIcon("create_new_folder")}` +
    `<span class="repo-menu-info"><span class="repo-menu-name">${isEn ? "Open Other Folder…" : "Buka Folder Lain…"}</span></span>` +
    `</button>`

  repoMenuOpen = true
  elRepoMenu.classList.remove("hidden")
  elSidebarWorkspace.setAttribute("aria-expanded", "true")
}

function toggleRepoMenu(): void {
  if (repoMenuOpen) {
    closeRepoMenu()
    return
  }
  openRepoSwitcherFromCommand()
}

function openRepoSwitcherFromCommand(): void {
  if (elSidebar.classList.contains("collapsed")) {
    toggleSidebar(true)
  }
  renderRepoMenu()
}

async function switchWorkspaceCwd(targetCwd: string): Promise<void> {
  closeRepoMenu()
  const curCwd = state.live?.cwd ?? state.daemon?.cwd
  if (sameWorkspaceCwd(targetCwd, curCwd)) return
  repoSwitching = true
  const prevMeta = cachedMeta
  const prevSessions = cachedSessions
  cachedMeta = null
  cachedSessions = null
  renderSidebarMeta()
  switchingSessionDepth++
  try {
    const dto = await rpc.request.openWorkspace({ cwd: targetCwd })
    applySessionSnapshot(dto)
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
    showToast(`${tr("Repositori aktif", "Active repository")}: ${splitWorkspacePath(dto.live.cwd).name}`)
    elComposer.focus()
  } catch (e) {
    cachedMeta = prevMeta
    cachedSessions = prevSessions
    toastError(e, tr("Gagal membuka repositori", "Failed to open repository"))
  } finally {
    switchingSessionDepth--
    repoSwitching = false
    renderSidebarMeta()
  }
}

function formatSidebarTime(ts: number): string {
  try {
    return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
  } catch {
    return ""
  }
}

let bgSessionPollTimer: ReturnType<typeof setInterval> | null = null
let showArchivedSessions = false
let openSessionMenuSid: string | null = null
let confirmDeleteSessionSid: string | null = null

function closeSessionMenu(): void {
  if (!openSessionMenuSid && !confirmDeleteSessionSid) return
  openSessionMenuSid = null
  confirmDeleteSessionSid = null
  elSidebarMenu.classList.add("hidden")
  elSidebarMenu.innerHTML = ""
  lastSidebarSig = ""
  renderSidebarSessionsList()
}

function getSidebarSessionMeta(sid: string): { pinned: boolean; archived: boolean } {
  const found = cachedSessions?.stored.find((s) => s.sid === sid)
  return {
    pinned: Boolean(found?.pinned),
    archived: Boolean(found?.archived),
  }
}

function renderSessionContextMenu(anchor?: HTMLElement | null): void {
  const sid = openSessionMenuSid
  if (!sid) {
    elSidebarMenu.classList.add("hidden")
    elSidebarMenu.innerHTML = ""
    return
  }
  const { pinned, archived } = getSidebarSessionMeta(sid)
  const isEn = state.lang === "en"
  const isConfirmDel = confirmDeleteSessionSid === sid
  elSidebarMenu.innerHTML =
    `<button type="button" class="sb-menu-item" role="menuitem" data-sb-act="${pinned ? "unpin" : "pin"}">` +
    `${msIcon("keep")}<span>${pinned ? (isEn ? "Unpin" : "Lepas sematan") : isEn ? "Pin" : "Sematkan"}</span>` +
    `</button>` +
    `<button type="button" class="sb-menu-item" role="menuitem" data-sb-act="${archived ? "unarchive" : "archive"}">` +
    `${msIcon(archived ? "unarchive" : "archive")}<span>${archived ? (isEn ? "Unarchive" : "Pulihkan") : isEn ? "Archive" : "Arsipkan"}</span>` +
    `</button>` +
    `<button type="button" class="sb-menu-item danger${isConfirmDel ? " confirm" : ""}" role="menuitem" data-sb-act="delete">` +
    `${msIcon("delete")}<span>${isConfirmDel ? (isEn ? "Confirm Delete?" : "Konfirmasi Hapus?") : isEn ? "Delete" : "Hapus"}</span>` +
    `</button>`
  elSidebarMenu.classList.remove("hidden")

  if (anchor) {
    const aRect = anchor.getBoundingClientRect()
    const mRect = elSidebarMenu.getBoundingClientRect()
    const left = Math.max(8, Math.min(window.innerWidth - mRect.width - 8, aRect.right - mRect.width))
    const preferTop = aRect.bottom + 4 + mRect.height <= window.innerHeight - 8 ? aRect.bottom + 4 : aRect.top - mRect.height - 4
    const top = Math.max(8, Math.min(window.innerHeight - mRect.height - 8, preferTop))
    elSidebarMenu.style.left = `${Math.round(left)}px`
    elSidebarMenu.style.top = `${Math.round(top)}px`
  }
}

async function runSessionManageAction(
  sid: string,
  action: "pin" | "unpin" | "archive" | "unarchive" | "delete",
): Promise<void> {
  closeSessionMenu()
  switchingSessionDepth++
  try {
    const res = await rpc.request.manageSession({ sid, action })
    if (!res.ok) {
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
  const isCurRunning = state.live?.runState.status === "RUNNING"
  const isEn = state.lang === "en"
  const hostedBySid = new Map<string, DesktopSessionListDto["hosted"][number]>()
  for (const h of cachedSessions?.hosted ?? []) {
    if (h.hosted) hostedBySid.set(h.sid, h)
  }

  let hasOtherRunning = false
  const bySid = new Map<string, SidebarSessionInput>()

  for (const s of cachedSessions?.stored ?? []) {
    const h = hostedBySid.get(s.sid)
    const isCur = s.sid === curSid
    const running = isCur ? isCurRunning : Boolean(h && h.runStatus === "RUNNING")
    if (running && !isCur) hasOtherRunning = true
    bySid.set(s.sid, {
      sid: s.sid,
      updatedAt: s.updatedAt,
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
    const running = h.sid === curSid ? isCurRunning : h.runStatus === "RUNNING"
    if (running && h.sid !== curSid) hasOtherRunning = true
    bySid.set(h.sid, {
      sid: h.sid,
      updatedAt: Date.now(),
      ...(h.sid === curSid && state.live?.title ? { title: state.live.title } : {}),
      running,
    })
  }

  if (curSid) {
    const existing = bySid.get(curSid)
    const livePreview = state.turns[0]?.userPrompt ?? state.durableTurns[0]?.prompt
    const lastTurnTs = state.turns[state.turns.length - 1]?.startedAt
    if (existing) {
      if (!existing.title && state.live?.title) existing.title = state.live.title
      if (!existing.preview && livePreview) existing.preview = livePreview
      existing.running = isCurRunning
      if (lastTurnTs && lastTurnTs > existing.updatedAt) existing.updatedAt = lastTurnTs
    } else {
      bySid.set(curSid, {
        sid: curSid,
        updatedAt: lastTurnTs ?? Date.now(),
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
  })
  const nextSig = groups
    .map(
      (g) =>
        `${g.label}:${g.items
          .map(
            (s) =>
              `${s.sid}|${s.sid === curSid ? 1 : 0}|${s.sid === openSessionMenuSid ? 1 : 0}|${s.running ? 1 : 0}|${s.pinned ? 1 : 0}|${s.archived ? 1 : 0}|${s.turnCount ?? 0}|${s.updatedAt}|${s.title ?? ""}|${s.preview ?? ""}`,
          )
          .join(",")}`,
    )
    .join(";")
  const fullSig = `${state.lang}:${hasSearch ? "q" : showArchivedSessions ? "A" : "a"}:${sidebarSearchOpen ? "s" : "h"}:${archivedCount}:${nextSig}`
  elSidebarHeadLabel.textContent = groups[0]?.label ?? tr("Riwayat Sesi", "Session History")
  if (fullSig === lastSidebarSig) return
  lastSidebarSig = fullSig

  if (groups.length === 0 && archivedCount === 0) {
    elSidebarSessions.innerHTML = `<div class="sb-empty">${
      hasSearch
        ? tr("Tidak ada sesi cocok", "No matching sessions")
        : tr("Belum ada riwayat sesi", "No session history yet")
    }</div>`
    return
  }

  const groupsHtml = groups
    .map((g, idx) => {
      const rows = g.items
        .map((s) => {
          const active = s.sid === curSid
          const menuOpen = s.sid === openSessionMenuSid
          const title = resolveSidebarSessionTitle({
            sid: s.sid,
            title: s.title,
            preview: s.preview,
            fallbackPrompt: active ? liveFallback : undefined,
            lang: state.lang,
          })
          const metaParts: string[] = []
          if (s.turnCount) metaParts.push(escapeHtml(`${s.turnCount} turn`))
          const timeText = formatSidebarTime(s.updatedAt)
          if (timeText) metaParts.push(escapeHtml(timeText))
          const iconHtml = s.pinned ? msIcon("keep", "sb-sess-pin") : ""
          const moreIconHtml = msIcon("more_vert", "sb-sess-more-icon")
          const runningDotHtml = s.running
            ? `<span class="sb-sess-running-dot" title="${isEn ? "Turn running" : "Turn sedang berjalan"}" aria-label="${isEn ? "Turn running" : "Turn sedang berjalan"}"></span>`
            : ""
          const itemClasses = [
            "sb-sess-item",
            active ? "active" : "",
            s.running ? "running" : "",
            s.archived ? "archived" : "",
            menuOpen ? "menu-open" : "",
          ]
            .filter(Boolean)
            .join(" ")
          return (
            `<div class="${itemClasses}" role="listitem">` +
            `<button type="button" class="sb-sess-open" data-sb-sid="${escapeHtml(s.sid)}" title="${escapeHtml(title)}">` +
            `<div class="sb-sess-row">` +
            iconHtml +
            `<span class="sb-sess-title">${escapeHtml(title)}</span>` +
            runningDotHtml +
            `</div>` +
            `${metaParts.length ? `<div class="sb-sess-meta">${metaParts.join(' <span class="sb-sess-sep">·</span> ')}</div>` : ""}` +
            `</button>` +
            `<button type="button" class="sb-sess-more" data-sb-menu="${escapeHtml(s.sid)}" aria-label="${isEn ? "Session options" : "Menu sesi"}" aria-haspopup="menu" aria-expanded="${menuOpen ? "true" : "false"}" title="${isEn ? "Pin, archive, or delete" : "Sematkan, arsip, atau hapus"}">${moreIconHtml}</button>` +
            `</div>`
          )
        })
        .join("")
      // Saat search tertutup, label grup teratas tampil sejajar tombol + dan search di #sb-head.
      const omitTopTitle = !sidebarSearchOpen && idx === 0
      return `<div class="sb-group">${omitTopTitle ? "" : `<div class="sb-group-title">${escapeHtml(g.label)}</div>`}${rows}</div>`
    })
    .join("")

  const archiveToggleHtml =
    !hasSearch && archivedCount > 0
      ? `<button type="button" class="sb-archive-toggle" data-toggle-archived="1">` +
        `${msIcon(showArchivedSessions ? "keyboard_arrow_down" : "chevron_right")}` +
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
  if (prevSid && prevSid !== dto.live.sid) {
    expandedActs.clear()
    expandedClusterPanels.clear()
  }
  lastBootHadNoProvider = Boolean(dto.noProvider)
  hydrateFromSessionState(state, dto)
  syncStaticLangUi()
  if (dto.meta) cachedMeta = dto.meta
  if (dto.sessions) cachedSessions = dto.sessions
  if (dto.recentWorkspaces) recentWorkspaces = dto.recentWorkspaces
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
  closeRepoMenu()
  repoSwitching = true
  const prevMeta = cachedMeta
  const prevSessions = cachedSessions
  cachedMeta = null
  cachedSessions = null
  renderSidebarMeta()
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
    showToast(`${tr("Repositori aktif", "Active repository")}: ${splitWorkspacePath(res.state.live.cwd).name}`)
  } catch (e) {
    cachedMeta = prevMeta
    cachedSessions = prevSessions
    toastError(e, tr("Gagal membuka folder workspace", "Failed to open workspace folder"))
  } finally {
    switchingSessionDepth--
    repoSwitching = false
    renderSidebarMeta()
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
  if (attachedImages.length === 0) {
    elAttachments.classList.add("hidden")
    elAttachments.innerHTML = ""
    return
  }
  elAttachments.classList.remove("hidden")
  elAttachments.innerHTML = attachedImages
    .map((p, idx) => {
      const name = p.split(/[\\/]/).pop() ?? p
      return `<span class="attach-chip">${msIcon("image")}<span>${escapeHtml(name)}</span><button type="button" class="attach-rm" data-rm-img="${idx}" title="Hapus lampiran">${msIcon("close")}</button></span>`
    })
    .join("")
}

function toolStatusGlyph(status: ActivityStatus | "warn"): {
  icon: string
  cls: string
  spin?: boolean
} {
  if (status === "completed") return { icon: "check", cls: "ok" }
  if (status === "failed" || status === "denied") return { icon: "close", cls: "err" }
  if (status === "running") return { icon: "progress_activity", cls: "run", spin: true }
  return { icon: "priority_high", cls: "warn" }
}

function activityDisplayLabel(a: DesktopActivityItem): string {
  return a.intent || (a.label ? `${a.label}: ` : "") + (a.target ? `${a.name} ${a.target}` : a.name)
}

function activityDetailText(a: DesktopActivityItem): string {
  const parts: string[] = []
  if (a.target) parts.push(`target: ${a.target}`)
  if (a.label) parts.push(`agent: ${a.label}`)
  if (a.progressMessage) parts.push(`progress: ${a.progressMessage}`)
  if (a.summary) parts.push(`summary: ${a.summary}`)
  if (a.receiptPaths.length > 0) parts.push(`files: ${a.receiptPaths.join(", ")}`)
  if (a.childCount > 0) parts.push(`child tools: ${a.childCount}`)
  if (a.errorMessage) {
    parts.push(`${tr("alasan", "reason")}: ${formatCompactErrorDetail(a.errorMessage, state.lang)}`)
  }
  return parts.join("\n")
}

function activityStatusSuffix(a: DesktopActivityItem): string {
  const isEn = state.lang === "en"
  if (a.status === "running") {
    return ` … running (<span data-running-timer="${a.tsStart}">${formatElapsed(Date.now() - a.tsStart)}</span>)`
  }
  if (a.status === "failed") {
    const tag = formatToolFailureTag(a.errorMessage, a.denyReason, state.lang)
    return tag
      ? ` ${isEn ? "failed" : "mengalami kegagalan"} (${escapeHtml(tag)})`
      : ` ${isEn ? "failed" : "mengalami kegagalan"}`
  }
  if (a.status === "denied") {
    return ` ${isEn ? "denied" : "ditolak"} (${escapeHtml(formatDenyReason(a.denyReason, state.lang))})`
  }
  return ""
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
        msIcon(isOpen ? "keyboard_arrow_down" : "chevron_right", "act-chip-chev") +
        `<span class="act-chip-text">thinking</span>` +
        `</button>`,
    )
  }

  if (hasTools) {
    if (cluster.rootTools.length === 1) {
      const only = cluster.rootTools[0]!
      const detailText = activityDetailText(only)
      const clickable = Boolean(detailText)
      const cat = compactDesktopCategory(only.name)
      const label = activityDisplayLabel(only)
      const suffix = only.status === "failed" || only.status === "denied" ? activityStatusSuffix(only) : ""
      const isOpen = clickable && openTab === "tools"
      const statusIcon = ""
      chips.push(
        `<button type="button" class="act-chip act-chip-tools${isOpen ? " open" : ""}"${clickable ? ` data-toggle-cluster="${escapeHtml(clusterKey)}" data-cluster-tab="tools" aria-expanded="${isOpen ? "true" : "false"}"` : " disabled"}>` +
          (clickable ? msIcon(isOpen ? "keyboard_arrow_down" : "chevron_right", "act-chip-chev") : "") +
          statusIcon +
          `<span class="act-chip-text"><span class="tool-recap-part"><span class="tool-recap-num">1</span> <span class="tool-recap-cat">${cat}</span></span><span class="tool-recap-sep"> · </span><span class="tool-recap-single-label">${escapeHtml(label)}${suffix}</span></span>` +
          `</button>`,
      )
    } else {
      const summary = summarizeToolGroup(cluster.rootTools)
      const glyph = toolStatusGlyph(summary.status)
      const statusIcon = msIcon(glyph.icon, `act-chip-status ${glyph.cls}${glyph.spin ? " spin" : ""}`)
      const catHtml = summary.categoryParts
        .map(
          (p) =>
            `<span class="tool-recap-part"><span class="tool-recap-num">${p.count}</span> <span class="tool-recap-cat">${p.category}</span></span>`,
        )
        .join('<span class="tool-recap-sep"> · </span>')
      const failTotal = summary.failedCount + summary.deniedCount
      const failHtml =
        failTotal > 0 ? `<span class="tool-recap-fail"> · ${failTotal} ${isEn ? "failed" : "gagal"}</span>` : ""
      const runHtml =
        summary.runningCount > 0
          ? `<span class="tool-recap-run"> · ${summary.runningCount} ${isEn ? "running" : "berjalan"}</span>`
          : ""
      const isOpen = openTab === "tools"
      chips.push(
        `<button type="button" class="act-chip act-chip-tools${isOpen ? " open" : ""}" data-toggle-cluster="${escapeHtml(clusterKey)}" data-cluster-tab="tools" aria-expanded="${isOpen ? "true" : "false"}">` +
          msIcon(isOpen ? "keyboard_arrow_down" : "chevron_right", "act-chip-chev") +
          statusIcon +
          `<span class="act-chip-text">${catHtml}${failHtml}${runHtml}</span>` +
          `</button>`,
      )
    }
  }

  if (hasSubagent) {
    const subCount = Math.max(cluster.subagents.length, cluster.childTools.length > 0 ? 1 : 0)
    const childCount = cluster.childTools.length
    const subRunning =
      cluster.subagents.some((a) => a.status === "running") || cluster.childTools.some((a) => a.status === "running")
    const subFailed =
      cluster.subagents.some((a) => a.status === "failed" || a.status === "denied") ||
      cluster.childTools.some((a) => a.status === "failed" || a.status === "denied")
    const subStatus = subRunning ? toolStatusGlyph("running") : subFailed ? toolStatusGlyph("failed") : null
    const subIconHtml = subRunning
      ? msIcon("auto_awesome", "act-chip-status subagent-sparkle")
      : subStatus
        ? msIcon(subStatus.icon, `act-chip-status ${subStatus.cls}${subStatus.spin ? " spin" : ""}`)
        : ""
    const subLabel =
      childCount > 0 ? `${subCount} subagent · ${childCount} child tool` : `${subCount} subagent`
    const isOpen = openTab === "subagent"
    chips.push(
      `<button type="button" class="act-chip act-chip-sub${isOpen ? " open" : ""}" data-toggle-cluster="${escapeHtml(clusterKey)}" data-cluster-tab="subagent" aria-expanded="${isOpen ? "true" : "false"}">` +
        msIcon(isOpen ? "keyboard_arrow_down" : "chevron_right", "act-chip-chev") +
        subIconHtml +
        `<span class="act-chip-text">${escapeHtml(subLabel)}</span>` +
        `</button>`,
    )
  }

  let durHtml = ""
  const timedItems = [...cluster.rootTools, ...cluster.subagents]
  if (timedItems.length > 0) {
    const clusterTiming = summarizeToolGroup(timedItems)
    if (clusterTiming.runningCount > 0 && clusterTiming.earliestRunningStart) {
      durHtml = `<span class="act-strip-dur" data-seg-timer="${clusterTiming.earliestRunningStart}">${formatElapsed(Date.now() - clusterTiming.earliestRunningStart)}</span>`
    } else if (clusterTiming.durationMs !== undefined && clusterTiming.durationMs > 0) {
      durHtml = `<span class="act-strip-dur">${formatElapsed(clusterTiming.durationMs)}</span>`
    }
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
      panelHtml =
        cluster.rootTools.length === 1
          ? `<div class="turn-expand-panel" data-expand-scroll="${escapeHtml(expandKey)}">` +
            `<div class="turn-expand-detail">${escapeHtml(activityDetailText(cluster.rootTools[0]!))}</div>` +
            `</div>`
          : `<div class="turn-expand-panel" data-expand-scroll="${escapeHtml(expandKey)}">` +
            `<div class="turn-expand-list">${cluster.rootTools.map(renderActivityHtml).join("")}</div>` +
            `</div>`
    } else {
      const subItems = cluster.childTools.length > 0 ? cluster.childTools : cluster.subagents
      panelHtml =
        `<div class="turn-expand-panel" data-expand-scroll="${escapeHtml(expandKey)}">` +
        `<div class="turn-expand-list">${subItems.map(renderActivityHtml).join("")}</div>` +
        `</div>`
    }
  }

  return (
    `<div class="turn-act-block">` +
    `<div class="turn-act-strip">${chips.join("")}${durHtml}</div>` +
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

function renderActivityHtml(a: DesktopActivityItem): string {
  const label = activityDisplayLabel(a)
  const suffix = activityStatusSuffix(a)
  const isOpen = expandedActs.has(a.toolCallId)
  const detailText = activityDetailText(a)
  const dur = a.durationMs !== undefined ? ` <span class="act-timer">${formatElapsed(a.durationMs)}</span>` : ""
  const glyph = toolStatusGlyph(a.status)
  const statusIcon = msIcon(glyph.icon, `act-chev ${glyph.cls}${glyph.spin ? " spin" : ""}`)
  const dev = resolveDeviconForTool(a.name, a.target)
  const devBadge = dev ? renderDeviconImgHtml(dev, 13, "act-dev") : ""
  return (
    `<div class="act-row" data-act-id="${escapeHtml(a.toolCallId)}" data-act-open="${isOpen ? "1" : "0"}">` +
    `<div class="act-main" data-toggle-act="${escapeHtml(a.toolCallId)}">` +
    statusIcon +
    devBadge +
    `<span>${escapeHtml(label)}${suffix}${dur}</span>` +
    `</div>` +
    `${isOpen && detailText ? `<div class="act-detail">${escapeHtml(detailText)}</div>` : ""}` +
    `</div>`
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
    `<div class="user-line"><span class="user-text">${escapeHtml(turn.userPrompt)}${prov}</span></div>` +
    `<div class="user-prompt-actions">` +
    `<button type="button" class="user-prompt-action" data-copy-prompt="${turn.turnId}" title="${isEn ? "Copy prompt" : "Salin prompt"}" aria-label="${isEn ? "Copy prompt" : "Salin prompt"}">${msIcon("content_copy")}</button>` +
    `<button type="button" class="user-prompt-action" data-reuse-prompt="${turn.turnId}" title="${isEn ? "Put prompt back in composer" : "Masukkan lagi ke kolom chat"}" aria-label="${isEn ? "Put prompt back in composer" : "Masukkan lagi ke kolom chat"}">${msIcon("edit")}</button>` +
    `${isRewindable ? `<button type="button" class="user-prompt-action ${undoConfirm ? "confirm" : ""}" data-undo-prompt="${turnOrdinal}" title="${undoConfirm ? (isEn ? "Confirm undo" : "Konfirmasi undo") : (isEn ? "Undo from this prompt" : "Undo mulai dari prompt ini")}" aria-label="${undoConfirm ? (isEn ? "Confirm undo" : "Konfirmasi undo") : (isEn ? "Undo from this prompt" : "Undo mulai dari prompt ini")}">${msIcon(undoConfirm ? "done" : "undo")}${undoConfirm ? `<span>${isEn ? "Confirm?" : "Yakin?"}</span>` : ""}</button>` : ""}` +
    `</div></div>`

  // Render blok tampilan kronologis: rangkaian non-narasi tanpa jeda teks dijadikan 1 baris sejajar.
  const blocks = buildTurnDisplayBlocks(turn)
  const lastIdx = blocks.length - 1
  const segmentsHtml = blocks
    .map((b, idx) =>
      b.kind === "cluster"
        ? buildActivityClusterHtml(turn, b.cluster)
        : renderTextSegmentHtml(b.seg, turn.status === "running" && idx === lastIdx),
    )
    .join("")

  const errHtml = turn.errorText
    ? `<div class="turn-error">${msIcon("close")}<span>${escapeHtml(turn.errorText)}</span></div>`
    : ""
  const hasCopyable = turn.status !== "running" && turn.assistantText.trim().length > 0
  const clusterCount = blocks.filter((b) => b.kind === "cluster").length
  let footerMetaText = ""
  if (clusterCount === 1 && (turn.activities.length > 0 || turn.childActivities.length > 0) && turn.status !== "running") {
    const doneLabel =
      turn.status === "failed"
        ? isEn
          ? "Failed"
          : "Gagal"
        : turn.status === "cancelled" || turn.status === "interrupted"
          ? isEn
            ? "Stopped"
            : "Dihentikan"
          : isEn
            ? "Completed"
            : "Selesai"
    const durText =
      turn.durationMs !== undefined && turn.durationMs > 0 ? formatElapsed(turn.durationMs) : ""
    footerMetaText = durText ? `${doneLabel} · ${durText}` : doneLabel
  } else if (turn.recapText) {
    footerMetaText = turn.recapText
  }

  const footerHtml =
    footerMetaText || hasCopyable
      ? `<div class="turn-footer">` +
        `${footerMetaText ? `<span class="turn-recap">${escapeHtml(footerMetaText)}</span>` : ""}` +
        `${hasCopyable ? `<button type="button" class="turn-copy-btn" data-copy-turn="${turn.turnId}" title="${isEn ? "Copy full response for this turn" : "Salin seluruh jawaban turn ini"}">${msIcon("content_copy")}<span>copy</span></button>` : ""}` +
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

const WELCOME_STACK: Array<{ key: string; label: string; monoLight?: boolean }> = [
  { key: "typescript", label: "TypeScript" },
  { key: "bun", label: "Bun" },
  { key: "react", label: "React" },
  { key: "python", label: "Python" },
  { key: "rust", label: "Rust", monoLight: true },
  { key: "go", label: "Go" },
  { key: "docker", label: "Docker" },
  { key: "git", label: "Git" },
]

function buildWelcomeHtml(): string {
  const isEn = state.lang === "en"
  const stackIcons = WELCOME_STACK.map(
    (s) =>
      `<span class="welcome-tech" title="${s.label}">${renderDeviconImgHtml({ key: s.key, monoLight: s.monoLight }, 16)}</span>`,
  ).join("")
  return (
    `<section class="welcome-empty" aria-label="MiniCode Desktop">` +
    `<div class="welcome-head">` +
    `<img class="welcome-logo" src="./icons/app-icon.svg" width="38" height="38" alt="MiniCode" />` +
    `<div><div class="welcome-title">minicode</div>` +
    `<div class="welcome-sub">${isEn ? "Local coding assistant in your workspace" : "Asisten koding lokal di workspace Anda"}</div></div>` +
    `</div>` +
    `<div class="welcome-stack">${stackIcons}</div>` +
    `<div class="welcome-actions">` +
    `<button type="button" class="btn" data-quick-cmd="settings">${msIcon("settings")}<span>Settings</span></button>` +
    `<button type="button" class="btn" data-quick-cmd="models">${msIcon("smart_toy")}<span>${isEn ? "Select Model" : "Pilih Model"}</span></button>` +
    `<button type="button" class="btn" data-quick-cmd="sessions">${msIcon("history")}<span>Sessions</span></button>` +
    `<button type="button" class="btn" data-quick-cmd="mention">${msIcon("alternate_email")}<span>${isEn ? "Mention File" : "Sebut Berkas"}</span></button>` +
    `</div></section>`
  )
}

function renderTranscript(scrollToBottom: boolean): void {
  const prevScroll = elTranscript.scrollTop
  if (state.turns.length === 0) {
    elTranscript.innerHTML = buildWelcomeHtml()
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
    const sig = `${turn.revision}:${openPanelsSig}`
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

  if (val.startsWith("/") && !val.includes("\n")) {
    const sp = val.indexOf(" ")
    if (sp < 0) {
      const q = val.slice(1).toLowerCase()
      ddItems = getSlashCommands().filter((c) => c.cmd.slice(1).includes(q)).map((c) => ({
        kind: "cmd",
        label: c.cmd,
        desc: c.desc,
        value: c.cmd,
      }))
    } else {
      const head = val.slice(0, sp).toLowerCase()
      const argQ = val.slice(sp + 1).trim().toLowerCase()
      if (head === "/mode") {
        const isEn = state.lang === "en"
        const opts: Array<{ value: string; desc: string }> = [
          {
            value: "discuss",
            desc: isEn ? "WorkMode DISCUSS (read-only)" : "WorkMode DISCUSS (baca-saja)",
          },
          {
            value: "build",
            desc: isEn ? "WorkMode BUILD (edit & execute)" : "WorkMode BUILD (edit & eksekusi)",
          },
          { value: "auto", desc: "PermissionMode auto" },
          { value: "ask", desc: "PermissionMode ask" },
        ]
        ddItems = opts
          .filter((o) => o.value.includes(argQ))
          .map((o) => ({ kind: "cmdArg", label: `/mode ${o.value}`, desc: o.desc, value: `/mode ${o.value}` }))
      } else if (head === "/model" && cachedMeta?.providers) {
        const hits: typeof ddItems = []
        for (const p of cachedMeta.providers) {
          const siteName = formatProviderDisplayName(p.id, p.baseUrl)
          for (const m of p.models) {
            const qm = `${p.id}::${m}`
            const display = `${siteName} · ${m}`
            if (qm.toLowerCase().includes(argQ) || display.toLowerCase().includes(argQ)) {
              hits.push({ kind: "cmdArg", label: `/model ${display}`, desc: siteName, value: `/model ${qm}` })
              if (hits.length >= 14) break
            }
          }
          if (hits.length >= 14) break
        }
        ddItems = hits
      } else {
        ddItems = []
      }
    }
  } else {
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
      const iconHtml =
        item.kind === "file"
          ? (() => {
              const dev = resolveDeviconForPath(item.value)
              return dev ? renderDeviconImgHtml(dev, 15) : msIcon("description")
            })()
          : msIcon(item.kind === "cmd" ? "terminal" : "tune")
      return (
        `<div class="dd-item ${idx === ddIndex ? "active" : ""}" data-dd-idx="${idx}">` +
        `<span class="dd-main">${iconHtml}<span>${escapeHtml(item.label)}</span></span>` +
        `<span class="dd-desc">${escapeHtml(item.desc)}</span></div>`
      )
    })
    .join("")
  elDropdown.querySelector<HTMLElement>(".dd-item.active")?.scrollIntoView({ block: "nearest" })
}

async function executeSlashLine(raw: string): Promise<boolean> {
  const parts = raw.trim().split(/\s+/)
  const cmdName = parts[0]!.toLowerCase()
  const arg = parts.slice(1).join(" ").trim()

  if (cmdName === "/mode" && arg && state.live?.sid) {
    const low = arg.toLowerCase()
    try {
      if (low === "discuss" || low === "build") {
        const res = await rpc.request.setMode({ sid: state.live.sid, workMode: low === "build" ? "BUILD" : "DISCUSS" })
        if (res.ok && res.live) {
          state.live = res.live
          renderFooter()
          showToast(`WorkMode: ${res.live.workMode}`, 1_800)
        } else if (res.error) toastError(res.error)
        return true
      }
      if (low === "auto" || low === "ask" || low === "readonly" || low === "plan") {
        const res = await rpc.request.setMode({ sid: state.live.sid, permissionMode: low })
        if (res.ok && res.live) {
          state.live = res.live
          renderFooter()
          showToast(`PermissionMode: ${res.live.permissionMode}`, 1_800)
        } else if (res.error) toastError(res.error)
        return true
      }
    } catch (e) {
      toastError(e, tr("Gagal mengganti mode", "Failed to switch mode"))
      return true
    }
  }

  if (cmdName === "/model" && arg && state.live?.sid) {
    try {
      const res = await rpc.request.setModel({ sid: state.live.sid, model: arg })
      if (res.ok && res.live) {
        state.live = res.live
        renderFooter()
        const label = formatModelDisplay(res.live.model, cachedMeta?.providers).displayText
        showToast(`${tr("Model aktif", "Active model")}: ${label}`, 2_200)
      } else if (res.error) toastError(res.error)
    } catch (e) {
      toastError(e, tr("Gagal mengganti model", "Failed to switch model"))
    }
    return true
  }

  const cmd = getSlashCommands().find((c) => c.cmd === cmdName)
  if (cmd) {
    cmd.run()
    return true
  }
  return false
}

function applyDropdownItem(idx: number): boolean {
  const item = ddItems[idx]
  if (!item) return false
  if (item.kind === "cmd") {
    elComposer.value = ""
    pasteBlocks = []
    updateDropdown()
    autoResizeComposer()
    const match = getSlashCommands().find((c) => c.cmd === item.value)
    match?.run()
    return true
  }
  if (item.kind === "cmdArg") {
    elComposer.value = ""
    pasteBlocks = []
    updateDropdown()
    autoResizeComposer()
    void executeSlashLine(item.value)
    return true
  }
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

async function submitComposer(): Promise<void> {
  const raw = expandPasteTokens(elComposer.value).trim()
  if (!raw && attachedImages.length === 0) return

  if (raw.startsWith("/") && !raw.includes("\n")) {
    const cmdName = raw.split(/\s+/)[0]!.toLowerCase()
    if (getSlashCommands().some((c) => c.cmd === cmdName)) {
      elComposer.value = ""
      pasteBlocks = []
      autoResizeComposer()
      updateDropdown()
      await executeSlashLine(raw)
      return
    }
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

  if (state.live.runState.status === "RUNNING") {
    if (!raw) {
      showToast(
        tr(
          "Kirim atau lepas gambar setelah proses selesai",
          "Send or remove images after the current run finishes",
        ),
        2_500,
      )
      return
    }
    promptHistory.push(raw)
    historyCursor = -1
    elComposer.value = ""
    pasteBlocks = []
    autoResizeComposer()
    updateDropdown()
    renderSendStopBtn()
    try {
      const res = await rpc.request.steerTurn({ sid: state.live.sid, text: raw })
      showToast(
        res.steered
          ? attachedImages.length > 0
            ? tr(
                "Steer disisipkan (gambar tetap disimpan untuk turn berikutnya)",
                "Steer queued (images kept for the next turn)",
              )
            : tr("Steer disisipkan ke step berikutnya", "Steer queued for the next step")
          : tr("Gagal menyisipkan steer", "Failed to queue steer"),
      )
    } catch (e) {
      toastError(e, tr("Gagal menyisipkan steer", "Failed to queue steer"))
    }
    return
  }

  promptHistory.push(raw)
  historyCursor = -1
  const imgs = [...attachedImages]
  elComposer.value = ""
  pasteBlocks = []
  attachedImages = []
  renderAttachments()
  autoResizeComposer()
  updateDropdown()

  pushOptimisticUserTurn(state, raw)
  renderTranscript(true)
  renderSendStopBtn()

  try {
    const res = await rpc.request.submitPrompt({
      sid: state.live.sid,
      prompt: raw,
      ...(imgs.length > 0 ? { imagePaths: imgs } : {}),
    })
    if (!res.ok) {
      dropOptimisticUserTurn(state)
      renderTranscript(false)
      toastError(res.error, tr("Gagal mengirim pesan", "Failed to send message"))
    } else if (res.mentionNotes?.length) {
      showToast(res.mentionNotes.join(" · "))
    }
  } catch (e) {
    dropOptimisticUserTurn(state)
    renderTranscript(false)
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

type SettingsTab = "workspace" | "models" | "sessions" | "status" | "help"

function getSettingsTabs(): Array<{ id: SettingsTab; label: string; key: string; icon: string }> {
  const isEn = state.lang === "en"
  return [
    { id: "workspace", label: "Workspace", key: "1", icon: "tune" },
    {
      id: "models",
      label: isEn ? "Models & Providers" : "Model & Provider",
      key: "2",
      icon: "smart_toy",
    },
    {
      id: "sessions",
      label: isEn ? "Sessions & Undo" : "Sesi & Undo",
      key: "3",
      icon: "history",
    },
    {
      id: "status",
      label: isEn ? "Status & Diagnostics" : "Status & Diagnostik",
      key: "4",
      icon: "analytics",
    },
    { id: "help", label: isEn ? "Shortcuts" : "Pintasan", key: "5", icon: "keyboard" },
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
      `<div class="modal-head"><span class="inline-flex-row">${msIcon("verified_user")}<span>${isEn ? "Tool Approval" : "Persetujuan Tool"}: ${escapeHtml(pendingApproval.tool)}${escapeHtml(queueLabel)}</span></span>` +
      `<span class="f-meta" ${pendingApproval.expiresAt ? `data-ttl-expires="${pendingApproval.expiresAt}"` : ""}>${ttlSec !== null ? `${ttlSec}s` : ""}</span></div>` +
      `<div class="modal-body">` +
      `<div class="act-detail">${formatApprovalSummaryHtml(pendingApproval.summary || "")}</div>` +
      `<div style="display:flex;gap:8px;justify-content:flex-end;">` +
      `<button type="button" class="btn danger" id="apr-deny">${msIcon("close")}<span>${isEn ? "Deny (Esc)" : "Tolak (Esc)"}</span></button>` +
      `${pendingApproval.canAlways ? `<button type="button" class="btn" id="apr-always">${msIcon("done_all")}<span>Allow Always (A)</span></button>` : ""}` +
      `<button type="button" class="btn primary" id="apr-allow">${msIcon("check")}<span>Allow Once (Enter)</span></button>` +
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
      `<div class="modal-head"><span class="inline-flex-row">${msIcon("help")}<span>${isEn ? "Agent Question" : "Pertanyaan Agen"}${escapeHtml(queueLabel)}</span></span>` +
      `<div style="display:flex;align-items:center;gap:8px;">` +
      `<span class="f-meta" ${pendingAsk.expiresAt ? `data-ttl-expires="${pendingAsk.expiresAt}"` : ""}>${ttlSec !== null ? `${ttlSec}s` : ""}</span>` +
      `<button type="button" class="btn" id="ask-cancel">${msIcon("close")}<span>${isEn ? "Cancel (Esc)" : "Batal (Esc)"}</span></button></div></div>` +
      `<div class="modal-body">` +
      `<div>${escapeHtml(pendingAsk.question)}</div>${optsHtml}` +
      `<input id="ask-input" class="input-box" placeholder="${opts.length ? (isEn ? `Press 1-${opts.length} or type custom answer...` : `Tekan 1-${opts.length} atau ketik jawaban kustom...`) : isEn ? "Your answer..." : "Jawaban Anda..."}" />` +
      `<div style="display:flex;justify-content:flex-end;"><button type="button" class="btn primary" id="ask-submit">${msIcon("send")}<span>${isEn ? "Send (Enter)" : "Kirim (Enter)"}</span></button></div>` +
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
  const wasSameSettings = activeModal?.kind === "settings" && elModalBackdrop.querySelector(".settings-modal") !== null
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
  }
}

function renderSettingsPane(tab: SettingsTab, preservePaneScroll = false): void {
  const pane = elModalBackdrop.querySelector<HTMLElement>("#settings-pane")
  if (!pane) return
  const prevScroll = preservePaneScroll ? pane.scrollTop : 0
  const isEn = state.lang === "en"

  if (tab === "workspace") {
    const cwd = state.live?.cwd ?? state.daemon?.cwd ?? "—"
    const wm = state.live?.workMode ?? "DISCUSS"
    const pm = (state.live?.permissionMode ?? "auto").toLowerCase()
    pane.innerHTML =
       `<div class="pane-section-title">${isEn ? "Repository & Execution Mode" : "Repositori & Mode Eksekusi"}</div>` +
       `<div class="field-row"><div><strong>${isEn ? "Active Repository" : "Repositori Aktif"}</strong><div class="f-meta">${escapeHtml(cwd)}</div>${(state.live?.workspaceRoots?.length ?? 0) > 0 ? `<div class="f-meta">${isEn ? `Additional roots: ${state.live!.workspaceRoots!.map((r) => escapeHtml(r.path)).join(", ")}` : `Root tambahan: ${state.live!.workspaceRoots!.map((r) => escapeHtml(r.path)).join(", ")}`}</div>` : ""}</div></div>` +
       `<div class="field-row"><div><strong>${isEn ? "Background daemon" : "Daemon latar"}</strong><div class="f-meta" id="daemon-status-label">${daemonActionPending ? (isEn ? "Working…" : "Sedang diproses…") : state.daemon?.alive ? `${state.daemon.connected ? (isEn ? "Running · connected" : "Aktif · terhubung") : (isEn ? "Running · disconnected" : "Aktif · koneksi terputus")}${state.daemon.pid ? ` · PID ${state.daemon.pid}` : ""}` : (isEn ? "Stopped" : "Berhenti")}</div></div><button type="button" class="btn ${state.daemon?.alive ? "danger" : "primary"}" data-daemon-action="${state.daemon?.alive ? "stop" : "start"}" ${daemonActionPending ? "disabled" : ""}>${daemonActionPending ? (isEn ? "Please wait…" : "Tunggu…") : state.daemon?.alive ? (isEn ? "Stop daemon" : "Hentikan daemon") : (isEn ? "Start daemon" : "Mulai daemon")}</button></div>` +
      `<div class="field-row"><div><strong>WorkMode</strong><div class="f-meta">${isEn ? "DISCUSS = read-only · BUILD = edit & execute" : "DISCUSS = baca-saja · BUILD = edit & eksekusi"}</div></div>` +
      `<div class="seg-group">` +
      `<button type="button" class="seg-btn ${wm === "DISCUSS" ? "active" : ""}" data-set-wm="DISCUSS">Discuss</button>` +
      `<button type="button" class="seg-btn ${wm === "BUILD" ? "active" : ""}" data-set-wm="BUILD">Build</button>` +
      `</div></div>` +
`<div class="field-row"><div><strong>PermissionMode</strong><div class="f-meta">${isEn ? "Workspace access (auto / ask / unrestricted)" : "Akses workspace (auto / ask / unrestricted)"}</div></div>` +
      `<div class="seg-group">` +
      `${(["auto", "ask", "unrestricted"] as const)
        .map(
          (m) =>
            `<button type="button" class="seg-btn ${pm === m ? "active" : ""}" data-set-pm="${m}">${m}</button>`,
        )
        .join("")}` +
      `</div></div>` +
      `<div class="field-row"><div><strong>${isEn ? "Language" : "Bahasa"}</strong><div class="f-meta">${isEn ? "Interface & assistant response language" : "Bahasa antarmuka & respons asisten"}</div></div>` +
      `<div class="seg-group">` +
      `<button type="button" class="seg-btn ${state.lang === "id" ? "active" : ""}" data-set-lang="id">id</button>` +
      `<button type="button" class="seg-btn ${state.lang === "en" ? "active" : ""}" data-set-lang="en">en</button>` +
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
    for (const btn of pane.querySelectorAll<HTMLButtonElement>("[data-set-pm]")) {
      btn.onclick = async () => {
        if (!state.live?.sid) return
        const permissionMode = btn.dataset.setPm as "auto" | "ask" | "unrestricted"
        const wasAlreadyUnrestricted = state.live.permissionMode === "unrestricted"
        try {
          if (permissionMode === "unrestricted") {
            const confirmed = window.confirm(
              tr(
                "UNRESTRICTED tanpa root tambahan mengizinkan shell luas. Saat root tambahan diizinkan, bash dan code_run dinonaktifkan untuk sesi ini.",
                "UNRESTRICTED without extra roots allows broad shell access. Granting an extra root disables bash and code_run for this session.",
              ),
            )
            if (!confirmed) return
            const selected = await rpc.request.pickAdditionalWorkspaceFolder({ sid: state.live.sid })
            const confirmedRoot = !selected.cancelled && selected.path && selected.selectionId
              ? window.confirm(
                  tr(
                    `Izinkan file/search tools mengakses ${selected.path}? Saat grant aktif, bash dan code_run dinonaktifkan.`,
                    `Grant file/search tools access to ${selected.path}? Bash and code_run will be disabled while the grant is active.`,
                  ),
                )
              : false
            const previousWorkMode = state.live.workMode
            if (workModeBeforeUnrestricted === null) workModeBeforeUnrestricted = previousWorkMode
            const changed = await rpc.request.setMode({
              sid: state.live.sid,
              permissionMode,
              workMode: "BUILD",
            })
            if (!changed.ok) throw new Error(changed.error || "Mode change failed")
            if (changed.live) state.live = changed.live
            if (confirmedRoot && selected.selectionId) {
              const grant = await rpc.request.grantAdditionalWorkspaceFolder({
                sid: state.live.sid,
                selectionId: selected.selectionId,
              })
              if (!grant.ok) {
                if (!wasAlreadyUnrestricted) {
                  const rollback = await rpc.request.setMode({
                    sid: state.live.sid,
                    permissionMode: "auto",
                    workMode: previousWorkMode,
                  })
                  if (rollback.live) state.live = rollback.live
                  workModeBeforeUnrestricted = null
                }
                throw new Error(grant.error || "Workspace grant failed")
              }
              if (grant.roots && state.live) state.live.workspaceRoots = grant.roots
              showToast(tr("Root tambahan diizinkan untuk sesi ini", "Additional root granted for this session"))
            }
            showToast(tr("UNRESTRICTED aktif untuk sesi ini", "UNRESTRICTED enabled for this session"))
          } else {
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
          }
          renderFooter()
          renderSettingsPane("workspace", true)
        } catch (e) {
          if (
            permissionMode === "unrestricted" &&
            !wasAlreadyUnrestricted &&
            state.live?.permissionMode === "unrestricted" &&
            workModeBeforeUnrestricted !== null
          ) {
            try {
              const rollback = await rpc.request.setMode({
                sid: state.live.sid,
                permissionMode: "auto",
                workMode: workModeBeforeUnrestricted,
              })
              if (rollback.live) state.live = rollback.live
              workModeBeforeUnrestricted = null
            } catch {}
          }
          renderFooter()
          renderSettingsPane("workspace", true)
          toastError(e, tr("Gagal mengubah PermissionMode", "Failed to switch PermissionMode"))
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
  } else if (tab === "models") {
    const providers = cachedMeta?.providers ?? []
    const provList = providers
      .map((p) => {
        const rmKey = `rm-prov:${p.id}`
        const isConfirm = confirmActionKey === rmKey
        const provSite = formatProviderDisplayName(p.id, p.baseUrl)
        const authLabel = p.auth === "oauth" ? "oauth" : "apiKey"
        return (
          `<div class="list-item"><div style="min-width:0;flex:1;"><strong title="${escapeHtml(p.id)}">${escapeHtml(provSite)}</strong> <span class="f-meta">${escapeHtml(p.baseUrl)} · ${escapeHtml(authLabel)} · ${p.hasApiKey ? (isEn ? "key ok" : "key ok") : isEn ? "no key" : "tanpa key"}</span></div>` +
          `<div style="display:flex;gap:6px;flex-shrink:0;">` +
          `<button type="button" class="btn" data-edit-prov="${escapeHtml(p.id)}">${msIcon("edit")}<span>${isEn ? "Edit" : "Ubah"}</span></button>` +
          `<button type="button" class="btn ${isConfirm ? "confirm" : "danger"}" data-rm-prov="${escapeHtml(p.id)}">${msIcon("delete")}<span>${isConfirm ? (isEn ? "Remove?" : "Hapus?") : isEn ? "Remove" : "Hapus"}</span></button>` +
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
      `<div class="model-filter-wrap">` +
      `<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;gap:8px;flex-wrap:wrap;">` +
      `<strong>${isEn ? "Select Model" : "Pilih Model"}</strong><span class="f-meta">${isEn ? "↑/↓ + Enter · click" : "↑/↓ + Enter · klik"}</span></div>` +
      `<input id="model-filter" class="input-box" value="${escapeHtml(modelFilterQuery)}" placeholder="${isEn ? "Filter models or providers..." : "Filter model atau provider..."}" />` +
      `</div>` +
      `<div id="model-list"></div>` +
      `<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-top:4px;">` +
      `<div class="pane-section-title" style="margin:0;">Providers (${providers.length})</div>` +
      `${providers.length > 0 ? `<button type="button" class="btn" id="p-sync">${msIcon("sync")}<span>${isEn ? "Sync Models" : "Sinkronkan Model"}</span></button>` : ""}` +
      `</div>` +
      `<div style="display:flex;flex-direction:column;gap:6px;">${provList || `<span class="f-meta">${isEn ? "No providers configured" : "Belum ada provider"}</span>`}</div>` +
      `<div class="settings-card">` +
      `<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">` +
      `<strong>${editingProviderId ? (isEn ? `Edit Provider: ${escapeHtml(editingLabel)}` : `Ubah Provider: ${escapeHtml(editingLabel)}`) : isEn ? "Add / Update Provider" : "Tambah / Perbarui Provider"}</strong>` +
      `${editingProviderId ? `<button type="button" class="btn" id="p-cancel-edit">${msIcon("close")}<span>${isEn ? "Cancel Edit" : "Batal Edit"}</span></button>` : ""}</div>` +
      `<input id="p-url" class="input-box mono" value="${escapeHtml(providerDraft.baseUrl)}" placeholder="${isEn ? "Web/API URL (e.g. https://providerkita.com/v1)" : "URL web/API (mis. https://providerkita.com/v1)"}" />` +
      `<input id="p-id" class="input-box mono" value="${escapeHtml(providerDraft.id)}" ${editingProviderId ? "readonly" : ""} placeholder="${isEn ? "provider id (auto-derived from URL, e.g. openai)" : "nama provider (otomatis dari URL, mis. openai)"}" />` +
      `<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;"><span class="f-meta">Auth:</span>` +
      `<div class="seg-group">` +
      `<button type="button" class="seg-btn ${providerDraft.auth === "apiKey" ? "active" : ""}" data-p-auth="apiKey">apiKey</button>` +
      `<button type="button" class="seg-btn ${providerDraft.auth === "oauth" ? "active" : ""}" data-p-auth="oauth">oauth</button>` +
      `</div></div>` +
      `${providerDraft.auth === "apiKey" ? `<input id="p-key" class="input-box mono" type="password" value="${escapeHtml(providerDraft.apiKey)}" placeholder="${editingProviderId ? (isEn ? "New API key (leave blank to keep existing)" : "API key baru (kosongkan untuk simpan key lama)") : "API key"}" />` : ""}` +
      `<input id="p-models" class="input-box mono" value="${escapeHtml(providerDraft.models)}" placeholder="${isEn ? "comma-separated models (leave blank to auto-detect)" : "model dipisah koma (kosongkan untuk deteksi otomatis)"}" />` +
      `<div><button type="button" class="btn primary" id="p-save">${msIcon("save")}<span>${editingProviderId ? (isEn ? "Save Changes" : "Simpan Perubahan") : isEn ? "Save Provider" : "Simpan Provider"}</span></button></div>` +
      `</div>`

    const filterInp = $<HTMLInputElement>("model-filter")
    const listBox = $<HTMLElement>("model-list")
    const applyModelChoice = async (m: string) => {
      if (!state.live?.sid || !m) return
      try {
        const res = await rpc.request.setModel({ sid: state.live.sid, model: m })
        if (res.ok && res.live) {
          state.live = res.live
          renderFooter()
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
    const getFiltered = () => {
      const q = modelFilterQuery.trim().toLowerCase()
      const flat: string[] = []
      const groups: Array<{ id: string; label: string; baseUrl: string; models: string[] }> = []
      for (const p of providers) {
        const label = formatProviderDisplayName(p.id, p.baseUrl)
        const matched = p.models.filter(
          (m) => `${p.id}::${m}`.toLowerCase().includes(q) || `${label}::${m}`.toLowerCase().includes(q),
        )
        if (matched.length > 0) {
          groups.push({ id: p.id, label, baseUrl: p.baseUrl, models: matched })
          for (const m of matched) flat.push(`${p.id}::${m}`)
        }
      }
      return { flat, groups }
    }
    const paintModels = () => {
      const curModel = state.live?.model ?? ""
      const { flat, groups } = getFiltered()
      if (flat.length === 0) modelNavIdx = 0
      else modelNavIdx = Math.max(0, Math.min(flat.length - 1, modelNavIdx))
      let cursor = 0
      const html = groups
        .map((g) => {
          const btns = g.models
            .map((m) => {
              const qualified = `${g.id}::${m}`
              const idx = cursor++
              const active = curModel === m || curModel === qualified
              const focused = idx === modelNavIdx
              return `<button type="button" class="btn ${active ? "primary" : ""} ${focused ? "focused" : ""}" data-focus="${focused ? "1" : "0"}" data-pick-model="${escapeHtml(qualified)}">${active ? msIcon("check") : ""}<span>${escapeHtml(m)}</span></button>`
            })
            .join("")
          return `<div style="margin-bottom:8px;"><div class="model-group-title" title="${escapeHtml(g.baseUrl || g.id)}">${escapeHtml(g.label)}</div><div style="display:flex;flex-wrap:wrap;gap:6px;">${btns}</div></div>`
        })
        .join("")
      listBox.innerHTML =
        html || `<span class="f-meta">${isEn ? "No matching models" : "Tidak ada model cocok"}</span>`
      for (const btn of listBox.querySelectorAll<HTMLButtonElement>("[data-pick-model]")) {
        btn.onclick = () => void applyModelChoice(btn.dataset.pickModel ?? "")
      }
      listBox.querySelector<HTMLElement>("[data-focus='1']")?.scrollIntoView({ block: "nearest" })
    }
    paintModels()
    if (!preservePaneScroll) {
      filterInp.focus()
      filterInp.setSelectionRange(filterInp.value.length, filterInp.value.length)
    }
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

    for (const btn of pane.querySelectorAll<HTMLButtonElement>("[data-p-auth]")) {
      btn.onclick = () => {
        providerDraft.auth = btn.dataset.pAuth === "oauth" ? "oauth" : "apiKey"
        renderSettingsPane("models", true)
      }
    }
    const cancelBtn = document.getElementById("p-cancel-edit")
    if (cancelBtn) {
      cancelBtn.onclick = () => {
        editingProviderId = null
        providerIdAutoDerived = true
        providerDraft = { id: "", baseUrl: "", apiKey: "", models: "", auth: "apiKey" }
        renderSettingsPane("models", true)
      }
    }
    for (const btn of pane.querySelectorAll<HTMLButtonElement>("[data-edit-prov]")) {
      btn.onclick = () => {
        const pid = btn.dataset.editProv ?? ""
        const found = providers.find((x) => x.id === pid)
        if (!found) return
        editingProviderId = found.id
        providerIdAutoDerived = false
        providerDraft = {
          id: found.id,
          baseUrl: found.baseUrl,
          apiKey: "",
          models: found.models.join(", "),
          auth: found.auth === "oauth" ? "oauth" : "apiKey",
        }
        renderSettingsPane("models", true)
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
          await openSettings("models")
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
          renderSettingsPane("models", true)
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
          await openSettings("models")
        } catch (e) {
          toastError(e, tr("Gagal menghapus provider", "Failed to remove provider"))
        }
      }
    }
    $("p-save").onclick = async () => {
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
        await openSettings("models")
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
      `<button type="button" class="btn primary" id="s-new-sess">${msIcon("add")}<span>${isEn ? "New Session" : "Sesi Baru"}</span></button></div>` +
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
            `<button type="button" class="btn ${isCur ? "primary" : ""}" data-open-sid="${escapeHtml(s.sid)}">${msIcon(isCur ? "check" : "open_in_new")}<span>${isCur ? (isEn ? "Active" : "Aktif") : isEn ? "Open" : "Buka"}</span></button></div>`
          )
        })
        .join("") || `<span class="f-meta">${isEn ? "No saved sessions yet" : "Belum ada sesi tersimpan"}</span>`}</div>` +
      `<div class="settings-card">` +
      `<div style="display:flex;justify-content:space-between;align-items:center;">` +
      `<div><strong>${isEn ? "Rewind / Undo Per Turn" : "Rewind / Undo Per Turn"}</strong><div class="f-meta">${isBuild ? (isEn ? "BUILD mode: undo also restores disk files" : "Mode BUILD: undo juga memulihkan berkas disk") : isEn ? "DISCUSS mode: rewinds chat history" : "Mode DISCUSS: rewind riwayat percakapan"}</div></div>` +
      `<button type="button" class="btn" id="s-redo">${msIcon("redo")}<span>Redo</span></button></div>` +
      `<div style="display:flex;flex-direction:column;gap:6px;">${[...turns]
        .reverse()
        .slice(0, 12)
        .map((t) => {
          const uk = `undo:${t.ordinal}`
          const isConfirm = confirmActionKey === uk
          return (
            `<div class="list-item nested"><span class="hist-preview">#${t.ordinal} ${escapeHtml(t.prompt)}</span>` +
            `<button type="button" class="btn ${isConfirm ? "confirm" : ""}" style="flex-shrink:0;" data-undo-ord="${t.ordinal}">${msIcon("undo")}<span>${isConfirm ? (isEn ? "Confirm Undo?" : "Konfirmasi Undo?") : isEn ? "Undo here" : "Undo ke sini"}</span></button></div>`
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
      `<button type="button" class="btn primary" id="s-copy-diag">${msIcon("content_copy")}<span>Copy Diagnostics</span></button>` +
      `<button type="button" class="btn" id="s-copy-last">${msIcon("content_copy")}<span>${isEn ? "Copy Answer" : "Copy Jawaban"}</span></button>` +
      `<button type="button" class="btn" id="s-clear-logs">${msIcon("clear_all")}<span>Clear Logs</span></button>` +
      `<button type="button" class="btn" id="s-clear-view">${msIcon("cleaning_services")}<span>Clear View</span></button></div>`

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
          ["Ctrl+Shift+O", "Open repository switcher"],
          ["Ctrl+,", "Open / close Settings dialog"],
          ["Alt+1..5 / ↑↓", "Switch category in Settings"],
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
          ["Ctrl+Shift+O", "Buka switcher pindah repositori"],
          ["Ctrl+,", "Buka / tutup jendela Settings Sidebar"],
          ["Alt+1..5 / ↑↓", "Pindah kategori di sidebar Settings"],
          ["Enter / A / Esc", "Approval: Allow Once / Allow Always / Deny"],
          ["1..9 / Esc", "Ask User: pilih opsi cepat / batal"],
          ["Esc / Esc x2", "Tutup modal / hentikan run aktif / bersihkan draft"],
        ]
    pane.innerHTML =
      `<div class="pane-section-title inline-flex-row">${msIcon("keyboard")}<span>${isEn ? "Desktop Keyboard Shortcuts" : "Pintasan Keyboard Desktop"}</span></div>` +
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
      `<div class="modal-head"><span class="inline-flex-row">${msIcon("history")}<span>${isEn ? "Search Prompt History (Ctrl+R)" : "Cari Histori Prompt (Ctrl+R)"}</span></span><button type="button" class="btn" id="m-close">${msIcon("close")}<span>Esc</span></button></div>` +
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
      `<button type="button" role="tab" aria-selected="${t.id === tab ? "true" : "false"}" class="side-btn ${t.id === tab ? "active" : ""}" data-stab="${t.id}">` +
      `<span class="side-main">${msIcon(t.icon)}<span>${t.label}</span></span><span class="side-key">${t.key}</span></button>`,
  ).join("")

  elModalBackdrop.innerHTML =
    `<div class="modal settings-modal" role="dialog" aria-modal="true" aria-label="MiniCode Settings">` +
    `<div class="modal-head"><span class="inline-flex-row">${msIcon("settings")}<span>MiniCode Settings</span></span><button type="button" class="btn" id="m-close">${msIcon("close")}<span>Esc</span></button></div>` +
    `<div class="settings-shell">` +
    `<aside class="settings-sidebar">` +
    `<nav class="side-nav" role="tablist" aria-orientation="vertical">${sideNavHtml}</nav>` +
    `</aside>` +
    `<div id="settings-pane" class="settings-pane"></div>` +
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
      if (e.key === "ArrowDown") {
        e.preventDefault()
        const nextBtn = sideBtns[(i + 1) % sideBtns.length]!
        nextBtn.focus()
        void openSettings(nextBtn.dataset.stab as SettingsTab)
      } else if (e.key === "ArrowUp") {
        e.preventDefault()
        const prevBtn = sideBtns[(i - 1 + sideBtns.length) % sideBtns.length]!
        prevBtn.focus()
        void openSettings(prevBtn.dataset.stab as SettingsTab)
      }
    }
  }
  renderSettingsPane(tab)
  if (tab !== "models" && !elModalBackdrop.contains(document.activeElement)) {
    elModalBackdrop.querySelector<HTMLElement>(".side-btn.active")?.focus()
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
    if (act === "settings") void openSettings("workspace")
    else if (act === "models") void openSettings("models")
    else if (act === "sessions") void openSettings("sessions")
    else if (act === "mention") {
      const pos = elComposer.selectionStart ?? elComposer.value.length
      elComposer.setRangeText("@", pos, pos, "end")
      autoResizeComposer()
      updateDropdown()
      elComposer.focus()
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
  const actBtn = target.closest<HTMLElement>("[data-toggle-act]")
  if (actBtn) {
    const id = actBtn.dataset.toggleAct
    const turnEl = actBtn.closest<HTMLElement>("[data-turn-id]")
    if (id) {
      if (expandedActs.has(id)) expandedActs.delete(id)
      else expandedActs.add(id)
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
  const reusePromptBtn = target.closest<HTMLElement>("[data-reuse-prompt]")
  if (reusePromptBtn) {
    const tid = Number(reusePromptBtn.dataset.reusePrompt)
    const turn = state.turns.find((x) => x.turnId === tid)
    if (turn?.userPrompt) {
      elComposer.value = turn.userPrompt
      autoResizeComposer()
      elComposer.focus()
      elComposer.setSelectionRange(elComposer.value.length, elComposer.value.length)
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
  const btn = (e.target as HTMLElement).closest<HTMLElement>("[data-rm-img]")
  if (!btn) return
  const [removed] = attachedImages.splice(Number(btn.dataset.rmImg), 1)
  if (removed) void rpc.request.discardStagedImage({ path: removed }).catch(() => {})
  renderAttachments()
  renderSendStopBtn()
})

$("btn-attach").onclick = async () => {
  try {
    const res = await rpc.request.pickImages()
    if (res.paths.length > 0) {
      attachedImages.push(...res.paths)
      renderAttachments()
      renderSendStopBtn()
    }
  } catch (e) {
    toastError(e, tr("Gagal memilih gambar", "Failed to pick images"))
  }
}

$("btn-send-stop").onclick = () => {
  const running = state.live?.runState.status === "RUNNING"
  const hasDraft = elComposer.value.trim().length > 0 || attachedImages.length > 0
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
$("sb-new-session").onclick = () => void startNewSession()
elSidebarWorkspace.onclick = (e) => {
  e.stopPropagation()
  toggleRepoMenu()
}
elRepoMenu.addEventListener("click", (e) => {
  e.stopPropagation()
  const tgt = e.target as HTMLElement
  const rmBtn = tgt.closest<HTMLElement>("[data-repo-rm]")
  if (rmBtn?.dataset.repoRm) {
    const cwdToRm = rmBtn.dataset.repoRm
    void rpc.request.removeRecentWorkspace({ cwd: cwdToRm }).then((r) => {
      recentWorkspaces = r.recentWorkspaces
      if (repoMenuOpen) renderRepoMenu()
    })
    return
  }
  const browseBtn = tgt.closest<HTMLElement>("[data-repo-browse]")
  if (browseBtn) {
    void pickAndOpenWorkspaceFolder()
    return
  }
  const pickBtn = tgt.closest<HTMLElement>("[data-repo-cwd]")
  if (pickBtn?.dataset.repoCwd) {
    void switchWorkspaceCwd(pickBtn.dataset.repoCwd)
  }
})
$("sb-settings").onclick = () => void openSettings("workspace")

function syncSidebarSearchUi(): void {
  elSidebarHistory.classList.toggle("search-open", sidebarSearchOpen)
  elSidebarHead.classList.toggle("search-open", sidebarSearchOpen)
  elSidebarHeadLabel.classList.toggle("hidden", sidebarSearchOpen)
  elSidebarHeadActions.classList.toggle("hidden", sidebarSearchOpen)
  elSidebarSearchWrap.classList.toggle("hidden", !sidebarSearchOpen)
  elSidebarSearchToggle.setAttribute("aria-expanded", String(sidebarSearchOpen))
}

function openSidebarSearch(): void {
  sidebarSearchOpen = true
  syncSidebarSearchUi()
  renderSidebarSessionsList()
  elSidebarSearch.focus()
  elSidebarSearch.select()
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
  openSidebarSearch()
}
elSidebarSearchClose.onclick = (e) => {
  e.stopPropagation()
  closeSidebarSearch(true)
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
elSidebarSearch.onblur = (e) => {
  if (sidebarSearchOpen && !elSidebarSearch.value.trim() && e.relatedTarget !== elSidebarSearchClose) {
    closeSidebarSearch(true)
  }
}
elSidebarSessions.addEventListener("click", (e) => {
  const tgt = e.target as HTMLElement
  const menuBtn = tgt.closest<HTMLElement>("[data-sb-menu]")
  if (menuBtn?.dataset.sbMenu) {
    e.stopPropagation()
    const sid = menuBtn.dataset.sbMenu
    if (openSessionMenuSid === sid) {
      closeSessionMenu()
      return
    }
    openSessionMenuSid = sid
    confirmDeleteSessionSid = null
    renderSidebarSessionsList()
    const freshAnchor = elSidebarSessions.querySelector<HTMLElement>(
      `[data-sb-menu="${CSS.escape(sid)}"]`,
    )
    renderSessionContextMenu(freshAnchor ?? menuBtn)
    return
  }
  const archBtn = tgt.closest<HTMLElement>("[data-toggle-archived]")
  if (archBtn) {
    closeSessionMenu()
    showArchivedSessions = !showArchivedSessions
    renderSidebarSessionsList()
    return
  }
  const btn = tgt.closest<HTMLElement>("[data-sb-sid]")
  if (btn?.dataset.sbSid) {
    closeSessionMenu()
    void openSessionFromSidebar(btn.dataset.sbSid)
  }
})
elSidebarSessions.addEventListener("scroll", () => {
  if (openSessionMenuSid) closeSessionMenu()
})
elSidebarMenu.addEventListener("click", (e) => {
  e.stopPropagation()
  const item = (e.target as HTMLElement).closest<HTMLElement>("[data-sb-act]")
  const act = item?.dataset.sbAct as "pin" | "unpin" | "archive" | "unarchive" | "delete" | undefined
  const sid = openSessionMenuSid
  if (!act || !sid) return
  if (act === "delete" && confirmDeleteSessionSid !== sid) {
    confirmDeleteSessionSid = sid
    renderSessionContextMenu()
    return
  }
  void runSessionManageAction(sid, act)
})
document.addEventListener("click", () => {
  if (openSessionMenuSid) closeSessionMenu()
  if (repoMenuOpen) closeRepoMenu()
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
        const reader = new FileReader()
        reader.onload = async () => {
          const base64 = typeof reader.result === "string" ? reader.result : ""
          if (!base64) return
          try {
            const res = await rpc.request.stageClipboardImage({
              mimeType: item.type,
              base64,
              name: blob.name || "screenshot",
            })
            if (res.ok && res.path) {
              attachedImages.push(res.path)
              renderAttachments()
              renderSendStopBtn()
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
    toggleRepoMenu()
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
    if (e.altKey && e.key >= "1" && e.key <= "5") {
      e.preventDefault()
      void openSettings(order[Number(e.key) - 1]!)
      return
    }
    const tag = (e.target as HTMLElement | null)?.tagName
    if (tag !== "INPUT" && tag !== "TEXTAREA" && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
      e.preventDefault()
      const curIdx = order.indexOf(activeModal.tab)
      const nextIdx = (curIdx + (e.key === "ArrowRight" ? 1 : -1) + order.length) % order.length
      void openSettings(order[nextIdx]!)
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
    if (repoMenuOpen) {
      e.preventDefault()
      closeRepoMenu()
      return
    }
    if (openSessionMenuSid) {
      e.preventDefault()
      closeSessionMenu()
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

// Cegah WebView menavigasi keluar ketika pengguna menyeret berkas dari Explorer.
window.addEventListener("dragover", (e) => e.preventDefault())
window.addEventListener("drop", (e) => e.preventDefault())

if (typeof ResizeObserver !== "undefined") {
  const ro = new ResizeObserver(() => scheduleFooterReflow())
  ro.observe(elFooter)
}
window.addEventListener("resize", () => {
  if (openSessionMenuSid) closeSessionMenu()
  if (repoMenuOpen) closeRepoMenu()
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
