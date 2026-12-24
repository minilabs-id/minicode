// Komposisi aksi interaktif daemon untuk konsumen Desktop (Electrobun).
//
// Ditempatkan di `cli/commands/` (L1) supaya boleh menyusun `CliSession`,
// config, provider, rewind, dan TaskStore tanpa melanggar batas lapisan
// `src/daemon` maupun `src/ui`. Tidak memanggil `console.*` / `stdout` /
// `stderr` agar inventaris writer tetap 0.

import { statSync } from "node:fs"
import { join as joinPath, resolve as resolvePath } from "node:path"
import { expandMentions } from "../../src/app/mentions.ts"
import { reloadProviders } from "../../src/app/provider-layer.ts"
import {
  isLocalConfigProvider,
  loadConfig,
  loadLang,
  type ProviderEntry,
  saveLang,
  updateConfigAtomic,
} from "../../src/config.ts"
import type { HostedSessionInfo } from "../../src/daemon/control.ts"
import { discover } from "../../src/daemon/discovery.ts"
import type { SessionFeed } from "../../src/daemon/feed.ts"
import { createStoreFeed } from "../../src/daemon/feed.ts"
import type { DaemonHost } from "../../src/daemon/host.ts"
import type { InteractiveActions, InteractiveHandlerResult } from "../../src/daemon/interactive.ts"
import type { LiveDeltaKind, RefusalBody } from "../../src/daemon/protocol.ts"
import { homeDir } from "../../src/lib/db-path.ts"
import { deleteSecret } from "../../src/lib/keystore.ts"
import type { PermissionMode } from "../../src/policy/permission.ts"
import { canAlwaysForCall } from "../../src/policy/permission.ts"
import { DURABILITY } from "../../src/presentation/events.ts"
import { detectModels } from "../../src/providers/detect.ts"
import { effortOptionsForModel } from "../../src/providers/effort.ts"
import {
  mergeDiscoveredCapacity,
  refreshProviderModels,
  removeProvider,
  resolveDetectApiKey,
  saveProvider,
} from "../../src/providers/provision.ts"
import type { RuntimeProductionMode } from "../../src/runtime/production-execution.ts"
import { describeSessionHolder, isProcessAlive } from "../../src/session/authority.ts"
import { markerObject } from "../../src/session/blobs.ts"
import { resolveSessionDisplayTarget } from "../../src/session/identity.ts"
import { localProviderSummaries } from "../../src/session/local-meta.ts"
import {
  deleteSessionPermanently,
  getSessionTitle,
  listRunningSessionsReadOnly,
  listSessionRuns,
  listSessionSummaries,
  listSessionTurnMetadataWindow,
  loadSession,
  loadSessionUsageSummary,
  resolveUserTurnBoundary,
  resolveUserTurnBoundaryByOrdinal,
  saveSessionModel,
  setSessionFlags,
  setSessionTitle,
} from "../../src/session/persistence.ts"
import {
  listUserTurns,
  readRewindRecord,
  restoreRewindTarget,
  rewindToTurn,
} from "../../src/session/rewind.ts"
import { normalizeUserSessionTitle } from "../../src/session/title.ts"
import { clearWorkspaceFilesCache, listWorkspaceFiles } from "../../src/session/workspace-files.ts"
import { readActiveSessionAuthoritiesReadOnly, TaskStore } from "../../src/task/store.ts"
import { listBackgroundJobs } from "../../src/tools/bash.ts"
import { currentLocale, setConfigLocale, t } from "../../src/ui/i18n/locale.ts"
import { displayWorkMode, parseWorkModeValue } from "../args.ts"
import { persistModelChoice } from "../commands.ts"
import type { CliSession } from "../setup.ts"

export interface DaemonInteractiveContext {
  cwd: string | undefined
  allowLocalConfig: boolean
  runtimeMode: RuntimeProductionMode
  schedulerEnabled: boolean
  defaultWorkMode: "DISCUSS" | "EXECUTE"
  workModeExplicit: boolean
  verify: boolean
  autonomous: boolean
  takeover: boolean
  timeoutMs?: number
  wallTimeoutMs?: number
  maxEpochs?: number
  maxCostHour?: number
  feeds: Map<string, SessionFeed>
  hosted: Map<string, HostedSessionInfo>
  getHost: () => DaemonHost | null
  /** Ambil sesi ter-mount berdasarkan `sid` (atau sesi default terbaru bila `sid` absen). */
  getSession: (sid?: string) => CliSession | null
  /** Daftar semua sesi yang sedang ter-mount di pool daemon (Phase B). */
  getAllSessions?: () => CliSession[]
  /** Tandai sesi ter-mount sebagai baru dipakai (untuk LRU pool). */
  touchSession?: (sid: string) => void
  /** Evict satu sesi IDLE terlama bila pool penuh; mengembalikan true bila ada yang ditutup. */
  evictIdleSession?: (excludeSid?: string) => Promise<boolean>
  /** Kapasitas maksimal sesi ter-mount serentak (default 6). */
  maxMountedSessions?: number
  isRunning: (sid?: string) => boolean
  /**
   * Tunggu singkat bila turn sudah selesai (`runState().status !== "RUNNING"`) namun
   * proses persist/checkpoint di blok `finally` masih menyelesaikan penulisan (menghilangkan
   * jendela race ~300ms pasca `turn.completed`).
   */
  waitIfSettling?: (sid?: string) => Promise<void>
  buildSession: (opts: {
    sessionId: string
    resumeId?: string
    workMode?: "DISCUSS" | "EXECUTE"
    workModeExplicit?: boolean
    permissionMode?: string
    modelOverride?: string
    allowLocalConfig?: boolean
    takeover?: boolean
  }) => Promise<CliSession>
  mountSession: (session: CliSession) => void
  closeSession: (opts?: { sid?: string; keepSharedSubprocesses?: boolean }) => Promise<void>
  startTurn: (session: CliSession, prompt: string, autonomousPrompt: boolean) => boolean
  forceStopRun?: (sid: string) => Promise<{ forced: boolean; recovered: boolean }>
}

function resolveRequestedWorkMode(raw: unknown): "DISCUSS" | "EXECUTE" | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined
  if (raw.trim().toUpperCase() === "EXECUTE") return "EXECUTE"
  return parseWorkModeValue(raw)
}

function ok(result: unknown): InteractiveHandlerResult {
  return { ok: true, result }
}

function err(
  code: Extract<InteractiveHandlerResult, { ok: false }>["code"],
  message: string,
  detail?: RefusalBody["detail"],
): InteractiveHandlerResult {
  return detail ? { ok: false, code, message, detail } : { ok: false, code, message }
}

const MAX_HISTORY_TOOL_CONTENT_CHARS = 1_024
const MAX_HISTORY_TOOL_ARG_STR_CHARS = 512
const PRIORITY_TOOL_ARG_KEYS = new Set([
  "path",
  "file_path",
  "filePath",
  "filepath",
  "command",
  "cmd",
  "pattern",
  "query",
  "url",
  "label",
  "intent",
  "description",
  "target",
  "old_path",
  "new_path",
  "from",
  "to",
])

/**
 * Ringkas argumen tool call untuk proyeksi histori UI agar isi file puluhan KB
 * (mis. `write_file.content`) tidak membesarkan frame IPC hingga menabrak batas 8 MiB.
 */
function compactToolCallArgsForHistory(raw: unknown): unknown {
  if (typeof raw === "string") {
    if (raw.length <= MAX_HISTORY_TOOL_CONTENT_CHARS) return raw
    try {
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return JSON.stringify(compactToolCallArgsForHistory(parsed))
      }
    } catch {}
    return raw.slice(0, MAX_HISTORY_TOOL_CONTENT_CHARS)
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw
  const out: Record<string, unknown> = {}
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof val === "string") {
      if (PRIORITY_TOOL_ARG_KEYS.has(key)) {
        out[key] =
          val.length > MAX_HISTORY_TOOL_ARG_STR_CHARS
            ? val.slice(0, MAX_HISTORY_TOOL_ARG_STR_CHARS)
            : val
      } else if (val.length <= 200) {
        out[key] = val
      } else {
        out[key] = `${val.slice(0, 180)}…`
      }
    } else if (typeof val === "number" || typeof val === "boolean" || val === null) {
      out[key] = val
    }
  }
  return out
}

/**
 * Proyeksi ringkas pesan untuk `session.history` Desktop:
 * - Gambar tidak dikirim sebagai base64 multi-MB (UI hanya merender `[image]`).
 * - Output mentah `role === "tool"` dan argumen tool call besar dipangkas agar
 *   frame TCP selalu jauh di bawah `MAX_FRAME_BYTES` (8 MiB) dan cepat di-parse.
 */
function sanitizeJsonMessages(messages: readonly unknown[]): unknown[] {
  return messages.map((msg) => {
    if (!msg || typeof msg !== "object") return msg
    const rec = msg as Record<string, unknown>
    const next: Record<string, unknown> = { ...rec }

    if (rec.role === "tool" && typeof rec.content === "string") {
      if (rec.content.length > MAX_HISTORY_TOOL_CONTENT_CHARS) {
        next.content = `${rec.content.slice(0, MAX_HISTORY_TOOL_CONTENT_CHARS)}…`
      }
      return next
    }

    const topMarker = markerObject(rec.content)
    if (topMarker) {
      next.content = [
        {
          type: "image",
          mime: topMarker.mime,
          mimeType: topMarker.mime,
          ...(typeof topMarker.bytes === "number" ? { sizeBytes: topMarker.bytes } : {}),
        },
      ]
    } else if (Array.isArray(rec.content)) {
      next.content = rec.content.map((part) => {
        if (!part || typeof part !== "object") return part
        const marker = markerObject(part)
        if (marker) {
          return {
            type: "image",
            mime: marker.mime,
            mimeType: marker.mime,
            ...(typeof marker.bytes === "number" ? { sizeBytes: marker.bytes } : {}),
          }
        }
        const p = part as Record<string, unknown>
        if (p.type === "image") {
          const mime =
            typeof p.mime === "string"
              ? p.mime
              : typeof p.mimeType === "string"
                ? p.mimeType
                : "image/png"
          return {
            type: "image",
            mime,
            mimeType: mime,
            ...(p.data instanceof Uint8Array ? { sizeBytes: p.data.byteLength } : {}),
          }
        }
        return p
      })
    }

    if (Array.isArray(rec.toolCalls) && rec.toolCalls.length > 0) {
      next.toolCalls = rec.toolCalls.map((tc) => {
        if (!tc || typeof tc !== "object") return tc
        const call = tc as Record<string, unknown>
        return {
          ...call,
          ...(call.arguments !== undefined
            ? { arguments: compactToolCallArgsForHistory(call.arguments) }
            : {}),
          ...(call.input !== undefined ? { input: compactToolCallArgsForHistory(call.input) } : {}),
          ...(call.args !== undefined ? { args: compactToolCallArgsForHistory(call.args) } : {}),
        }
      })
    }

    return next
  })
}

export function liveSessionSummary(session: CliSession, host: DaemonHost | null) {
  const pm = session.permissions?.getMode() ?? session.permissionMode
  const title = getSessionTitle(session.sessionId, session.cwd)
  const bgJobs = listBackgroundJobs(session.sessionId).reduce((n, j) => (j.done ? n : n + 1), 0)
  return {
    sid: session.sessionId,
    ...(title ? { title } : {}),
    cwd: session.cwd ?? process.cwd(),
    workMode: displayWorkMode(session.workMode),
    permissionMode: pm,
    workspaceRoots: session.permissions?.getWorkspaceRoots?.() ?? [],
    model: session.modelRef.current ?? session.effectiveInitialModel,
    contextTokens: session.session.contextTokens,
    contextWindow: session.getContextWindowTokens?.() ?? session.contextWindowTokens ?? 0,
    usage: session.usage.getSession(session.modelRef.current),
    runState: session.runState(),
    toolsCount: session.sessionTools.length,
    backgroundJobs: bgJobs,
    runtimeMode: session.runtimeMode,
    schedulerEnabled: session.productionScheduler.enabled,
    openApprovals: host ? host.approvals.listOpen(session.sessionId) : [],
    openAsks: host ? host.asks.listOpen(session.sessionId) : [],
    startupNotices: session.startupNotices ?? [],
  }
}

/** Bangun `SessionFeed` dengan saluran durable + delta ephemeral live. */
export function buildHostedSessionFeed(session: CliSession, cwd: string | undefined): SessionFeed {
  const durable = createStoreFeed(session.sessionId, cwd)
  return {
    sid: session.sessionId,
    hosted: true,
    head: durable.head,
    frontiers: durable.frontiers,
    readRange: durable.readRange,
    liveSubscribe: (fn) =>
      session.onDomainEvent((event) => {
        if (!DURABILITY[event.type]?.durable) return
        fn(event)
      }),
    liveDeltaSubscribe: (fn) => {
      let lastCtxTokens: number | undefined
      let lastCtxWindow: number | undefined
      const emitCumulativeMetrics = (extra?: Record<string, unknown>) => {
        const usage = session.usage.getSession(session.modelRef.current)
        const ctxTokens =
          typeof extra?.contextTokens === "number"
            ? extra.contextTokens
            : (lastCtxTokens ?? session.session.contextTokens)
        const ctxWindow =
          typeof extra?.contextWindow === "number" && extra.contextWindow > 0
            ? extra.contextWindow
            : (lastCtxWindow ??
              session.getContextWindowTokens?.() ??
              session.contextWindowTokens ??
              0)
        lastCtxTokens = ctxTokens
        if (ctxWindow > 0) lastCtxWindow = ctxWindow
        fn({
          kind: "metrics",
          data: {
            contextTokens: ctxTokens,
            contextWindow: ctxWindow,
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens,
            totalTokens: usage.totalTokens,
            ...(usage.cacheReadTokens !== undefined
              ? { cacheReadTokens: usage.cacheReadTokens }
              : {}),
            ...(usage.cacheWriteTokens !== undefined
              ? { cacheWriteTokens: usage.cacheWriteTokens }
              : {}),
            ...(usage.cost !== undefined ? { costUsd: usage.cost } : {}),
            backgroundJobs: listBackgroundJobs(session.sessionId).reduce(
              (n, j) => (j.done ? n : n + 1),
              0,
            ),
            ...(extra ?? {}),
          },
        })
      }

      const offDomain = session.onDomainEvent((event) => {
        if (event.type === "model.delta") {
          fn({ kind: "text", data: { turnId: event.turnId, delta: event.delta } })
        } else if (event.type === "reasoning.delta") {
          fn({ kind: "thinking", data: { turnId: event.turnId, delta: event.delta } })
        } else if (event.type === "tool.progress") {
          fn({
            kind: "progress",
            data: {
              turnId: event.turnId,
              toolCallId: event.toolCallId,
              message: event.message,
            },
          })
        } else if (event.type === "context.window") {
          emitCumulativeMetrics({
            contextTokens: event.usedTokens,
            contextWindow: event.windowTokens,
            ...(event.percent !== undefined ? { percent: event.percent } : {}),
            ...(event.costUsd !== undefined ? { costUsd: event.costUsd } : {}),
          })
        } else if (
          event.type === "turn.completed" ||
          event.type === "turn.failed" ||
          event.type === "turn.cancelled" ||
          event.type === "turn.continued" ||
          event.type === "context.compacted"
        ) {
          emitCumulativeMetrics({
            contextTokens: session.session.contextTokens,
            contextWindow: session.getContextWindowTokens?.() ?? session.contextWindowTokens ?? 0,
          })
        }
      })
      const offExt = session.session.events.on(
        "provider:extension",
        (ev: { kind?: unknown; data?: unknown; forwardedChild?: unknown }) => {
          if (ev?.forwardedChild != null) return
          if (ev?.kind === "context-window") {
            const d = ev.data as { usedTokens?: unknown; windowTokens?: unknown } | undefined
            emitCumulativeMetrics({
              ...(typeof d?.usedTokens === "number" ? { contextTokens: d.usedTokens } : {}),
              ...(typeof d?.windowTokens === "number" && d.windowTokens > 0
                ? { contextWindow: d.windowTokens }
                : {}),
            })
            return
          }
          if (ev?.kind === "usage") {
            // `session.usage` sudah mengakumulasi snapshot step secara sinkron di bus yang sama;
            // teruskan ringkasan kumulatif sesi + biaya supaya footer Desktop akurat lintas turn.
            emitCumulativeMetrics()
            return
          }
          let kind: LiveDeltaKind | null = null
          if (ev?.kind === "minicode:retry") kind = "retry"
          else if (ev?.kind === "session-notice") kind = "notice"
          else if (ev?.kind === "minicode:attempt") kind = "attempt"
          if (!kind) return
          fn({ kind, data: ev.data ?? {} })
        },
      )
      return () => {
        offDomain()
        offExt()
      }
    },
  }
}

/** Bangun `HostedSessionInfo` live dari `CliSession`. */
export function buildHostedSessionInfo(
  session: CliSession,
  durable: SessionFeed,
  cwd: string | undefined,
): HostedSessionInfo {
  return {
    sid: session.sessionId,
    hosted: true,
    writerEpoch: session.writerEpoch,
    get runId() {
      return session.runState().runId
    },
    get runStatus() {
      return session.runState().status
    },
    presentationHead: durable.head(),
    get workMode() {
      return displayWorkMode(session.workMode)
    },
    get backgroundJobs() {
      return listBackgroundJobs(session.sessionId).reduce((n, j) => (j.done ? n : n + 1), 0)
    },
    get schedulerActive() {
      return session.productionScheduler.enabled && session.productionScheduler.isActive()
    },
    get recoveryStatus() {
      try {
        const runs = listSessionRuns(session.sessionId, cwd)
        const last = runs[runs.length - 1]
        return last?.recovery_status ?? null
      } catch {
        return null
      }
    },
  }
}

export interface StoredSessionOwnerInfo {
  source: "daemon" | "cli"
  pid: number
  alive: boolean
  running: boolean
  runId?: string | null
  staleDeadLease?: boolean
}

/** Buat handler operasi interaktif daemon untuk desktop client. */
function mapStoredSessionSummary(
  s: {
    id: string
    created_at: number
    updated_at: number
    cwd: string
    title?: string
    preview: string
    pinned?: boolean
    archived?: boolean
    turnCount: number
    hasContent: boolean
  },
  activeOwner?: StoredSessionOwnerInfo,
) {
  return {
    sid: s.id,
    createdAt: s.created_at,
    updatedAt: s.updated_at,
    cwd: s.cwd,
    hasContent: s.hasContent,
    ...(s.title ? { title: s.title } : {}),
    ...(s.preview ? { preview: s.preview } : {}),
    ...(s.pinned ? { pinned: true } : {}),
    ...(s.archived ? { archived: true } : {}),
    turnCount: s.turnCount,
    ...(activeOwner ? { activeOwner } : {}),
  }
}

function statFileStamp(path: string): string {
  try {
    const st = statSync(path)
    return `${st.mtimeMs}:${st.size}`
  } catch {
    return "missing"
  }
}

export function createDaemonInteractiveActions(dctx: DaemonInteractiveContext): InteractiveActions {
  // Serialisasi pembukaan/penutupan sesi agar dua request bersamaan tidak balapan.
  let sessionLock: Promise<void> = Promise.resolve()
  const withSessionLock = async <T>(fn: () => Promise<T>): Promise<T> => {
    const prev = sessionLock
    let release!: () => void
    sessionLock = new Promise<void>((r) => {
      release = r
    })
    await prev
    try {
      return await fn()
    } finally {
      release()
    }
  }

  let workspaceRootsMutation: Promise<void> = Promise.resolve()
  // Kunci per-sid selama `submitTurn` melakukan `await expandMentions` agar
  // dua submit paralel pada sesi yang sama tidak sama-sama lolos cek `isRunning`.
  const submittingSids = new Set<string>()
  // Idempotency `turn.submit`: kunci → hasil acceptance. Client yang retry submit
  // ambigu (respons hilang di tengah jaringan) tidak menduplikasi turn.
  const submitIdempotency = new Map<string, { at: number; sid: string; mentionNotes?: string[] }>()
  const SUBMIT_IDEMPOTENCY_TTL_MS = 10 * 60_000
  const SUBMIT_IDEMPOTENCY_CAP = 64
  const rememberSubmitIdempotency = (
    key: string,
    entry: { sid: string; mentionNotes?: string[] },
  ): void => {
    const now = Date.now()
    for (const [k, v] of submitIdempotency) {
      if (now - v.at > SUBMIT_IDEMPOTENCY_TTL_MS) submitIdempotency.delete(k)
    }
    while (submitIdempotency.size >= SUBMIT_IDEMPOTENCY_CAP) {
      const oldest = submitIdempotency.keys().next().value
      if (oldest === undefined) break
      submitIdempotency.delete(oldest)
    }
    submitIdempotency.set(key, { at: now, ...entry })
  }

  const broadcastSessionState = (session: CliSession | null): void => {
    const host = dctx.getHost()
    if (!host || !session) return
    host.server.broadcastState({
      kind: "session_state",
      sid: session.sessionId,
      live: liveSessionSummary(session, host),
    })
  }

  let storedListCache: {
    stamp: string
    rows: ReturnType<typeof mapStoredSessionSummary>[]
  } | null = null
  const buildSessionsListStamp = (
    authorities: ReturnType<typeof readActiveSessionAuthoritiesReadOnly>,
    runningBySid: ReturnType<typeof listRunningSessionsReadOnly>,
  ): string => {
    const root = joinPath(dctx.cwd ?? process.cwd(), ".minicode")
    const hostedPart = [...dctx.hosted.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([sid, h]) => `${sid}:${h.hosted ? 1 : 0}:${h.runStatus ?? ""}:${h.runId ?? ""}`)
      .join(",")
    const authPart = [...authorities]
      .sort((a, b) => a.sessionId.localeCompare(b.sessionId))
      .map((a) => `${a.sessionId}:${a.ownerPid}:${isProcessAlive(a.ownerPid) ? 1 : 0}`)
      .join(",")
    const runningPart = [...runningBySid.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([sid, r]) => `${sid}:${r.runId ?? ""}`)
      .join(",")
    return [
      statFileStamp(joinPath(root, "sessions.db")),
      statFileStamp(joinPath(root, "sessions.db-wal")),
      statFileStamp(joinPath(root, "tasks.db")),
      statFileStamp(joinPath(root, "tasks.db-wal")),
      hostedPart,
      authPart,
      runningPart,
    ].join("|")
  }
  const invalidateStoredListCache = (): void => {
    storedListCache = null
  }

  const broadcastSessionsChanged = (activeSid?: string | null): void => {
    invalidateStoredListCache()
    const host = dctx.getHost()
    if (!host) return
    host.server.broadcastState({
      kind: "sessions_changed",
      activeSid: activeSid !== undefined ? activeSid : (dctx.getSession()?.sessionId ?? null),
    })
  }

  const broadcastConfigChanged = (opts: { lang?: string; providersChanged?: boolean }): void => {
    const host = dctx.getHost()
    if (!host) return
    host.server.broadcastState({
      kind: "config_changed",
      ...opts,
    })
  }

  const allMountedSessions = (): CliSession[] => {
    if (dctx.getAllSessions) return dctx.getAllSessions()
    const single = dctx.getSession()
    return single ? [single] : []
  }

  const resolveMountedTarget = (
    args: Record<string, unknown>,
  ): { ok: true; session: CliSession } | { ok: false; res: InteractiveHandlerResult } => {
    const reqSid = typeof args.sid === "string" && args.sid.trim() ? args.sid.trim() : undefined
    const target = dctx.getSession(reqSid)
    if (target) return { ok: true, session: target }
    if (allMountedSessions().length === 0) {
      return {
        ok: false,
        res: err("NOT_FOUND", "belum ada sesi aktif — panggil session.open dulu"),
      }
    }
    return {
      ok: false,
      res: err("SESSION_MISMATCH", "sid tidak cocok dengan sesi aktif daemon"),
    }
  }

  // Deteksi perubahan config/state eksternal (mis. user mengubah provider/model/bahasa via CLI)
  // lewat stempel mtime murah agar daemon selalu sinkron tanpa restart.
  let lastConfigStamp = ""
  let lastStateStamp = ""
  const syncExternalConfigIfChanged = async (): Promise<void> => {
    const homeMinicode = joinPath(homeDir(), ".minicode")
    const globalCfg = joinPath(homeMinicode, "config.json")
    const localCfg = dctx.allowLocalConfig
      ? resolvePath(dctx.cwd ?? process.cwd(), ".minicode", "config.json")
      : ""
    const stateFile = joinPath(homeMinicode, "state.json")
    const nextCfgStamp = `${statFileStamp(globalCfg)}|${localCfg ? statFileStamp(localCfg) : ""}`
    const nextStateStamp = statFileStamp(stateFile)

    let cfgChanged = false
    if (lastConfigStamp && nextCfgStamp !== lastConfigStamp) {
      cfgChanged = true
      if (allMountedSessions().length > 0) {
        await reloadProviders(dctx.cwd, { allowLocal: dctx.allowLocalConfig }).catch(() => {})
      }
    }
    lastConfigStamp = nextCfgStamp

    let syncedLang: string | undefined
    if (lastStateStamp && nextStateStamp !== lastStateStamp) {
      const lang = await loadLang().catch(() => undefined)
      if (lang) {
        setConfigLocale(lang)
        syncedLang = lang
      }
      // Jangan timpa `modelRef.current` sesi yang sudah ter-mount dari `lastModel` global:
      // setiap sesi harus mempertahankan model pilihannya masing-masing agar tidak kebawa saat switch.
    }
    lastStateStamp = nextStateStamp

    if (cfgChanged || syncedLang) {
      broadcastConfigChanged({
        ...(syncedLang ? { lang: syncedLang } : {}),
        ...(cfgChanged ? { providersChanged: true } : {}),
      })
    }
  }

  const listStoredWithOwners = () => {
    // Baca authority & running sekali per panggilan lalu pakai ulang untuk stamp
    // dan mapping agar `tasks.db` tidak dibuka dua kali saat cache miss.
    const authorities = readActiveSessionAuthoritiesReadOnly(dctx.cwd)
    const runningBySid = listRunningSessionsReadOnly(dctx.cwd)
    const stamp = buildSessionsListStamp(authorities, runningBySid)
    if (storedListCache && storedListCache.stamp === stamp) return storedListCache.rows
    const authBySid = new Map(authorities.map((a) => [a.sessionId, a]))
    const disc = discover(dctx.cwd)
    const daemonPid = disc.lease?.pid ?? process.pid
    // Sesi tanpa pesan/turn adalah sisa mount kosong (belum pernah dikirim
    // prompt). Jangan bocorkan ke daftar sidebar: labelnya hanya hex sid.
    const rows = listSessionSummaries(dctx.cwd, { excludeEmpty: false })
      .filter((s) => s.hasContent)
      .map((s) => {
        const h = dctx.hosted.get(s.id)
        let activeOwner: StoredSessionOwnerInfo | undefined
        if (h?.hosted) {
          activeOwner = {
            source: "daemon",
            pid: process.pid,
            alive: true,
            running: h.runStatus === "RUNNING",
            ...(h.runId ? { runId: h.runId } : {}),
          }
        } else {
          const auth = authBySid.get(s.id)
          if (auth) {
            const alive = isProcessAlive(auth.ownerPid)
            if (alive) {
              const isDaemon = auth.ownerPid === daemonPid
              // Daemon yang tidak menghost sesi ini tidak sedang menjalankan turn.
              // Jangan percaya baris runs RUNNING yang tertinggal agar daemon idle
              // tidak masuk indikator Live.
              const run = isDaemon ? undefined : runningBySid.get(s.id)
              activeOwner = {
                source: isDaemon ? "daemon" : "cli",
                pid: auth.ownerPid,
                alive: true,
                running: Boolean(run),
                ...(run?.runId ? { runId: run.runId } : {}),
              }
            } else {
              activeOwner = {
                source: "cli",
                pid: auth.ownerPid,
                alive: false,
                running: false,
                staleDeadLease: true,
              }
            }
          }
        }
        return mapStoredSessionSummary(s, activeOwner)
      })
    storedListCache = { stamp, rows }
    return rows
  }

  const awaitSettlingIfDone = async (session: CliSession | null): Promise<void> => {
    if (session && dctx.isRunning(session.sessionId) && session.runState().status !== "RUNNING") {
      await dctx.waitIfSettling?.(session.sessionId)
    }
  }

  return {
    async openSession(args) {
      return withSessionLock(async () => {
        await syncExternalConfigIfChanged()
        const requestedSid = typeof args.sid === "string" && args.sid ? args.sid : undefined
        const requestedResume =
          typeof args.resumeId === "string" && args.resumeId ? args.resumeId : undefined
        const createNew = args.createNew === true
        const targetRaw = requestedResume ?? requestedSid

        const applyRequestedOverridesIfIdle = (
          existing: CliSession,
        ): { changed: boolean; modelIgnored: boolean } => {
          const running =
            dctx.isRunning(existing.sessionId) || existing.runState().status === "RUNNING"
          let changed = false
          const reqWm = resolveRequestedWorkMode(args.workMode)
          if (reqWm && existing.workModeControl && existing.workMode !== reqWm) {
            existing.workModeControl.setWorkMode(reqWm, "session.open")
            changed = true
          }
          const reqPm =
            typeof args.permissionMode === "string" && args.permissionMode
              ? args.permissionMode.toLowerCase()
              : undefined
          if (
            reqPm &&
            existing.permissions &&
            (reqPm === "auto" ||
              reqPm === "ask" ||
              reqPm === "readonly" ||
              reqPm === "plan" ||
              reqPm === "unrestricted" ||
              reqPm === "allow-all" ||
              reqPm === "allowlist") &&
            existing.permissions.getMode() !== reqPm
          ) {
            existing.permissions.setMode(reqPm, "session.open")
            changed = true
          }
          const reqModel = typeof args.model === "string" ? args.model.trim() : ""
          let modelIgnored = false
          if (reqModel && existing.modelRef.current !== reqModel) {
            // Model baru tak boleh menimpa run yang sedang berjalan; mode work/permission tetap live.
            if (running) {
              modelIgnored = true
            } else {
              persistModelChoice(reqModel, existing.modelRef)
              try {
                saveSessionModel(existing.sessionId, reqModel, existing.cwd ?? dctx.cwd, {
                  expectedEpoch: existing.writerEpoch,
                })
              } catch {}
              changed = true
            }
          }
          if (changed) broadcastSessionState(existing)
          return { changed, modelIgnored }
        }

        if (!createNew) {
          if (targetRaw) {
            let canonical = targetRaw
            try {
              canonical = resolveSessionDisplayTarget(targetRaw, dctx.cwd)
            } catch {}
            const already = dctx.getSession(canonical) ?? dctx.getSession(targetRaw)
            if (already) {
              dctx.touchSession?.(already.sessionId)
              const overrides = applyRequestedOverridesIfIdle(already)
              return ok({
                ...liveSessionSummary(already, dctx.getHost()),
                ...(overrides.modelIgnored ? { modelOverrideIgnored: true } : {}),
              })
            }
          } else {
            const current = dctx.getSession()
            if (current) {
              dctx.touchSession?.(current.sessionId)
              const overrides = applyRequestedOverridesIfIdle(current)
              return ok({
                ...liveSessionSummary(current, dctx.getHost()),
                ...(overrides.modelIgnored ? { modelOverrideIgnored: true } : {}),
              })
            }
          }
        }

        // Periksa pemegang lease sesi tujuan SEBELUM me-mount sesi baru:
        // - PID hidup milik proses CLI → tolak terstruktur LEASE_LOST agar Desktop buka mode pantau
        // - PID mati → otomatis aktifkan dead-PID takeover agar tidak terkunci 12,5 menit.
        let autoDeadPidTakeover = false
        if (targetRaw && !createNew) {
          try {
            const canonicalTarget = resolveSessionDisplayTarget(targetRaw, dctx.cwd)
            const holder = describeSessionHolder(canonicalTarget, dctx.cwd)
            if (holder.active && holder.pid !== null && holder.pid !== process.pid) {
              if (!isProcessAlive(holder.pid)) {
                autoDeadPidTakeover = true
              } else {
                const running = listRunningSessionsReadOnly(dctx.cwd).has(canonicalTarget)
                return err("LEASE_LOST", `sesi sedang aktif di CLI (PID ${holder.pid})`, {
                  ownerPid: holder.pid,
                  ownerAlive: true,
                  running,
                  reason: "cli-active",
                })
              }
            }
          } catch {
            // Gagal baca lease: biarkan jalur admission kanonik di createCliSession yang memutuskan.
          }
        }

        // Pool multi-session (Phase B): jangan menutup sesi lain yang masih aktif;
        // hanya evict sesi IDLE terlama bila kapasitas pool sudah penuh.
        const maxMounted = Math.max(1, dctx.maxMountedSessions ?? 6)
        while (allMountedSessions().length >= maxMounted) {
          if (dctx.evictIdleSession) {
            const evicted = await dctx.evictIdleSession(targetRaw)
            if (evicted) continue
          }
          let freed = false
          for (const candidate of allMountedSessions()) {
            await awaitSettlingIfDone(candidate)
            if (!dctx.isRunning(candidate.sessionId) && candidate.runState().status !== "RUNNING") {
              await dctx.closeSession({ sid: candidate.sessionId, keepSharedSubprocesses: true })
              freed = true
              break
            }
          }
          if (!freed) {
            const busy = allMountedSessions().find(
              (s) => dctx.isRunning(s.sessionId) || s.runState().status === "RUNNING",
            )
            return err(
              "RUN_TERMINAL",
              "kapasitas sesi paralel aktif penuh; hentikan salah satu run sebelum membuka sesi baru",
              ...(busy ? [{ busySid: busy.sessionId }] : []),
            )
          }
        }

        const wmParsed = resolveRequestedWorkMode(args.workMode)
        const nextWorkMode = wmParsed ?? dctx.defaultWorkMode
        const nextPerm =
          typeof args.permissionMode === "string" && args.permissionMode
            ? args.permissionMode
            : undefined
        const nextModel = typeof args.model === "string" && args.model ? args.model : undefined
        const nextAllowLocal =
          typeof args.allowLocalConfig === "boolean" ? args.allowLocalConfig : dctx.allowLocalConfig

        try {
          const next = await dctx.buildSession({
            sessionId: requestedSid ?? "",
            ...(requestedResume ? { resumeId: requestedResume } : {}),
            workMode: nextWorkMode,
            workModeExplicit: wmParsed !== undefined || dctx.workModeExplicit,
            ...(nextPerm ? { permissionMode: nextPerm } : {}),
            ...(nextModel ? { modelOverride: nextModel } : {}),
            allowLocalConfig: nextAllowLocal,
            ...(autoDeadPidTakeover ? { takeover: true } : {}),
          })
          dctx.mountSession(next)
          const summary = liveSessionSummary(next, dctx.getHost())
          broadcastSessionState(next)
          broadcastSessionsChanged(next.sessionId)
          return ok(summary)
        } catch (e) {
          const msg = (e as Error).message || "gagal membuka sesi"
          const isNoProvider = (e as { name?: string })?.name === "NoProviderError"
          return err("PROTOCOL_ERROR", isNoProvider ? `NO_PROVIDER: ${msg}` : msg)
        }
      })
    },

    async releaseSession(args) {
      return withSessionLock(async () => {
        const reqSid = typeof args.sid === "string" && args.sid.trim() ? args.sid.trim() : undefined
        const target = dctx.getSession(reqSid)
        if (!target || (reqSid && target.sessionId !== reqSid)) {
          return ok({ released: false, reason: "not-mounted" })
        }
        await awaitSettlingIfDone(target)
        if (dctx.isRunning(target.sessionId) || target.runState().status === "RUNNING") {
          return err(
            "RUN_TERMINAL",
            "sesi sedang menjalankan turn di daemon; tidak dapat dilepas saat aktif",
            { sid: target.sessionId },
          )
        }
        const releasedSid = target.sessionId
        const reason =
          typeof args.reason === "string" && args.reason.trim() ? args.reason.trim() : "handoff"
        try {
          target.session.events.emit({
            type: "provider:extension",
            kind: "session-notice",
            data: { sid: releasedSid, sessionReleased: { sid: releasedSid, reason } },
          })
        } catch {}
        await dctx.closeSession({ sid: releasedSid, keepSharedSubprocesses: true })
        broadcastSessionsChanged(dctx.getSession()?.sessionId ?? null)
        return ok({ released: true, sid: releasedSid })
      })
    },

    async forceStopSession(args) {
      const reqSid = typeof args.sid === "string" && args.sid.trim() ? args.sid.trim() : undefined
      const target = dctx.getSession(reqSid)
      const sid = reqSid ?? target?.sessionId ?? ""
      if (!sid) return err("SESSION_MISMATCH", "args.sid wajib diisi")
      if (!target || target.sessionId !== sid) {
        return ok({
          sid,
          forced: false,
          recovered: false,
          runState: { runId: null, status: null },
        })
      }
      const res = dctx.forceStopRun
        ? await dctx.forceStopRun(sid)
        : { forced: false, recovered: false }
      const latest = dctx.getSession(sid)
      if (latest && latest.sessionId === sid) {
        broadcastSessionState(latest)
      }
      return ok({
        sid,
        forced: res.forced,
        recovered: res.recovered,
        runState:
          latest && latest.sessionId === sid ? latest.runState() : { runId: null, status: null },
        ...(latest && latest.sessionId === sid
          ? { live: liveSessionSummary(latest, dctx.getHost()) }
          : {}),
      })
    },

    async listAllSessions() {
      const stored = listStoredWithOwners()
      return ok({
        hosted: [...dctx.hosted.values()],
        stored,
      })
    },

    async manageSession(args) {
      const sid = typeof args.sid === "string" ? args.sid.trim() : ""
      const action = typeof args.action === "string" ? args.action.trim() : ""
      if (!sid) return err("PROTOCOL_ERROR", "args.sid wajib diisi")
      if (!["pin", "unpin", "archive", "unarchive", "delete", "rename"].includes(action)) {
        return err("PROTOCOL_ERROR", "action sesi tidak valid")
      }
      // Validasi judul SEBELUM menyentuh state: rename dengan judul kosong/
      // placeholder dibatalkan, bukan menulis label generik ke DB.
      const renameTitle =
        action === "rename"
          ? normalizeUserSessionTitle(typeof args.title === "string" ? args.title : "")
          : ""
      if (action === "rename" && !renameTitle) {
        return err("PROTOCOL_ERROR", "judul sesi tidak valid (kosong atau placeholder)")
      }
      const mountedTarget = dctx.getSession(sid)
      const isCur = Boolean(mountedTarget && mountedTarget.sessionId === sid)
      if (isCur && (action === "delete" || action === "archive")) {
        await awaitSettlingIfDone(mountedTarget)
      }
      const isCurRunning =
        isCur && (dctx.isRunning(sid) || mountedTarget?.runState().status === "RUNNING")
      if (isCurRunning && (action === "delete" || action === "archive")) {
        return err(
          "RUN_TERMINAL",
          "hentikan proses yang sedang berjalan sebelum mengarsipkan atau menghapus sesi ini",
        )
      }
      const rootCwd = dctx.cwd ?? mountedTarget?.cwd ?? process.cwd()
      if (action === "rename") {
        // Rename tidak menyentuh run/histori: aman dilakukan bahkan saat RUNNING.
        // `source: "user"` mengunci judul agar auto-title model tidak menimpanya.
        const renamed = setSessionTitle(sid, renameTitle, rootCwd, { source: "user" })
        if (!renamed) return err("SESSION_MISMATCH", "sesi tidak ditemukan untuk diperbarui")
        // Label runtime sesi ter-mount ikut diperbarui supaya model melihat nama
        // yang SAMA dengan sidebar pada turn berikutnya (bukan judul lama).
        if (isCur) mountedTarget?.setSessionLabel?.(renameTitle)
        broadcastSessionState(mountedTarget ?? null)
      } else if (action === "pin" || action === "unpin") {
        const changed = setSessionFlags(sid, { pinned: action === "pin" }, rootCwd)
        if (!changed) return err("SESSION_MISMATCH", "sesi tidak ditemukan untuk diperbarui")
      } else if (action === "archive" || action === "unarchive") {
        const changed = setSessionFlags(sid, { archived: action === "archive" }, rootCwd)
        if (!changed) return err("SESSION_MISMATCH", "sesi tidak ditemukan untuk diperbarui")
      } else {
        if (isCur) {
          await dctx.closeSession({ sid, keepSharedSubprocesses: true })
        }
        dctx.feeds.delete(sid)
        dctx.hosted.delete(sid)
        deleteSessionPermanently(sid, rootCwd)
      }
      invalidateStoredListCache()
      const stored = listStoredWithOwners()
      broadcastSessionsChanged()
      return ok({
        sid,
        action,
        wasCurrent: isCur,
        sessions: {
          hosted: [...dctx.hosted.values()],
          stored,
        },
      })
    },

    async sessionHistory(args) {
      const reqSid = typeof args.sid === "string" && args.sid.trim() ? args.sid.trim() : undefined
      const mountedTarget = dctx.getSession(reqSid)
      const sid = reqSid ?? mountedTarget?.sessionId ?? ""
      if (!sid) return err("SESSION_MISMATCH", "sid wajib diisi")
      // Opsional window histori: `turnLimit`/`beforeOrdinal` additive; tanpa argumen
      // perilaku lama (semua turn/pesan) dipertahankan untuk klien lama.
      const limitRaw = args.turnLimit
      const limitNum =
        typeof limitRaw === "number" && Number.isFinite(limitRaw) && limitRaw > 0
          ? Math.min(500, Math.floor(limitRaw))
          : undefined
      const beforeRaw = typeof args.beforeOrdinal === "number" ? args.beforeOrdinal : undefined
      const beforeOrdinal =
        typeof beforeRaw === "number" && Number.isFinite(beforeRaw) && beforeRaw > 0
          ? Math.floor(beforeRaw)
          : undefined
      let allTurns: ReturnType<typeof listUserTurns> | null = null
      let turns: ReturnType<typeof listUserTurns> = []
      let totalTurns = 0
      let windowFromSeq = 0
      let windowFromEventSeq = 0
      let windowFromOrdinal: number | null = null
      let windowHasMore = false
      let nextBeforeOrdinal: number | null = null
      let windowNeedsFallback = false
      if (limitNum !== undefined) {
        const win = listSessionTurnMetadataWindow(sid, dctx.cwd, {
          limit: limitNum,
          ...(beforeOrdinal !== undefined ? { beforeOrdinal } : {}),
        })
        totalTurns = win.totalUsers
        windowNeedsFallback = win.hasLegacy
        if (!win.hasLegacy) {
          turns = win.rows.map((turn) => ({
            ordinal: turn.ordinal,
            turnId: turn.ordinal - 1,
            prompt: turn.prompt,
            ts: turn.startedAt,
            eventSeq: turn.beforeEventSeq,
            beforeSeq: turn.beforeSeq,
            checkpointId: turn.checkpointId,
            status: turn.status,
          }))
          windowHasMore = win.olderCount > 0
          const first = turns[0]
          windowFromOrdinal = first ? first.ordinal : null
          nextBeforeOrdinal = windowHasMore && first ? first.ordinal : null
          if (first && typeof first.beforeSeq === "number") {
            windowFromSeq = Math.max(0, Math.floor(first.beforeSeq))
          }
          if (first && typeof first.eventSeq === "number" && first.eventSeq > 0) {
            windowFromEventSeq = Math.floor(first.eventSeq)
          }
        }
      }
      if (limitNum === undefined || windowNeedsFallback || (turns.length === 0 && totalTurns > 0)) {
        allTurns = listUserTurns(sid, dctx.cwd, { includeMessages: false })
        totalTurns = allTurns.length
        turns = allTurns
        if (limitNum !== undefined) {
          const eligible =
            beforeOrdinal !== undefined
              ? allTurns.filter((t) => t.ordinal < beforeOrdinal)
              : allTurns
          const startIdx = Math.max(0, eligible.length - limitNum)
          turns = eligible.slice(startIdx)
          windowHasMore = startIdx > 0
          const first = turns[0]
          windowFromOrdinal = first ? first.ordinal : null
          nextBeforeOrdinal = windowHasMore && first ? first.ordinal : null
          windowFromSeq = 0
          windowFromEventSeq = 0
          if (first && typeof first.beforeSeq === "number") {
            windowFromSeq = Math.max(0, Math.floor(first.beforeSeq))
          }
          if (first && typeof first.eventSeq === "number" && first.eventSeq > 0) {
            windowFromEventSeq = Math.floor(first.eventSeq)
          }
        }
      }
      // hydrate: false mencegah baca blob gambar sidecar dari disk hanya untuk daftar histori UI.
      let loaded = loadSession(
        sid,
        dctx.cwd,
        windowFromSeq > 0 ? { hydrate: false, fromSeq: windowFromSeq } : { hydrate: false },
      )
      // Sesi terkompaksi/legacy bisa punya beforeSeq lebih besar dari seq pesan
      // kanonik saat ini; fallback full agar window tidak tampil kosong.
      if (windowFromSeq > 0 && loaded && loaded.messages.length === 0 && turns.length > 0) {
        loaded = loadSession(sid, dctx.cwd, { hydrate: false })
        // Fallback konservatif: kirim seluruh turn/pesan agar mapping sebelumSeq
        // lama/kompaksi tidak menghasilkan turn yatim dengan ID sintetis.
        turns = allTurns ?? listUserTurns(sid, dctx.cwd, { includeMessages: false })
        totalTurns = turns.length
        windowFromSeq = 0
        windowFromEventSeq = 0
        windowFromOrdinal = turns[0]?.ordinal ?? null
        windowHasMore = false
        nextBeforeOrdinal = null
      }
      const rawUsageSummary = loadSessionUsageSummary(sid, dctx.cwd)
      const usageSummary = {
        inputTokens: rawUsageSummary.inputTokens,
        outputTokens: rawUsageSummary.outputTokens,
        totalTokens: rawUsageSummary.totalTokens,
        cacheReadTokens: rawUsageSummary.cacheReadTokens,
        cacheWriteTokens: rawUsageSummary.cacheWriteTokens,
        turnCount: rawUsageSummary.turnCount,
        cost: rawUsageSummary.totalCostUsd ?? null,
      }
      const host = dctx.getHost()
      return ok({
        sid,
        messages: loaded ? sanitizeJsonMessages(loaded.messages) : [],
        turnCount: loaded?.turnCount ?? turns.length,
        turns,
        ...(limitNum !== undefined
          ? {
              window: {
                fromSeq: windowFromSeq,
                fromEventSeq: windowFromEventSeq,
                fromOrdinal: windowFromOrdinal,
                hasMore: windowHasMore,
                nextBeforeOrdinal,
                turnLimit: limitNum,
                totalTurns,
              },
            }
          : {}),
        usageSummary,
        ...(mountedTarget && mountedTarget.sessionId === sid
          ? { live: liveSessionSummary(mountedTarget, host) }
          : {
              openApprovals: host ? host.approvals.listOpen(sid) : [],
              openAsks: host ? host.asks.listOpen(sid) : [],
            }),
      })
    },

    async sessionContext(args) {
      await syncExternalConfigIfChanged()
      const resolved = resolveMountedTarget(args)
      if (!resolved.ok) return resolved.res
      const current = resolved.session
      const rawArg = typeof args.arg === "string" ? args.arg.trim() : ""
      const { applyContextWindowArg, formatContextOutput } = await import(
        "../context-command-run.ts"
      )
      const cmdCtx = {
        cwd: current.cwd ?? dctx.cwd,
        sessionId: current.sessionId,
        allowLocalConfig: current.allowLocalConfig,
        currentModel: current.modelRef.current || current.effectiveInitialModel,
        usage: current.usage,
        skills: current.allLoadedSkills,
        toolsCount: current.sessionTools.length,
        workMode: displayWorkMode(current.workMode),
        permissionMode: (current.permissions?.getMode() ?? current.permissionMode).toUpperCase(),
        setModelOverride: (m: string) => persistModelChoice(m, current.modelRef),
        getContextTokens: () => current.session.contextTokens,
        budgetState: () => "ok" as const,
      }
      const lines = await applyContextWindowArg(rawArg, cmdCtx)
      if (rawArg) {
        await reloadProviders(dctx.cwd, { allowLocal: dctx.allowLocalConfig }).catch(() => {})
        broadcastConfigChanged({ providersChanged: true })
        broadcastSessionState(current)
      }
      const text = formatContextOutput(lines)
      return ok({
        sid: current.sessionId,
        lines,
        text,
        contextTokens: current.session.contextTokens,
        contextWindow: current.getContextWindowTokens?.() ?? current.contextWindowTokens ?? 0,
        model: current.modelRef.current ?? current.effectiveInitialModel,
      })
    },

    async sessionMcpStatus(args) {
      const resolved = resolveMountedTarget(args)
      if (!resolved.ok) return resolved.res
      const current = resolved.session
      const cfg = await loadConfig(current.cwd ?? dctx.cwd ?? process.cwd(), {
        allowLocal: current.allowLocalConfig,
      })
      const { getMcpServerStatuses } = await import("../../src/mcp/client.ts")
      const { formatMcpCommandLines } = await import("../mcp-command.ts")
      return ok({
        lines: formatMcpCommandLines(
          (cfg.mcpServers ?? []).map((m) => m.id),
          getMcpServerStatuses(),
        ),
      })
    },

    async submitTurn(args) {
      await syncExternalConfigIfChanged()
      const resolved = resolveMountedTarget(args)
      if (!resolved.ok) return resolved.res
      const current = resolved.session
      const sid = current.sessionId
      const idemKey =
        typeof args.idempotencyKey === "string" && args.idempotencyKey.trim().length > 0
          ? args.idempotencyKey.trim().slice(0, 128)
          : ""
      if (idemKey) {
        const hit = submitIdempotency.get(idemKey)
        if (hit && Date.now() - hit.at <= SUBMIT_IDEMPOTENCY_TTL_MS) {
          return ok({
            accepted: true,
            sid: hit.sid,
            deduplicated: true,
            ...(hit.mentionNotes ? { mentionNotes: hit.mentionNotes } : {}),
          })
        }
      }
      dctx.touchSession?.(sid)
      if (submittingSids.has(sid)) {
        return err("RUN_TERMINAL", "turn sedang diproses; gunakan turn.steer atau tunggu sebentar")
      }
      submittingSids.add(sid)
      try {
        await awaitSettlingIfDone(current)
        if (dctx.isRunning(sid) || current.runState().status === "RUNNING") {
          return err("RUN_TERMINAL", "turn sedang berjalan; gunakan turn.steer atau interrupt dulu")
        }
        const prompt = typeof args.prompt === "string" ? args.prompt.trim() : ""
        if (!prompt) return err("PROTOCOL_ERROR", "args.prompt wajib non-kosong")

        const rootCwd = current.cwd ?? dctx.cwd ?? process.cwd()
        const expanded = await expandMentions(prompt, rootCwd)
        // Re-check pasca-await: sesi bisa sudah di-evict/tutup atau run lain masuk.
        const latest = dctx.getSession(sid)
        if (!latest || latest !== current) {
          return err("SESSION_MISMATCH", "sesi berubah sebelum turn dimulai")
        }
        if (dctx.isRunning(sid) || current.runState().status === "RUNNING") {
          return err("RUN_TERMINAL", "turn sedang berjalan; gunakan turn.steer atau interrupt dulu")
        }
        const autonomousPrompt = args.autonomous === true || dctx.autonomous
        const started = dctx.startTurn(current, expanded.prompt, autonomousPrompt)
        if (started === false) {
          return err("RUN_TERMINAL", "turn sedang berjalan; gunakan turn.steer atau interrupt dulu")
        }
        if (idemKey) {
          rememberSubmitIdempotency(idemKey, { sid, mentionNotes: expanded.notes })
        }
        return ok({
          accepted: true,
          sid,
          mentionNotes: expanded.notes,
        })
      } finally {
        submittingSids.delete(sid)
      }
    },

    async steerTurn(args) {
      const resolved = resolveMountedTarget(args)
      if (!resolved.ok) return resolved.res
      const current = resolved.session
      const text = typeof args.text === "string" ? args.text.trim() : ""
      if (!text) return err("PROTOCOL_ERROR", "args.text wajib non-kosong")
      const rootCwd = current.cwd ?? dctx.cwd ?? process.cwd()
      const expanded = await expandMentions(text, rootCwd)
      const steered = current.session.steer(expanded.prompt)
      return ok({ steered, sid: current.sessionId })
    },

    async setMode(args) {
      // Serialisasi dengan open/release sesi: `current` tidak boleh dipakai
      // setelah sesi diganti request lain (RACE-5/W5).
      return withSessionLock(async () => {
        const resolved = resolveMountedTarget(args)
        if (!resolved.ok) return resolved.res
        const current = resolved.session

        // Validasi dulu semua sumbu, baru terapkan — tidak boleh ada partial update
        // (sebelumnya WorkMode diterapkan lalu PermissionMode baru divalidasi).
        const wm =
          typeof args.workMode === "string" && args.workMode
            ? resolveRequestedWorkMode(args.workMode)
            : undefined
        if (typeof args.workMode === "string" && args.workMode && !wm) {
          return err("PROTOCOL_ERROR", "workMode hanya mendukung DISCUSS atau BUILD")
        }
        const rawPm =
          typeof args.permissionMode === "string" && args.permissionMode
            ? args.permissionMode.toLowerCase()
            : undefined
        if (
          rawPm &&
          rawPm !== "auto" &&
          rawPm !== "ask" &&
          rawPm !== "readonly" &&
          rawPm !== "plan" &&
          rawPm !== "unrestricted" &&
          rawPm !== "allow-all" &&
          rawPm !== "allowlist"
        ) {
          return err(
            "PROTOCOL_ERROR",
            "permissionMode hanya mendukung auto | ask | readonly | plan | unrestricted | allow-all | allowlist",
          )
        }
        const pm = rawPm as PermissionMode | undefined
        if (wm && !current.workModeControl) {
          return err("SCOPE_DENIED", "workMode tidak dapat diubah pada sesi terpolicy")
        }
        if (pm && !current.permissions) {
          return err("SCOPE_DENIED", "permissionMode tidak dapat diubah pada sesi ini")
        }
        if (wm) current.workModeControl!.setWorkMode(wm, "mode.set")
        if (pm) current.permissions!.setMode(pm, "mode.set")
        const summary = liveSessionSummary(current, dctx.getHost())
        broadcastSessionState(current)
        return ok(summary)
      })
    },

    async setWorkspaceRoots(args) {
      const resolved = resolveMountedTarget(args)
      if (!resolved.ok) return resolved.res
      const current = resolved.session
      const sid = current.sessionId
      const rootMode = current.permissions?.getMode()
      if (
        (rootMode !== "unrestricted" && rootMode !== "auto" && rootMode !== "ask") ||
        current.workMode !== "EXECUTE"
      ) {
        return err(
          "SCOPE_DENIED",
          "workspace roots hanya dapat diubah pada sesi ASK/AUTO + EXECUTE",
        )
      }
      if (!Array.isArray(args.roots) || args.roots.length > 4) {
        return err("PROTOCOL_ERROR", "roots harus berupa daftar maksimal 4 folder")
      }
      const roots: { id: string; path: string }[] = []
      for (const raw of args.roots) {
        if (!raw || typeof raw !== "object") return err("PROTOCOL_ERROR", "root harus objek")
        const item = raw as Record<string, unknown>
        if (typeof item.id !== "string" || typeof item.path !== "string") {
          return err("PROTOCOL_ERROR", "setiap root wajib memiliki id dan path string")
        }
        roots.push({ id: item.id, path: item.path })
      }
      if (!current.permissions?.setWorkspaceRoots) {
        return err("SCOPE_DENIED", "sesi tidak mendukung workspace roots")
      }
      let response: InteractiveHandlerResult = ok({})
      const mutation = workspaceRootsMutation.then(async () => {
        const live = dctx.getSession(sid)
        if (!live || live.sessionId !== sid) {
          response = err("SESSION_MISMATCH", "sesi berubah sebelum grant diterapkan")
          return
        }
        const livePerms = live.permissions
        const liveMode = livePerms?.getMode()
        if (
          !livePerms ||
          (liveMode !== "unrestricted" && liveMode !== "auto" && liveMode !== "ask") ||
          live.workMode !== "EXECUTE"
        ) {
          response = err("SCOPE_DENIED", "mode sesi berubah sebelum grant diterapkan")
          return
        }
        const setRoots = livePerms.setWorkspaceRoots
        if (!setRoots) {
          response = err("SCOPE_DENIED", "sesi tidak mendukung workspace roots")
          return
        }
        const existing = livePerms.getWorkspaceRoots?.() ?? []
        const nextRoots = roots.length === 0 ? [] : [...existing, ...roots]
        if (nextRoots.length > 4) {
          response = err("PROTOCOL_ERROR", "maksimal 4 workspace tambahan per sesi")
          return
        }
        try {
          await setRoots(nextRoots)
          broadcastSessionState(live)
          response = ok({ workspaceRoots: livePerms.getWorkspaceRoots?.() ?? [] })
        } catch (error) {
          response = err("PROTOCOL_ERROR", String((error as Error).message ?? error))
        }
      })
      workspaceRootsMutation = mutation.then(
        () => undefined,
        () => undefined,
      )
      await mutation
      return response
    },

    async setModel(args) {
      const resolved = resolveMountedTarget(args)
      if (!resolved.ok) return resolved.res
      const current = resolved.session
      const model = typeof args.model === "string" ? args.model.trim() : ""
      if (!model) return err("PROTOCOL_ERROR", "args.model wajib diisi")
      const sep = model.indexOf("::")
      if (sep > 0) {
        const providerId = model.slice(0, sep)
        const cfg = await loadConfig(dctx.cwd ?? process.cwd(), {
          allowLocal: dctx.allowLocalConfig,
        })
        if (!cfg.providers.some((p) => p.id === providerId)) {
          return err("NOT_FOUND", `provider "${providerId}" belum terdaftar di konfigurasi`)
        }
      }
      // Guard: model TIDAK boleh diganti saat turn berjalan. Memutasi
      // `modelRef.current` mid-run membuat kernel berpindah provider di tengah
      // stream — turn langsung mati (laporan pengguna). Konsisten dengan guard
      // di jalur session.manage ("model baru tak boleh menimpa run berjalan").
      if (dctx.isRunning(current.sessionId) || current.runState().status === "RUNNING") {
        return err(
          "RUN_TERMINAL",
          "tidak dapat ganti model saat turn berjalan; tunggu hingga turn selesai",
        )
      }
      persistModelChoice(model, current.modelRef)
      try {
        saveSessionModel(current.sessionId, model, current.cwd ?? dctx.cwd, {
          expectedEpoch: current.writerEpoch,
        })
      } catch {}
      const summary = liveSessionSummary(current, dctx.getHost())
      broadcastSessionState(current)
      return ok(summary)
    },

    async rewindSession(args) {
      const resolved = resolveMountedTarget(args)
      if (!resolved.ok) return resolved.res
      const current = resolved.session
      const sid = current.sessionId
      await awaitSettlingIfDone(current)
      if (dctx.isRunning(sid) || current.runState().status === "RUNNING") {
        return err("RUN_TERMINAL", "tidak dapat rewind saat turn berjalan")
      }
      const rootCwd = current.cwd ?? dctx.cwd ?? process.cwd()
      const action = typeof args.action === "string" ? args.action : "undo"

      if (action === "redo") {
        const rec = await readRewindRecord(sid, rootCwd)
        if (!rec) return err("NOT_FOUND", "tidak ada catatan redo untuk sesi ini")
        try {
          const restored = await restoreRewindTarget(rec, rootCwd)
          broadcastSessionsChanged()
          return ok({ action: "redo", branchId: rec.sourceSessionId, restoredFiles: restored })
        } catch (e) {
          return err("PROTOCOL_ERROR", (e as Error).message)
        }
      }

      const turns = listUserTurns(sid, rootCwd)
      if (turns.length === 0) return err("NOT_FOUND", "belum ada turn untuk di-undo")
      const ordinal =
        typeof args.turnOrdinal === "number" && Number.isFinite(args.turnOrdinal)
          ? Math.floor(args.turnOrdinal)
          : turns[turns.length - 1]!.ordinal
      const target = turns.find((t) => t.ordinal === ordinal) ?? turns[turns.length - 1]!
      const beforeSeq =
        target.eventSeq < 0
          ? resolveUserTurnBoundaryByOrdinal(sid, target.ordinal, rootCwd)
          : resolveUserTurnBoundary(sid, target.prompt, target.ts, rootCwd)
      const pm = current.permissions?.getMode() ?? current.permissionMode
      const allowFiles =
        current.workMode === "EXECUTE" && !["readonly", "plan"].includes(pm.toLowerCase())
      try {
        const result = await rewindToTurn({
          sourceSessionId: sid,
          target,
          cwd: rootCwd,
          beforeSeq,
          allowFiles,
        })
        broadcastSessionsChanged()
        return ok({ action: "undo", ...result, prompt: target.prompt })
      } catch (e) {
        return err("PROTOCOL_ERROR", (e as Error).message)
      }
    },

    async schedulerAction(args) {
      const resolved = resolveMountedTarget(args)
      if (!resolved.ok) return resolved.res
      const current = resolved.session
      const action = typeof args.action === "string" ? args.action.trim().toLowerCase() : "status"
      const handle = current.productionScheduler
      const obs = current.schedulerObservability
      const formatStatus = (): string[] => {
        const snap = obs.status(handle)
        const out = [
          t("sched.title"),
          `  ${t("sched.state")}: ${snap.state}`,
          `  ${t("sched.session")}: ${current.sessionId}`,
          `  ${t("sched.authority")}: ${handle.isActive() ? t("sched.held") : t("sched.none")}`,
          `  ${t("sched.counts")}: ${t("sched.cEvaluated")}=${snap.counts.evaluations} ${t("sched.cCoalesced")}=${snap.counts.coalesced} ${t("sched.cRefused")}=${snap.counts.refused} ${t("sched.cExec")}=${snap.counts.executions} ${t("sched.cFail")}=${snap.counts.failures}`,
        ]
        if (snap.lastTaskId) out.push(`  ${t("sched.lastTask")}: ${snap.lastTaskId}`)
        if (snap.lastCycleStop) out.push(`  ${t("sched.lastStop")}: ${snap.lastCycleStop}`)
        if (snap.lastError) out.push(`  ${t("sched.lastError")}: ${snap.lastError}`)
        if (snap.recent.length > 0) {
          out.push(`  ${t("sched.recent")}`)
          for (const n of snap.recent.slice(-5)) out.push(`    ${n.line}`)
        }
        return out
      }
      if (!action || action === "status") {
        return ok({
          enabled: handle.enabled,
          active: handle.isActive(),
          status: obs.status(handle),
          lines: formatStatus(),
        })
      }
      if (action === "run") {
        if (!handle.enabled) {
          return ok({ enabled: false, active: false, lines: [t("sched.notEnabled")] })
        }
        if (!handle.isActive()) {
          return ok({
            enabled: true,
            active: false,
            lines: [t("sched.notActive"), ...formatStatus()],
          })
        }
        const out: string[] = [t("sched.running")]
        const result = await handle.fire("explicit-command")
        if (result === null) {
          out.push(t("sched.refusedUnknown"))
        } else if (result.outcome === "EVALUATED") {
          out.push(
            obs.lastCycleStopReason === "no-candidates"
              ? t("sched.ranNothing")
              : t("sched.ranDone"),
          )
        } else if (result.outcome === "COALESCED") {
          out.push(t("sched.coalesced"))
        } else if (result.outcome === "REFUSED_NOT_RUNNING") {
          out.push(t("sched.refusedNotRunning"))
        } else if (result.outcome === "REFUSED_ALREADY_PENDING") {
          out.push(t("sched.refusedPending"))
        }
        out.push(...formatStatus())
        return ok({
          enabled: handle.enabled,
          active: handle.isActive(),
          outcome: result?.outcome ?? null,
          lines: out,
        })
      }
      if (action === "stop") {
        if (!handle.enabled) {
          return ok({ enabled: false, active: false, lines: [t("sched.notEnabled")] })
        }
        if (!handle.isActive()) {
          return ok({ enabled: true, active: false, lines: [t("sched.alreadyStopped")] })
        }
        await handle.stop("scheduler-stopped")
        obs.noteStopped("scheduler-stopped")
        return ok({ enabled: true, active: false, lines: [t("sched.stopped")] })
      }
      return ok({ enabled: handle.enabled, active: handle.isActive(), lines: [t("sched.usage")] })
    },

    async allowAlwaysApproval(args, approvals) {
      const approvalId = typeof args.approvalId === "string" ? args.approvalId : ""
      if (!approvalId) return err("PROTOCOL_ERROR", "args.approvalId wajib diisi")
      const row = approvals.read(approvalId)
      if (!row) return err("NOT_FOUND", `approval ${approvalId} tidak ditemukan`)
      if (typeof args.sid === "string" && args.sid && row.sid !== args.sid) {
        return err("SESSION_MISMATCH", "approval bukan milik sesi yang disebut")
      }
      if (!canAlwaysForCall({ id: row.invocationId ?? "", name: row.tool, args: {} })) {
        return err("SCOPE_DENIED", `tool ${row.tool} tidak mendukung allow-always`)
      }
      const res = approvals.decideAlways(approvalId)
      if (!res.ok) return err(res.refusal.code, res.refusal.message)
      return ok({ approvalId, state: res.row.state, always: true })
    },

    async workspaceMeta(args) {
      await syncExternalConfigIfChanged()
      const rootCwd = dctx.cwd ?? process.cwd()
      const fastMode = args?.fast === true
      if (args?.refresh === true) clearWorkspaceFilesCache(rootCwd)
      const [cfg, lang, files] = await Promise.all([
        loadConfig(rootCwd, { allowLocal: dctx.allowLocalConfig }),
        loadLang().then((v) => v ?? currentLocale()),
        listWorkspaceFiles(rootCwd, 400, fastMode ? 450 : 3_000),
      ])
      const reqSid = typeof args?.sid === "string" && args.sid.trim() ? args.sid.trim() : undefined
      const current = dctx.getSession(reqSid)
      let tasks: Array<{
        taskId: string
        title: string
        status: string
        blockedReason?: string
      }> = []
      let turns: ReturnType<typeof listUserTurns> | undefined
      if (current) {
        try {
          tasks = new TaskStore(rootCwd).listTasks(current.sessionId).map((t) => ({
            taskId: t.id,
            title: t.title,
            status: t.status,
            ...(t.blockedReason ? { blockedReason: t.blockedReason } : {}),
          }))
        } catch {}
        if (!fastMode) {
          try {
            turns = listUserTurns(current.sessionId, rootCwd, { includeMessages: false })
          } catch {}
        }
      }
      return ok({
        cwd: rootCwd,
        lang,
        providers: localProviderSummaries(cfg),
        mcpServers: (cfg.mcpServers ?? []).map((m) => ({
          id: m.id,
          command: m.command ?? m.url ?? "",
        })),
        mcpStatus: (await import("../../src/mcp/client.ts")).getMcpServerStatuses(),
        lspServers: (cfg.lspServers ?? []).map((l) => ({
          ext: l.ext,
          command: l.command,
        })),
        skills: current
          ? current.allLoadedSkills.map((s) => ({ name: s.name, description: s.description }))
          : [],
        files,
        tasks,
        ...(turns !== undefined ? { turns } : {}),
        live: current ? liveSessionSummary(current, dctx.getHost()) : null,
      })
    },

    async saveConfig(args) {
      const action = typeof args.action === "string" ? args.action : ""
      if (action === "lang") {
        const lang = args.lang === "en" ? "en" : args.lang === "id" ? "id" : null
        if (!lang) return err("PROTOCOL_ERROR", 'lang wajib "id" atau "en"')
        await saveLang(lang)
        setConfigLocale(lang)
        broadcastConfigChanged({ lang })
        return ok({ lang })
      }
      if (action === "model.reasoning") {
        const providerId = typeof args.providerId === "string" ? args.providerId.trim() : ""
        const modelId = typeof args.model === "string" ? args.model.trim() : ""
        const effort = args.effort === "default" ? "default" : args.effort
        if (!providerId || !modelId) {
          return err("PROTOCOL_ERROR", "providerId dan model wajib diisi")
        }
        if (
          effort !== "default" &&
          !effortOptionsForModel(modelId).includes(effort as "default" | "low" | "medium" | "high")
        ) {
          return err("PROTOCOL_ERROR", "mode reasoning tidak didukung model ini")
        }
        const cfg = await loadConfig(dctx.cwd, { allowLocal: dctx.allowLocalConfig })
        const provider = cfg.providers.find((entry) => entry.id === providerId)
        if (!provider?.models.includes(modelId)) {
          return err("NOT_FOUND", "provider atau model tidak ditemukan")
        }
        const global = !isLocalConfigProvider(provider)
        await updateConfigAtomic({ global, cwd: dctx.cwd }, (target) => {
          const entry = target.providers.find((item) => item.id === providerId)
          if (!entry?.models.includes(modelId)) return
          const efforts = { ...(entry.reasoningEfforts ?? {}) }
          if (effort === "default") delete efforts[modelId]
          else efforts[modelId] = effort as "low" | "medium" | "high"
          entry.reasoningEfforts = Object.keys(efforts).length > 0 ? efforts : undefined
        })
        if (dctx.getSession()) {
          await reloadProviders(dctx.cwd, { allowLocal: dctx.allowLocalConfig }).catch(() => {})
        }
        broadcastConfigChanged({ providersChanged: true })
        return ok({ providerId, model: modelId, effort })
      }
      if (action === "provider.save") {
        const entry = args.provider as Partial<ProviderEntry> | undefined
        if (!entry || typeof entry.id !== "string" || typeof entry.baseUrl !== "string") {
          return err("PROTOCOL_ERROR", "provider.id dan provider.baseUrl wajib diisi")
        }
        const id = entry.id.trim()
        const baseUrl = entry.baseUrl.trim()
        if (!id || !baseUrl) {
          return err("PROTOCOL_ERROR", "provider.id dan provider.baseUrl wajib non-kosong")
        }
        try {
          const parsedUrl = new URL(baseUrl)
          if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
            return err(
              "PROTOCOL_ERROR",
              "provider.baseUrl harus memakai protokol http:// atau https://",
            )
          }
        } catch {
          return err("PROTOCOL_ERROR", "provider.baseUrl bukan URL yang valid")
        }
        const keepExistingKey = args.keepExistingKey === true
        let apiKey = typeof entry.apiKey === "string" ? entry.apiKey.trim() : ""
        let existing: ProviderEntry | undefined
        try {
          const cfg = await loadConfig(dctx.cwd ?? process.cwd(), {
            allowLocal: dctx.allowLocalConfig,
          })
          existing = cfg.providers.find((p) => p.id === id)
        } catch {}
        if (!apiKey && keepExistingKey && existing?.apiKey) {
          apiKey = existing.apiKey
        }
        if (!apiKey) {
          return err(
            "PROTOCOL_ERROR",
            "API key wajib diisi — login OAuth tidak didukung lagi; pakai Base URL + API key",
          )
        }
        let models = Array.isArray(entry.models)
          ? entry.models.filter((m): m is string => typeof m === "string" && m.trim().length > 0)
          : []
        let detectedExtra: Partial<ProviderEntry> = {}
        if (models.length === 0 && apiKey) {
          // Bila user mengosongkan daftar model, coba deteksi otomatis `/models` (mirip wizard CLI).
          const resolvedKey = await resolveDetectApiKey(apiKey)
          if (resolvedKey === null) {
            return err(
              "PROTOCOL_ERROR",
              `Entri keystore untuk "${id}" tidak ditemukan — simpan API key baru`,
            )
          }
          try {
            const detected = await detectModels(baseUrl, resolvedKey)
            if (detected.models.length > 0) {
              models = detected.models
              detectedExtra = {
                providerHint: detected.providerHint,
                ...mergeDiscoveredCapacity(existing, detected),
              }
            } else if (detected.authFailed) {
              return err(
                "PROTOCOL_ERROR",
                `unauthorized: ${baseUrl} menolak API key (401/403) — periksa key`,
              )
            }
          } catch {
            // Provider tanpa `/models` atau sementara offline tetap boleh disimpan manual.
          }
          // Pertahankan daftar model lama saat edit bila baseUrl tidak berubah dan deteksi `/models` kosong/offline.
          if (
            models.length === 0 &&
            existing &&
            existing.baseUrl === baseUrl &&
            existing.models.length > 0
          ) {
            models = existing.models
          }
        }
        const { apiKey: _oldKey, ...existingWithoutKey } = existing ?? {}
        // Simpan provider UI Desktop selalu ke config global (~/.minicode/config.json) agar API key tak menulis ke repo kerja.
        await saveProvider(
          {
            ...existingWithoutKey,
            id,
            baseUrl,
            apiKey,
            models,
            ...detectedExtra,
          },
          { global: true },
        )
        if (dctx.getSession()) {
          await reloadProviders(dctx.cwd, { allowLocal: dctx.allowLocalConfig }).catch(() => {})
        }
        broadcastConfigChanged({ providersChanged: true })
        return ok({ saved: id, models })
      }
      if (action === "provider.clearKey") {
        const id = typeof args.id === "string" ? args.id.trim() : ""
        if (!id) return err("PROTOCOL_ERROR", "args.id wajib diisi")
        let found = false
        let previousKey = ""
        await updateConfigAtomic({ global: true }, (target) => {
          const entry = target.providers.find((item) => item.id === id)
          if (!entry) return
          found = true
          previousKey = typeof entry.apiKey === "string" ? entry.apiKey : ""
          entry.apiKey = ""
        })
        if (!found) return err("NOT_FOUND", `provider ${id} tidak ditemukan`)
        let secretDeleted = true
        if (previousKey.startsWith("keystore:")) {
          secretDeleted = await deleteSecret(previousKey.slice("keystore:".length)).catch(
            () => false,
          )
        } else if (previousKey.startsWith("local-keystore:")) {
          secretDeleted = await deleteSecret(
            `local-keystore-${previousKey.slice("local-keystore:".length)}`,
          ).catch(() => false)
        }
        if (dctx.getSession()) {
          await reloadProviders(dctx.cwd, { allowLocal: dctx.allowLocalConfig }).catch(() => {})
        }
        broadcastConfigChanged({ providersChanged: true })
        return ok({ cleared: id, secretDeleted })
      }
      if (action === "provider.test") {
        const entry = args.provider as Partial<ProviderEntry> | undefined
        const baseUrl = typeof entry?.baseUrl === "string" ? entry.baseUrl.trim() : ""
        const providerId = typeof entry?.id === "string" ? entry.id.trim() : ""
        if (!baseUrl) return err("PROTOCOL_ERROR", "provider.baseUrl wajib diisi")
        try {
          const parsed = new URL(baseUrl)
          if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
            return err(
              "PROTOCOL_ERROR",
              "provider.baseUrl harus memakai protokol http:// atau https://",
            )
          }
        } catch {
          return err("PROTOCOL_ERROR", "provider.baseUrl bukan URL yang valid")
        }
        let key = typeof entry?.apiKey === "string" ? entry.apiKey.trim() : ""
        if (!key && providerId) {
          try {
            const cfg = await loadConfig(dctx.cwd ?? process.cwd(), {
              allowLocal: dctx.allowLocalConfig,
            })
            const existing = cfg.providers.find((item) => item.id === providerId)
            key = existing?.apiKey ?? ""
          } catch {}
        }
        if (!key) return err("PROTOCOL_ERROR", "API key wajib diisi untuk tes koneksi")
        const resolvedKey = await resolveDetectApiKey(key)
        if (resolvedKey === null) return err("PROTOCOL_ERROR", "API key keystore tidak ditemukan")
        try {
          const detected = await detectModels(baseUrl, resolvedKey, undefined, {
            bypassCache: true,
          })
          if (detected.authFailed) {
            return err("PROTOCOL_ERROR", `unauthorized: ${baseUrl} menolak API key (401/403)`)
          }
          return ok({ models: detected.models })
        } catch (error) {
          return err("PROTOCOL_ERROR", `Koneksi gagal: ${(error as Error).message}`)
        }
      }
      if (action === "provider.sync") {
        const syncRes = await refreshProviderModels({
          global: true,
          cwd: dctx.cwd,
          allowLocal: dctx.allowLocalConfig,
        })
        if (dctx.getSession()) {
          await reloadProviders(dctx.cwd, { allowLocal: dctx.allowLocalConfig }).catch(() => {})
        }
        broadcastConfigChanged({ providersChanged: true })
        return ok({ updated: syncRes.updated, failed: syncRes.failed })
      }
      if (action === "provider.remove") {
        const id = typeof args.id === "string" ? args.id.trim() : ""
        if (!id) return err("PROTOCOL_ERROR", "args.id wajib diisi")
        await removeProvider(id, { global: true })
        if (dctx.getSession()) {
          await reloadProviders(dctx.cwd, { allowLocal: dctx.allowLocalConfig }).catch(() => {})
        }
        broadcastConfigChanged({ providersChanged: true })
        return ok({ removed: id })
      }
      return err("PROTOCOL_ERROR", `config action tak dikenal: ${action}`)
    },
  }
}
