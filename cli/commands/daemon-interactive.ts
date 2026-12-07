// Komposisi aksi interaktif daemon untuk konsumen Desktop (Electrobun).
//
// Ditempatkan di `cli/commands/` (L1) supaya boleh menyusun `CliSession`,
// config, provider, rewind, dan TaskStore tanpa melanggar batas lapisan
// `src/daemon` maupun `src/ui`. Tidak memanggil `console.*` / `stdout` /
// `stderr` agar inventaris writer tetap 0.

import { execFile } from "node:child_process"
import { type Dirent, readdirSync } from "node:fs"
import { resolve as resolvePath } from "node:path"
import { promisify } from "node:util"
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
import type { SessionFeed } from "../../src/daemon/feed.ts"
import { createStoreFeed } from "../../src/daemon/feed.ts"
import type { DaemonHost } from "../../src/daemon/host.ts"
import type { InteractiveActions, InteractiveHandlerResult } from "../../src/daemon/interactive.ts"
import type { LiveDeltaKind } from "../../src/daemon/protocol.ts"
import { resolveContextWindow } from "../../src/policy/context-window.ts"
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
import {
  deleteSessionPermanently,
  getSessionTitle,
  listSessionRuns,
  listSessionSummaries,
  loadSession,
  loadSessionUsageSummary,
  resolveUserTurnBoundary,
  resolveUserTurnBoundaryByOrdinal,
  setSessionFlags,
} from "../../src/session/persistence.ts"
import {
  listUserTurns,
  readRewindRecord,
  restoreRewindTarget,
  rewindToTurn,
} from "../../src/session/rewind.ts"
import { TaskStore } from "../../src/task/store.ts"
import { currentLocale, setConfigLocale } from "../../src/ui/i18n/locale.ts"
import { displayWorkMode, parseWorkModeValue } from "../args.ts"
import { persistModelChoice } from "../commands.ts"
import type { CliSession } from "../setup.ts"

const execFileAsync = promisify(execFile)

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
  getSession: () => CliSession | null
  isRunning: () => boolean
  /**
   * Tunggu singkat bila turn sudah selesai (`runState().status !== "RUNNING"`) namun
   * proses persist/checkpoint di blok `finally` masih menyelesaikan penulisan (menghilangkan
   * jendela race ~300ms pasca `turn.completed`).
   */
  waitIfSettling?: () => Promise<void>
  buildSession: (opts: {
    sessionId: string
    resumeId?: string
    workMode?: "DISCUSS" | "EXECUTE"
    workModeExplicit?: boolean
    permissionMode?: string
    modelOverride?: string
    allowLocalConfig?: boolean
  }) => Promise<CliSession>
  mountSession: (session: CliSession) => void
  closeSession: () => Promise<void>
  startTurn: (session: CliSession, prompt: string, autonomousPrompt: boolean) => void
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
): InteractiveHandlerResult {
  return { ok: false, code, message }
}

function sanitizeJsonMessages(messages: readonly unknown[]): unknown[] {
  return messages.map((msg) => {
    if (!msg || typeof msg !== "object") return msg
    const rec = msg as Record<string, unknown>
    const content = rec.content
    if (!Array.isArray(content)) return rec
    const parts = content.map((part) => {
      if (!part || typeof part !== "object") return part
      const p = part as Record<string, unknown>
      if (p.type === "image" && p.data instanceof Uint8Array) {
        const mime =
          typeof p.mime === "string"
            ? p.mime
            : typeof p.mimeType === "string"
              ? p.mimeType
              : "image/png"
        const b64 = Buffer.from(p.data).toString("base64")
        return {
          type: "image",
          mime,
          mimeType: mime,
          dataUrl: `data:${mime};base64,${b64}`,
          sizeBytes: p.data.byteLength,
        }
      }
      return p
    })
    return { ...rec, content: parts }
  })
}

const workspaceFilesCache = new Map<string, { at: number; files: string[] }>()
const WORKSPACE_FILES_CACHE_TTL_MS = 15_000

async function listWorkspaceFiles(root: string, limit = 400, timeoutMs = 3_000): Promise<string[]> {
  const cached = workspaceFilesCache.get(root)
  if (cached && Date.now() - cached.at < WORKSPACE_FILES_CACHE_TTL_MS) {
    return cached.files
  }
  try {
    // Sertakan berkas baru yang belum di-track git agar mention `@file` langsung melihat file baru.
    const { stdout } = await execFileAsync(
      "git",
      ["ls-files", "--cached", "--others", "--exclude-standard"],
      {
        cwd: root,
        timeout: timeoutMs,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
      },
    )
    const files = stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((s) => s.length > 0)
      .slice(0, limit)
    workspaceFilesCache.set(root, { at: Date.now(), files })
    return files
  } catch {
    if (cached) return cached.files
    const out: string[] = []
    const walk = (dir: string, prefix: string, depth: number) => {
      if (out.length >= limit || depth > 3) return
      let entries: Dirent[]
      try {
        entries = readdirSync(dir, { encoding: "utf8", withFileTypes: true })
      } catch {
        return
      }
      for (const e of entries) {
        if (out.length >= limit) break
        if (e.name === ".git" || e.name === "node_modules" || e.name === ".minicode") continue
        const rel = prefix ? `${prefix}/${e.name}` : e.name
        if (e.isDirectory()) walk(resolvePath(dir, e.name), rel, depth + 1)
        else if (e.isFile()) out.push(rel)
      }
    }
    walk(root, "", 0)
    workspaceFilesCache.set(root, { at: Date.now(), files: out })
    return out
  }
}

function liveSessionSummary(session: CliSession, host: DaemonHost | null) {
  const pm = session.permissions?.getMode() ?? session.permissionMode
  const title = getSessionTitle(session.sessionId, session.cwd)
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

/** Buat handler operasi interaktif daemon untuk desktop client. */
function mapStoredSessionSummary(s: {
  id: string
  created_at: number
  updated_at: number
  cwd: string
  title?: string
  preview: string
  pinned?: boolean
  archived?: boolean
  turnCount: number
}) {
  return {
    sid: s.id,
    createdAt: s.created_at,
    updatedAt: s.updated_at,
    cwd: s.cwd,
    ...(s.title ? { title: s.title } : {}),
    ...(s.preview ? { preview: s.preview } : {}),
    ...(s.pinned ? { pinned: true } : {}),
    ...(s.archived ? { archived: true } : {}),
    turnCount: s.turnCount,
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

  const awaitSettlingIfDone = async (session: CliSession | null): Promise<void> => {
    if (session && dctx.isRunning() && session.runState().status !== "RUNNING") {
      await dctx.waitIfSettling?.()
    }
  }

  return {
    async openSession(args) {
      return withSessionLock(async () => {
        const current = dctx.getSession()
        const requestedSid = typeof args.sid === "string" && args.sid ? args.sid : undefined
        const requestedResume =
          typeof args.resumeId === "string" && args.resumeId ? args.resumeId : undefined
        const createNew = args.createNew === true

        if (
          current &&
          !createNew &&
          (!requestedSid || requestedSid === current.sessionId) &&
          (!requestedResume || requestedResume === current.sessionId)
        ) {
          return ok(liveSessionSummary(current, dctx.getHost()))
        }

        await awaitSettlingIfDone(current)
        if (current && (dctx.isRunning() || current.runState().status === "RUNNING")) {
          return err(
            "RUN_TERMINAL",
            "sesi aktif sedang berjalan; hentikan run sebelum mengganti atau membuat sesi baru",
          )
        }

        if (current) {
          await dctx.closeSession()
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
          })
          dctx.mountSession(next)
          return ok(liveSessionSummary(next, dctx.getHost()))
        } catch (e) {
          const msg = (e as Error).message || "gagal membuka sesi"
          const isNoProvider = (e as { name?: string })?.name === "NoProviderError"
          return err("PROTOCOL_ERROR", isNoProvider ? `NO_PROVIDER: ${msg}` : msg)
        }
      })
    },

    async listAllSessions() {
      const stored = listSessionSummaries(dctx.cwd, { excludeEmpty: false }).map(
        mapStoredSessionSummary,
      )
      return ok({
        hosted: [...dctx.hosted.values()],
        stored,
      })
    },

    async manageSession(args) {
      const sid = typeof args.sid === "string" ? args.sid.trim() : ""
      const action = typeof args.action === "string" ? args.action.trim() : ""
      if (!sid) return err("PROTOCOL_ERROR", "args.sid wajib diisi")
      if (!["pin", "unpin", "archive", "unarchive", "delete"].includes(action)) {
        return err("PROTOCOL_ERROR", "action sesi tidak valid")
      }
      const current = dctx.getSession()
      const isCur = Boolean(current && current.sessionId === sid)
      if (isCur && (action === "delete" || action === "archive")) {
        await awaitSettlingIfDone(current)
      }
      const isCurRunning = isCur && (dctx.isRunning() || current?.runState().status === "RUNNING")
      if (isCurRunning && (action === "delete" || action === "archive")) {
        return err(
          "RUN_TERMINAL",
          "hentikan proses yang sedang berjalan sebelum mengarsipkan atau menghapus sesi ini",
        )
      }
      const rootCwd = dctx.cwd ?? current?.cwd ?? process.cwd()
      if (action === "pin" || action === "unpin") {
        const changed = setSessionFlags(sid, { pinned: action === "pin" }, rootCwd)
        if (!changed) return err("SESSION_MISMATCH", "sesi tidak ditemukan untuk diperbarui")
      } else if (action === "archive" || action === "unarchive") {
        const changed = setSessionFlags(sid, { archived: action === "archive" }, rootCwd)
        if (!changed) return err("SESSION_MISMATCH", "sesi tidak ditemukan untuk diperbarui")
      } else {
        if (isCur) {
          await dctx.closeSession()
        }
        dctx.feeds.delete(sid)
        dctx.hosted.delete(sid)
        deleteSessionPermanently(sid, rootCwd)
      }
      const stored = listSessionSummaries(dctx.cwd, { excludeEmpty: false }).map(
        mapStoredSessionSummary,
      )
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
      const current = dctx.getSession()
      const sid = typeof args.sid === "string" && args.sid ? args.sid : (current?.sessionId ?? "")
      if (!sid) return err("SESSION_MISMATCH", "sid wajib diisi")
      const loaded = loadSession(sid, dctx.cwd)
      const turns = listUserTurns(sid, dctx.cwd, { includeMessages: false })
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
        usageSummary,
        ...(current && current.sessionId === sid
          ? { live: liveSessionSummary(current, host) }
          : {
              openApprovals: host ? host.approvals.listOpen(sid) : [],
              openAsks: host ? host.asks.listOpen(sid) : [],
            }),
      })
    },

    async submitTurn(args) {
      const current = dctx.getSession()
      if (!current) return err("NOT_FOUND", "belum ada sesi aktif — panggil session.open dulu")
      const sid = typeof args.sid === "string" && args.sid ? args.sid : current.sessionId
      if (sid !== current.sessionId) {
        return err("SESSION_MISMATCH", "sid tidak cocok dengan sesi aktif daemon")
      }
      await awaitSettlingIfDone(current)
      if (dctx.isRunning() || current.runState().status === "RUNNING") {
        return err("RUN_TERMINAL", "turn sedang berjalan; gunakan turn.steer atau interrupt dulu")
      }
      const prompt = typeof args.prompt === "string" ? args.prompt.trim() : ""
      if (!prompt) return err("PROTOCOL_ERROR", "args.prompt wajib non-kosong")

      const rootCwd = current.cwd ?? dctx.cwd ?? process.cwd()
      const expanded = await expandMentions(prompt, rootCwd)
      const autonomousPrompt = args.autonomous === true || dctx.autonomous
      dctx.startTurn(current, expanded.prompt, autonomousPrompt)
      return ok({
        accepted: true,
        sid: current.sessionId,
        mentionNotes: expanded.notes,
      })
    },

    async steerTurn(args) {
      const current = dctx.getSession()
      if (!current) return err("NOT_FOUND", "belum ada sesi aktif")
      const sid = typeof args.sid === "string" && args.sid ? args.sid : current.sessionId
      if (sid !== current.sessionId) return err("SESSION_MISMATCH", "sid tidak cocok")
      const text = typeof args.text === "string" ? args.text.trim() : ""
      if (!text) return err("PROTOCOL_ERROR", "args.text wajib non-kosong")
      const rootCwd = current.cwd ?? dctx.cwd ?? process.cwd()
      const expanded = await expandMentions(text, rootCwd)
      const steered = current.session.steer(expanded.prompt)
      return ok({ steered, sid: current.sessionId })
    },

    async setMode(args) {
      const current = dctx.getSession()
      if (!current) return err("NOT_FOUND", "belum ada sesi aktif")
      const sid = typeof args.sid === "string" && args.sid ? args.sid : current.sessionId
      if (sid !== current.sessionId) return err("SESSION_MISMATCH", "sid tidak cocok")

      if (typeof args.workMode === "string" && args.workMode) {
        const wm = resolveRequestedWorkMode(args.workMode)
        if (!wm) {
          return err("PROTOCOL_ERROR", "workMode hanya mendukung DISCUSS atau BUILD")
        }
        if (!current.workModeControl) {
          return err("SCOPE_DENIED", "workMode tidak dapat diubah pada sesi terpolicy")
        }
        current.workModeControl.setWorkMode(wm)
      }
      if (typeof args.permissionMode === "string" && args.permissionMode) {
        const pm = args.permissionMode.toLowerCase()
        if (
          pm !== "auto" &&
          pm !== "ask" &&
          pm !== "readonly" &&
          pm !== "plan" &&
          pm !== "unrestricted"
        ) {
          return err(
            "PROTOCOL_ERROR",
            "permissionMode hanya mendukung auto | ask | readonly | plan | unrestricted",
          )
        }
        if (!current.permissions) {
          return err("SCOPE_DENIED", "permissionMode tidak dapat diubah pada sesi ini")
        }
        current.permissions.setMode(pm)
      }
      return ok(liveSessionSummary(current, dctx.getHost()))
    },

    async setWorkspaceRoots(args) {
      const current = dctx.getSession()
      if (!current) return err("NOT_FOUND", "belum ada sesi aktif")
      const sid = typeof args.sid === "string" && args.sid ? args.sid : current.sessionId
      if (sid !== current.sessionId) return err("SESSION_MISMATCH", "sid tidak cocok")
      if (current.permissions?.getMode() !== "unrestricted" || current.workMode !== "EXECUTE") {
        return err(
          "SCOPE_DENIED",
          "workspace roots hanya dapat diubah pada sesi UNRESTRICTED + EXECUTE",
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
        const live = dctx.getSession()
        if (!live || live.sessionId !== sid) {
          response = err("SESSION_MISMATCH", "sesi berubah sebelum grant diterapkan")
          return
        }
        if (live.permissions?.getMode() !== "unrestricted" || live.workMode !== "EXECUTE") {
          response = err("SCOPE_DENIED", "mode sesi berubah sebelum grant diterapkan")
          return
        }
        const setRoots = live.permissions?.setWorkspaceRoots
        if (!setRoots) {
          response = err("SCOPE_DENIED", "sesi tidak mendukung workspace roots")
          return
        }
        const existing = live.permissions.getWorkspaceRoots?.() ?? []
        const nextRoots = roots.length === 0 ? [] : [...existing, ...roots]
        if (nextRoots.length > 4) {
          response = err("PROTOCOL_ERROR", "maksimal 4 workspace tambahan per sesi")
          return
        }
        try {
          await setRoots(nextRoots)
          response = ok({ workspaceRoots: live.permissions.getWorkspaceRoots?.() ?? [] })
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
      const current = dctx.getSession()
      if (!current) return err("NOT_FOUND", "belum ada sesi aktif")
      const sid = typeof args.sid === "string" && args.sid ? args.sid : current.sessionId
      if (sid !== current.sessionId) return err("SESSION_MISMATCH", "sid tidak cocok")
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
      persistModelChoice(model, current.modelRef)
      return ok(liveSessionSummary(current, dctx.getHost()))
    },

    async rewindSession(args) {
      const current = dctx.getSession()
      if (!current) return err("NOT_FOUND", "belum ada sesi aktif")
      const sid = typeof args.sid === "string" && args.sid ? args.sid : current.sessionId
      if (sid !== current.sessionId) return err("SESSION_MISMATCH", "sid tidak cocok")
      await awaitSettlingIfDone(current)
      if (dctx.isRunning() || current.runState().status === "RUNNING") {
        return err("RUN_TERMINAL", "tidak dapat rewind saat turn berjalan")
      }
      const rootCwd = current.cwd ?? dctx.cwd ?? process.cwd()
      const action = typeof args.action === "string" ? args.action : "undo"

      if (action === "redo") {
        const rec = await readRewindRecord(sid, rootCwd)
        if (!rec) return err("NOT_FOUND", "tidak ada catatan redo untuk sesi ini")
        try {
          const restored = await restoreRewindTarget(rec, rootCwd)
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
        return ok({ action: "undo", ...result, prompt: target.prompt })
      } catch (e) {
        return err("PROTOCOL_ERROR", (e as Error).message)
      }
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
      const rootCwd = dctx.cwd ?? process.cwd()
      const fastMode = args?.fast === true
      if (args?.refresh === true) workspaceFilesCache.delete(rootCwd)
      const [cfg, lang, files] = await Promise.all([
        loadConfig(rootCwd, { allowLocal: dctx.allowLocalConfig }),
        loadLang().then((v) => v ?? currentLocale()),
        listWorkspaceFiles(rootCwd, 400, fastMode ? 450 : 3_000),
      ])
      const current = dctx.getSession()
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
        providers: cfg.providers.map((p) => ({
          id: p.id,
          baseUrl: p.baseUrl,
          models: p.models ?? [],
          modelDetails: Object.fromEntries(
            (p.models ?? []).map((model) => {
              const context = resolveContextWindow(cfg, `${p.id}::${model}`)
              const options = effortOptionsForModel(model)
              const selectedEffort = p.reasoningEfforts?.[model] ?? "default"
              return [
                model,
                {
                  contextWindowTokens: context.tokens,
                  contextWindowSource: context.origin
                    ? `${context.source} · ${context.origin}`
                    : context.source,
                  reasoningOptions: options,
                  reasoningEffort: options.includes(
                    selectedEffort as "default" | "low" | "medium" | "high",
                  )
                    ? selectedEffort
                    : "default",
                  ...(p.reasoningEffort ? { providerReasoningEffort: p.reasoningEffort } : {}),
                },
              ]
            }),
          ),
          auth: p.auth ?? "apikey",
          hasApiKey: Boolean(p.apiKey && p.apiKey.trim().length > 0),
        })),
        mcpServers: (cfg.mcpServers ?? []).map((m) => ({
          id: m.id,
          command: m.command ?? m.url ?? "",
        })),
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
        if (keepExistingKey || !apiKey) {
          try {
            const cfg = await loadConfig(dctx.cwd ?? process.cwd(), {
              allowLocal: dctx.allowLocalConfig,
            })
            existing = cfg.providers.find((p) => p.id === id)
          } catch {}
        }
        if (!apiKey && keepExistingKey && existing?.apiKey) {
          apiKey = existing.apiKey
        }
        const rawAuth = (entry as { auth?: unknown }).auth ?? existing?.auth
        const nextAuth: ProviderEntry["auth"] =
          rawAuth === "oauth"
            ? "oauth"
            : rawAuth === "apikey" || rawAuth === "apiKey"
              ? "apikey"
              : undefined
        if (nextAuth !== "oauth" && !apiKey) {
          return err("PROTOCOL_ERROR", "API key wajib diisi untuk provider non-OAuth")
        }
        let models = Array.isArray(entry.models)
          ? entry.models.filter((m): m is string => typeof m === "string" && m.trim().length > 0)
          : []
        let detectedExtra: Partial<ProviderEntry> = {}
        if (models.length === 0 && nextAuth !== "oauth" && apiKey) {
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
        }
        const { apiKey: _oldKey, ...existingWithoutKey } = existing ?? {}
        // Simpan provider UI Desktop selalu ke config global (~/.minicode/config.json) agar API key tak menulis ke repo kerja.
        await saveProvider(
          {
            ...existingWithoutKey,
            id,
            baseUrl,
            apiKey: nextAuth === "oauth" ? apiKey || "" : apiKey,
            models,
            ...detectedExtra,
            ...(nextAuth ? { auth: nextAuth } : {}),
          },
          { global: true },
        )
        if (dctx.getSession()) {
          await reloadProviders(dctx.cwd, { allowLocal: dctx.allowLocalConfig }).catch(() => {})
        }
        return ok({ saved: id, models })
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
        return ok({ updated: syncRes.updated, failed: syncRes.failed })
      }
      if (action === "provider.remove") {
        const id = typeof args.id === "string" ? args.id.trim() : ""
        if (!id) return err("PROTOCOL_ERROR", "args.id wajib diisi")
        await removeProvider(id, { global: true })
        if (dctx.getSession()) {
          await reloadProviders(dctx.cwd, { allowLocal: dctx.allowLocalConfig }).catch(() => {})
        }
        return ok({ removed: id })
      }
      return err("PROTOCOL_ERROR", `config action tak dikenal: ${action}`)
    },
  }
}
