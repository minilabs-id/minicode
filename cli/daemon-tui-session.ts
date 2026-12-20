// Adaptor thin-client TUI di atas `minicode daemon` (Single-Engine Phase A).
//
// Tujuan modul ini:
//   - Menjembatani `DaemonClient` ke kontrak `CliSession` yang dipakai `runTui()`
//     sehingga `src/ui/tui/{app,transcript}.ts` tetap 100% murni view (nol perubahan
//     lapisan UI, 0 writer stdout/stderr baru).
//   - Menjaga sinkronisasi live dua arah antara CLI TUI dan klien lain (mis. Desktop)
//     yang tersambung ke sesi yang sama: prompt jarak jauh, streaming token/thinking,
//     approval/ask multi-klien (auto-close saat dijawab klien lain tanpa kirim deny
//     palsu saat idle timeout lokal), mutasi mode/model/lang, serta detach aman saat
//     terminal ditutup.

import { resolve as resolvePath } from "node:path"
import type { Session, Tool } from "#minicore"
import { AgentError } from "#minicore"
import { NoProviderError } from "../src/app/provider-layer.ts"
import type { PermissionControl, WorkModeControl } from "../src/app/session.ts"
import { loadConfig, type MinicodeConfig } from "../src/config.ts"
import { issueCapabilityFromEndpoint } from "../src/daemon/capability.ts"
import { type ClientEvent, DaemonClient } from "../src/daemon/client.ts"
import type { DaemonEndpoint } from "../src/daemon/discovery.ts"
import {
  DEFAULT_AUTO_DAEMON_IDLE_MS,
  ensureDaemonRunning,
  type ResolvedDaemonSpawnCommand,
} from "../src/daemon/launcher.ts"
import {
  type ApprovalView,
  type AskView,
  DAEMON_SCOPES,
  type DaemonScope,
  type ServerMessage,
} from "../src/daemon/protocol.ts"
import { canAlwaysForCall } from "../src/policy/permission.ts"
import type { Usage } from "../src/policy/usage.ts"

/**
 * Rollback optimistis mode hanya boleh terjadi bila belum ada nilai otoritatif
 * yang lebih baru dari daemon/broadcast (audit 2026-12-09 W2). Diekspor agar
 * keputusan ini bisa diuji tanpa harness daemon.
 */
export function shouldApplyModeRollback(startEpoch: number, currentEpoch: number): boolean {
  return currentEpoch === startEpoch
}

import type { DomainEvent } from "../src/presentation/events.ts"
import { createInitialState, type PresentationState } from "../src/presentation/model.ts"
import { createReducerDiagnostics, reduce } from "../src/presentation/reducer.ts"
import type { RuntimeProductionMode } from "../src/runtime/production-execution.ts"
import type { Skill } from "../src/skills/loader.ts"
import { SchedulerObservability } from "../src/task/scheduler-observability.ts"
import { promptAsk, promptAskText } from "../src/ui/approval/prompt.ts"
import type {
  UiPresentationActivity,
  UiPresentationEvent,
  UiPresentationSnapshot,
  UiPresentationTurn,
  UiToolStatus,
} from "../src/ui/contract.ts"
import { setConfigLocale, t } from "../src/ui/i18n/locale.ts"
import { UiSessionState } from "../src/ui/session-state.ts"
import { parseWorkModeValue } from "./args.ts"
import { toPresentationEvent } from "./bootstrap/presentation-bridge.ts"
import type { CliSession } from "./setup.ts"

const CLI_TUI_SCOPES: DaemonScope[] = [...DAEMON_SCOPES]
const CLI_TUI_CAP_TTL_MS = 12 * 60 * 60 * 1000
const ACK_COALESCE_MS = 180
const REPLAY_WAIT_MS = 2_500
const FORCE_STOP_WINDOW_MS = 4_000

export interface DaemonTuiUiHooks {
  repaint(): void
  showToast(msg: string): void
  onRemoteUserMessage(text: string): void
  onRemoteTurnSettled?(outcome: {
    kind: "completed" | "cancelled" | "failed"
    message?: string
  }): void
  onSessionSwitched(
    sid: string,
    replay: readonly UiPresentationEvent[],
    opts?: { draft?: string; notice?: string },
  ): void
  onFatalDisconnect(reason: string): void
}

export interface DaemonTuiBridge {
  readonly cwd: string
  readonly incarnation: string
  readonly versionMismatch: boolean
  readonly existingCoreVersion?: string
  getSessionId(): string
  isRemoteRunning(): boolean
  getBackgroundJobsCount(): number
  getInitialReplayEvents(): readonly UiPresentationEvent[]
  attachUi(hooks: DaemonTuiUiHooks): () => void
  markLocalPromptEcho(text: string): void
  requestInterruptOrForceStop(): Promise<"interrupted" | "force-stopped" | "idle">
  switchSession(
    targetSid: string,
    opts?: { createNew?: boolean; draft?: string; notice?: string },
  ): Promise<{ ok: boolean; sid?: string; error?: string }>
  rewindSession(
    action: "undo" | "redo",
    turnOrdinal?: number,
  ): Promise<{
    ok: boolean
    branchId?: string
    prompt?: string
    restoredFiles?: string[]
    reconstructed?: boolean
    error?: string
  }>
  contextCommand(arg: string): Promise<{ ok: boolean; lines?: string[]; error?: string }>
  mcpStatusCommand(): Promise<{ ok: boolean; lines?: string[]; error?: string }>
  schedulerCommand(action: string): Promise<{ ok: boolean; lines?: string[]; error?: string }>
  syncProviders(): Promise<{
    ok: boolean
    updated?: Array<{ id: string; from: number; to: number }>
    failed?: Array<{ id: string; reason: string }>
    error?: string
  }>
  saveLang(lang: "id" | "en"): Promise<void>
  setModel(model: string): Promise<void>
  listSessions(): Promise<{
    hosted: Array<{ sid: string; runStatus?: string | null }>
    stored: Array<{
      sid: string
      createdAt: number
      updatedAt: number
      cwd: string
      title?: string
      preview?: string
      pinned?: boolean
      archived?: boolean
      turnCount: number
      activeOwner?: {
        source: "daemon" | "cli"
        pid: number
        alive: boolean
        running: boolean
      }
    }>
  }>
  detach(): Promise<{ wasRunning: boolean; sid: string }>
}

export interface CreateDaemonTuiSessionOptions {
  cwd?: string
  sessionId?: string
  resumeId?: string
  workMode?: "DISCUSS" | "EXECUTE"
  workModeExplicit?: boolean
  permissionMode?: string
  modelOverride?: string
  allowLocalConfig?: boolean
  verify?: boolean
  autonomous?: boolean
  takeover?: boolean
  idleTimeoutMs?: number
  spawnCommand?: ResolvedDaemonSpawnCommand
  onPhase?: (phase: string) => void
}

interface LiveSummaryPayload {
  sid?: string
  cwd?: string
  workMode?: string
  permissionMode?: string
  workspaceRoots?: Array<{ id: string; path: string }>
  model?: string
  contextTokens?: number
  contextWindow?: number
  usage?: Partial<Usage>
  runState?: {
    runId?: string | null
    status?: "RUNNING" | "COMPLETED" | "FAILED" | "INTERRUPTED" | null
  }
  toolsCount?: number
  backgroundJobs?: number
  runtimeMode?: RuntimeProductionMode
  schedulerEnabled?: boolean
  openApprovals?: ApprovalView[]
  openAsks?: AskView[]
  startupNotices?: string[]
}

/** Event bus ringan yang persis cocok dengan kontrak `UiBus` di `src/ui/`. */
class SyntheticSessionBus {
  readonly #listeners = new Map<string, Set<(event: unknown) => void>>()

  on(type: string, fn: (event: unknown) => void): () => void {
    let set = this.#listeners.get(type)
    if (!set) {
      set = new Set()
      this.#listeners.set(type, set)
    }
    set.add(fn)
    return () => {
      set?.delete(fn)
    }
  }

  emit(type: string, event: unknown): void {
    const set = this.#listeners.get(type)
    if (!set) return
    for (const fn of [...set]) {
      try {
        fn(event)
      } catch {}
    }
  }
}

function emptyUsage(): Usage {
  return {
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
  }
}

function normalizeUsage(raw?: Partial<Usage> | null): Usage {
  if (!raw || typeof raw !== "object") return emptyUsage()
  const inputTokens = typeof raw.inputTokens === "number" ? raw.inputTokens : 0
  const outputTokens = typeof raw.outputTokens === "number" ? raw.outputTokens : 0
  const totalTokens =
    typeof raw.totalTokens === "number" ? raw.totalTokens : inputTokens + outputTokens
  return {
    inputTokens,
    outputTokens,
    totalTokens,
    ...(typeof raw.cacheReadTokens === "number" ? { cacheReadTokens: raw.cacheReadTokens } : {}),
    ...(typeof raw.cacheWriteTokens === "number" ? { cacheWriteTokens: raw.cacheWriteTokens } : {}),
    ...(typeof raw.cost === "number" ? { cost: raw.cost } : {}),
  }
}

function makeFakeTools(count: number): Tool[] {
  const n = Math.max(0, Math.floor(count))
  const out: Tool[] = []
  for (let i = 0; i < n; i++) {
    out.push({
      name: `daemon_tool_${i}`,
      description: "",
      parameters: { type: "object", properties: {} },
      execute: async () => "",
    })
  }
  return out
}

function toInternalWorkMode(raw: unknown): "DISCUSS" | "EXECUTE" {
  if (typeof raw !== "string") return "DISCUSS"
  if (raw.trim().toUpperCase() === "EXECUTE") return "EXECUTE"
  return parseWorkModeValue(raw) ?? "DISCUSS"
}

function normalizePromptText(raw: string): string {
  return raw.replace(/\r\n/g, "\n").trim()
}

function toUiSnapshot(state: PresentationState): UiPresentationSnapshot {
  const activities: UiPresentationActivity[] = [...state.activities.values()].map((a) => ({
    seq: a.seq,
    turnId: a.turnId,
    sessionId: a.sessionId,
    toolCallId: a.toolCallId,
    name: a.identity.name,
    qualified: a.identity.qualified,
    ...(a.target ? { target: a.target } : {}),
    ...(a.intent ? { intent: a.intent } : {}),
    status: a.status as UiToolStatus,
    tsStart: a.tsStart,
    ...(a.tsEnd !== undefined ? { tsEnd: a.tsEnd } : {}),
    ...(a.durationMs !== undefined ? { durationMs: a.durationMs } : {}),
    ...(a.label ? { label: a.label } : {}),
    ...(a.summary ? { summary: a.summary } : {}),
    ...(a.error
      ? {
          error: {
            cause: a.error.cause,
            message: a.error.message,
            ...(a.error.hint ? { hint: a.error.hint } : {}),
          },
        }
      : {}),
    ...(a.parentToolCallId ? { parentToolCallId: a.parentToolCallId } : {}),
  }))
  const turns: UiPresentationTurn[] = [...state.turns.values()].map((turn) => ({
    seq: turn.seq,
    turnId: turn.turnId,
    status: turn.status,
    tsStart: turn.tsStart,
    ...(turn.tsEnd !== undefined ? { tsEnd: turn.tsEnd } : {}),
    ...(turn.summary ? { summary: turn.summary } : {}),
  }))
  return { activities, turns }
}

export interface DaemonTuiEligibilityInput {
  enterRepl: boolean
  standaloneFlag: boolean
  stdinIsTTY: boolean
  stdoutIsTTY: boolean
  envDaemonTui?: string
  requestedSandbox?: string
  budget?: number
  budgetStrict?: boolean
  ratelimitRpm?: number
  toolScope?: string
  adoptTask?: unknown
  maxSteps?: number
  contextWindowTokens?: number
  providerOverride?: string
  runtimeMode?: RuntimeProductionMode
  schedulerEnabled?: boolean
  keepRecentTurns?: number
  timeoutMs?: number
  wallTimeoutMs?: number
  maxEpochs?: number
  maxCostPerHour?: number
}

export type DaemonTuiEligibility =
  | { eligible: true }
  | { eligible: false; silent: true }
  | { eligible: false; silent: false; reason: string }

/**
 * Penentuan fallback ke sesi standalone saat daemon menolak karena belum ada
 * provider: wizard setup hanya berjalan di jalur standalone (butuh `enterRepl`
 * atau prompt + TTY). Tanpa fallback, `minicode` di TTY menyuruh user
 * menjalankan `minicode` lagi = loop error yang sama.
 */
export function shouldFallbackStandaloneOnNoProvider(
  err: unknown,
  opts: { enterRepl: boolean; prompt?: string; stdinIsTTY?: boolean },
): boolean {
  if (!(err instanceof NoProviderError)) return false
  const tty = opts.stdinIsTTY ?? process.stdin.isTTY === true
  return opts.enterRepl || (Boolean(opts.prompt) && tty)
}

/**
 * Gerbang keputusan apakah sesi CLI TUI dilampirkan ke `minicode daemon` bersama
 * atau berjalan standalone. Menjamin tidak ada flag isolasi/budget/sandbox yang
 * diam-diam diabaikan.
 */
export function resolveDaemonTuiEligibility(
  input: DaemonTuiEligibilityInput,
): DaemonTuiEligibility {
  if (!input.enterRepl || !input.stdinIsTTY || !input.stdoutIsTTY) {
    return { eligible: false, silent: true }
  }
  const envVal = (input.envDaemonTui ?? "").trim().toLowerCase()
  if (input.standaloneFlag || envVal === "0" || envVal === "false" || envVal === "off") {
    return { eligible: false, silent: true }
  }
  if (input.requestedSandbox) return { eligible: false, silent: false, reason: "--sandbox" }
  if (input.budget !== undefined || input.budgetStrict) {
    return { eligible: false, silent: false, reason: "--budget" }
  }
  if (input.ratelimitRpm !== undefined) {
    return { eligible: false, silent: false, reason: "--ratelimit" }
  }
  if (input.toolScope && input.toolScope !== "full") {
    return { eligible: false, silent: false, reason: "--tool-scope" }
  }
  if (input.adoptTask !== undefined) {
    return { eligible: false, silent: false, reason: "--adopt-task" }
  }
  if (input.maxSteps !== undefined) return { eligible: false, silent: false, reason: "--max-steps" }
  if (input.contextWindowTokens !== undefined) {
    return { eligible: false, silent: false, reason: "--context-window" }
  }
  if (input.providerOverride) return { eligible: false, silent: false, reason: "--provider" }
  if (input.runtimeMode && input.runtimeMode !== "off") {
    return { eligible: false, silent: false, reason: `--runtime ${input.runtimeMode}` }
  }
  if (input.schedulerEnabled) {
    return { eligible: false, silent: false, reason: "--enable-scheduler" }
  }
  if (
    input.keepRecentTurns !== undefined ||
    input.timeoutMs !== undefined ||
    input.wallTimeoutMs !== undefined ||
    input.maxEpochs !== undefined ||
    input.maxCostPerHour !== undefined
  ) {
    return { eligible: false, silent: false, reason: "flag runtime khusus" }
  }
  return { eligible: true }
}

/**
 * Bangun `CliSession` thin-client yang tersambung ke `minicode daemon`.
 * Semua eksekusi model/tool/MCP/LSP/SQLite tetap berlangsung di dalam daemon.
 */
export async function createDaemonTuiSession(
  opts: CreateDaemonTuiSessionOptions = {},
): Promise<CliSession> {
  const cwd = resolvePath(opts.cwd ?? process.cwd())
  const allowLocalConfig = opts.allowLocalConfig === true
  const consumer = `cli-tui-${process.pid}`

  opts.onPhase?.("daemon")
  const extraDaemonArgs: string[] = []
  if (allowLocalConfig) extraDaemonArgs.push("--allow-local-config")
  if (opts.verify) extraDaemonArgs.push("--verify")
  if (opts.autonomous) extraDaemonArgs.push("--autonomous")

  const launched = await ensureDaemonRunning({
    cwd,
    ...(opts.spawnCommand ? { spawnCommand: opts.spawnCommand } : {}),
    idleTimeoutMs: opts.idleTimeoutMs ?? DEFAULT_AUTO_DAEMON_IDLE_MS,
    extraDaemonArgs,
    requiredCapabilities: ["interactive.v2", "state_broadcast"],
    restartOutdatedIfIdle: true,
    consumer,
  })
  opts.onPhase?.("connect")

  let endpoint: DaemonEndpoint = launched.endpoint
  const connectClient = async (ep: DaemonEndpoint): Promise<DaemonClient> => {
    const cap = issueCapabilityFromEndpoint(ep, {
      scopes: CLI_TUI_SCOPES,
      who: consumer,
      ttlMs: CLI_TUI_CAP_TTL_MS,
    })
    return DaemonClient.connect({
      target: { host: ep.host, port: ep.port },
      capability: cap,
      consumer,
      connectTimeoutMs: 3_000,
      helloTimeoutMs: 3_000,
    })
  }

  let client = await connectClient(endpoint)
  opts.onPhase?.("session")

  // Buka / attach sesi pada daemon.
  const openArgs: Record<string, unknown> = {
    allowLocalConfig,
  }
  if (opts.resumeId) openArgs.resumeId = opts.resumeId
  if (opts.sessionId) openArgs.sid = opts.sessionId
  if (opts.workModeExplicit && opts.workMode) openArgs.workMode = opts.workMode
  if (opts.permissionMode) openArgs.permissionMode = opts.permissionMode
  if (opts.modelOverride) openArgs.model = opts.modelOverride
  if (opts.takeover) openArgs.takeover = true

  const openRes = await client.interactive("session.open", openArgs)
  if (!openRes.ok) {
    client.close("open-failed")
    const code = openRes.refusal?.code ?? "PROTOCOL_ERROR"
    const msg = openRes.refusal?.message ?? "gagal membuka sesi di daemon"
    if (msg.startsWith("NO_PROVIDER:")) {
      throw new NoProviderError(msg.slice("NO_PROVIDER:".length).trim())
    }
    const err = new Error(`[daemon:${code}] ${msg}`) as Error & {
      code?: string
      detail?: Record<string, unknown>
    }
    err.code = code
    if (openRes.refusal?.detail) err.detail = openRes.refusal.detail
    throw err
  }

  const initialLive = (openRes.result ?? {}) as LiveSummaryPayload
  let currentSid = String(initialLive.sid ?? opts.resumeId ?? opts.sessionId ?? "")
  if (!currentSid) {
    client.close("missing-sid")
    throw new Error("daemon: session.open tidak mengembalikan sid")
  }
  opts.onPhase?.("workspace")

  // Muat metadata workspace & konfigurasi lokal (read-only) untuk autocomplete/picker.
  const [metaRes, loadedCfg] = await Promise.all([
    client.interactive("workspace.meta", { fast: true }).catch(() => null),
    loadConfig(cwd, { allowLocal: allowLocalConfig }).catch(
      () => ({ providers: [] }) as MinicodeConfig,
    ),
  ])
  const cfg: MinicodeConfig = loadedCfg
  const metaPayload =
    metaRes?.ok && metaRes.result && typeof metaRes.result === "object"
      ? (metaRes.result as {
          lang?: string
          skills?: Array<{ name: string; description?: string }>
          live?: LiveSummaryPayload | null
        })
      : null
  if (metaPayload?.lang === "id" || metaPayload?.lang === "en") {
    setConfigLocale(metaPayload.lang)
  }

  // State live yang selalu sinkron dengan daemon.
  let liveWorkMode: "DISCUSS" | "EXECUTE" = toInternalWorkMode(initialLive.workMode)
  let livePermMode: string = (initialLive.permissionMode ?? "ask").toLowerCase()
  // Epoch nilai mode otoritatif: rollback optimistis hanya boleh terjadi bila
  // belum ada nilai yang lebih baru dari daemon/broadcast (audit W2).
  let modeEpoch = 0
  let liveWorkspaceRoots: Array<{ id: string; path: string }> = Array.isArray(
    initialLive.workspaceRoots,
  )
    ? [...initialLive.workspaceRoots]
    : []
  let liveContextTokens =
    typeof initialLive.contextTokens === "number" ? initialLive.contextTokens : 0
  let liveContextWindow =
    typeof initialLive.contextWindow === "number" ? initialLive.contextWindow : 0
  let liveBgJobs = typeof initialLive.backgroundJobs === "number" ? initialLive.backgroundJobs : 0
  let liveToolsCount = typeof initialLive.toolsCount === "number" ? initialLive.toolsCount : 0
  let liveRunState: {
    runId: string | null
    status: "RUNNING" | "COMPLETED" | "FAILED" | "INTERRUPTED" | null
  } = {
    runId: initialLive.runState?.runId ?? null,
    status: initialLive.runState?.status ?? null,
  }
  let liveRuntimeMode: RuntimeProductionMode = initialLive.runtimeMode ?? "off"
  let liveSessionUsage: Usage = normalizeUsage(initialLive.usage)
  let turnStartUsage: Usage = { ...liveSessionUsage }
  let liveTurnCount = 0
  let liveStepCount = 0
  const liveToolsArray: Tool[] = makeFakeTools(liveToolsCount)
  const loadedSkills: Skill[] = (metaPayload?.skills ?? []).map((s) => ({
    name: s.name,
    description: s.description ?? "",
    path: "",
    body: "",
    manualOnly: false,
    assets: { scripts: [], references: [] },
  }))
  const modelRef: { current?: string } = {
    current: typeof initialLive.model === "string" ? initialLive.model : undefined,
  }

  const bus = new SyntheticSessionBus()
  let presentationState: PresentationState = createInitialState(currentSid)
  const reducerDiag = createReducerDiagnostics()
  const presentationListeners = new Set<(event: UiPresentationEvent) => void>()
  const domainListeners = new Set<(event: DomainEvent) => void>()

  let uiHooks: DaemonTuiUiHooks | null = null
  let intentionalDetach = false
  let reconnecting = false
  let lastSeq = 0
  let initialReplayEvents: UiPresentationEvent[] = []
  let pendingReplayCollector: {
    sid: string
    events: UiPresentationEvent[]
    resolve: () => void
    timer: ReturnType<typeof setTimeout>
  } | null = null

  // Waiter turn yang di-submit dari TUI ini (resolve saat turn.completed/failed/cancelled).
  let activeTurnWaiter: {
    resolve: () => void
    reject: (err: Error) => void
  } | null = null
  // Broadcast `session_state` non-RUNNING sebelum `turn.started` tidak boleh
  // menyelesaikan turn yang baru di-submit. Settle hanya setelah turn benar-benar
  // dimulai (atau status sebelumnya memang RUNNING).
  let turnStartedForWaiter = false

  // Antrean deduplikasi gema prompt lokal agar `user.message` yang dipantulkan daemon
  // tidak tampil 2× di transkrip, sementara prompt dari klien lain (Desktop) TETAP tampil.
  const localPromptEchoQueue: string[] = []
  const consumeMatchingLocalEcho = (text: string): boolean => {
    const norm = normalizePromptText(text)
    if (!norm) return false
    const idx = localPromptEchoQueue.findIndex(
      (entry) => entry === norm || norm.startsWith(entry) || entry.startsWith(norm),
    )
    if (idx === -1) return false
    localPromptEchoQueue.splice(idx, 1)
    return true
  }
  const removeLocalPromptEcho = (text: string): void => {
    const norm = normalizePromptText(text)
    if (!norm) return
    const idx = localPromptEchoQueue.lastIndexOf(norm)
    if (idx !== -1) localPromptEchoQueue.splice(idx, 1)
  }

  /** Satu titik penyelesaian turn (baik lokal via activeTurnWaiter maupun remote dari klien lain). */
  const settleTurnLifecycle = (outcome: {
    kind: "completed" | "cancelled" | "failed"
    message?: string
  }): void => {
    liveRunState = {
      runId: liveRunState.runId,
      status:
        outcome.kind === "completed"
          ? "COMPLETED"
          : outcome.kind === "cancelled"
            ? "INTERRUPTED"
            : "FAILED",
    }
    bus.emit("turn:completed", { result: {} })
    const w = activeTurnWaiter
    activeTurnWaiter = null
    turnStartedForWaiter = false
    if (w) {
      if (outcome.kind === "completed") {
        w.resolve()
      } else if (outcome.kind === "cancelled") {
        w.reject(new AgentError("aborted", outcome.message || "turn cancelled"))
      } else {
        const errMsg = outcome.message || "turn failed"
        const errKind = /max.?steps/i.test(errMsg) ? "max_steps_exceeded" : "provider"
        w.reject(new AgentError(errKind, errMsg))
      }
    } else {
      uiHooks?.onRemoteTurnSettled?.(outcome)
    }
    uiHooks?.repaint()
  }

  // Coalesce ack agar burst event tidak membanjiri daemon.
  let ackTimer: ReturnType<typeof setTimeout> | null = null
  let pendingAckSid: string | null = null
  let pendingAckSeq = -1
  let lastAckSeq = -1
  const flushAck = (): void => {
    if (ackTimer) {
      clearTimeout(ackTimer)
      ackTimer = null
    }
    const sid = pendingAckSid
    const seq = pendingAckSeq
    pendingAckSid = null
    pendingAckSeq = -1
    if (!sid || seq <= lastAckSeq || client.closed) return
    try {
      client.ack(sid, seq)
      lastAckSeq = seq
    } catch {}
  }
  const queueAck = (sid: string, seq: number): void => {
    if (pendingAckSid && pendingAckSid !== sid) flushAck()
    if (seq <= lastAckSeq && !pendingAckSid) return
    pendingAckSid = sid
    if (seq > pendingAckSeq) pendingAckSeq = seq
    if (!ackTimer) {
      ackTimer = setTimeout(flushAck, ACK_COALESCE_MS)
      ackTimer.unref?.()
    }
  }

  // Serialisasi modal approval & ask agar tidak bertabrakan di stdin,
  // ditambah AbortController per ID agar modal otomatis tertutup saat klien lain menjawab.
  const openApprovalModals = new Map<string, AbortController>()
  const openAskModals = new Map<string, AbortController>()
  const pendingApprovalQueue: ApprovalView[] = []
  const pendingAskQueue: AskView[] = []
  let modalPumpRunning = false

  const abortAllLocalModals = (): void => {
    for (const ctl of openApprovalModals.values()) {
      try {
        ctl.abort(new Error("closed"))
      } catch {}
    }
    openApprovalModals.clear()
    for (const ctl of openAskModals.values()) {
      try {
        ctl.abort(new Error("closed"))
      } catch {}
    }
    openAskModals.clear()
    pendingApprovalQueue.length = 0
    pendingAskQueue.length = 0
  }

  const pumpModals = (): void => {
    if (modalPumpRunning || !uiHooks || intentionalDetach) return
    if (pendingApprovalQueue.length === 0 && pendingAskQueue.length === 0) return
    modalPumpRunning = true
    void (async () => {
      try {
        while (!intentionalDetach && uiHooks) {
          const nextApproval = pendingApprovalQueue.shift()
          if (nextApproval) {
            if (nextApproval.sid !== currentSid) continue
            const ctl = new AbortController()
            openApprovalModals.set(nextApproval.approvalId, ctl)
            let cancelReason: "user" | "idle" | "abort" | undefined
            try {
              const decision = await promptAsk({
                name: nextApproval.tool,
                diffPreview: nextApproval.summary,
                canAlways: canAlwaysForCall({ id: "", name: nextApproval.tool, args: {} }),
                signal: ctl.signal,
                onCancelReason: (r) => {
                  cancelReason = r
                },
              })
              // Bila dibatalkan karena sudah diputuskan klien lain (Desktop) atau
              // idle timeout lokal: JANGAN kirim deny ke daemon!
              if (ctl.signal.aborted) continue
              if (cancelReason === "idle") {
                uiHooks?.showToast(t("tui.stopped"))
                continue
              }
              if (client.closed) continue
              let acked = false
              if (decision === "always") {
                acked = await client
                  .interactive("approval.allowAlways", {
                    approvalId: nextApproval.approvalId,
                    sid: nextApproval.sid,
                  })
                  .then((r) => r.ok)
                  .catch(() => false)
              } else {
                acked = await client
                  .control(
                    "approval.decide",
                    {
                      approvalId: nextApproval.approvalId,
                      decision: decision === "allow" ? "accept" : "deny",
                    },
                    `tui-apr-${nextApproval.approvalId}-${Date.now()}`,
                  )
                  .then((r) => r.ok)
                  .catch(() => false)
              }
              if (!acked) {
                uiHooks?.showToast("Persetujuan gagal dikirim ke daemon — coba lagi")
              }
            } catch {
              uiHooks?.showToast("Persetujuan gagal dikirim ke daemon — coba lagi")
            } finally {
              openApprovalModals.delete(nextApproval.approvalId)
            }
            continue
          }

          const nextAsk = pendingAskQueue.shift()
          if (nextAsk) {
            if (nextAsk.sid !== currentSid) continue
            const ctl = new AbortController()
            openAskModals.set(nextAsk.askId, ctl)
            let cancelReason: "user" | "idle" | "abort" | undefined
            try {
              const answer = await promptAskText(nextAsk.question, nextAsk.options, ctl.signal, {
                onCancelReason: (r) => {
                  cancelReason = r
                },
              })
              if (ctl.signal.aborted) continue
              if (cancelReason === "idle") continue
              if (client.closed) continue
              const acked = await client
                .interactive("ask.answer", {
                  askId: nextAsk.askId,
                  sid: nextAsk.sid,
                  answer,
                })
                .then((r) => r.ok)
                .catch(() => false)
              if (!acked) uiHooks?.showToast("Jawaban gagal dikirim ke daemon — coba lagi")
            } catch {
            } finally {
              openAskModals.delete(nextAsk.askId)
            }
            continue
          }
          break
        }
      } finally {
        modalPumpRunning = false
        if (
          !intentionalDetach &&
          uiHooks &&
          (pendingApprovalQueue.length > 0 || pendingAskQueue.length > 0)
        ) {
          pumpModals()
        }
      }
    })()
  }

  const applyLiveSummary = (live: LiveSummaryPayload): void => {
    if (live.workMode) {
      liveWorkMode = toInternalWorkMode(live.workMode)
      modeEpoch++
    }
    if (typeof live.permissionMode === "string" && live.permissionMode) {
      livePermMode = live.permissionMode.toLowerCase()
      modeEpoch++
    }
    if (Array.isArray(live.workspaceRoots)) liveWorkspaceRoots = [...live.workspaceRoots]
    if (typeof live.model === "string") modelRef.current = live.model
    if (typeof live.contextTokens === "number") liveContextTokens = live.contextTokens
    if (typeof live.contextWindow === "number" && live.contextWindow > 0) {
      liveContextWindow = live.contextWindow
    }
    if (typeof live.backgroundJobs === "number") liveBgJobs = live.backgroundJobs
    if (typeof live.toolsCount === "number" && live.toolsCount !== liveToolsCount) {
      liveToolsCount = live.toolsCount
      liveToolsArray.splice(0, liveToolsArray.length, ...makeFakeTools(liveToolsCount))
    }
    if (live.usage) liveSessionUsage = normalizeUsage(live.usage)
    if (live.runState) {
      liveRunState = {
        runId: live.runState.runId ?? null,
        status: live.runState.status ?? null,
      }
    }
    if (live.runtimeMode) liveRuntimeMode = live.runtimeMode
  }

  const syncToolsCount = (n: number): void => {
    if (n === liveToolsCount) return
    liveToolsCount = n
    liveToolsArray.splice(0, liveToolsArray.length, ...makeFakeTools(n))
  }
  void syncToolsCount

  const handleDomainEvent = (rawEv: unknown, provenance: "REPLAY" | "LIVE" | string): void => {
    if (!rawEv || typeof rawEv !== "object") return
    const ev = rawEv as DomainEvent
    const uiEv = toPresentationEvent(ev)
    try {
      presentationState = reduce(presentationState, ev, reducerDiag)
    } catch {}

    if (ev.type === "user.message") {
      liveTurnCount++
    } else if (ev.type === "tool.started") {
      liveStepCount++
    }

    if (provenance === "REPLAY") {
      if (pendingReplayCollector) {
        if (uiEv) pendingReplayCollector.events.push(uiEv)
        if (ev.type === "turn.started") {
          liveRunState = {
            runId: liveRunState.status === "RUNNING" ? liveRunState.runId : null,
            status: "RUNNING",
          }
          turnStartedForWaiter = true
        } else if (ev.type === "turn.completed") {
          liveRunState = { runId: liveRunState.runId, status: "COMPLETED" }
        } else if (ev.type === "turn.failed") {
          liveRunState = { runId: liveRunState.runId, status: "FAILED" }
        } else if (ev.type === "turn.cancelled") {
          liveRunState = { runId: liveRunState.runId, status: "INTERRUPTED" }
        } else if (ev.type === "turn.continued") {
          liveRunState = { runId: liveRunState.runId, status: "RUNNING" }
        }
        return
      }
      // Replay inkremental pasca-reconnect (tanpa pendingReplayCollector): teruskan
      // ke transkrip & selesaikan activeTurnWaiter bila turn selesai saat sempat putus.
      for (const fn of [...domainListeners]) {
        try {
          fn(ev)
        } catch {}
      }
      if (uiEv) {
        for (const fn of [...presentationListeners]) {
          try {
            fn(uiEv)
          } catch {}
        }
      }
      if (ev.type === "user.message") {
        const text = typeof ev.text === "string" ? ev.text : ""
        if (text && !consumeMatchingLocalEcho(text)) {
          uiHooks?.onRemoteUserMessage(text)
        }
      } else if (ev.type === "turn.started") {
        liveRunState = {
          runId: liveRunState.status === "RUNNING" ? liveRunState.runId : null,
          status: "RUNNING",
        }
        turnStartedForWaiter = true
        bus.emit("turn:started", {})
        uiHooks?.repaint()
      } else if (ev.type === "turn.completed") {
        settleTurnLifecycle({ kind: "completed" })
      } else if (ev.type === "turn.cancelled") {
        settleTurnLifecycle({ kind: "cancelled", message: ev.reason || "turn cancelled" })
      } else if (ev.type === "turn.failed") {
        settleTurnLifecycle({ kind: "failed", message: ev.error?.message || "turn failed" })
      } else if (ev.type === "turn.continued") {
        liveRunState = { runId: liveRunState.runId, status: "RUNNING" }
        uiHooks?.repaint()
      }
      return
    }

    // Event LIVE yang masuk di jeda boot (~50ms) sebelum Transcript/UI terpasang:
    // ikutkan ke initialReplayEvents supaya tidak pernah hilang dari transkrip awal.
    if (!uiHooks && uiEv) {
      initialReplayEvents.push(uiEv)
    }

    // Fase LIVE: untuk `turn.started`, emit `turn:started` dulu sebelum listener
    // presentasi (selaras urutan kernel → PresentationAdapter di mode standalone).
    if (ev.type === "turn.started") {
      liveRunState = {
        runId: liveRunState.status === "RUNNING" ? liveRunState.runId : null,
        status: "RUNNING",
      }
      turnStartedForWaiter = true
      turnStartUsage = { ...liveSessionUsage }
      bus.emit("turn:started", {})
    }

    // Teruskan ke listener domain & presentasi.
    for (const fn of [...domainListeners]) {
      try {
        fn(ev)
      } catch {}
    }
    if (uiEv) {
      for (const fn of [...presentationListeners]) {
        try {
          fn(uiEv)
        } catch {}
      }
    }

    switch (ev.type) {
      case "user.message": {
        const text = typeof ev.text === "string" ? ev.text : ""
        if (text && !consumeMatchingLocalEcho(text)) {
          uiHooks?.onRemoteUserMessage(text)
        }
        break
      }
      case "turn.started": {
        uiHooks?.repaint()
        break
      }
      case "tool.started": {
        bus.emit("execution:started", {})
        break
      }
      case "tool.failed":
      case "tool.denied": {
        const rawRec = ev as unknown as {
          identity?: { name?: string }
          error?: { message?: string }
          reason?: string
        }
        const name = rawRec.identity?.name ?? "tool"
        const reason = rawRec.error?.message ?? rawRec.reason ?? "error"
        bus.emit("execution:completed", {
          execution: { call: { name }, result: { isError: true, content: reason } },
        })
        break
      }
      case "context.compacted": {
        bus.emit("context:compacted", { reason: ev.reason ?? "" })
        break
      }
      case "turn.completed": {
        settleTurnLifecycle({ kind: "completed" })
        break
      }
      case "turn.cancelled": {
        settleTurnLifecycle({ kind: "cancelled", message: ev.reason || "turn cancelled" })
        break
      }
      case "turn.failed": {
        settleTurnLifecycle({ kind: "failed", message: ev.error?.message || "turn failed" })
        break
      }
      case "turn.continued": {
        liveRunState = { runId: liveRunState.runId, status: "RUNNING" }
        uiHooks?.repaint()
        break
      }
    }
  }

  const handleServerMessage = (msg: ServerMessage): void => {
    switch (msg.t) {
      case "event": {
        if (msg.sid !== currentSid) return
        if (msg.seq <= lastSeq && msg.provenance === "LIVE") return
        if (msg.seq > lastSeq) lastSeq = msg.seq
        handleDomainEvent(msg.event, msg.provenance)
        queueAck(msg.sid, msg.seq)
        return
      }
      case "tail_marker": {
        if (msg.sid !== currentSid) return
        if (msg.atSeq > lastSeq) lastSeq = msg.atSeq
        if (pendingReplayCollector && pendingReplayCollector.sid === msg.sid) {
          const collector = pendingReplayCollector
          pendingReplayCollector = null
          clearTimeout(collector.timer)
          collector.resolve()
        }
        return
      }
      case "live_delta": {
        if (msg.sid !== currentSid) return
        const data = (msg.data && typeof msg.data === "object" ? msg.data : {}) as Record<
          string,
          unknown
        >
        if (msg.kind === "text") {
          const chunk = typeof data.delta === "string" ? data.delta : ""
          if (chunk) bus.emit("provider:text", { text: chunk })
        } else if (msg.kind === "thinking") {
          const chunk = typeof data.delta === "string" ? data.delta : ""
          if (chunk) bus.emit("provider:extension", { kind: "reasoning", data: { text: chunk } })
        } else if (msg.kind === "retry") {
          bus.emit("provider:extension", { kind: "minicode:retry", data })
        } else if (msg.kind === "metrics") {
          if (typeof data.contextTokens === "number") liveContextTokens = data.contextTokens
          if (typeof data.contextWindow === "number" && data.contextWindow > 0) {
            liveContextWindow = data.contextWindow
          }
          if (typeof data.backgroundJobs === "number") liveBgJobs = data.backgroundJobs
          if (typeof data.inputTokens === "number" || typeof data.outputTokens === "number") {
            liveSessionUsage = normalizeUsage({
              inputTokens:
                typeof data.inputTokens === "number"
                  ? data.inputTokens
                  : liveSessionUsage.inputTokens,
              outputTokens:
                typeof data.outputTokens === "number"
                  ? data.outputTokens
                  : liveSessionUsage.outputTokens,
              totalTokens:
                typeof data.totalTokens === "number"
                  ? data.totalTokens
                  : liveSessionUsage.totalTokens,
              ...(typeof data.cacheReadTokens === "number"
                ? { cacheReadTokens: data.cacheReadTokens }
                : {}),
              ...(typeof data.cacheWriteTokens === "number"
                ? { cacheWriteTokens: data.cacheWriteTokens }
                : {}),
              ...(typeof data.costUsd === "number" ? { cost: data.costUsd } : {}),
            })
          }
          bus.emit("provider:extension", {
            kind: "context-window",
            data: { usedTokens: liveContextTokens, windowTokens: liveContextWindow },
          })
          uiHooks?.repaint()
        } else if (msg.kind === "notice") {
          if (typeof data.backgroundJobs === "number") liveBgJobs = data.backgroundJobs
          if (data.bgJobFinished && typeof data.bgJobFinished === "object") {
            const bj = data.bgJobFinished as { id?: unknown; code?: unknown }
            if (typeof bj.id === "string") {
              uiHooks?.showToast(
                t("tui.bgFinished", {
                  id: bj.id,
                  code: typeof bj.code === "number" ? bj.code : "?",
                }),
              )
            }
          } else if (typeof data.line === "string" && data.line.trim()) {
            bus.emit("provider:extension", { kind: "session-notice", data })
          }
          uiHooks?.repaint()
        }
        return
      }
      case "state_changed": {
        if (msg.kind === "session_state" && msg.sid === currentSid && msg.live) {
          const prevStatus = liveRunState.status
          applyLiveSummary(msg.live as LiveSummaryPayload)
          // Bila turn sebelumnya RUNNING dan state otoritatif daemon kini non-RUNNING
          // (mis. pasca forceStop rebuild yang tidak sempat memancarkan turn.cancelled),
          // lepaskan activeTurnWaiter / UI supaya TUI tidak menggantung selamanya.
          if (
            (prevStatus === "RUNNING" || (activeTurnWaiter !== null && turnStartedForWaiter)) &&
            liveRunState.status !== "RUNNING"
          ) {
            settleTurnLifecycle({
              kind:
                liveRunState.status === "COMPLETED"
                  ? "completed"
                  : liveRunState.status === "FAILED"
                    ? "failed"
                    : "cancelled",
            })
          } else {
            uiHooks?.repaint()
          }
        } else if (msg.kind === "config_changed") {
          if (msg.lang === "id" || msg.lang === "en") {
            setConfigLocale(msg.lang)
            uiHooks?.repaint()
          }
          if (msg.providersChanged) {
            void loadConfig(cwd, { allowLocal: allowLocalConfig })
              .then((fresh) => {
                cfg.providers = fresh.providers
                uiHooks?.repaint()
              })
              .catch(() => {})
          }
        }
        return
      }
      case "approval": {
        if (msg.approval.sid !== currentSid) return
        if (openApprovalModals.has(msg.approval.approvalId)) return
        pendingApprovalQueue.push(msg.approval)
        pumpModals()
        return
      }
      case "approval_settled": {
        const idx = pendingApprovalQueue.findIndex((a) => a.approvalId === msg.approvalId)
        if (idx !== -1) pendingApprovalQueue.splice(idx, 1)
        const ctl = openApprovalModals.get(msg.approvalId)
        if (ctl) {
          try {
            ctl.abort(new Error(`settled:${msg.state}`))
          } catch {}
        }
        return
      }
      case "ask": {
        if (msg.ask.sid !== currentSid) return
        if (openAskModals.has(msg.ask.askId)) return
        pendingAskQueue.push(msg.ask)
        pumpModals()
        return
      }
      case "ask_settled": {
        const idx = pendingAskQueue.findIndex((a) => a.askId === msg.askId)
        if (idx !== -1) pendingAskQueue.splice(idx, 1)
        const ctl = openAskModals.get(msg.askId)
        if (ctl) {
          try {
            ctl.abort(new Error(`settled:${msg.reason}`))
          } catch {}
        }
        return
      }
    }
  }

  let unsubClient: (() => void) | null = null
  const bindClientEvents = (c: DaemonClient): void => {
    unsubClient?.()
    unsubClient = c.on((e: ClientEvent) => {
      if (e.kind === "message") {
        handleServerMessage(e.msg)
      } else if (e.kind === "closed") {
        if (intentionalDetach || reconnecting) return
        void attemptReconnect(e.reason)
      }
    })
  }

  const attemptReconnect = async (reason: string): Promise<void> => {
    reconnecting = true
    abortAllLocalModals()
    uiHooks?.showToast("Koneksi daemon terputus — menghubungkan ulang…")
    try {
      for (let attempt = 1; attempt <= 3; attempt++) {
        if (intentionalDetach) return
        await new Promise((r) => setTimeout(r, attempt * 400))
        try {
          const relaunched = await ensureDaemonRunning({
            cwd,
            ...(opts.spawnCommand ? { spawnCommand: opts.spawnCommand } : {}),
            idleTimeoutMs: opts.idleTimeoutMs ?? DEFAULT_AUTO_DAEMON_IDLE_MS,
            extraDaemonArgs,
            requiredCapabilities: ["interactive.v2", "state_broadcast"],
            consumer,
          })
          const prevIncarnation = endpoint.incarnation
          endpoint = relaunched.endpoint
          const nextClient = await connectClient(endpoint)
          client = nextClient
          bindClientEvents(client)
          const reopen = await client.interactive("session.open", { resumeId: currentSid })
          const reopenedLive =
            reopen.ok && reopen.result ? (reopen.result as LiveSummaryPayload) : null
          if (reopenedLive) {
            applyLiveSummary(reopenedLive)
          }
          if (endpoint.incarnation !== prevIncarnation) {
            // Daemon baru (restart/crash): muat ulang replay bersih dari seq 0.
            const replay = await subscribeAndCollectReplay(currentSid)
            if (reopenedLive) applyLiveSummary(reopenedLive)
            uiHooks?.onSessionSwitched(currentSid, replay)
          } else {
            client.subscribe(currentSid, lastSeq + 1)
          }
          // Jika turn sudah selesai atau terputus selama jeda disconnect, segera
          // selesaikan activeTurnWaiter agar TUI tidak terjebak di busy selamanya.
          if (
            activeTurnWaiter !== null &&
            turnStartedForWaiter &&
            liveRunState.status !== "RUNNING"
          ) {
            settleTurnLifecycle({
              kind:
                liveRunState.status === "COMPLETED"
                  ? "completed"
                  : liveRunState.status === "FAILED"
                    ? "failed"
                    : "cancelled",
            })
          }
          uiHooks?.showToast("Terhubung kembali ke daemon")
          uiHooks?.repaint()
          return
        } catch {}
      }
      const w = activeTurnWaiter
      activeTurnWaiter = null
      w?.reject(new Error(`daemon terputus (${reason})`))
      uiHooks?.onFatalDisconnect(reason)
    } finally {
      reconnecting = false
    }
  }

  bindClientEvents(client)

  const subscribeAndCollectReplay = async (sid: string): Promise<UiPresentationEvent[]> => {
    presentationState = createInitialState(sid)
    lastSeq = 0
    lastAckSeq = -1
    pendingAckSid = null
    pendingAckSeq = -1
    const collected: UiPresentationEvent[] = []
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        if (pendingReplayCollector?.sid === sid) pendingReplayCollector = null
        resolve()
      }, REPLAY_WAIT_MS)
      timer.unref?.()
      pendingReplayCollector = { sid, events: collected, resolve, timer }
      client.subscribe(sid, 0)
    })
    return collected
  }

  initialReplayEvents = await subscribeAndCollectReplay(currentSid)
  // Re-apply authoritative runState dari session.open setelah replay agar status RUNNING
  // tetap akurat saat attach di tengah turn yang belum menulis terminal event.
  applyLiveSummary(initialLive)
  if (Array.isArray(initialLive.openApprovals)) {
    for (const a of initialLive.openApprovals) pendingApprovalQueue.push(a)
  }
  if (Array.isArray(initialLive.openAsks)) {
    for (const a of initialLive.openAsks) pendingAskQueue.push(a)
  }
  opts.onPhase?.("ready")

  // Eskalasi interrupt: Esc ke-1 → run.interrupt; Esc ke-2 dalam 4 dtk jika masih running → session.forceStop.
  let lastInterruptAt = 0

  const bridge: DaemonTuiBridge = {
    cwd,
    incarnation: endpoint.incarnation,
    versionMismatch: launched.versionMismatch,
    ...(launched.existingCoreVersion ? { existingCoreVersion: launched.existingCoreVersion } : {}),
    getSessionId: () => currentSid,
    isRemoteRunning: () => liveRunState.status === "RUNNING",
    getBackgroundJobsCount: () => liveBgJobs,
    getInitialReplayEvents: () => initialReplayEvents,
    attachUi: (hooks) => {
      uiHooks = hooks
      // Jalankan modal tertunda pada tick berikutnya supaya `app.run()` sempat
      // masuk alt-screen & memasang approvalSink sebelum promptAsk memanggil suspend().
      const modalTimer = setTimeout(() => {
        if (!intentionalDetach && uiHooks === hooks) pumpModals()
      }, 0)
      modalTimer.unref?.()
      return () => {
        clearTimeout(modalTimer)
        if (uiHooks === hooks) uiHooks = null
        abortAllLocalModals()
      }
    },
    markLocalPromptEcho: (text) => {
      const norm = normalizePromptText(text)
      if (!norm) return
      localPromptEchoQueue.push(norm)
      if (localPromptEchoQueue.length > 16) localPromptEchoQueue.shift()
    },
    requestInterruptOrForceStop: async () => {
      if (client.closed) return "idle"
      const now = Date.now()
      const shouldForce = now - lastInterruptAt < FORCE_STOP_WINDOW_MS
      lastInterruptAt = now
      if (shouldForce) {
        const res = await client
          .interactive("session.forceStop", { sid: currentSid })
          .catch(() => null)
        if (res?.ok && res.result && typeof res.result === "object") {
          const payload = res.result as { live?: LiveSummaryPayload }
          if (payload.live) applyLiveSummary(payload.live)
          return "force-stopped"
        }
      }
      const res = await client
        .control(
          "run.interrupt",
          { sid: currentSid, ...(liveRunState.runId ? { runId: liveRunState.runId } : {}) },
          `tui-int-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        )
        .catch(() => null)
      if (res?.ok) return "interrupted"
      // Bila run.interrupt ditolak karena runState belum sinkron, eskalasi ke forceStop.
      const fRes = await client
        .interactive("session.forceStop", { sid: currentSid })
        .catch(() => null)
      if (fRes?.ok && fRes.result && typeof fRes.result === "object") {
        const payload = fRes.result as { live?: LiveSummaryPayload }
        if (payload.live) applyLiveSummary(payload.live)
      }
      return "force-stopped"
    },
    switchSession: async (targetSid, switchOpts) => {
      if (client.closed) return { ok: false, error: "koneksi daemon tertutup" }
      const openPayload: Record<string, unknown> = switchOpts?.createNew
        ? { createNew: true, allowLocalConfig }
        : { resumeId: targetSid, allowLocalConfig }
      const res = await client.interactive("session.open", openPayload)
      if (!res.ok) {
        return { ok: false, error: res.refusal?.message ?? "gagal membuka sesi" }
      }
      const prevSid = currentSid
      const nextLive = (res.result ?? {}) as LiveSummaryPayload
      const nextSid = String(nextLive.sid ?? targetSid)
      if (prevSid && prevSid !== nextSid) {
        flushAck()
        try {
          client.unsubscribe(prevSid)
        } catch {}
      }
      abortAllLocalModals()
      currentSid = nextSid
      liveTurnCount = 0
      liveStepCount = 0
      const replay = await subscribeAndCollectReplay(nextSid)
      applyLiveSummary(nextLive)
      if (Array.isArray(nextLive.openApprovals)) {
        for (const a of nextLive.openApprovals) pendingApprovalQueue.push(a)
      }
      if (Array.isArray(nextLive.openAsks)) {
        for (const a of nextLive.openAsks) pendingAskQueue.push(a)
      }
      uiHooks?.onSessionSwitched(nextSid, replay, {
        ...(switchOpts?.draft !== undefined ? { draft: switchOpts.draft } : {}),
        ...(switchOpts?.notice !== undefined ? { notice: switchOpts.notice } : {}),
      })
      pumpModals()
      return { ok: true, sid: nextSid }
    },
    rewindSession: async (action, turnOrdinal) => {
      if (client.closed) return { ok: false, error: "koneksi daemon tertutup" }
      const res = await client.interactive("session.rewind", {
        sid: currentSid,
        action,
        ...(turnOrdinal !== undefined ? { turnOrdinal } : {}),
      })
      if (!res.ok) {
        return { ok: false, error: res.refusal?.message ?? "gagal rewind" }
      }
      const payload = (res.result ?? {}) as {
        branchId?: string
        prompt?: string
        restoredFiles?: string[]
        reconstructed?: boolean
      }
      return {
        ok: true,
        ...(payload.branchId ? { branchId: payload.branchId } : {}),
        ...(payload.prompt !== undefined ? { prompt: payload.prompt } : {}),
        ...(Array.isArray(payload.restoredFiles) ? { restoredFiles: payload.restoredFiles } : {}),
        ...(payload.reconstructed === true ? { reconstructed: true } : {}),
      }
    },
    contextCommand: async (arg) => {
      if (client.closed) return { ok: false, error: "koneksi daemon tertutup" }
      const res = await client.interactive("session.context", { sid: currentSid, arg })
      if (!res.ok) return { ok: false, error: res.refusal?.message ?? "gagal membaca konteks" }
      const payload = (res.result ?? {}) as { lines?: string[]; text?: string }
      const lines = Array.isArray(payload.lines)
        ? payload.lines
        : typeof payload.text === "string"
          ? payload.text.split("\n")
          : []
      return { ok: true, lines }
    },
    mcpStatusCommand: async () => {
      if (client.closed) return { ok: false, error: "koneksi daemon tertutup" }
      const res = await client.interactive("session.mcpStatus", { sid: currentSid })
      if (!res.ok) return { ok: false, error: res.refusal?.message ?? "gagal membaca status MCP" }
      const payload = (res.result ?? {}) as { lines?: string[] }
      return { ok: true, lines: Array.isArray(payload.lines) ? payload.lines : [] }
    },
    schedulerCommand: async (action) => {
      if (client.closed) return { ok: false, error: "koneksi daemon tertutup" }
      const res = await client.interactive("scheduler.action", { sid: currentSid, action })
      if (!res.ok) return { ok: false, error: res.refusal?.message ?? "gagal memanggil scheduler" }
      const payload = (res.result ?? {}) as { lines?: string[] }
      return { ok: true, lines: Array.isArray(payload.lines) ? payload.lines : [] }
    },
    syncProviders: async () => {
      if (client.closed) return { ok: false, error: "koneksi daemon tertutup" }
      const res = await client.interactive(
        "config.save",
        { action: "provider.sync" },
        undefined,
        60_000,
      )
      if (!res.ok)
        return { ok: false, error: res.refusal?.message ?? "gagal sinkronisasi provider" }
      const payload = (res.result ?? {}) as {
        updated?: Array<{ id: string; from: number; to: number }>
        failed?: Array<{ id: string; reason: string }>
      }
      return {
        ok: true,
        updated: payload.updated ?? [],
        failed: payload.failed ?? [],
      }
    },
    saveLang: async (lang) => {
      if (client.closed) return
      await client.interactive("config.save", { action: "lang", lang }).catch(() => {})
    },
    setModel: async (model) => {
      modelRef.current = model
      if (client.closed) return
      const res = await client
        .interactive("model.set", { sid: currentSid, model })
        .catch(() => null)
      if (res?.ok && res.result) {
        applyLiveSummary(res.result as LiveSummaryPayload)
        uiHooks?.repaint()
      }
    },
    listSessions: async () => {
      if (client.closed) return { hosted: [], stored: [] }
      const res = await client.interactive("session.listAll", {})
      if (!res.ok || !res.result || typeof res.result !== "object") {
        return { hosted: [], stored: [] }
      }
      const p = res.result as { hosted?: unknown[]; stored?: unknown[] }
      return {
        hosted: (Array.isArray(p.hosted) ? p.hosted : []) as Array<{
          sid: string
          runStatus?: string | null
        }>,
        stored: (Array.isArray(p.stored) ? p.stored : []) as Awaited<
          ReturnType<DaemonTuiBridge["listSessions"]>
        >["stored"],
      }
    },
    detach: async () => {
      const wasRunning = liveRunState.status === "RUNNING"
      const sid = currentSid
      intentionalDetach = true
      abortAllLocalModals()
      flushAck()
      if (pendingReplayCollector) {
        clearTimeout(pendingReplayCollector.timer)
        pendingReplayCollector.resolve()
        pendingReplayCollector = null
      }
      if (activeTurnWaiter) {
        const w = activeTurnWaiter
        activeTurnWaiter = null
        w.resolve()
      }
      unsubClient?.()
      unsubClient = null
      try {
        if (!client.closed) client.close("cli-tui-detach")
      } catch {}
      return { wasRunning, sid }
    },
  }

  const workModeControl: WorkModeControl = {
    getWorkMode: () => liveWorkMode,
    setWorkMode: (wm) => {
      const prev = liveWorkMode
      if (client.closed) {
        // Tanpa efek tapi juga tanpa penjelasan = user menekan Shift+Tab sia-sia.
        uiHooks?.showToast("Gagal mengubah WorkMode — koneksi daemon terputus")
        return
      }
      const epoch = ++modeEpoch
      liveWorkMode = wm
      const rollback = (reason: string): void => {
        if (!shouldApplyModeRollback(epoch, modeEpoch)) {
          // Nilai otoritatif yang lebih baru sudah masuk (broadcast/sesi lain):
          // menulis `prev` di sini justru menimpanya (audit W2).
          uiHooks?.showToast(`${reason} — mode mengikuti nilai terbaru dari daemon`)
          uiHooks?.repaint()
          return
        }
        liveWorkMode = prev
        uiHooks?.showToast(reason)
        uiHooks?.repaint()
      }
      void client
        .interactive("mode.set", {
          sid: currentSid,
          workMode: wm === "EXECUTE" ? "BUILD" : "DISCUSS",
        })
        .then((res) => {
          if (res.ok && res.result) {
            applyLiveSummary(res.result as LiveSummaryPayload)
            uiHooks?.repaint()
          } else {
            rollback("Gagal mengubah WorkMode — daemon menolak perubahan")
          }
        })
        .catch(() => {
          rollback("Gagal mengubah WorkMode — koneksi daemon terputus")
        })
    },
  }

  const permissions: PermissionControl = {
    getMode: () => livePermMode as ReturnType<PermissionControl["getMode"]>,
    setMode: (pm) => {
      const prev = livePermMode
      if (client.closed) {
        uiHooks?.showToast("Gagal mengubah PermissionMode — koneksi daemon terputus")
        return
      }
      const epoch = ++modeEpoch
      livePermMode = pm
      const rollback = (reason: string): void => {
        if (!shouldApplyModeRollback(epoch, modeEpoch)) {
          uiHooks?.showToast(`${reason} — mode mengikuti nilai terbaru dari daemon`)
          uiHooks?.repaint()
          return
        }
        livePermMode = prev
        uiHooks?.showToast(reason)
        uiHooks?.repaint()
      }
      void client
        .interactive("mode.set", { sid: currentSid, permissionMode: pm })
        .then((res) => {
          if (res.ok && res.result) {
            applyLiveSummary(res.result as LiveSummaryPayload)
            uiHooks?.repaint()
          } else {
            rollback("Gagal mengubah PermissionMode — daemon menolak perubahan")
          }
        })
        .catch(() => {
          rollback("Gagal mengubah PermissionMode — koneksi daemon terputus")
        })
    },
    getRestrictBash: () => false,
    getWorkspaceRoots: () => liveWorkspaceRoots,
  }

  const sessionShim = {
    events: bus,
    get state() {
      return {
        history: [],
        turnCount: liveTurnCount,
        stepCount: liveStepCount,
      }
    },
    get contextTokens() {
      return liveContextTokens
    },
    steer: (text: string): boolean => {
      if (liveRunState.status !== "RUNNING" || client.closed) return false
      // `Session.steer` tidak memancarkan `user.message` lewat PresentationAdapter;
      // jangan isi `localPromptEchoQueue` agar tidak menelan prompt identik di turn berikutnya.
      void client.interactive("turn.steer", { sid: currentSid, text }).catch(() => {})
      return true
    },
  } as unknown as Session

  const usageCollector = {
    get: (): Usage => ({
      inputTokens: Math.max(0, liveSessionUsage.inputTokens - turnStartUsage.inputTokens),
      outputTokens: Math.max(0, liveSessionUsage.outputTokens - turnStartUsage.outputTokens),
      totalTokens: Math.max(0, liveSessionUsage.totalTokens - turnStartUsage.totalTokens),
      ...(liveSessionUsage.cost !== undefined && turnStartUsage.cost !== undefined
        ? { cost: Math.max(0, liveSessionUsage.cost - turnStartUsage.cost) }
        : {}),
    }),
    getSession: (): Usage => ({ ...liveSessionUsage }),
    reset: () => {
      turnStartUsage = { ...liveSessionUsage }
    },
    modelUsed: () => ({ effective: modelRef.current }),
  } as unknown as CliSession["usage"]

  const startupNotices: string[] = [...(initialLive.startupNotices ?? [])]
  if (launched.versionMismatch) {
    startupNotices.push(
      `[daemon] versi daemon aktif (${launched.existingCoreVersion ?? "?"}) berbeda — restart setelah turn selesai`,
    )
  }

  const daemonCliSession: CliSession = {
    cfg,
    cwd,
    get sessionId() {
      return currentSid
    },
    bootId: `daemon-tui-${process.pid}`,
    writerEpoch: 0,
    isWriterStale: () => false,
    writerStaleNote: () => "",
    session: sessionShim,
    usage: usageCollector,
    modelRef,
    effectiveInitialModel: modelRef.current ?? "",
    effectiveMaxSteps: () => 0,
    contextWindowTokens: liveContextWindow || undefined,
    getContextWindowTokens: () => liveContextWindow || 128_000,
    allowLocalConfig,
    get permissionMode() {
      return livePermMode
    },
    get workMode() {
      return liveWorkMode
    },
    workModeControl,
    sessionTools: liveToolsArray,
    allLoadedSkills: loadedSkills,
    memoryHits: 0,
    checkpointFailures: () => [],
    pendingCheckpointCount: () => 0,
    effectiveTimeoutMs: 0,
    detachSimple: () => {},
    uiState: new UiSessionState(),
    persistCurrent: async () => {},
    runPromptWithVerify: async (prompt: string, signal?: AbortSignal) => {
      if (client.closed) throw new Error("koneksi daemon tertutup")
      bridge.markLocalPromptEcho(prompt)
      turnStartedForWaiter = false
      let waiterSettled = false
      const turnDone = new Promise<void>((resolve, reject) => {
        activeTurnWaiter = {
          resolve: () => {
            waiterSettled = true
            resolve()
          },
          reject: (err) => {
            waiterSettled = true
            reject(err)
          },
        }
      })
      // Pasang noop catch agar rejection cepat (turn gagal sebelum reply `turn.submit`
      // tiba) tidak pernah memicu unhandledRejection bila kita throw lebih dulu.
      turnDone.catch(() => {})
      const onAbort = () => {
        void bridge.requestInterruptOrForceStop()
      }
      if (signal) {
        if (signal.aborted) {
          activeTurnWaiter = null
          removeLocalPromptEcho(prompt)
          throw new AgentError("aborted", "aborted")
        }
        signal.addEventListener("abort", onAbort, { once: true })
      }
      try {
        const res = await client.interactive("turn.submit", {
          sid: currentSid,
          prompt,
          ...(opts.autonomous ? { autonomous: true } : {}),
        })
        if (!res.ok) {
          activeTurnWaiter = null
          removeLocalPromptEcho(prompt)
          throw new Error(res.refusal?.message ?? "gagal mengirim prompt ke daemon")
        }
        const payload = res.result as { mentionNotes?: string[] } | undefined
        if (Array.isArray(payload?.mentionNotes) && payload.mentionNotes.length > 0) {
          for (const note of payload.mentionNotes) {
            bus.emit("provider:extension", {
              kind: "session-notice",
              data: { line: `[@mention] ${note}` },
            })
          }
        }
        // Jangan timpa kembali ke RUNNING jika event terminal sudah lebih dulu tiba
        // pada koneksi TCP sebelum balasan RPC `turn.submit` selesai diproses.
        if (!waiterSettled) {
          liveRunState = {
            runId: liveRunState.status === "RUNNING" ? liveRunState.runId : null,
            status: "RUNNING",
          }
          uiHooks?.repaint()
        }
        await turnDone
      } catch (err) {
        if (!waiterSettled) removeLocalPromptEcho(prompt)
        throw err
      } finally {
        if (signal) signal.removeEventListener("abort", onAbort)
        activeTurnWaiter = null
        turnStartedForWaiter = false
      }
      return { outcome: "completed" as const }
    },
    runState: () => ({ ...liveRunState }),
    // Sengaja `undefined`: TUI thin client TIDAK memiliki run — tutup terminal = detach aman.
    finalizeRunOnSignal: undefined,
    getLastVerifyResult: () => null,
    permissions,
    close: async () => {
      await bridge.detach()
    },
    getShadowDiagnostics: () => ({
      divergence: 0,
      unsupportedProjection: 0,
      ...reducerDiag,
    }),
    expandContent: () => [],
    expandAllContent: () => [],
    getPresentationSnapshot: () => toUiSnapshot(presentationState),
    onPresentationEvent: (handler) => {
      presentationListeners.add(handler)
      return () => presentationListeners.delete(handler)
    },
    onDomainEvent: (handler) => {
      domainListeners.add(handler)
      return () => domainListeners.delete(handler)
    },
    productionScheduler: {
      enabled: initialLive.schedulerEnabled === true,
      isActive: () => false,
      fire: async () => null,
      stop: async () => {},
      getTrigger: () => null,
    } as unknown as CliSession["productionScheduler"],
    productionRuntime: null as unknown as CliSession["productionRuntime"],
    get runtimeMode() {
      return liveRuntimeMode
    },
    executionRunner: null as unknown as CliSession["executionRunner"],
    startupRecovery: null,
    schedulerObservability: new SchedulerObservability(),
    adoption: null,
    startupNotices,
    daemonBridge: bridge,
  }

  return daemonCliSession
}
