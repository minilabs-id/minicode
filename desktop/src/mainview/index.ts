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
import {
  MAX_ATTACHMENT_FOLDER_DEPTH,
  MAX_ATTACHMENT_FOLDER_FILES,
  MAX_ATTACHMENT_TOTAL_BYTES,
  validateAttachmentEntries,
} from "../shared/attachments.ts"
import {
  deriveAttentionItems,
  sessionStatusMarker,
  type SessionStatusMarker,
  type TurnOutcomeItem,
} from "../shared/attention.ts"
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
import { renderModelBrandIconHtml } from "./model-icons.ts"
import {
  buildTurnDisplayBlocks,
  clampContextMenuPosition,
  clampSidebarWidth,
  computeDraggedSidebarWidth,
  computeKeyboardSidebarWidth,
  countRealWork,
  describeApproval,
  deriveBackgroundWorkItems,
  deriveLiveSidebarItems,
  deriveProviderIdFromBaseUrl,
  describeUpdateStatus,
  resolveUpdateInstallMode,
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
  normalizeProjectOrderKey,
  orderSidebarGroupsByKeys,
  projectDisplayName,
  reconcileProjectOrder,
  shouldIgnoreRuntimeHotkey,
  isAskQuickPickKey,
  isProviderDraftDirty,
  MAX_RECENT_MODELS,
  parseRecentModels,
  pushRecentModel,
  sessionHasActiveTurn,
  shouldPinTranscriptBottom,
  shouldShowHostedSidebarSession,
  stabilizeSidebarOrder,
  resolveSidebarAutoOpen,
  sidebarAutoZone,
  resolveRunningBannerView,
  resolveSidebarSessionTitle,
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  type SidebarAutoZone,
  type DesktopStatusNotice,
  type BackgroundWorkItem,
  type DesktopStatusNoticeTone,
  type LiveSidebarItem,
  type SidebarOrderState,
  type SidebarSessionGroup,
  type SidebarSessionInput,
  summarizeTurnFooter,
  type TurnActivityCluster,
} from "./format.ts"
import {
  parseProjectAccents,
  preferredProjectAccentSlot,
  projectAccent,
  resolveProjectAccents,
  serializeProjectAccents,
  type ProjectAccent,
} from "./project-accent.ts"
import { sheenDelayStyle } from "./sheen-phase.ts"
import { SessionDraftStore } from "./draft-store.ts"
import {
  expandPasteHit,
  findPasteHitAtCaret,
  findPasteHitForSelection,
  type PasteBlock,
  type PasteTokenHit,
} from "./paste-token.ts"
import { planTurnPatch } from "./turn-patch.ts"
import { escapeHtml, formatApprovalSummaryHtml, renderMarkdownHtmlCached } from "./markdown.ts"
import {
  buildSettingsTabs,
  preferredSettingsTab,
  rememberSettingsTab,
  type SettingsTab,
  type SettingsTabItem,
} from "./settings-tabs.ts"
import { filterModelOptions, type ModelOptionItem } from "./settings-models.ts"
import { validateProviderInput } from "./settings-providers.ts"
import {
  resetProviderRuntime,
  resetSettingsRuntime,
  settingsRuntime,
  shouldCloseSettingsSearch,
} from "./settings-state.ts"
import { buildSettingsShellHtml } from "./settings-shell.ts"
import { renderShortcutsBody } from "./settings-shortcuts.ts"
import {
  buildGeneralSettingsBody,
  buildProviderRowInfoHtml,
  providerKeyPlaceholder,
  settingsPageHead as buildSettingsPageHead,
  settingsPageShell as buildSettingsPageShell,
} from "./settings-parts.ts"
import {
  renderStreamingTextSegment,
  type StreamMdFencePatch,
  type StreamMdPart,
} from "./streaming-md.ts"
import { nextLiveRenderMinGapMs, resolveMotionTokens, type MotionTokens } from "./motion.ts"
import { renderMorphNumberHtml } from "./number-morph.ts"
import { normalizeSessionTitle, normalizeUserSessionTitle } from "../../../src/session/title.ts"
import {
  addRuntimeApproval,
  addRuntimeAsk,
  applyDomainEventToStore,
  applyEarlierHistoryPage,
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
  pendingRuntimeCount,
  pushOptimisticUserTurn,
  reconcileLiveRunState,
  removeTurnById,
  resetForReplay,
  resetRuntimePendingOnDaemonRestart,
  resolveActiveRunStartedAt,
  setStreamPhase,
  setRuntimePendingForSid,
  settleRuntimeApproval,
  settleRuntimeAsk,
  summarizeToolGroup,
  turnHasVisibleWork,
  type DesktopActivityItem,
  type DesktopTurnView,
} from "./store.ts"

const state = createInitialDesktopStore()

// Placeholder paste besar (identik gaya composer CLI)
let pasteBlocks: PasteBlock[] = []
let attachedFiles: DesktopAttachmentSelectionDto[] = []
/** Draft composer per sid — disimpan saat pindah sesi, dipulihkan saat kembali. */
const sessionDrafts = new SessionDraftStore()
let promptHistory: string[] = []
let historyCursor = -1
// Draft yang belum dikirim, disimpan saat mulai menelusuri riwayat.
let savedPromptDraft = ""
let draftUndoStack: string[] = []
let lastEscAt = 0
let toastTimer: ReturnType<typeof setTimeout> | null = null
let activeStatusNotice: DesktopStatusNotice | null = null
let statusNoticeSeq = 0
/** State overlay modal terakhir: dipakai memulihkan #running-banner saat modal tutup. */
let lastToastOverlayOpen = false

/** Kartu notifikasi in-app minimal (header "minicode"). */
type NoticeCardKind = "completed" | "failed" | "ask" | "approval"
const noticeCardEls = new Map<string, { el: HTMLElement; timer: ReturnType<typeof setTimeout> }>()
const NOTICE_CARD_LIMIT = 3
let outageTickTimer: ReturnType<typeof setInterval> | null = null
let runtimeTtlTimer: ReturnType<typeof setInterval> | null = null
let attentionPushTimer: ReturnType<typeof setTimeout> | null = null
let attentionPushBusy = false
/**
 * Hasil turn yang belum dilihat pengguna (sid → status + turn). Dipakai dua
 * hal: penanda baris sidebar (selesai / gagal / pertanyaan) dan toast Windows
 * untuk sesi yang sedang tidak dibuka. Dihapus begitu sesi itu dilihat.
 */
const unseenTurnOutcomes = new Map<
  string,
  {
    status: "completed" | "failed"
    /** Identitas stabil hasil (`turn:<id>` / `run:<id>`). */
    key: string
    durationMs: number | null
    at: number
    /** Sudah dikirim ke main process sebagai toast (penanda tetap bertahan). */
    notified: boolean
  }
>()
/** Snapshot `runStatus` hosted terakhir untuk mendeteksi turn yang berakhir. */
let hostedRunStatus = new Map<string, string | null>()
/** Keputusan dialog yang sedang dikirim; mencegah double-submit dan rollback ganda. */
let runtimeDecisionBusy: { kind: "approval" | "ask"; id: string } | null = null
/** Transisi putus→tersambung memicu rekonsiliasi dialog tertunda dari broker. */
let lastDaemonConnected = false
/** Generasi daemon terakhir yang terlihat; berubah = daemon restart (dialog zombie). */
let lastDaemonIncarnation: string | null = null
let runtimeReconcileInFlight = false
let activeModal:
  | { kind: "settings"; tab: SettingsTab }
  | { kind: "histSearch"; query: string; idx: number }
  | null = null
let cachedMeta: DesktopWorkspaceMetaDto | null = null
let cachedSessions: DesktopSessionListDto | null = null
let cachedRecentWorkspaces: DesktopRecentWorkspaceDto[] = []
let cachedHiddenProjects: string[] = []
let projectPickerOpen = false
let expectedSwitchSid: string | null = null
let switchingSessionDepth = 0
let activeSwitchEpoch = 0
let permissionModeBusy = false
let loadingSidebarTarget: { sid?: string; projectKey?: string } | null = null
let sidebarLoadSid: string | null = null
let sidebarLoadProgress = 0
let sidebarLoadRampTimer: number | null = null
let sidebarLoadHoldTimer: number | null = null
let sidebarLoadSnapshotApplied = false
let sidebarLoadFinishScheduled = false
let deferredReplayRenderTimer: ReturnType<typeof setTimeout> | null = null
let lastBootHadNoProvider = false
let ddItems: Array<{ kind: "file"; label: string; desc: string; value: string }> = []
let ddIndex = 0
let turnTickTimer: ReturnType<typeof setInterval> | null = null

function resetProviderFormState(): void {
  resetProviderRuntime()
}
type ClusterPanelKind = "thinking" | "tools" | "subagent"
const expandedClusterPanels = new Map<string, ClusterPanelKind>()
// Beberapa detail tool boleh terbuka bersamaan dalam satu cluster.
const expandedActivityDetails = new Map<string, Set<string>>()
type ClusterFilterMode = "all" | "failed"
const expandedClusterFilters = new Map<string, ClusterFilterMode>()
// Animasi expand/collapse & height-morph per elemen / kunci cluster (WAAPI).
const activeExpandAnims = new WeakMap<HTMLElement, Animation>()
const collapsingClusterSeq = new Map<string, number>()
const collapsingDetailSeq = new Map<string, number>()

function cancelExpandAnim(el: HTMLElement): void {
  const prev = activeExpandAnims.get(el)
  if (!prev) return
  activeExpandAnims.delete(el)
  try {
    prev.cancel()
  } catch {}
  el.classList.remove("is-animating")
}

function animateExpandOpen(el: HTMLElement, durationMs = getMotionTokens().smoothMs): void {
  if (prefersReducedMotion() || typeof el.animate !== "function") return
  cancelExpandAnim(el)
  const cs = getComputedStyle(el)
  const targetH = el.getBoundingClientRect().height
  if (targetH <= 0.5) return
  const padTop = cs.paddingTop
  const padBottom = cs.paddingBottom
  const marTop = cs.marginTop
  const marBottom = cs.marginBottom
  el.classList.add("is-animating")
  const anim = el.animate(
    [
      {
        height: "0px",
        paddingTop: "0px",
        paddingBottom: "0px",
        marginTop: "0px",
        marginBottom: "0px",
        opacity: 0,
        transform: "translate3d(0, -3px, 0)",
      },
      {
        height: `${targetH}px`,
        paddingTop: padTop,
        paddingBottom: padBottom,
        marginTop: marTop,
        marginBottom: marBottom,
        opacity: 1,
        transform: "translate3d(0, 0, 0)",
      },
    ],
    { duration: durationMs, easing: getMotionTokens().easeOut },
  )
  activeExpandAnims.set(el, anim)
  const done = () => {
    if (activeExpandAnims.get(el) === anim) activeExpandAnims.delete(el)
    el.classList.remove("is-animating")
  }
  anim.addEventListener("finish", done)
  anim.addEventListener("cancel", done)
}

function animateExpandCollapse(
  el: HTMLElement,
  onDone: () => void,
  durationMs = getMotionTokens().exitMs,
): void {
  if (prefersReducedMotion() || typeof el.animate !== "function") {
    onDone()
    return
  }
  cancelExpandAnim(el)
  const cs = getComputedStyle(el)
  const startH = el.getBoundingClientRect().height
  if (startH <= 0.5) {
    onDone()
    return
  }
  el.dataset.collapsing = "1"
  el.classList.add("is-animating")
  const anim = el.animate(
    [
      {
        height: `${startH}px`,
        paddingTop: cs.paddingTop,
        paddingBottom: cs.paddingBottom,
        marginTop: cs.marginTop,
        marginBottom: cs.marginBottom,
        opacity: 1,
        transform: "translate3d(0, 0, 0)",
      },
      {
        height: "0px",
        paddingTop: "0px",
        paddingBottom: "0px",
        marginTop: "0px",
        marginBottom: "0px",
        opacity: 0,
        transform: "translate3d(0, -2px, 0)",
      },
    ],
    { duration: durationMs, easing: getMotionTokens().easeMorph, fill: "forwards" },
  )
  activeExpandAnims.set(el, anim)
  let settled = false
  const finish = (cancelled: boolean) => {
    if (settled) return
    settled = true
    if (activeExpandAnims.get(el) === anim) activeExpandAnims.delete(el)
    el.classList.remove("is-animating")
    delete el.dataset.collapsing
    if (!cancelled) onDone()
  }
  anim.addEventListener("finish", () => finish(false))
  anim.addEventListener("cancel", () => finish(true))
}

function animatePanelHeightMorph(
  el: HTMLElement,
  fromHeight: number,
  toHeight: number,
  durationMs = getMotionTokens().smoothMs,
): void {
  if (prefersReducedMotion() || typeof el.animate !== "function") return
  if (Math.abs(toHeight - fromHeight) < 4) return
  cancelExpandAnim(el)
  el.classList.add("is-animating")
  const anim = el.animate(
    [{ height: `${fromHeight}px` }, { height: `${toHeight}px` }],
    { duration: durationMs, easing: getMotionTokens().easeMorph },
  )
  activeExpandAnims.set(el, anim)
  const done = () => {
    if (activeExpandAnims.get(el) === anim) activeExpandAnims.delete(el)
    el.classList.remove("is-animating")
  }
  anim.addEventListener("finish", done)
  anim.addEventListener("cancel", done)
}

function animatePanelContentSwap(container: HTMLElement | null): void {
  if (!container || prefersReducedMotion() || typeof container.animate !== "function") return
  cancelExpandAnim(container)
  const anim = container.animate(
    [
      { opacity: 0, transform: "translate3d(0, 3px, 0)" },
      { opacity: 1, transform: "translate3d(0, 0, 0)" },
    ],
    { duration: getMotionTokens().fastMs, easing: getMotionTokens().easeOut },
  )
  activeExpandAnims.set(container, anim)
  const done = () => {
    if (activeExpandAnims.get(container) === anim) activeExpandAnims.delete(container)
  }
  anim.addEventListener("finish", done)
  anim.addEventListener("cancel", done)
}
interface PendingPromptRecovery {
  prompt: string
  attachments: DesktopAttachmentSelectionDto[]
  steers: Array<{ prompt: string }>
  restored: boolean
}
const promptRecoveries = new WeakMap<DesktopTurnView, PendingPromptRecovery>()
let liveRenderScheduled = false
let pendingLiveScroll = false
let liveRenderTimer: ReturnType<typeof setTimeout> | null = null
let liveRenderMinGapMs = 0
let liveRenderLastEndAt = 0
let footerReflowScheduled = false
let lastSendStopMode = ""
let lastSendStopDisabled = false
let submitPending = false
let modeToggleInFlight = false
let lastSidebarSig = ""
/** Timer untuk render ulang saat dialog tertunda kedaluwarsa (signature berbasis jam). */
let sidebarPendingExpiryTimer: ReturnType<typeof setTimeout> | null = null
let lastLiveSig = ""
/** Sesi aktif terakhir yang di-scroll ke tampilan (hindari scroll berulang). */
let lastRevealedSidebarSid = ""
/** Urutan list proyek dibekukan antar-render (lihat `stabilizeSidebarOrder`). */
let sidebarOrderFrozen: SidebarOrderState | null = null
let sidebarArchivedEl: HTMLElement | null = null
const sidebarGroupEls = new Map<string, HTMLElement>()
const sidebarRowEls = new Map<string, HTMLElement>()
let lastFooterSig = ""
/** Signature isi pane Settings; mencegah pane dibangun ulang saat datanya identik. */
let lastSettingsPaneSig = ""
/** Tab Settings yang terakhir dirender; animasi masuk hanya saat tab/pane baru. */
let lastSettingsPaneTab: SettingsTab | null = null
/** Signature terakhir dialog izin/pertanyaan; mencegah rebuild saat isinya sama. */
let lastRuntimeDialogSig = ""
/** Epoch pembukaan Settings: panggilan async usang tidak boleh menimpa tampilan baru. */
let settingsOpenEpoch = 0
let closeSettingsSearchOnExternalClick: (() => void) | null = null
let cancelProviderDeleteOnExternalClick: (() => void) | null = null
let providerMorphTimerId: number | null = null
let providerTestEpoch = 0
let desktopAppVersion = ""
let desktopUpdateStatus: DesktopUpdateStatusDto = { state: "checking" }
/** Cek manual sedang berjalan (timer otomatis tetap tiap 6 jam). */
let updateCheckInFlight = false
/** Pilihan "Restart sekarang / Nanti" sedang tampil di baris versi. */
let updateChoiceOpen = false
/** "Nanti": pasang otomatis begitu tidak ada turn berjalan. */
let updateInstallPendingAfterIdle = false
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
/** Sesi yang transkripnya terakhir dilukis; dipakai mendeteksi pindah sesi. */
let transcriptRenderedSid: string | null = null
let pinBottomUntilUserScroll = false
let pinBottomFrameSeq = 0
let lastProgrammaticScrollAt = 0
let lastFocusSyncAt = 0
let externalSyncInFlight = false
let lastWatchedSnapshotSig = ""
const footerHtmlCache = new Map<string, string>()
let lastComposerVal = ""
let lastComposerWidth = -1
let windowMaximized = false

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T
const elLayout = $<HTMLElement>("layout")
const elSidebar = $<HTMLElement>("sidebar")
const elSidebarUpdate = $<HTMLButtonElement>("sb-update")
const elSidebarUpdateLabel = $<HTMLElement>("sb-update-label")
const elSidebarHead = $<HTMLElement>("sb-head")
const elSidebarHeadLabel = $<HTMLElement>("sb-head-label")
const elSidebarHeadActions = $<HTMLElement>("sb-head-actions")
const elSidebarAddProject = $<HTMLButtonElement>("sb-add-project")
const elSidebarSearchToggle = $<HTMLButtonElement>("sb-search-toggle")
const elSidebarSearchWrap = $<HTMLElement>("sb-search-wrap")
const elSidebarSessions = $<HTMLElement>("sb-sessions")
const elSidebarLive = $<HTMLElement>("sb-live")
const elSidebarLiveList = $<HTMLElement>("sb-live-list")
const elSidebarLiveCount = $<HTMLElement>("sb-live-count")
const elSidebarSearch = $<HTMLInputElement>("sb-search")
const elSidebarToggle = $<HTMLButtonElement>("sb-toggle")
const elSidebarResizer = $<HTMLElement>("sb-resizer")
const elTbNewSession = $<HTMLButtonElement>("tb-new-session")
const elTbSettings = $<HTMLButtonElement>("tb-settings")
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
const elNoticeCards = $<HTMLElement>("notice-cards")
const elComposer = $<HTMLTextAreaElement>("composer")
const elAttachments = $<HTMLElement>("attachments")
const elFooter = $<HTMLElement>("footer")
const elModalBackdrop = $<HTMLElement>("modal-backdrop")
const elRuntimeBackdrop = $<HTMLElement>("runtime-backdrop")
const elContextMenu = $<HTMLElement>("app-context-menu")

type SmoothVisibilityState = {
  seq: number
  timer: ReturnType<typeof setTimeout> | null
  cancel?: () => void
}

const smoothVisibilityState = new WeakMap<HTMLElement, SmoothVisibilityState>()
let reducedMotionMedia: MediaQueryList | undefined

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false
  if (reducedMotionMedia === undefined) {
    reducedMotionMedia = window.matchMedia("(prefers-reduced-motion: reduce)")
  }
  return reducedMotionMedia.matches
}

// Token gerak dibaca dari CSS sekali di boot supaya tuning CSS dan animasi
// WAAPI (FLIP, switch sesi, morph menu) tidak pernah berbeda tempo.
let motionTokensCache: MotionTokens | null = null
function getMotionTokens(): MotionTokens {
  if (motionTokensCache) return motionTokensCache
  const style =
    typeof window !== "undefined" &&
    typeof document !== "undefined" &&
    typeof getComputedStyle === "function"
      ? getComputedStyle(document.documentElement)
      : null
  motionTokensCache = resolveMotionTokens((name) => (style ? style.getPropertyValue(name) : ""))
  return motionTokensCache
}

function nowMs(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now()
}

const activeLayoutAnimations = new WeakMap<HTMLElement, Animation>()
/** Animasi transform layout (FLIP/morph) dengan cancel otomatis & reduced-motion. */
function playLayoutAnimation(
  el: HTMLElement,
  keyframes: Keyframe[],
  options: KeyframeAnimationOptions,
): Animation | null {
  if (prefersReducedMotion() || typeof el.animate !== "function") return null
  const prev = activeLayoutAnimations.get(el)
  if (prev) {
    try {
      prev.cancel()
    } catch {}
  }
  const anim = el.animate(keyframes, options)
  activeLayoutAnimations.set(el, anim)
  const clear = (): void => {
    if (activeLayoutAnimations.get(el) === anim) activeLayoutAnimations.delete(el)
  }
  anim.addEventListener("finish", clear)
  anim.addEventListener("cancel", clear)
  return anim
}

/**
 * Kelola tampil/sembunyi elemen dengan fade/scale keluar (.closing) tanpa
 * bentrok saat elemen dibuka-tutup cepat berulang kali. Hide menunggu
 * transitionend (dengan fallback timer) agar frame terakhir tidak terpotong.
 */
function setSmoothVisible(
  el: HTMLElement,
  visible: boolean,
  closeMs?: number,
  onAfterHide?: () => void,
): void {
  const prev = smoothVisibilityState.get(el) ?? { seq: 0, timer: null }
  prev.cancel?.()
  const nextSeq = prev.seq + 1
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

  const tokens = getMotionTokens()
  const ms = closeMs ?? tokens.exitMs
  if (ms <= 0 || prefersReducedMotion()) {
    el.classList.remove("closing")
    el.classList.add("hidden")
    onAfterHide?.()
    return
  }

  el.classList.add("closing")
  let finished = false
  let timer: ReturnType<typeof setTimeout> | null = null
  function finish(): void {
    if (finished) return
    finished = true
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    el.removeEventListener("transitionend", onEnd)
    const cur = smoothVisibilityState.get(el)
    if (!cur || cur.seq !== nextSeq) return
    cur.timer = null
    cur.cancel = undefined
    el.classList.remove("closing")
    el.classList.add("hidden")
    onAfterHide?.()
  }
  function onEnd(event: TransitionEvent): void {
    if (event.target !== el) return
    if (event.propertyName !== "opacity" && event.propertyName !== "transform") return
    finish()
  }
  timer = setTimeout(finish, Math.max(0, ms + 48))
  const state: SmoothVisibilityState = {
    seq: nextSeq,
    timer,
    cancel: () => {
      finished = true
      if (timer) clearTimeout(timer)
      timer = null
      el.removeEventListener("transitionend", onEnd)
    },
  }
  smoothVisibilityState.set(el, state)
  el.addEventListener("transitionend", onEnd)
}

let activeInlineConfirmCancel: (() => void) | null = null
/** Naik setiap event live/domain/snapshot mengubah state.live; penjaga race meta. */
let liveStateTick = 0

/**
 * Konfirmasi destruktif **di tempat aksi** (flat, tanpa dialog): pemicu diganti
 * pasangan "Batal / <aksi>" lalu dipulihkan apa adanya. Esc = batal, Enter hanya
 * mengonfirmasi bila fokus memang ada di tombol konfirmasi (fail-closed), klik di
 * luar = batal. Fokus kembali ke pemicu setelah batal.
 */
async function inlineConfirm(
  trigger: HTMLElement,
  opts: {
    question: string
    confirmLabel: string
    cancelLabel?: string
    danger?: boolean
  },
): Promise<boolean> {
  const parent = trigger.parentElement
  if (!parent) return false
  // Hanya satu konfirmasi aktif pada satu waktu; buka yang baru = batalkan yang lama.
  activeInlineConfirmCancel?.()
  const nextSibling = trigger.nextSibling
  const wasDisabled = trigger instanceof HTMLButtonElement ? trigger.disabled : false
  const cancelLabel = opts.cancelLabel ?? tr("Batal", "Cancel")
  const wrap = document.createElement("span")
  wrap.className = "inline-confirm"
  wrap.setAttribute("role", "group")
  wrap.setAttribute("aria-label", opts.question)
  wrap.innerHTML =
    `<span class="inline-confirm-q">${escapeHtml(opts.question)}</span>` +
    `<span class="inline-confirm-actions">` +
    `<button type="button" class="btn" data-inline-confirm="no">${escapeHtml(cancelLabel)}</button>` +
    `<button type="button" class="btn ${opts.danger === false ? "primary" : "danger"}" data-inline-confirm="yes">${escapeHtml(opts.confirmLabel)}</button>` +
    `</span>`
  parent.insertBefore(wrap, trigger)
  trigger.remove()

  return new Promise<boolean>((resolve) => {
    let settled = false
    let noBtn: HTMLButtonElement | null = null
    let yesBtn: HTMLButtonElement | null = null
    let observer: MutationObserver | null = null
    const restore = (): void => {
      wrap.remove()
      if (trigger instanceof HTMLButtonElement) trigger.disabled = wasDisabled
      if (!trigger.isConnected) parent.insertBefore(trigger, nextSibling)
    }
    const finish = (confirmed: boolean): void => {
      if (settled) return
      settled = true
      activeInlineConfirmCancel = null
      observer?.disconnect()
      observer = null
      document.removeEventListener("keydown", onKey, true)
      document.removeEventListener("pointerdown", onPointerDown, true)
      restore()
      resolve(confirmed)
      // Pulihkan fokus ke pemicu baik saat batal maupun dikonfirmasi.
      if (trigger.isConnected) {
        try {
          trigger.focus()
        } catch {}
      }
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === "Escape") {
        e.preventDefault()
        e.stopPropagation()
        finish(false)
      } else if (e.key === "Enter" && document.activeElement === yesBtn) {
        e.preventDefault()
        // Jangan biarkan Enter bocor ke hotkey global (mis. keputusan approval).
        e.stopPropagation()
        finish(true)
      }
    }
    const onPointerDown = (e: PointerEvent): void => {
      if (e.target instanceof Node && wrap.contains(e.target)) return
      finish(false)
    }
    noBtn = wrap.querySelector<HTMLButtonElement>('[data-inline-confirm="no"]')
    yesBtn = wrap.querySelector<HTMLButtonElement>('[data-inline-confirm="yes"]')
    noBtn?.addEventListener("click", (e) => {
      e.preventDefault()
      e.stopPropagation()
      finish(false)
    })
    yesBtn?.addEventListener("click", (e) => {
      e.preventDefault()
      e.stopPropagation()
      finish(true)
    })
    activeInlineConfirmCancel = () => finish(false)
    document.addEventListener("keydown", onKey, true)
    document.addEventListener("pointerdown", onPointerDown, true)
    // Repaint pane/sidebar bisa membuang wrap dari dokumen saat konfirmasi masih
    // terbuka; tanpa deteksi ini promise menggantung dan activeInlineConfirmCancel
    // memblokir hotkey global. Batalkan otomatis bila simpul konfirmasi lepas.
    if (typeof MutationObserver !== "undefined" && document.body) {
      observer = new MutationObserver(() => {
        if (!settled && (!wrap.isConnected || !parent.isConnected)) finish(false)
      })
      observer.observe(document.body, { childList: true, subtree: true })
    }
    wrap.scrollIntoView({ block: "nearest" })
    noBtn?.focus()
  })
}

const STORAGE_SIDEBAR_WIDTH = "minicode.desktop.sidebarWidth"
const STORAGE_SIDEBAR_OPEN = "minicode.desktop.sidebarOpen"
const STORAGE_SIDEBAR_AUTO = "minicode.desktop.sidebarAuto"
const STORAGE_PROJECT_ORDER = "minicode.desktop.projectOrder"
/** Slot warna per path proyek; disimpan agar warna tiap folder tidak berubah-ubah. */
const STORAGE_PROJECT_ACCENTS = "minicode.desktop.projectAccents"
/** Riwayat 5 model terakhir yang dipilih di tab Models (JSON array string). */
const STORAGE_RECENT_MODELS = "minicode.desktop.recentModels"
function loadRecentModels(): string[] {
  try {
    return parseRecentModels(localStorage.getItem(STORAGE_RECENT_MODELS))
  } catch {
    return []
  }
}
function persistRecentModels(list: string[]): void {
  try {
    localStorage.setItem(STORAGE_RECENT_MODELS, JSON.stringify(list))
  } catch {}
}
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
let hasLocalNotificationsEnabled = false
let notificationsEnabledPref = true
let notificationsPausedUntilPref = 0

function notificationsAllowedNow(): boolean {
  return notificationsEnabledPref && !(notificationsPausedUntilPref > Date.now())
}

function applyNotificationPrefs(
  prefs: { notificationsEnabled?: boolean; notificationsPausedUntil?: number },
  force = false,
): void {
  if ((force || !hasLocalNotificationsEnabled) && typeof prefs.notificationsEnabled === "boolean") {
    notificationsEnabledPref = prefs.notificationsEnabled
    hasLocalNotificationsEnabled = true
    if (!notificationsEnabledPref) clearNoticeCards()
  }
  if (
    typeof prefs.notificationsPausedUntil === "number" &&
    Number.isFinite(prefs.notificationsPausedUntil)
  ) {
    notificationsPausedUntilPref = Math.max(0, Math.round(prefs.notificationsPausedUntil))
  }
}

function saveNotificationsEnabled(enabled: boolean): void {
  notificationsEnabledPref = enabled
  hasLocalNotificationsEnabled = true
  if (!enabled) clearNoticeCards()
  try {
    void rpc.request.saveUiPrefs({ notificationsEnabled: enabled }).catch(() => {})
  } catch {}
}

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

/** Baca urutan proyek persisten; null = belum pernah disimpan (baseline run pertama). */
function loadProjectOrder(): string[] | null {
  try {
    const raw = localStorage.getItem(STORAGE_PROJECT_ORDER)
    if (!raw) return null
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return null
    return parsed.filter((k): k is string => typeof k === "string" && k.length > 0)
  } catch {
    return null
  }
}

function saveProjectOrder(): void {
  try {
    localStorage.setItem(STORAGE_PROJECT_ORDER, JSON.stringify(projectOrder ?? []))
  } catch {
    // Urutan bukan data kritis: abaikan bila storage privat/penuh.
  }
}

/**
 * Baca slot warna proyek (path → slot). Entri rusak/tak dikenal dibuang agar
 * renderer tidak pernah melukis warna dari data sampah.
 */
function loadProjectAccentSlots(): Record<string, number> {
  try {
    const raw = localStorage.getItem(STORAGE_PROJECT_ACCENTS)
    if (!raw) return {}
    // Bentuk ber-versi maupun legacy diterima (lihat project-accent.ts).
    return parseProjectAccents(JSON.parse(raw) as unknown)
  } catch {
    return {}
  }
}

function saveProjectAccentSlots(): void {
  try {
    localStorage.setItem(STORAGE_PROJECT_ACCENTS, serializeProjectAccents(projectAccentSlots))
  } catch {
    // Warna bukan data kritis: abaikan bila storage privat/penuh.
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
/** Urutan proyek persisten: proyek baru masuk paling atas, drag menggeser posisi. */
let projectOrder: string[] | null = loadProjectOrder()
/** Proyek yang baru disisipkan → diberi animasi settle sekali saat dirender. */
const settlingProjectKeys = new Set<string>()
/**
 * Slot warna per proyek (kunci = path ternormalisasi). Sumber kebenaran warna
 * folder; dipakai sidebar (grup + baris Live) dan aksen turn sesi aktif.
 */
let projectAccentSlots: Record<string, number> = loadProjectAccentSlots()
/** Kunci proyek yang aksennya sedang dipasang di `:root` (banner/footer). */
let activeProjectAccentKey = "\u0000"
/** Kunci himpunan proyek terakhir yang sudah dialokasikan (memo render). */
let accentKeysSig = "\u0000"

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
  const nextLabel = updating ? phaseLabel : ""
  if (elSidebarUpdateLabel.textContent !== nextLabel) {
    elSidebarUpdateLabel.textContent = nextLabel
    // Label bergulir, bukan ditukar seketika. Restart animasi dengan pola yang sama
    // seperti `.sb-group-settle`; reduce-motion mematikannya lewat override global.
    elSidebarUpdateLabel.classList.remove("phase-roll")
    void elSidebarUpdateLabel.offsetWidth
    if (nextLabel) elSidebarUpdateLabel.classList.add("phase-roll")
  }

  const icon = elSidebarUpdate.querySelector<HTMLElement>(".bi-icon")
  if (icon) {
    const nextIcon = updating ? "bi-arrow-repeat spin" : "bi-arrow-down-circle"
    const cls = `bi bi-icon ${nextIcon}`
    if (icon.className !== cls) icon.className = cls
  }
}

function describeDesktopUpdate(isEn: boolean): {
  meta: string
  tone: string
  canCheck: boolean
} {
  const base = describeUpdateStatus(desktopUpdateStatus, isEn)
  return { meta: `MiniCode Desktop · ${base.meta}`, tone: base.tone, canCheck: base.canCheck }
}

function syncSettingsAppVersionUi(): void {
  if (activeModal?.kind !== "settings" || activeModal.tab !== "workspace") return
  const versionEl = elModalBackdrop.querySelector<HTMLElement>("#settings-app-version")
  if (versionEl) {
    versionEl.textContent = formatDesktopAppVersion(desktopAppVersion || desktopUpdateStatus.currentVersion)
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

function syncSidebarToggleLabel(): void {
  const isEn = state.lang === "en"
  const expanded = sidebarOpen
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
}

function syncStaticLangUi(): void {
  const isEn = state.lang === "en"
  document.documentElement.lang = isEn ? "en" : "id"
  syncSidebarToggleLabel()
  elComposer.placeholder = isEn
    ? "Type a message or @file..."
    : "Ketik pesan atau @file..."
  const sbSearch = document.getElementById("sb-search") as HTMLInputElement | null
  if (sbSearch) {
    sbSearch.placeholder = isEn ? "Search sessions..." : "Cari sesi..."
  }
  elSidebarHeadLabel.textContent = isEn ? "Projects" : "Proyek"
  const searchTitle = isEn ? "Search sessions" : "Cari sesi"
  elSidebarSearchToggle.title = searchTitle
  elSidebarSearchToggle.setAttribute("aria-label", searchTitle)
  elSidebarSearchToggle.setAttribute("aria-expanded", String(sidebarSearchOpen))
  elSidebarSearch.setAttribute("aria-label", searchTitle)
  const searchIcon = elSidebarSearchToggle.querySelector<HTMLElement>(".bi-icon")
  if (searchIcon) {
    searchIcon.className = "bi bi-icon bi-search"
  }
  elSidebarAddProject.title = isEn ? "Add project folder (Ctrl+Shift+O)" : "Tambah folder proyek (Ctrl+Shift+O)"
  elSidebarAddProject.setAttribute("aria-label", isEn ? "Add project folder" : "Tambah folder proyek")
  const tbNewSess = document.getElementById("tb-new-session") as HTMLButtonElement | null
  if (tbNewSess) {
    tbNewSess.title = isEn ? "Start new session" : "Mulai sesi baru"
    tbNewSess.setAttribute("aria-label", isEn ? "New session" : "Sesi baru")
  }
  elSidebarSessions.setAttribute("aria-label", isEn ? "Projects" : "Proyek")
  const noticeCards = document.getElementById("notice-cards")
  if (noticeCards) noticeCards.setAttribute("aria-label", isEn ? "Notifications" : "Notifikasi")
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
      ? "Attach file or folder (or Ctrl+V screenshot)"
      : "Lampirkan file atau folder (atau Ctrl+V screenshot)"
    attachBtn.setAttribute("aria-label", isEn ? "Attach file or folder" : "Lampirkan file atau folder")
  }
  $("f-workmode").title = isEn ? "Switch WorkMode (Tab)" : "Ganti WorkMode (Tab)"
  elComposer.setAttribute("aria-label", isEn ? "Message composer" : "Kolom pesan")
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
  updateWindowMaxBtn(windowMaximized)
  const sbSettings = document.getElementById("sb-settings")
  if (sbSettings) {
    sbSettings.title = isEn ? "Settings (Ctrl+,)" : "Pengaturan (Ctrl+,)"
    sbSettings.setAttribute("aria-label", isEn ? "Settings" : "Pengaturan")
    const sbSettingsLabel = sbSettings.querySelector("span")
    if (sbSettingsLabel) sbSettingsLabel.textContent = isEn ? "Settings" : "Pengaturan"
  }
  const tbSettings = document.getElementById("tb-settings")
  if (tbSettings) {
    tbSettings.title = isEn ? "Settings (Ctrl+,)" : "Pengaturan (Ctrl+,)"
    tbSettings.setAttribute("aria-label", isEn ? "Settings" : "Pengaturan")
  }
  const liveHeadLabel = elSidebarLive.querySelector<HTMLElement>(".sb-group-title")
  if (liveHeadLabel) liveHeadLabel.textContent = isEn ? "Live" : "Berjalan"
  footerHtmlCache.clear()
  lastSendStopMode = ""
  lastFooterSig = ""
  lastSidebarSig = ""
  syncDesktopUpdateButton()
  syncBootSplashCopy()
  renderOutageBanner()
  renderFailureBanner()
  renderWatchBanner()
  renderRunningBanner()
}

function scheduleLiveRender(scrollToBottom: boolean, urgent = false): void {
  if (scrollToBottom) pendingLiveScroll = true
  if (urgent && liveRenderTimer !== null) {
    clearTimeout(liveRenderTimer)
    liveRenderTimer = null
    liveRenderScheduled = false
  }
  if (liveRenderScheduled) return
  liveRenderScheduled = true
  const flush = () => {
    liveRenderScheduled = false
    const startedAt = nowMs()
    // Jangan bertarung dengan user: baru saja scroll ke atas (<1.2s) → skip snap;
    // follow otomatis pulih saat ia kembali ke bottom (takeover di-reset listener).
    // Snap EKSPLISIT (kirim prompt / pindah sesi → pendingLiveScroll) selalu menang.
    const recentlyTookOver = Date.now() - userScrollTakeoverAt < 1_200
    const shouldScroll = pendingLiveScroll || (!recentlyTookOver && isNearBottom())
    pendingLiveScroll = false
    renderTranscript(shouldScroll)
    renderFooter()
    renderOutageBanner()
    const endedAt = nowMs()
    liveRenderMinGapMs = nextLiveRenderMinGapMs(endedAt - startedAt, liveRenderMinGapMs)
    liveRenderLastEndAt = endedAt
  }
  const scheduleFrame = () => {
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(flush)
    } else {
      flush()
    }
  }
  if (urgent) {
    scheduleFrame()
    return
  }
  const wait = liveRenderMinGapMs > 0 ? liveRenderLastEndAt + liveRenderMinGapMs - nowMs() : 0
  if (wait > 0) {
    liveRenderTimer = setTimeout(() => {
      liveRenderTimer = null
      scheduleFrame()
    }, Math.ceil(wait))
    return
  }
  scheduleFrame()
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
      attentionOpen: ({ sid }) => openAttentionSession(sid),
      uiPrefsChanged: (prefs) => {
        applyNotificationPrefs(prefs, true)
        if (activeModal?.kind === "settings" && activeModal.tab === "workspace") {
          renderSettingsPane("workspace", true, true)
        }
      },
      daemonStatus: (info) => {
        const wasRunning = state.live?.runState.status === "RUNNING"
        markDaemonDisconnectedInStore(state, info)
        // Daemon restart = generasi baru: approval/ask milik proses lama tak punya
        // waiter lagi dan broker tidak menyiarkan settle, jadi bersihkan di sini.
        const incarnation = info.incarnation ?? null
        resetRuntimePendingOnDaemonRestart(state, lastDaemonIncarnation, incarnation)
        if (incarnation) lastDaemonIncarnation = incarnation
        const connectedNow = Boolean(info.alive && info.connected)
        if (connectedNow && !lastDaemonConnected) {
          // Event approval/ask ephemeral: setelah tersambung lagi, tanya broker
          // supaya dialog yang terlewat saat putus tetap muncul.
          void reconcileRuntimePending()
        }
        lastDaemonConnected = connectedNow
        scheduleAttentionPush()
        if (activeModal?.kind === "settings" && activeModal.tab === "workspace") {
          renderSettingsPane("workspace", true, true)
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
        const terminalTurnEvent =
          ev?.type === "turn.completed" || ev?.type === "turn.failed" || ev?.type === "turn.cancelled"
        applyDomainEventToStore(state, p.seq, p.provenance, p.event)
        liveStateTick += 1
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
          // Hasil turn sesi aktif tetap dicatat bila jendela tidak fokus:
          // pengguna belum benar-benar "melihat" hasilnya.
          if (ev && (ev.type === "turn.completed" || ev.type === "turn.failed")) {
            const turn = state.turns.find((item) => item.turnId === ev.turnId)
            const durationMs =
              typeof turn?.durationMs === "number"
                ? turn.durationMs
                : typeof turn?.endedAt === "number"
                  ? Math.max(0, turn.endedAt - turn.startedAt)
                  : null
            noteTurnOutcome(
              p.sid,
              ev.type === "turn.failed" ? "failed" : "completed",
              `turn:${ev.turnId ?? 0}`,
              durationMs,
            )
          }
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
            ev?.type === "turn.cancelled" ||
            ev?.type === "turn.continued"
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
          scheduleLiveRender(isNearBottom(), terminalTurnEvent)
        }
      },
      replayBatch: (p) => {
        const activeSid = state.pendingSid ?? state.live?.sid
        if (activeSid && p.sid !== activeSid) return
        applyReplayBatchToStore(state, p.events)
        liveStateTick += 1
      },
      streamPhase: (p) => {
        const activeSid = state.pendingSid ?? state.live?.sid
        if (activeSid && p.sid !== activeSid) return
        const settled = setStreamPhase(state, p.phase)
        if (settled && activeSid) {
          // Turn yang selesai selama replay tidak sempat dicatat di handler
          // `domainEvent` (fase masih replay). Catat sekarang supaya penanda
          // dan toast tidak hilang, lalu render ulang baris sesi.
          noteTurnOutcome(activeSid, settled.status, `turn:${settled.turnId}`, null)
          renderSidebarSessionsList()
        }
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
        liveStateTick += 1
        if (
          d.textDelta ||
          d.thinkingDelta ||
          d.progress ||
          d.retry ||
          d.metrics ||
          d.notice ||
          d.attempt
        ) {
          scheduleLiveRender(isNearBottom())
        }
      },
      approvalRequested: (a) => {
        addRuntimeApproval(state, a)
        scheduleAttentionPush()
        if (attentionIsFocused() && !attentionSessionViewed(a.sid)) {
          pushNoticeCard({ id: `card:approval:${a.approvalId}`, sid: a.sid, kind: "approval" })
        }
        const activeSid = state.pendingSid ?? state.live?.sid
        if (activeSid && a.sid === activeSid) renderRuntimeDialogs()
        else renderSidebarSessionsList()
      },
      approvalSettled: (p) => {
        settleRuntimeApproval(state, p.approvalId)
        scheduleAttentionPush()
        const activeSid = state.pendingSid ?? state.live?.sid
        if (!activeSid || p.sid === activeSid) renderRuntimeDialogs()
        renderSidebarSessionsList()
      },
      askRequested: (a) => {
        addRuntimeAsk(state, a)
        scheduleAttentionPush()
        if (attentionIsFocused() && !attentionSessionViewed(a.sid)) {
          pushNoticeCard({ id: `card:ask:${a.askId}`, sid: a.sid, kind: "ask" })
        }
        const activeSid = state.pendingSid ?? state.live?.sid
        if (activeSid && a.sid === activeSid) renderRuntimeDialogs()
        else renderSidebarSessionsList()
      },
      askSettled: (p) => {
        settleRuntimeAsk(state, p.askId)
        scheduleAttentionPush()
        const activeSid = state.pendingSid ?? state.live?.sid
        if (!activeSid || p.sid === activeSid) renderRuntimeDialogs()
        renderSidebarSessionsList()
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
          scheduleSidebarRefresh()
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

/** Ringkasan kerja nyata saat ini (sumber bersama dot footer, chip, & Settings). */
// Memo hasil hitung "real work" untuk footer: renderFooter dipanggil tiap
// flush live, sedangkan daftar sesi + status berubah jarang.
let realWorkMemoKey: unknown[] | null = null
let realWorkMemoValue: ReturnType<typeof countRealWork> | null = null

function currentRealWork() {
  const curSid = state.live?.sid ?? ""
  const hosted = cachedSessions?.hosted ?? []
  const memoKey = [
    curSid,
    state.live?.runState.status ?? "",
    state.readOnlyWatch?.mode ?? "",
    state.readOnlyWatch?.running ?? false,
    cachedSessions,
  ]
  if (
    realWorkMemoValue &&
    realWorkMemoKey &&
    realWorkMemoKey.length === memoKey.length &&
    memoKey.every((v, i) => v === realWorkMemoKey![i])
  ) {
    return realWorkMemoValue
  }
  realWorkMemoKey = memoKey
  const hostedSids = new Set(hosted.map((h) => h.sid))
  // Sesi berjalan di proyek lain / dipegang CLI hanya terlihat di
  // `stored.activeOwner` — tanpa ikut dihitung, chip footer diam sementara
  // section Live menampilkan run tersebut (dua sumber tidak sinkron).
  const externalRunning = (cachedSessions?.stored ?? [])
    .filter(
      (s) =>
        Boolean(
          s.activeOwner?.alive && s.activeOwner.source === "cli" && s.activeOwner.running,
        ) && !hostedSids.has(s.sid),
    )
    .map((s) => s.sid)
  const computed = countRealWork({
    curSid,
    currentRunning:
      state.live?.runState.status === "RUNNING" ||
      (state.readOnlyWatch?.mode === "cli-active" && state.readOnlyWatch.running === true),
    hosted,
    externalRunning,
  })
  realWorkMemoValue = computed
  return computed
}

function isNearBottom(): boolean {
  return elTranscript.scrollHeight - elTranscript.scrollTop - elTranscript.clientHeight < 60
}

function updateScrollBottomBtn(distOverride?: number): void {
  const dist =
    distOverride ?? elTranscript.scrollHeight - elTranscript.scrollTop - elTranscript.clientHeight
  const dropdownHidden =
    elDropdown.classList.contains("hidden") || elDropdown.classList.contains("closing")
  const canShow = state.turns.length > 0 && dist > 120 && dropdownHidden
  setSmoothVisible(elScrollBottom, canShow, getMotionTokens().fastMs)
  elScrollBottom.classList.toggle("running", canShow && state.live?.runState.status === "RUNNING")
  // Status running transkrip dipakai CSS/alat bantu; tulis hanya saat berubah agar
  // scroll event tidak memicu invalidasi style tiap frame.
  const runAttr = state.live?.runState.status === "RUNNING" ? "running" : "idle"
  if (elTranscript.dataset.run !== runAttr) elTranscript.dataset.run = runAttr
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

function noticeCardSpec(kind: NoticeCardKind): { text: string } {
  if (kind === "failed") return { text: tr("Gagal", "Failed") }
  if (kind === "ask") return { text: tr("Pertanyaan", "Question") }
  if (kind === "approval") return { text: tr("Persetujuan", "Approval") }
  return { text: tr("Selesai", "Done") }
}

function clearNoticeCards(): void {
  for (const id of [...noticeCardEls.keys()]) dismissNoticeCard(id)
}

function dismissNoticeCard(id: string): void {
  const entry = noticeCardEls.get(id)
  if (!entry) return
  clearTimeout(entry.timer)
  noticeCardEls.delete(id)
  const el = entry.el
  if (prefersReducedMotion() || !el.isConnected) {
    el.remove()
    return
  }
  el.classList.add("closing")
  let removed = false
  const remove = (): void => {
    if (removed) return
    removed = true
    el.remove()
  }
  el.addEventListener("transitionend", (e) => {
    if (e.target === el && e.propertyName === "opacity") remove()
  })
  setTimeout(remove, getMotionTokens().exitMs + 60)
}

/** Satu kartu minimal: teks saja — header "minicode" + status. */
function pushNoticeCard(input: { id: string; sid: string; kind: NoticeCardKind }): void {
  if (!notificationsAllowedNow() || !elNoticeCards || noticeCardEls.has(input.id)) return
  if (noticeCardEls.size >= NOTICE_CARD_LIMIT) {
    const oldest = noticeCardEls.keys().next().value
    if (oldest) dismissNoticeCard(oldest)
  }
  const spec = noticeCardSpec(input.kind)
  const card = document.createElement("button")
  card.type = "button"
  card.className = "notice-card"
  card.dataset.noticeId = input.id
  card.dataset.noticeSid = input.sid
  card.innerHTML =
    `<span class="notice-card-head">minicode</span>` +
    `<span class="notice-card-body">${escapeHtml(spec.text)}</span>`
  elNoticeCards.appendChild(card)
  const ttl = input.kind === "ask" || input.kind === "approval" ? 7_000 : 5_000
  const timer = setTimeout(() => dismissNoticeCard(input.id), ttl)
  noticeCardEls.set(input.id, { el: card, timer })
}

function openAttentionSession(sid: string): void {
  if (!sid) return
  const active = state.pendingSid ?? state.live?.sid
  if (active === sid) {
    if (activeModal) {
      activeModal = null
      renderModal()
    }
    renderRuntimeDialogs()
    return
  }
  if (activeModal) {
    activeModal = null
    renderModal()
  }
  void openSessionFromSidebar(sid)
}

elNoticeCards.addEventListener("click", (e) => {
  const card = (e.target as HTMLElement | null)?.closest<HTMLElement>(".notice-card")
  if (!card) return
  const id = card.dataset.noticeId ?? ""
  const sid = card.dataset.noticeSid ?? ""
  dismissNoticeCard(id)
  openAttentionSession(sid)
})

/** Modal (settings/history atau dialog runtime) sedang menutupi layar. */
function isModalOverlayOpen(): boolean {
  return activeModal !== null || state.pendingApprovals.length > 0 || state.pendingAsks.length > 0
}

function clearToastLayerAnchor(layer: HTMLElement): void {
  layer.classList.remove("is-modal-anchored")
  layer.style.removeProperty("--toast-bottom")
  layer.style.removeProperty("--toast-max-w")
}

/** Tempel toast di dalam modal ber-header (Settings/history), bukan di dasar jendela. */
function positionToastLayer(layer: HTMLElement): void {
  const modal =
    (activeModal ? elModalBackdrop.querySelector<HTMLElement>(".modal") : null) ??
    (!elRuntimeBackdrop.classList.contains("hidden")
      ? elRuntimeBackdrop.querySelector<HTMLElement>(".modal")
      : null)
  const rect = modal?.getBoundingClientRect()
  if (!modal || !modal.querySelector(".modal-head") || !rect || rect.width <= 0 || rect.height <= 0) {
    clearToastLayerAnchor(layer)
    return
  }
  layer.classList.add("is-modal-anchored")
  layer.style.setProperty(
    "--toast-bottom",
    `${Math.max(8, Math.round(window.innerHeight - rect.bottom + 12))}px`,
  )
  layer.style.setProperty("--toast-max-w", `${Math.max(220, Math.round(rect.width - 24))}px`)
}

/**
 * Peringatan modal: satu permukaan saja. Selama overlay modal terbuka,
 * #running-banner disembunyikan (lihat renderRunningBanner) dan notice aktif
 * dicerminkan ke #toast-layer di atas backdrop, ditempel di dalam modal
 * ber-header agar tidak jauh di dasar jendela. Di luar modal layer
 * disembunyikan dan notice kembali ke #running-banner.
 */
function syncToastLayer(): void {
  const layer = document.getElementById("toast-layer")
  if (!layer) return
  const overlayOpen = isModalOverlayOpen()
  const overlayChanged = overlayOpen !== lastToastOverlayOpen
  lastToastOverlayOpen = overlayOpen
  const notice = activeStatusNotice
  const show = notice !== null && overlayOpen
  if (show) {
    setSmoothVisible(layer, true, getMotionTokens().exitMs)
    positionToastLayer(layer)
    const sig = `${notice!.id}:${notice!.tone}:${notice!.msg}`
    layer.dataset.tone = notice!.tone
    if (layer.dataset.sig !== sig) {
      layer.dataset.sig = sig
      layer.innerHTML = `${noticeIconForTone(notice!.tone)}<span>${escapeHtml(notice!.msg)}</span>`
    }
  } else {
    setSmoothVisible(layer, false, getMotionTokens().exitMs, () => {
      if (activeStatusNotice !== null && isModalOverlayOpen()) return
      clearToastLayerAnchor(layer)
      if (layer.innerHTML) layer.innerHTML = ""
      layer.removeAttribute("data-tone")
      delete layer.dataset.sig
    })
  }
  if (overlayChanged) renderRunningBanner()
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
    syncToastLayer()
  }, ms)
  renderRunningBanner()
  syncToastLayer()
}

/** Tampilkan pesan error/kegagalan yang sudah diringkas menjadi bahasa sederhana. */
function toastError(err: unknown, fallback?: string, ms = 4_500): void {
  const friendly = formatFriendlyError(err, { lang: state.lang, fallback })
  const text = friendly.hint ? `${friendly.summary} — ${friendly.hint}` : friendly.summary
  showToast(text, ms, "error")
}

/** K1: tanpa turn → langsung; dengan turn → tampilkan dua pilihan inline. */
async function requestDesktopUpdateInstall(): Promise<void> {
  if (desktopUpdateStatus.state !== "available") return
  if (state.live?.runState.status === "RUNNING") {
    updateChoiceOpen = true
    if (activeModal?.kind === "settings") renderSettingsPane("workspace", true)
    return
  }
  await installDesktopUpdateFromUi()
}

/** "Nanti": pasang otomatis saat turn selesai (dipanggil dari renderFooter). */
function maybeInstallPendingUpdate(): void {
  if (!updateInstallPendingAfterIdle) return
  if (desktopUpdateStatus.state !== "available") {
    updateInstallPendingAfterIdle = false
    return
  }
  if (state.live?.runState.status === "RUNNING") return
  updateInstallPendingAfterIdle = false
  void installDesktopUpdateFromUi()
}

async function installDesktopUpdateFromUi(): Promise<void> {  if (desktopUpdateStatus.state !== "available") return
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
    setSmoothVisible(elOutageBanner, false, getMotionTokens().fastMs, () => {
      elOutageBanner.innerHTML = ""
      delete elOutageBanner.dataset.outageShell
    })
    if (outageTickTimer) {
      clearInterval(outageTickTimer)
      outageTickTimer = null
    }
    if (hadBanner) renderRunningBanner()
    return
  }
  const { main, hint } = formatRetryBanner(rt, Date.now(), state.lang)
  // Shell (ikon + tombol) dibangun sekali per bahasa; tick berikutnya hanya
  // memperbarui teks hitung mundur. Membangun ulang tombol tiap detik membuat
  // fokus keyboard hilang dan banner tampak berkedip.
  const shell = state.lang === "en" ? "en" : "id"
  if (elOutageBanner.dataset.outageShell !== shell) {
    elOutageBanner.dataset.outageShell = shell
    elOutageBanner.innerHTML =
      `<span class="outage-banner-main">${biIcon("exclamation-triangle")}<span data-outage-main></span></span>` +
      `<span class="outage-banner-actions"><span class="f-meta" data-outage-hint></span>` +
      `<button type="button" class="banner-action-btn" data-outage-stop>${biIcon("stop-circle")}<span>${escapeHtml(tr("Hentikan", "Stop"))}</span></button></span>`
    const stopBtn = elOutageBanner.querySelector<HTMLButtonElement>("[data-outage-stop]")
    if (stopBtn) {
      stopBtn.onclick = () => {
        void requestStopActiveRun()
      }
    }
  }
  const outageMainEl = elOutageBanner.querySelector<HTMLElement>("[data-outage-main]")
  if (outageMainEl && outageMainEl.textContent !== main) outageMainEl.textContent = main
  const outageHintEl = elOutageBanner.querySelector<HTMLElement>("[data-outage-hint]")
  if (outageHintEl && outageHintEl.textContent !== hint) outageHintEl.textContent = hint
  setSmoothVisible(elOutageBanner, true, getMotionTokens().fastMs)
  if (!outageTickTimer) {
    outageTickTimer = setInterval(() => renderOutageBanner(), 1_000)
  }
}

function renderFailureBanner(): void {
  const fb = state.failureBanner
  if (!fb || !fb.message.trim()) {
    setSmoothVisible(elFailureBanner, false, getMotionTokens().fastMs, () => {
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
  setSmoothVisible(elFailureBanner, true, getMotionTokens().fastMs)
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
    setSmoothVisible(elWatchBanner, false, getMotionTokens().fastMs, () => {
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
        const confirmed = await inlineConfirm(elStop, {
          question: isEn ? `Stop CLI (PID ${targetPid})?` : `Hentikan CLI (PID ${targetPid})?`,
          confirmLabel: isEn ? "Take over" : "Ambil alih",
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
  setSmoothVisible(elWatchBanner, true, getMotionTokens().fastMs)
}

/**
 * Slot tunggal di atas composer untuk status proses berjalan & notifikasi sekilas.
 * Notifikasi sekilas menggantikan sementara status running selama TTL-nya, lalu
 * kembali ke status running + timer akurat tanpa mereset animasi shimmer tiap detik.
 */
function renderRunningBanner(): void {
  if (isModalOverlayOpen()) {
    if (!elRunningBanner.classList.contains("hidden") || elRunningBanner.dataset.sig) {
      elRunningBanner.classList.add("hidden")
      elRunningBanner.classList.remove("running-banner--notice")
      elRunningBanner.innerHTML = ""
      delete elRunningBanner.dataset.sig
    }
    return
  }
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
      delete elRunningBanner.dataset.runningLabel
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
      delete elRunningBanner.dataset.runningLabel
    }
    elRunningBanner.classList.remove("hidden")
    return
  }
  const sig = `running:${view.label}:${view.startedAt}`
  if (elRunningBanner.dataset.sig !== sig) {
    const prevLabel = elRunningBanner.dataset.runningLabel ?? ""
    const labelChanged = prevLabel !== view.label
    elRunningBanner.classList.remove("running-banner--notice")
    const durHtml =
      view.startedAt > 0
        ? `<span class="running-banner-dur" data-seg-timer="${view.startedAt}">${formatElapsed(Math.max(0, Date.now() - view.startedAt))}</span>`
        : ""
    elRunningBanner.innerHTML = `<span class="running-banner-text">${escapeHtml(view.label)}</span>${durHtml}`
    elRunningBanner.dataset.sig = sig
    elRunningBanner.dataset.runningLabel = view.label
    if (labelChanged && view.label && !prefersReducedMotion()) {
      const labelEl = elRunningBanner.querySelector<HTMLElement>(".running-banner-text")
      if (labelEl) {
        const typed = wrapTypewriterTextNodes(labelEl)
        if (typed.units > 0) {
          enqueueStreamTypewriter(labelEl, typed.unitNodes)
        }
      }
    }
  }
  elRunningBanner.classList.remove("hidden")
}

function syncTurnTimer(): void {
  const running =
    state.live?.runState.status === "RUNNING" ||
    (state.readOnlyWatch?.mode === "cli-active" && state.readOnlyWatch.running === true)
  if (running && !turnTickTimer) {
    turnTickTimer = setInterval(() => {
      // Patch teks waktu saja. Dulu tiap detik memanggil renderFooter() penuh yang
      // membaca elFooter.clientWidth (memaksa layout) — cukup untuk membuat satu
      // frame tersendat tiap detik selama streaming. Footer disegarkan oleh event
      // dan poll; banner tetap punya signature sendiri di sini.
      renderRunningBanner()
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
  // Nama tampil dirapikan ("minicode-core" → "Minicode Core"), bukan segmen mentah.
  const name = projectDisplayName(norm) || parts[parts.length - 1] || norm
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

/** Mode legacy (unrestricted/allow-all/allowlist/plan) dinormalisasi ke permukaan
 *  ASK/AUTO yang berlaku; Desktop footer hanya punya dua mode itu. */
function normalizeDesktopPermissionMode(pm: string): "auto" | "ask" {
  const m = (pm ?? "").trim().toLowerCase()
  // Default permukaan adalah ASK. Hanya AUTO eksplisit (atau profil privileged
  // warisan) yang ditampilkan sebagai AUTO; nilai kosong/legacy aman ke ASK.
  return m === "auto" || m === "unrestricted" || m === "allow-all" ? "auto" : "ask"
}

function permissionModeLabel(pm: string): string {
  return normalizeDesktopPermissionMode(pm) === "ask" ? tr("Tanya", "Ask") : tr("Otomatis", "Auto")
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
  fWm.title = tr("Ganti mode kerja (Tab)", "Switch work mode (Tab)")
  fWm.setAttribute("aria-label", tr(`Mode kerja: ${workModeLabel}`, `Work mode: ${workModeLabel}`))
  fWm.classList.toggle("build", wm === "BUILD")

  const fModel = $("f-model")
  const rawModel = state.live?.model || ""
  const modelDisplay = formatModelDisplay(rawModel, cachedMeta?.providers)
  // Footer cukup nama model saja (tanpa nama router/provider) agar tidak melebar;
  // ikon brand terdeteksi otomatis dari Lobe Icons, fallback ke robot bila tak dikenal.
  const modelIconHtml = renderModelBrandIconHtml(rawModel, cachedMeta?.providers, 14) ?? biIcon("robot")
  setCachedInnerHtml("f-model", fModel, `${modelIconHtml}<span class="f-btn-label">${escapeHtml(modelDisplay.modelLabel)}</span>`)
  const modelTitle = rawModel || "no-model"
  if (fModel.title !== modelTitle) fModel.title = modelTitle

  const work = currentRealWork()
  const bgRunningCount = work.backgroundSessions
  const fBg = $("f-bg")
  if (bgRunningCount > 0) {
    fBg.classList.remove("hidden")
    const bgLabel =
      state.lang === "en"
        ? bgRunningCount === 1
          ? "1 background session"
          : `${bgRunningCount} background sessions`
        : bgRunningCount === 1
          ? "1 sesi latar"
          : `${bgRunningCount} sesi latar`
    // Footer responsif: cukup angka + ikon (urutan N lalu ikon); label lengkap
    // tetap di title/aria-label agar tidak memakan ruang footer sempit.
    setCachedInnerHtml(
      "f-bg",
      fBg,
      `<span id="f-bg-count" class="f-bg-count">${bgRunningCount}</span>${biIcon("arrow-repeat")}`,
    )
    const bgAria =
      bgRunningCount === 1
        ? tr(`${bgLabel} · buka sesi latar`, `${bgLabel} · open background session`)
        : tr(`${bgLabel} · buka daftar sesi latar`, `${bgLabel} · open background session list`)
    fBg.setAttribute("aria-label", bgAria)
    fBg.title = bgAria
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

  const pm = state.live?.permissionMode ?? "ask"
  const pmLabel = permissionModeLabel(pm)
  const fPermissionMode = $("f-permmode")
  fPermissionMode.classList.remove("unrestricted")
  setCachedInnerHtml("f-permmode", fPermissionMode, escapeHtml(pmLabel))
  fPermissionMode.title = tr("Ganti mode akses alat (Shift+Tab)", "Change tool access mode (Shift+Tab)")
  fPermissionMode.setAttribute("aria-label", tr(`Akses alat: ${pmLabel}`, `Tool access: ${pmLabel}`))

  renderSendStopBtn()
  // "Nanti" pada pembaruan: pasang otomatis begitu tidak ada turn berjalan.
  maybeInstallPendingUpdate()
  // Jangan baca clientWidth di sini: renderFooter dipanggil tiap frame streaming,
  // dan pembacaan setelah mutasi DOM memaksa layout. ResizeObserver(elFooter) +
  // resize/sidebar sudah memanggil layoutResponsiveFooter saat lebar berubah.
  const footerSig = `${running ? 1 : 0}|${wm}|${modelDisplay.modelLabel}|${bgRunningCount}|${ctxText}|${pmLabel}`
  if (footerSig !== lastFooterSig) {
    lastFooterSig = footerSig
    layoutResponsiveFooter()
  }
}

function updateWindowMaxBtn(maximized: boolean): void {
  windowMaximized = maximized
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

const SIDEBAR_PAD_MIN = 8
const SIDEBAR_PAD_MAX = 10

/** Cermin `padding: clamp(8px, 1.2vw, 10px)` di styles.css (tanpa baca style). */
function sidebarPad(windowWidth: number): number {
  return Math.min(SIDEBAR_PAD_MAX, Math.max(SIDEBAR_PAD_MIN, windowWidth * 0.012))
}

function applySidebarWidth(width: number, windowWidth = window.innerWidth): void {
  const clamped = clampSidebarWidth(width, windowWidth)
  elSidebar.style.setProperty("--sidebar-width", `${clamped}px`)
  // Lebar isi dipatok ke lebar akhir: selama animasi buka/tutup, anak-anak
  // sidebar tidak ikut menyempit (teks tak dipotong ulang, tombol tak melompat).
  elSidebar.style.setProperty(
    "--sb-content-w",
    `${Math.max(0, Math.round(clamped - 2 * sidebarPad(windowWidth)))}px`,
  )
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
  const collapsed = !expanded
  if (collapsed && elSidebar.contains(document.activeElement)) {
    elSidebarToggle.focus()
  }
  elSidebar.classList.toggle("collapsed", collapsed)
  elSidebar.toggleAttribute("inert", collapsed)
  if (collapsed) elSidebar.setAttribute("aria-hidden", "true")
  else elSidebar.removeAttribute("aria-hidden")
  syncSidebarToggleLabel()
  const toggleIcon = elSidebarToggle.querySelector(".bi-icon")
  if (toggleIcon) {
    // Ikon panel (bukan panah) agar tombol terbaca sebagai kontrol sidebar.
    toggleIcon.className = "bi bi-icon bi-layout-sidebar"
  }
  elTbNewSession.classList.toggle("hidden", expanded)
  elTbSettings.classList.toggle("hidden", expanded)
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

function findSidebarSessionButtons(sid: string): HTMLElement[] {
  const selector = `.sb-sess-open[data-sb-sid="${CSS.escape(sid)}"]`
  return [
    ...elSidebarSessions.querySelectorAll<HTMLElement>(selector),
    ...elSidebarLiveList.querySelectorAll<HTMLElement>(selector),
  ]
}

function syncSidebarSessionLoadProgress(): void {
  if (!sidebarLoadSid) return
  const clamped = Math.max(0, Math.min(1, sidebarLoadProgress))
  const value = String(Math.round(clamped * 100))
  const rows = new Set<HTMLElement>()
  for (const btn of findSidebarSessionButtons(sidebarLoadSid)) {
    const row = btn.closest<HTMLElement>(".sb-sess-item")
    if (row) rows.add(row)
    const bar = btn.querySelector<HTMLElement>(".sb-sess-loading")
    if (bar) bar.setAttribute("aria-valuenow", value)
  }
  for (const row of rows) row.style.setProperty("--sess-load-progress", String(clamped))
}

function setSidebarLoadingTarget(target: { sid?: string; projectKey?: string } | null): void {
  loadingSidebarTarget = target
  const desired = new Set<HTMLElement>()
  if (target?.sid) {
    for (const btn of findSidebarSessionButtons(target.sid)) {
      const row = btn.closest<HTMLElement>(".sb-sess-item")
      if (row) desired.add(row)
    }
  } else if (target?.projectKey) {
    for (const grp of elSidebarSessions.querySelectorAll<HTMLElement>(".sb-group[data-project-key]")) {
      if (grp.dataset.projectKey === target.projectKey) desired.add(grp)
    }
  }
  for (const el of elSidebarSessions.querySelectorAll<HTMLElement>(".sb-sess-item.loading, .sb-group.loading")) {
    if (!desired.has(el)) el.classList.remove("loading")
  }
  for (const el of elSidebarLiveList.querySelectorAll<HTMLElement>(".sb-sess-item.loading")) {
    if (!desired.has(el)) el.classList.remove("loading")
  }
  for (const el of desired) {
    if (!el.classList.contains("loading")) el.classList.add("loading")
  }
  if (target?.sid) syncSidebarSessionLoadProgress()
}

/** Loading pindah sesi: garis di nama sesi merambat ke 90%, lalu 100% setelah render. */
function beginSidebarSessionLoad(sid: string): void {
  if (sidebarLoadRampTimer !== null) {
    window.clearInterval(sidebarLoadRampTimer)
    sidebarLoadRampTimer = null
  }
  if (sidebarLoadHoldTimer !== null) {
    window.clearTimeout(sidebarLoadHoldTimer)
    sidebarLoadHoldTimer = null
  }
  sidebarLoadSid = sid
  sidebarLoadProgress = 0.06
  sidebarLoadSnapshotApplied = false
  sidebarLoadFinishScheduled = false
  setSidebarLoadingTarget({ sid })
  sidebarLoadRampTimer = window.setInterval(() => {
    if (!sidebarLoadSid || sidebarLoadFinishScheduled) return
    const remaining = 0.92 - sidebarLoadProgress
    if (remaining <= 0.002) return
    sidebarLoadProgress = Math.min(0.92, sidebarLoadProgress + remaining * 0.16)
    syncSidebarSessionLoadProgress()
  }, 90)
}

function markSidebarSessionLoadSnapshotApplied(sid: string): void {
  if (sidebarLoadSid === sid) sidebarLoadSnapshotApplied = true
}

function notifyTranscriptRenderedForSidebarLoad(sid: string | null): void {
  if (!sid || sidebarLoadSid !== sid || !sidebarLoadSnapshotApplied) return
  finishSidebarSessionLoad(sid)
}

function finishSidebarSessionLoad(sid: string): void {
  if (sidebarLoadSid !== sid || !sidebarLoadSnapshotApplied || sidebarLoadFinishScheduled) return
  sidebarLoadFinishScheduled = true
  if (sidebarLoadRampTimer !== null) {
    window.clearInterval(sidebarLoadRampTimer)
    sidebarLoadRampTimer = null
  }
  const complete = (): void => {
    if (sidebarLoadSid !== sid) return
    sidebarLoadProgress = 1
    syncSidebarSessionLoadProgress()
    sidebarLoadHoldTimer = window.setTimeout(() => {
      sidebarLoadHoldTimer = null
      if (sidebarLoadSid !== sid) return
      sidebarLoadSid = null
      sidebarLoadProgress = 0
      sidebarLoadSnapshotApplied = false
      sidebarLoadFinishScheduled = false
      if (loadingSidebarTarget?.sid === sid) setSidebarLoadingTarget(null)
    }, 180)
  }
  // Tunggu dua frame agar transkrip benar-benar sudah dilukis sebelum 100%.
  if (typeof requestAnimationFrame === "function") {
    requestAnimationFrame(() => {
      requestAnimationFrame(complete)
    })
  } else {
    window.setTimeout(complete, 16)
  }
}

function abortSidebarSessionLoad(sid?: string): void {
  if (!sidebarLoadSid) return
  if (sid && sidebarLoadSid !== sid) return
  const abortedSid = sidebarLoadSid
  if (sidebarLoadRampTimer !== null) {
    window.clearInterval(sidebarLoadRampTimer)
    sidebarLoadRampTimer = null
  }
  if (sidebarLoadHoldTimer !== null) {
    window.clearTimeout(sidebarLoadHoldTimer)
    sidebarLoadHoldTimer = null
  }
  sidebarLoadSid = null
  sidebarLoadProgress = 0
  sidebarLoadSnapshotApplied = false
  sidebarLoadFinishScheduled = false
  if (loadingSidebarTarget?.sid === abortedSid) setSidebarLoadingTarget(null)
}

/**
 * Hindari render Markdown penuh 2x berturut-turut saat switch sesi:
 * bila replay batch akan menyusul (fase replay) ATAU ini pindah sesi (sid
 * berubah), beri jeda singkat 120ms agar `streamPhase("live")` merender sekali
 * saja — sebelumnya snapshot merender penuh lalu replay merender penuh lagi.
 * Bila replay kosong/lambat, fallback tetap menampilkan snapshot.
 */
const LIGHT_SWITCH_RENDER_TURNS = 12

function schedulePostSnapshotTranscriptRender(sid: string): void {
  const switched = transcriptRenderedSid !== null && transcriptRenderedSid !== sid
  if (deferredReplayRenderTimer) {
    clearTimeout(deferredReplayRenderTimer)
    deferredReplayRenderTimer = null
  }
  // Sesi ringan dirender langsung agar pindah terasa instan; sesi panjang tetap
  // menunggu 120ms supaya replay tidak memicu render Markdown dua kali.
  const lightSwitch = switched && state.turns.length <= LIGHT_SWITCH_RENDER_TURNS
  if (state.streamPhase !== "replay" && (!switched || lightSwitch)) {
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
  abortSidebarSessionLoad()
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
let bgSessionPollMs = 0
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

/** Sesi yang judulnya sedang diedit inline di sidebar (satu per waktu). */
let renamingSid: string | null = null

/** Judul yang sedang ditampilkan untuk sebuah sesi (dipakai sebagai nilai awal edit). */
function currentSessionTitle(sid: string): string {
  const stored = cachedSessions?.stored.find((s) => s.sid === sid)
  const liveFallback = state.turns[0]?.userPrompt ?? state.durableTurns[0]?.prompt
  return resolveSidebarSessionTitle({
    ...(stored?.title ? { title: stored.title } : {}),
    ...(stored?.preview ? { preview: stored.preview } : {}),
    ...(stored?.sid === state.live?.sid && liveFallback ? { fallbackPrompt: liveFallback } : {}),
    lang: state.lang,
  })
}

/**
 * Rename satu sesi: update optimistis (sidebar + state.live) lalu RPC ke host.
 * Gagal = revert + toast; sukses = pakai daftar sesi terbaru dari host.
 */
async function renameSession(sid: string, rawTitle: string, targetCwd?: string): Promise<boolean> {
  if (!sid) return false
  const stored = cachedSessions?.stored.find((s) => s.sid === sid)
  const effectiveCwd = targetCwd?.trim() || stored?.cwd?.trim() || undefined
  const nextTitle = normalizeUserSessionTitle(rawTitle)
  if (!nextTitle) {
    showToast(tr("Nama sesi tidak valid", "Invalid session name"), 2_000)
    return false
  }
  if (stored?.title === nextTitle && stored?.sid !== state.live?.sid) return true
  const prevTitle = stored?.title
  const prevLiveTitle = state.live?.sid === sid ? state.live.title : undefined
  const revert = () => {
    if (stored) stored.title = prevTitle
    if (state.live?.sid === sid) {
      state.live = { ...state.live, title: prevLiveTitle }
    }
  }
  if (stored) stored.title = nextTitle
  if (state.live?.sid === sid) state.live = { ...state.live, title: nextTitle }
  renamingSid = null
  lastSidebarSig = ""
  renderSidebarSessionsList()
  try {
    const res = await rpc.request.manageSession({
      sid,
      ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
      action: "rename",
      title: nextTitle,
    })
    if (!res.ok) {
      revert()
      lastSidebarSig = ""
      renderSidebarSessionsList()
      toastError(res.error, tr("Gagal mengganti nama sesi", "Failed to rename session"))
      return false
    }
    if (res.sessions) cachedSessions = res.sessions
    if (res.replacement) {
      applySessionSnapshot(res.replacement)
      renderTranscript(true)
      renderFooter()
      renderRuntimeDialogs()
    }
    lastSidebarSig = ""
    renderSidebarSessionsList()
    showToast(tr("Nama sesi diperbarui", "Session renamed"), 1_800)
    return true
  } catch (e) {
    revert()
    lastSidebarSig = ""
    renderSidebarSessionsList()
    toastError(e, tr("Gagal mengganti nama sesi", "Failed to rename session"))
    return false
  }
}

/** Buka editor judul inline pada baris sesi (satu-satunya jalur rename). */
function beginInlineSessionRename(sid: string): void {
  if (!sid || pendingSidebarActionSids.has(sid)) return
  if (renamingSid === sid) {
    elSidebarSessions
      .querySelector<HTMLInputElement>(`.sb-sess-rename-input[data-rename-sid="${CSS.escape(sid)}"]`)
      ?.focus()
    return
  }
  // Sesi arsip bisa sedang terlipat: buka section arsip agar input terlihat.
  if (!showArchivedSessions && !sidebarSearchQuery.trim()) {
    const stored = cachedSessions?.stored.find((s) => s.sid === sid)
    if (stored?.archived) showArchivedSessions = true
  }
  renamingSid = sid
  lastSidebarSig = ""
  renderSidebarSessionsList()
  const focusInput = () => {
    const input = elSidebarSessions.querySelector<HTMLInputElement>(
      `.sb-sess-rename-input[data-rename-sid="${CSS.escape(sid)}"]`,
    )
    if (input) {
      input.focus()
      input.select()
    }
  }
  focusInput()
  requestAnimationFrame(focusInput)
}

/** Tutup editor inline tanpa menyimpan. */
function cancelInlineSessionRename(): void {
  if (renamingSid === null) return
  renamingSid = null
  lastSidebarSig = ""
  renderSidebarSessionsList()
}

/** Commit editor inline (Enter/blur). Nilai kosong = batal, bukan rename kosong. */
async function commitInlineSessionRename(sid: string, value: string, targetCwd?: string): Promise<void> {
  if (renamingSid !== sid) return
  const nextTitle = normalizeUserSessionTitle(value)
  const prevVisible = currentSessionTitle(sid)
  renamingSid = null
  if (!nextTitle) {
    // Nilai kosong = batal; nilai yang ditolak validator = beri tahu, bukan diam.
    if (value.trim()) showToast(tr("Nama sesi tidak valid", "Invalid session name"), 2_000)
    lastSidebarSig = ""
    renderSidebarSessionsList()
    return
  }
  if (nextTitle === normalizeSessionTitle(prevVisible, "")) {
    lastSidebarSig = ""
    renderSidebarSessionsList()
    return
  }
  await renameSession(sid, nextTitle, targetCwd)
}

function syncBackgroundSessionPoll(shouldPoll: boolean): void {
  // Fallback poll setelah push `sessions_changed` + debounce refresh sidebar.
  // Push menangani perubahan proyek aktif; poll tetap ada untuk proyek lain/CLI
  // yang tidak terhubung, tetapi interval dilonggarkan agar tidak membuka DB
  // semua workspace tiap 3-12 detik.
  const BG_POLL_ACTIVE_MS = 8_000
  const BG_POLL_IDLE_MS = 30_000
  const ms = shouldPoll ? BG_POLL_ACTIVE_MS : BG_POLL_IDLE_MS
  if (bgSessionPollTimer && bgSessionPollMs === ms) return
  if (bgSessionPollTimer) clearInterval(bgSessionPollTimer)
  bgSessionPollMs = ms
  bgSessionPollTimer = setInterval(() => {
    if (document.visibilityState !== "visible") return
    void syncExternalSessionUpdates(false)
  }, ms)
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
        void openSessionFromSidebar(curSid, curCwd, true, false)
        return
      }
      const nextWatchSig = `${curStored?.updatedAt ?? 0}:${curStored?.turnCount ?? 0}:${owner.running ? 1 : 0}:${owner.pid}`
      if (nextWatchSig !== lastWatchedSnapshotSig) {
        lastWatchedSnapshotSig = nextWatchSig
        void openSessionFromSidebar(curSid, curCwd, true, false)
      }
      return
    }

    if (watch?.mode === "daemon-busy") {
      const busyRunning = nextSessions.hosted.some(
        (h) => h.sid === watch.busySid && h.runStatus === "RUNNING",
      )
      if (!busyRunning) {
        void openSessionFromSidebar(curSid, curCwd, true, false)
      }
      return
    }

    // Sesi sedang terbuka interaktif & idle, namun CLI baru saja mengambil alih sesi ini.
    if (
      state.live?.runState.status !== "RUNNING" &&
      owner?.alive &&
      owner.source === "cli"
    ) {
      void openSessionFromSidebar(curSid, curCwd, true, false)
    }
  } catch {
  } finally {
    externalSyncInFlight = false
  }
}

// ── Aksen warna proyek ─────────────────────────────────────────────────────
// Satu warna per folder, dipakai konsisten oleh label folder, baris sesi yang
// running, baris Live, banner turn, dan timer footer. Slot dipilih di
// project-accent.ts (unik & berjauhan), disimpan di localStorage agar warna
// proyek tidak berganti-ganti antar render/restart.

/** Kunci aksen dari path workspace (huruf kecil: Windows case-insensitive). */
function projectAccentKey(path: string): string {
  return normalizeProjectOrderKey(path).toLowerCase()
}

/** Proyek yang punya folder di sidebar: kunci grup = path ternormalisasi. */
function groupAccentKey(group: { key: string; path: string }): string {
  return projectAccentKey(group.path) || group.key
}

function projectAccentOf(key: string): ProjectAccent {
  const slot = key ? projectAccentSlots[key] : undefined
  return projectAccent(typeof slot === "number" ? slot : preferredProjectAccentSlot(key))
}

/**
 * Aksen baris Live. Baris tanpa `cwd` (sesi hosted) mewarisi warna proyek sesi
 * aktif lewat var di `:root` — JANGAN memakai hash string kosong, karena slot
 * fallback-nya bisa menabrak warna proyek lain (terukur 12,5% pada 200 set
 * berisi 8 proyek). `null` = tanpa var inline, biarkan pewarisan yang bekerja.
 */
function liveAccent(item: { cwd: string }): ProjectAccent | null {
  const key = projectAccentKey(item.cwd) || activeProjectAccentKey
  return key ? projectAccentOf(key) : null
}

/** Kunci tanda tangan baris Live untuk aksennya ("-" = mewarisi root). */
function liveAccentSlot(item: { cwd: string }): string {
  const accent = liveAccent(item)
  return accent ? String(accent.slot) : "-"
}

/** Deklarasi CSS var aksen (inline style) untuk satu elemen pemilik warna proyek. */
function projectAccentStyle(accent: ProjectAccent): string {
  return (
    `--proj-accent:${accent.accent};` +
    `--proj-accent-soft:${accent.accentSoft};` +
    `--proj-accent-dim:${accent.accentDim};` +
    `--proj-label:${accent.label}`
  )
}

/** Alokasikan slot untuk proyek yang belum punya; proyek lama tidak pernah pindah warna. */
function syncProjectAccentSlots(keys: ReadonlyArray<string>): void {
  // Memo: sidebar di-render ulang puluhan kali per menit (event attention,
  // rename, dsb). Himpunan proyek yang sama tidak perlu dialokasikan ulang.
  const sig = keys.join("|")
  if (sig === accentKeysSig) return
  accentKeysSig = sig
  const next = resolveProjectAccents(keys, projectAccentSlots)
  const nextKeys = Object.keys(next)
  const unchanged =
    nextKeys.length === Object.keys(projectAccentSlots).length &&
    nextKeys.every((key) => next[key] === projectAccentSlots[key])
  if (unchanged) return
  projectAccentSlots = next
  saveProjectAccentSlots()
}

/**
 * Pasang aksen proyek sesi aktif di `:root` — banner running, timer footer, dan
 * sparkle subagent berada di luar sidebar sehingga tidak bisa mewarisi var grup.
 * Di-cache per kunci: menulis CSS var tiap render memicu style recalc global.
 */
function syncActiveProjectAccent(key: string): void {
  if (key === activeProjectAccentKey) return
  activeProjectAccentKey = key
  const root = document.documentElement
  if (!key) {
    root.style.removeProperty("--proj-accent")
    root.style.removeProperty("--proj-accent-soft")
    root.style.removeProperty("--proj-accent-dim")
    root.style.removeProperty("--proj-label")
    return
  }
  const accent = projectAccentOf(key)
  root.style.setProperty("--proj-accent", accent.accent)
  root.style.setProperty("--proj-accent-soft", accent.accentSoft)
  root.style.setProperty("--proj-accent-dim", accent.accentDim)
  root.style.setProperty("--proj-label", accent.label)
}

/**
 * Jadwalkan satu render saat dialog tertunda (approval/ask) terdekat kedaluwarsa.
 * Status badge memakai jam (`expiresAt`), jadi tanpa timer ini badge bisa
 * tertinggal sampai render lain (poll/title) terjadi.
 */
function scheduleSidebarPendingExpiry(): void {
  if (sidebarPendingExpiryTimer) {
    clearTimeout(sidebarPendingExpiryTimer)
    sidebarPendingExpiryTimer = null
  }
  const now = Date.now()
  let soonest = Number.POSITIVE_INFINITY
  for (const rows of [
    ...Object.values(state.runtimeAsksBySid),
    ...Object.values(state.runtimeApprovalsBySid),
  ]) {
    for (const row of rows) {
      const at = Number((row as { expiresAt?: number }).expiresAt ?? 0)
      if (at > now && at < soonest) soonest = at
    }
  }
  if (!Number.isFinite(soonest)) return
  const delay = Math.max(50, Math.min(soonest - now + 50, 2_147_483_647))
  sidebarPendingExpiryTimer = setTimeout(() => {
    sidebarPendingExpiryTimer = null
    lastSidebarSig = ""
    renderSidebarSessionsList()
    scheduleAttentionPush()
  }, delay)
}

function renderSidebarSessionsList(): void {
  // Status turn hosted (sesi lain) hanya terlihat lewat polling; sinkronkan
  // sebelum render agar penanda baris memakai hasil terbaru.
  syncHostedRunOutcomes()
  const curSid = state.live?.sid ?? ""
  const currentHasPrompt =
    state.turns.some((turn) => turn.userPrompt.trim().length > 0) ||
    state.durableTurns.some((turn) => turn.prompt.trim().length > 0)
  const isCurRunning = state.live?.runState.status === "RUNNING"
  const watchRunning =
    state.readOnlyWatch?.mode === "cli-active" && state.readOnlyWatch.running === true
  const isEn = state.lang === "en"
  const hostedBySid = new Map<string, DesktopSessionListDto["hosted"][number]>()
  for (const h of cachedSessions?.hosted ?? []) {
    if (h.hosted) hostedBySid.set(h.sid, h)
  }

  let hasOtherRunning = false
  let hasExternalCliActive = false
  const bySid = new Map<string, SidebarSessionInput>()
  // Satu cap waktu per render: sesi hosted yang belum ter-persist tidak memakai
  // `Date.now()` per iterasi (membuat baris selalu "paling baru" & urutan goyah).
  const renderNow = Date.now()
  const lastTurnStartedAt = state.turns[state.turns.length - 1]?.startedAt ?? 0

  for (const s of cachedSessions?.stored ?? []) {
    const h = hostedBySid.get(s.sid)
    const isCur = s.sid === curSid
    const owner = s.activeOwner ?? null
    const cliAlive = Boolean(owner?.alive && owner.source === "cli")
    // Live hanya untuk turn/run aktif yang terkonfirmasi: hosted daemon
    // `runStatus === "RUNNING"` atau CLI hidup yang menjalankan run. Daemon
    // hidup tanpa turn (mounted idle/sisa lease) tidak boleh dihitung running.
    const running = sessionHasActiveTurn({
      isCurrent: isCur,
      currentRunning: isCurRunning,
      watchRunning,
      hosted: Boolean(h?.hosted),
      hostedRunStatus: h?.runStatus ?? null,
      owner,
    })
    const hasPrompt = hasSidebarSessionContent({
      title: s.title,
      preview: s.preview,
      turnCount: s.turnCount,
      hasContent: s.hasContent,
      running,
    })
    // Sesi kosong tidak pernah masuk daftar, termasuk yang sedang dipegang CLI:
    // barisnya hanya akan tampil dengan hex sid sebagai judul.
    if (!hasPrompt && !(isCur && currentHasPrompt)) continue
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
    const running = sessionHasActiveTurn({
      isCurrent: h.sid === curSid,
      currentRunning: isCurRunning,
      watchRunning,
      hosted: true,
      hostedRunStatus: h.runStatus ?? null,
    })
    if (running && h.sid !== curSid) hasOtherRunning = true
    bySid.set(h.sid, {
      sid: h.sid,
      // Sesi aktif: waktu turn nyata; hosted lain tanpa metadata: cap render bersama.
      updatedAt: (h.sid === curSid ? lastTurnStartedAt : 0) || renderNow,
      cwd: state.live?.cwd ?? "",
      ...(h.sid === curSid && state.live?.title ? { title: state.live.title } : {}),
      // Hosted yang lolos guard punya run aktif atau prompt; jangan sampai
      // filter format membuang baris running yang belum sempat dipersist.
      hasContent: true,
      running,
    })
  }

  if (curSid && currentHasPrompt) {
    const curRunning = sessionHasActiveTurn({
      isCurrent: true,
      currentRunning: isCurRunning,
      watchRunning,
    })
    const existing = bySid.get(curSid)
    const livePreview = state.turns[0]?.userPrompt ?? state.durableTurns[0]?.prompt
    const lastTurnTs = state.turns[state.turns.length - 1]?.startedAt
    if (existing) {
      if (!existing.cwd && state.live?.cwd) existing.cwd = state.live.cwd
      if (!existing.title && state.live?.title) existing.title = state.live.title
      if (!existing.preview && livePreview) existing.preview = livePreview
      existing.turnCount = Math.max(existing.turnCount ?? 0, state.turns.length, state.durableTurns.length)
      existing.running = curRunning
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
        running: curRunning,
      })
    }
  }

  syncBackgroundSessionPoll(hasOtherRunning || hasExternalCliActive || state.readOnlyWatch !== null)
  // Buang penanda milik sesi yang sudah tidak ada (dihapus/diarsipkan) agar map
  // tidak menumpuk selama aplikasi hidup.
  for (const sid of [...unseenTurnOutcomes.keys()]) {
    if (!bySid.has(sid)) unseenTurnOutcomes.delete(sid)
  }

  const allValues = [...bySid.values()]
  const hasSearch = sidebarSearchQuery.trim().length > 0
  const liveFallback = state.turns[0]?.userPrompt ?? state.durableTurns[0]?.prompt
  // Section Live dirender SEBELUM gate list proyek: perubahan aktivitas live
  // tidak pernah melewati (atau menyentuh) DOM list proyek.
  // Sesi aktif DIKECUALIKAN: run-nya sudah tampil di banner running, timer footer,
  // dan shimmer baris proyek. Live = kerja LATAR lintas sesi; saat hanya sesi ini
  // yang berjalan, section tersembunyi (tinggi nol) — tidak ada informasi hilang.
  // Render-nya menyusul SETELAH kelompok proyek dihitung: baris Live memakai
  // warna folder masing-masing, jadi slot aksen harus sudah teralokasi dulu.
  const liveItems = deriveLiveSidebarItems(allValues, {
    curSid,
    currentCwd: state.live?.cwd ?? "",
    lang: state.lang,
    ...(liveFallback ? { liveFallbackPrompt: liveFallback } : {}),
  })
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
  const computedGroups = groupSidebarSessions(allValues, sidebarSearchQuery, Date.now(), {
    includeArchived: hasSearch,
    lang: state.lang,
    currentCwd: state.live?.cwd,
    ...(hasSearch ? {} : { knownWorkspaces }),
    hiddenWorkspaces: cachedHiddenProjects,
  })
  // Urutan folder = daftar persisten (proyek baru masuk paling atas, drag
  // menggeser posisi). Pindah sesi TIDAK pernah mengubah daftar ini; order beku
  // hanya menjaga urutan sesi di dalam folder. Search bypass beku & urutan.
  let groups = computedGroups
  if (hasSearch) {
    sidebarOrderFrozen = null
  } else {
    const orderInputKeys = computedGroups.map((g) => g.key)
    // Proyek tersembunyi tetap menyimpan slot urutannya: unhide tidak melompat ke atas.
    for (const path of cachedHiddenProjects) {
      const key = normalizeProjectOrderKey(path)
      if (key && !orderInputKeys.includes(key)) orderInputKeys.push(key)
    }
    const reconciled = reconcileProjectOrder(orderInputKeys, projectOrder)
    if (!projectOrder || reconciled.keys.join("|") !== projectOrder.join("|")) {
      projectOrder = reconciled.keys
      saveProjectOrder()
      for (const key of reconciled.added) settlingProjectKeys.add(key)
    }
    groups = orderSidebarGroupsByKeys(computedGroups, projectOrder)
    const stabilized = stabilizeSidebarOrder(groups, sidebarOrderFrozen)
    groups = stabilized.groups
    sidebarOrderFrozen = stabilized.state
  }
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
  // Slot warna: satu proyek = satu warna, dipakai label folder + baris running
  // + baris Live + aksen turn sesi aktif. Alokasi hanya untuk proyek yang belum
  // punya slot, jadi warna folder lama tidak pernah bergeser.
  syncProjectAccentSlots([
    ...groups.map((g) => groupAccentKey(g)),
    ...archivedItems.map((s) => projectAccentKey(s.cwd ?? "")),
    ...liveItems.map((it) => projectAccentKey(it.cwd)),
    projectAccentKey(state.live?.cwd ?? ""),
  ])
  syncActiveProjectAccent(projectAccentKey(state.live?.cwd ?? ""))
  renderLiveSidebarSection(liveItems)
  // Gate tingkat-daftar WAJIB memuat semua yang dirender per baris. Dulu daftar
  // ini ditulis manual dan tertinggal dari `sessionRowSig` (badge persetujuan
  // tidak ikut) sehingga badge basi. Sekarang satu sumber: signature baris.
  const nextSig = groups
    .map(
      (g) =>
        `${g.key}:${g.current ? 1 : 0}:${g.label}:${g.path}:${collapsedSidebarProjects.has(g.key) ? "c" : "o"}:${g.items
          .map((s) => sessionRowSig(s, curSid, "", renamingSid === s.sid))
          .join(",")}`,
    )
    .join(";")
  const archivedSig = showArchivedSessions
    ? archivedItems
        .map((s) => sessionRowSig(s, curSid, s.projectLabel ?? "", renamingSid === s.sid))
        .join(",")
    : ""
  const fullSig = `${state.lang}:${hasSearch ? "q" : showArchivedSessions ? "A" : "a"}:${archivedCount}:${cachedHiddenProjects.join("|")}:${(projectOrder ?? []).join("|")}:${nextSig}#${archivedSig}`
  elSidebarHeadLabel.textContent = tr("Proyek", "Projects")
  // Status dialog tertunda memakai jam (`expiresAt`), jadi saat kedaluwarsa
  // signature tidak berubah dengan sendirinya — jadwalkan satu render tepat
  // saat dialog terdekat lewat, alih-alih polling.
  scheduleSidebarPendingExpiry()
  if (fullSig === lastSidebarSig) return

  renderSidebarGroups(groups, archivedItems, {
    hasSearch,
    showArchivedSessions,
    archivedCount,
    curSid,
    isEn,
  })
  // Animasi ringan hanya untuk folder yang benar-benar baru disisipkan/berpindah.
  for (const key of settlingProjectKeys) animateGroupSettle(key)
  settlingProjectKeys.clear()
  // Pindah sesi tidak menggeser folder, jadi pastikan baris sesi aktif terlihat
  // tanpa memindahkan apa pun (scroll minimal "nearest" hanya saat sid berubah).
  if (!hasSearch && curSid && curSid !== lastRevealedSidebarSid) {
    lastRevealedSidebarSid = curSid
    const activeRow = elSidebarSessions.querySelector<HTMLElement>(".sb-sess-item.active")
    activeRow?.scrollIntoView({ block: "nearest" })
  }
  // Baru dianggap ter-render SETELAH sukses: bila render melempar, signature
  // tidak tersimpan sehingga render berikutnya mencoba lagi (bukan list kosong permanen).
  lastSidebarSig = fullSig
}

/**
 * Tampilkan/sembunyikan section Live tanpa "menggeser target klik" di bawah kursor:
 * pointer di sidebar → tunda maks 400 ms sampai pointerleave; perubahan tinggi
 * dikompensasi FLIP pada daftar sesi supaya terlihat sebagai gerak, bukan lompatan.
 * (audit sidebar S1)
 */
let liveVisibilityTimer: ReturnType<typeof setTimeout> | null = null

function applyLiveVisibility(visible: boolean): void {
  const hidden = elSidebarLive.classList.contains("hidden")
  if (visible === !hidden) return
  const before = elSidebarSessions.getBoundingClientRect().top
  elSidebarLive.classList.toggle("hidden", !visible)
  const after = elSidebarSessions.getBoundingClientRect().top
  const dy = before - after
  if (dy !== 0) {
    const tokens = getMotionTokens()

    playLayoutAnimation(
      elSidebarSessions,
      [{ transform: `translateY(${dy}px)` }, { transform: "translateY(0)" }],
      { duration: tokens.smoothMs, easing: tokens.easeMorph },
    )
  }
}

function setSidebarLiveVisible(visible: boolean): void {
  if (liveVisibilityTimer) {
    clearTimeout(liveVisibilityTimer)
    liveVisibilityTimer = null
  }
  if (!elSidebar.matches(":hover")) {
    applyLiveVisibility(visible)
    return
  }
  const onLeave = () => {
    if (liveVisibilityTimer) {
      clearTimeout(liveVisibilityTimer)
      liveVisibilityTimer = null
    }
    applyLiveVisibility(visible)
  }
  elSidebar.addEventListener("pointerleave", onLeave, { once: true })
  liveVisibilityTimer = setTimeout(() => {
    liveVisibilityTimer = null
    elSidebar.removeEventListener("pointerleave", onLeave)
    applyLiveVisibility(visible)
  }, 400)
}

/** Baris Live di-cache per sid: keyed-diff, bukan rebuild (audit sidebar S4). */
const liveRowEls = new Map<string, HTMLElement>()
const liveRowNewCleanup = new WeakMap<HTMLElement, () => void>()

function clearLiveRowNew(row: HTMLElement): void {
  liveRowNewCleanup.get(row)?.()
  liveRowNewCleanup.delete(row)
}

/** Entrance hanya untuk baris baru; selalu bersihkan meski reduced-motion/tanpa animationend. */
function markLiveRowNew(row: HTMLElement): void {
  clearLiveRowNew(row)
  if (prefersReducedMotion()) return
  row.classList.add("is-new")
  let timer: ReturnType<typeof setTimeout> | null = null
  const cleanup = (): void => {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    row.removeEventListener("animationend", onEnd)
    row.classList.remove("is-new")
    liveRowNewCleanup.delete(row)
  }
  const onEnd = (event: AnimationEvent): void => {
    if (event.target === row) cleanup()
  }
  row.addEventListener("animationend", onEnd)
  timer = setTimeout(cleanup, getMotionTokens().smoothMs + 80)
  liveRowNewCleanup.set(row, cleanup)
}

/**
 * Section "Live" sidebar: cermin sesi yang sedang berjalan (daemon/CLI/watch), pinned di
 * atas list proyek. Kosong = tersembunyi penuh (tinggi nol). Render terjadi di container
 * sendiri dengan signature sendiri — tidak menyentuh DOM list proyek.
 */
function renderLiveSidebarSection(items: LiveSidebarItem[]): void {
  elSidebarLive.setAttribute("aria-label", tr("Sesi berjalan", "Running sessions"))
  const hasSearch = sidebarSearchQuery.trim().length > 0
  if (hasSearch || items.length === 0) {
    setSidebarLiveVisible(false)
    if (liveRowEls.size > 0) {
      elSidebarLiveList.replaceChildren()
      liveRowEls.clear()
    }
    lastLiveSig = ""
    return
  }
  const isEn = state.lang === "en"
  // Ringkas sengaja: satu baris per run — judul (+ badge CLI), tanpa label
  // status/durasi panjang. Sesi aktif tetap tampil (area Live harus eksis saat
  // turn berjalan); judulnya sudah memakai warna shimmer baris running.
  // Slot aksen ikut signature: warna folder berubah → baris Live harus dilukis ulang.
  const sig = [
    state.lang,
    ...items.map(
      (it) =>
        `${it.sid}|${it.title}|${it.cwd}|${it.projectLabel}|${it.isCurrent ? 1 : 0}|${it.cliOwned ? 1 : 0}|${liveAccentSlot(it)}`,
    ),
  ].join("#")
  if (sig !== lastLiveSig) {
    lastLiveSig = sig
    // FLIP: catat posisi semua baris SEBELUM mutasi, animasikan setelahnya, supaya
    // run yang mulai/selesai tidak menggeser baris lain secara mendadak.
    const beforeTops = new Map<string, number>()
    for (const [key, row] of liveRowEls) {
      if (row.isConnected) beforeTops.set(key, row.getBoundingClientRect().top)
    }
    const desired: HTMLElement[] = []
    const seen = new Set<string>()
    for (const it of items) {
      seen.add(it.sid)
      let row = liveRowEls.get(it.sid)
      const fresh = !row
      if (!row) {
        row = document.createElement("div")
        row.setAttribute("role", "listitem")
        row.dataset.liveSig = ""
        liveRowEls.set(it.sid, row)
      }
      const cliBadge = it.cliOwned
        ? `<span class="sb-sess-cli" title="${isEn ? "Active in CLI" : "Aktif di CLI"}">CLI</span>`
        : ""
      const projBadge = it.projectLabel
        ? `<span class="sb-sess-proj" title="${escapeHtml(it.cwd)}">${escapeHtml(it.projectLabel)}</span>`
        : ""
      const accent = liveAccent(it)
      const accentStyle = accent ? projectAccentStyle(accent) : ""
      const loadingRow = loadingSidebarTarget?.sid === it.sid
      // Signature konten saja: state aktif/loading di-sync di tempat supaya baris
      // tidak di-rebuild dan transisi warna + garis progres berjalan mulus.
      const rowSig = `${it.title}|${it.cwd}|${it.projectLabel}|${it.cliOwned ? 1 : 0}|${liveAccentSlot(it)}|${isEn ? 1 : 0}`
      if (row.dataset.liveSig !== rowSig) {
        row.dataset.liveSig = rowSig
        row.innerHTML =
          `<button type="button" class="sb-sess-open" data-sb-sid="${escapeHtml(it.sid)}" data-sb-cwd="${escapeHtml(it.cwd)}" title="${escapeHtml(it.title)}">` +
          `<span class="sb-sess-title" style="${sheenDelayFor(it.sid)}">${escapeHtml(it.title)}</span>` +
          `<span class="sb-sess-loading" role="progressbar" aria-label="${isEn ? "Loading session" : "Memuat sesi"}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0"><span class="sb-sess-loading-fill"></span></span>` +
          `${projBadge}${cliBadge}` +
          `</button>`
        if (accentStyle) row.setAttribute("style", accentStyle)
        else row.removeAttribute("style")
      }
      clearLiveRowNew(row)
      row.className = `sb-sess-item sb-live-item running${it.isCurrent ? " active" : ""}${loadingRow ? " loading" : ""}`
      const openBtn = row.querySelector<HTMLButtonElement>(".sb-sess-open")
      if (openBtn) {
        if (it.isCurrent) openBtn.setAttribute("aria-current", "page")
        else openBtn.removeAttribute("aria-current")
      }
      if (fresh) markLiveRowNew(row)
      desired.push(row)
    }
    // Pola sama dengan daftar proyek: pasang dulu, lalu urutkan dari belakang.
    for (const node of desired) if (node.parentElement !== elSidebarLiveList) elSidebarLiveList.appendChild(node)
    let next: HTMLElement | null = null
    for (let i = desired.length - 1; i >= 0; i--) {
      const node = desired[i]!
      if (node.nextElementSibling !== next) elSidebarLiveList.insertBefore(node, next)
      next = node
    }
    for (const [key, row] of liveRowEls) {
      if (seen.has(key)) continue
      row.remove()
      liveRowEls.delete(key)
    }
    const flipTokens = getMotionTokens()

    for (const [key, row] of liveRowEls) {
      const before = beforeTops.get(key)
      if (before === undefined || !row.isConnected) continue
      const dy = before - row.getBoundingClientRect().top
      if (dy === 0) continue
      // Entrance baris baru memakai transform juga; lepaskan dulu agar FLIP
      // tidak bertabrakan dengan animation CSS yang masih berjalan.
      clearLiveRowNew(row)
      playLayoutAnimation(
        row,
        [{ transform: `translateY(${dy}px)` }, { transform: "translateY(0)" }],
        { duration: flipTokens.smoothMs, easing: flipTokens.easeMorph },
      )
    }
  }
  if (loadingSidebarTarget?.sid) setSidebarLoadingTarget(loadingSidebarTarget)
  elSidebarLiveCount.textContent = tr(`${items.length} berjalan`, `${items.length} running`)
  setSidebarLiveVisible(true)
}

/** Signature konten visual satu baris sesi (tanpa `updatedAt` — urutan dipegang order beku). */
function sessionRowSig(
  s: SidebarSessionInput,
  curSid: string,
  projectTag: string,
  renaming: boolean,
): string {
  const liveFallback = state.turns[0]?.userPrompt ?? state.durableTurns[0]?.prompt
  const title = resolveSidebarSessionTitle({
    title: s.title,
    preview: s.preview,
    ...(s.sid === curSid && liveFallback ? { fallbackPrompt: liveFallback } : {}),
    lang: state.lang,
  })
  return [
    s.sid,
    s.sid === curSid ? 1 : 0,
    s.running ? 1 : 0,
    pendingRuntimeCount(state, s.sid),
    // Penanda status ikut signature agar ikon selesai/gagal/tanya benar-benar
    // dilukis ulang saat berubah (row hanya di-update bila sig berbeda).
    rowStatusMarker(s.sid) ?? "-",
    s.ownerSource ?? "",
    s.pinned ? 1 : 0,
    s.archived ? 1 : 0,
    s.cwd ?? "",
    title,
    projectTag,
    pendingSidebarActionSids.has(s.sid) ? 1 : 0,
    loadingSidebarTarget?.sid === s.sid ? 1 : 0,
    renaming ? "edit" : "",
    state.lang,
  ].join("|")
}

function sessionRowContentSig(
  s: SidebarSessionInput,
  curSid: string,
  projectTag: string,
  renaming: boolean,
): string {
  const active = s.sid === curSid
  const liveFallback = state.turns[0]?.userPrompt ?? state.durableTurns[0]?.prompt
  const title = resolveSidebarSessionTitle({
    title: s.title,
    preview: s.preview,
    ...(active && liveFallback ? { fallbackPrompt: liveFallback } : {}),
    lang: state.lang,
  })
  const approvalCount = state.runtimeApprovalsBySid[s.sid]?.length ?? 0
  return [
    s.sid,
    s.running ? 1 : 0,
    pendingRuntimeCount(state, s.sid),
    rowStatusMarker(s.sid) ?? "-",
    s.ownerSource ?? "",
    s.pinned ? 1 : 0,
    s.archived ? 1 : 0,
    s.cwd ?? "",
    title,
    projectTag,
    pendingSidebarActionSids.has(s.sid) ? 1 : 0,
    approvalCount > 0 && !active ? 1 : 0,
    renaming ? "edit" : "",
    state.lang,
  ].join("|")
}

/** Editor judul inline di baris sidebar (menggantikan tombol buka selama mengedit). */
function sessionRenameInputHtml(s: SidebarSessionInput): string {
  const value = currentSessionTitle(s.sid)
  return (
    `<span class="sb-sess-rename-wrap">` +
    `<input type="text" class="sb-sess-rename-input" data-rename-sid="${escapeHtml(s.sid)}" data-rename-cwd="${escapeHtml(s.cwd ?? "")}" value="${escapeHtml(value)}" maxlength="60" spellcheck="false" autocomplete="off" aria-label="${escapeHtml(tr("Nama sesi", "Session name"))}" />` +
    `</span>`
  )
}

/**
 * Fase kilau judul sesi running, stabil per `sid` (lihat `sheen-phase.ts`).
 * Tanpa ini semua baris yang sedang turn memakai fase sama sehingga berkedip
 * serentak.
 */
function sheenDelayFor(sid: string): string {
  return sheenDelayStyle(sid)
}

function sessionRowClasses(s: SidebarSessionInput, curSid: string): string {
  return [
    "sb-sess-item",
    s.sid === curSid ? "active" : "",
    s.running ? "running" : "",
    s.archived ? "archived" : "",
    pendingSidebarActionSids.has(s.sid) ? "busy" : "",
    loadingSidebarTarget?.sid === s.sid ? "loading" : "",
  ]
    .filter(Boolean)
    .join(" ")
}

function sessionRowInnerHtml(s: SidebarSessionInput, curSid: string, isEn: boolean, projectTag: string): string {
  const active = s.sid === curSid
  const liveFallback = state.turns[0]?.userPrompt ?? state.durableTurns[0]?.prompt
  const title = resolveSidebarSessionTitle({
    title: s.title,
    preview: s.preview,
    ...(active && liveFallback ? { fallbackPrompt: liveFallback } : {}),
    lang: state.lang,
  })
  const cliBadge =
    s.ownerSource === "cli"
      ? `<span class="sb-sess-cli" title="${isEn ? "Active in CLI" : "Aktif di CLI"}">CLI</span>`
      : ""
  const projBadge = projectTag ? `<span class="sb-sess-proj">${escapeHtml(projectTag)}</span>` : ""
  // Pin = tombol unpin sendiri (bukan bagian tombol buka sesi): harus bisa
  // diklik tanpa membuka sesi, dan <button> tidak boleh bersarang di <button>.
  const pinBadge =
    s.pinned && !s.archived
      ? `<button type="button" class="sb-sess-pin" data-sb-unpin-sid="${escapeHtml(s.sid)}" data-sb-cwd="${escapeHtml(s.cwd ?? "")}" title="${isEn ? "Unpin session" : "Lepas sematan"}" aria-label="${isEn ? "Unpin session" : "Lepas sematan"}">${biIcon("pin-angle-fill")}</button>`
      : ""
  // Approval tertunda tetap titik badge; pertanyaan punya ikon tanya sendiri
  // supaya dua jenis antrean itu tidak tampil sebagai satu tanda yang sama.
  const approvalCount = state.runtimeApprovalsBySid[s.sid]?.length ?? 0
  const pendingBadge =
    approvalCount > 0 && !active
      ? `<span class="sb-sess-pending" title="${isEn ? `${approvalCount} pending approval` : `${approvalCount} persetujuan tertunda`}"><span class="sr-only">${isEn ? `${approvalCount} pending approval` : `${approvalCount} persetujuan tertunda`}</span></span>`
      : ""
  return (
    `<button type="button" class="sb-sess-open" data-sb-sid="${escapeHtml(s.sid)}" data-sb-cwd="${escapeHtml(s.cwd ?? "")}" title="${escapeHtml(title)}"${active ? ' aria-current="page"' : ""}>` +
    `<span class="sb-sess-title" style="${sheenDelayFor(s.sid)}">${escapeHtml(title)}</span>` +
    `<span class="sb-sess-loading" role="progressbar" aria-label="${isEn ? "Loading session" : "Memuat sesi"}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0"><span class="sb-sess-loading-fill"></span></span>` +
    `${sessionStatusMarkHtml(s.sid, isEn)}${pendingBadge}${cliBadge}${projBadge}` +
    `</button>` +
    pinBadge
  )
}

/**
 * Penanda status baris sesi (hasil turn / pertanyaan tertunda), dipakai juga
 * sebagai bagian signature baris agar benar-benar dilukis ulang saat berubah.
 */
function rowStatusMarker(sid: string): SessionStatusMarker | null {
  const asks = state.runtimeAsksBySid[sid] ?? []
  const askPending = asks.some((a) => a.expiresAt > Date.now())
  return sessionStatusMarker({
    askPending,
    outcome: unseenTurnOutcomes.get(sid)?.status ?? null,
  })
}

function sessionStatusMarkHtml(sid: string, isEn: boolean): string {
  const marker = rowStatusMarker(sid)
  if (!marker) return ""
  const spec =
    marker === "question"
      ? {
          icon: "question-lg",
          cls: "ask",
          label: isEn ? "Question waiting" : "Pertanyaan menunggu jawaban",
        }
      : marker === "failed"
        ? {
            icon: "exclamation-lg",
            cls: "failed",
            label: isEn ? "Turn failed" : "Turn gagal",
          }
        : {
            icon: "chat-left-text",
            cls: "done",
            label: isEn ? "Turn finished" : "Turn selesai",
          }
  return `<span class="sb-sess-mark sb-sess-mark--${spec.cls}" title="${spec.label}">${biIcon(spec.icon)}<span class="sr-only">${spec.label}</span></span>`
}

/** Animasi "settle" ringan (160ms) untuk folder yang baru disisipkan atau digeser. */
const groupSettleCleanup = new WeakMap<HTMLElement, () => void>()

function animateGroupSettle(key: string): void {
  const el = sidebarGroupEls.get(key)
  if (!el) return
  const wasSettling = el.classList.contains("sb-group-settle")
  groupSettleCleanup.get(el)?.()
  groupSettleCleanup.delete(el)
  el.classList.remove("sb-group-settle")
  if (prefersReducedMotion()) return
  if (wasSettling) void el.offsetWidth
  el.classList.add("sb-group-settle")
  let timer: ReturnType<typeof setTimeout> | null = null
  const cleanup = (): void => {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    el.removeEventListener("animationend", onEnd)
    el.classList.remove("sb-group-settle")
    groupSettleCleanup.delete(el)
  }
  const onEnd = (event: AnimationEvent): void => {
    if (event.target === el) cleanup()
  }
  el.addEventListener("animationend", onEnd)
  timer = setTimeout(cleanup, getMotionTokens().exitMs + 80)
  groupSettleCleanup.set(el, cleanup)
}

/**
 * Keyed-diff renderer list proyek: node DOM per group (`data-project-key`) dan
 * per sesi (sid) DIPAKAI ULANG antar-render — posisi scroll & urutan node stabil;
 * hanya baris yang signature kontennya berubah yang di-update in-place. Pengganti
 * pola innerHTML massal yang menjadi sumber rasa "folder naik-turun" saat pindah
 * sesi. Self-heal: elemen cache yang sudah tidak terkoneksi DOM dibuat ulang.
 */
/**
 * Buka/tutup daftar sesi satu proyek.
 *
 * Tinggi di-snap sekali (instan): `max-height` beranimasi dulu memicu reflow
 * seluruh daftar proyek tiap frame selama 200 ms. Yang dianimasikan sekarang
 * hanya isi (opacity + translate 4 px, jalur compositor). `hidden` tetap tidak
 * dipakai; a11y dijaga `inert` + `aria-hidden` (audit sidebar S2).
 */
const projectMorphTimers = new WeakMap<HTMLElement, ReturnType<typeof setTimeout>>()
const projectMorphSeq = new WeakMap<HTMLElement, number>()

function setProjectSessionsCollapsed(bodyEl: HTMLElement, collapsed: boolean, animate: boolean): void {
  const pendingTimer = projectMorphTimers.get(bodyEl)
  if (pendingTimer) {
    clearTimeout(pendingTimer)
    projectMorphTimers.delete(bodyEl)
  }
  const seq = (projectMorphSeq.get(bodyEl) ?? 0) + 1
  projectMorphSeq.set(bodyEl, seq)
  const isCurrent = () => projectMorphSeq.get(bodyEl) === seq
  const applyState = () => {
    bodyEl.toggleAttribute("inert", collapsed)
    if (collapsed) bodyEl.setAttribute("aria-hidden", "true")
    else bodyEl.removeAttribute("aria-hidden")
  }
  const finish = () => {
    if (!isCurrent()) return
    bodyEl.classList.remove("just-expanded", "is-revealing", "is-collapsing")
    bodyEl.style.maxHeight = collapsed ? "0px" : ""
    projectMorphTimers.delete(bodyEl)
  }
  if (!animate || prefersReducedMotion()) {
    bodyEl.classList.remove("just-expanded", "is-revealing", "is-collapsing")
    bodyEl.style.maxHeight = collapsed ? "0px" : ""
    applyState()
    return
  }
  if (collapsed) {
    // Isi memudar dulu (compositor), tinggi di-snap sesudahnya: daftar di bawah
    // bergeser satu kali, bukan tiap frame.
    bodyEl.style.maxHeight = ""
    bodyEl.classList.add("just-expanded", "is-collapsing")
    applyState()
    const onEnd = (e: TransitionEvent) => {
      if (e.target !== bodyEl || e.propertyName !== "opacity") return
      bodyEl.removeEventListener("transitionend", onEnd)
      finish()
    }
    bodyEl.addEventListener("transitionend", onEnd)
    projectMorphTimers.set(
      bodyEl,
      setTimeout(() => {
        bodyEl.removeEventListener("transitionend", onEnd)
        finish()
      }, 220),
    )
    return
  }
  bodyEl.style.maxHeight = ""
  bodyEl.classList.remove("is-collapsing")
  bodyEl.classList.add("just-expanded", "is-revealing")
  applyState()
  const onAnimationEnd = (e: AnimationEvent) => {
    if (e.target !== bodyEl || e.animationName !== "sb-sessions-reveal") return
    bodyEl.removeEventListener("animationend", onAnimationEnd)
    finish()
  }
  bodyEl.addEventListener("animationend", onAnimationEnd)
  projectMorphTimers.set(
    bodyEl,
    setTimeout(() => {
      bodyEl.removeEventListener("animationend", onAnimationEnd)
      finish()
    }, 220),
  )
}

function renderSidebarGroups(
  groups: SidebarSessionGroup[],
  archivedItems: ReadonlyArray<SidebarSessionInput & { projectLabel?: string }>,
  opts: {
    hasSearch: boolean
    showArchivedSessions: boolean
    archivedCount: number
    curSid: string
    isEn: boolean
  },
): void {
  const container = elSidebarSessions
  for (const [k, el] of sidebarGroupEls) if (!el.isConnected) sidebarGroupEls.delete(k)
  for (const [k, el] of sidebarRowEls) if (!el.isConnected) sidebarRowEls.delete(k)

  const desired: HTMLElement[] = []
  const seenRows = new Set<string>()

  if (groups.length === 0 && (opts.hasSearch || opts.archivedCount === 0)) {
    let empty = container.querySelector<HTMLElement>(".sb-empty")
    if (!empty) {
      empty = document.createElement("div")
      empty.className = "sb-empty"
    }
    empty.textContent = opts.hasSearch
      ? tr("Tidak ada sesi cocok", "No matching sessions")
      : tr("Belum ada proyek", "No projects yet")
    desired.push(empty)
  } else {
    for (const g of groups) {
      let gEl = sidebarGroupEls.get(g.key)
      if (!gEl) {
        gEl = document.createElement("div")
        gEl.className = "sb-group"
        gEl.dataset.projectKey = g.key
        gEl.dataset.headSig = ""
        gEl.innerHTML = `<div class="sb-project-head"></div><div class="sb-project-sessions"></div>`
        sidebarGroupEls.set(g.key, gEl)
      }
      const headEl = gEl.children[0] as HTMLElement
      const bodyEl = gEl.children[1] as HTMLElement
      const collapsed = collapsedSidebarProjects.has(g.key)
      // Warna folder = identitas proyek: dipasang di elemen grup supaya label,
      // baris sesi, dan shimmer running di dalamnya mewarisi warna yang sama.
      const accent = projectAccentOf(groupAccentKey(g))
      const accentSig = String(accent.slot)
      if (gEl.dataset.accentSig !== accentSig) {
        gEl.dataset.accentSig = accentSig
        gEl.style.setProperty("--proj-accent", accent.accent)
        gEl.style.setProperty("--proj-accent-soft", accent.accentSoft)
        gEl.style.setProperty("--proj-accent-dim", accent.accentDim)
        gEl.style.setProperty("--proj-label", accent.label)
      }
      const headSig = [
        g.label,
        g.items.length,
        g.path,
        g.current ? 1 : 0,
        collapsed ? 1 : 0,
        loadingSidebarTarget?.projectKey === g.key ? 1 : 0,
        state.lang,
      ].join("|")
      if (gEl.dataset.headSig !== headSig) {
        gEl.dataset.headSig = headSig
        const addSessionLabel = opts.isEn ? `New session in ${g.label}` : `Sesi baru di ${g.label}`
        const projectToggleLabel = collapsed
          ? opts.isEn
            ? `Expand ${g.label}`
            : `Tampilkan ${g.label}`
          : opts.isEn
            ? `Collapse ${g.label}`
            : `Sembunyikan ${g.label}`
        headEl.innerHTML =
          `<button type="button" class="sb-project-toggle" data-project-toggle="${escapeHtml(g.key)}" data-project-path="${escapeHtml(g.path)}" title="${escapeHtml(g.path || projectToggleLabel)}" aria-label="${escapeHtml(projectToggleLabel)}" aria-expanded="${collapsed ? "false" : "true"}">` +
          `${biIcon("chevron-right", "sb-project-chevron")}` +
          `${biIcon(collapsed ? "folder" : "folder2-open", "sb-project-folder")}` +
          `<span class="sb-project-label">${escapeHtml(g.label)}</span>` +
          `</button>` +
          `<button type="button" class="sb-project-add" data-project-add="${escapeHtml(g.path)}" title="${escapeHtml(addSessionLabel)}" aria-label="${escapeHtml(addSessionLabel)}">${biIcon("plus-lg")}</button>`
      }
      gEl.classList.toggle("current", g.current)
      gEl.dataset.projectPath = g.path
      gEl.dataset.projectEmpty = g.items.length === 0 ? "1" : "0"
      setProjectSessionsCollapsed(bodyEl, collapsed, false)

      if (g.items.length === 0) {
        if (!bodyEl.firstElementChild) {
          const ph = document.createElement("div")
          ph.className = "sb-project-empty"
          ph.textContent = opts.isEn ? "No sessions yet" : "Belum ada sesi"
          bodyEl.appendChild(ph)
        }
      } else {
        const ph = bodyEl.querySelector<HTMLElement>(".sb-project-empty")
        if (ph) ph.remove()
        let prev: HTMLElement | null = null
        const groupRows: HTMLElement[] = []
        for (const s of g.items) {
          // Cache ber-kunci (group, sid): bila sid sama muncul di dua group (mis.
          // recent-workspace + proyek), satu node DOM tidak boleh dipakai dua
          // tempat — baris kedua dibuat baru, bukan saling mencuri node.
          const rowKey = `${g.key}\u0000${s.sid}`
          let row = sidebarRowEls.get(rowKey)
          if (!row) {
            row = document.createElement("div")
            row.setAttribute("role", "listitem")
            row.dataset.sig = ""
            sidebarRowEls.set(rowKey, row)
          }
          seenRows.add(rowKey)
          const renaming = renamingSid === s.sid
          const rowSig = sessionRowSig(s, opts.curSid, "", renaming)
          const contentSig = sessionRowContentSig(s, opts.curSid, "", renaming)
          if (renaming) {
            // Selama mengedit, DOM baris TIDAK disentuh walau signature berubah
            // (polling 3 dtk / run latar sering memicu rebuild): input & fokus
            // pengguna harus bertahan sampai Enter/Esc/blur.
            if (!row.querySelector(".sb-sess-rename-input")) {
              row.className = `${sessionRowClasses(s, opts.curSid)} renaming`
              row.dataset.sbPinned = s.pinned ? "1" : "0"
              row.removeAttribute("aria-busy")
              row.innerHTML = sessionRenameInputHtml(s)
              row.dataset.sig = rowSig
              row.dataset.contentSig = contentSig
            }
          } else if (row.dataset.contentSig !== contentSig) {
            row.className = sessionRowClasses(s, opts.curSid)
            row.dataset.sbPinned = s.pinned ? "1" : "0"
            if (pendingSidebarActionSids.has(s.sid)) row.setAttribute("aria-busy", "true")
            else row.removeAttribute("aria-busy")
            row.innerHTML = sessionRowInnerHtml(s, opts.curSid, opts.isEn, "")
            row.dataset.sig = rowSig
            row.dataset.contentSig = contentSig
          } else {
            // Hanya state aktif/loading yang berubah: update di tempat supaya
            // transisi warna & garis progres berjalan tanpa rebuild/kedip.
            const nextClass = sessionRowClasses(s, opts.curSid)
            if (row.className !== nextClass) row.className = nextClass
            row.dataset.sbPinned = s.pinned ? "1" : "0"
            if (pendingSidebarActionSids.has(s.sid)) row.setAttribute("aria-busy", "true")
            else row.removeAttribute("aria-busy")
            const openBtn = row.querySelector<HTMLButtonElement>(".sb-sess-open")
            if (openBtn) {
              if (s.sid === opts.curSid) openBtn.setAttribute("aria-current", "page")
              else openBtn.removeAttribute("aria-current")
            }
            row.dataset.sig = rowSig
          }
          const ref: ChildNode | null = prev ? prev.nextSibling : bodyEl.firstChild
          if (row.parentElement !== bodyEl || row !== ref) bodyEl.insertBefore(row, ref)
          prev = row
          groupRows.push(row)
        }
        const keepRows = new Set<HTMLElement>(groupRows)
        for (const child of [...bodyEl.children]) if (!keepRows.has(child as HTMLElement)) child.remove()
      }
      desired.push(gEl)
    }

    // Sesi arsip: satu elemen dengan signature sendiri (jarang berubah).
    if (!opts.hasSearch && archivedItems.length > 0) {
      const archRenaming = archivedItems.find((s) => s.sid === renamingSid) ?? null
      const archSig = [
        opts.showArchivedSessions ? 1 : 0,
        opts.archivedCount,
        ...archivedItems.map((s) =>
          sessionRowSig(s, opts.curSid, s.projectLabel ?? "", archRenaming?.sid === s.sid),
        ),
        state.lang,
      ].join("|")
      let archEl = sidebarArchivedEl?.isConnected === true ? sidebarArchivedEl : null
      if (!archEl) {
        archEl = document.createElement("div")
        archEl.className = "sb-archived-section"
        archEl.dataset.sig = ""
        sidebarArchivedEl = archEl
      }
      // Editor inline sesi arsip memakai struktur yang sama dengan baris proyek:
      // selama mengetik, section ditahan (tidak di-rebuild) agar fokus tidak hilang
      // oleh polling aktivitas latar.
      const hasRenameInput = Boolean(archEl.querySelector(".sb-sess-rename-input"))
      const needsBuild = archRenaming ? !hasRenameInput : archEl.dataset.sig !== archSig
      if (needsBuild) {
        archEl.dataset.sig = archSig
        archEl.innerHTML =
          `<button type="button" class="sb-archive-toggle" data-toggle-archived="1" aria-expanded="${opts.showArchivedSessions ? "true" : "false"}">` +
          `${biIcon(opts.showArchivedSessions ? "chevron-down" : "chevron-right")}` +
          `<span>${opts.isEn ? `Archived (${opts.archivedCount})` : `Diarsipkan (${opts.archivedCount})`}</span>` +
          `</button>` +
          (opts.showArchivedSessions
            ? `<div class="sb-archived-list">${archivedItems
                .map((s) => {
                  const title = resolveSidebarSessionTitle({ title: s.title, preview: s.preview, lang: state.lang })
                  const tag = s.projectLabel ? `<span class="sb-sess-proj">${escapeHtml(s.projectLabel)}</span>` : ""
                  const cur = s.sid === opts.curSid ? " active" : ""
                  const busy = pendingSidebarActionSids.has(s.sid) ? " busy" : ""
                  if (archRenaming?.sid === s.sid) {
                    return (
                      `<div class="sb-sess-item archived renaming${cur}" role="listitem" data-sb-pinned="${s.pinned ? "1" : "0"}">` +
                      sessionRenameInputHtml(s) +
                      `</div>`
                    )
                  }
                  return (
                    `<div class="sb-sess-item archived${cur}${busy}" role="listitem" data-sb-pinned="${s.pinned ? "1" : "0"}">` +
                    `<button type="button" class="sb-sess-open" data-sb-sid="${escapeHtml(s.sid)}" data-sb-cwd="${escapeHtml(s.cwd ?? "")}" title="${escapeHtml(title)}">` +
                    `<span class="sb-sess-title">${escapeHtml(title)}</span>` +
                    `<span class="sb-sess-loading" role="progressbar" aria-label="${opts.isEn ? "Loading session" : "Memuat sesi"}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0"><span class="sb-sess-loading-fill"></span></span>` +
                    `${tag}` +
                    `</button></div>`
                  )
                })
                .join("")}</div>`
            : "")
      }
      desired.push(archEl)
    } else if (sidebarArchivedEl) {
      sidebarArchivedEl.remove()
      sidebarArchivedEl = null
    }
  }

  // Attach SEMUA node dulu (append), baru urutkan dari BELAKANG. `insertBefore`
  // dengan reference node yang belum terpasang ke container melempar
  // NotFoundError — bug ini membuat list kosong saat render pertama dengan >=2
  // group/section. Iterasi mundur: reference selalu node yang sudah terpasang.
  for (const node of desired) if (node.parentElement !== container) container.appendChild(node)
  for (let i = desired.length - 2; i >= 0; i--) {
    const node = desired[i]!
    const next = desired[i + 1]!
    if (node.nextSibling !== next) container.insertBefore(node, next)
  }
  const keep = new Set<HTMLElement>(desired)
  for (const child of [...container.children]) {
    const el = child as HTMLElement
    if (keep.has(el)) continue
    // Garis sisip drag bukan bagian urutan list: biarkan hidup agar
    // transisi fade-out tetap terlihat saat render menyusul drop.
    if (el.classList.contains("sb-project-drop-line")) continue
    el.remove()
  }
  for (const key of [...sidebarRowEls.keys()]) if (!seenRows.has(key)) sidebarRowEls.delete(key)
  if (loadingSidebarTarget) setSidebarLoadingTarget(loadingSidebarTarget)
  if (sidebarLoadSid) syncSidebarSessionLoadProgress()
}

let sidebarRefreshTimer: ReturnType<typeof setTimeout> | null = null
let sidebarRefreshInFlight: Promise<void> | null = null
let sidebarRefreshQueued = false

/** Debounce push `sessions_changed` agar burst event tidak memicu listSessions berulang. */
function scheduleSidebarRefresh(): void {
  if (sidebarRefreshTimer) return
  sidebarRefreshTimer = setTimeout(() => {
    sidebarRefreshTimer = null
    void refreshSidebarSessions()
  }, 150)
}

async function refreshSidebarSessions(): Promise<void> {
  if (sidebarRefreshInFlight) {
    sidebarRefreshQueued = true
    return sidebarRefreshInFlight
  }
  const run = (async () => {
    try {
      cachedSessions = await rpc.request.listSessions()
      renderSidebarSessionsList()
      // Chip footer / hitungan "N proses berjalan" membaca cachedSessions yang
      // sama; tanpa renderFooter ia basi sampai poll berikutnya setelah sesi latar selesai.
      renderFooter()
    } catch {}
  })()
  sidebarRefreshInFlight = run
  await run
  sidebarRefreshInFlight = null
  if (sidebarRefreshQueued) {
    sidebarRefreshQueued = false
    scheduleSidebarRefresh()
  }
}

let earlierHistoryInFlight = false
async function loadEarlierHistoryPage(): Promise<boolean> {
  const win = state.historyWindow
  const sid = state.live?.sid
  if (!sid || !win?.hasMore || win.nextBeforeOrdinal == null || earlierHistoryInFlight) return false
  earlierHistoryInFlight = true
  try {
    const page = await rpc.request.loadEarlierHistory({
      sid,
      beforeOrdinal: win.nextBeforeOrdinal,
    })
    if (state.live?.sid !== sid) return false
    if (!page.ok) return false
    const added = applyEarlierHistoryPage(state, page)
    return added > 0 || Boolean(page.historyWindow && page.historyWindow.hasMore !== win.hasMore)
  } catch {
    return false
  } finally {
    earlierHistoryInFlight = false
  }
}

/** Pulihkan draft composer milik sid (kosongkan bila tak ada) — lampiran selalu per sid. */
function restoreSessionDraft(sid: string): void {
  const draft = sessionDrafts.take(sid)
  elComposer.value = draft?.text ?? ""
  attachedFiles = draft ? draft.attachments.slice() : []
  pasteBlocks = draft?.pastes ? draft.pastes.map((b) => ({ ...b })) : []
  // Riwayat & undo composer milik sesi sebelumnya tidak boleh terbawa:
  // ArrowDown/Ctrl+Z di sesi ini bisa memulihkan prompt sesi lain.
  historyCursor = -1
  savedPromptDraft = ""
  draftUndoStack = elComposer.value ? [elComposer.value] : []
  seenAttachmentChips.clear()
  renderAttachments()
  autoResizeComposer()
  updateDropdown()
}

/** Terapkan snapshot sesi baru sekaligus konsolidasi cache meta/sessions & bersihkan ekspansi saat pindah sid. */
function applySessionSnapshot(dto: DesktopSessionStateDto, mergePromptHistory = false): void {
  const prevSid = state.live?.sid
  const switchingSid = Boolean(prevSid && prevSid !== dto.live.sid)
  if (switchingSid && prevSid) {
    // Simpan draft + lampiran sesi lama SEBELUM state ditimpa; dipulihkan lagi
    // saat user kembali ke sesi ini. Mencegah draft A terkirim ke sesi B.
    // Hanya simpan blok yang tokennya masih ada di draft (blok yang sudah
    // diekspansi tidak perlu dibawa pindah sesi; undo juga di-reset saat pindah).
    const activePasteBlocks = pasteBlocks.filter((b) => elComposer.value.includes(b.token))
    sessionDrafts.save(prevSid, {
      text: elComposer.value,
      attachments: attachedFiles,
      ...(activePasteBlocks.length
        ? { pastes: activePasteBlocks.map((b) => ({ token: b.token, raw: b.raw })) }
        : {}),
    })
  }
  resetTranscriptAnnouncement(dto.live.sid)
  if (prevSid !== dto.live.sid) {
    visibleTurnsLimit = TRANSCRIPT_INITIAL_WINDOW
  }
  // Pertahankan posisi baca: pin hanya saat sesi berganti, transkrip masih kosong,
  // atau user memang sudah di dasar SEBELUM snapshot diterapkan. Dulu selalu true,
  // sehingga poll 3 detik menarik user yang sedang membaca riwayat ke bawah.
  if (
    shouldPinTranscriptBottom({
      prevSid,
      nextSid: dto.live.sid,
      hasTurns: state.turns.length > 0,
      wasNearBottom: isNearBottom(),
    })
  ) {
    pinBottomUntilUserScroll = true
  }
  if (prevSid && prevSid !== dto.live.sid) {
    expandedClusterPanels.clear()
    expandedActivityDetails.clear()
    expandedClusterFilters.clear()
  }
  lastBootHadNoProvider = Boolean(dto.noProvider)
  if (dto.appVersion?.trim()) desktopAppVersion = dto.appVersion.trim()
  if (dto.uiPrefs) {
    let sidebarPrefChanged = false
    applyNotificationPrefs(dto.uiPrefs)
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
  liveStateTick += 1
  if (switchingSid) restoreSessionDraft(dto.live.sid)
  if (dto.meta) cachedMeta = dto.meta
  if (dto.sessions) cachedSessions = dto.sessions
  // Membuka sesi = membaca hasil turn-nya: penanda baris dan toast untuk sesi
  // itu dibuang. Dijalankan SETELAH cache sesi diperbarui supaya render di
  // bawahnya memakai data baru, bukan snapshot lama.
  if (unseenTurnOutcomes.delete(dto.live.sid)) {
    lastSidebarSig = ""
    renderSidebarSessionsList()
  }
  scheduleAttentionPush()
  syncStaticLangUi()
  syncSettingsAppVersionUi()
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

async function openSessionFromSidebar(
  sid: string,
  targetCwd?: string,
  forceReload = false,
  focusComposer = true,
): Promise<void> {
  if (!sid) return
  const sessionCwd =
    targetCwd?.trim() || cachedSessions?.stored.find((s) => s.sid === sid)?.cwd?.trim() || ""
  const curCwd = state.live?.cwd ?? state.daemon?.cwd
  const crossWorkspace = Boolean(sessionCwd && !sameWorkspaceCwd(sessionCwd, curCwd))
  if (forceReload || sid !== state.live?.sid || crossWorkspace) {
    const myEpoch = ++activeSwitchEpoch
    expectedSwitchSid = sid
    beginSidebarSessionLoad(sid)
    switchingSessionDepth++
    let switchApplied = false
    try {
      // Sesi lintas proyek harus membuka workspace daemon tujuan agar cwd & judul jendela ikut berpindah.
      const dto = crossWorkspace
        ? await rpc.request.openWorkspace({ cwd: sessionCwd, resumeId: sid })
        : await rpc.request.openSession({ resumeId: sid })
      if (dto.superseded || myEpoch !== activeSwitchEpoch) return
      ensureProjectExpanded(dto.live.cwd)
      applySessionSnapshot(dto)
      switchApplied = true
      markSidebarSessionLoadSnapshotApplied(dto.live.sid)
      schedulePostSnapshotTranscriptRender(dto.live.sid)
      renderFooter()
      renderWatchBanner()
      renderSidebarSessionsList()
      renderRuntimeDialogs()
      if (!dto.meta) void refreshWorkspaceMeta()
      if (!dto.sessions) void refreshSidebarSessions()
    } catch (e) {
      if (myEpoch !== activeSwitchEpoch) return
      abortSidebarSessionLoad(sid)
      toastError(e, tr("Gagal membuka sesi terpilih", "Failed to open selected session"))
      return
    } finally {
      switchingSessionDepth--
      if (myEpoch === activeSwitchEpoch) {
        expectedSwitchSid = null
        // Sukses: biarkan garis progres mencapai 100% setelah render transkrip.
        if (!switchApplied) abortSidebarSessionLoad(sid)
      }
    }
  }
  // Refresh latar (polling) tidak boleh mencuri fokus dari Settings/search/form.
  if (focusComposer) elComposer.focus()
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

/** Chip yang sudah pernah tampil: hanya chip baru yang boleh memutar `soft-pop`.
 * `renderAttachments` menulis innerHTML penuh, jadi tanpa penanda ini semua chip
 * beranimasi ulang setiap kali satu lampiran ditambah/dihapus (audit motion M2). */
const seenAttachmentChips = new Set<string>()

function renderAttachments(): void {
  if (attachedFiles.length === 0) {
    seenAttachmentChips.clear()
    elAttachments.classList.add("hidden")
    elAttachments.innerHTML = ""
    return
  }
  elAttachments.classList.remove("hidden")
  const stillAttached = new Set(attachedFiles.map((file) => file.selectionId))
  for (const id of [...seenAttachmentChips]) {
    if (!stillAttached.has(id)) seenAttachmentChips.delete(id)
  }
  elAttachments.innerHTML = attachedFiles
    .map((file, idx) => {
      const name = file.name
      const fresh = !seenAttachmentChips.has(file.selectionId)
      seenAttachmentChips.add(file.selectionId)
      const cls = fresh ? "attach-chip is-new" : "attach-chip"
      const linked = file.mode === "linked"
      const chipTitle = linked
        ? `${name} · ${tr("ditautkan ke path asli", "linked to original path")}`
        : name
      const linkBadge = linked
        ? `<span class="attach-link-badge" aria-label="${escapeHtml(tr("Lampiran tautan", "Linked attachment"))}" title="${escapeHtml(tr("Ditautkan ke path asli", "Linked to original path"))}">${biIcon("link-45deg")}</span>`
        : ""
      return `<span class="${cls}" title="${escapeHtml(chipTitle)}">${attachmentIconHtml(name, file.kind)}<span class="attach-name">${escapeHtml(name)}</span>${linkBadge}<button type="button" class="attach-rm" data-rm-file="${idx}" title="${escapeHtml(tr("Hapus lampiran", "Remove attachment"))}" aria-label="${escapeHtml(tr("Hapus lampiran", "Remove attachment"))}">${biIcon("x-lg")}</button></span>`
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
  const quotaError = validateAttachmentEntries(
    combined.map((file) => ({
      sizeBytes: file.sizeBytes,
      kind: file.kind === "folder" ? ("folder" as const) : ("file" as const),
      mode: file.mode === "linked" ? ("linked" as const) : ("inline" as const),
    })),
  )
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

function attachmentIconHtml(name: string, kind?: "file" | "folder"): string {
  if (kind === "folder") return biIcon("folder-fill")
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

const lastMorphNumberValues = new Map<string, number>()

/** Hitungan rekap tool: simpan nilai terakhir per kategori agar digit berubah beranimasi. */
function morphToolCountHtml(count: number, key: string): string {
  const prev = lastMorphNumberValues.get(key)
  lastMorphNumberValues.set(key, count)
  if (lastMorphNumberValues.size > 1_000) {
    const oldest = lastMorphNumberValues.keys().next().value
    if (oldest !== undefined) lastMorphNumberValues.delete(oldest)
  }
  return renderMorphNumberHtml(count, prev).html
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
        `<span class="act-chip-text">${isEn ? "Thinking" : "Berpikir"}</span>` +
        biIcon("chevron-right", "act-chip-chev") +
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
    const partHtml = (
      count: number,
      label: string,
      index: number,
      key: string,
      extra = "",
    ): string => {
      const countKey = `${clusterKey}:${key}`
      return `<span class="tool-recap-part${extra}" data-recap-key="${escapeHtml(key)}">${index > 0 ? `<span class="tool-recap-sep">·</span>` : ""}${morphToolCountHtml(count, countKey)}<span class="tool-recap-cat">${escapeHtml(label)}</span></span>`
    }
    let catHtml = toolSummary.categoryParts
      .map((p, index) =>
        partHtml(
          p.count,
          formatCompactCategoryLabel(p.category, state.lang),
          index,
          `cat:${p.category}`,
        ),
      )
      .join("")
    const extraIndex = toolSummary.categoryParts.length
    if (issueFailCount > 0) {
      catHtml += partHtml(issueFailCount, isEn ? "failed" : "gagal", extraIndex, "issue", " tool-recap-issue")
    } else if (unconfirmedCount > 0) {
      catHtml += partHtml(
        unconfirmedCount,
        isEn ? "unconfirmed" : "belum pasti",
        extraIndex,
        "warn",
        " tool-recap-warn",
      )
    }
    const isOpen = openTab === "tools"
    chips.push(
      `<button type="button" class="act-chip act-chip-tools${isOpen ? " open" : ""}" data-toggle-cluster="${escapeHtml(clusterKey)}" data-cluster-tab="tools" aria-expanded="${isOpen ? "true" : "false"}" aria-label="${escapeHtml(recapLabel)}" title="${escapeHtml(recapLabel)}">` +
        `<span class="act-chip-text"><span class="tool-recap-categories">${catHtml}</span></span>` +
        biIcon("chevron-right", "act-chip-chev") +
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
        subIconHtml +
        `<span class="act-chip-text">${escapeHtml(subLabel)}</span>` +
        biIcon("chevron-right", "act-chip-chev") +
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
  if (isTailStreamingText) return renderStreamingTextSegment(seg).html
  return `<div class="assistant-md">${renderMarkdownHtmlCached(seg.text)}</div>`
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
    `<span class="tool-recap-name">${escapeHtml(safeActivityText(a.name, 100))}</span>` +
    `<span class="tool-recap-row-meta">${escapeHtml(visibleTarget)}</span>${durHtml}` +
    `<span class="tool-recap-status" data-activity-status="${escapeHtml(statusTone)}">${escapeHtml(status)}</span>` +
    biIcon("chevron-right", "tool-recap-chevron") +
    `</button>${detailHtml}</div>`
  )
}

interface TurnInnerParts {
  parts: string[]
  streaming?: StreamMdPart & { index: number }
}

/** Potongan HTML per blok turn: user-row, tiap segmen/klaster, error, footer.
 *  Dipisah agar render bisa mem-patch blok yang berubah saja (streaming tidak
 *  menghancurkan blok lama + seleksi teks di dalamnya). */
/** Tampilkan marker lampiran di prompt sebagai ikon berkas, bukan path mentah/link. */
function renderUserPromptTextHtml(raw: string): string {
  const marker = /\[Attached (file|image|folder)(?: \(linked\))?: ([^\]\n]+?)(?:\s+—[^\]]*)?\]/g
  let out = ""
  let last = 0
  for (const match of raw.matchAll(marker)) {
    const index = match.index ?? 0
    out += escapeHtml(raw.slice(last, index))
    const kind = match[1] === "folder" ? "folder" : "file"
    const linked = match[0].includes("(linked)")
    const path = match[2] ?? ""
    const base = path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || path
    const title = linked ? `${path} · linked` : path
    out +=
      `<span class="attach-inline" title="${escapeHtml(title)}">` +
      `${attachmentIconHtml(base, kind)}<span>${escapeHtml(base)}</span></span>`
    last = index + match[0].length
  }
  out += escapeHtml(raw.slice(last))
  return out
}

function buildTurnInnerHtmlParts(turn: DesktopTurnView): TurnInnerParts {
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
      `<div class="user-line"><span class="user-text">${renderUserPromptTextHtml(turn.userPrompt)}</span></div>` +
      `<div class="user-prompt-actions">` +
      `${isRewindable ? `<button type="button" class="user-prompt-action" data-undo-prompt="${turnOrdinal}" title="${undoTitle}" aria-label="${undoTitle}">${biIcon("arrow-counterclockwise")}</button>` : ""}` +
      `<button type="button" class="user-prompt-action" data-copy-prompt="${turn.turnId}" title="${isEn ? "Copy prompt" : "Salin prompt"}" aria-label="${isEn ? "Copy prompt" : "Salin prompt"}">${biIcon("copy")}</button>` +
      `</div></div></div>`
    : ""

  // Render blok tampilan kronologis: rangkaian non-narasi tanpa jeda teks dijadikan 1 baris sejajar.
  // Timer/durasi sengaja TIDAK per-segmen; satu footer turn di bawah jadi sumber tunggal waktu.
  const blocks = buildTurnDisplayBlocks(turn)
  const lastIdx = blocks.length - 1
  const parts: string[] = []
  let streaming: (StreamMdPart & { index: number }) | undefined
  if (userHtml) parts.push(userHtml)
  for (let idx = 0; idx < blocks.length; idx++) {
    const b = blocks[idx]!
    if (b.kind === "cluster") {
      parts.push(buildActivityClusterHtml(turn, b.cluster))
      continue
    }
    if (turn.status === "running" && idx === lastIdx) {
      const rendered = renderStreamingTextSegment(b.seg)
      if (rendered.streaming) {
        streaming = { ...rendered.streaming, index: parts.length }
      }
      parts.push(rendered.html)
      continue
    }
    parts.push(renderTextSegmentHtml(b.seg, false))
  }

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
    if (turn.status === "continued" && turn.continued) {
      metaParts.push(
        isEn
          ? `Step limit ${turn.continued.stepLimit} reached — continuing segment ${turn.continued.segmentIndex} automatically`
          : `Batas langkah ${turn.continued.stepLimit} tercapai — lanjut segmen ${turn.continued.segmentIndex} otomatis`,
      )
    }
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

  if (errHtml) parts.push(errHtml)
  if (footerHtml) parts.push(footerHtml)
  return { parts, ...(streaming ? { streaming } : {}) }
}

const turnArticleParts = new WeakMap<HTMLElement, string[]>()
const streamMdDomPrefix = new WeakMap<HTMLElement, string>()
const streamFenceDom = new WeakMap<HTMLElement, { id: string; doneLen: number }>()

type StreamTailShape = { tag: string; attrs: string; inner: string }
const streamTailShapes = new WeakMap<HTMLElement, StreamTailShape[] | null>()

function streamTailShapesOf(html: string): StreamTailShape[] | null {
  const tpl = document.createElement("template")
  tpl.innerHTML = html
  const elements = Array.from(tpl.content.children)
  for (const node of Array.from(tpl.content.childNodes)) {
    if (node.nodeType === 1) continue
    if (node.nodeType === 3 && !(node.textContent ?? "").trim()) continue
    return null
  }
  return elements.map((el) => {
    const attrs = el
      .getAttributeNames()
      .sort()
      .map((name) => `${name}=${el.getAttribute(name) ?? ""}`)
      .join("")
    return { tag: el.tagName, attrs, inner: el.innerHTML }
  })
}

function sameStreamTailShape(a: StreamTailShape, b: StreamTailShape): boolean {
  return a.tag === b.tag && a.attrs === b.attrs && a.inner === b.inner
}

const STREAM_TYPE_MAX_UNITS = 64
const STREAM_TYPE_TICK_MS = 12
const STREAM_TYPE_MAX_QUEUE = 360

interface StreamTypeState {
  root: Element
  queue: HTMLElement[]
  head: number
  timer: ReturnType<typeof setTimeout> | null
}

const streamTypeStates = new WeakMap<object, StreamTypeState>()

function streamTypeRoot(el: Element): Element {
  return el.closest(".assistant-md") ?? el
}

function streamTypeStateFor(el: Element): StreamTypeState {
  const root = streamTypeRoot(el)
  let state = streamTypeStates.get(root)
  if (!state) {
    state = { root, queue: [], head: 0, timer: null }
    streamTypeStates.set(root, state)
  }
  return state
}

function stopStreamTypewriter(el: Element, revealPending = true): void {
  const root = streamTypeRoot(el)
  const state = streamTypeStates.get(root)
  if (!state) return
  if (state.timer !== null) clearTimeout(state.timer)
  if (revealPending) {
    // Pastikan unit yang masih antre tidak tertinggal pada opacity: 0 saat
    // patch beralih ke jalur penggantian/finalisasi.
    for (let i = state.head; i < state.queue.length; i++) {
      const unit = state.queue[i]
      if (unit?.isConnected) unit.classList.add("is-visible")
    }
  }
  state.queue = []
  streamTypeStates.delete(root)
}

function finishStreamTypewriter(root: Element): void {
  // Jangan sentuh node prefix yang sudah stabil; cukup rapikan wrapper di ekor.
  const scope = root.querySelector<HTMLElement>(":scope > [data-md-tail]") ?? root
  unwrapTypewriterUnits(scope)
  for (const span of Array.from(scope.querySelectorAll(".stream-flow"))) {
    const frag = document.createDocumentFragment()
    while (span.firstChild) frag.appendChild(span.firstChild)
    span.replaceWith(frag)
  }
}

function drainStreamTypewriter(state: StreamTypeState): void {
  state.timer = null
  if (!state.root.isConnected) {
    state.queue = []
    streamTypeStates.delete(state.root)
    return
  }
  const queue = state.queue
  // Buang unit terlepas (node sudah diganti saat markdown berubah bentuk)
  // dari kepala antrean agar tidak memicu jeda kosong di tengah ketikan.
  while (state.head < queue.length && !queue[state.head]!.isConnected) {
    state.head++
  }
  const remaining = queue.length - state.head
  // Laju ketik tegas & ritmis: 1 unit/12ms normal, naik bertahap saat burst
  // besar agar tetap mengikuti stream tanpa loncatan belasan karakter sekaligus.
  const batch = remaining > 180 ? 5 : remaining > 90 ? 3 : remaining > 40 ? 2 : 1
  let shown = 0
  while (shown < batch && state.head < queue.length) {
    const unit = queue[state.head++]!
    if (!unit.isConnected) continue
    unit.classList.add("is-visible")
    shown++
  }
  if (state.head < queue.length) {
    state.timer = setTimeout(() => drainStreamTypewriter(state), STREAM_TYPE_TICK_MS)
    return
  }
  finishStreamTypewriter(state.root)
  streamTypeStates.delete(state.root)
}

function enqueueStreamTypewriter(el: Element, unitNodes: readonly HTMLElement[]): void {
  if (unitNodes.length === 0) return
  const state = streamTypeStateFor(el)
  // Koalesens lembut: hanya pangkas kelebihan paling lama bila antrean jauh di
  // belakang stream agar sisa teks tetap mengalir halus tanpa flush total.
  const overflow = state.queue.length - state.head + unitNodes.length - STREAM_TYPE_MAX_QUEUE
  if (overflow > 0) {
    const end = Math.min(state.queue.length, state.head + overflow)
    for (let i = state.head; i < end; i++) {
      const unit = state.queue[i]
      if (unit?.isConnected) unit.classList.add("is-visible")
    }
    state.head = end
  }
  if (state.head > 128 && state.head * 2 >= state.queue.length) {
    state.queue = state.queue.slice(state.head)
    state.head = 0
  }
  state.queue.push(...unitNodes)
  if (state.timer === null) {
    state.timer = setTimeout(() => drainStreamTypewriter(state), STREAM_TYPE_TICK_MS)
  }
}

function unwrapTypewriterNodes(units: readonly HTMLElement[]): void {
  for (const unit of units) {
    if (!unit.isConnected || !unit.classList.contains("type-glyph")) continue
    unit.replaceWith(document.createTextNode(unit.textContent ?? ""))
  }
}

function unwrapTypewriterUnits(root: ParentNode): void {
  unwrapTypewriterNodes(Array.from(root.querySelectorAll<HTMLElement>(".type-glyph")))
}

/** Hitung karakter non-spasi yang sudah benar-benar tampil pada sebuah elemen
 *  (tidak berada di dalam `.type-glyph` yang belum `.is-visible`). */
function countVisibleTypeChars(root: Element): number {
  let count = 0
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  let node = walker.nextNode()
  while (node) {
    const parent = node.parentElement
    const hiddenUnit = parent?.closest(".type-glyph:not(.is-visible)")
    if (!hiddenUnit) {
      for (const ch of (node as Text).data) {
        if (!/\s/.test(ch)) count++
      }
    }
    node = walker.nextNode()
  }
  return count
}

/** Bungkus text node dengan unit ketik bertahap (visibility, tanpa fade).
 *  `skipVisibleChars` membiarkan prefix yang sudah terlihat tetap tampil agar
 *  saat markdown berubah bentuk (mis. `**bold**` tertutup) hanya ekor baru
 *  yang diketik ulang. Spasi dipertahankan sebagai text node langsung. */
function wrapTypewriterTextNodes(
  root: HTMLElement,
  skipVisibleChars = 0,
): {
  units: number
  unitNodes: HTMLElement[]
} {
  const textNodes: Text[] = []
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  let node = walker.nextNode()
  let totalVisible = 0
  while (node) {
    if (node.nodeType === Node.TEXT_NODE) {
      const data = (node as Text).data
      if (data.length > 0) {
        textNodes.push(node as Text)
        for (const ch of data) if (!/\s/.test(ch)) totalVisible++
      }
    }
    node = walker.nextNode()
  }
  const toWrap = Math.max(0, totalVisible - skipVisibleChars)
  if (toWrap === 0) return { units: 0, unitNodes: [] }
  const groupSize = Math.max(1, Math.ceil(toWrap / STREAM_TYPE_MAX_UNITS))
  const unitNodes: HTMLElement[] = []
  let seenVisible = 0
  for (const textNode of textNodes) {
    const chars = Array.from(textNode.data)
    if (chars.length === 0) continue
    const frag = document.createDocumentFragment()
    let plainBuf = ""
    let buffer = ""
    let bufferCount = 0
    const flushPlain = (): void => {
      if (!plainBuf) return
      frag.appendChild(document.createTextNode(plainBuf))
      plainBuf = ""
    }
    const flush = (): void => {
      if (!buffer) return
      flushPlain()
      const span = document.createElement("span")
      span.className = "type-glyph"
      span.textContent = buffer
      frag.appendChild(span)
      unitNodes.push(span)
      buffer = ""
      bufferCount = 0
    }
    for (const ch of chars) {
      if (/\s/.test(ch)) {
        if (seenVisible < skipVisibleChars) {
          plainBuf += ch
        } else {
          flush()
          frag.appendChild(document.createTextNode(ch))
        }
        continue
      }
      if (seenVisible < skipVisibleChars) {
        plainBuf += ch
        seenVisible++
        continue
      }
      seenVisible++
      buffer += ch
      bufferCount++
      if (bufferCount >= groupSize) flush()
    }
    flush()
    flushPlain()
    textNode.replaceWith(frag)
  }
  return { units: unitNodes.length, unitNodes }
}

/** Ganti satu leaf yang struktur markdown-nya berubah (mis. `**bold**` tertutup)
 *  sambil menjaga prefix yang sudah tampil tetap terlihat & mengalirkan ekor
 *  baru ke antrean ketik tanpa menghentikan typewriter atau berkedip. */
function replaceLeafKeepingVisibleText(
  oldEl: Element,
  nextEl: Element,
  enqueueRoot: Element,
): void {
  const clone = nextEl.cloneNode(true)
  if (
    !prefersReducedMotion() &&
    clone instanceof HTMLElement &&
    !/^(PRE|TABLE)$/.test(clone.tagName) &&
    !clone.querySelector("pre, table")
  ) {
    const alreadyVisible = countVisibleTypeChars(oldEl)
    const typed = wrapTypewriterTextNodes(clone, alreadyVisible)
    oldEl.replaceWith(clone)
    if (typed.units > 0) enqueueStreamTypewriter(enqueueRoot, typed.unitNodes)
    return
  }
  oldEl.replaceWith(clone)
}

/** Teks delta baru masuk antrean ketik global; tanpa delay CSS per-span. */
function appendStreamFlowDelta(container: Element, deltaHtml: string): void {
  if (!deltaHtml) return
  const hasBlockHtml =
    /<\/?(?:div|p|ul|ol|li|h[1-6]|pre|table|thead|tbody|tfoot|tr|td|th|blockquote)\b/i.test(
      deltaHtml,
    )
  if (
    prefersReducedMotion() ||
    hasBlockHtml ||
    !(container instanceof HTMLElement) ||
    typeof container.append !== "function"
  ) {
    container.insertAdjacentHTML("beforeend", deltaHtml)
    return
  }
  const span = document.createElement("span")
  span.className = "stream-flow"
  span.innerHTML = deltaHtml
  const typed = wrapTypewriterTextNodes(span)
  if (typed.units === 0) {
    container.insertAdjacentHTML("beforeend", deltaHtml)
    return
  }
  container.appendChild(span)
  enqueueStreamTypewriter(container, typed.unitNodes)
}

/**
 * Siapkan unit ketik sebelum ditempel ke DOM (cegah flash 1 frame).
 * Mengembalikan `true` jika elemen membutuhkan `playLayoutAnimation`
 * SETELAH ditempel ke DOM (animasi pada node detached dapat no-op di WebView2).
 */
function prepareStreamTailBlock(el: Element | null, enqueueRoot?: Element): boolean {
  if (!(el instanceof HTMLElement)) return false
  if (prefersReducedMotion()) return false
  // Blok teks baru (paragraf/heading/list, termasuk inline `<code>`) masuk
  // antrean ketik yang sama; blok kompleks (pre/table) cukup reveal clip.
  if (/^(P|H[1-6]|LI)$/.test(el.tagName) && !el.querySelector("pre, table")) {
    const typed = wrapTypewriterTextNodes(el)
    if (typed.units > 0) {
      enqueueStreamTypewriter(enqueueRoot ?? el, typed.unitNodes)
      return false
    }
  }
  return true
}

function animateStreamTailBlock(
  parent: Element,
  child: Node,
  animate: boolean,
  enqueueRoot?: Element,
): void {
  const needsClip =
    animate && child instanceof HTMLElement && prepareStreamTailBlock(child, enqueueRoot)
  parent.appendChild(child)
  if (needsClip && child instanceof HTMLElement) {
    const tokens = getMotionTokens()
    playLayoutAnimation(
      child,
      [{ clipPath: "inset(0 100% 0 0)" }, { clipPath: "inset(0 0 0 0)" }],
      { duration: tokens.fastMs, easing: tokens.easeOut },
    )
  }
}

function rememberStreamFenceDom(el: HTMLElement, fence: StreamMdFencePatch | undefined): void {
  if (!fence) return
  const block = el.querySelector<HTMLElement>("[data-md-stream-fence]")
  if (block) streamFenceDom.set(block, { id: fence.id, doneLen: fence.doneLen })
}

const STREAM_NESTED_CONTAINERS = new Set([
  "UL",
  "OL",
  "LI",
  "BLOCKQUOTE",
  "TABLE",
  "THEAD",
  "TBODY",
  "TR",
  "TH",
  "TD",
  "P",
  "H1",
  "H2",
  "H3",
  "H4",
  "H5",
  "H6",
  "STRONG",
  "EM",
  "A",
  "CODE",
  "DEL",
])

function sameElementAttrs(a: Element, b: Element): boolean {
  const namesA = a.getAttributeNames()
  const namesB = b.getAttributeNames()
  if (namesA.length !== namesB.length) return false
  for (const name of namesA) {
    if (!b.hasAttribute(name) || a.getAttribute(name) !== b.getAttribute(name)) return false
  }
  return true
}

/**
 * Ambil HTML bersih dari elemen live tanpa wrapper animasi streaming
 * (`.stream-flow` / `.type-glyph`) agar perbandingan terhadap HTML markdown
 * baru tetap akurat selama typewriter berjalan.
 */
function cleanInnerHtmlOf(el: Element): string {
  if (!el.querySelector(".stream-flow, .type-glyph")) return el.innerHTML
  const clone = el.cloneNode(true) as Element
  for (const unit of Array.from(clone.querySelectorAll(".type-glyph"))) {
    unit.replaceWith(document.createTextNode(unit.textContent ?? ""))
  }
  for (const span of Array.from(clone.querySelectorAll(".stream-flow"))) {
    const frag = document.createDocumentFragment()
    while (span.firstChild) frag.appendChild(span.firstChild)
    span.replaceWith(frag)
  }
  return clone.innerHTML
}

/**
 * Ambil ekor karakter setelah prefix teks yang sudah ada, sambil menjaga
 * agar tag inline di `nextEl` tetap utuh. Dipakai hanya saat `liveEl` adalah
 * elemen teks/inline dan `nextEl` adalah elemen sejenis yang bertambah panjang.
 */
function tryPatchStreamingNodeInPlace(
  liveEl: Element,
  nextEl: Element,
  enqueueRoot: Element,
): boolean {
  if (liveEl.tagName !== nextEl.tagName) return false
  if (!STREAM_NESTED_CONTAINERS.has(liveEl.tagName)) return false
  if (!sameElementAttrs(liveEl, nextEl)) return false

  // Untuk elemen kontainer beranak (UL/OL/BLOCKQUOTE/TABLE/P/LI/dll.):
  // pertahankan semua anak sebelumnya yang identik dan hanya patch atau tambah
  // anak terakhir sehingga list panjang, tabel, bold, dan inline code tidak
  // pernah di-wipe/re-parse penuh tiap token delta.
  const isBlockListOrTable =
    liveEl.tagName === "UL" ||
    liveEl.tagName === "OL" ||
    liveEl.tagName === "BLOCKQUOTE" ||
    liveEl.tagName === "TABLE" ||
    liveEl.tagName === "THEAD" ||
    liveEl.tagName === "TBODY" ||
    liveEl.tagName === "TR"

  // Fast path: HTML baru adalah ekstensi langsung dari HTML bersih saat ini.
  // Dibatasi ke elemen non-struktural agar <tr>/<td>/<li> tak pernah
  // terbungkus <span class="stream-flow"> (akan dirusak parser HTML).
  const liveCleanHtml = cleanInnerHtmlOf(liveEl)
  const nextHtml = nextEl.innerHTML
  if (nextHtml === liveCleanHtml) return true
  if (!isBlockListOrTable && nextHtml.startsWith(liveCleanHtml)) {
    appendStreamFlowDelta(liveEl, nextHtml.slice(liveCleanHtml.length))
    return true
  }

  const liveKids = Array.from(liveEl.children)
  const nextKids = Array.from(nextEl.children)
  if (nextKids.length === 0) return false

  if (isBlockListOrTable) {
    if (nextKids.length < liveKids.length) return false
    const checkCount = liveKids.length > 0 ? liveKids.length - 1 : 0
    for (let i = 0; i < checkCount; i++) {
      const a = liveKids[i]!
      const b = nextKids[i]!
      if (a.tagName !== b.tagName || !sameElementAttrs(a, b)) return false
      if (cleanInnerHtmlOf(a) !== b.innerHTML) return false
    }
    if (liveKids.length > 0 && nextKids.length >= liveKids.length) {
      const lastLive = liveKids[liveKids.length - 1]!
      const lastNext = nextKids[liveKids.length - 1]!
      if (nextKids.length === liveKids.length) {
        if (tryPatchStreamingNodeInPlace(lastLive, lastNext, enqueueRoot)) return true
        // Bila item terakhir berubah bentuk (mis. bold baru tertutup), ganti
        // hanya item terakhir sambil mempertahankan teks yang sudah tampil dan
        // mengetikkan ekor baru saja.
        if (lastLive.tagName === lastNext.tagName && sameElementAttrs(lastLive, lastNext)) {
          replaceLeafKeepingVisibleText(lastLive, lastNext, enqueueRoot)
          return true
        }
        return false
      }
      // Ada item baru (`nextKids.length > liveKids.length`): pastikan item
      // sebelumnya terfinalisasi, lalu tempel item baru dengan reveal halus.
      if (cleanInnerHtmlOf(lastLive) !== lastNext.innerHTML) {
        if (!tryPatchStreamingNodeInPlace(lastLive, lastNext, enqueueRoot)) {
          replaceLeafKeepingVisibleText(lastLive, lastNext, enqueueRoot)
        }
      }
      for (let i = liveKids.length; i < nextKids.length; i++) {
        animateStreamTailBlock(
          liveEl,
          nextKids[i]!.cloneNode(true),
          i === nextKids.length - 1,
          enqueueRoot,
        )
      }
      return true
    }
    // Kontainer tadinya kosong → tempel semua anak baru.
    for (let i = 0; i < nextKids.length; i++) {
      animateStreamTailBlock(
        liveEl,
        nextKids[i]!.cloneNode(true),
        i === nextKids.length - 1,
        enqueueRoot,
      )
    }
    return true
  }

  // Jalur inline (`<p>Awal <strong>du</strong></p>` → `<p>Awal <strong>dunia</strong></p>`):
  // hanya berlaku bila anak terakhir adalah elemen inline yang sama dan teks di
  // antara anak-anak sebelumnya tidak berubah.
  if (liveKids.length === nextKids.length && liveKids.length > 0) {
    const lastIdx = liveKids.length - 1
    const lastLive = liveKids[lastIdx]!
    const lastNext = nextKids[lastIdx]!
    // Pastikan tidak ada teks baru setelah elemen anak terakhir.
    const liveHasTailText =
      liveEl.lastChild?.nodeType === 3 && (liveEl.lastChild.textContent ?? "").length > 0
    const nextHasTailText =
      nextEl.lastChild?.nodeType === 3 && (nextEl.lastChild.textContent ?? "").length > 0
    if (liveHasTailText || nextHasTailText) return false
    for (let i = 0; i < lastIdx; i++) {
      const a = liveKids[i]!
      const b = nextKids[i]!
      if (a.tagName !== b.tagName || !sameElementAttrs(a, b)) return false
      if (cleanInnerHtmlOf(a) !== b.innerHTML) return false
    }
    // Pastikan panjang teks sebelum elemen terakhir sama (hindari perubahan teks di sela-sela).
    const textBefore = (parent: Element, child: Element): string => {
      let s = ""
      for (const n of Array.from(parent.childNodes)) {
        if (n === child) break
        s += n.textContent ?? ""
      }
      return s
    }
    if (textBefore(liveEl, lastLive) !== textBefore(nextEl, lastNext)) return false
    return tryPatchStreamingNodeInPlace(lastLive, lastNext, enqueueRoot)
  }

  return false
}

/**
 * Patch assistant streaming di tempat: tambah hanya node prefix baru + ganti
 * isi [data-md-tail], tanpa parse ulang HTML jawaban yang sudah selesai. Untuk
 * fence kode yang masih terbuka, baris selesai ditambah inkremental ke span
 * done dan hanya baris aktif yang diganti.
 */
function patchStreamingMarkdownEl(el: HTMLElement, streaming: StreamMdPart): boolean {
  if (!el.classList.contains("assistant-md")) return false
  const oldTail = el.querySelector<HTMLElement>(":scope > [data-md-tail]")
  const oldPrefix = streamMdDomPrefix.get(el)
  if (!oldTail || oldPrefix === undefined || !streaming.prefixHtml.startsWith(oldPrefix)) return false
  const wasFence = Boolean(oldTail.querySelector("[data-md-stream-fence]"))
  let prevShapes = wasFence
    ? null
    : (streamTailShapes.get(oldTail) ?? streamTailShapesOf(oldTail.innerHTML))
  const deltaHtml = streaming.prefixHtml.slice(oldPrefix.length)
  if (deltaHtml) {
    // Saat splitCompletedMarkdownPrefix memindahkan blok selesai dari ekor ke
    // prefixHtml, pindahkan node DOM yang SUDAH ADA alih-alih parse ulang dan
    // menghapus seluruh ekor — mencegah kedip tiap ~512 karakter.
    const movedShapes = !wasFence ? streamTailShapesOf(deltaHtml) : null
    const canMoveExisting =
      Boolean(movedShapes) &&
      movedShapes!.length > 0 &&
      Boolean(prevShapes) &&
      prevShapes!.length >= movedShapes!.length &&
      oldTail.children.length >= movedShapes!.length &&
      movedShapes!.every((shape, idx) => sameStreamTailShape(shape, prevShapes![idx]!))
    if (canMoveExisting) {
      const movedCount = movedShapes!.length
      for (let m = 0; m < movedCount; m++) {
        const first = oldTail.firstElementChild
        if (!first) break
        // Pastikan teks yang sudah pindah ke prefix selalu tampil penuh tanpa
        // tertahan wrapper ketik/opacity sementara.
        unwrapTypewriterUnits(first)
        for (const span of Array.from(first.querySelectorAll(".stream-flow"))) {
          const frag = document.createDocumentFragment()
          while (span.firstChild) frag.appendChild(span.firstChild)
          span.replaceWith(frag)
        }
        el.insertBefore(first, oldTail)
      }
      prevShapes = prevShapes!.slice(movedCount)
      streamTailShapes.set(oldTail, prevShapes)
    } else {
      const tpl = document.createElement("template")
      tpl.innerHTML = deltaHtml
      el.insertBefore(tpl.content, oldTail)
      prevShapes = null
    }
  }
  if (streaming.fence) {
    streamTailShapes.delete(oldTail)
    const fence = streaming.fence
    const block = oldTail.querySelector<HTMLElement>("[data-md-stream-fence]")
    if (block && block.dataset.mdStreamFence === fence.id) {
      const doneEl = block.querySelector<HTMLElement>("[data-md-code-done]")
      const liveEl = block.querySelector<HTMLElement>("[data-md-code-live]")
      if (doneEl && liveEl) {
        const state = streamFenceDom.get(block)
        if (state && state.id === fence.id && state.doneLen <= fence.doneLen) {
          const deltaDone = fence.doneHtml.slice(state.doneLen)
          if (deltaDone) doneEl.insertAdjacentHTML("beforeend", deltaDone)
        } else {
          doneEl.innerHTML = fence.doneHtml
        }
        liveEl.innerHTML = fence.liveHtml
        streamFenceDom.set(block, { id: fence.id, doneLen: fence.doneLen })
      } else {
        stopStreamTypewriter(el)
        oldTail.innerHTML = streaming.tailHtml
        rememberStreamFenceDom(oldTail, fence)
      }
    } else {
      stopStreamTypewriter(el)
      oldTail.innerHTML = streaming.tailHtml
      rememberStreamFenceDom(oldTail, fence)
    }
  } else if (wasFence) {
    // Fence baru saja ditutup: streaming.fence pada segmen hilang. Isi tail
    // saat fence terbuka hanya blok kode ini, jadi node blok kode dipertahankan
    // dan diubah di tempat (bukan rebuild seluruh oldTail); blok teks
    // setelahnya dialirkan lewat animasi ketik yang sama.
    const nextShapes = streamTailShapesOf(streaming.tailHtml)
    const tpl = document.createElement("template")
    tpl.innerHTML = streaming.tailHtml
    const nextChildren = Array.from(tpl.content.children)
    const liveFence = oldTail.querySelector<HTMLElement>("[data-md-stream-fence]")
    const firstNext = nextChildren[0]
    const liveCode = (liveFence?.querySelector("pre code")?.textContent ?? "").replace(/\n+$/, "")
    const nextCode = (firstNext?.querySelector("pre code")?.textContent ?? "").replace(/\n+$/, "")
    const fenceStaysInTail =
      Boolean(liveFence) &&
      firstNext !== undefined &&
      firstNext.tagName === "DIV" &&
      firstNext.classList.contains("md-code-block") &&
      !firstNext.hasAttribute("data-md-stream-fence") &&
      liveCode === nextCode
    if (fenceStaysInTail && liveFence) {
      const block = nextChildren.shift()!
      liveFence.removeAttribute("data-md-stream-fence")
      liveFence.removeAttribute("data-fence-marker")
      const liveCodeEl = liveFence.querySelector("pre code")
      const nextCodeEl = block.querySelector("pre code")
      if (liveCodeEl && nextCodeEl) liveCodeEl.innerHTML = nextCodeEl.innerHTML
      const liveCopy = liveFence.querySelector(".md-copy-btn")
      const nextCopy = block.querySelector(".md-copy-btn")
      const copyText = nextCopy?.getAttribute("data-copy-text")
      if (liveCopy && copyText !== null && copyText !== undefined) {
        liveCopy.setAttribute("data-copy-text", copyText)
      }
    } else if (liveFence) {
      liveFence.remove()
    }
    for (let i = 0; i < nextChildren.length; i++) {
      animateStreamTailBlock(
        oldTail,
        nextChildren[i]!.cloneNode(true),
        i === nextChildren.length - 1,
        el,
      )
    }
    streamTailShapes.set(oldTail, nextShapes)
  } else {
    const nextShapes = streamTailShapesOf(streaming.tailHtml)
    let appended = false
    if (nextShapes && prevShapes && nextShapes.length === prevShapes.length && nextShapes.length > 0) {
      const lastIdx = nextShapes.length - 1
      let prefixSame = true
      for (let i = 0; i < lastIdx; i++) {
        if (!sameStreamTailShape(prevShapes[i]!, nextShapes[i]!)) {
          prefixSame = false
          break
        }
      }
      const prevLast = prevShapes[lastIdx]!
      const nextLast = nextShapes[lastIdx]!
      if (
        prefixSame &&
        prevLast.tag === nextLast.tag &&
        prevLast.attrs === nextLast.attrs &&
        nextLast.inner.startsWith(prevLast.inner)
      ) {
        const child = oldTail.children[lastIdx]
        if (child && child.tagName === prevLast.tag) {
          appendStreamFlowDelta(child, nextLast.inner.slice(prevLast.inner.length))
          streamTailShapes.set(oldTail, nextShapes)
          appended = true
        }
      } else if (prefixSame && prevLast.tag === nextLast.tag && prevLast.attrs === nextLast.attrs) {
        const child = oldTail.children[lastIdx]
        const tpl = document.createElement("template")
        tpl.innerHTML = streaming.tailHtml
        const nextChild = tpl.content.children[lastIdx]
        if (child && nextChild && tryPatchStreamingNodeInPlace(child, nextChild, el)) {
          streamTailShapes.set(oldTail, nextShapes)
          appended = true
        }
      }
    }
    if (
      !appended &&
      nextShapes &&
      prevShapes &&
      nextShapes.length > prevShapes.length &&
      prevShapes.every((shape, i) => sameStreamTailShape(shape, nextShapes[i]!))
    ) {
      const tpl = document.createElement("template")
      tpl.innerHTML = streaming.tailHtml
      const nextChildren = Array.from(tpl.content.children)
      if (nextChildren.length === nextShapes.length) {
        for (let i = prevShapes.length; i < nextChildren.length; i++) {
          animateStreamTailBlock(
            oldTail,
            nextChildren[i]!.cloneNode(true),
            i === nextChildren.length - 1,
            el,
          )
        }
        streamTailShapes.set(oldTail, nextShapes)
        appended = true
      }
    }
    if (!appended) {
      // Pertahankan blok awal yang tidak berubah; ganti hanya blok ekor yang
      // berubah bentuk markdown-nya (mis. penutup **bold**, list, tabel) tanpa
      // menghancurkan blok lain atau memicu efek sembunyi ulang.
      let common = 0
      if (prevShapes && nextShapes && oldTail.children.length === prevShapes.length) {
        const maxCommon = Math.min(prevShapes.length, nextShapes.length)
        while (common < maxCommon && sameStreamTailShape(prevShapes[common]!, nextShapes[common]!)) {
          common++
        }
      }
      if (common > 0 && nextShapes) {
        const tpl = document.createElement("template")
        tpl.innerHTML = streaming.tailHtml
        const nextChildren = Array.from(tpl.content.children)
        if (nextChildren.length === nextShapes.length) {
          // Pertahankan blok 0..common-1 utuh; untuk blok common yang sama
          // tagnya, jaga prefix yang sudah tampil dan ketikkan hanya ekor baru.
          const replaceIdx = common
          const canKeepPrefix =
            replaceIdx < oldTail.children.length &&
            replaceIdx < nextChildren.length &&
            oldTail.children[replaceIdx]!.tagName === nextChildren[replaceIdx]!.tagName &&
            oldTail.children.length === replaceIdx + 1 &&
            nextChildren.length === replaceIdx + 1
          if (canKeepPrefix) {
            replaceLeafKeepingVisibleText(
              oldTail.children[replaceIdx]!,
              nextChildren[replaceIdx]!,
              el,
            )
            streamTailShapes.set(oldTail, nextShapes)
            appended = true
          } else {
            stopStreamTypewriter(el)
            finishStreamTypewriter(el)
            while (oldTail.children.length > common) {
              oldTail.lastElementChild?.remove()
            }
            for (let i = common; i < nextChildren.length; i++) {
              animateStreamTailBlock(
                oldTail,
                nextChildren[i]!.cloneNode(true),
                i === nextChildren.length - 1,
                el,
              )
            }
            streamTailShapes.set(oldTail, nextShapes)
            appended = true
          }
        }
      }
    }
    if (!appended) {
      // Fallback terakhir saat blok tunggal berubah tag (mis. paragraf jadi list):
      // jaga karakter yang sudah tampil bila sama-sama blok teks, jangan flush paksa.
      const prevSingle = oldTail.children.length === 1 ? oldTail.firstElementChild : null
      const tpl = document.createElement("template")
      tpl.innerHTML = streaming.tailHtml
      const nextSingle = tpl.content.children.length === 1 ? tpl.content.firstElementChild : null
      if (
        prevSingle &&
        nextSingle &&
        prevSingle.tagName === nextSingle.tagName &&
        sameElementAttrs(prevSingle, nextSingle)
      ) {
        replaceLeafKeepingVisibleText(prevSingle, nextSingle, el)
        streamTailShapes.set(oldTail, nextShapes)
      } else {
        stopStreamTypewriter(el)
        oldTail.innerHTML = streaming.tailHtml
        streamTailShapes.set(oldTail, nextShapes)
      }
    }
  }
  streamMdDomPrefix.set(el, streaming.prefixHtml)
  return true
}

function rememberStreamMdPrefix(article: HTMLElement, next: TurnInnerParts): void {
  if (!next.streaming) return
  const el = article.children[next.streaming.index]
  if (el instanceof HTMLElement && el.classList.contains("assistant-md")) {
    streamMdDomPrefix.set(el, next.streaming.prefixHtml)
    const tail = el.querySelector<HTMLElement>(":scope > [data-md-tail]")
    if (tail && !next.streaming.fence) {
      // Catat shape HTML bersih segera setelah rebuild agar patch pertama tidak
      // mem-parse ulang DOM yang sudah terbungkus .type-glyph/.stream-flow.
      streamTailShapes.set(tail, streamTailShapesOf(next.streaming.tailHtml))
    }
    rememberStreamFenceDom(el, next.streaming.fence)
  }
}

/** Finalisasi turn: streaming .assistant-md dipakai ulang (termasuk yang punya
 *  prefixHtml) bila HTML gabungannya sudah sama dengan HTML final. */
function tryFinalizeStreamingAssistant(el: HTMLElement, finalHtml: string): boolean {
  if (!el.classList.contains("assistant-md") || el.dataset.mdStream !== "1") return false
  if (el.querySelector("[data-md-stream-fence]")) return false
  const tail = el.querySelector<HTMLElement>(":scope > [data-md-tail]")
  if (!tail) return false
  stopStreamTypewriter(el)
  unwrapTypewriterUnits(tail)
  for (const span of Array.from(tail.querySelectorAll(".stream-flow"))) {
    const frag = document.createDocumentFragment()
    while (span.firstChild) frag.appendChild(span.firstChild)
    span.replaceWith(frag)
  }
  const tpl = document.createElement("template")
  tpl.innerHTML = finalHtml
  const finalEl = tpl.content.firstElementChild
  if (!(finalEl instanceof HTMLElement) || !finalEl.classList.contains("assistant-md")) return false
  const domPrefix = streamMdDomPrefix.get(el) ?? ""
  const hasPrefixNodes = Array.from(el.childNodes).some(
    (node) => node !== tail && !(node.nodeType === 3 && !(node.textContent ?? "").trim()),
  )
  if (hasPrefixNodes && !domPrefix) return false
  if (finalEl.innerHTML !== domPrefix + tail.innerHTML) return false
  while (tail.firstChild) el.insertBefore(tail.firstChild, tail)
  tail.remove()
  el.removeAttribute("data-md-stream")
  streamMdDomPrefix.delete(el)
  streamTailShapes.delete(el)
  streamTailShapes.delete(tail)
  return true
}

/**
 * Patch isi article per blok: hanya blok yang HTML-nya berubah yang diparse ulang.
 * Chunk streaming biasanya hanya mengubah blok teks terakhir, jadi blok sebelumnya
 * (beserta seleksi teks di dalamnya) tidak ikut hancur. Fallback ke rebuild penuh
 * saat jumlah blok berubah, sehingga perilaku lama tetap menjadi jaring aman.
 */
function footerPartHtml(parts: readonly string[] | undefined): string | undefined {
  if (!parts) return undefined
  for (let i = parts.length - 1; i >= 0; i--) {
    const part = parts[i]!
    if (part.startsWith('<div class="turn-footer"')) return part
  }
  return undefined
}

/** Footer narasi berubah (mis. selesai turn: Copy · durasi · berkas): geser masuk. */
function animateTurnFooterChange(
  article: HTMLElement,
  prevParts: readonly string[] | undefined,
  nextParts: readonly string[],
): void {
  if (!prevParts) return
  const prevFooter = footerPartHtml(prevParts)
  const nextFooter = footerPartHtml(nextParts)
  if (!nextFooter || prevFooter === nextFooter) return
  const footerEl = article.querySelector<HTMLElement>(":scope > .turn-footer")
  if (!footerEl) return
  const tokens = getMotionTokens()
  playLayoutAnimation(
    footerEl,
    [
      { opacity: 0.45, transform: "translateX(-5px)" },
      { opacity: 1, transform: "translateX(0)" },
    ],
    { duration: tokens.fastMs, easing: tokens.easeOut },
  )
}

/** Posisi kiri tiap part rekap per klaster, diukur SEBELUM DOM diganti. */
type RecapPartLayout = Map<string, Map<string, number>>

function snapshotRecapLayout(root: ParentNode): RecapPartLayout {
  const out: RecapPartLayout = new Map()
  for (const chip of root.querySelectorAll<HTMLElement>(".act-chip-tools[data-toggle-cluster]")) {
    const clusterKey = chip.dataset.toggleCluster
    if (!clusterKey) continue
    const cats = chip.querySelector<HTMLElement>(".tool-recap-categories")
    if (!cats) continue
    const parts = new Map<string, number>()
    for (const part of cats.querySelectorAll<HTMLElement>(":scope > .tool-recap-part[data-recap-key]")) {
      const key = part.dataset.recapKey
      if (!key || typeof part.getBoundingClientRect !== "function") continue
      parts.set(key, part.getBoundingClientRect().left)
    }
    out.set(clusterKey, parts)
  }
  return out
}

/**
 * Motion rekap tool:
 * - part lama bergeser ke kanan mengikuti ruang baru (FLIP translateX);
 * - part jenis tool baru mengalir masuk lewat clip-path (tanpa fade).
 * Part yang sama tidak dianimasikan ulang kecuali posisinya benar-benar berubah.
 * Angka yang berubah sudah membawa markup `.num-morph` (roll vertikal) sendiri.
 */
function recapHtmlChanged(prev: readonly string[] | undefined, next: readonly string[]): boolean {
  if (!prev) return false
  const prevRecap = prev.filter((p) => p.includes("tool-recap-categories"))
  const nextRecap = next.filter((p) => p.includes("tool-recap-categories"))
  if (prevRecap.length !== nextRecap.length) return true
  for (let i = 0; i < prevRecap.length; i++) {
    if (prevRecap[i] !== nextRecap[i]) return true
  }
  return false
}

function animateRecapTransition(
  root: ParentNode,
  prev: RecapPartLayout | null,
): void {
  if (!prev || prefersReducedMotion()) return
  const tokens = getMotionTokens()
  // Batch semua pembacaan layout SEBELUM menulis animasi agar tidak
  // memicu layout thrash per part saat update rekap.
  type RecapJob =
    | { kind: "new"; part: HTMLElement }
    | { kind: "shift"; part: HTMLElement; dx: number }
  const jobs: RecapJob[] = []
  for (const chip of root.querySelectorAll<HTMLElement>(".act-chip-tools[data-toggle-cluster]")) {
    const clusterKey = chip.dataset.toggleCluster
    if (!clusterKey) continue
    const cats = chip.querySelector<HTMLElement>(".tool-recap-categories")
    if (!cats) continue
    const prevParts = prev.get(clusterKey)
    for (const part of cats.querySelectorAll<HTMLElement>(":scope > .tool-recap-part[data-recap-key]")) {
      const key = part.dataset.recapKey
      if (!key || typeof part.getBoundingClientRect !== "function") continue
      const oldLeft = prevParts?.get(key)
      if (oldLeft === undefined) {
        jobs.push({ kind: "new", part })
        continue
      }
      const dx = oldLeft - part.getBoundingClientRect().left
      if (Math.abs(dx) >= 0.5) jobs.push({ kind: "shift", part, dx })
    }
  }
  for (const job of jobs) {
    if (job.kind === "new") {
      playLayoutAnimation(
        job.part,
        [{ clipPath: "inset(0 100% 0 0)" }, { clipPath: "inset(0 0 0 0)" }],
        { duration: tokens.smoothMs, easing: tokens.easeOut },
      )
    } else {
      playLayoutAnimation(
        job.part,
        [{ transform: `translateX(${job.dx}px)` }, { transform: "translateX(0)" }],
        { duration: tokens.smoothMs, easing: tokens.easeMorph },
      )
    }
  }
}

function patchTurnArticle(article: HTMLElement, next: TurnInnerParts): void {
  const parts = next.parts
  const prevParts = turnArticleParts.get(article)
  // Jangan membaca rect rekap pada setiap delta teks: animasi rekap hanya
  // dibutuhkan bila HTML blok rekap memang berubah.
  const recapChanged = recapHtmlChanged(prevParts, parts)
  const prevRecap = recapChanged ? snapshotRecapLayout(article) : null
  const prevCount = prevParts?.length ?? 0
  const plan = planTurnPatch(prevParts, parts, article.children.length)
  // Blok baru di ekor (mis. footer selesai turn / klaster tool pertama):
  // pertahankan blok lama, finalisasi streaming di tempat, lalu append sisanya.
  const tailAppend =
    plan.mode === "rebuild" &&
    Boolean(prevParts) &&
    prevCount > 0 &&
    parts.length > prevCount &&
    article.children.length === prevCount &&
    prevParts!.slice(0, prevCount - 1).every((part, i) => part === parts[i])
  if (tailAppend) {
    const lastOld = article.children[prevCount - 1]
    const nextLastHtml = parts[prevCount - 1]!
    if (lastOld instanceof HTMLElement) {
      const unchanged = prevParts![prevCount - 1] === nextLastHtml
      if (!unchanged && !tryFinalizeStreamingAssistant(lastOld, nextLastHtml)) {
        lastOld.outerHTML = nextLastHtml
      }
    }
    const tailHtml = parts.slice(prevCount).join("")
    if (tailHtml) {
      const tpl = document.createElement("template")
      tpl.innerHTML = tailHtml
      article.appendChild(tpl.content)
    }
    rememberStreamMdPrefix(article, next)
  } else if (plan.mode === "rebuild") {
    article.innerHTML = parts.join("")
    rememberStreamMdPrefix(article, next)
  } else {
    for (const i of plan.indices) {
      const el = article.children[i]
      if (!el) {
        article.innerHTML = parts.join("")
        rememberStreamMdPrefix(article, next)
        break
      }
      const streamEl = el instanceof HTMLElement ? el : null
      if (
        next.streaming &&
        next.streaming.index === i &&
        streamEl &&
        patchStreamingMarkdownEl(streamEl, next.streaming)
      ) {
        continue
      }
      if (streamEl && tryFinalizeStreamingAssistant(streamEl, parts[i]!)) {
        continue
      }
      el.outerHTML = parts[i]!
      rememberStreamMdPrefix(article, next)
    }
  }
  if (recapChanged) animateRecapTransition(article, prevRecap)
  animateTurnFooterChange(article, prevParts, parts)
  turnArticleParts.set(article, parts)
}

let deferredSelectionRender = false
// Gestur drag/scroll pengguna di dalam panel expand sedang aktif: JANGAN rebuild
// DOM turn selagi gestur hidup — innerHTML swap membunuh drag scrollbar & seleksi
// teks di tengah gestur (terasa "scroll macet").
let panelGestureActive = false
let panelGestureStartedAt = 0
let deferredPanelRender = false
// Waktu terakhir user scroll menjauh dari bottom (wheel / scroll listener):
// suppress snap-to-bottom otomatis sebentar agar view tidak bertarung dengan user.
let userScrollTakeoverAt = 0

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
  // Setelah snap kita pasti di dasar: lewati pembacaan layout kedua di update tombol.
  updateScrollBottomBtn(0)
}

/**
 * Matikan scroll anchoring sebentar saat kita menggeser `scrollTop` manual
 * (operasi "muat turn sebelumnya"). Tanpa ini browser bisa mengoreksi offset
 * yang sama sekali lagi, sehingga posisi baca melompat dua kali. Kelas selalu
 * dilepas pada frame berikutnya, dengan jaring aman timeout bila jendela
 * tersembunyi (rAF bisa tidak jalan).
 */
let anchorOffSeq = 0
function suspendTranscriptScrollAnchor(): void {
  elTranscript.classList.add("anchor-off")
  const seq = ++anchorOffSeq
  const restore = (): void => {
    if (seq !== anchorOffSeq) return
    elTranscript.classList.remove("anchor-off")
  }
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(restore)
  else restore()
  setTimeout(restore, 300)
}

function beginTranscriptBottomPin(): void {
  pinBottomUntilUserScroll = true
  const seq = ++pinBottomFrameSeq
  snapTranscriptToBottomNow()
  if (typeof requestAnimationFrame === "function") {
    requestAnimationFrame(() => {
      if (seq !== pinBottomFrameSeq || !pinBottomUntilUserScroll) return
      snapTranscriptToBottomNow()
    })
  }
  setTimeout(() => {
    if (seq !== pinBottomFrameSeq || !pinBottomUntilUserScroll) return
    snapTranscriptToBottomNow()
  }, 90)
}

/** Pindah sesi: riwayat baru settles naik tipis (transform-only, tanpa fade/bounce). */
function animateTranscriptSessionSwitch(): void {
  const tokens = getMotionTokens()
  playLayoutAnimation(
    elTranscript,
    [{ transform: "translateY(2px)" }, { transform: "translateY(0)" }],
    { duration: tokens.fastMs, easing: tokens.easeOut },
  )
}

function renderTranscript(scrollToBottom: boolean): void {
  renderRunningBanner()
  const nextRenderedSid = state.live?.sid ?? state.pendingSid ?? null
  const sessionChanged = Boolean(
    transcriptRenderedSid && nextRenderedSid && transcriptRenderedSid !== nextRenderedSid,
  )
  transcriptRenderedSid = nextRenderedSid
  if (sessionChanged) lastMorphNumberValues.clear()
  const prevScroll = elTranscript.scrollTop
  if (state.turns.length === 0) {
    for (const m of elTranscript.querySelectorAll(".transcript-history-more")) m.remove()
    const welcome = elTranscript.querySelector<HTMLElement>(".welcome-empty")
    if (!welcome || welcome.dataset.lang !== state.lang) {
      elTranscript.innerHTML = buildWelcomeHtml()
    }
    updateScrollBottomBtn()
    if (sessionChanged) animateTranscriptSessionSwitch()
    notifyTranscriptRenderedForSidebarLoad(transcriptRenderedSid)
    return
  }

  for (const w of elTranscript.querySelectorAll(".welcome-empty")) w.remove()

  const sel = window.getSelection()
  const hasSel = Boolean(sel && !sel.isCollapsed)

  const startIdx = Math.max(0, state.turns.length - visibleTurnsLimit)
  const canFetchEarlier =
    startIdx === 0 &&
    state.historyWindow?.hasMore === true &&
    state.historyWindow.nextBeforeOrdinal !== null
  let moreBox = elTranscript.querySelector<HTMLElement>(".transcript-history-more")
  if (startIdx > 0 || canFetchEarlier) {
    if (!moreBox) {
      moreBox = document.createElement("div")
      moreBox.className = "transcript-history-more"
    }
    const stepCount = Math.min(TRANSCRIPT_LOAD_STEP, startIdx)
    const label =
      startIdx > 0
        ? tr(
            `Tampilkan ${stepCount} dari ${startIdx} pesan sebelumnya`,
            `Show ${stepCount} of ${startIdx} earlier turns`,
          )
        : tr("Tampilkan pesan sebelumnya", "Show earlier turns")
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
  // Pertahanan terakhir terhadap turnId duplikat di store (race adopsi optimistic):
  // kunci DOM kembar membuat dua turn saling menimpa satu article — narasi satu
  // turn "hilang" sampai rebuild. occurrences menamai kunci kedua dan seterusnya
  // (`<tid>#n`) supaya KEDUA turn tetap terlihat; handler klik yang membaca
  // Number(dataset.turnId) dengan aman no-op (NaN) untuk kunci gabungan.
  const tidOccurrences = new Map<string, number>()
  // Kelompokkan entri expanded per turn SEKALI agar per-turn signature tidak
  // memindai seluruh Map tiap frame.
  const turnKeyOf = (k: string): string => {
    const i = k.indexOf(":")
    return i > 0 ? k.slice(0, i) : ""
  }
  const panelsByTurn = new Map<string, string[]>()
  for (const [k, v] of expandedClusterPanels) {
    const base = turnKeyOf(k)
    ;(panelsByTurn.get(base) ?? panelsByTurn.set(base, []).get(base)!).push(`${k}=${v}`)
  }
  const detailsByTurn = new Map<string, string[]>()
  for (const [k, v] of expandedActivityDetails) {
    const base = turnKeyOf(k)
    ;(detailsByTurn.get(base) ?? detailsByTurn.set(base, []).get(base)!).push(
      `${k}=${[...v].sort().join("+")}`,
    )
  }
  const filtersByTurn = new Map<string, string[]>()
  for (const [k, v] of expandedClusterFilters) {
    const base = turnKeyOf(k)
    ;(filtersByTurn.get(base) ?? filtersByTurn.set(base, []).get(base)!).push(`${k}=${v}`)
  }
  for (let i = startIdx; i < state.turns.length; i++) {
    const turn = state.turns[i]!
    const baseKey = String(turn.turnId)
    const occurrence = tidOccurrences.get(baseKey) ?? 0
    tidOccurrences.set(baseKey, occurrence + 1)
    const tidKey = occurrence === 0 ? baseKey : `${baseKey}#${occurrence}`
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

    const openPanelsSig = (panelsByTurn.get(tidKey) ?? []).join(",")
    const openDetailsSig = (detailsByTurn.get(tidKey) ?? []).join(",")
    const openFiltersSig = (filtersByTurn.get(tidKey) ?? []).join(",")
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
      if (panelGestureActive) {
        // Pengaman: jika pointerup tidak pernah tiba (edge case webview), jangan
        // tunda render selamanya — setelah 5 detik anggap gestur selesai.
        if (Date.now() - panelGestureStartedAt < 5_000) {
          deferredPanelRender = true
          continue
        }
        panelGestureActive = false
      }
      // Pertahankan posisi scroll & tinggi panel expand yang sedang dibuka agar tidak jitter saat update live.
      const panelScrolls = new Map<string, { top: number; atBottom: boolean; height: number }>()
      for (const box of article.querySelectorAll<HTMLElement>("[data-expand-scroll]")) {
        const sid = box.dataset.expandScroll
        if (sid) {
          panelScrolls.set(sid, {
            top: box.scrollTop,
            atBottom: box.scrollHeight - box.scrollTop - box.clientHeight < 12,
            height: box.getBoundingClientRect().height,
          })
        }
      }

      patchTurnArticle(article, buildTurnInnerHtmlParts(turn))
      article.dataset.rev = sig

      // Mode "follow" thinking live: panel yang BARU dibuka selagi thinking masih
      // di-stream mulai dari bottom dan terus mengikuti teks terbaru. User scroll
      // ke atas → prev.atBottom false → stay di posisi baca; kembali ke bottom →
      // follow hidup lagi. Panel sesi selesai tetap mulai dari atas (mode baca).
      const thinkingStreaming =
        turn.status === "running" &&
        state.live?.runState.status === "RUNNING" &&
        turn.segments[turn.segments.length - 1]?.kind === "thinking"
      // Batch read → satu write: membaca scrollHeight di tengah loop tulis memaksa
      // layout ulang tiap panel (thrash). Ukur semua target dulu, lalu tulis sekali.
      // Selama streaming aktif, jangan restart height-morph agar panel tidak memompa.
      const scrollTargets: Array<{ box: HTMLElement; top: number }> = []
      for (const box of article.querySelectorAll<HTMLElement>("[data-expand-scroll]")) {
        const sid = box.dataset.expandScroll
        const prev = sid ? panelScrolls.get(sid) : undefined
        if (prev) {
          scrollTargets.push({ box, top: prev.atBottom ? box.scrollHeight : prev.top })
        } else if (thinkingStreaming) {
          scrollTargets.push({ box, top: box.scrollHeight })
        }
      }
      for (const { box, top } of scrollTargets) box.scrollTop = top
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
  if (sessionChanged) animateTranscriptSessionSwitch()
  notifyTranscriptRenderedForSidebarLoad(transcriptRenderedSid)
}

/** Tinggi komposer: minimum 40px, tumbuh hingga 5 baris (line-height 20px + padding 4px). */
const COMPOSER_MIN_HEIGHT = 40
const COMPOSER_LINE_HEIGHT = 20
const COMPOSER_MAX_LINES = 5
const COMPOSER_MAX_HEIGHT = COMPOSER_MAX_LINES * COMPOSER_LINE_HEIGHT + 4

/** Ubah tinggi textarea secara halus tanpa loncatan atau kilatan scrollbar. */
function setTextareaHeightSmooth(
  el: HTMLTextAreaElement,
  minHeight: number,
  maxHeight: number,
  isEmpty: boolean,
): void {
  const fromH = el.isConnected ? el.getBoundingClientRect().height : 0
  // Batalkan animasi tinggi sebelumnya agar pembacaan scrollHeight mengukur
  // tinggi konten asli, bukan frame animasi yang sedang berjalan.
  const prevAnim = activeLayoutAnimations.get(el)
  if (prevAnim) {
    activeLayoutAnimations.delete(el)
    try {
      prevAnim.cancel()
    } catch {}
    el.classList.remove("is-resizing")
  }
  const nextH = isEmpty
    ? minHeight
    : (() => {
        el.style.height = "auto"
        return Math.min(maxHeight, Math.max(minHeight, el.scrollHeight))
      })()
  el.style.height = `${nextH}px`
  if (fromH <= 0 || Math.abs(nextH - fromH) < 1) return
  const hideScrollbar = Math.max(fromH, nextH) < maxHeight
  if (hideScrollbar) el.classList.add("is-resizing")
  const tokens = getMotionTokens()
  const anim = playLayoutAnimation(
    el,
    [{ height: `${fromH}px` }, { height: `${nextH}px` }],
    { duration: tokens.fastMs, easing: tokens.easeOut },
  )
  if (!anim) {
    el.classList.remove("is-resizing")
    return
  }
  const clearResize = (): void => {
    if (activeLayoutAnimations.get(el) === undefined) el.classList.remove("is-resizing")
  }
  anim.addEventListener("finish", clearResize)
  anim.addEventListener("cancel", clearResize)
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
  // Komposer tumbuh hingga 5 baris lalu menggulir; footer ikut di dalam kotak
  // sehingga tinggi total tetap ringkas. Maksimum harus sama dengan max-height CSS.
  setTextareaHeightSmooth(elComposer, COMPOSER_MIN_HEIGHT, COMPOSER_MAX_HEIGHT, !val)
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
      .map((f) => ({ kind: "file", label: `@${f}`, desc: tr("berkas", "file"), value: f }))
  } else {
    ddItems = []
  }

  if (ddItems.length === 0) {
    elComposer.setAttribute("aria-expanded", "false")
    elComposer.removeAttribute("aria-activedescendant")
    setSmoothVisible(elDropdown, false, getMotionTokens().instantMs, () => {
      elDropdown.innerHTML = ""
      updateScrollBottomBtn()
    })
    ddIndex = 0
    updateScrollBottomBtn()
    return
  }
  if (ddIndex >= ddItems.length) ddIndex = 0
  setSmoothVisible(elDropdown, true, getMotionTokens().instantMs)
  updateScrollBottomBtn()
  elDropdown.setAttribute("aria-label", tr("Saran file", "File suggestions"))
  elComposer.setAttribute("aria-expanded", "true")
  elComposer.setAttribute("aria-controls", "dropdown")
  elComposer.setAttribute("aria-autocomplete", "list")
  elComposer.setAttribute("aria-activedescendant", `dd-opt-${ddIndex}`)
  elDropdown.innerHTML = ddItems
    .map((item, idx) => {
      const dev = resolveDeviconForPath(item.value)
      const iconHtml = dev ? renderDeviconImgHtml(dev, 15) : biIcon("file-earmark-text")
      return (
        `<div class="dd-item ${idx === ddIndex ? "active" : ""}" data-dd-idx="${idx}" id="dd-opt-${idx}" role="option" aria-selected="${idx === ddIndex ? "true" : "false"}">` +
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
  }
  pendingStopRetryTimer = setTimeout(tick, PENDING_STOP_FLUSH_MS)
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

/**
 * Kirim prompt sebagai turn baru (jalur idle / fallback dari steer yang ditolak
 * daemon). Placeholder optimistik langsung tampil di transkrip; RPC yang gagal
 * mengembalikan prompt + lampiran ke composer tanpa meninggalkan gelembung hantu.
 */
async function submitPromptAsNewTurn(
  raw: string,
  files: DesktopAttachmentSelectionDto[],
): Promise<void> {
  const submitSid = state.live?.sid
  if (!submitSid) return
  state.failureBanner = null
  renderFailureBanner()
  if (files.length > 0) {
    attachedFiles = []
    renderAttachments()
  }
  autoResizeComposer()
  updateDropdown()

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

async function submitComposer(): Promise<void> {
  if (submitPending) return
  // Dialog izin/pertanyaan memblokir kirim: satu Enter tidak boleh mengirim
  // pesan sekaligus menolak approval (audit 2026-12-14 H2).
  if (state.pendingApprovals.length > 0 || state.pendingAsks.length > 0) {
    showToast(
      tr(
        "Selesaikan dialog izin atau pertanyaan dulu",
        "Resolve the permission dialog or question first",
      ),
      2_500,
      "warn",
    )
    return
  }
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
    const steerSid = state.live.sid
    promptHistory.push(raw)
    historyCursor = -1
    elComposer.value = ""
    pasteBlocks = []
    autoResizeComposer()
    updateDropdown()
    const runningTurn = [...state.turns].reverse().find((turn) => turn.status === "running")
    const recovery = runningTurn ? getPromptRecovery(runningTurn) : undefined
    const steerAttempt = { prompt: raw }
    recovery?.steers.push(steerAttempt)
    renderSendStopBtn()
    const steerAttachments = [...attachedFiles]
    try {
      const res = await rpc.request.steerTurn({
        sid: steerSid,
        text: raw,
        ...(steerAttachments.length > 0
          ? { attachmentSelectionIds: steerAttachments.map((file) => file.selectionId) }
          : {}),
      })
      if (state.live?.sid !== steerSid) return
      if (res.steered) {
        if (steerAttachments.length > 0) {
          // Host sudah mengirim path lampiran di belakang layar dan mengonsumsi tiketnya.
          attachedFiles = []
          renderAttachments()
          renderSendStopBtn()
        }
        showToast(
          steerAttachments.length > 0
            ? tr(
                "Steer dan lampiran dikirim ke step berikutnya",
                "Steer and attachments queued for the next step",
              )
            : tr("Steer disisipkan ke step berikutnya", "Steer queued for the next step"),
        )
        return
      }
      // `RUNNING` lokal bisa basi (turn baru selesai / sesi sedang settle) atau
      // kernel sedang fase verify sehingga steer ditolak. Jangan buang prompt:
      // jalankan sebagai turn baru; daemon memutuskan (bila masih sibuk, submit
      // ditolak dan prompt + lampiran dikembalikan ke composer).
      if (recovery) {
        const idx = recovery.steers.indexOf(steerAttempt)
        if (idx >= 0) recovery.steers.splice(idx, 1)
      }
      await submitPromptAsNewTurn(raw, [...attachedFiles])
      return
    } catch (e) {
      if (recovery) {
        const idx = recovery.steers.indexOf(steerAttempt)
        if (idx >= 0) recovery.steers.splice(idx, 1)
      }
      if (state.live?.sid !== steerSid) return
      restorePromptToComposer(raw)
      toastError(e, tr("Gagal menyisipkan steer", "Failed to queue steer"))
    }
    return
  }

  const files = [...attachedFiles]
  promptHistory.push(raw)
  historyCursor = -1
  elComposer.value = ""
  pasteBlocks = []
  autoResizeComposer()
  updateDropdown()
  await submitPromptAsNewTurn(raw, files)
}

async function startNewSession(): Promise<void> {
  if (!state.daemon?.cwd) return
  const myEpoch = ++activeSwitchEpoch
  abortSidebarSessionLoad()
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

/**
 * Boot gagal (RPC reject): tampilkan empty state persisten dengan alasan +
 * tombol "Coba lagi" — bukan hanya toast 10 dtk lalu layar kosong tanpa jalan pulih.
 */
function renderBootFailureState(detail: string): void {
  const isEn = state.lang === "en"
  elTranscript.innerHTML =
    `<section class="welcome-empty boot-failure" role="alert" aria-label="${isEn ? "Session failed to load" : "Sesi gagal dimuat"}">` +
    `<div class="welcome-title">${isEn ? "Could not load the session" : "Sesi gagal dimuat"}</div>` +
    `<div class="welcome-sub">${isEn ? "Check the daemon connection or configuration, then try again." : "Periksa koneksi daemon atau konfigurasi, lalu coba lagi."}</div>` +
    `<div class="boot-failure-detail">${escapeHtml(detail.slice(0, 300))}</div>` +
    `<button type="button" class="boot-retry" data-boot-retry>${biIcon("arrow-clockwise")}<span>${isEn ? "Try again" : "Coba lagi"}</span></button>` +
    `</section>`
  const retry = elTranscript.querySelector<HTMLButtonElement>("[data-boot-retry]")
  if (retry) retry.onclick = () => void boot()
  elComposer.disabled = true
  renderFooter()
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
        renderSettingsPane("workspace", true, true)
      }
    } else if (res.error) toastError(res.error)
  } catch (e) {
    toastError(e, tr("Gagal mengubah PermissionMode", "Failed to switch PermissionMode"))
  } finally {
    modeToggleInFlight = false
  }
}


function getSettingsTabs(): SettingsTabItem[] {
  return buildSettingsTabs(state.lang === "en")
}

function restoreFocusAfterModal(): void {
  // Backdrop bisa masih beranimasi tutup (kelas `closing`, belum `hidden`);
  // yang menentukan dialog selesai adalah antrean runtime yang kosong.
  if (state.pendingApprovals.length > 0 || state.pendingAsks.length > 0) return
  const active = document.activeElement
  const focusIsFree = !active || active === document.body || elRuntimeBackdrop.contains(active)
  if (!focusIsFree) return
  if (activeModal?.kind === "settings") {
    const pane = elModalBackdrop.querySelector<HTMLElement>(".side-btn.active")
    pane?.focus()
  } else if (!activeModal) {
    elComposer.focus()
  }
}

// Konten tab Settings memanggil renderFooter/renderModal saat state berubah.

function formatRuntimeTtl(rem: number, isEn: boolean): string {
  if (rem > 0) return isEn ? `Expires in ${rem}s` : `Kedaluwarsa dalam ${rem}s`
  return isEn ? "Expired" : "Kedaluwarsa"
}

function syncRuntimeTtlTimer(): void {
  const hasRuntime = state.pendingApprovals.length > 0 || state.pendingAsks.length > 0
  if (hasRuntime && !runtimeTtlTimer) {
    runtimeTtlTimer = setInterval(() => {
      const isEn = state.lang === "en"
      for (const el of elRuntimeBackdrop.querySelectorAll<HTMLElement>("[data-ttl-expires]")) {
        const exp = Number(el.dataset.ttlExpires)
        if (!Number.isFinite(exp) || exp <= 0) continue
        const rem = Math.max(0, Math.ceil((exp - Date.now()) / 1000))
        el.textContent = formatRuntimeTtl(rem, isEn)
        const announce = el.parentElement?.querySelector<HTMLElement>("[data-ttl-announce]")
        if (rem === 0 && announce && !announce.textContent) {
          announce.textContent = isEn ? "The dialog expired" : "Dialog kedaluwarsa"
        }
      }
    }, 1_000)
  } else if (!hasRuntime && runtimeTtlTimer) {
    clearInterval(runtimeTtlTimer)
    runtimeTtlTimer = null
  }
}

function renderRuntimeDialogs(): void {
  // Setiap perubahan dialog (termasuk snapshot sesi) memperbarui judul/tray/toast.
  scheduleAttentionPush()
  const isEn = state.lang === "en"
  // Guard signature: event daemon/runtime lain tidak boleh membangun ulang dialog
  // yang isinya sama — itu penyebab bar TTL mengulang animasi dan caret melompat
  // di textarea pertanyaan.
  const headApproval = state.pendingApprovals[0]
  const headAsk = state.pendingAsks[0]
  const dialogSig = headApproval
    ? [
        "a",
        headApproval.approvalId,
        headApproval.expiresAt ?? 0,
        headApproval.canAlways ? 1 : 0,
        runtimeDecisionBusy?.kind === "approval" && runtimeDecisionBusy.id === headApproval.approvalId ? 1 : 0,
        headApproval.tool,
        headApproval.summary ?? "",
        isEn ? 1 : 0,
      ].join("\u0001")
    : headAsk
      ? [
          "q",
          headAsk.askId,
          headAsk.expiresAt ?? 0,
          (headAsk.options ?? []).join("\u0002"),
          headAsk.question,
          runtimeDecisionBusy?.kind === "ask" && runtimeDecisionBusy.id === headAsk.askId ? 1 : 0,
          isEn ? 1 : 0,
        ].join("\u0001")
      : ""
  if (
    dialogSig &&
    dialogSig === lastRuntimeDialogSig &&
    !elRuntimeBackdrop.classList.contains("hidden")
  ) {
    // Dialog yang sama masih tampil: cukup segarkan timer TTL, DOM tidak disentuh.
    syncRuntimeTtlTimer()
    return
  }
  lastRuntimeDialogSig = dialogSig
  // Re-render tidak boleh mencuri fokus atau menghapus jawaban yang diketik.
  // Fokus hanya dipertahankan untuk input jawaban ask (caret lanjut mengetik);
  // tombol keputusan tidak boleh diwarisi ke dialog baru (mis. fokus "Ya" milik
  // approval sebelumnya membuat Enter berikutnya mengizinkan approval baru).
  const previousFocusEl =
    document.activeElement instanceof HTMLElement ? document.activeElement : null
  const previousFocusId =
    previousFocusEl && elRuntimeBackdrop.contains(previousFocusEl) && previousFocusEl.id === "ask-input"
      ? previousFocusEl.id
      : ""
  const previousAskValue =
    (
      document.getElementById("ask-input") as HTMLInputElement | HTMLTextAreaElement | null
    )?.value ?? ""
  const restoreDialogFocus = (fallbackId: string): void => {
    const preferred = previousFocusId ? document.getElementById(previousFocusId) : null
    const target = preferred ?? document.getElementById(fallbackId)
    if (target instanceof HTMLElement) target.focus()
  }
  const pendingApproval: DesktopApprovalDto | undefined = state.pendingApprovals[0]
  if (pendingApproval) {
    const busy =
      runtimeDecisionBusy?.kind === "approval" && runtimeDecisionBusy.id === pendingApproval.approvalId
    const desc = describeApproval(pendingApproval.tool, pendingApproval.summary || "", state.lang)
    const ttlMs = pendingApproval.expiresAt
      ? Math.max(0, pendingApproval.expiresAt - Date.now())
      : null
    const ttlLabel = ttlMs !== null ? formatRuntimeTtl(Math.ceil(ttlMs / 1000), isEn) : ""
    const ttlAria =
      ttlMs !== null && pendingApproval.expiresAt
        ? `<div class="sr-only"><span role="timer" data-ttl-expires="${pendingApproval.expiresAt}">${ttlLabel}</span>` +
          `<span aria-live="polite" data-ttl-announce></span></div>`
        : ""
    const ttlBar =
      ttlMs !== null
        ? `<div class="approval-ttl" aria-hidden="true" style="--ttl-ms:${ttlMs}ms"><span></span></div>`
        : ""
    setSmoothVisible(elRuntimeBackdrop, true, getMotionTokens().exitMs)
    elRuntimeBackdrop.innerHTML =
      `<div class="modal approval-mini" role="alertdialog" aria-modal="true" aria-labelledby="apr-question">` +
      `<button type="button" class="approval-close" id="apr-close" aria-label="${isEn ? "Close (deny)" : "Tutup (tolak)"}"${busy ? " disabled" : ""}>${biIcon("x-lg")}</button>` +
      `<div class="approval-body">` +
      `<div class="approval-question" id="apr-question">${escapeHtml(desc.title)}</div>` +
      `${desc.subject ? `<div class="approval-context" title="${escapeHtml(desc.subject)}">${escapeHtml(desc.subject)}</div>` : ""}` +
      `${desc.detail ? `<div class="approval-detail" data-approval-detail>${formatApprovalSummaryHtml(desc.detail)}</div>` : ""}` +
      `<div class="dialog-actions approval-actions">` +
      `${pendingApproval.canAlways ? `<button type="button" class="btn" id="apr-always" title="${isEn ? "Always allow (Shift+A)" : "Izinkan selalu (Shift+A)"}"${busy ? " disabled" : ""}>${isEn ? "Always allow" : "Izinkan selalu"}</button>` : ""}` +
      `<button type="button" class="btn primary" id="apr-allow" title="${isEn ? "Allow (A)" : "Izinkan (A)"}"${busy ? " disabled" : ""}>${isEn ? "Allow" : "Izinkan"}</button>` +
      `<button type="button" class="btn danger" id="apr-deny" title="${isEn ? "Deny (Esc)" : "Tolak (Esc)"}"${busy ? " disabled" : ""}>${isEn ? "Deny" : "Tolak"}</button>` +
      `</div>${busy ? `<div class="dialog-status" role="status">${isEn ? "Sending…" : "Mengirim…"}</div>` : ""}</div>` +
      ttlBar +
      ttlAria +
      `</div>`
    $("apr-close").onclick = () => void sendApprovalDecision(pendingApproval, "deny")
    $("apr-deny").onclick = () => void sendApprovalDecision(pendingApproval, "deny")
    $("apr-allow").onclick = () => void sendApprovalDecision(pendingApproval, "accept")
    if (pendingApproval.canAlways) {
      $("apr-always").onclick = () => void sendApprovalDecision(pendingApproval, "always")
    }
    restoreDialogFocus("apr-deny")
    syncRuntimeTtlTimer()
    syncToastLayer()
    return
  }

  const pendingAsk: DesktopAskDto | undefined = state.pendingAsks[0]
  if (pendingAsk) {
    const busy = runtimeDecisionBusy?.kind === "ask" && runtimeDecisionBusy.id === pendingAsk.askId
    const ttlMs = pendingAsk.expiresAt
      ? Math.max(0, pendingAsk.expiresAt - Date.now())
      : null
    const ttlLabel = ttlMs !== null ? formatRuntimeTtl(Math.ceil(ttlMs / 1000), isEn) : ""
    const ttlAria =
      ttlMs !== null && pendingAsk.expiresAt
        ? `<div class="sr-only"><span role="timer" data-ttl-expires="${pendingAsk.expiresAt}">${ttlLabel}</span>` +
          `<span aria-live="polite" data-ttl-announce></span></div>`
        : ""
    const ttlBar =
      ttlMs !== null
        ? `<div class="approval-ttl" aria-hidden="true" style="--ttl-ms:${ttlMs}ms"><span></span></div>`
        : ""
    setSmoothVisible(elRuntimeBackdrop, true, getMotionTokens().exitMs)
    const opts = pendingAsk.options ?? []
    const optsHtml = opts.length
      ? `<div class="dialog-options">${opts
          .map(
            (o, idx) =>
              `<button type="button" class="btn" data-ask-opt="${escapeHtml(o)}"${busy ? " disabled" : ""}><kbd>${idx + 1}</kbd><span>${escapeHtml(o)}</span></button>`,
          )
          .join("")}</div>`
      : ""
    const askHint = opts.length
      ? isEn
        ? `1-${opts.length} or Alt+number · Enter to send`
        : `1-${opts.length} atau Alt+angka · Enter kirim`
      : isEn
        ? "Enter to send · Shift+Enter new line"
        : "Enter kirim · Shift+Enter baris baru"
    elRuntimeBackdrop.innerHTML =
      `<div class="modal approval-mini ask-mini" role="dialog" aria-modal="true" aria-labelledby="ask-question">` +
      `<button type="button" class="approval-close" id="ask-cancel" aria-label="${isEn ? "Cancel" : "Batal"}"${busy ? " disabled" : ""}>${biIcon("x-lg")}</button>` +
      `<div class="approval-body">` +
      `<div class="dialog-question" id="ask-question">${escapeHtml(pendingAsk.question)}</div>${optsHtml}` +
      `<textarea id="ask-input" class="input-box" rows="1" maxlength="4000" aria-label="${isEn ? "Your answer" : "Jawaban Anda"}" aria-describedby="ask-question ask-hint" placeholder="${opts.length ? (isEn ? "Or type another answer…" : "Atau ketik jawaban lain…") : isEn ? "Type your answer…" : "Ketik jawaban…"}"></textarea>` +
      `<div class="dialog-actions approval-actions ask-actions"><span class="ask-hint" id="ask-hint">${askHint}</span><button type="button" class="btn primary" id="ask-submit"${busy ? " disabled" : ""}>${isEn ? "Send" : "Kirim"}</button></div>` +
      `${busy ? `<div class="dialog-status" role="status">${isEn ? "Sending…" : "Mengirim…"}</div>` : ""}` +
      `</div>` +
      ttlBar +
      ttlAria +
      `</div>`
    const askInput = $<HTMLTextAreaElement>("ask-input")
    askInput.value = previousAskValue
    let lastAskVal = ""
    let lastAskWidth = -1
    const growAskInput = (): void => {
      const val = askInput.value
      const w = askInput.clientWidth
      if (val === lastAskVal && w === lastAskWidth) return
      lastAskVal = val
      lastAskWidth = w
      setTextareaHeightSmooth(askInput, 36, 96, !val)
    }
    growAskInput()
    askInput.oninput = growAskInput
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
      // Enter kirim; Shift+Enter baris baru agar jawaban panjang tidak terasa cramped.
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
        e.preventDefault()
        submitCustomAsk()
      }
    }
    syncRuntimeTtlTimer()
    syncToastLayer()
    return
  }

  const wasRuntimeOpen = !elRuntimeBackdrop.classList.contains("hidden")
  setSmoothVisible(elRuntimeBackdrop, false, getMotionTokens().exitMs, () => {
    elRuntimeBackdrop.innerHTML = ""
    // Dialog hilang karena event/reconcile (bukan RPC): pulihkan fokus setelah
    // animasi tutup agar fokus tidak jatuh ke body.
    if (wasRuntimeOpen) restoreFocusAfterModal()
  })
  syncRuntimeTtlTimer()
  syncToastLayer()
}

function attentionTitleBySid(): Record<string, string> {
  const out: Record<string, string> = {}
  for (const s of cachedSessions?.stored ?? []) {
    out[s.sid] = resolveSidebarSessionTitle({
      ...(s.title ? { title: s.title } : {}),
      ...(s.preview ? { preview: s.preview } : {}),
      lang: state.lang,
    })
  }
  const live = state.live
  if (live?.sid) {
    out[live.sid] = resolveSidebarSessionTitle({
      ...(live.title ? { title: live.title } : {}),
      ...(state.turns[0]?.userPrompt ? { fallbackPrompt: state.turns[0]!.userPrompt } : {}),
      lang: state.lang,
    })
  }
  return out
}

function attentionIsFocused(): boolean {
  return document.hasFocus() && document.visibilityState === "visible"
}

/** Sesi yang sedang dibuka pengguna (pending saat transisi, lalu live). */
function attentionActiveSid(): string {
  return state.pendingSid ?? state.live?.sid ?? ""
}

/** True bila sesi sedang terlihat nyata (fokus + bukan tertutup modal). */
function attentionSessionViewed(sid: string): boolean {
  return attentionIsFocused() && !isModalOverlayOpen() && sid === attentionActiveSid()
}

/**
 * Catat hasil turn bila sesi itu TIDAK sedang dilihat. Sesi yang sedang dibuka
 * + jendela fokus dianggap "sudah dibaca" (tidak perlu penanda maupun toast).
 * `key` = identitas stabil hasil ini (`turn:<id>` dari event, `run:<id>` dari
 * polling hosted) supaya push berulang tidak mengirim notifikasi ganda.
 */
function noteTurnOutcome(
  sid: string,
  status: "completed" | "failed",
  key: string,
  durationMs: number | null,
): void {
  if (!sid || !key) return
  if (attentionSessionViewed(sid)) {
    if (unseenTurnOutcomes.delete(sid)) renderSidebarSessionsList()
    return
  }
  const prev = unseenTurnOutcomes.get(sid)
  if (prev && prev.key === key) return
  // Event turn lama yang datang terlambat tidak boleh menimpa hasil yang lebih
  // baru (kunci `turn:<id>` bisa dibandingkan angkanya).
  if (prev?.key.startsWith("turn:") && key.startsWith("turn:")) {
    const prevId = Number(prev.key.slice("turn:".length))
    const nextId = Number(key.slice("turn:".length))
    if (Number.isFinite(prevId) && Number.isFinite(nextId) && nextId < prevId) return
  }
  unseenTurnOutcomes.set(sid, { status, key, durationMs, at: Date.now(), notified: false })
  if (attentionIsFocused()) pushNoticeCard({ id: `card:${sid}:${key}`, sid, kind: status })
  renderSidebarSessionsList()
  scheduleAttentionPush()
}

/**
 * Deteksi turn hosted (sesi lain yang jalan di daemon) yang berakhir, dari
 * polling `session.listAll`: `runStatus` RUNNING → COMPLETED/FAILED. Snapshot
 * pertama hanya dicatat sebagai baseline agar boot tidak memicu toast lama.
 */
function syncHostedRunOutcomes(): void {
  const hosted = cachedSessions?.hosted ?? []
  const next = new Map<string, string | null>()
  let changed = false
  for (const item of hosted) {
    const status = item.runStatus ?? null
    next.set(item.sid, status)
    const prev = hostedRunStatus.get(item.sid)
    if (prev !== "RUNNING" || (status !== "COMPLETED" && status !== "FAILED")) continue
    if (attentionSessionViewed(item.sid)) continue
    const key = `run:${item.runId ?? `${item.sid}:${Date.now()}`}`
    if (unseenTurnOutcomes.get(item.sid)?.key === key) continue
    const outcomeStatus = status === "FAILED" ? "failed" : "completed"
    unseenTurnOutcomes.set(item.sid, {
      status: outcomeStatus,
      key,
      durationMs: null,
      at: Date.now(),
      notified: false,
    })
    if (attentionIsFocused()) pushNoticeCard({ id: `card:${item.sid}:${key}`, sid: item.sid, kind: outcomeStatus })
    changed = true
  }
  hostedRunStatus = next
  if (changed) scheduleAttentionPush()
}

/** Payload turn untuk main process: hasil yang belum dinotifikasi, maksimal empat. */
function turnOutcomePayload(titles: Record<string, string>): TurnOutcomeItem[] {
  return [...unseenTurnOutcomes.entries()]
    .filter(([, outcome]) => !outcome.notified)
    .sort((a, b) => b[1].at - a[1].at)
    .slice(0, 4)
    .map(([sid, outcome]) => ({
      sid,
      title: (titles[sid] ?? "").slice(0, 80),
      status: outcome.status,
      key: outcome.key,
      durationMs: outcome.durationMs,
    }))
}

/** Tandai hasil yang sudah dikirim; penanda baris tetap bertahan sampai dibaca. */
function markTurnOutcomesNotified(items: readonly TurnOutcomeItem[]): void {
  for (const item of items) {
    const current = unseenTurnOutcomes.get(item.sid)
    if (current && current.key === item.key) current.notified = true
  }
}

/** Kirim ringkasan antrean ke main process (throttle 250ms) untuk judul/tray/toast. */
function scheduleAttentionPush(): void {
  if (attentionPushTimer) clearTimeout(attentionPushTimer)
  attentionPushTimer = setTimeout(() => {
    attentionPushTimer = null
    void pushAttention()
  }, 250)
}

async function pushAttention(): Promise<void> {
  if (attentionPushBusy) {
    scheduleAttentionPush()
    return
  }
  const activeSid = attentionActiveSid()
  const focused = attentionIsFocused()
  // Sesi yang sedang dilihat = sudah dibaca: penanda & toast-nya dibuang.
  if (activeSid && attentionSessionViewed(activeSid) && unseenTurnOutcomes.delete(activeSid)) {
    renderSidebarSessionsList()
  }
  const titles = attentionTitleBySid()
  const items = deriveAttentionItems({
    approvalsBySid: state.runtimeApprovalsBySid,
    asksBySid: state.runtimeAsksBySid,
    titleBySid: titles,
  })
  attentionPushBusy = true
  const turns = turnOutcomePayload(titles)
  try {
    await rpc.request.attentionUpdate({
      focused,
      items,
      lang: state.lang,
      ...(activeSid ? { activeSid } : {}),
      turns,
    })
    // Baru setelah terkirim: jangan kirim ulang hasil yang sama. Bila bridge
    // gagal, status tetap "belum terkirim" dan percobaan berikutnya menyusul.
    markTurnOutcomesNotified(turns)
  } catch {
    // Notifikasi bukan jalur kritis; kegagalan bridge tidak boleh mengganggu chat.
  } finally {
    attentionPushBusy = false
  }
}

function isEditingProviderForm(): boolean {
  if (settingsRuntime.provider.open || Boolean(settingsRuntime.provider.editingId)) return true
  const ae = document.activeElement as HTMLElement | null
  if (!ae) return false
  return (
    ae.id === "p-url" ||
    ae.id === "p-key" ||
    ae.id === "model-filter" ||
    ae.id === "provider-filter"
  )
}

/** Muat data yang dipakai pane Settings (satu jalur untuk semua tab). */
async function loadSettingsData(): Promise<void> {
  const tickAtStart = liveStateTick
  const [meta, sessions] = await Promise.all([
    rpc.request.getWorkspaceMeta(),
    rpc.request.listSessions(),
  ])
  cachedMeta = meta
  cachedSessions = sessions
  // Terapkan live/turns dari meta HANYA bila tidak ada event live yang lebih
  // baru masuk selama RPC berjalan; kalau ada, state.live dari event lebih segar.
  if (liveStateTick === tickAtStart) {
    if (meta.live) state.live = meta.live
    if (Array.isArray(meta.turns)) state.durableTurns = meta.turns
  }
  renderFooter()
}

/** Tutup Pengaturan: kalau form provider punya perubahan belum disimpan, minta
 *  konfirmasi inline dulu — jangan buang draft diam-diam. Saat menyimpan,
 *  penutupan ditolak dengan pesan singkat (bukan diam). */
function handleSettingsSearchExternalEvent(
  phase: "pointerdown" | "click",
  event: Event,
): void {
  if (activeModal?.kind !== "settings") return
  const target = event.target as HTMLElement | null
  if (!target) return
  const shouldClose = shouldCloseSettingsSearch(phase, {
    inSearchSlot: Boolean(target.closest(".model-search-slot")),
    inModelEntry: Boolean(target.closest(".model-entry")),
    inProviderRow: Boolean(target.closest(".provider-row")),
    inInteractiveControl: Boolean(target.closest("button, input, select, option")),
  })
  if (shouldClose) closeSettingsSearchOnExternalClick?.()
  // Klik di luar baris konfirmasi hapus provider membatalkan mode konfirmasi
  // (konsisten dengan inlineConfirm yang otomatis batal saat klik luar).
  if (
    phase === "pointerdown" &&
    settingsRuntime.provider.pendingDeleteId &&
    !settingsRuntime.provider.deleting &&
    !target.closest(".provider-row-confirming")
  ) {
    cancelProviderDeleteOnExternalClick?.()
  }
}

document.addEventListener("pointerdown", (event) => handleSettingsSearchExternalEvent("pointerdown", event), true)
document.addEventListener("click", (event) => handleSettingsSearchExternalEvent("click", event), true)

function closeSettingsModal(): void {
  if (activeModal?.kind === "settings" && activeModal.tab === "providers") {
    if (settingsRuntime.provider.deleting) {
      showToast(tr("Menghapus provider… tunggu sebentar.", "Removing provider… please wait."), 1_800, "warn")
      return
    }
    if (settingsRuntime.provider.open || settingsRuntime.provider.editingId) {
      if (settingsRuntime.provider.saving) {
        showToast(tr("Menyimpan provider… tunggu sebentar.", "Saving provider… please wait."), 1_800, "warn")
        return
      }
      if (settingsRuntime.provider.testing) {
        showToast(tr("Menguji koneksi… tunggu sebentar.", "Testing connection… please wait."), 1_800, "warn")
        return
      }
      if (isProviderDraftDirty(settingsRuntime.provider.baseline, settingsRuntime.provider.draft)) {
        const cancelBtn = document.getElementById("p-cancel-edit")
        if (cancelBtn instanceof HTMLElement && cancelBtn.isConnected) {
          void inlineConfirm(cancelBtn, {
            question: tr("Buang perubahan?", "Discard changes?"),
            confirmLabel: tr("Buang", "Discard"),
            danger: true,
          }).then((confirmed) => {
            if (!confirmed) return
            resetProviderFormState()
            // Tombol X/backdrop/Esc berlabel "Tutup pengaturan": setelah membuang
            // form, lanjutkan menutup modal (bukan hanya kembali ke daftar).
            activeModal = null
            closeSettingsSearchOnExternalClick = null
            cancelProviderDeleteOnExternalClick = null
            renderModal()
            elComposer.focus()
          })
          return
        }
      }
      resetProviderFormState()
    }
  }
  activeModal = null
  closeSettingsSearchOnExternalClick = null
  cancelProviderDeleteOnExternalClick = null
  if (providerMorphTimerId !== null) {
    window.clearTimeout(providerMorphTimerId)
    providerMorphTimerId = null
  }
  providerTestEpoch++
  resetSettingsRuntime()
  renderModal()
  elComposer.focus()
}

async function openSettings(
  tab: SettingsTab,
  opts?: { trigger?: HTMLElement },
): Promise<void> {
  const epoch = ++settingsOpenEpoch
  const previousSettingsTab = activeModal?.kind === "settings" ? activeModal.tab : null
  const wasSameSettings = activeModal?.kind === "settings" && elModalBackdrop.querySelector(".settings-modal") !== null
  if (previousSettingsTab === "providers" && tab !== "providers") {
    if (settingsRuntime.provider.deleting) {
      showToast(
        tr("Menghapus provider… tunggu sebentar.", "Removing provider… please wait."),
        1_800,
        "warn",
      )
      return
    }
    if (settingsRuntime.provider.saving) {
      showToast(
        tr("Menyimpan provider… tunggu sebentar.", "Saving provider… please wait."),
        1_800,
        "warn",
      )
      return
    }
    if (settingsRuntime.provider.testing) {
      showToast(
        tr("Menguji koneksi… tunggu sebentar.", "Testing connection… please wait."),
        1_800,
        "warn",
      )
      return
    }
    if (isProviderDraftDirty(settingsRuntime.provider.baseline, settingsRuntime.provider.draft)) {
      const providerBackBtn = document.getElementById("p-cancel-edit")
      const trigger =
        (providerBackBtn instanceof HTMLElement && providerBackBtn.isConnected ? providerBackBtn : null) ??
        (opts?.trigger instanceof HTMLElement && opts.trigger.isConnected ? opts.trigger : null)
      if (trigger instanceof HTMLElement && trigger.isConnected) {
        const confirmed = await inlineConfirm(trigger, {
          question: tr("Buang perubahan?", "Discard changes?"),
          confirmLabel: tr("Buang", "Discard"),
          danger: true,
        })
        if (!confirmed || epoch !== settingsOpenEpoch) return
      } else {
        showToast(
          tr(
            "Simpan atau batalkan perubahan form provider dulu",
            "Save or discard the provider form first",
          ),
          2_500,
          "warn",
        )
        return
      }
    }
    resetProviderFormState()
  }
  if (tab !== "models" || previousSettingsTab !== "models") {
    settingsRuntime.models.searchOpen = false
    settingsRuntime.models.query = ""
  }
  if (tab !== "providers" || previousSettingsTab !== "providers") {
    settingsRuntime.provider.pendingDeleteId = null
    settingsRuntime.provider.deleting = false
    settingsRuntime.provider.searchOpen = false
    settingsRuntime.provider.search = ""
  }
  // Cache kosong (buka pertama setelah boot): muat dulu, baru paint sekali.
  // Tanpa ini pane tampil dengan placeholder lalu diganti data = kedip.
  let prefetched = false
  if (!wasSameSettings && (!cachedMeta || !cachedSessions)) {
    try {
      await loadSettingsData()
    } catch {}
    // Panggilan usang (Ctrl+, terulang / klik ganda) tidak boleh menimpa tampilan
    // yang lebih baru — dua jalur paralel = dua paint = kedip.
    if (epoch !== settingsOpenEpoch) return
    prefetched = true
  }
  activeModal = { kind: "settings", tab }
  rememberSettingsTab(tab)
  if (wasSameSettings) {
    updateSettingsSidebarSelection(tab)
    renderSettingsPane(tab)
  } else {
    renderModal()
  }
  try {
    if (!prefetched) {
      await loadSettingsData()
      if (epoch !== settingsOpenEpoch) return
    }
    if (activeModal?.kind === "settings" && activeModal.tab === tab) {
      // Jangan timpa input pengguna bila sedang mengetik di form provider atau filter.
      if (!isEditingProviderForm()) {
        // Hanya repaint bila strukturnya benar-benar berubah.
        renderSettingsPane(tab, true, true)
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

/** Header halaman settings yang menetap: judul (+ aksi kanan). Tanpa keterangan di bawah judul. */
function settingsPageHead(titleHtml: string, actionsHtml: string): string {
  return buildSettingsPageHead(titleHtml, actionsHtml)
}

/** Bungkus isi tab: header tetap di atas + body yang scroll sendiri. */
function settingsPageShell(headHtml: string, bodyHtml: string): string {
  return buildSettingsPageShell(headHtml, bodyHtml)
}

/**
 * Sidik **struktural** pane Settings: hanya nilai yang mengubah tata letak atau isi
 * (daftar, label, mode, status layanan) — bukan angka yang bergerak tiap tick.
 *
 * Versi pertama memakai JSON.stringify(cachedMeta) dan itu justru memuat `live.usage`
 * serta `turns` yang berubah tiap kali RPC, sehingga penjaga tidak pernah menolong.
 */
function settingsPaneSig(tab: SettingsTab): string {
  const meta = cachedMeta
  const metaPart = meta
    ? JSON.stringify({
        cwd: meta.cwd,
        lang: meta.lang,
        // DTO provider tidak lagi membawa `auth` (dihapus di shared/rpc.ts);
        // status kredensial cukup dari `hasApiKey` agar signature tetap stabil.
        providers: (meta.providers ?? []).map((p) => [p.id, p.hasApiKey, (p.models ?? []).join(",")]),
        mcp: (meta.mcpServers ?? []).map((m) => m.id),
        mcpStatus: (meta.mcpStatus ?? []).map((s) => [s.id, s.state, s.tools, s.kind ?? "", s.reused ? 1 : 0, s.error ?? ""]),
        lsp: (meta.lspServers ?? []).map((l) => `${l.ext}:${l.command}`),
        skills: (meta.skills ?? []).map((s) => s.name),
        tasks: (meta.tasks ?? []).map((t) => [t.taskId, t.status, t.title]),
        turns: (meta.turns ?? []).length,
        partial: meta.metaPartial === true,
      })
    : "null"
  const parts: Array<string | number> = [
    tab,
    state.lang,
    state.live?.sid ?? "",
    state.live?.cwd ?? "",
    state.live?.workMode ?? "",
    state.live?.permissionMode ?? "",
    state.live?.model ?? "",
    state.live?.toolsCount ?? 0,
    (state.live?.workspaceRoots ?? []).map((r) => r.path).join(","),
    permissionModeBusy ? 1 : 0,
    state.daemon?.alive ? 1 : 0,
    state.failureBanner?.message ?? "",
    desktopAppVersion,
    desktopUpdateStatus.state,
    desktopUpdateStatus.phase ?? "",
    desktopUpdateStatus.lastCheckedAt ?? 0,
    desktopUpdateStatus.lastCheckError ?? "",
    desktopUpdateStatus.trustRejected ? 1 : 0,
    updateCheckInFlight ? 1 : 0,
    updateChoiceOpen ? 1 : 0,
    updateInstallPendingAfterIdle ? 1 : 0,
    metaPart,
  ]
  // Hanya tab yang benar-benar menampilkannya yang ikut menentukan repaint. Tanpa
  // pemisahan ini, satu turn selesai memaksa panel Status/Model dibangun ulang.
  if (tab === "workspace") {
    parts.push(state.daemon?.cwd ?? "", state.daemon?.pid ?? "", state.daemon?.port ?? "")
  }
  if (tab === "models") {
    parts.push(settingsRuntime.models.query, settingsRuntime.models.searchOpen ? 1 : 0, settingsRuntime.models.navIndex)
  }
  if (tab === "providers") {
    parts.push(
      settingsRuntime.provider.open ? 1 : 0,
      settingsRuntime.provider.editingId ?? "",
      settingsRuntime.provider.saving ? 1 : 0,
      settingsRuntime.provider.syncing ? 1 : 0,
      settingsRuntime.provider.pendingDeleteId ?? "",
      settingsRuntime.provider.deleting ? 1 : 0,
      settingsRuntime.provider.error,
      settingsRuntime.provider.search,
      settingsRuntime.provider.searchOpen ? 1 : 0,
    )
  }
  return parts.join("\u0001")
}

/** Kunci stabil kontrol yang sedang fokus di dalam pane Pengaturan (untuk dipulihkan setelah repaint). */
function settingsFocusKey(pane: HTMLElement): string | null {
  const el = document.activeElement
  if (!(el instanceof HTMLElement) || !pane.contains(el)) return null
  for (const attr of [
    "data-set-wm",
    "data-set-pm",
    "data-set-lang",
    "data-set-notify",
    "data-provider",
    "data-daemon-action",
    "data-toggle-model-search",
    "data-toggle-provider-search",
    "data-edit-prov",
    "data-rm-prov",
    "data-delete-cancel",
    "data-delete-confirm",
    "data-pick-model",
    "id",
  ]) {
    const value = el.getAttribute(attr)
    if (value) return `${attr}=${value}`
  }
  return null
}

/** Repaint pane mengganti DOM; kembalikan fokus ke kontrol yang sama bila masih ada. */
function restoreSettingsFocus(pane: HTMLElement, key: string | null): void {
  if (!key) return
  const sep = key.indexOf("=")
  const attr = key.slice(0, sep)
  const value = key.slice(sep + 1)
  const next = pane.querySelector<HTMLElement>(`[${attr}="${CSS.escape(value)}"]`)
  if (!next) return
  if (next instanceof HTMLButtonElement && next.disabled) return
  next.focus({ preventScroll: true })
}

function renderSettingsPane(tab: SettingsTab, preservePaneScroll = false, skipIfSame = false): void {
  const pane = elModalBackdrop.querySelector<HTMLElement>("#settings-pane")
  if (!pane) return
  if (activeModal?.kind === "settings" && activeModal.tab !== tab) return
  // Pemicu berbasis event (RPC saat open, status daemon, ganti mode akses) boleh
  // dilewati bila isi pane akan sama persis; aksi pengguna tetap selalu repaint.
  const sig = settingsPaneSig(tab)
  if (skipIfSame && sig === lastSettingsPaneSig) {
    return
  }
  // Reset handler hanya saat DOM benar-benar dibangun ulang — jangan hapus
  // handler klik-luar search sebelum early return (skipIfSame / tab lain).
  pane.onpointerdown = null
  pane.onclick = null
  closeSettingsSearchOnExternalClick = null
  cancelProviderDeleteOnExternalClick = null
  lastSettingsPaneSig = sig
  pane.setAttribute("role", "tabpanel")
  pane.setAttribute("aria-labelledby", `settings-tab-${tab}`)
  const prevScroll = preservePaneScroll
    ? (pane.querySelector<HTMLElement>(".settings-page-body")?.scrollTop ?? 0)
    : 0
  // Repaint mengganti seluruh DOM pane: simpan identitas kontrol yang fokus dulu.
  const prevFocusKey = settingsFocusKey(pane)
  const isEn = state.lang === "en"
  const enteringPane = !pane.dataset.enter || lastSettingsPaneTab !== tab
  pane.dataset.enter = enteringPane ? "1" : "0"
  lastSettingsPaneTab = tab

  if (tab === "workspace") {
    const wm = state.live?.workMode ?? "DISCUSS"
    const pm = normalizeDesktopPermissionMode(state.live?.permissionMode ?? "ask")
    const hasSession = Boolean(state.live?.sid)
    const updateDesc = describeDesktopUpdate(isEn)
    const updateInstallMode = resolveUpdateInstallMode({
      state: desktopUpdateStatus.state,
      running: state.live?.runState.status === "RUNNING",
      pendingAfterIdle: updateInstallPendingAfterIdle,
      choiceOpen: updateChoiceOpen,
    })
    const updateInstallActions =
      updateInstallMode === "pending"
        ? `<span class="f-meta" data-tone="warn">${isEn ? "Will install after the current turn" : "Dipasang setelah turn selesai"}</span>`
        : updateInstallMode === "choice"
          ? `<button type="button" class="btn danger" id="settings-install-now">${biIcon("arrow-clockwise")}<span>${isEn ? "Restart now" : "Restart sekarang"}</span></button>` +
            `<button type="button" class="btn" id="settings-install-later">${biIcon("clock")}<span>${isEn ? "Later" : "Nanti"}</span></button>`
          : updateInstallMode === "install"
            ? `<button type="button" class="btn primary" id="settings-install-update">${biIcon("arrow-down-circle")}<span>${isEn ? "Install" : "Pasang"}</span></button>`
            : ""
    // Bar selalu ada di DOM (idle = opacity 0) supaya update yang mulai saat pane
    // sedang terbuka tidak bergantung pada repaint pane; ruangnya tetap dipesan agar
    // tidak ada lompatan tata letak 8px saat fase berubah.
    pane.innerHTML = settingsPageShell(
      settingsPageHead(isEn ? "General" : "Umum", ""),
      buildGeneralSettingsBody({
        isEn,
        workMode: wm,
        permissionMode: pm,
        hasSession,
        permissionModeBusy,
        lang: state.lang,
        notificationsEnabled: notificationsEnabledPref,
        appVersion: formatDesktopAppVersion(desktopAppVersion || desktopUpdateStatus.currentVersion),
        canCheckUpdate: updateDesc.canCheck,
        updateCheckInFlight,
        updateInstallActions,
      }),
    )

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
        if (!state.live?.sid || permissionModeBusy) return
        const permissionMode = btn.dataset.setPm as "auto" | "ask"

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
    for (const btn of pane.querySelectorAll<HTMLButtonElement>("[data-set-notify]")) {
      btn.onclick = () => {
        const next = btn.dataset.setNotify === "1"
        if (next === notificationsEnabledPref) return
        saveNotificationsEnabled(next)
        renderSettingsPane("workspace", true)
      }
    }
    // "Periksa sekarang": timer otomatis hanya tiap 6 jam, jadi baris versi
    // harus bisa memicu cek sendiri (audit V4/K-1).
    const checkUpdateBtn = pane.querySelector<HTMLButtonElement>("#settings-check-update")
    if (checkUpdateBtn) {
      checkUpdateBtn.onclick = async () => {
        if (updateCheckInFlight) return
        updateCheckInFlight = true
        renderSettingsPane("workspace", true)
        try {
          const status = await rpc.request.checkUpdate(undefined)
          applyDesktopUpdateStatus(status)
          if (status.state === "available") {
            const next = status.version ? ` v${status.version.replace(/^v/i, "")}` : ""
            if (status.trustRejected) {
              showToast(
                tr("Pembaruan ditolak: pin keamanan tidak cocok", "Update rejected: security pin mismatch"),
                4_000,
                "error",
              )
            } else {
              showToast(tr(`Pembaruan${next} tersedia`, `Update${next} available`), 3_000)
            }
          } else if (status.state === "none") {
            showToast(tr("Sudah versi terbaru", "You're on the latest version"), 2_200)
          } else if (status.state === "error") {
            if (status.trustRejected) {
              showToast(
                tr("Pembaruan ditolak: pin keamanan tidak cocok", "Update rejected: security pin mismatch"),
                4_500,
                "error",
              )
            } else {
              toastError(
                status.lastCheckError || tr("Gagal memeriksa pembaruan", "Failed to check for updates"),
                tr("Gagal memeriksa pembaruan", "Failed to check for updates"),
              )
            }
          }
        } catch (e) {
          toastError(e, tr("Gagal memeriksa pembaruan", "Failed to check for updates"))
        } finally {
          updateCheckInFlight = false
          renderSettingsPane("workspace", true)
        }
      }
    }
    // K1: pemasangan dari Pengaturan. Tanpa turn → langsung; dengan turn →
    // dua pilihan inline (bukan popup, sesuai keputusan desain flat).
    const installBtn = pane.querySelector<HTMLButtonElement>("#settings-install-update")
    if (installBtn) {
      installBtn.onclick = async () => {
        const confirmed = await inlineConfirm(installBtn, {
          question: tr("Pasang pembaruan sekarang?", "Install update now?"),
          confirmLabel: tr("Pasang & restart", "Install & restart"),
        })
        if (confirmed) void requestDesktopUpdateInstall()
      }
    }
    const installNowBtn = pane.querySelector<HTMLButtonElement>("#settings-install-now")
    if (installNowBtn) {
      installNowBtn.onclick = () => {
        updateChoiceOpen = false
        updateInstallPendingAfterIdle = false
        void installDesktopUpdateFromUi()
      }
    }
    const installLaterBtn = pane.querySelector<HTMLButtonElement>("#settings-install-later")
    if (installLaterBtn) {
      installLaterBtn.onclick = () => {
        updateChoiceOpen = false
        updateInstallPendingAfterIdle = true
        showToast(
          tr(
            "Pembaruan dipasang otomatis setelah turn selesai",
            "Update will install automatically after the current turn",
          ),
          3_000,
        )
        renderSettingsPane("workspace", true)
      }
    }
  } else if (tab === "models" || tab === "providers") {
    const providerSurfaceMorph = settingsRuntime.provider.morph
    if (providerSurfaceMorph) {
      // Pertahankan penanda selama durasi animasi supaya repaint cepat tetap
      // memakai kelas morph yang sama; bersihkan timer lama agar tidak tumpang tindih.
      if (providerMorphTimerId !== null) window.clearTimeout(providerMorphTimerId)
      providerMorphTimerId = window.setTimeout(() => {
        providerMorphTimerId = null
        if (settingsRuntime.provider.morph === providerSurfaceMorph) settingsRuntime.provider.morph = null
      }, 600)
    }
    const providers = cachedMeta?.providers ?? []
    const pendingDeleteEntry = settingsRuntime.provider.pendingDeleteId
      ? providers.find((p) => p.id === settingsRuntime.provider.pendingDeleteId)
      : undefined
    if (settingsRuntime.provider.pendingDeleteId && !pendingDeleteEntry) settingsRuntime.provider.pendingDeleteId = null
    const isProviderFormVisible = settingsRuntime.provider.open || Boolean(settingsRuntime.provider.editingId)
    const providerRowModelCount = (p: (typeof providers)[number]): number =>
      Array.isArray(p.models) ? p.models.length : 0
    const providerRowNormalInfoContent = (
      p: (typeof providers)[number],
      provSite: string,
      modelCountLabel: string,
    ): string =>
      buildProviderRowInfoHtml({
        id: p.id,
        site: provSite,
        baseUrl: p.baseUrl,
        modelCountLabel,
        hasApiKey: p.hasApiKey,
        isEn,
      })
    const providerRowNormalActionsContent = (
      p: (typeof providers)[number],
      provSite: string,
      removeLabel: string,
    ): string =>
      `<button type="button" class="provider-action" data-edit-prov="${escapeHtml(p.id)}" title="${isEn ? `Edit ${escapeHtml(provSite)}` : `Ubah ${escapeHtml(provSite)}`}" aria-label="${isEn ? `Edit ${escapeHtml(provSite)}` : `Ubah ${escapeHtml(provSite)}`}">${biIcon("pen")}</button>` +
      `<button type="button" class="provider-action danger" data-rm-prov="${escapeHtml(p.id)}" title="${escapeHtml(removeLabel)}" aria-label="${escapeHtml(removeLabel)}">${biIcon("trash")}</button>`
    const providerRowConfirmingInfoContent = (provSite: string): string => {
      const provLabel = provSite
      const deleteQuestion = isEn ? `Remove ${provLabel}?` : `Hapus ${provLabel}?`
      return `<strong class="provider-delete-title">${escapeHtml(deleteQuestion)}</strong>`
    }
    const providerRowConfirmingActionsContent = (): string =>
      `<button type="button" class="btn" data-delete-cancel ${settingsRuntime.provider.deleting ? "disabled" : ""}>${isEn ? "Cancel" : "Batal"}</button>` +
      `<button type="button" class="btn danger" data-delete-confirm ${settingsRuntime.provider.deleting ? "disabled aria-busy=\"true\"" : ""}>${biIcon(settingsRuntime.provider.deleting ? "arrow-repeat spin" : "trash")}<span>${settingsRuntime.provider.deleting ? (isEn ? "Removing…" : "Menghapus…") : isEn ? "Remove" : "Hapus"}</span></button>`
    const provList = providers
      .map((p) => {
        const provSite = formatProviderDisplayName(p.id, p.baseUrl)
        const removeLabel = isEn ? `Remove ${provSite}` : `Hapus ${provSite}`
        const modelCount = providerRowModelCount(p)
        const modelCountLabel = isEn
          ? `${modelCount} ${modelCount === 1 ? "model" : "models"}`
          : `${modelCount} model`
        const confirming = pendingDeleteEntry?.id === p.id
        const normalInfo = providerRowNormalInfoContent(p, provSite, modelCountLabel)
        const normalActions = providerRowNormalActionsContent(p, provSite, removeLabel)
        return (
          `<div class="provider-row${confirming ? " provider-row-confirming" : ""}" data-provider-id="${escapeHtml(p.id)}" data-model-count="${modelCount}">` +
          `<div class="provider-state provider-state-normal"${confirming ? ` inert aria-hidden="true"` : ""}>` +
          `<div class="provider-info">${normalInfo}</div>` +
          `<div class="provider-actions">${normalActions}</div>` +
          `</div>` +
          `<div class="provider-state provider-state-confirm"${confirming ? "" : ` inert aria-hidden="true"`}>` +
          `<div class="provider-info">${providerRowConfirmingInfoContent(provSite)}</div>` +
          `<div class="provider-actions provider-delete-actions">${providerRowConfirmingActionsContent()}</div>` +
          `</div>` +
          `</div>`
        )
      })
      .join("")

    const editingProviderEntry = settingsRuntime.provider.editingId
      ? providers.find((x) => x.id === settingsRuntime.provider.editingId)
      : undefined
    const editingLabel = editingProviderEntry
      ? formatProviderDisplayName(editingProviderEntry.id, editingProviderEntry.baseUrl)
      : ""
    const editingHasKey = Boolean(editingProviderEntry?.hasApiKey)
    // Header tab provider: form/daftar berbagi header tetap di atas, body scroll sendiri.
    const providerDrillClass = providerSurfaceMorph ? ` provider-drill-${providerSurfaceMorph}` : ""
    const providerFormBusy = settingsRuntime.provider.saving || settingsRuntime.provider.testing
    const providerPanelHead = isProviderFormVisible
      ? `<div class="settings-page-head provider-form-heading${providerDrillClass}">` +
        `<div class="settings-page-head-text"><h2 class="pane-section-title">${settingsRuntime.provider.editingId ? (isEn ? `Edit ${escapeHtml(editingLabel)}` : `Ubah ${escapeHtml(editingLabel)}`) : isEn ? "New provider" : "Provider baru"}</h2></div>` +
        `<button type="button" class="btn" id="p-cancel-edit" ${providerFormBusy ? "disabled" : ""}>${biIcon("arrow-left")}<span>${isEn ? "Back" : "Kembali"}</span></button></div>`
      : `<div class="settings-page-head model-picker-heading${settingsRuntime.provider.searchOpen ? " is-search-open" : ""}${providerDrillClass}">` +
        `<div class="settings-page-head-text"><h2 class="pane-section-title">${isEn ? "Providers" : "Provider"}</h2></div>` +
        `<div class="settings-inline-actions">` +
        `<button type="button" class="btn primary" id="p-add">${biIcon("plus-lg")}<span>${isEn ? "Add" : "Tambah"}</span></button>` +
        `${providers.length > 0 ? `<button type="button" class="btn" id="p-sync" title="${isEn ? "Sync" : "Sinkronkan"}" ${settingsRuntime.provider.syncing ? "disabled aria-busy=\"true\"" : ""}>${biIcon("arrow-repeat", settingsRuntime.provider.syncing ? "spin" : "")}<span>${settingsRuntime.provider.syncing ? (isEn ? "Syncing…" : "Menyinkronkan…") : isEn ? "Sync" : "Sinkronkan"}</span></button>` : ""}` +
        `</div>` +
        `<div class="model-search-slot${settingsRuntime.provider.searchOpen ? " is-open" : ""}">` +
        `<button type="button" class="model-search-toggle" data-toggle-provider-search aria-expanded="${settingsRuntime.provider.searchOpen}" aria-controls="provider-search-field" tabindex="${settingsRuntime.provider.searchOpen ? "-1" : "0"}" aria-hidden="${settingsRuntime.provider.searchOpen ? "true" : "false"}" title="${isEn ? "Search providers" : "Cari provider"}" aria-label="${isEn ? "Search providers" : "Cari provider"}">${biIcon("search")}</button>` +
        `<div class="model-search-bar" id="provider-search-field"><div class="model-search-control">${biIcon("search")}<input id="provider-filter" type="search" class="sb-search-input model-search-input" value="${escapeHtml(settingsRuntime.provider.search)}" aria-label="${isEn ? "Search providers" : "Cari provider"}" placeholder="${isEn ? "Search providers..." : "Cari provider..."}" autocomplete="off" spellcheck="false" tabindex="${settingsRuntime.provider.searchOpen ? "0" : "-1"}" /></div></div></div>` +
        `</div>`

    const providerPanelBody = isProviderFormVisible
      ? `<div class="provider-form${providerDrillClass}">` +
        `<div class="provider-field">` +
        `<label class="provider-field-label" for="p-url">Base URL</label>` +
        `<input id="p-url" class="input-box mono" type="url" autocomplete="off" spellcheck="false" value="${escapeHtml(settingsRuntime.provider.draft.baseUrl)}" ${providerFormBusy ? "disabled" : ""} placeholder="https://api.provider.com/v1" />` +
        `</div>` +
        `<div class="provider-field">` +
        `<label class="provider-field-label" for="p-key">API Key</label>` +
        `<div class="provider-key-wrap">` +
        `<input id="p-key" class="input-box mono" type="password" autocomplete="off" spellcheck="false" value="${escapeHtml(settingsRuntime.provider.draft.apiKey)}" ${providerFormBusy ? "disabled" : ""} placeholder="${escapeHtml(providerKeyPlaceholder(Boolean(settingsRuntime.provider.editingId), editingHasKey, isEn))}" />` +
        `<button type="button" class="provider-key-eye" id="p-key-eye" aria-label="${isEn ? "Show API key" : "Tampilkan API key"}" title="${isEn ? "Show API key" : "Tampilkan API key"}" aria-pressed="false" ${providerFormBusy ? "disabled" : ""}>${biIcon("eye")}</button>` +
        `</div>` +
        `</div>` +
        `${settingsRuntime.provider.error ? `<div class="provider-form-error" role="alert">${escapeHtml(settingsRuntime.provider.error)}</div>` : ""}` +
        `<div class="provider-form-actions">` +
        `${editingHasKey ? `<button type="button" class="btn danger provider-clear-key" id="p-clear-key" ${settingsRuntime.provider.saving || settingsRuntime.provider.testing ? "disabled" : ""}>${isEn ? "Clear key" : "Hapus kunci"}</button>` : ""}` +
        `<button type="button" class="btn" id="p-test" ${settingsRuntime.provider.saving || settingsRuntime.provider.testing ? "disabled" : ""}>${biIcon(settingsRuntime.provider.testing ? "arrow-repeat spin" : "plug")}<span>${settingsRuntime.provider.testing ? (isEn ? "Testing…" : "Menguji…") : isEn ? "Test connection" : "Tes koneksi"}</span></button>` +
        `<button type="button" class="btn primary" id="p-save" ${settingsRuntime.provider.saving || settingsRuntime.provider.testing ? "disabled" : ""}>${biIcon(settingsRuntime.provider.saving ? "arrow-repeat spin" : "floppy2-fill")}<span>${settingsRuntime.provider.saving ? (isEn ? "Saving…" : "Menyimpan…") : isEn ? "Save" : "Simpan"}</span></button>` +
        `</div></div>`
      : `<div class="provider-list${providerDrillClass}">${provList || `<span class="f-meta">${isEn ? "No providers added yet." : "Belum ada provider."}</span>`}</div>` +
        `<span id="p-search-empty" class="f-meta hidden">${isEn ? "No matching providers" : "Tidak ada provider cocok"}</span>`
    const modelSearchLabel = isEn ? "Search models" : "Cari model"
    const modelsHead =
      `<div class="settings-page-head model-picker-heading${settingsRuntime.models.searchOpen ? " is-search-open" : ""}">` +
      `<div class="settings-page-head-text"><h2 class="pane-section-title">${isEn ? "Choose model" : "Pilih model"}</h2></div>` +
      `<div class="model-search-slot${settingsRuntime.models.searchOpen ? " is-open" : ""}">` +
      `<button type="button" class="model-search-toggle" data-toggle-model-search aria-expanded="${settingsRuntime.models.searchOpen}" aria-controls="model-search-field" tabindex="${settingsRuntime.models.searchOpen ? "-1" : "0"}" aria-hidden="${settingsRuntime.models.searchOpen ? "true" : "false"}" title="${modelSearchLabel}" aria-label="${modelSearchLabel}">${biIcon("search")}</button>` +
      `<div class="model-search-bar" id="model-search-field">` +
      `<div class="model-search-control">${biIcon("search")}<input id="model-filter" type="search" class="sb-search-input model-search-input" value="${escapeHtml(settingsRuntime.models.query)}" aria-label="${modelSearchLabel}" placeholder="${isEn ? "Search models or providers..." : "Cari model atau provider..."}" autocomplete="off" spellcheck="false" tabindex="${settingsRuntime.models.searchOpen ? "0" : "-1"}" />` +
      `</div></div></div>` +
      `</div>`

    pane.innerHTML = settingsPageShell(
      tab === "providers" ? providerPanelHead : modelsHead,
      `<section id="model-panel-models" aria-labelledby="settings-tab-models" ${tab === "models" ? "" : "hidden"}>` +
      `<div id="model-recent" class="model-recent"></div>` +
      `<div class="model-list-section">` +
      `<h3 class="pane-section-title model-list-title">${isEn ? "All models" : "Semua model"}</h3>` +
      `<div id="model-list" class="model-list"></div></div></section>` +
      `<section id="model-panel-providers" aria-labelledby="settings-tab-providers" ${tab === "providers" ? "" : "hidden"}>` +
      `${providerPanelBody}</section>`,
    )

    const filterInp = $<HTMLInputElement>("model-filter")
    const recentBox = $<HTMLElement>("model-recent")
    const listBox = $<HTMLElement>("model-list")
    const searchSlot = pane.querySelector<HTMLElement>(".model-search-slot")
    const searchToggle = pane.querySelector<HTMLButtonElement>("[data-toggle-model-search]")
    const syncModelSearchUi = (): void => {
      const open = settingsRuntime.models.searchOpen
      searchSlot?.classList.toggle("is-open", open)
      pane
        .querySelector<HTMLElement>(".settings-page-head.model-picker-heading")
        ?.classList.toggle("is-search-open", open)
      searchToggle?.setAttribute("aria-expanded", String(open))
      searchToggle?.setAttribute("aria-hidden", String(open))
      if (searchToggle) searchToggle.tabIndex = open ? -1 : 0
      if (filterInp) filterInp.tabIndex = open ? 0 : -1
    }
    const applyModelChoice = async (m: string) => {
      if (!state.live?.sid || !m) return
      const hadFocus = listBox.contains(document.activeElement) || recentBox.contains(document.activeElement)
      try {
        const res = await rpc.request.setModel({ sid: state.live.sid, model: m })
        if (res.ok && res.live) {
          state.live = res.live
          // Catat di riwayat 5 model terakhir (bentuk qualified) lalu repaint:
          // model aktif langsung terselect di list pada posisi urutannya.
          const chosen = m.includes("::") ? m : res.live.model || m
          persistRecentModels(pushRecentModel(loadRecentModels(), chosen))
          renderFooter()
          if (settingsRuntime.models.searchOpen || settingsRuntime.models.query) {
            settingsRuntime.models.searchOpen = false
            settingsRuntime.models.query = ""
            if (filterInp) filterInp.value = ""
            syncModelSearchUi()
            syncSettingsPaneSig("models")
          }
          const { flat } = getFiltered()
          const clickedIdx = flat.indexOf(chosen)
          if (clickedIdx >= 0) settingsRuntime.models.navIndex = clickedIdx
          paintModels(false)
          // Repaint mengganti tombol yang diklik; kembalikan fokus ke baris aktif
          // agar navigasi keyboard tidak jatuh ke body.
          if (hadFocus) listBox.querySelector<HTMLButtonElement>(".model-option.active")?.focus()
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
    const getFiltered = () =>
      filterModelOptions(
        providers,
        settingsRuntime.models.query,
        state.live?.model ?? "",
        (provider) => formatProviderDisplayName(provider.id, provider.baseUrl),
      )
    const renderModelRowHtml = (item: ModelOptionItem, idx?: number): string => {
      const focused = idx !== undefined && idx === settingsRuntime.models.navIndex
      const detail = item.detail
      const hasContextWindow =
        typeof detail?.contextWindowTokens === "number" && detail.contextWindowTokens > 0
      const contextFallback = detail?.contextWindowSource?.startsWith("safe-default") === true
      const contextText = hasContextWindow
        ? `${formatContextWindow(detail!.contextWindowTokens!)}${contextFallback ? " · fallback" : ""}`
        : ""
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
      // Dropdown reasoning cukup select native tanpa label teks; warnanya gelap lewat CSS.
      const reasoningSelect = canSetReasoning
        ? `<span class="model-reasoning-pick"><select class="model-reasoning-select" data-model-reasoning="${escapeHtml(item.qualified)}" title="${escapeHtml(inheritedTitle)}" aria-label="${escapeHtml(`${reasoningLabel}: ${item.model}`)}">${reasoningOptions.map((effort) => `<option value="${effort}" ${effort === selectedEffort ? "selected" : ""}>${effort === "default" ? "Default" : effort[0]!.toUpperCase() + effort.slice(1)}</option>`).join("")}</select></span>`
        : ""
      const activeFlag = item.active ? `<span class="model-active-flag">${biIcon("check-lg")}</span>` : ""
      // Satu baris: provider (redup) → nama model → tanda aktif | reasoning → konteks.
      // `data-model-row` membuat area konteks/kosong tetap bisa diklik untuk memilih.
      return (
        `<div class="model-entry${item.active ? " is-active" : ""}${focused ? " focused" : ""}${idx === undefined ? " model-recent-entry" : ""}" data-model-row="${escapeHtml(item.qualified)}" data-active="${item.active ? "1" : "0"}">` +
        `<button type="button" class="model-option${item.active ? " active" : ""}${focused ? " focused" : ""}" data-focus="${focused ? "1" : "0"}" data-pick-model="${escapeHtml(item.qualified)}" aria-pressed="${item.active}">` +
        `<span class="model-option-text">` +
        `<span class="model-provider-name" title="${escapeHtml(item.provider)}">${escapeHtml(item.provider)}</span>` +
        `<strong title="${escapeHtml(item.model)}">${escapeHtml(item.model)}</strong>` +
        activeFlag +
        `</span></button>` +
        `<span class="model-option-side">${reasoningSelect}` +
        `<span class="model-context${contextFallback ? " fallback" : ""}" title="${escapeHtml(contextTitle)}" aria-label="${escapeHtml(contextTitle)}">${escapeHtml(contextText)}</span>` +
        `</span></div>`
      )
    }
    const renderModelEntryHtml = (item: ModelOptionItem, idx: number): string => renderModelRowHtml(item, idx)
    /** Baris "terakhir dipakai" memakai bentuk yang sama dengan daftar utama. */
    const renderRecentRowHtml = (item: ModelOptionItem): string => renderModelRowHtml(item)
    const wireModelRowSelection = (rootEl: HTMLElement): void => {
      if (rootEl.dataset.modelDelegated === "1") return
      rootEl.dataset.modelDelegated = "1"
      rootEl.addEventListener("click", (event) => {
        const target = event.target as HTMLElement | null
        if (!target) return
        const pick = target.closest<HTMLElement>("[data-pick-model]")
        if (pick) {
          void applyModelChoice(pick.dataset.pickModel ?? "")
          return
        }
        const row = target.closest<HTMLElement>("[data-model-row]")
        if (!row || target.closest("button, select, option")) return
        void applyModelChoice(row.dataset.modelRow ?? "")
      })
      rootEl.addEventListener("change", (event) => {
        const select = (event.target as HTMLElement | null)?.closest<HTMLSelectElement>(
          "[data-model-reasoning]",
        )
        if (!select) return
        const qualified = select.dataset.modelReasoning ?? ""
        const sep = qualified.indexOf("::")
        if (sep > 0) {
          void saveModelReasoning(qualified.slice(0, sep), qualified.slice(sep + 2), select.value)
        }
      })
    }
    const paintModels = (scrollFocused = false) => {
      const { allItems, items, flat, activeItem } = getFiltered()
      if (flat.length === 0) settingsRuntime.models.navIndex = 0
      else settingsRuntime.models.navIndex = Math.max(0, Math.min(flat.length - 1, settingsRuntime.models.navIndex))

      // Daftar "terakhir dipakai" (maks 5). Belum ada riwayat → mulai dari model
      // aktif agar slot atas tidak kosong pada pemakaian pertama.
      let recent = loadRecentModels()
      if (recent.length === 0 && activeItem) {
        recent = [activeItem.qualified]
        persistRecentModels(recent)
      }
      const byQualified = new Map(allItems.map((it) => [it.qualified, it]))
      const recentItems = recent
        .map((q) => byQualified.get(q))
        .filter((it): it is ModelOptionItem => Boolean(it))
        .slice(0, MAX_RECENT_MODELS)
      const searching = settingsRuntime.models.query.trim().length > 0
      const showRecent = !searching && recentItems.length > 0
      recentBox.classList.toggle("hidden", !showRecent)
      if (showRecent) {
        const recentSig = recentItems
          .map((it) => `${it.qualified}:${it.active ? "1" : "0"}`)
          .join("|")
        if (recentBox.dataset.sig !== recentSig) {
          recentBox.innerHTML =
            `<h3 class="pane-section-title model-recent-title">${isEn ? "Recently used" : "Terakhir dipakai"}</h3>` +
            `<div class="model-recent-list">${recentItems.map((it) => renderRecentRowHtml(it)).join("")}</div>`
          recentBox.dataset.sig = recentSig
        }
      } else {
        recentBox.innerHTML = ""
        delete recentBox.dataset.sig
      }

      const noModelsAtAll = providers.length === 0 || providers.every((p) => p.models.length === 0)
      if (items.length === 0) {
        listBox.innerHTML = noModelsAtAll
          ? `<div class="model-empty"><span class="f-meta">${isEn ? "No models yet. Add a provider to get started." : "Belum ada model. Tambahkan provider untuk memulai."}</span><button type="button" class="settings-link" data-open-providers>${isEn ? "Open providers" : "Buka provider"}</button></div>`
          : `<span class="f-meta">${isEn ? "No matching models" : "Tidak ada model cocok"}</span>`
      } else {
        // Keyed update: pakai ulang node baris yang sama saat mencari/memilih
        // model agar fokus, scroll, dan select reasoning tidak ikut hancur.
        const existing = new Map<string, HTMLElement>()
        for (const row of listBox.querySelectorAll<HTMLElement>(".model-entry")) {
          const key = row.dataset.modelRow
          if (key) existing.set(key, row)
        }
        if (listBox.querySelector(".model-empty") || !existing.size) listBox.innerHTML = ""
        const wanted = new Set(items.map((item) => item.qualified))
        for (const [key, row] of existing) {
          if (!wanted.has(key)) row.remove()
        }
        const template = document.createElement("template")
        for (let idx = 0; idx < items.length; idx++) {
          const item = items[idx]!
          let row = existing.get(item.qualified)
          const wantActive = item.active ? "1" : "0"
          if (!row || row.dataset.active !== wantActive) {
            template.innerHTML = renderModelEntryHtml(item, idx)
            const created = template.content.firstElementChild as HTMLElement | null
            if (!created) continue
            if (row) row.remove()
            row = created
            existing.set(item.qualified, row)
          } else {
            const focusedNow = idx === settingsRuntime.models.navIndex
            row.classList.toggle("focused", focusedNow)
            const btn = row.querySelector<HTMLButtonElement>(".model-option")
            if (btn) {
              btn.classList.toggle("focused", focusedNow)
              btn.dataset.focus = focusedNow ? "1" : "0"
            }
          }
          listBox.appendChild(row)
        }
      }
      wireModelRowSelection(listBox)
      wireModelRowSelection(recentBox)
      if (scrollFocused) {
        listBox.querySelector<HTMLElement>("[data-focus=\"1\"]")?.scrollIntoView({ block: "nearest" })
      }
    }
    const focusModelSearchInput = (): void => {
      // Fokus setelah kelas/lebar diterapkan (rAF) supaya input pasti menerima fokus
      // dan search tidak terlihat "membuka lalu menutup" saat animasi lebar berjalan.
      const focusInput = (): void => {
        if (!settingsRuntime.models.searchOpen || !filterInp?.isConnected) return
        filterInp.focus()
        filterInp.setSelectionRange(filterInp.value.length, filterInp.value.length)
      }
      if (typeof requestAnimationFrame === "function") requestAnimationFrame(focusInput)
      else focusInput()
    }
    const syncSettingsPaneSig = (activeTab: "models" | "providers"): void => {
      if (activeModal?.kind === "settings" && activeModal.tab === activeTab) {
        lastSettingsPaneSig = settingsPaneSig(activeTab)
      }
    }
    const openModelSearch = (): void => {
      settingsRuntime.models.searchOpen = true
      syncModelSearchUi()
      syncSettingsPaneSig("models")
      focusModelSearchInput()
    }
    const closeModelSearch = (): void => {
      if (!settingsRuntime.models.searchOpen && !settingsRuntime.models.query) return
      const hadQuery = settingsRuntime.models.query.length > 0
      settingsRuntime.models.searchOpen = false
      settingsRuntime.models.query = ""
      if (filterInp) filterInp.value = ""
      syncModelSearchUi()
      syncSettingsPaneSig("models")
      if (hadQuery) paintModels(false)
    }
    paintModels(false)
    syncModelSearchUi()
    if (tab === "models" && settingsRuntime.models.searchOpen) {
      // Repaint bisa terjadi di tengah klik (mis. load data selesai saat tombol
      // ditekan); fokuskan field yang sudah terbuka di pane baru.
      focusModelSearchInput()
    }
    listBox.querySelector<HTMLButtonElement>("[data-open-providers]")?.addEventListener("click", () => void openSettings("providers"))
    // Input pencarian hanya hidup di head tab Models; saat tab Providers aktif
    // elemen ini tidak dirender, jadi wiring-nya wajib dibatasi.
    if (filterInp && searchToggle && searchSlot) {
      // Buka lewat pointerdown: bila repaint pane terjadi di antara pointerdown
      // dan click, klik tidak hilang dan field tetap terbuka di pane baru.
      searchToggle.onclick = () => {
        if (!settingsRuntime.models.searchOpen) openModelSearch()
      }
      searchToggle.onpointerdown = (e) => {
        if (e.button !== 0 || settingsRuntime.models.searchOpen) return
        // Cegah tombol yang langsung diberi aria-hidden menerima fokus sebelum rAF.
        e.preventDefault()
        openModelSearch()
      }
      filterInp.oninput = () => {
        settingsRuntime.models.query = filterInp.value
        settingsRuntime.models.searchOpen = true
        settingsRuntime.models.navIndex = 0
        syncModelSearchUi()
        syncSettingsPaneSig("models")
        paintModels(false)
      }
      filterInp.onkeydown = (e) => {
        // Enter saat IME composing = konfirmasi komposisi, bukan pilih model.
        if (e.isComposing || e.keyCode === 229) return
        if (e.key === "Escape") {
          // Esc = keluar dari search: kosongkan query, kembali ke tombol search.
          e.preventDefault()
          e.stopPropagation()
          closeModelSearch()
          searchToggle.focus()
          return
        }
        const { flat } = getFiltered()
        if (flat.length === 0) return
        if (e.key === "ArrowDown") {
          e.preventDefault()
          settingsRuntime.models.navIndex = (settingsRuntime.models.navIndex + 1) % flat.length
          paintModels(true)
        } else if (e.key === "ArrowUp") {
          e.preventDefault()
          settingsRuntime.models.navIndex = (settingsRuntime.models.navIndex - 1 + flat.length) % flat.length
          paintModels(true)
        } else if (e.key === "Enter") {
          e.preventDefault()
          void applyModelChoice(flat[settingsRuntime.models.navIndex] ?? flat[0]!)
        }
      }
    }

    const clearInlineProviderError = (): void => {
      if (!settingsRuntime.provider.error) return
      settingsRuntime.provider.error = ""
      pane.querySelector(".provider-form-error")?.remove()
    }
    const pUrlEl = document.getElementById("p-url") as HTMLInputElement | null
    const pKeyEl = document.getElementById("p-key") as HTMLInputElement | null
    if (pUrlEl) {
      pUrlEl.oninput = () => {
        settingsRuntime.provider.draft.baseUrl = pUrlEl.value
        clearInlineProviderError()
      }
      pUrlEl.onkeydown = (e) => {
        if (e.isComposing || e.keyCode === 229) return
        if (e.key === "Enter") {
          e.preventDefault()
          if (pKeyEl && !pKeyEl.value.trim() && !settingsRuntime.provider.editingId) pKeyEl.focus()
          else void submitProviderForm()
        }
      }
    }
    if (pKeyEl) {
      pKeyEl.oninput = () => {
        settingsRuntime.provider.draft.apiKey = pKeyEl.value
        clearInlineProviderError()
      }
      pKeyEl.onkeydown = (e) => {
        if (e.isComposing || e.keyCode === 229) return
        if (e.key === "Enter") {
          e.preventDefault()
          void submitProviderForm()
        }
      }
    }

    const keyEyeBtn = document.getElementById("p-key-eye") as HTMLButtonElement | null
    if (pKeyEl && keyEyeBtn) {
      const syncKeyEyeUi = (): void => {
        const visible = pKeyEl.type === "text"
        keyEyeBtn.innerHTML = biIcon(visible ? "eye-slash" : "eye")
        const label = visible
          ? isEn ? "Hide API key" : "Sembunyikan API key"
          : isEn ? "Show API key" : "Tampilkan API key"
        keyEyeBtn.setAttribute("aria-label", label)
        keyEyeBtn.title = label
        keyEyeBtn.setAttribute("aria-pressed", String(visible))
      }
      keyEyeBtn.onclick = () => {
        pKeyEl.type = pKeyEl.type === "password" ? "text" : "password"
        syncKeyEyeUi()
        pKeyEl.focus()
      }
      syncKeyEyeUi()
    }

    const addProviderBtn = pane.querySelector<HTMLButtonElement>("#p-add")
    if (addProviderBtn) {
      addProviderBtn.onclick = () => {
        resetProviderFormState()
        settingsRuntime.provider.open = true
        settingsRuntime.provider.morph = "enter"
        renderSettingsPane("providers")
        pane.querySelector<HTMLInputElement>("#p-url")?.focus()
      }
    }

    const cancelBtn = document.getElementById("p-cancel-edit")
    if (cancelBtn) {
      cancelBtn.onclick = () => {
        if (settingsRuntime.provider.saving) {
          showToast(tr("Menyimpan provider… tunggu sebentar.", "Saving provider… please wait."), 1_800, "warn")
          return
        }
        if (settingsRuntime.provider.testing) {
          showToast(tr("Menguji koneksi… tunggu sebentar.", "Testing connection… please wait."), 1_800, "warn")
          return
        }
        if (isProviderDraftDirty(settingsRuntime.provider.baseline, settingsRuntime.provider.draft)) {
          void inlineConfirm(cancelBtn, {
            question: tr("Buang perubahan?", "Discard changes?"),
            confirmLabel: tr("Buang", "Discard"),
            danger: true,
          }).then((confirmed) => {
            if (!confirmed) return
            resetProviderFormState()
            settingsRuntime.provider.morph = "enter"
            renderSettingsPane("providers")
          })
          return
        }
        resetProviderFormState()
        settingsRuntime.provider.morph = "enter"
        renderSettingsPane("providers")
      }
    }
    const syncBtn = document.getElementById("p-sync") as HTMLButtonElement | null
    if (syncBtn) {
      syncBtn.onclick = async () => {
        if (settingsRuntime.provider.syncing) return
        settingsRuntime.provider.syncing = true
        renderSettingsPane("providers", true)
        let synced = false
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
          synced = true
        } catch (e) {
          toastError(e, tr("Gagal sinkronkan model", "Failed to sync models"))
        } finally {
          settingsRuntime.provider.syncing = false
          if (synced) await openSettings("providers")
          else if (activeModal?.kind === "settings" && activeModal.tab === "providers") {
            renderSettingsPane("providers", true)
          }
        }
      }
    }
    const fillProviderRow = (
      row: HTMLElement,
      p: (typeof providers)[number],
      confirming: boolean,
    ): void => {
      const provSite = formatProviderDisplayName(p.id, p.baseUrl)
      const modelCount = providerRowModelCount(p)
      const normalLayer = row.querySelector<HTMLElement>(".provider-state-normal")
      const confirmLayer = row.querySelector<HTMLElement>(".provider-state-confirm")
      if (!normalLayer || !confirmLayer) return
      const confirmInfo = confirmLayer.querySelector<HTMLElement>(".provider-info")
      const confirmActions = confirmLayer.querySelector<HTMLElement>(".provider-actions")
      if (confirmInfo) confirmInfo.innerHTML = providerRowConfirmingInfoContent(provSite)
      if (confirmActions) confirmActions.innerHTML = providerRowConfirmingActionsContent()
      row.dataset.modelCount = String(modelCount)
      normalLayer.toggleAttribute("inert", confirming)
      normalLayer.setAttribute("aria-hidden", String(confirming))
      confirmLayer.toggleAttribute("inert", !confirming)
      confirmLayer.setAttribute("aria-hidden", String(!confirming))
      // Perubahan class memicu transisi CSS antar-layer (transform-only) tanpa fade/scale.
      row.classList.toggle("provider-row-confirming", confirming)
      bindProviderRow(row)
    }
    const bindProviderRow = (row: HTMLElement): void => {
      const editBtn = row.querySelector<HTMLButtonElement>("[data-edit-prov]")
      if (editBtn) {
        editBtn.onclick = () => {
          const pid = editBtn.dataset.editProv ?? ""
          const found = providers.find((x) => x.id === pid)
          if (!found) return
          settingsRuntime.provider.editingId = found.id
          settingsRuntime.provider.open = true
          settingsRuntime.provider.saving = false
          settingsRuntime.provider.error = ""
          // Tutup & bersihkan search agar tidak muncul kembali saat menekan Kembali.
          settingsRuntime.provider.searchOpen = false
          settingsRuntime.provider.search = ""
          settingsRuntime.provider.draft = { baseUrl: found.baseUrl, apiKey: "" }
          settingsRuntime.provider.baseline = { baseUrl: found.baseUrl, apiKey: "" }
          settingsRuntime.provider.morph = "enter"
          renderSettingsPane("providers")
          document.getElementById("p-url")?.focus()
        }
      }
      const removeBtn = row.querySelector<HTMLButtonElement>("[data-rm-prov]")
      if (removeBtn) {
        removeBtn.onclick = () => {
          const pid = removeBtn.dataset.rmProv ?? ""
          if (!pid) return
          const found = providers.find((x) => x.id === pid)
          if (!found) return
          const prevRow = pane.querySelector<HTMLElement>(".provider-row-confirming")
          if (prevRow && prevRow !== row && settingsRuntime.provider.pendingDeleteId) {
            const prevP = providers.find((x) => x.id === settingsRuntime.provider.pendingDeleteId)
            if (prevP) fillProviderRow(prevRow, prevP, false)
          }
          settingsRuntime.provider.pendingDeleteId = pid
          settingsRuntime.provider.deleting = false
          fillProviderRow(row, found, true)
          row.querySelector<HTMLButtonElement>("[data-delete-cancel]")?.focus()
        }
      }
      const cancelBtn = row.querySelector<HTMLButtonElement>("[data-delete-cancel]")
      if (cancelBtn) cancelBtn.onclick = () => cancelProviderDeleteRow(row)
      const confirmBtn = row.querySelector<HTMLButtonElement>("[data-delete-confirm]")
      if (confirmBtn) confirmBtn.onclick = () => void confirmProviderDeleteRow(row)
      if (row.classList.contains("provider-row-confirming")) {
        row.onkeydown = (e) => {
          if (e.key !== "Escape") return
          e.preventDefault()
          e.stopPropagation()
          cancelProviderDeleteRow(row)
        }
      } else {
        row.onkeydown = null
      }
    }
    function cancelProviderDeleteRow(row: HTMLElement): void {
      if (settingsRuntime.provider.deleting) return
      const pid = settingsRuntime.provider.pendingDeleteId
      settingsRuntime.provider.pendingDeleteId = null
      const found = pid ? providers.find((x) => x.id === pid) : undefined
      if (!found) {
        renderSettingsPane("providers", true)
        return
      }
      fillProviderRow(row, found, false)
      row.querySelector<HTMLButtonElement>("[data-rm-prov]")?.focus()
    }
    async function confirmProviderDeleteRow(row: HTMLElement): Promise<void> {
      if (settingsRuntime.provider.deleting) return
      const pid = settingsRuntime.provider.pendingDeleteId ?? ""
      if (!pid) return
      const removedEntry = providers.find((x) => x.id === pid)
      if (!removedEntry) return
      const provLabel = formatProviderDisplayName(pid, removedEntry.baseUrl)
      settingsRuntime.provider.deleting = true
      fillProviderRow(row, removedEntry, true)
      try {
        const curModel = state.live?.model ?? ""
        const activeOwnedByRemoved =
          Boolean(curModel) &&
          (curModel === pid ||
            curModel.startsWith(`${pid}::`) ||
            Boolean(
              removedEntry.models.includes(curModel) &&
                !providers.some((x) => x.id !== pid && x.models.includes(curModel)),
            ))
        const res = await rpc.request.saveConfig({ action: "provider.remove", id: pid })
        if (!res.ok) {
          settingsRuntime.provider.deleting = false
          toastError(res.error, tr("Gagal menghapus provider", "Failed to remove provider"))
          if (activeModal?.kind === "settings" && activeModal.tab === "providers") {
            if (row.isConnected) {
              fillProviderRow(row, removedEntry, true)
              row.querySelector<HTMLButtonElement>("[data-delete-cancel]")?.focus()
            } else {
              renderSettingsPane("providers", true)
            }
          }
          return
        }
        if (settingsRuntime.provider.editingId === pid) resetProviderFormState()
        settingsRuntime.provider.pendingDeleteId = null
        settingsRuntime.provider.deleting = false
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
        settingsRuntime.provider.deleting = false
        toastError(e, tr("Gagal menghapus provider", "Failed to remove provider"))
        if (activeModal?.kind === "settings" && activeModal.tab === "providers") {
          if (row.isConnected) {
            fillProviderRow(row, removedEntry, true)
            row.querySelector<HTMLButtonElement>("[data-delete-cancel]")?.focus()
          } else {
            renderSettingsPane("providers", true)
          }
        }
      }
    }
    for (const row of pane.querySelectorAll<HTMLElement>(".provider-row")) bindProviderRow(row)
    cancelProviderDeleteOnExternalClick = () => {
      if (settingsRuntime.provider.deleting || !settingsRuntime.provider.pendingDeleteId) return
      const activeRow = pane.querySelector<HTMLElement>(".provider-row-confirming")
      if (activeRow) cancelProviderDeleteRow(activeRow)
      else settingsRuntime.provider.pendingDeleteId = null
    }
    const applyProviderFilter = (): void => {
      const q = settingsRuntime.provider.search.trim().toLowerCase()
      const rows = [...pane.querySelectorAll<HTMLElement>(".provider-row")]
      let shown = 0
      for (const row of rows) {
        const hay = (row.dataset.providerId ?? "").toLowerCase() + " " + (row.textContent ?? "").toLowerCase()
        const match = !q || hay.includes(q)
        row.classList.toggle("hidden", !match)
        if (match) shown += 1
      }
      const emptyEl = pane.querySelector<HTMLElement>("#p-search-empty")
      if (emptyEl) emptyEl.classList.toggle("hidden", shown > 0 || !q)
    }
    const providerSearchSlot = pane.querySelector<HTMLElement>(".settings-page-head.model-picker-heading .model-search-slot")
    const providerSearchToggle = pane.querySelector<HTMLButtonElement>("[data-toggle-provider-search]")
    const providerSearchEl = pane.querySelector<HTMLInputElement>("#provider-filter")
    const providerHeading = pane.querySelector<HTMLElement>(".settings-page-head.model-picker-heading")
    const syncProviderSearchUi = (): void => {
      const open = settingsRuntime.provider.searchOpen
      providerSearchSlot?.classList.toggle("is-open", open)
      providerHeading?.classList.toggle("is-search-open", open)
      providerSearchToggle?.setAttribute("aria-expanded", String(open))
      providerSearchToggle?.setAttribute("aria-hidden", String(open))
      if (providerSearchToggle) providerSearchToggle.tabIndex = open ? -1 : 0
      if (providerSearchEl) providerSearchEl.tabIndex = open ? 0 : -1
    }
    const focusProviderSearch = (): void => {
      const focusInput = (): void => {
        if (!settingsRuntime.provider.searchOpen || !providerSearchEl?.isConnected) return
        providerSearchEl.focus()
        providerSearchEl.setSelectionRange(
          providerSearchEl.value.length,
          providerSearchEl.value.length,
        )
      }
      if (typeof requestAnimationFrame === "function") requestAnimationFrame(focusInput)
      else focusInput()
    }
    const openProviderSearch = (): void => {
      settingsRuntime.provider.searchOpen = true
      syncProviderSearchUi()
      syncSettingsPaneSig("providers")
      focusProviderSearch()
    }
    const closeProviderSearch = (): void => {
      if (!settingsRuntime.provider.searchOpen && !settingsRuntime.provider.search) return
      const hadQuery = settingsRuntime.provider.search.length > 0
      settingsRuntime.provider.searchOpen = false
      settingsRuntime.provider.search = ""
      if (providerSearchEl) providerSearchEl.value = ""
      syncProviderSearchUi()
      syncSettingsPaneSig("providers")
      if (hadQuery) applyProviderFilter()
    }
    // Satu handler luar-pencarian untuk tab aktif; sebelumnya handler Models
    // selalu tertimpa handler Providers di blok render yang sama.
    closeSettingsSearchOnExternalClick = () => {
      if (tab === "models") closeModelSearch()
      else if (tab === "providers") closeProviderSearch()
    }
    if (providerSearchEl) {
      providerSearchEl.oninput = () => {
        settingsRuntime.provider.search = providerSearchEl.value
        settingsRuntime.provider.searchOpen = true
        syncProviderSearchUi()
        syncSettingsPaneSig("providers")
        applyProviderFilter()
      }
      providerSearchEl.onkeydown = (e) => {
        if (e.isComposing || e.keyCode === 229) return
        if (e.key === "Escape") {
          e.preventDefault()
          e.stopPropagation()
          closeProviderSearch()
          providerSearchToggle?.focus()
        }
      }
    }
    if (providerSearchToggle && providerSearchEl && providerSearchSlot) {
      providerSearchToggle.onclick = () => {
        if (!settingsRuntime.provider.searchOpen) openProviderSearch()
      }
      providerSearchToggle.onpointerdown = (e) => {
        if (e.button !== 0 || settingsRuntime.provider.searchOpen) return
        // Cegah tombol yang langsung diberi aria-hidden menerima fokus sebelum rAF.
        e.preventDefault()
        openProviderSearch()
      }
    }
    applyProviderFilter()
    syncProviderSearchUi()
    if (tab === "providers" && settingsRuntime.provider.searchOpen) focusProviderSearch()
    const submitProviderForm = async (): Promise<void> => {
      if (settingsRuntime.provider.saving) return
      const baseUrl = settingsRuntime.provider.draft.baseUrl.trim()
      const id = settingsRuntime.provider.editingId ?? deriveProviderIdFromBaseUrl(baseUrl)
      const apiKey = settingsRuntime.provider.draft.apiKey.trim()
      const validation = validateProviderInput({
        baseUrl,
        apiKey,
        editing: Boolean(settingsRuntime.provider.editingId),
        hasSavedKey: editingHasKey,
      })
      if (validation === "url" || !id) {
        settingsRuntime.provider.error = tr("Masukkan Base URL yang valid.", "Enter a valid Base URL.")
        renderSettingsPane("providers", true)
        pane.querySelector<HTMLInputElement>("#p-url")?.focus()
        return
      }
      if (validation === "key") {
        settingsRuntime.provider.error = tr("Masukkan API key.", "Enter an API key.")
        renderSettingsPane("providers", true)
        pane.querySelector<HTMLInputElement>("#p-key")?.focus()
        return
      }
      const keepExistingKey = Boolean(settingsRuntime.provider.editingId && !apiKey)
      settingsRuntime.provider.error = ""
      settingsRuntime.provider.saving = true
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
          },
        })
        if (!res.ok) {
          settingsRuntime.provider.saving = false
          const friendly = formatFriendlyError(res.error, {
            lang: state.lang,
            fallback: tr("Gagal menyimpan pengaturan provider", "Failed to save provider"),
          })
          settingsRuntime.provider.error = friendly.hint ? `${friendly.summary} — ${friendly.hint}` : friendly.summary
          renderSettingsPane("providers", true)
          return
        }
        settingsRuntime.provider.morph = "enter"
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
        settingsRuntime.provider.saving = false
        const friendly = formatFriendlyError(e, {
          lang: state.lang,
          fallback: tr("Gagal menyimpan pengaturan provider", "Failed to save provider"),
        })
        settingsRuntime.provider.error = friendly.hint ? `${friendly.summary} — ${friendly.hint}` : friendly.summary
        renderSettingsPane("providers", true)
      }
    }
    const clearKeyBtn = pane.querySelector<HTMLButtonElement>("#p-clear-key")
    if (clearKeyBtn) {
      clearKeyBtn.onclick = () => {
        if (!settingsRuntime.provider.editingId) return
        const targetId = settingsRuntime.provider.editingId
        void inlineConfirm(clearKeyBtn, {
          question: tr("Hapus API key provider ini?", "Clear this provider API key?"),
          confirmLabel: tr("Hapus kunci", "Clear key"),
          danger: true,
        }).then(async (confirmed) => {
          if (!confirmed) return
          try {
            const res = await rpc.request.saveConfig({ action: "provider.clearKey", id: targetId })
            if (!res.ok) {
              toastError(res.error, tr("Gagal menghapus API key", "Failed to clear API key"))
              return
            }
            if (res.secretDeleted === false) {
              showToast(
                tr(
                  "Referensi API key dihapus, tetapi secret keystore gagal dibersihkan",
                  "API key reference cleared, but the keystore secret could not be removed",
                ),
                4_000,
                "warn",
              )
            } else {
              showToast(tr("API key dihapus", "API key cleared"), 2_200)
            }
            resetProviderFormState()
            try {
              cachedMeta = await rpc.request.getWorkspaceMeta({ refresh: true })
            } catch {}
            await openSettings("providers")
          } catch (e) {
            toastError(e, tr("Gagal menghapus API key", "Failed to clear API key"))
          }
        })
      }
    }
    const testProviderBtn = pane.querySelector<HTMLButtonElement>("#p-test")
    if (testProviderBtn) {
      testProviderBtn.onclick = async () => {
        if (settingsRuntime.provider.saving || settingsRuntime.provider.testing) return
        const baseUrl = settingsRuntime.provider.draft.baseUrl.trim()
        const id = settingsRuntime.provider.editingId ?? deriveProviderIdFromBaseUrl(baseUrl)
        const apiKey = settingsRuntime.provider.draft.apiKey.trim()
        const validation = validateProviderInput({
          baseUrl,
          apiKey,
          editing: Boolean(settingsRuntime.provider.editingId),
          hasSavedKey: editingHasKey,
        })
        if (validation === "url" || !id) {
          settingsRuntime.provider.error = tr("Masukkan Base URL yang valid.", "Enter a valid Base URL.")
          renderSettingsPane("providers", true)
          pane.querySelector<HTMLInputElement>("#p-url")?.focus()
          return
        }
        if (validation === "key") {
          settingsRuntime.provider.error = tr("Masukkan API key untuk tes koneksi.", "Enter an API key to test the connection.")
          renderSettingsPane("providers", true)
          pane.querySelector<HTMLInputElement>("#p-key")?.focus()
          return
        }
        const testEpoch = ++providerTestEpoch
        settingsRuntime.provider.testing = true
        renderSettingsPane("providers", true)
        const activeTestBtn = pane.querySelector<HTMLButtonElement>("#p-test")
        if (activeTestBtn) activeTestBtn.disabled = true
        try {
          const res = await rpc.request.saveConfig({
            action: "provider.test",
            keepExistingKey: editingHasKey && !apiKey,
            provider: { id, baseUrl, ...(apiKey ? { apiKey } : {}) },
          })
          if (testEpoch !== providerTestEpoch) return
          settingsRuntime.provider.testing = false
          if (!res.ok) {
            settingsRuntime.provider.error = res.error || tr("Koneksi gagal", "Connection failed")
            renderSettingsPane("providers", true)
            return
          }
          renderSettingsPane("providers", true)
          const count = res.models?.length ?? 0
          showToast(
            isEn
              ? `Connection OK${count > 0 ? ` — ${count} models found` : ""}`
              : `Koneksi berhasil${count > 0 ? ` — ${count} model ditemukan` : ""}`,
            2_600,
          )
        } catch (e) {
          if (testEpoch !== providerTestEpoch) return
          settingsRuntime.provider.testing = false
          settingsRuntime.provider.error = formatFriendlyError(e, {
            lang: state.lang,
            fallback: tr("Koneksi gagal", "Connection failed"),
          }).summary
          renderSettingsPane("providers", true)
        }
      }
    }
    const saveProviderBtn = pane.querySelector<HTMLButtonElement>("#p-save")
    if (saveProviderBtn) saveProviderBtn.onclick = () => void submitProviderForm()
  } else {
    pane.innerHTML = settingsPageShell(
      settingsPageHead(
        isEn ? "Keyboard shortcuts" : "Pintasan keyboard",
        "",
      ),
      renderShortcutsBody(isEn)
    )
  }

  const scroller = pane.querySelector<HTMLElement>(".settings-page-body")
  if (scroller) scroller.scrollTop = prevScroll
  restoreSettingsFocus(pane, prevFocusKey)
}

function renderModal(): void {
  if (!activeModal) {
    syncToastLayer()
    setSmoothVisible(elModalBackdrop, false, getMotionTokens().exitMs, () => {
      elModalBackdrop.innerHTML = ""
    })
    return
  }

  const isEn = state.lang === "en"
  setSmoothVisible(elModalBackdrop, true, getMotionTokens().exitMs)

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
      `<input id="hist-q" class="input-box" role="combobox" aria-expanded="true" aria-controls="hist-hits" aria-autocomplete="list" aria-label="${isEn ? "Search prompt history" : "Cari histori prompt"}" value="${escapeHtml(activeModal.query)}" placeholder="${isEn ? "Type keywords... (↑/↓ select · Enter use)" : "Ketik kata kunci... (↑/↓ pilih · Enter pakai)"}" />` +
      `<div id="hist-hits" role="listbox" aria-label="${isEn ? "Prompt history matches" : "Hasil histori prompt"}" style="display:flex;flex-direction:column;gap:6px;"></div>` +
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
              `<div class="list-item ${i === selIdx ? "selected" : ""}" role="option" id="hist-opt-${i}" aria-selected="${i === selIdx ? "true" : "false"}" data-hist-pick="${escapeHtml(h)}"><span class="hist-preview">${escapeHtml(h)}</span></div>`,
          )
          .join("") || `<div class="f-meta">${isEn ? "No matching history" : "Belum ada histori cocok"}</div>`
      if (hits.length > 0) inp.setAttribute("aria-activedescendant", `hist-opt-${selIdx}`)
      else inp.removeAttribute("aria-activedescendant")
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
  const settingsTabs = getSettingsTabs()
  const settingsNavOrientation = window.matchMedia("(max-width: 680px)").matches ? "horizontal" : "vertical"

  elModalBackdrop.innerHTML = buildSettingsShellHtml({
    isEn,
    tab,
    tabs: settingsTabs,
    navOrientation: settingsNavOrientation,
  })

  $("m-close").onclick = () => {
    closeSettingsModal()
  }
  const sideBtns = [...elModalBackdrop.querySelectorAll<HTMLButtonElement>("[data-stab]")]
  for (let i = 0; i < sideBtns.length; i++) {
    const btn = sideBtns[i]!
    btn.onclick = () => void openSettings(btn.dataset.stab as SettingsTab, { trigger: btn })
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
  syncToastLayer()
}

/** Sinkronkan antrean dialog dengan broker daemon (sumber kebenaran). */
async function reconcileRuntimePending(): Promise<void> {
  const sid = state.pendingSid ?? state.live?.sid
  if (!sid || runtimeReconcileInFlight || runtimeDecisionBusy) return
  runtimeReconcileInFlight = true
  try {
    const res = await rpc.request.getPendingRuntime({ sid })
    // Abaikan hasil basi bila sesi aktif sudah berpindah selama RPC.
    if (res.error || (state.pendingSid ?? state.live?.sid) !== sid) return
    state.pendingApprovals = res.approvals ?? []
    state.pendingAsks = res.asks ?? []
    setRuntimePendingForSid(state, sid, state.pendingApprovals, state.pendingAsks)
    renderRuntimeDialogs()
    renderSidebarSessionsList()
  } catch {
    // Koneksi putus: event status berikutnya yang akan memicu rekonsiliasi.
  } finally {
    runtimeReconcileInFlight = false
  }
}

async function sendApprovalDecision(
  a: DesktopApprovalDto,
  decision: "accept" | "deny" | "always",
): Promise<void> {
  // Jangan hapus dialog sebelum daemon meng-commit: kalau RPC gagal, UI tidak
  // boleh berpura-pura sudah dijawab sementara tool masih menunggu sampai TTL.
  if (runtimeDecisionBusy) return
  runtimeDecisionBusy = { kind: "approval", id: a.approvalId }
  renderRuntimeDialogs()
  let ok = false
  let failure = ""
  try {
    const res = await rpc.request.decideApproval({
      sid: a.sid,
      approvalId: a.approvalId,
      decision,
    })
    ok = res.ok
    if (!ok) {
      failure = res.error ?? tr("Keputusan approval ditolak daemon", "Approval decision was refused")
    }
  } catch (e) {
    failure = e instanceof Error ? e.message : String(e)
  }
  runtimeDecisionBusy = null
  if (ok) {
    settleRuntimeApproval(state, a.approvalId)
    renderRuntimeDialogs()
    renderSidebarSessionsList()
    restoreFocusAfterModal()
    return
  }
  const stillQueued = state.pendingApprovals.some((x) => x.approvalId === a.approvalId)
  await reconcileRuntimePending()
  const kept = state.pendingApprovals.some((x) => x.approvalId === a.approvalId)
  if (stillQueued && !kept) {
    // Race dua klien: keputusan sudah dimenangkan pihak lain. Tutup dengan
    // pesan netral, jangan memperlihatkan penolakan sebagai error merah.
    showToast(
      tr(
        "Persetujuan sudah diputuskan di klien lain atau kedaluwarsa",
        "Approval was already decided in another client or expired",
      ),
      3_500,
      "warn",
    )
  } else if (kept && failure) {
    toastError(failure)
  }
  renderRuntimeDialogs()
}

async function sendAskAnswer(a: DesktopAskDto, answer: string | null): Promise<void> {
  if (runtimeDecisionBusy) return
  runtimeDecisionBusy = { kind: "ask", id: a.askId }
  renderRuntimeDialogs()
  let ok = false
  let failure = ""
  try {
    const res = await rpc.request.answerAsk({
      sid: a.sid,
      askId: a.askId,
      answer,
    })
    ok = res.ok
    if (!ok) failure = res.error ?? tr("Jawaban ditolak daemon", "Answer was refused")
  } catch (e) {
    failure = e instanceof Error ? e.message : String(e)
  }
  runtimeDecisionBusy = null
  if (ok) {
    settleRuntimeAsk(state, a.askId)
    renderRuntimeDialogs()
    renderSidebarSessionsList()
    restoreFocusAfterModal()
    return
  }
  const stillQueued = state.pendingAsks.some((x) => x.askId === a.askId)
  await reconcileRuntimePending()
  const kept = state.pendingAsks.some((x) => x.askId === a.askId)
  if (stillQueued && !kept) {
    showToast(
      tr(
        "Pertanyaan sudah dijawab di klien lain atau kedaluwarsa",
        "Question was already answered in another client or expired",
      ),
      3_500,
      "warn",
    )
  } else if (kept && failure) {
    toastError(failure)
  }
  renderRuntimeDialogs()
}

// ── Event Listener DOM & Keyboard Mirip CLI ─────────────────────────────────

elTranscript.addEventListener("click", (e) => {
  const target = e.target as HTMLElement
  const loadMoreBtn = target.closest<HTMLElement>("[data-load-earlier-turns]")
  if (loadMoreBtn) {
    pinBottomUntilUserScroll = false
    const prevHeight = elTranscript.scrollHeight
    const prevTop = elTranscript.scrollTop
    const clickedSid = state.live?.sid ?? null
    const needFetch =
      visibleTurnsLimit >= state.turns.length &&
      state.historyWindow?.hasMore === true &&
      state.historyWindow.nextBeforeOrdinal !== null
    // Anchoring dimatikan selama kompensasi manual di bawah (lihat helper).
    suspendTranscriptScrollAnchor()
    if (needFetch) {
      void (async () => {
        const ok = await loadEarlierHistoryPage()
        if ((state.live?.sid ?? null) !== clickedSid) return
        if (!ok) {
          renderTranscript(false)
          return
        }
        visibleTurnsLimit += TRANSCRIPT_LOAD_STEP
        renderTranscript(false)
        lastProgrammaticScrollAt = Date.now()
        elTranscript.scrollTop = prevTop + (elTranscript.scrollHeight - prevHeight)
        updateScrollBottomBtn()
      })()
      return
    }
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
    else if (act === "settings") void openSettings(preferredSettingsTab())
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
      const detailKey = `${clusterKey}:${toolCallId}`
      const open = expandedActivityDetails.get(clusterKey) ?? new Set<string>()
      const turnId = Number(turnEl.dataset.turnId)
      const parentPanel = activityDetailBtn.closest<HTMLElement>("[data-expand-scroll]")
      const prevPanelH = parentPanel?.getBoundingClientRect().height ?? 0
      const commitDetailRender = () => {
        const turn = state.turns.find((item) => item.turnId === turnId)
        if (turn) turn.revision++
        renderTranscript(false)
      }
      if (open.has(toolCallId)) {
        const existingDetail = activityDetailBtn
          .closest(".tool-recap-entry")
          ?.querySelector<HTMLElement>(".tool-recap-detail")
        const seq = (collapsingDetailSeq.get(detailKey) ?? 0) + 1
        collapsingDetailSeq.set(detailKey, seq)
        // Putar chevron langsung agar respons klik terasa instan.
        activityDetailBtn.setAttribute("aria-expanded", "false")
        if (existingDetail && !existingDetail.dataset.collapsing) {
          animateExpandCollapse(existingDetail, () => {
            if (collapsingDetailSeq.get(detailKey) !== seq) return
            const cur = expandedActivityDetails.get(clusterKey)
            cur?.delete(toolCallId)
            if (cur && cur.size === 0) expandedActivityDetails.delete(clusterKey)
            commitDetailRender()
          })
          return
        }
        open.delete(toolCallId)
        if (open.size === 0) expandedActivityDetails.delete(clusterKey)
        else expandedActivityDetails.set(clusterKey, open)
        commitDetailRender()
        return
      }
      // Membuka detail (batalkan animasi tutup yang mungkin masih jalan).
      collapsingDetailSeq.set(detailKey, (collapsingDetailSeq.get(detailKey) ?? 0) + 1)
      open.add(toolCallId)
      expandedActivityDetails.set(clusterKey, open)
      commitDetailRender()
      // Ukur tinggi akhir panel sebelum morph; detail baru cukup fade+geser
      // (compositor-only) agar tidak terjadi double height animation.
      const nextPanel = parentPanel
        ? elTranscript.querySelector<HTMLElement>(
            `[data-expand-scroll="${CSS.escape(parentPanel.dataset.expandScroll ?? "")}"]`,
          )
        : null
      const nextPanelH = nextPanel?.getBoundingClientRect().height ?? 0
      const newDetailId = `activity-detail-${clusterKey}-${toolCallId}`
      const newDetail = document.getElementById(newDetailId)
      if (nextPanel && prevPanelH > 0 && nextPanelH > 0) {
        animatePanelHeightMorph(nextPanel, prevPanelH, nextPanelH)
        animatePanelContentSwap(newDetail)
      } else if (newDetail) {
        animateExpandOpen(newDetail, getMotionTokens().fastMs)
      }
    }
    return
  }
  const copyTextBtn = target.closest<HTMLElement>("[data-copy-text]")
  if (copyTextBtn) {
    let text = copyTextBtn.dataset.copyText ?? ""
    if (!text) {
      // Blok kode streaming belum punya data-copy-text (isi berubah tiap delta);
      // salin dari isi code yang sudah ter-render.
      const codeEl = copyTextBtn.closest(".md-code-block")?.querySelector("pre code")
      text = codeEl?.textContent ?? ""
    }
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
      const prevPanel = filterBtn.closest<HTMLElement>("[data-expand-scroll]")
      const prevScrollKey = prevPanel?.dataset.expandScroll ?? ""
      const prevH = prevPanel?.getBoundingClientRect().height ?? 0
      expandedClusterFilters.set(key, mode)
      const tid = turnEl ? Number(turnEl.dataset.turnId) : NaN
      const t = state.turns.find((x) => x.turnId === tid)
      if (t) t.revision++
      renderTranscript(false)
      if (prevScrollKey) {
        const nextPanel = elTranscript.querySelector<HTMLElement>(
          `[data-expand-scroll="${CSS.escape(prevScrollKey)}"]`,
        )
        if (nextPanel) {
          animatePanelHeightMorph(nextPanel, prevH, nextPanel.getBoundingClientRect().height)
          animatePanelContentSwap(nextPanel.querySelector<HTMLElement>(".turn-expand-list"))
        }
      }
    }
    return
  }
  const clusterBtn = target.closest<HTMLElement>("[data-toggle-cluster]")
  if (clusterBtn) {
    const key = clusterBtn.dataset.toggleCluster
    const tab = clusterBtn.dataset.clusterTab as ClusterPanelKind | undefined
    const turnEl = clusterBtn.closest<HTMLElement>("[data-turn-id]")
    if (key && tab) {
      const tid = turnEl ? Number(turnEl.dataset.turnId) : NaN
      const blockEl = clusterBtn.closest<HTMLElement>(".turn-act-block")
      const existingPanel = blockEl?.querySelector<HTMLElement>(".turn-expand-panel")
      const prevH = existingPanel?.getBoundingClientRect().height ?? 0
      const commitClusterRender = () => {
        const t = state.turns.find((x) => x.turnId === tid)
        if (t) t.revision++
        renderTranscript(false)
      }
      if (expandedClusterPanels.get(key) === tab) {
        const seq = (collapsingClusterSeq.get(key) ?? 0) + 1
        collapsingClusterSeq.set(key, seq)
        // Putar chevron langsung agar respons klik terasa instan.
        clusterBtn.classList.remove("open")
        clusterBtn.setAttribute("aria-expanded", "false")
        if (existingPanel && !existingPanel.dataset.collapsing) {
          animateExpandCollapse(existingPanel, () => {
            if (collapsingClusterSeq.get(key) !== seq) return
            if (expandedClusterPanels.get(key) === tab) {
              expandedClusterPanels.delete(key)
              commitClusterRender()
            }
          })
          return
        }
        expandedClusterPanels.delete(key)
        commitClusterRender()
        return
      }
      // Buka baru atau ganti tab dalam cluster yang sama.
      const switchingTab = expandedClusterPanels.has(key)
      collapsingClusterSeq.set(key, (collapsingClusterSeq.get(key) ?? 0) + 1)
      expandedClusterPanels.set(key, tab)
      commitClusterRender()
      const nextPanel = elTranscript.querySelector<HTMLElement>(
        `[data-expand-scroll="${CSS.escape(`${key}:${tab}`)}"]`,
      )
      if (nextPanel) {
        if (switchingTab && prevH > 0) {
          animatePanelHeightMorph(nextPanel, prevH, nextPanel.getBoundingClientRect().height)
          animatePanelContentSwap(
            nextPanel.querySelector<HTMLElement>(".turn-expand-list, .turn-expand-think"),
          )
        } else {
          animateExpandOpen(nextPanel)
        }
      }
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
    void inlineConfirm(undoPromptBtn, {
      question: isBuild
        ? tr(
            `Undo dari prompt #${ordinal}? Riwayat dan berkas disk dikembalikan.`,
            `Undo from prompt #${ordinal}? History and disk files are rewound.`,
          )
        : tr(
            `Undo dari prompt #${ordinal}? Riwayat dikembalikan.`,
            `Undo from prompt #${ordinal}? History is rewound.`,
          ),
      confirmLabel: tr("Urungkan", "Undo"),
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
// Fallback runtime: bila aset SVG lokal gagal dimuat, ganti <img> ke ikon robot.
$("f-model").addEventListener(
  "error",
  (event) => {
    const img = event.target
    if (!(img instanceof HTMLImageElement) || !img.classList.contains("model-brand-icon")) return
    const fallback = document.createElement("i")
    fallback.className = "bi bi-robot bi-icon"
    fallback.setAttribute("aria-hidden", "true")
    img.replaceWith(fallback)
  },
  true,
)
$("f-bg").onclick = (e) => {
  const items = deriveBackgroundWorkItems({
    curSid: state.live?.sid ?? "",
    currentCwd: state.live?.cwd ?? "",
    lang: state.lang,
    hosted: cachedSessions?.hosted ?? [],
    stored: cachedSessions?.stored ?? [],
  })
  if (items.length === 0) return
  // Satu run = aksi langsung; beberapa run = popover daftar (pola status bar → menu),
  // agar setiap sesi latar terjangkau — bukan hanya yang pertama ditemukan.
  if (items.length === 1) {
    void openSessionFromSidebar(items[0]!.sid, items[0]!.cwd)
    return
  }
  const triggerEl = e.currentTarget as HTMLElement
  const rect = triggerEl.getBoundingClientRect()
  const projectLabels = new Set(items.map((it) => it.projectLabel).filter(Boolean))
  const showProject = projectLabels.size > 1
  openContextMenu(
    rect.left,
    rect.bottom + 4,
    items.map((it) => ({
      id: `bg-run-${it.sid}`,
      label: backgroundWorkMenuLabel(it, showProject),
      icon: it.kinds[0] === "job" ? "terminal" : it.kinds[0] === "scheduler" ? "clock" : "arrow-repeat",
      action: () => void openSessionFromSidebar(it.sid, it.cwd),
    })),
    { trigger: triggerEl, focusMenu: true },
  )
}

/** Label satu baris popover chip: judul · proyek; dalam satu proyek cukup judul. */
function backgroundWorkMenuLabel(it: BackgroundWorkItem, showProject: boolean): string {
  const proj = showProject && it.projectLabel ? ` · ${it.projectLabel}` : ""
  return `${it.title}${proj}`
}

elSidebarToggle.onclick = () => toggleSidebar()
elTbSettings.onclick = () => void openSettings(preferredSettingsTab())
elTbNewSession.onclick = () => void startNewSession()
elTbDrag.ondblclick = () => {
  void invokeWindowAction("toggleMaximize")
}
elWinMin.onclick = () => void invokeWindowAction("minimize")
elWinMax.onclick = () => void invokeWindowAction("toggleMaximize")
elWinClose.onclick = () => void invokeWindowAction("close")
elSidebarAddProject.onclick = () => void pickAndOpenWorkspaceFolder()
$("sb-settings").onclick = () => void openSettings(preferredSettingsTab())
elSidebarUpdate.onclick = () => void installDesktopUpdateFromUi()

function syncSidebarSearchUi(): void {
  const open = sidebarSearchOpen
  elSidebarHead.classList.toggle("is-search-open", open)
  elSidebarSearchWrap.classList.toggle("is-open", open)
  elSidebarSearchWrap.setAttribute("aria-hidden", String(!open))
  elSidebarHeadLabel.setAttribute("aria-hidden", String(open))
  elSidebarHeadActions.setAttribute("aria-hidden", String(open))
  elSidebarAddProject.tabIndex = open ? -1 : 0
  elSidebarSearchToggle.tabIndex = open ? -1 : 0
  elSidebarSearchToggle.setAttribute("aria-expanded", String(open))
  elSidebarSearch.tabIndex = open ? 0 : -1
  const isEn = state.lang === "en"
  const title = isEn ? "Search sessions" : "Cari sesi"
  elSidebarSearchToggle.title = title
  elSidebarSearchToggle.setAttribute("aria-label", title)
  const icon = elSidebarSearchToggle.querySelector(".bi-icon")
  if (icon) icon.className = "bi bi-icon bi-search"
}

function focusSidebarSearchInput(): void {
  const focusInput = (): void => {
    if (!sidebarSearchOpen) return
    elSidebarSearch.focus()
    try {
      elSidebarSearch.setSelectionRange(
        elSidebarSearch.value.length,
        elSidebarSearch.value.length,
      )
    } catch {}
  }
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(focusInput)
  else focusInput()
}

function openSidebarSearch(): void {
  if (sidebarSearchOpen) {
    focusSidebarSearchInput()
    return
  }
  sidebarSearchOpen = true
  syncSidebarSearchUi()
  focusSidebarSearchInput()
}

function focusSidebarSessions(): void {
  if (elSidebar.classList.contains("collapsed")) toggleSidebar(true)
  const sessionButtons = [
    ...elSidebarLive.querySelectorAll<HTMLButtonElement>("[data-sb-sid]"),
    ...elSidebarSessions.querySelectorAll<HTMLButtonElement>("[data-sb-sid]"),
  ]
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
  const hadQuery = sidebarSearchQuery.length > 0
  sidebarSearchOpen = false
  if (clearQuery) {
    sidebarSearchQuery = ""
    elSidebarSearch.value = ""
  }
  syncSidebarSearchUi()
  if (clearQuery && hadQuery) renderSidebarSessionsList()
}

// Saat pointerdown di #sb-search-toggle memicu pointer-events: none pada
// #sb-head-actions, browser mengirim event click ke LCA (#sb-head) — bukan ke
// tombol — sehingga listener klik-luar akan langsung menutup search yang baru
// dibuka. Flag ini menelan tepat satu click pasangan pembukaan tersebut.
let suppressNextSidebarSearchClickClose = false

const SIDEBAR_DEFER_CLOSE_SELECTOR =
  "[data-sb-sid], [data-project-toggle], [data-project-add], [data-sb-unpin-sid], [data-toggle-archived], .sb-sess-rename-input"

function handleSidebarSearchExternalEvent(
  phase: "pointerdown" | "click",
  event: Event,
): void {
  if (!sidebarSearchOpen && !sidebarSearchQuery) return
  const target = event.target as HTMLElement | null
  if (!target) return
  if (phase === "click" && suppressNextSidebarSearchClickClose) {
    suppressNextSidebarSearchClickClose = false
    return
  }
  if (target.closest("#sb-search-wrap, #sb-search-toggle")) return
  // Pada klik baris/aksi sidebar, tunda penutupan ke setelah handler click
  // selesai agar (1) DOM hasil pencarian tidak berubah sebelum event mendarat
  // dan (2) tombol yang memanggil stopPropagation() tetap menutup search.
  if (target.closest(SIDEBAR_DEFER_CLOSE_SELECTOR)) {
    if (phase === "click") {
      setTimeout(() => {
        if (!sidebarSearchOpen && !sidebarSearchQuery) return
        // Jangan tutup bila fokus baru saja pindah kembali ke input pencarian
        // atau sedang berada di editor rename inline.
        if (
          document.activeElement === elSidebarSearch ||
          document.activeElement?.classList.contains("sb-sess-rename-input")
        ) {
          return
        }
        closeSidebarSearch(true)
      }, 0)
    }
    return
  }
  closeSidebarSearch(true)
}

document.addEventListener("pointerdown", (e) => handleSidebarSearchExternalEvent("pointerdown", e), true)
document.addEventListener("click", (e) => handleSidebarSearchExternalEvent("click", e), true)
window.addEventListener(
  "pointerup",
  () => {
    if (!suppressNextSidebarSearchClickClose) return
    setTimeout(() => {
      suppressNextSidebarSearchClickClose = false
    }, 0)
  },
  true,
)
window.addEventListener(
  "pointercancel",
  () => {
    suppressNextSidebarSearchClickClose = false
  },
  true,
)

elSidebarSearchToggle.onpointerdown = (e) => {
  if (e.button !== 0 || sidebarSearchOpen) return
  // Cegah tombol yang langsung diberi aria-hidden menerima fokus sebelum rAF.
  e.preventDefault()
  suppressNextSidebarSearchClickClose = true
  openSidebarSearch()
}
elSidebarSearchToggle.onclick = (e) => {
  e.stopPropagation()
  if (!sidebarSearchOpen) openSidebarSearch()
}
elSidebarSearch.oninput = () => {
  sidebarSearchQuery = elSidebarSearch.value
  sidebarSearchOpen = true
  syncSidebarSearchUi()
  renderSidebarSessionsList()
}
elSidebarSearch.onkeydown = (e) => {
  if (e.isComposing || e.keyCode === 229) return
  if (e.key === "Escape") {
    e.preventDefault()
    e.stopPropagation()
    closeSidebarSearch(true)
    elSidebarSearchToggle.focus()
  }
}
function handleSidebarClick(e: Event): void {
  const tgt = e.target as HTMLElement
  // Klik ikon pin = unpin langsung (dan tidak membuka sesi).
  const unpinBtn = tgt.closest<HTMLElement>("[data-sb-unpin-sid]")
  if (unpinBtn?.dataset.sbUnpinSid) {
    e.preventDefault()
    e.stopPropagation()
    void runSessionManageAction(unpinBtn.dataset.sbUnpinSid, "unpin", unpinBtn.dataset.sbCwd)
    return
  }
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
    if (sessions) setProjectSessionsCollapsed(sessions, collapsed, true)
    projectBtn.setAttribute("aria-expanded", String(!collapsed))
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
  }}
elSidebarSessions.addEventListener("click", handleSidebarClick)
elSidebarLive.addEventListener("click", handleSidebarClick)

// ── Rename sesi dari sidebar ───────────────────────────────────────────────
// Double-click judul & F2 pada baris ter-fokus = editor inline. Klik tunggal
// tetap membuka sesi (perilaku lama), jadi tidak ada delay klik yang ditambah.
elSidebarSessions.addEventListener("dblclick", (e) => {
  const target = e.target as HTMLElement | null
  if (target?.closest(".sb-sess-rename-input")) return
  const openBtn = target?.closest<HTMLElement>(".sb-sess-open[data-sb-sid]")
  const sid = openBtn?.dataset.sbSid ?? ""
  if (!sid) return
  e.preventDefault()
  e.stopPropagation()
  beginInlineSessionRename(sid)
})

elSidebarSessions.addEventListener("keydown", (e) => {
  const input = (e.target as HTMLElement | null)?.closest<HTMLInputElement>(
    ".sb-sess-rename-input",
  )
  if (input) {
    const sid = input.dataset.renameSid ?? ""
    if (e.key === "Enter" && !e.isComposing) {
      e.preventDefault()
      e.stopPropagation()
      void commitInlineSessionRename(sid, input.value, input.dataset.renameCwd)
    } else if (e.key === "Escape") {
      e.preventDefault()
      e.stopPropagation()
      cancelInlineSessionRename()
    }
    return
  }
  if (e.key === "F2" || (e.shiftKey && e.key === "F2")) {
    const active = document.activeElement
    const sid =
      active instanceof HTMLElement
        ? (active.closest<HTMLElement>(".sb-sess-open[data-sb-sid]")?.dataset.sbSid ?? "")
        : ""
    if (!sid) return
    e.preventDefault()
    beginInlineSessionRename(sid)
  }
})

// Blur = simpan (bukan buang ketikan). Ditunda satu tick agar klik tombol lain di
// dalam baris tetap sempat berjalan dan tidak balapan dengan render ulang.
elSidebarSessions.addEventListener(
  "focusout",
  (e) => {
    const input = (e.target as HTMLElement | null)?.closest<HTMLInputElement>(
      ".sb-sess-rename-input",
    )
    if (!input) return
    const sid = input.dataset.renameSid ?? ""
    const value = input.value
    const cwd = input.dataset.renameCwd
    setTimeout(() => {
      if (renamingSid !== sid || !input.isConnected) return
      void commitInlineSessionRename(sid, value, cwd)
    }, 0)
  },
  true,
)

// ── Drag urutan folder proyek (klik-kiri tahan lalu geser) ─────────────────
// Urutan folder berasal dari `projectOrder` persisten: drag hanya menggeser
// indeks di array itu, tidak pernah mengubah urutan karena aktivitas sesi.
let projectDrag:
  | {
      key: string
      pointerId: number
      startX: number
      startY: number
      started: boolean
      dropIndex: number
      el: HTMLElement
    }
  | null = null
const PROJECT_DRAG_THRESHOLD_PX = 4
const PROJECT_DRAG_EDGE_PX = 28
/** Klik yang menyusul setelah drop diabaikan agar tidak ikut expand/collapse. */
let suppressProjectToggleClick = false

function projectGroupEls(): HTMLElement[] {
  return [...elSidebarSessions.querySelectorAll<HTMLElement>(".sb-group")]
}

let projectDropLineEl: HTMLElement | null = null

/** Garis sisip tunggal yang melayang halus (bukan class per-folder). */
function ensureProjectDropLine(): HTMLElement {
  if (projectDropLineEl?.isConnected) return projectDropLineEl
  const line = document.createElement("div")
  line.className = "sb-project-drop-line"
  line.setAttribute("aria-hidden", "true")
  elSidebarSessions.appendChild(line)
  projectDropLineEl = line
  return line
}

function moveProjectDropLine(anchor: HTMLElement | null, after: boolean): void {
  const line = ensureProjectDropLine()
  if (!anchor) {
    line.style.opacity = "0"
    return
  }
  const box = elSidebarSessions.getBoundingClientRect()
  const rect = anchor.getBoundingClientRect()
  const y = (after ? rect.bottom : rect.top) - box.top + elSidebarSessions.scrollTop
  const target = `translateY(${y}px)`
  // Tampil pertama kali: lompat ke posisi tanpa animasi transform, lalu fade in.
  if (!line.style.opacity || line.style.opacity === "0") {
    line.style.transition = "none"
    line.style.transform = target
    void line.offsetWidth
    line.style.transition = ""
  } else {
    line.style.transform = target
  }
  line.style.opacity = "0.5"
}

function hideProjectDropLine(): void {
  if (projectDropLineEl) projectDropLineEl.style.opacity = "0"
}

function finishProjectDrag(commit: boolean): void {
  const drag = projectDrag
  if (!drag) return
  projectDrag = null
  document.body.classList.remove("project-dragging", "project-row-press")
  drag.el.classList.remove("dragging")
  hideProjectDropLine()
  if (drag.started) {
    // Serap satu klik palsu setelah drop supaya folder tidak ikut ter-expand.
    suppressProjectToggleClick = true
    setTimeout(() => {
      suppressProjectToggleClick = false
    }, 0)
  }
  if (!commit || !drag.started) return
  const order = projectOrder ?? []
  const reduced = order.filter((k) => k !== drag.key)
  const anchors = projectGroupEls()
    .filter((el) => el !== drag.el)
    .map((el) => el.dataset.projectKey ?? "")
    .filter(Boolean)
  const anchorKey = drag.dropIndex < anchors.length ? anchors[drag.dropIndex] : ""
  let insertAt = reduced.length
  if (anchorKey) {
    const idx = reduced.indexOf(anchorKey)
    if (idx >= 0) insertAt = idx
  } else {
    const lastKey = anchors[anchors.length - 1] ?? ""
    const idx = lastKey ? reduced.indexOf(lastKey) : -1
    insertAt = idx >= 0 ? idx + 1 : reduced.length
  }
  const next = [...reduced.slice(0, insertAt), drag.key, ...reduced.slice(insertAt)]
  if (next.join("|") === order.join("|")) return
  projectOrder = next
  saveProjectOrder()
  settlingProjectKeys.add(drag.key)
  renderSidebarSessionsList()
}

// Satu klik palsu setelah drag harus diabaikan agar drop tidak ikut expand.
elSidebarSessions.addEventListener(
  "click",
  (e) => {
    if (!suppressProjectToggleClick) return
    suppressProjectToggleClick = false
    e.preventDefault()
    e.stopPropagation()
  },
  true,
)

elSidebarSessions.addEventListener("pointerdown", (e) => {
  if (e.button !== 0 || sidebarSearchQuery.trim()) return
  const target = e.target as HTMLElement | null
  // Tombol "+" sesi baru bukan area drag.
  if (target?.closest("[data-project-add]")) return
  const head = target?.closest<HTMLElement>(".sb-project-head")
  const el = head?.closest<HTMLElement>(".sb-group")
  const key = el?.dataset.projectKey
  if (!head || !el || !key) return
  const fromIndex = (projectOrder ?? []).indexOf(key)
  projectDrag = {
    key,
    pointerId: e.pointerId,
    startX: e.clientX,
    startY: e.clientY,
    started: false,
    dropIndex: fromIndex >= 0 ? fromIndex : 0,
    el,
  }
  // Menandai baris sedang ditekan: kursor grabbing + teks tidak tersorot.
  document.body.classList.add("project-row-press")
})

window.addEventListener("pointermove", (e) => {
  const drag = projectDrag
  if (!drag || e.pointerId !== drag.pointerId) return
  if (!drag.started) {
    const dist = Math.max(Math.abs(e.clientX - drag.startX), Math.abs(e.clientY - drag.startY))
    if (dist < PROJECT_DRAG_THRESHOLD_PX) return
    drag.started = true
    drag.el.classList.add("dragging")
    document.body.classList.add("project-dragging")
  }
  const others = projectGroupEls().filter((el) => el !== drag.el)
  let idx = others.length
  for (let i = 0; i < others.length; i++) {
    const rect = others[i]!.getBoundingClientRect()
    if (e.clientY < rect.top + rect.height / 2) {
      idx = i
      break
    }
  }
  drag.dropIndex = idx
  if (idx < others.length) moveProjectDropLine(others[idx]!, false)
  else moveProjectDropLine(others[others.length - 1] ?? null, true)
  // Auto-scroll ringan saat pointer mendekati tepi atas/bawah daftar.
  const box = elSidebarSessions.getBoundingClientRect()
  if (e.clientY < box.top + PROJECT_DRAG_EDGE_PX) elSidebarSessions.scrollTop -= 8
  else if (e.clientY > box.bottom - PROJECT_DRAG_EDGE_PX) elSidebarSessions.scrollTop += 8
})

window.addEventListener("pointerup", (e) => {
  if (!projectDrag || e.pointerId !== projectDrag.pointerId) return
  finishProjectDrag(true)
})

window.addEventListener("pointercancel", () => finishProjectDrag(false))

document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape" || !projectDrag) return
  finishProjectDrag(false)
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
  // Lompatan Home/End yang sangat jauh pakai auto agar tidak "terbang" lama;
  // jarak dekat tetap smooth. PageUp/Down (0.75 layar) tetap halus.
  const maxSmoothDistance = elTranscript.clientHeight * 2.5
  const smooth = !prefersReducedMotion() && Math.abs(top - elTranscript.scrollTop) <= maxSmoothDistance
  elTranscript.scrollTo({ top, behavior: smooth ? "smooth" : "auto" })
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
    if (e.deltaY < 0) {
      pinBottomUntilUserScroll = false
      // Batalkan janji snap yang sudah dijadwalkan agar tidak ikut menarik kembali.
      pendingLiveScroll = false
      userScrollTakeoverAt = Date.now()
    }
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
// Capture gestur (drag scrollbar / seleksi teks) di dalam panel expand supaya
// re-render live tidak menghancurkan node di tengah gestur pengguna.
elTranscript.addEventListener(
  "pointerdown",
  (e) => {
    if ((e.target as HTMLElement).closest("[data-expand-scroll]")) {
      panelGestureActive = true
      panelGestureStartedAt = Date.now()
    }
  },
  true,
)
window.addEventListener("pointerup", () => {
  if (!panelGestureActive) return
  panelGestureActive = false
  if (deferredPanelRender) {
    deferredPanelRender = false
    renderTranscript(isNearBottom())
  }
})
window.addEventListener("pointercancel", () => {
  panelGestureActive = false
})
elTranscript.addEventListener(
  "scroll",
  () => {
    if (Date.now() - lastProgrammaticScrollAt > 80) {
      if (isNearBottom()) {
        // Pengguna kembali ke bottom: follow live pulih seketika.
        userScrollTakeoverAt = 0
      } else {
        pinBottomUntilUserScroll = false
        userScrollTakeoverAt = Date.now()
      }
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
    closeSettingsModal()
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

function expandComposerPasteHit(hit: PasteTokenHit, placement: "after" | "before"): void {
  const res = expandPasteHit(elComposer.value, hit, placement)
  elComposer.value = res.value
  elComposer.setSelectionRange(res.caret, res.caret)
  draftUndoStack.push(elComposer.value)
  if (draftUndoStack.length > 50) draftUndoStack.shift()
  const lineCount = hit.block.raw.split(/\r?\n/).length
  showToast(
    tr(
      `Teks paste (${lineCount} baris) diekspansi untuk diedit`,
      `Pasted text (${lineCount} line${lineCount === 1 ? "" : "s"}) expanded for editing`,
    ),
    2_000,
  )
  autoResizeComposer()
  updateDropdown()
  renderSendStopBtn()
  elComposer.scrollTop = placement === "before" ? 0 : elComposer.scrollHeight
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
  // IME (Jepang/Cina/Korea) memakai Enter/Tab untuk mengonfirmasi komposisi;
  // jangan menafsirkannya sebagai kirim/terapkan saran.
  const composing = e.isComposing || e.keyCode === 229
  // Token paste tidak boleh terpotong sebagian oleh Backspace/Delete: ekspansi
  // menjadi teks asli yang bisa diedit (Backspace di ujung/dalam token, Delete di
  // awal/dalam token, atau seleksi yang menyentuh token).
  if (!composing && pasteBlocks.length > 0 && (e.key === "Backspace" || e.key === "Delete")) {
    const selStart = elComposer.selectionStart ?? 0
    const selEnd = elComposer.selectionEnd ?? selStart
    const key = e.key === "Backspace" ? "backspace" : "delete"
    const hit =
      selStart === selEnd
        ? findPasteHitAtCaret(elComposer.value, selStart, key, pasteBlocks)
        : findPasteHitForSelection(elComposer.value, selStart, selEnd, pasteBlocks)
    if (hit) {
      e.preventDefault()
      expandComposerPasteHit(hit, selStart === selEnd && key === "delete" ? "before" : "after")
      return
    }
  }
  if (ddItems.length > 0) {
    if (e.key === "ArrowDown") {
      e.preventDefault()
      e.stopPropagation()
      ddIndex = (ddIndex + 1) % ddItems.length
      updateDropdown()
      return
    }
    if (e.key === "ArrowUp") {
      e.preventDefault()
      e.stopPropagation()
      ddIndex = (ddIndex - 1 + ddItems.length) % ddItems.length
      updateDropdown()
      return
    }
    if ((e.key === "Tab" && !composing) || (e.key === "Enter" && !e.shiftKey && !composing)) {
      e.preventDefault()
      e.stopPropagation()
      applyDropdownItem(ddIndex)
      return
    }
    if (e.key === "Escape") {
      e.preventDefault()
      // Esc untuk menutup dropdown tidak boleh ikut menghentikan run (H3).
      e.stopPropagation()
      ddItems = []
      elComposer.setAttribute("aria-expanded", "false")
      elComposer.removeAttribute("aria-activedescendant")
      setSmoothVisible(elDropdown, false, getMotionTokens().instantMs, () => {
        elDropdown.innerHTML = ""
        updateScrollBottomBtn()
      })
      return
    }
  }

  if (e.key === "Enter" && !e.shiftKey && !e.ctrlKey && !e.metaKey && !composing) {
    e.preventDefault()
    e.stopPropagation()
    void submitComposer()
    return
  }
  if (e.ctrlKey && e.key.toLowerCase() === "j") {
    e.preventDefault()
    e.stopPropagation()
    const pos = elComposer.selectionStart ?? elComposer.value.length
    elComposer.setRangeText("\n", pos, pos, "end")
    autoResizeComposer()
    return
  }
  if (e.key === "Tab" && e.shiftKey) {
    e.preventDefault()
    e.stopPropagation()
    void togglePermissionMode()
    return
  }
  if (e.key === "Tab" && !e.shiftKey) {
    // Tab memutar WorkMode walau draft terisi (permintaan pemilik 2026-12-14);
    // tetap cegah fokus keluar textarea. Shift+Tab tetap untuk akses alat.
    // Ctrl/Meta/Alt dibiarkan untuk shortcut browser/OS; saat IME composing
    // fokus ditahan tetapi mode tidak diputar.
    if (e.ctrlKey || e.metaKey || e.altKey) return
    e.preventDefault()
    e.stopPropagation()
    if (!e.isComposing) void toggleWorkMode()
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
    e.stopPropagation()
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
    e.stopPropagation()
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
    e.stopPropagation()
    activeModal = { kind: "histSearch", query: "", idx: 0 }
    renderModal()
    return
  }
  if (e.ctrlKey && e.key.toLowerCase() === "z" && !e.shiftKey) {
    if (draftUndoStack.length > 1) {
      e.preventDefault()
      e.stopPropagation()
      draftUndoStack.pop()
      elComposer.value = draftUndoStack[draftUndoStack.length - 1] ?? ""
      autoResizeComposer()
    }
    return
  }
  if (e.key === "PageUp") {
    e.preventDefault()
    e.stopPropagation()
    scrollTranscriptBy(-elTranscript.clientHeight * 0.75)
    return
  }
  if (e.key === "PageDown") {
    e.preventDefault()
    e.stopPropagation()
    scrollTranscriptBy(elTranscript.clientHeight * 0.75)
    return
  }
  if (e.ctrlKey && e.key.toLowerCase() === "a" && elComposer.value === "" && !activeModal) {
    if (state.turns.length > 0) {
      e.preventDefault()
      e.stopPropagation()
      const sel = window.getSelection()
      sel?.removeAllRanges()
      sel?.selectAllChildren(elTranscript)
    }
    return
  }
  if ((e.key === "Home" || e.key === "End") && elComposer.value === "") {
    e.preventDefault()
    e.stopPropagation()
    if (e.key === "Home") {
      pinBottomUntilUserScroll = false
      scrollTranscriptTo(0)
    } else {
      scrollTranscriptTo(elTranscript.scrollHeight)
    }
  }
})

/** Fokus pengguna ada di kontrol teks di luar dialog runtime/konfirmasi? */
function isTypingTarget(): boolean {
  const el = document.activeElement as HTMLElement | null
  if (!el) return false
  return shouldIgnoreRuntimeHotkey({
    tag: el.tagName,
    isContentEditable: el.isContentEditable === true,
    insideRuntimeDialog: elRuntimeBackdrop.contains(el),
  })
}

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

  // InlineConfirm menangani Esc/Enter sendiri di fase capture; selama aktif,
  // hotkey global tidak boleh memicu keputusan/shortcut lain.
  if (activeInlineConfirmCancel) return

  if (state.pendingApprovals.length > 0) {
    const a = state.pendingApprovals[0]!
    if (runtimeDecisionBusy) return
    // Ketikan di composer/rename/Settings bukan keputusan izin.
    if (isTypingTarget()) return
    if (e.key === "Enter") {
      // Fokus awal ada di Deny. Enter mengaktifkan tombol yang fokus (native);
      // tanpa fokus tombol, fallback-nya TOLAK (fail-closed), bukan izinkan.
      const active = document.activeElement
      if (active instanceof HTMLButtonElement && elRuntimeBackdrop.contains(active)) return
      e.preventDefault()
      void sendApprovalDecision(a, "deny")
    } else if (e.key === "Escape") {
      e.preventDefault()
      void sendApprovalDecision(a, "deny")
    } else if (e.shiftKey && e.key.toLowerCase() === "a" && a.canAlways) {
      e.preventDefault()
      void sendApprovalDecision(a, "always")
    } else if (
      !e.shiftKey &&
      !e.ctrlKey &&
      !e.metaKey &&
      ["a", "y"].includes(e.key.toLowerCase())
    ) {
      // A/Y = izinkan sekali, Shift+A = selalu, N/Esc = tolak.
      e.preventDefault()
      void sendApprovalDecision(a, "accept")
    } else if (e.key.toLowerCase() === "n" && !e.shiftKey && !e.ctrlKey && !e.metaKey) {
      e.preventDefault()
      void sendApprovalDecision(a, "deny")
    }
    return
  }

  if (state.pendingAsks.length > 0) {
    if (runtimeDecisionBusy) return
    if (isTypingTarget()) return
    const ask = state.pendingAsks[0]!
    if (e.key === "Escape") {
      e.preventDefault()
      void sendAskAnswer(ask, null)
      return
    }
    if (ask.options && ask.options.length > 0 && e.key >= "1" && e.key <= "9") {
      const askInput = document.getElementById("ask-input") as HTMLInputElement | null
      const focusOnAskInput = askInput !== null && document.activeElement === askInput
      const canQuickPick = isAskQuickPickKey({ key: e.key, altKey: e.altKey, focusOnAskInput })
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
      closeSettingsModal()
    } else {
      void openSettings(preferredSettingsTab())
    }
    return
  }
  if (activeModal?.kind === "settings") {
    if (e.key === "Tab") {
      // Focus trap sederhana agar fokus keyboard tetap di dalam dialog modal.
      const modal = elModalBackdrop.querySelector<HTMLElement>(".settings-modal")
      if (modal) {
        const focusables = [
          ...modal.querySelectorAll<HTMLElement>(
            'button:not([disabled]):not([tabindex="-1"]), input:not([disabled]):not([tabindex="-1"]), select:not([disabled]):not([tabindex="-1"]), [tabindex]:not([tabindex="-1"]):not([disabled])',
          ),
        ].filter((el) => el.offsetParent !== null && !el.closest("[hidden], [inert], [aria-hidden='true']"))
        if (focusables.length > 0) {
          const first = focusables[0]!
          const last = focusables[focusables.length - 1]!
          const active = document.activeElement as HTMLElement | null
          if (!active || !modal.contains(active)) {
            e.preventDefault()
            ;(e.shiftKey ? last : first).focus()
            return
          }
          if (e.shiftKey && active === first) {
            e.preventDefault()
            last.focus()
            return
          }
          if (!e.shiftKey && active === last) {
            e.preventDefault()
            first.focus()
            return
          }
        }
      }
    }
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
  if (e.key === "Escape") {
    if (!elContextMenu.classList.contains("hidden") && !elContextMenu.classList.contains("closing")) {
      e.preventDefault()
      closeContextMenu()
      return
    }
    if (activeModal) {
      e.preventDefault()
      closeSettingsModal()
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
const appMain = document.querySelector<HTMLElement>(".app-main")
const appDropOverlay = $("app-drop-overlay")
function dragHasFiles(e: DragEvent): boolean {
  return Array.from(e.dataTransfer?.types ?? []).includes("Files")
}

interface DroppedFsEntry {
  isFile: boolean
  isDirectory: boolean
  name: string
  file?: (ok: (file: File) => void, fail?: (error: unknown) => void) => void
  createReader?: () => {
    readEntries: (ok: (entries: DroppedFsEntry[]) => void, fail?: (error: unknown) => void) => void
  }
}

function readEntryFile(entry: DroppedFsEntry): Promise<File> {
  return new Promise((resolve, reject) => {
    if (!entry.file) return reject(new Error("File entry unavailable"))
    entry.file(resolve, reject)
  })
}

function readAllDirectoryEntries(dir: DroppedFsEntry): Promise<DroppedFsEntry[]> {
  return new Promise((resolve, reject) => {
    if (!dir.createReader) return resolve([])
    const reader = dir.createReader()
    const out: DroppedFsEntry[] = []
    const next = () => {
      reader.readEntries((batch) => {
        if (batch.length === 0) {
          resolve(out)
          return
        }
        out.push(...batch)
        next()
      }, reject)
    }
    next()
  })
}

async function collectDroppedFolder(
  entry: DroppedFsEntry,
  prefix = "",
): Promise<Array<{ relativePath: string; file: File }>> {
  const out: Array<{ relativePath: string; file: File }> = []
  let totalBytes = 0
  const walk = async (node: DroppedFsEntry, rel: string, depth: number): Promise<void> => {
    if (depth > MAX_ATTACHMENT_FOLDER_DEPTH) {
      throw new Error(tr("Folder terlalu dalam", "Folder is nested too deeply"))
    }
    if (node.isFile) {
      if (out.length >= MAX_ATTACHMENT_FOLDER_FILES) {
        throw new Error(
          tr(
            `Maksimal ${MAX_ATTACHMENT_FOLDER_FILES} berkas per folder`,
            `At most ${MAX_ATTACHMENT_FOLDER_FILES} files per folder`,
          ),
        )
      }
      const file = await readEntryFile(node)
      totalBytes += file.size
      if (totalBytes > MAX_ATTACHMENT_TOTAL_BYTES) {
        throw new Error(tr("Ukuran folder maksimal 30 MiB", "Folder size limit is 30 MiB"))
      }
      out.push({ relativePath: rel || file.name, file })
      return
    }
    if (!node.isDirectory) return
    const children = await readAllDirectoryEntries(node)
    for (const child of children) {
      await walk(child, rel ? `${rel}/${child.name}` : child.name, depth + 1)
    }
  }
  if (entry.isDirectory) {
    const children = await readAllDirectoryEntries(entry)
    for (const child of children) {
      await walk(child, child.name, 1)
    }
  } else if (entry.isFile) {
    const file = await readEntryFile(entry)
    if (file.size > MAX_ATTACHMENT_TOTAL_BYTES) {
      throw new Error(tr("Ukuran folder maksimal 30 MiB", "Folder size limit is 30 MiB"))
    }
    out.push({ relativePath: prefix ? `${prefix}/${entry.name}` : file.name, file })
  }
  return out
}

function setDropActive(active: boolean): void {
  appMain?.classList.toggle("drag-over", active)
  if (active) {
    appDropOverlay.textContent = tr(
      "Lepaskan file atau folder untuk melampirkan",
      "Drop files or folders to attach",
    )
  }
}

const FOLDER_UPLOAD_CHUNK_BYTES = 1024 * 1024
let activeFolderUpload: { uploadId: string; sid: string; cancelled: boolean } | null = null

async function uploadDroppedFolder(
  sid: string,
  folder: { name: string; files: Array<{ relativePath: string; file: File }> },
): Promise<void> {
  const totalBytes = folder.files.reduce((sum, item) => sum + item.file.size, 0)
  // Batalkan upload sebelumnya bila pengguna menjatuhkan folder baru sebelum selesai
  // agar entri #folderUploads di main process tidak menggantung sampai TTL.
  if (activeFolderUpload) {
    activeFolderUpload.cancelled = true
    const prev = activeFolderUpload
    activeFolderUpload = null
    await rpc.request.cancelDroppedFolder({ sid: prev.sid, uploadId: prev.uploadId }).catch(() => {})
  }
  const begin = await rpc.request.beginDroppedFolder({
    sid,
    name: folder.name,
    fileCount: folder.files.length,
    totalBytes,
  })
  if (begin.error || !begin.uploadId) {
    toastError(begin.error ?? tr("Gagal memulai upload folder", "Failed to start folder upload"))
    return
  }
  const uploadId = begin.uploadId
  const active = { uploadId, sid, cancelled: false }
  activeFolderUpload = active
  const sessionSwitched = (): boolean => (state.live?.sid ?? null) !== sid
  let processed = 0
  let lastProgressPct = -1
  let lastProgressToastAt = 0
  let ok = true
  try {
    for (const item of folder.files) {
      if (active.cancelled || sessionSwitched()) {
        ok = false
        break
      }
      const file = item.file
      let offset = 0
      if (file.size === 0) {
        const res = await rpc.request.appendDroppedFolderChunk({
          sid,
          uploadId,
          relativePath: item.relativePath,
          offset: 0,
          base64: "",
        })
        if (!res.ok) {
          if (!sessionSwitched() && !active.cancelled) {
            toastError(res.error ?? tr("Gagal mengunggah folder", "Failed to upload folder"))
          }
          ok = false
          break
        }
      }
      while (offset < file.size) {
        if (active.cancelled || sessionSwitched()) {
          ok = false
          break
        }
        const end = Math.min(file.size, offset + FOLDER_UPLOAD_CHUNK_BYTES)
        const buffer = await file.slice(offset, end).arrayBuffer()
        if (active.cancelled || sessionSwitched()) {
          ok = false
          break
        }
        const res = await rpc.request.appendDroppedFolderChunk({
          sid,
          uploadId,
          relativePath: item.relativePath,
          offset,
          base64: arrayBufferToBase64(buffer),
        })
        if (!res.ok) {
          if (!sessionSwitched() && !active.cancelled) {
            toastError(res.error ?? tr("Gagal mengunggah folder", "Failed to upload folder"))
          }
          ok = false
          break
        }
        offset = end
        processed += buffer.byteLength
        const pct = totalBytes > 0 ? Math.min(99, Math.round((processed / totalBytes) * 100)) : 0
        const now = Date.now()
        if (pct !== lastProgressPct && now - lastProgressToastAt >= 150) {
          lastProgressPct = pct
          lastProgressToastAt = now
          showToast(
            tr(`Mengunggah ${folder.name}... ${pct}%`, `Uploading ${folder.name}... ${pct}%`),
            2_000,
          )
        }
      }
      if (!ok) break
    }
    if (!ok) {
      await rpc.request.cancelDroppedFolder({ sid, uploadId }).catch(() => {})
      if (active.cancelled) {
        showToast(tr("Upload folder dibatalkan", "Folder upload cancelled"), 1_500)
      }
      return
    }
    showToast(tr(`Menyiapkan folder ${folder.name}...`, `Preparing folder ${folder.name}...`), 2_000)
    const res = await rpc.request.finishDroppedFolder({ sid, uploadId })
    if (res.error || res.selections.length === 0) {
      toastError(res.error ?? tr("Gagal menyelesaikan upload folder", "Failed to finish folder upload"))
      return
    }
    appendAttachmentSelections(res.selections, sid)
  } catch (err) {
    await rpc.request.cancelDroppedFolder({ sid, uploadId }).catch(() => {})
    throw err
  } finally {
    if (activeFolderUpload === active) activeFolderUpload = null
  }
}

window.addEventListener(
  "keydown",
  (e) => {
    if (e.key !== "Escape" || !activeFolderUpload) return
    activeFolderUpload.cancelled = true
    showToast(tr("Membatalkan upload folder...", "Cancelling folder upload..."), 1_500)
    e.preventDefault()
    e.stopPropagation()
  },
  true,
)

async function handleDroppedItems(items: DataTransferItem[], fallbackFiles: File[]): Promise<void> {
  const sid = state.live?.sid
  if (!sid) {
    showToast(tr("Sesi workspace belum siap", "Workspace session is not ready yet"))
    return
  }
  const entries = items
    .map((item) => {
      const withEntry = item as DataTransferItem & { webkitGetAsEntry?: () => DroppedFsEntry | null }
      try {
        return (withEntry.webkitGetAsEntry?.() as DroppedFsEntry | null | undefined) ?? null
      } catch {
        return null
      }
    })
    .filter((entry): entry is DroppedFsEntry => Boolean(entry))

  const plainFiles: File[] = []
  const folders: Array<{ name: string; files: Array<{ relativePath: string; file: File }> }> = []
  if (entries.length > 0) {
    for (const entry of entries) {
      if (entry.isDirectory) {
        const files = await collectDroppedFolder(entry)
        folders.push({ name: entry.name, files })
      } else if (entry.isFile) {
        plainFiles.push(await readEntryFile(entry))
      }
    }
  } else {
    plainFiles.push(...fallbackFiles)
  }
  if (plainFiles.length === 0 && folders.length === 0) return
  showToast(tr("Menyiapkan lampiran...", "Preparing attachments..."), 2_000)

  // Folder dihitung sebagai SATU lampiran (ukuran total isinya), sama seperti host.
  const droppedEntries = [
    ...plainFiles.map((file) => ({ sizeBytes: file.size, kind: "file" as const, mode: "inline" as const })),
    ...folders.map((folder) => ({
      sizeBytes: folder.files.reduce((sum, item) => sum + item.file.size, 0),
      kind: "folder" as const,
      mode: "inline" as const,
    })),
  ]
  const quotaError = validateAttachmentEntries([
    ...attachedFiles.map((file) => ({
      sizeBytes: file.sizeBytes,
      kind: file.kind === "folder" ? ("folder" as const) : ("file" as const),
      mode: file.mode === "linked" ? ("linked" as const) : ("inline" as const),
    })),
    ...droppedEntries,
  ])
  if (quotaError) {
    toastError(quotaError)
    return
  }
  try {
    if (plainFiles.length > 0) {
      const payload = []
      for (const file of plainFiles) {
        payload.push({
          name: file.name,
          sizeBytes: file.size,
          base64: arrayBufferToBase64(await file.arrayBuffer()),
        })
      }
      const res = await rpc.request.stageDroppedFiles({ sid, files: payload })
      if (res.error) toastError(res.error)
      else appendAttachmentSelections(res.selections, sid)
    }
    for (const folder of folders) {
      await uploadDroppedFolder(sid, folder)
    }
  } catch (err) {
    toastError(err, tr("Gagal membaca lampiran yang dijatuhkan", "Failed to read dropped attachments"))
  }
}

function wireDropZone(zone: HTMLElement): void {
  zone.addEventListener("dragenter", (e: DragEvent) => {
    if (!dragHasFiles(e)) return
    e.preventDefault()
    if (e.dataTransfer) e.dataTransfer.dropEffect = "copy"
    setDropActive(true)
  })
  zone.addEventListener("dragover", (e: DragEvent) => {
    if (!dragHasFiles(e)) return
    e.preventDefault()
    if (e.dataTransfer) e.dataTransfer.dropEffect = "copy"
    setDropActive(true)
  })
  zone.addEventListener("dragleave", (e: DragEvent) => {
    if (!dragHasFiles(e)) return
    const related = e.relatedTarget
    if (related instanceof Node && zone.contains(related)) return
    setDropActive(false)
  })
  zone.addEventListener("drop", (e: DragEvent) => {
    if (!dragHasFiles(e)) return
    e.preventDefault()
    e.stopPropagation()
    setDropActive(false)
    // Snapshot item/FileList sinkron sebelum handler async.
    const items = Array.from(e.dataTransfer?.items ?? [])
    const files = Array.from(e.dataTransfer?.files ?? [])
    void handleDroppedItems(items, files).catch((err) => {
      toastError(err, tr("Gagal membaca lampiran yang dijatuhkan", "Failed to read dropped attachments"))
    })
  })
}
wireDropZone(appMain ?? composerBox)

// Cegah WebView menavigasi keluar ketika berkas dijatuhkan di luar composer.
window.addEventListener("dragover", (e) => e.preventDefault())
window.addEventListener("drop", (e) => {
  setDropActive(false)
  e.preventDefault()
})

interface DesktopContextMenuItem {
  id: string
  label: string
  icon: string
  danger?: boolean
  disabled?: boolean
  separatorBefore?: boolean
  /** Bila ada, aksi minta konfirmasi inline di baris menu (menu tetap terbuka). */
  confirm?: { question: string; confirmLabel: string }
  action: () => void | Promise<void>
}

let contextMenuActions: Array<() => void | Promise<void>> = []
/** Konfirmasi inline per item menu; dijalankan sebelum menu ditutup. */
let contextMenuConfirms: Array<{ question: string; confirmLabel: string } | undefined> = []
/** Elemen pemicu menu — fokus dipulihkan ke sini saat menu ditutup. */
let contextMenuTrigger: HTMLElement | null = null
/** Modalitas input terakhir: menu yang dibuka lewat keyboard langsung fokus ke item. */
let lastInputWasKeyboard = false
window.addEventListener("keydown", (e) => {
  if (!e.metaKey && !e.ctrlKey && !e.altKey) lastInputWasKeyboard = true
}, true)
window.addEventListener("pointerdown", () => { lastInputWasKeyboard = false }, true)

function closeContextMenu(): void {
  if (elContextMenu.classList.contains("hidden") || elContextMenu.classList.contains("closing")) {
    return
  }
  contextMenuActions = []
  contextMenuConfirms = []
  const trigger = contextMenuTrigger
  contextMenuTrigger = null
  const focusInside = elContextMenu.contains(document.activeElement)
  setSmoothVisible(elContextMenu, false, getMotionTokens().instantMs, () => {
    elContextMenu.innerHTML = ""
    elContextMenu.style.width = ""
    // Fokus yang berada di menu tidak boleh jatuh ke body: kembalikan ke pemicu.
    if (trigger && trigger.isConnected && focusInside) {
      try {
        trigger.focus()
      } catch {}
    }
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
          id: "rename-session",
          label: isEn ? "Rename session" : "Ganti nama sesi",
          icon: "pencil",
          disabled: busy,
          // Inline di baris (tanpa dialog): baris arsip memakai editor yang sama
          // karena section arsip ikut menahan rebuild selama mengetik.
          action: () => beginInlineSessionRename(sid),
        },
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
           confirm: {
             question: isEn
               ? "Delete this session?"
               : "Hapus sesi ini?",
             confirmLabel: isEn ? "Delete" : "Hapus",
           },
           action: () => runSessionManageAction(sid, "delete", sbCwd),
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

function openContextMenu(
  clientX: number,
  clientY: number,
  items: DesktopContextMenuItem[],
  opts?: { trigger?: HTMLElement | null; focusMenu?: boolean },
): void {
  if (items.length === 0) {
    closeContextMenu()
    return
  }
  contextMenuTrigger = opts?.trigger ?? null
  contextMenuActions = items.map((item) => item.action)
  contextMenuConfirms = items.map((item) => item.confirm)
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
  setSmoothVisible(elContextMenu, true, getMotionTokens().instantMs)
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
  // Via keyboard (contextmenu key / Shift+F10): fokus langsung ke item pertama,
  // supaya menu dapat dinavigasi tanpa mouse. Klik kanan mouse tetap tidak
  // mencuri fokus agar seleksi teks di transkrip/input tidak hilang.
  if (opts?.focusMenu) {
    elContextMenu.querySelector<HTMLButtonElement>(".ctx-menu-item:not(:disabled)")?.focus()
  }
}

/** Morph tinggi menu konteks ke tinggi konten barunya tanpa mengubah lebarnya. */
function animateContextMenuMorph(fromHeight: number, onDone?: () => void): void {
  const toHeight = elContextMenu.getBoundingClientRect().height
  if (prefersReducedMotion() || typeof elContextMenu.animate !== "function" || Math.abs(toHeight - fromHeight) < 0.5) {
    onDone?.()
    return
  }
  elContextMenu.classList.add("is-morphing")
  const anim = playLayoutAnimation(
    elContextMenu,
    [{ height: `${fromHeight}px` }, { height: `${toHeight}px` }],
    { duration: getMotionTokens().smoothMs, easing: getMotionTokens().easeMorph },
  )
  if (!anim) {
    elContextMenu.classList.remove("is-morphing")
    onDone?.()
    return
  }
  let settled = false
  const finish = (): void => {
    if (settled) return
    settled = true
    if (activeLayoutAnimations.get(elContextMenu) === undefined) {
      elContextMenu.classList.remove("is-morphing")
    }
    onDone?.()
  }
  anim.finished.then(finish).catch(finish)
}

// Intercept klik kanan di seluruh WebView agar menu browser bawaan tidak muncul seperti situs web.
document.addEventListener("contextmenu", (e) => {
  e.preventDefault()
  const target = e.target instanceof HTMLElement ? e.target : null
  const items = buildContextMenuItems(target)
  openContextMenu(e.clientX, e.clientY, items, {
    trigger: target,
    focusMenu: lastInputWasKeyboard,
  })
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
  if (!action) return
  const confirmOpts = contextMenuConfirms[idx]
  if (confirmOpts) {
    // Menu tetap terbuka: konfirmasi menggantikan baris item ini (inline).
    // Lebar menu dikunci supaya teks singkat tidak melebarkan jendela; menu
    // hanya memanjang ke bawah dengan morph lembut mengikuti tinggi baru.
    const beforeRect = elContextMenu.getBoundingClientRect()
    elContextMenu.style.width = `${beforeRect.width}px`
    void inlineConfirm(btn, { ...confirmOpts, danger: btn.classList.contains("danger") }).then((ok) => {
      if (elContextMenu.classList.contains("hidden") || elContextMenu.classList.contains("closing")) {
        elContextMenu.style.width = ""
        return
      }
      if (ok) {
        elContextMenu.style.width = ""
        closeContextMenu()
        void action()
        return
      }
      const confirmRect = elContextMenu.getBoundingClientRect()
      animateContextMenuMorph(confirmRect.height, () => {
        elContextMenu.style.width = ""
      })
    })
    const afterRect = elContextMenu.getBoundingClientRect()
    if (afterRect.height > beforeRect.height) {
      const maxTop = window.innerHeight - afterRect.height - 6
      const curTop = Number.parseFloat(elContextMenu.style.top) || afterRect.top
      if (curTop > maxTop) elContextMenu.style.top = `${Math.max(6, maxTop)}px`
      animateContextMenuMorph(beforeRect.height)
    }
    return
  }
  closeContextMenu()
  void action()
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
  } else if (e.key === "Escape") {
    e.preventDefault()
    e.stopPropagation()
    closeContextMenu()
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
window.addEventListener("blur", scheduleAttentionPush)

const triggerFocusSync = () => {
  scheduleAttentionPush()
  const now = Date.now()
  if (now - lastFocusSyncAt < 1_500) return
  lastFocusSyncAt = now
  void syncExternalSessionUpdates(true)
}
window.addEventListener("focus", triggerFocusSync)
// Jendela tersembunyi: hentikan semua animasi (kilau teks, dsb) supaya tidak
// terus memicu paint saat aplikasi di belakang. Tidak ada perubahan visual.
const syncDocHiddenClass = (): void => {
  document.body.classList.toggle("doc-hidden", document.visibilityState !== "visible")
}
function syncDocFocusClass(): void {
  const inactive =
    document.visibilityState === "visible" &&
    typeof document.hasFocus === "function" &&
    !document.hasFocus()
  document.body.classList.toggle("doc-inactive", inactive)
}
syncDocHiddenClass()
syncDocFocusClass()
window.addEventListener("focus", syncDocFocusClass)
window.addEventListener("blur", syncDocFocusClass)
document.addEventListener("visibilitychange", () => {
  syncDocHiddenClass()
  syncDocFocusClass()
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
  if (activeStatusNotice) syncToastLayer()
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

// Bersihkan glyph lama morph angka setelah animasi selesai: DOM tetap bersih,
// textContent tidak menggandakan digit, dan class is-morphing tidak menumpuk.
document.addEventListener("animationend", (event) => {
  const target = event.target
  if (!(target instanceof HTMLElement) || !target.classList.contains("num-morph-old")) return
  const morph = target.closest<HTMLElement>(".num-morph.is-morphing")
  if (!morph) return
  for (const old of morph.querySelectorAll<HTMLElement>(".num-morph-old")) old.remove()
  morph.classList.remove("is-morphing")
  morph.removeAttribute("data-morph-dir")
})

// ── Trace boot (opt-in, Fase E plan motion) ────────────────────────────────
// Aktifkan: localStorage.setItem("minicodeBootTrace", "1") lalu muat ulang.
// Nol biaya saat mati: satu pembacaan localStorage, hasilnya di-cache.
const BOOT_TRACE_FLAG = "minicodeBootTrace"
let bootTraceOn: boolean | null = null
const bootTraceMarks: Array<{ name: string; at: number }> = []

function bootTraceEnabled(): boolean {
  if (bootTraceOn === null) {
    try {
      bootTraceOn = window.localStorage.getItem(BOOT_TRACE_FLAG) === "1"
    } catch {
      bootTraceOn = false
    }
  }
  return bootTraceOn
}

function markBoot(name: string): void {
  if (!bootTraceEnabled()) return
  bootTraceMarks.push({ name, at: Math.round(performance.now()) })
}

function dumpBootTrace(): void {
  if (!bootTraceEnabled() || bootTraceMarks.length === 0) return
  console.table(
    bootTraceMarks.map((m, i) => ({
      mark: m.name,
      atMs: m.at,
      deltaMs: i === 0 ? 0 : m.at - bootTraceMarks[i - 1]!.at,
    })),
  )
}

let bootSplashDismissed = false
/** Splash baru tampil bila bootstrap melewati ambang ini — boot hangat tanpa splash. */
const BOOT_SPLASH_DELAY_MS = 150
/** Setelah tampil, entrance dijamin selesai (stagger 8ms x 20 + 220ms) sebelum fade. */
const BOOT_SPLASH_MIN_VISIBLE_MS = 380
const BOOT_WATCHDOG_MS = 10_000
let bootSplashRevealedAt = 0
let bootSplashRevealTimer: ReturnType<typeof setTimeout> | null = null
let bootWatchdogTimer: ReturnType<typeof setTimeout> | null = null

type BootSplashStatusKey = "preparing" | "connecting" | "still"
let bootSplashStatusKey: BootSplashStatusKey | null = null

function syncBootSplashCopy(): void {
  const isEn = state.lang === "en"
  if (bootSplashStatusKey) {
    const text =
      bootSplashStatusKey === "preparing"
        ? isEn ? "Preparing workspace…" : "Menyiapkan workspace…"
        : bootSplashStatusKey === "connecting"
          ? isEn ? "Connecting session…" : "Menghubungkan sesi…"
          : isEn ? "Still connecting…" : "Masih menghubungkan…"
    const el = document.getElementById("boot-splash-status")
    if (el && el.textContent !== text) el.textContent = text
  }
  const retry = document.getElementById("boot-splash-retry")
  if (retry) {
    retry.textContent = isEn ? "Retry" : "Coba lagi"
    retry.setAttribute("aria-label", isEn ? "Try connecting again" : "Coba lagi menghubungkan")
  }
}

function setBootSplashStatus(key: BootSplashStatusKey): void {
  bootSplashStatusKey = key
  syncBootSplashCopy()
}

function revealBootSplash(): void {
  if (bootSplashDismissed) return
  const splash = document.getElementById("boot-splash")
  if (!splash || splash.classList.contains("is-revealed")) return
  bootSplashRevealedAt = Date.now()
  splash.classList.add("is-revealed")
  markBoot("splash-reveal")
}

function scheduleBootSplashReveal(): void {
  if (bootSplashRevealTimer) return
  bootSplashRevealTimer = setTimeout(() => {
    bootSplashRevealTimer = null
    revealBootSplash()
  }, BOOT_SPLASH_DELAY_MS)
}

/** Jalan keluar bila bootstrap menggantung: bootstrap RPC punya batas 120 dtk. */
function armBootWatchdog(): void {
  if (bootWatchdogTimer) return
  bootWatchdogTimer = setTimeout(() => {
    bootWatchdogTimer = null
    if (bootSplashDismissed) return
    revealBootSplash()
    setBootSplashStatus("still")
    const retry = document.getElementById("boot-splash-retry")
    if (retry) {
      retry.classList.remove("hidden")
      retry.addEventListener("click", () => location.reload(), { once: true })
    }
  }, BOOT_WATCHDOG_MS)
}

function clearBootTimers(): void {
  if (bootSplashRevealTimer) {
    clearTimeout(bootSplashRevealTimer)
    bootSplashRevealTimer = null
  }
  if (bootWatchdogTimer) {
    clearTimeout(bootWatchdogTimer)
    bootWatchdogTimer = null
  }
}

function dismissBootSplash(): void {
  if (bootSplashDismissed) return
  bootSplashDismissed = true
  clearBootTimers()
  const splash = document.getElementById("boot-splash")
  const endBooting = () => document.documentElement.classList.remove("is-booting")
  if (!splash) {
    endBooting()
    return
  }
  // Boot cepat: splash tidak pernah tampil → hilangkan tanpa animasi apa pun.
  if (!bootSplashRevealedAt) {
    splash.classList.add("hidden")
    endBooting()
    markBoot("splash-skipped")
    dumpBootTrace()
    return
  }
  markBoot("splash-closing")
  const wait = prefersReducedMotion()
    ? 0
    : Math.max(0, bootSplashRevealedAt + BOOT_SPLASH_MIN_VISIBLE_MS - Date.now())
  setTimeout(() => {
    setSmoothVisible(splash, false, getMotionTokens().splashMs, () => {
      splash.setAttribute("aria-hidden", "true")
      endBooting()
      markBoot("splash-hidden")
      dumpBootTrace()
    })
  }, wait)
}

async function boot(): Promise<void> {
  scheduleBootSplashReveal()
  armBootWatchdog()
  markBoot("boot-start")
  applySidebarWidth(sidebarWidth)
  syncSidebarAutoLayout()
  syncSidebarLayout()
  setBootSplashStatus("preparing")
  void invokeWindowAction("state")
  switchingSessionDepth++
  try {
    elComposer.disabled = false
    setBootSplashStatus("connecting")
    const dto = await rpc.request.bootstrap(undefined)
    markBoot("bootstrap-resolve")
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
    markBoot("composer-focus")
    dumpBootTrace()
  } catch (e) {
    dismissBootSplash()
    const detail = e instanceof Error ? e.message : String(e ?? "")
    renderBootFailureState(detail)
    toastError(e, tr("Sesi gagal dimuat. Coba muat ulang aplikasi.", "Failed to load session. Try restarting."))
  } finally {
    switchingSessionDepth--
    clearBootTimers()
  }
}

void boot()
