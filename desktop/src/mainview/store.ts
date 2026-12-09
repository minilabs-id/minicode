// State presentasi ringan untuk Webview desktop.
// Mengonsumsi event dari `DaemonManager` (`streamReset`, `domainEvent`,
// `liveDelta`) dan membentuk segmen kronologis per turn yang selaras dengan CLI:
// thinking -> narasi -> tool -> narasi -> tool -> jawaban akhir.

import {
  formatCompactErrorDetail,
  formatDiagnosticLogLine,
  formatFriendlyError,
} from "../shared/errors.ts"
import type {
  DesktopApprovalDto,
  DesktopAskDto,
  DesktopDaemonInfo,
  DesktopLang,
  DesktopLiveSummary,
  DesktopReadOnlyWatchDto,
  DesktopSessionStateDto,
  DesktopTurnRecord,
} from "../shared/rpc.ts"

export type ActivityStatus =
  | "running"
  | "completed"
  | "failed"
  | "denied"
  | "cancelled"
  | "interrupted"

export type DesktopToolOutcome =
  | "success"
  | "empty"
  | "failure"
  | "cancelled"
  | "timeout_unknown"

export interface DesktopActivityItem {
  toolCallId: string
  name: string
  qualified: string
  target?: string
  intent?: string
  status: ActivityStatus
  tsStart: number
  tsEnd?: number
  durationMs?: number
  outcome?: DesktopToolOutcome
  outcomeCode?: string
  summary?: string
  errorMessage?: string
  denyReason?: string
  progressMessage?: string
  parentToolCallId?: string
  childSessionId?: string
  label?: string
  receiptPaths: string[]
  childCount: number
}

const TOOL_OUTCOME_STATUSES = new Set<DesktopToolOutcome>([
  "success",
  "empty",
  "failure",
  "cancelled",
  "timeout_unknown",
])

function readDesktopToolOutcome(value: unknown): DesktopToolOutcome | undefined {
  return typeof value === "string" && TOOL_OUTCOME_STATUSES.has(value as DesktopToolOutcome)
    ? (value as DesktopToolOutcome)
    : undefined
}

export type DesktopTurnSegment =
  | { kind: "thinking"; id: string; text: string; expanded: boolean }
  | { kind: "text"; id: string; text: string; endedAt?: number; completedAt?: number }
  | { kind: "tools"; id: string; items: DesktopActivityItem[] }

export interface DesktopTurnView {
  turnId: number
  userPrompt: string
  startedAt: number
  endedAt?: number
  durationMs?: number
  status: "running" | "completed" | "failed" | "cancelled" | "interrupted"
  /** Urutan kronologis step-by-step: thinking / narasi / tool saling bergantian. */
  segments: DesktopTurnSegment[]
  /** Tool anak subagent (ditaut lewat `parentToolCallId`). */
  childActivities: DesktopActivityItem[]
  subagentExpanded: boolean
  /** Properti turunan untuk kompatibilitas ringkas & penyalinan jawaban. */
  thinkingText: string
  thinkingExpanded: boolean
  assistantText: string
  activities: DesktopActivityItem[]
  provenance?: "replay" | "reconstructed"
  optimistic?: boolean
  revision: number
  recapText?: string
  errorText?: string
  /** Pemulihan lokal Desktop setelah turn gagal/batal tanpa keluaran yang bisa dipertahankan. */
  promptRestored?: boolean
}

export interface RetryToastState {
  attempt: number
  quota: number
  category?: string
  stalledMs?: number
  phase?: string
  nextRetryAtMs?: number
  message?: string
  expiresAt: number
}

const MAX_LOG_ENTRIES = 300

function pushStoreLog(state: DesktopStoreState, line: string): void {
  if (!line) return
  state.logs.push(line)
  if (state.logs.length > MAX_LOG_ENTRIES) {
    state.logs.splice(0, state.logs.length - MAX_LOG_ENTRIES)
  }
}

export interface FailureBannerState {
  message: string
  hint?: string
  prompt?: string
  canRetry: boolean
}

export interface DesktopStoreState {
  daemon: DesktopDaemonInfo | null
  live: DesktopLiveSummary | null
  readOnlyWatch: DesktopReadOnlyWatchDto | null
  pendingSid: string | null
  lang: DesktopLang
  streamPhase: "replay" | "live"
  turns: DesktopTurnView[]
  durableTurns: DesktopTurnRecord[]
  logs: string[]
  pendingApprovals: DesktopApprovalDto[]
  pendingAsks: DesktopAskDto[]
  retryToast: RetryToastState | null
  failureBanner: FailureBannerState | null
  lastSeq: number
  seenEventSeqs: Set<number>
  /**
   * Snapshot segmen dari `dto.messages` (`session.history`) agar narasi antara
   * langkah tool tetap utuh setelah `subscribe(sid, 0)` me-replay event durable
   * (karena `model.delta` bersifat non-durable).
   */
  hydratedTurnsSnapshot: DesktopTurnView[]
}

let segCounter = 0
function nextSegId(): string {
  segCounter++
  return `s${segCounter}`
}

export function createInitialDesktopStore(): DesktopStoreState {
  return {
    daemon: null,
    live: null,
    readOnlyWatch: null,
    pendingSid: null,
    lang: "id",
    streamPhase: "live",
    turns: [],
    durableTurns: [],
    logs: [],
    pendingApprovals: [],
    pendingAsks: [],
    retryToast: null,
    failureBanner: null,
    lastSeq: -1,
    seenEventSeqs: new Set(),
    hydratedTurnsSnapshot: [],
  }
}

export type CompactToolCategory =
  | "command"
  | "edit"
  | "read"
  | "subagent"
  | "web"
  | "mcp"
  | "other"

export const COMPACT_CATEGORY_ORDER: readonly CompactToolCategory[] = [
  "command",
  "edit",
  "read",
  "subagent",
  "web",
  "mcp",
  "other",
]

/** Pemetaan kategori ringkas selaras CLI (`rawName` -> kategori terurut) agar rekap segmen seragam. */
export function compactDesktopCategory(name: string): CompactToolCategory {
  if (
    name === "bash" ||
    name === "code_run" ||
    name === "bash_output" ||
    name === "bash_kill" ||
    name.startsWith("git_")
  ) {
    return "command"
  }
  if (
    name === "write_file" ||
    name === "edit" ||
    name === "apply_patch" ||
    name === "move_file" ||
    name === "delete_file" ||
    name === "lsp_rename" ||
    name === "todo_write"
  ) {
    return "edit"
  }
  if (
    name === "read_file" ||
    name === "glob" ||
    name === "grep" ||
    name === "dep_graph" ||
    name === "read_image" ||
    name === "read_memory" ||
    name === "todo_read" ||
    name.startsWith("lsp_")
  ) {
    return "read"
  }
  if (name === "delegate_task") return "subagent"
  if (name === "web_search" || name === "web_fetch") return "web"
  if (name.startsWith("mcp_") || name.includes(".")) return "mcp"
  return "other"
}

export function activityCategory(name: string): string {
  return compactDesktopCategory(name)
}

export interface ToolGroupCategoryPart {
  category: CompactToolCategory
  count: number
}

export interface ToolGroupSummary {
  total: number
  completedCount: number
  runningCount: number
  failedCount: number
  deniedCount: number
  warnCount: number
  status: "running" | "failed" | "warn" | "completed"
  categoryParts: ToolGroupCategoryPart[]
  durationMs?: number
  earliestRunningStart?: number
  pinnedItems: DesktopActivityItem[]
  extraPinnedCount: number
}

const MAX_PINNED_TOOL_PREVIEW = 3

/** Ringkas satu segmen tool menjadi header rekap CLI-style + daftar aktif/gagal yang dipin saat terlipat. */
export function summarizeToolGroup(
  items: readonly DesktopActivityItem[],
  nowMs = Date.now(),
): ToolGroupSummary {
  const counts: Record<CompactToolCategory, number> = {
    command: 0,
    edit: 0,
    read: 0,
    subagent: 0,
    web: 0,
    mcp: 0,
    other: 0,
  }
  let completedCount = 0
  let runningCount = 0
  let failedCount = 0
  let deniedCount = 0
  let warnCount = 0
  let earliestStart = Infinity
  let latestEnd = 0
  let sumDurationMs = 0
  const failedItems: DesktopActivityItem[] = []
  const runningItems: DesktopActivityItem[] = []

  for (const a of items) {
    counts[compactDesktopCategory(a.name)]++
    if (a.tsStart > 0 && a.tsStart < earliestStart) earliestStart = a.tsStart
    if (a.tsEnd && a.tsEnd > latestEnd) latestEnd = a.tsEnd
    if (a.durationMs !== undefined && a.durationMs > 0) sumDurationMs += a.durationMs

    if (a.status === "completed") {
      completedCount++
    } else if (a.status === "running") {
      runningCount++
      runningItems.push(a)
    } else if (a.status === "failed") {
      failedCount++
      failedItems.push(a)
    } else if (a.status === "denied") {
      deniedCount++
      failedItems.push(a)
    } else {
      warnCount++
    }
  }

  const categoryParts = COMPACT_CATEGORY_ORDER.filter((cat) => counts[cat] > 0).map((cat) => ({
    category: cat,
    count: counts[cat],
  }))

  const status: ToolGroupSummary["status"] =
    runningCount > 0
      ? "running"
      : failedCount + deniedCount > 0
        ? "failed"
        : warnCount > 0
          ? "warn"
          : "completed"

  let durationMs: number | undefined
  if (runningCount > 0 && Number.isFinite(earliestStart)) {
    durationMs = Math.max(0, nowMs - earliestStart)
  } else if (Number.isFinite(earliestStart) && latestEnd > earliestStart) {
    durationMs = latestEnd - earliestStart
  } else if (sumDurationMs > 0) {
    durationMs = sumDurationMs
  }

  // Prioritaskan kegagalan agar penyebab berhenti langsung terbaca, diikuti tool yang sedang berjalan.
  const allPinned = [...failedItems, ...runningItems]
  const pinnedItems = allPinned.slice(0, MAX_PINNED_TOOL_PREVIEW)

  return {
    total: items.length,
    completedCount,
    runningCount,
    failedCount,
    deniedCount,
    warnCount,
    status,
    categoryParts,
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(runningCount > 0 && Number.isFinite(earliestStart)
      ? { earliestRunningStart: earliestStart }
      : {}),
    pinnedItems,
    extraPinnedCount: Math.max(0, allPinned.length - pinnedItems.length),
  }
}

export function formatElapsed(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(totalSec / 3600)
  const m = Math.floor((totalSec % 3600) / 60)
  const s = totalSec % 60
  if (h > 0) return `${h}h ${String(m).padStart(2, "0")}m`
  if (m > 0) return `${m}m ${String(s).padStart(2, "0")}s`
  return `${s}s`
}

export function buildRecapLine(activities: DesktopActivityItem[], durationMs?: number): string {
  const roots = activities.filter((a) => !a.parentToolCallId)
  const summary = summarizeToolGroup(roots)
  const parts = summary.categoryParts.map((p) => `${p.count} ${p.category}`)
  if (durationMs !== undefined && durationMs > 0) parts.push(formatElapsed(durationMs))
  return parts.join(" · ")
}

// Indeks lookup O(1) via WeakMap agar objek store/turn tetap bersih & JSON-serializable.
interface TurnIndexEntry {
  turnsRef: DesktopTurnView[]
  len: number
  byId: Map<number, DesktopTurnView>
}

interface TurnActivityIndex {
  count: number
  byId: Map<string, DesktopActivityItem>
}

const turnIndexByState = new WeakMap<DesktopStoreState, TurnIndexEntry>()
const actIndexByTurn = new WeakMap<DesktopTurnView, TurnActivityIndex>()

function getTurnIndex(state: DesktopStoreState): TurnIndexEntry {
  let entry = turnIndexByState.get(state)
  if (!entry || entry.turnsRef !== state.turns || entry.len !== state.turns.length) {
    const byId = new Map<number, DesktopTurnView>()
    for (const t of state.turns) byId.set(t.turnId, t)
    entry = { turnsRef: state.turns, len: state.turns.length, byId }
    turnIndexByState.set(state, entry)
  }
  return entry
}

function getActivityIndex(turn: DesktopTurnView): TurnActivityIndex {
  const expectedCount = turn.activities.length + turn.childActivities.length
  let entry = actIndexByTurn.get(turn)
  if (!entry || entry.count !== expectedCount) {
    const byId = new Map<string, DesktopActivityItem>()
    for (const a of turn.activities) byId.set(a.toolCallId, a)
    for (const a of turn.childActivities) byId.set(a.toolCallId, a)
    entry = { count: expectedCount, byId }
    actIndexByTurn.set(turn, entry)
  }
  return entry
}

function syncTurnDerived(turn: DesktopTurnView): void {
  const textParts: string[] = []
  const thinkParts: string[] = []
  let anyThinkExpanded = turn.thinkingExpanded
  for (const seg of turn.segments) {
    if (seg.kind === "text" && seg.text) textParts.push(seg.text)
    else if (seg.kind === "thinking" && seg.text) {
      thinkParts.push(seg.text)
      if (seg.expanded) anyThinkExpanded = true
    }
  }
  turn.assistantText = textParts.join("\n\n")
  turn.thinkingText = thinkParts.join("\n\n")
  turn.thinkingExpanded = anyThinkExpanded
  turn.revision++
}

function createTurn(turnId: number, ts: number, userPrompt = ""): DesktopTurnView {
  return {
    turnId,
    userPrompt,
    startedAt: ts,
    status: "running",
    segments: [],
    childActivities: [],
    subagentExpanded: false,
    thinkingText: "",
    thinkingExpanded: false,
    assistantText: "",
    activities: [],
    revision: 1,
  }
}

function ensureTurn(state: DesktopStoreState, turnId: number, ts: number): DesktopTurnView {
  const idx = getTurnIndex(state)
  let t = idx.byId.get(turnId)
  if (!t) {
    t = createTurn(turnId, ts)
    state.turns.push(t)
    idx.byId.set(turnId, t)
    idx.len = state.turns.length
  }
  return t
}

function lastActiveTurn(state: DesktopStoreState, turnId?: number): DesktopTurnView | null {
  if (turnId !== undefined) {
    return getTurnIndex(state).byId.get(turnId) ?? null
  }
  return state.turns.length > 0 ? state.turns[state.turns.length - 1]! : null
}

function lastToolsIndex(turn: DesktopTurnView): number {
  for (let i = turn.segments.length - 1; i >= 0; i--) {
    if (turn.segments[i]!.kind === "tools") return i
  }
  return -1
}

function appendThinkingSegment(turn: DesktopTurnView, delta: string): void {
  if (!delta) return
  const boundary = lastToolsIndex(turn)
  // Semua reasoning di dalam step yang sama digabung ke SATU blok thinking
  // di atas narasi step tsb agar chunk thinking yang berselang-seling saat
  // streaming tidak membelah kalimat narasi di tengah kata.
  for (let i = boundary + 1; i < turn.segments.length; i++) {
    const seg = turn.segments[i]!
    if (seg.kind === "thinking") {
      seg.text += delta
      syncTurnDerived(turn)
      return
    }
  }
  const textIdx = turn.segments.findIndex((s, i) => i > boundary && s.kind === "text")
  const seg: DesktopTurnSegment = { kind: "thinking", id: nextSegId(), text: delta, expanded: false }
  if (textIdx >= 0) turn.segments.splice(textIdx, 0, seg)
  else turn.segments.push(seg)
  syncTurnDerived(turn)
}

function appendTextSegment(turn: DesktopTurnView, delta: string, ts?: number): void {
  if (!delta) return
  const boundary = lastToolsIndex(turn)
  for (let i = boundary + 1; i < turn.segments.length; i++) {
    const seg = turn.segments[i]!
    if (seg.kind === "text") {
      seg.text += delta
      if (ts !== undefined) {
        seg.endedAt = ts
        delete seg.completedAt
      }
      syncTurnDerived(turn)
      return
    }
  }
  turn.segments.push({ kind: "text", id: nextSegId(), text: delta, ...(ts !== undefined ? { endedAt: ts } : {}) })
  syncTurnDerived(turn)
}

function finalizeLastNarrative(turn: DesktopTurnView, ts: number): boolean {
  const last = turn.segments[turn.segments.length - 1]
  if (last?.kind !== "text" || last.completedAt !== undefined) return false
  last.endedAt = ts
  last.completedAt = ts
  return true
}

function appendToolToTurn(turn: DesktopTurnView, item: DesktopActivityItem): void {
  const idx = getActivityIndex(turn)
  if (idx.byId.has(item.toolCallId)) return

  if (item.parentToolCallId) {
    turn.childActivities.push(item)
    idx.byId.set(item.toolCallId, item)
    idx.count++
    const parent = idx.byId.get(item.parentToolCallId)
    if (parent && !parent.parentToolCallId) parent.childCount++
    turn.revision++
    return
  }

  turn.activities.push(item)
  idx.byId.set(item.toolCallId, item)
  idx.count++
  const last = turn.segments[turn.segments.length - 1]
  if (last?.kind === "tools") {
    last.items.push(item)
  } else {
    // Memutus segmen narasi/thinking sebelumnya sehingga tool berikutnya tampil
    // tepat di bawah narasi langkahnya (NARASI -> TOOL -> NARASI).
    turn.segments.push({ kind: "tools", id: nextSegId(), items: [item] })
  }
  turn.revision++
}

export function findTurnActivity(
  turn: DesktopTurnView,
  toolCallId: string,
): DesktopActivityItem | undefined {
  return getActivityIndex(turn).byId.get(toolCallId)
}

function findActivity(turn: DesktopTurnView, toolCallId: string): DesktopActivityItem | undefined {
  return findTurnActivity(turn, toolCallId)
}

function extractContentPartsText(content: unknown): string {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .map((p) =>
      p && typeof p === "object" && (p as { type?: string }).type === "text"
        ? String((p as { text?: unknown }).text ?? "")
        : p && typeof p === "object" && (p as { type?: string }).type === "image"
          ? "[image]"
          : "",
    )
    .filter((s) => s.length > 0)
    .join("\n")
}

/** Tambahkan placeholder turn optimistik segera saat user menekan Enter. */
export function pushOptimisticUserTurn(state: DesktopStoreState, prompt: string): DesktopTurnView {
  const last = state.turns[state.turns.length - 1]
  const existing = last?.optimistic ? last : state.turns.find((t) => t.optimistic)
  if (existing) {
    existing.userPrompt = prompt
    existing.revision++
    if (state.live && state.live.runState.status !== "RUNNING") {
      state.live = {
        ...state.live,
        runState: { runId: null, status: "RUNNING", startedAt: existing.startedAt },
      }
    }
    return existing
  }
  const idx = getTurnIndex(state)
  const turn = createTurn(-Date.now(), Date.now(), prompt)
  turn.optimistic = true
  state.turns.push(turn)
  idx.byId.set(turn.turnId, turn)
  idx.len = state.turns.length
  if (state.live && state.live.runState.status !== "RUNNING") {
    state.live = {
      ...state.live,
      runState: { runId: null, status: "RUNNING", startedAt: turn.startedAt },
    }
  }
  return turn
}

/** Hapus placeholder optimistik bila RPC submitPrompt ditolak sebelum turn dimulai. */
export function dropOptimisticUserTurn(state: DesktopStoreState): void {
  state.turns = state.turns.filter((t) => !t.optimistic)
  turnIndexByState.delete(state)
  if (state.live?.runState.status === "RUNNING" && state.live.runState.runId === null) {
    state.live = {
      ...state.live,
      runState: { runId: null, status: null },
    }
  }
}

/** True bila turn sudah menghasilkan kerja nyata (narasi, thinking, atau tool) yang patut dipertahankan. */
export function turnHasVisibleWork(turn: Pick<DesktopTurnView, "assistantText" | "thinkingText" | "activities" | "childActivities">): boolean {
  return (
    turn.assistantText.trim().length > 0 ||
    turn.thinkingText.trim().length > 0 ||
    turn.activities.length > 0 ||
    turn.childActivities.length > 0
  )
}

/** Hapus satu turn (mis. turn gagal tanpa output) dari transkrip dan sinkronkan indeks lokal. */
export function removeTurnById(state: DesktopStoreState, turnId: number): boolean {
  const before = state.turns.length
  if (before === 0) return false
  state.turns = state.turns.filter((t) => t.turnId !== turnId)
  if (state.turns.length === before) return false
  turnIndexByState.delete(state)
  return true
}

/**
 * Bersihkan turn gagal/dibatalkan kosong (0 teks, 0 thinking, 0 tool) dari hasil replay
 * agar sesi lama yang sempat terkena spam 429/5xx tetap terbaca rapi.
 * Bila turn kosong gagal itu merupakan entri paling akhir yang membawa error,
 * permukaannya dipindahkan ke `failureBanner` sementara agar konteks error tetap terlihat.
 */
export function pruneEmptyFailedTurnsAfterReplay(state: DesktopStoreState): void {
  if (state.turns.length === 0) return
  let trailingFailure: FailureBannerState | null = null
  const lastIdx = state.turns.length - 1
  const kept: DesktopTurnView[] = []
  for (let i = 0; i < state.turns.length; i++) {
    const turn = state.turns[i]!
    const isEmptyFailed =
      (turn.status === "failed" || turn.status === "cancelled") && !turnHasVisibleWork(turn)
    if (!isEmptyFailed) {
      kept.push(turn)
      continue
    }
    if (i === lastIdx && turn.status === "failed" && turn.errorText) {
      trailingFailure = {
        message: turn.errorText,
        ...(turn.userPrompt.trim() ? { prompt: turn.userPrompt } : {}),
        canRetry: Boolean(turn.userPrompt.trim()),
      }
    }
  }
  if (kept.length !== state.turns.length) {
    state.turns = kept
    turnIndexByState.delete(state)
  }
  if (trailingFailure && !state.failureBanner) {
    state.failureBanner = trailingFailure
  }
}

/** Seed / gabungkan prompt histori dari turn sesi lama & memori lokal tanpa duplikat berurutan. */
export function collectPromptHistory(
  state: Pick<DesktopStoreState, "turns" | "durableTurns">,
  existing: readonly string[],
): string[] {
  const out: string[] = []
  const pushClean = (raw: string) => {
    const clean = raw.trim()
    if (!clean) return
    if (out[out.length - 1] !== clean) out.push(clean)
  }
  for (const dt of state.durableTurns) pushClean(dt.prompt)
  for (const t of state.turns) pushClean(t.userPrompt)
  for (const e of existing) pushClean(e)
  return out.slice(-120)
}

function parseToolCallArgs(rawArgs: unknown): {
  target?: string
  intent?: string
} {
  let obj: Record<string, unknown> | null = null
  if (rawArgs && typeof rawArgs === "object") {
    obj = rawArgs as Record<string, unknown>
  } else if (typeof rawArgs === "string" && rawArgs.trim().startsWith("{")) {
    try {
      const parsed = JSON.parse(rawArgs) as unknown
      if (parsed && typeof parsed === "object") obj = parsed as Record<string, unknown>
    } catch {}
  }
  if (!obj) return {}
  const target =
    typeof obj.path === "string"
      ? obj.path
      : typeof obj.filePath === "string"
        ? obj.filePath
        : typeof obj.command === "string"
          ? `$ ${obj.command}`
          : typeof obj.pattern === "string"
            ? obj.pattern
            : typeof obj.query === "string"
              ? obj.query
              : undefined
  const intent = typeof obj.label === "string" ? obj.label : undefined
  return { ...(target ? { target } : {}), ...(intent ? { intent } : {}) }
}

function buildTurnsFromMessages(messages: readonly unknown[]): DesktopTurnView[] {
  const out: DesktopTurnView[] = []
  let turnCounter = 0
  let cur: DesktopTurnView | null = null
  for (const raw of messages) {
    if (!raw || typeof raw !== "object") continue
    const msg = raw as {
      role?: string
      content?: unknown
      reasoning?: string
      toolCalls?: Array<{ id?: string; name?: string; arguments?: unknown; input?: unknown; args?: unknown }>
      toolCallId?: string
      name?: string
      isError?: boolean
    }
    if (msg.role === "user") {
      turnCounter++
      cur = createTurn(turnCounter, Date.now(), extractContentPartsText(msg.content))
      cur.status = "completed"
      cur.provenance = "replay"
      out.push(cur)
    } else if (msg.role === "assistant" && cur) {
      if (typeof msg.reasoning === "string" && msg.reasoning.trim()) {
        appendThinkingSegment(cur, msg.reasoning)
      }
      const assistantTxt = extractContentPartsText(msg.content)
      if (assistantTxt.trim()) {
        appendTextSegment(cur, assistantTxt)
      }
      if (Array.isArray(msg.toolCalls) && msg.toolCalls.length > 0) {
        for (const tc of msg.toolCalls) {
          const id = typeof tc?.id === "string" && tc.id ? tc.id : nextSegId()
          const name = typeof tc?.name === "string" && tc.name ? tc.name : "tool"
          const { target, intent } = parseToolCallArgs(tc?.arguments ?? tc?.input ?? tc?.args)
          appendToolToTurn(cur, {
            toolCallId: id,
            name,
            qualified: name,
            ...(target ? { target } : {}),
            ...(intent ? { intent } : {}),
            status: "completed",
            tsStart: cur.startedAt,
            receiptPaths: [],
            childCount: 0,
          })
        }
      }
      syncTurnDerived(cur)
    } else if (msg.role === "tool" && cur) {
      const tid = typeof msg.toolCallId === "string" ? msg.toolCallId : ""
      const item = tid ? findActivity(cur, tid) : undefined
      if (item) {
        item.status = msg.isError ? "failed" : "completed"
        if (typeof msg.content === "string" && msg.content.trim()) {
          if (msg.isError) {
            item.errorMessage = formatCompactErrorDetail(msg.content)
          } else {
            item.summary = msg.content.trim().split(/\r?\n/, 1)[0]!.slice(0, 140)
          }
        }
      }
    }
  }
  for (const t of out) {
    if (t.activities.length > 0 && !t.recapText) {
      t.recapText = buildRecapLine(t.activities, t.durationMs)
    }
  }
  return out
}

function mergeHydratedSegmentsIntoTurns(state: DesktopStoreState): void {
  if (state.hydratedTurnsSnapshot.length === 0) return

  if (state.turns.length === 0) {
    state.turns = state.hydratedTurnsSnapshot
    state.hydratedTurnsSnapshot = []
    turnIndexByState.delete(state)
    return
  }

  // Indeks global per-toolCallId melintasi SELURUH hydrated turns.
  // Mengapa global (bukan mencocokkan turnId/indeks):
  // 1. `buildTurnsFromMessages` memakai turnId 1-based sedangkan `presentation_events`
  //    memakai 0-based (turn ke-2+ dulu cocok dengan turn sebelumnya → semua narasi hilang!).
  // 2. Kompaksi ("Previous context (LLM summary)") atau steering (`role:"user"` di tengah turn)
  //    menggeser indeks hydrated vs replayed, sementara `toolCallId` selalu unik per panggilan.
  // 3. Tool paralel dapat mulai dalam urutan berbeda dari `AssistantMessage.toolCalls`, jadi
  //    SEMUA `toolCallId` dalam satu batch menunjuk ke grup `pre` yang sama (sekali sisip).
  interface StepPrefixGroup {
    readonly pre: DesktopTurnSegment[]
    inserted: boolean
  }
  const groupByToolId = new Map<string, StepPrefixGroup>()
  const hydratedMeta = state.hydratedTurnsSnapshot.map((h) => {
    const toolIds = new Set<string>()
    let pendingPre: DesktopTurnSegment[] = []
    for (const seg of h.segments) {
      if (seg.kind === "thinking" || seg.kind === "text") {
        pendingPre.push(seg)
      } else if (seg.kind === "tools") {
        const group: StepPrefixGroup | null =
          pendingPre.length > 0 ? { pre: pendingPre, inserted: false } : null
        for (const item of seg.items) {
          if (!item.toolCallId) continue
          toolIds.add(item.toolCallId)
          if (group) groupByToolId.set(item.toolCallId, group)
        }
        pendingPre = []
      }
    }
    const trailingThinking = pendingPre.filter((s) => s.kind === "thinking")
    return {
      turn: h,
      toolIds,
      normPrompt: h.userPrompt.trim(),
      trailingThinking,
      consumed: false,
    }
  })

  const matchHydratedForTrailing = (replayed: DesktopTurnView) => {
    // 1. Cocokkan lewat irisan `toolCallId` (paling akurat, tahan kompaksi & steering).
    if (replayed.activities.length > 0) {
      let best: (typeof hydratedMeta)[number] | undefined
      let bestHits = 0
      for (const m of hydratedMeta) {
        if (m.toolIds.size === 0) continue
        let hits = 0
        for (const a of replayed.activities) {
          if (m.toolIds.has(a.toolCallId)) hits++
        }
        // Pilih hydrated terakhir yang beririsan (untuk turn yang sempat di-steer,
        // trailing thinking ada di hydrated terakhir milik turn tersebut).
        if (hits > 0 && hits >= bestHits) {
          bestHits = hits
          best = m
        }
      }
      if (best) {
        best.consumed = true
        return best
      }
    }
    // 2. Untuk turn tanpa tool, cocokkan prompt user secara berurutan.
    const norm = replayed.userPrompt.trim()
    if (norm) {
      const byPrompt = hydratedMeta.find((m) => !m.consumed && m.normPrompt === norm)
      if (byPrompt) {
        byPrompt.consumed = true
        return byPrompt
      }
    }
    return undefined
  }

  for (const replayed of state.turns) {
    const matched = matchHydratedForTrailing(replayed)
    if (!replayed.userPrompt.trim() && matched?.turn.userPrompt.trim()) {
      replayed.userPrompt = matched.turn.userPrompt
      replayed.revision++
    }
    let trailingThinking = matched ? [...matched.trailingThinking] : []
    const hasToolPrefix = replayed.activities.some((a) => groupByToolId.has(a.toolCallId))
    if (!hasToolPrefix && trailingThinking.length === 0) continue

    const merged: DesktopTurnSegment[] = []
    for (const seg of replayed.segments) {
      if (seg.kind === "tools") {
        let batch: DesktopActivityItem[] = []
        const flushBatch = () => {
          if (batch.length > 0) {
            merged.push({ kind: "tools", id: nextSegId(), items: batch })
            batch = []
          }
        }
        for (const item of seg.items) {
          const group = groupByToolId.get(item.toolCallId)
          if (group && !group.inserted) {
            group.inserted = true
            flushBatch()
            // Hindari duplikasi segmen bila teks/thinking sebelum batch sudah ada sejak segmen tools terakhir.
            let scan = merged.length - 1
            const recentKeys = new Set<string>()
            while (scan >= 0) {
              const segItem = merged[scan]!
              if (segItem.kind === "tools") break
              recentKeys.add(`${segItem.kind}:${segItem.text.trim()}`)
              scan--
            }
            for (const p of group.pre) {
              if (p.kind !== "tools" && !recentKeys.has(`${p.kind}:${p.text.trim()}`)) {
                merged.push({ ...p, id: nextSegId() })
              }
            }
          }
          batch.push(item)
        }
        flushBatch()
      } else {
        if (seg.kind === "text" && trailingThinking.length > 0 && !merged.some((m) => m.kind === "thinking")) {
          for (const tk of trailingThinking) merged.push({ ...tk, id: nextSegId() })
          trailingThinking = []
        }
        merged.push(seg)
      }
    }
    if (trailingThinking.length > 0 && !merged.some((m) => m.kind === "thinking")) {
      const firstTextIdx = merged.findIndex((m) => m.kind === "text")
      const inserts = trailingThinking.map((tk) => ({ ...tk, id: nextSegId() }))
      if (firstTextIdx >= 0) merged.splice(firstTextIdx, 0, ...inserts)
      else merged.push(...inserts)
    }
    replayed.segments = merged
    syncTurnDerived(replayed)
  }
  state.hydratedTurnsSnapshot = []
}

/**
 * Pulihkan `userPrompt` yang kosong pada turn hasil replay/live parsial memakai
 * tabel `turns` durable (`state.durableTurns` — sudah dicatat sebelum turn mulai).
 */
function backfillMissingTurnPrompts(state: DesktopStoreState): void {
  if (state.durableTurns.length === 0 || state.turns.length === 0) return
  for (const turn of state.turns) {
    if (turn.userPrompt.trim().length > 0) continue
    const rec =
      state.durableTurns.find((d) => d.turnId === turn.turnId && d.prompt.trim().length > 0) ??
      state.durableTurns.find((d) => d.ordinal - 1 === turn.turnId && d.prompt.trim().length > 0)
    if (rec) {
      turn.userPrompt = rec.prompt
      turn.revision++
    }
  }
}

/** Hydrate snapshot awal saat terhubung ke workspace/sesi. */
export function hydrateFromSessionState(state: DesktopStoreState, dto: DesktopSessionStateDto): void {
  const prevSid = state.live?.sid
  const targetSid = dto.live.sid
  const switchedSession = Boolean(prevSid && prevSid !== targetSid && state.pendingSid !== targetSid)
  const samePendingSid = state.pendingSid ? state.pendingSid === targetSid : !prevSid || prevSid === targetSid
  const alreadyReplayedSameSid =
    state.lastSeq >= 0 && state.turns.length > 0 && samePendingSid
  const replayInProgressSameSid = state.streamPhase === "replay" && samePendingSid

  state.daemon = dto.daemon
  const dbU = dto.usageSummary
  const liveU = dto.live.usage
  const hydratedUsage =
    dbU && (dbU.totalTokens > liveU.totalTokens || (liveU.cost == null && dbU.cost != null))
      ? {
          inputTokens: Math.max(liveU.inputTokens, dbU.inputTokens),
          outputTokens: Math.max(liveU.outputTokens, dbU.outputTokens),
          totalTokens: Math.max(liveU.totalTokens, dbU.totalTokens),
          ...(dbU.cost != null || liveU.cost != null
            ? { cost: Math.max(liveU.cost ?? 0, dbU.cost ?? 0) }
            : {}),
          ...(dbU.cacheReadTokens !== undefined || liveU.cacheReadTokens !== undefined
            ? { cacheReadTokens: Math.max(liveU.cacheReadTokens ?? 0, dbU.cacheReadTokens ?? 0) }
            : {}),
          ...(dbU.cacheWriteTokens !== undefined || liveU.cacheWriteTokens !== undefined
            ? { cacheWriteTokens: Math.max(liveU.cacheWriteTokens ?? 0, dbU.cacheWriteTokens ?? 0) }
            : {}),
        }
      : liveU
  state.live = { ...dto.live, usage: hydratedUsage }
  state.readOnlyWatch = dto.readOnlyWatch ?? null
  state.pendingSid = targetSid
  state.lang = dto.lang
  state.durableTurns = dto.turns ?? []
  state.pendingApprovals = dto.live.openApprovals ?? []
  state.pendingAsks = dto.live.openAsks ?? []
  if (switchedSession) {
    state.logs = []
    state.failureBanner = null
  }
  if (dto.live.startupNotices?.length) {
    for (const rawLine of dto.live.startupNotices) {
      const line = formatDiagnosticLogLine("notice", rawLine, state.lang)
      if (line && !state.logs.includes(line)) pushStoreLog(state, line)
    }
  }

  const hydratedTurns = buildTurnsFromMessages(dto.messages)
  if (alreadyReplayedSameSid) {
    // Subscribe replay sudah tiba lebih dulu dari response RPC: jangan timpa
    // durationMs & receipt replay — cukup sisipkan narasi step antaranya dan
    // rekonsiliasikan turn "running" yatim terhadap runState otoritatif daemon.
    state.hydratedTurnsSnapshot = hydratedTurns
    mergeHydratedSegmentsIntoTurns(state)
    backfillMissingTurnPrompts(state)
    if (state.streamPhase === "live") {
      reconcileReplayedRunningTurns(state)
    }
    return
  }

  if (replayInProgressSameSid) {
    // `streamReset(replay)` sudah tiba lebih dulu sebelum `replayBatch` & `tail_marker`:
    // simpan snapshot narasi agar otomatis digabungkan saat `setStreamPhase("live")`
    // tanpa menimpa atau menduplikasi `state.turns`.
    state.hydratedTurnsSnapshot = hydratedTurns
    return
  }

  state.turns = hydratedTurns
  state.hydratedTurnsSnapshot = []
  state.seenEventSeqs.clear()
  state.lastSeq = -1
  turnIndexByState.delete(state)
}

function closeOrphanRunningTurn(turn: DesktopTurnView): boolean {
  if (turn.status !== "running") return false
  let lastTs = turn.startedAt
  for (const a of turn.activities) {
    if (a.tsEnd && a.tsEnd > lastTs) lastTs = a.tsEnd
    else if (a.tsStart > lastTs) lastTs = a.tsStart
    if (a.status === "running") {
      a.status = "interrupted"
      a.tsEnd = lastTs
      a.durationMs = Math.max(0, lastTs - a.tsStart)
    }
  }
  for (const a of turn.childActivities) {
    if (a.tsEnd && a.tsEnd > lastTs) lastTs = a.tsEnd
    else if (a.tsStart > lastTs) lastTs = a.tsStart
    if (a.status === "running") {
      a.status = "interrupted"
      a.tsEnd = lastTs
      a.durationMs = Math.max(0, lastTs - a.tsStart)
    }
  }
  finalizeLastNarrative(turn, lastTs)
  turn.status = "interrupted"
  turn.endedAt = lastTs
  turn.durationMs = Math.max(0, lastTs - turn.startedAt)
  turn.recapText = buildRecapLine(turn.activities, turn.durationMs)
  turn.revision++
  return true
}

/**
 * Pastikan turn/aktivitas yang tertinggal berstatus `"running"` setelah replay
 * (mis. proses mati mendadak sebelum menulis `turn.cancelled`) ditutup sebagai
 * `"interrupted"`. Saat run otoritatif sedang aktif, hanya turn terbaru yang
 * boleh tetap `"running"` — seluruh turn lebih lama yang yatim tetap ditutup
 * agar timer tidak pernah menangkap `startedAt` dari turn berjam-jam lalu.
 */
export function reconcileReplayedRunningTurns(state: DesktopStoreState): boolean {
  const authoritativelyRunning =
    state.live?.runState.status === "RUNNING" ||
    (state.readOnlyWatch?.mode === "cli-active" && state.readOnlyWatch.running === true)
  const stopBefore = authoritativelyRunning ? Math.max(0, state.turns.length - 1) : state.turns.length
  let changed = false
  for (let i = 0; i < stopBefore; i++) {
    if (closeOrphanRunningTurn(state.turns[i]!)) changed = true
  }
  return changed
}

/** Cari turn `"running"` paling baru (pindai mundur agar tak pernah tertipu turn yatim lama). */
export function findLatestRunningTurn(state: DesktopStoreState): DesktopTurnView | undefined {
  for (let i = state.turns.length - 1; i >= 0; i--) {
    const t = state.turns[i]!
    if (t.status === "running") return t
  }
  return undefined
}

/**
 * Resolusi timestamp mulai turn aktif untuk timer banner:
 * utamakan `runState.startedAt` otoritatif dari daemon (tabel `runs`),
 * lalu fallback ke `startedAt` turn running paling baru (termasuk mode watch CLI).
 */
export function resolveActiveRunStartedAt(
  state: DesktopStoreState,
  activeTurn?: DesktopTurnView,
): number {
  const authStartedAt =
    state.live?.runState.status === "RUNNING" ? state.live.runState.startedAt : undefined
  if (typeof authStartedAt === "number" && Number.isFinite(authStartedAt) && authStartedAt > 0) {
    return authStartedAt
  }
  const latest = activeTurn ?? findLatestRunningTurn(state)
  return latest && latest.startedAt > 0 ? latest.startedAt : 0
}

/**
 * Rekonsiliasi status run lokal dengan status otoritatif daemon (mis. setelah
 * `run.interrupt` ditolak `RUN_TERMINAL` karena proses sebenarnya sudah selesai).
 */
export function reconcileLiveRunState(
  state: DesktopStoreState,
  nextRunState: DesktopLiveSummary["runState"],
): boolean {
  let changed = false
  if (state.live) {
    const cur = state.live.runState
    if (
      cur.runId !== nextRunState.runId ||
      cur.status !== nextRunState.status ||
      cur.startedAt !== nextRunState.startedAt
    ) {
      state.live = { ...state.live, runState: { ...nextRunState } }
      changed = true
    }
  }
  if (nextRunState.status !== "RUNNING" && state.retryToast !== null) {
    state.retryToast = null
    changed = true
  }
  if (reconcileReplayedRunningTurns(state)) changed = true
  return changed
}

export function resetForReplay(state: DesktopStoreState, phase: "replay" | "live", sid?: string): void {
  const sameSid = sid === undefined || !state.live || state.live.sid === sid
  if (sid !== undefined) state.pendingSid = sid
  state.streamPhase = phase
  if (!sameSid) {
    state.hydratedTurnsSnapshot = []
    state.pendingApprovals = []
    state.pendingAsks = []
    state.logs = []
    state.failureBanner = null
  } else if (phase === "replay" && state.turns.length > 0) {
    state.hydratedTurnsSnapshot = state.turns.map((t) => ({
      ...t,
      segments: t.segments.map((s) =>
        s.kind === "tools" ? { ...s, items: [...s.items] } : { ...s },
      ),
    }))
  }
  state.turns = []
  state.seenEventSeqs.clear()
  state.lastSeq = -1
  turnIndexByState.delete(state)
}

/**
 * Gabungkan narasi antar-step dari `hydratedTurnsSnapshot` (`dto.messages`) ke
 * turn hasil replay event durable agar step `NARASI -> TOOL -> NARASI -> TOOL`
 * tidak hilang meski `model.delta` tidak disimpan ke tabel event durable.
 */
export function setStreamPhase(state: DesktopStoreState, phase: "replay" | "live"): void {
  state.streamPhase = phase
  if (phase !== "live") return
  mergeHydratedSegmentsIntoTurns(state)
  backfillMissingTurnPrompts(state)
  reconcileReplayedRunningTurns(state)
  pruneEmptyFailedTurnsAfterReplay(state)
}

/** Terapkan satu batch event replay sekaligus di memori sebelum render tunggal pada fase `live`. */
export function applyReplayBatchToStore(
  state: DesktopStoreState,
  events: ReadonlyArray<{ seq: number; provenance: string; event: unknown }>,
): void {
  for (const item of events) {
    applyDomainEventToStore(state, item.seq, item.provenance, item.event)
  }
}

export function applyDomainEventToStore(
  state: DesktopStoreState,
  seq: number,
  provenance: string,
  rawEvent: unknown,
): void {
  if (!rawEvent || typeof rawEvent !== "object") return
  if (seq >= 0 && state.seenEventSeqs.has(seq)) return
  if (seq >= 0) {
    state.seenEventSeqs.add(seq)
    if (seq > state.lastSeq) state.lastSeq = seq
  }

  const ev = rawEvent as Record<string, unknown>
  const type = typeof ev.type === "string" ? ev.type : ""
  const turnId = typeof ev.turnId === "number" ? ev.turnId : 1
  const ts = typeof ev.ts === "number" ? ev.ts : Date.now()
  const isReplay = provenance === "REPLAY" || provenance === "RECONSTRUCTED"

  switch (type) {
    case "user.message": {
      const last = state.turns[state.turns.length - 1]
      const opt = last?.optimistic ? last : state.turns.find((t) => t.optimistic)
      if (opt) {
        const prevTurnId = opt.turnId
        opt.turnId = turnId
        opt.optimistic = false
        opt.startedAt = ts
        if (typeof ev.text === "string" && ev.text) opt.userPrompt = ev.text
        if (isReplay) opt.provenance = provenance === "RECONSTRUCTED" ? "reconstructed" : "replay"
        opt.revision++
        const idx = getTurnIndex(state)
        if (prevTurnId !== turnId) idx.byId.delete(prevTurnId)
        idx.byId.set(turnId, opt)
        break
      }
      const turn = ensureTurn(state, turnId, ts)
      turn.userPrompt = typeof ev.text === "string" ? ev.text : ""
      if (isReplay) turn.provenance = provenance === "RECONSTRUCTED" ? "reconstructed" : "replay"
      turn.revision++
      break
    }
    case "turn.started": {
      // Maksimal satu turn aktif pada satu waktu: tutup turn lama yang tertinggal
      // `"running"` (mis. daemon sebelumnya mati mendadak) sebelum memulai turn baru.
      for (const prev of state.turns) {
        if (prev.turnId !== turnId && prev.status === "running") {
          closeOrphanRunningTurn(prev)
        }
      }
      const turn = ensureTurn(state, turnId, ts)
      turn.startedAt = ts
      turn.status = "running"
      turn.optimistic = false
      turn.errorText = undefined
      turn.revision++
      if (!isReplay) {
        state.failureBanner = null
        if (state.live) {
          const prevRun = state.live.runState
          const sameLiveRun =
            prevRun.status === "RUNNING" &&
            prevRun.runId !== null &&
            typeof prevRun.startedAt === "number" &&
            prevRun.startedAt > 0 &&
            Math.abs(ts - prevRun.startedAt) <= 10_000
          state.live = {
            ...state.live,
            runState: {
              runId: prevRun.status === "RUNNING" ? prevRun.runId : null,
              status: "RUNNING",
              startedAt: sameLiveRun ? prevRun.startedAt : ts,
            },
          }
        }
      }
      break
    }
    case "model.completed": {
      const turn = ensureTurn(state, turnId, ts)
      const txt = typeof ev.text === "string" ? ev.text : ""
      if (txt) {
        const last = turn.segments[turn.segments.length - 1]
        if (last?.kind === "text") {
          last.text = txt
          last.endedAt = ts
          last.completedAt = ts
        } else {
          // Jangan menimpa narasi langkah sebelumnya bila di tengah ada `tools`!
          turn.segments.push({ kind: "text", id: nextSegId(), text: txt, endedAt: ts, completedAt: ts })
        }
        syncTurnDerived(turn)
      } else {
        const last = turn.segments[turn.segments.length - 1]
        if (last?.kind === "text") {
          // Finalisasi timer saat event completion tidak mengulang teks delta.
          if (finalizeLastNarrative(turn, ts)) turn.revision++
        }
      }
      break
    }
    case "reasoning.completed": {
      // Event durable hanya menyimpan ringkasan truncation/expandRef; isi thinking datang via
      // `reasoning.delta` saat live atau `AssistantMessage.reasoning` saat replay.
      ensureTurn(state, turnId, ts)
      break
    }
    case "tool.started": {
      const turn = ensureTurn(state, turnId, ts)
      const toolCallId = String(ev.toolCallId ?? "")
      if (!toolCallId) break
      // Tool dimulai = narasi langkah sebelumnya sudah selesai; kunci waktunya
      // agar footer tidak menunjuk segmen lama yang masih "hidup".
      finalizeLastNarrative(turn, ts)
      const identity = (ev.identity ?? {}) as { name?: string; qualified?: string }
      const argsSummary = (ev.argsSummary ?? {}) as { target?: string; intent?: string }
      const parentLink = ev.parentLink as
        | { parentToolCallId?: string; childSessionId?: string; label?: string }
        | undefined
      appendToolToTurn(turn, {
        toolCallId,
        name: identity.name ?? "tool",
        qualified: identity.qualified ?? identity.name ?? "tool",
        ...(argsSummary.target ? { target: argsSummary.target } : {}),
        ...(argsSummary.intent ? { intent: argsSummary.intent } : {}),
        status: "running",
        tsStart: ts,
        ...(parentLink?.parentToolCallId ? { parentToolCallId: parentLink.parentToolCallId } : {}),
        ...(parentLink?.childSessionId ? { childSessionId: parentLink.childSessionId } : {}),
        ...(parentLink?.label ? { label: parentLink.label } : {}),
        receiptPaths: [],
        childCount: 0,
      })
      break
    }
    case "activity.label": {
      const turn = ensureTurn(state, turnId, ts)
      const toolCallId = String(ev.toolCallId ?? "")
      const label = typeof ev.label === "string" ? ev.label : ""
      const item = findActivity(turn, toolCallId)
      if (item && label) {
        item.intent = label
        turn.revision++
      } else if (label) {
        for (const ch of turn.childActivities) {
          if (ch.parentToolCallId === toolCallId) {
            ch.label = label
            turn.revision++
          }
        }
      }
      break
    }
    case "tool.completed": {
      const turn = ensureTurn(state, turnId, ts)
      const item = findActivity(turn, String(ev.toolCallId ?? ""))
      if (item) {
        item.status = "completed"
        item.tsEnd = ts
        if (typeof ev.durationMs === "number") item.durationMs = ev.durationMs
        const outcome = readDesktopToolOutcome(ev.outcome)
        if (outcome) item.outcome = outcome
        if (typeof ev.outcomeCode === "string" && /^[a-z0-9_-]{1,64}$/i.test(ev.outcomeCode)) {
          item.outcomeCode = ev.outcomeCode
        }
        if (typeof ev.summary === "string") item.summary = ev.summary
        const receipt = ev.receipt as { paths?: string[] } | undefined
        if (Array.isArray(receipt?.paths)) item.receiptPaths = receipt.paths
        turn.revision++
      }
      break
    }
    case "tool.failed": {
      const turn = ensureTurn(state, turnId, ts)
      const item = findActivity(turn, String(ev.toolCallId ?? ""))
      if (item) {
        item.status = "failed"
        item.tsEnd = ts
        if (typeof ev.durationMs === "number") item.durationMs = ev.durationMs
        item.outcome = readDesktopToolOutcome(ev.outcome) ?? "failure"
        if (typeof ev.outcomeCode === "string" && /^[a-z0-9_-]{1,64}$/i.test(ev.outcomeCode)) {
          item.outcomeCode = ev.outcomeCode
        }
        if (typeof ev.message === "string") {
          item.errorMessage = formatCompactErrorDetail(ev.message, state.lang)
        }
        turn.revision++
      }
      break
    }
    case "tool.denied": {
      const turn = ensureTurn(state, turnId, ts)
      const item = findActivity(turn, String(ev.toolCallId ?? ""))
      if (item) {
        item.status = "denied"
        item.tsEnd = ts
        if (typeof ev.reason === "string") item.denyReason = ev.reason
        if (typeof ev.message === "string") {
          item.errorMessage = formatCompactErrorDetail(ev.message, state.lang)
        }
        turn.revision++
      }
      break
    }
    case "tool.cancelled": {
      const turn = ensureTurn(state, turnId, ts)
      const item = findActivity(turn, String(ev.toolCallId ?? ""))
      if (item) {
        item.status = "cancelled"
        item.tsEnd = ts
        item.outcome = "cancelled"
        turn.revision++
      }
      break
    }
    case "turn.completed": {
      const turn = ensureTurn(state, turnId, ts)
      finalizeLastNarrative(turn, ts)
      turn.status = "completed"
      turn.endedAt = ts
      const summary = ev.summary as { durationMs?: number } | undefined
      turn.durationMs = summary?.durationMs ?? Math.max(0, ts - turn.startedAt)
      turn.recapText = buildRecapLine(turn.activities, turn.durationMs)
      turn.revision++
      state.retryToast = null
      if (!isReplay) {
        state.failureBanner = null
        state.pendingApprovals = []
        state.pendingAsks = []
        if (state.live) {
          state.live = {
            ...state.live,
            runState: { runId: state.live.runState.runId, status: "COMPLETED" },
          }
        }
      }
      break
    }
    case "turn.failed": {
      const turn = ensureTurn(state, turnId, ts)
      finalizeLastNarrative(turn, ts)
      turn.status = "failed"
      turn.endedAt = ts
      turn.durationMs = Math.max(0, ts - turn.startedAt)
      const errObj = ev.error as { cause?: string; message?: string } | undefined
      turn.errorText = formatFriendlyError(errObj?.message ?? "Turn failed", {
        ...(errObj?.cause ? { cause: errObj.cause } : {}),
        lang: state.lang,
      }).summary
      turn.recapText = buildRecapLine(turn.activities, turn.durationMs)
      turn.revision++
      state.retryToast = null
      if (!isReplay) {
        state.failureBanner = null
        state.pendingApprovals = []
        state.pendingAsks = []
        if (state.live) {
          state.live = {
            ...state.live,
            runState: { runId: state.live.runState.runId, status: "FAILED" },
          }
        }
      }
      break
    }
    case "turn.cancelled": {
      const turn = ensureTurn(state, turnId, ts)
      finalizeLastNarrative(turn, ts)
      turn.status = "cancelled"
      turn.endedAt = ts
      turn.durationMs = Math.max(0, ts - turn.startedAt)
      for (const a of turn.activities) {
        if (a.status === "running") a.status = "interrupted"
      }
      for (const a of turn.childActivities) {
        if (a.status === "running") a.status = "interrupted"
      }
      if (ev.reason === "budget") {
        turn.errorText = formatFriendlyError("budget", { lang: state.lang }).summary
      }
      turn.recapText = buildRecapLine(turn.activities, turn.durationMs)
      turn.revision++
      state.retryToast = null
      if (!isReplay) {
        state.failureBanner = null
        state.pendingApprovals = []
        state.pendingAsks = []
        if (state.live) {
          state.live = {
            ...state.live,
            runState: { runId: state.live.runState.runId, status: "INTERRUPTED" },
          }
        }
      }
      break
    }
    case "approval.settled": {
      const id = String(ev.approvalId ?? "")
      if (id) {
        state.pendingApprovals = state.pendingApprovals.filter((a) => a.approvalId !== id)
        state.pendingAsks = state.pendingAsks.filter((a) => a.askId !== id)
      }
      break
    }
    case "finding.detected":
    case "diagnostic.raised": {
      const txt =
        typeof ev.summary === "string"
          ? ev.summary
          : typeof ev.text === "string"
            ? ev.text
            : typeof ev.message === "string"
              ? ev.message
              : ""
      if (txt) pushStoreLog(state, formatDiagnosticLogLine(type, txt, state.lang))
      break
    }
    case "context.compacted": {
      pushStoreLog(state, formatDiagnosticLogLine("context.compacted", String(ev.reason ?? ""), state.lang))
      break
    }
    case "context.cutoff": {
      pushStoreLog(state, formatDiagnosticLogLine("context.cutoff", String(ev.reason ?? ""), state.lang))
      break
    }
  }
}

export function applyLiveDeltaToStore(
  state: DesktopStoreState,
  delta: {
    sid: string
    textDelta?: string
    thinkingDelta?: string
    turnId?: number
    ts?: number
    progress?: { toolCallId: string; message: string }
    retry?: unknown
    metrics?: unknown
    notice?: string
    sessionTitle?: string
  },
): void {
  if (state.live && delta.sid !== state.live.sid) return
  if (delta.sessionTitle && state.live && delta.sid === state.live.sid) {
    state.live = { ...state.live, title: delta.sessionTitle }
  }
  if (delta.textDelta) {
    state.retryToast = null
    const turn = lastActiveTurn(state, delta.turnId)
    if (turn) appendTextSegment(turn, delta.textDelta, delta.ts ?? Date.now())
  }
  if (delta.thinkingDelta) {
    const turn = lastActiveTurn(state, delta.turnId)
    if (turn) appendThinkingSegment(turn, delta.thinkingDelta)
  }
  if (delta.progress) {
    const turn = lastActiveTurn(state, delta.turnId)
    const item = turn ? findActivity(turn, delta.progress.toolCallId) : undefined
    if (turn && item) {
      item.progressMessage = delta.progress.message
      turn.revision++
    }
  }
  if (delta.retry && typeof delta.retry === "object") {
    const r = delta.retry as {
      attempt?: number
      quota?: number
      category?: string
      stalledMs?: number
      phase?: string
      nextRetryAtMs?: number
      message?: string
    }
    const now = Date.now()
    const expiresAt =
      r.phase === "outage" && typeof r.nextRetryAtMs === "number"
        ? r.nextRetryAtMs + 2_000
        : now + 4_000
    state.retryToast = {
      attempt: r.attempt ?? 1,
      quota: r.quota ?? 1,
      ...(typeof r.category === "string" ? { category: r.category } : {}),
      ...(typeof r.stalledMs === "number" ? { stalledMs: r.stalledMs } : {}),
      ...(r.phase ? { phase: r.phase } : {}),
      ...(typeof r.nextRetryAtMs === "number" ? { nextRetryAtMs: r.nextRetryAtMs } : {}),
      ...(r.message ? { message: r.message } : {}),
      expiresAt,
    }
  }
  if (delta.metrics && typeof delta.metrics === "object" && state.live) {
    const m = delta.metrics as {
      contextTokens?: number
      contextWindow?: number
      costUsd?: number
      cost?: number
      totalTokens?: number
      inputTokens?: number
      outputTokens?: number
      cacheReadTokens?: number
      cacheWriteTokens?: number
    }
    const nextCost =
      typeof m.costUsd === "number"
        ? m.costUsd
        : typeof m.cost === "number"
          ? m.cost
          : state.live.usage.cost
    state.live = {
      ...state.live,
      ...(typeof m.contextTokens === "number" ? { contextTokens: m.contextTokens } : {}),
      ...(typeof m.contextWindow === "number" && m.contextWindow > 0
        ? { contextWindow: m.contextWindow }
        : {}),
      usage: {
        ...state.live.usage,
        ...(typeof m.inputTokens === "number" ? { inputTokens: m.inputTokens } : {}),
        ...(typeof m.outputTokens === "number" ? { outputTokens: m.outputTokens } : {}),
        ...(typeof m.totalTokens === "number" ? { totalTokens: m.totalTokens } : {}),
        ...(typeof m.cacheReadTokens === "number" ? { cacheReadTokens: m.cacheReadTokens } : {}),
        ...(typeof m.cacheWriteTokens === "number" ? { cacheWriteTokens: m.cacheWriteTokens } : {}),
        ...(nextCost !== undefined ? { cost: nextCost } : {}),
      },
    }
  }
  if (delta.notice) {
    pushStoreLog(state, formatDiagnosticLogLine("notice", delta.notice, state.lang))
  }
}

export function applyApprovalSettledToStore(state: DesktopStoreState, approvalId: string): void {
  if (!approvalId) return
  state.pendingApprovals = state.pendingApprovals.filter((a) => a.approvalId !== approvalId)
}

export function applyAskSettledToStore(state: DesktopStoreState, askId: string): void {
  if (!askId) return
  state.pendingAsks = state.pendingAsks.filter((a) => a.askId !== askId)
}

/** Tandai run aktif sebagai terputus ketika daemon mati/terputus mendadak agar UI tidak terus berputar. */
export function markDaemonDisconnectedInStore(state: DesktopStoreState, info: DesktopDaemonInfo): void {
  state.daemon = info
  if (info.alive && info.connected) return
  state.retryToast = null
  if (!info.alive) {
    state.pendingApprovals = []
    state.pendingAsks = []
  }
  if (state.live?.runState.status === "RUNNING") {
    state.live = {
      ...state.live,
      runState: { ...state.live.runState, status: "INTERRUPTED" },
    }
    for (const t of state.turns) {
      if (t.status === "running") {
        t.status = "cancelled"
        for (const a of t.activities) {
          if (a.status === "running") a.status = "interrupted"
        }
        for (const a of t.childActivities) {
          if (a.status === "running") a.status = "interrupted"
        }
        t.revision++
      }
    }
  }
}
