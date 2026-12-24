// Manajer koneksi dan spawn latar belakang `minicode daemon` untuk Desktop.
//
// Menjaga kontrak arsitektur:
// - Setiap workspace (`cwd`) memiliki proses daemon sendiri (`<cwd>/.minicode`).
// - Saat aplikasi desktop dibuka: probeDaemon() → attach ke daemon hidup atau
//   spawn `minicode daemon start` sebagai proses detached (`windowsHide: true`).
// - Saat jendela desktop ditutup: cukup disconnect `DaemonClient` (daemon tetap
//   berjalan di latar belakang); stop penuh hanya jika operator memilih Stop Daemon.

import { randomUUID } from "node:crypto"
import {
  closeSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import {
  copyFile as copyFileAsync,
  lstat as lstatAsync,
  mkdir as mkdirAsync,
  open as openAsync,
  readdir as readdirAsync,
  rename as renameAsync,
  stat as statAsync,
  unlink as unlinkAsync,
  writeFile as writeFileAsync,
} from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path"
import { issueCapabilityFromEndpoint } from "../../../src/daemon/capability.ts"
import { DaemonClient, probeDaemon } from "../../../src/daemon/client.ts"
import {
  type DaemonEndpoint,
  discover,
  isPidAlive,
  readEndpoint,
  terminateStuckDaemonProcess,
  terminateVerifiedCliProcess,
} from "../../../src/daemon/discovery.ts"
import { ensureDaemonRunning, resolveDaemonSpawnCommand } from "../../../src/daemon/launcher.ts"
import type { DaemonScope, ServerMessage } from "../../../src/daemon/protocol.ts"
import { isPrivateHost } from "../../../src/lib/net.ts"
import { isProcessAlive } from "../../../src/session/authority.ts"
import { loadLocalWorkspaceMeta } from "../../../src/session/local-meta.ts"
import { peekLatestSession, peekSession, type PeekedSession } from "../../../src/session/peek.ts"
import {
  deleteSessionPermanently,
  listRunningSessionsReadOnly,
  listSessionSummariesReadOnly,
  openLocalSessionReadOnly,
  setSessionFlags,
  setSessionTitle,
} from "../../../src/session/persistence.ts"
import { normalizeUserSessionTitle } from "../../../src/session/title.ts"
import { clearWorkspaceFilesCache } from "../../../src/session/workspace-files.ts"
import { readActiveSessionAuthoritiesReadOnly } from "../../../src/task/store.ts"
import { formatFriendlyError } from "../shared/errors.ts"
import { canReuseHistory, historyCacheKey, trimHistoryCache, type SessionHistoryEntry } from "./session-history-cache.ts"
import {
  type DesktopPhase,
  recordDesktopMetric,
  roundMetricMs,
} from "./desktop-metrics.ts"
import { stopAppInstallLockProcesses } from "./win-update-locks.ts"
import {
  MAX_ATTACHMENT_COUNT,
  MAX_ATTACHMENT_FILE_BYTES,
  MAX_ATTACHMENT_FOLDER_DEPTH,
  MAX_ATTACHMENT_FOLDER_FILES,
  MAX_ATTACHMENT_TOTAL_BYTES,
  validateAttachmentEntries,
} from "../shared/attachments.ts"
import { AttachmentSelections, type AttachmentSelection } from "./attachment-selections.ts"
import type {
  DesktopApprovalDto,
  DesktopAttachmentSelectionDto,
  DesktopAskDto,
  DesktopDaemonInfo,
  DesktopHistoryPageDto,
  DesktopHistoryWindowDto,
  DesktopLang,
  DesktopLiveSummary,
  DesktopPermissionMode,
  DesktopReadOnlyWatchDto,
  DesktopRecentWorkspaceDto,
  DesktopSessionListDto,
  DesktopSessionOwnerDto,
  DesktopSessionStateDto,
  DesktopTurnRecord,
  DesktopWorkMode,
  DesktopWorkspaceMetaDto,
} from "../shared/rpc.ts"

const DESKTOP_SCOPES: DaemonScope[] = [
  "subscribe",
  "read:session",
  "control:session",
  "approve",
  "admin",
]

const CAPABILITY_TTL_MS = 12 * 60 * 60 * 1000
const DAEMON_SPAWN_WAIT_MS = 15_000
const DELTA_FLUSH_MS = 20
const ACK_COALESCE_MS = 180
// Pool dibatasi 2 (proyek aktif + satu sebelumnya): tiap daemon yang pernah
// mount menahan ~170-220 MB, jadi menambah slot berarti menambah risiko RSS.
const MAX_POOLED_CLIENTS = 2
// Dua menit: cukup untuk bolak-balik proyek tanpa spawn ulang, tetapi daemon
// yang tidak lagi disentuh tetap dilepas agar RAM kembali ke OS.
const POOLED_IDLE_REAP_MS = 120_000
const REPLAY_BATCH_CHUNK = 400
// Window awal histori Desktop: 40 turn terbaru (renderer menampilkan 14 lalu
// memuat bertahap dari halaman berikutnya). Bisa diturunkan lewat env untuk uji.
const DEFAULT_HISTORY_WINDOW_TURNS = 40
const MAX_CROSS_PROJECT_CACHE = 24
const MAX_WORKSPACE_CACHE = 12
const CROSS_PROJECT_SNAPSHOT_TTL_MS = 15_000

function desktopHistoryTurnLimit(): number {
  const raw = Number(process.env.MINICODE_DESKTOP_HISTORY_TURNS ?? "")
  return Number.isFinite(raw) && raw > 0 ? Math.min(120, Math.floor(raw)) : DEFAULT_HISTORY_WINDOW_TURNS
}

function trimLruMap<K, V>(map: Map<K, V>, max: number): void {
  while (map.size > max) {
    const oldest = map.keys().next()
    if (oldest.done) break
    map.delete(oldest.value)
  }
}

// P3 (peek tanpa daemon) — default OFF sesuai rencana rilis: boot hanya membaca
// SQLite/config lokal, daemon baru lahir saat ada kerja (prompt/rewind/aksi
// kernel). `1`/`true` mengaktifkan; nilai lain mempertahankan jalur lama.
function desktopPeekEnabled(): boolean {
  const raw = (process.env.MINICODE_DESKTOP_PEEK ?? "").trim().toLowerCase()
  return raw === "1" || raw === "true"
}

interface PooledClient {
  key: string
  cwd: string
  client: DaemonClient
  issuedAt: number
  unsub: () => void
  ep?: DaemonEndpoint | null
}

function poolKeyForCwd(cwd: string): string {
  return resolve(cwd).replace(/[\\/]+$/, "").toLowerCase()
}

export interface DaemonEmitSink {
  daemonStatus: (info: DesktopDaemonInfo) => void
  streamReset: (p: { sid: string; phase: "replay" | "live" }) => void
  domainEvent: (p: { sid: string; seq: number; provenance: string; event: unknown }) => void
  replayBatch?: (p: {
    sid: string
    events: Array<{ seq: number; provenance: string; event: unknown }>
  }) => void
  streamPhase: (p: { sid: string; phase: "replay" | "live"; atSeq?: number }) => void
  liveDelta: (p: {
    sid: string
    ts?: number
    textDelta?: string
    thinkingDelta?: string
    turnId?: number
    progress?: { toolCallId: string; message: string }
    retry?: unknown
    metrics?: unknown
    notice?: string
    sessionTitle?: string
    sessionReleased?: { sid: string; reason?: string }
    attempt?: {
      phase?: string
      attemptId?: number
      hadVisibleOutput?: boolean
      reason?: string
    }
  }) => void
  approvalRequested: (a: DesktopApprovalDto) => void
  approvalSettled?: (p: { approvalId: string; sid: string; state: string }) => void
  askRequested: (a: DesktopAskDto) => void
  askSettled?: (p: {
    askId: string
    sid: string
    reason: "answered" | "declined" | "expired" | "cancelled"
  }) => void
  stateChanged?: (p: {
    kind: "session_state" | "sessions_changed" | "config_changed"
    sid?: string
    live?: DesktopLiveSummary
    activeSid?: string | null
    lang?: DesktopLang
    providersChanged?: boolean
  }) => void
}

export interface DesktopWindowFrame {
  x?: number
  y?: number
  width: number
  height: number
  maximized?: boolean
}

interface DesktopPersistedState {
  lastCwd?: string
  recentCwds?: string[]
  /** Proyek yang disembunyikan dari sidebar; sesi & berkas tetap utuh. */
  hiddenProjects?: string[]
  /** Sesi terakhir per proyek; dipakai boot peek agar tidak menebak dari urutan. */
  lastSessionByCwd?: Record<string, string>
  windowFrame?: DesktopWindowFrame
  sidebarWidth?: number
  sidebarOpen?: boolean
  /** Notifikasi OS saat ada dialog tertunda (default aktif hanya saat unfokus). */
  notificationsEnabled?: boolean
  /** Epoch ms; notifikasi dijeda sampai waktu ini. */
  notificationsPausedUntil?: number
  lastReportedUpdateTxId?: string
}

const MAX_RECENT_WORKSPACES = 8
const MAX_HIDDEN_PROJECTS = 50

function sameWorkspacePath(a: string, b: string): boolean {
  const na = resolve(a).replace(/[\\/]+$/, "")
  const nb = resolve(b).replace(/[\\/]+$/, "")
  return process.platform === "win32" ? na.toLowerCase() === nb.toLowerCase() : na === nb
}

export function toRecentWorkspaceDto(cwd: string): DesktopRecentWorkspaceDto {
  const clean = resolve(cwd).replace(/[\\/]+$/, "") || resolve(cwd)
  const name = basename(clean) || clean
  const parentRaw = dirname(clean)
  const parentClean = parentRaw && parentRaw !== clean ? parentRaw.replace(/\\/g, "/") : ""
  return {
    cwd: clean,
    name,
    parentPath: parentClean,
  }
}

export function loadRecentDesktopWorkspaces(): DesktopRecentWorkspaceDto[] {
  const state = readDesktopState()
  const rawList: string[] = []
  if (typeof state.lastCwd === "string" && state.lastCwd.trim()) rawList.push(state.lastCwd.trim())
  if (Array.isArray(state.recentCwds)) {
    for (const entry of state.recentCwds) {
      if (typeof entry === "string" && entry.trim()) rawList.push(entry.trim())
    }
  }
  const out: DesktopRecentWorkspaceDto[] = []
  for (const item of rawList) {
    let resolved: string
    try {
      resolved = resolve(item)
    } catch {
      continue
    }
    if (isInternalAppDir(resolved) || !existsSync(resolved)) continue
    if (out.some((x) => sameWorkspacePath(x.cwd, resolved))) continue
    out.push(toRecentWorkspaceDto(resolved))
    if (out.length >= MAX_RECENT_WORKSPACES) break
  }
  return out
}

/** Daftar proyek tersembunyi yang tahan terhadap path duplikat/kasing berbeda. */
export function loadHiddenDesktopProjects(): string[] {
  const raw = readDesktopState().hiddenProjects
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  for (const entry of raw) {
    if (typeof entry !== "string" || !entry.trim()) continue
    let resolved: string
    try {
      resolved = resolve(entry.trim())
    } catch {
      continue
    }
    if (isInternalAppDir(resolved)) continue
    if (out.some((p) => sameWorkspacePath(p, resolved))) continue
    out.push(resolved)
    if (out.length >= MAX_HIDDEN_PROJECTS) break
  }
  return out
}

export function recordRecentDesktopCwd(cwd: string): DesktopRecentWorkspaceDto[] {
  let resolved: string
  try {
    resolved = resolve(cwd)
  } catch {
    return loadRecentDesktopWorkspaces()
  }
  if (isInternalAppDir(resolved)) return loadRecentDesktopWorkspaces()
  const existing = loadRecentDesktopWorkspaces()
    .map((w) => w.cwd)
    .filter((p) => !sameWorkspacePath(p, resolved))
  const nextCwds = [resolved, ...existing].slice(0, MAX_RECENT_WORKSPACES)
  // Membuka proyek selalu memunculkannya kembali; hide bukan pengunci permanen.
  const hidden = loadHiddenDesktopProjects().filter((p) => !sameWorkspacePath(p, resolved))
  writeDesktopState({ lastCwd: resolved, recentCwds: nextCwds, hiddenProjects: hidden })
  return nextCwds.map(toRecentWorkspaceDto)
}

/**
 * Sembunyikan/pulihkan proyek dari sidebar tanpa menyentuh sesi atau berkas.
 * Saat hide, proyek juga dicabut dari recent/lastCwd dan lastSessionByCwd agar
 * boot berikutnya tidak auto-membuka proyek yang sengaja disembunyikan.
 */
export function setDesktopProjectHidden(
  cwd: string,
  hidden: boolean,
): { recentWorkspaces: DesktopRecentWorkspaceDto[]; hiddenProjects: string[] } {
  let resolved: string
  try {
    resolved = resolve(cwd)
  } catch {
    return { recentWorkspaces: loadRecentDesktopWorkspaces(), hiddenProjects: loadHiddenDesktopProjects() }
  }
  if (!isInternalAppDir(resolved)) {
    if (!hidden) {
      writeDesktopState({
        hiddenProjects: loadHiddenDesktopProjects().filter((p) => !sameWorkspacePath(p, resolved)),
      })
      recordRecentDesktopCwd(resolved)
    } else {
      const state = readDesktopState()
      const hiddenProjects = [
        resolved,
        ...loadHiddenDesktopProjects().filter((p) => !sameWorkspacePath(p, resolved)),
      ].slice(0, MAX_HIDDEN_PROJECTS)
      const recentCwds = loadRecentDesktopWorkspaces()
        .map((w) => w.cwd)
        .filter((p) => !sameWorkspacePath(p, resolved))
      const nextLast =
        typeof state.lastCwd === "string" && sameWorkspacePath(state.lastCwd, resolved)
          ? recentCwds[0]
          : state.lastCwd
      const lastSessionByCwd = { ...(state.lastSessionByCwd ?? {}) }
      delete lastSessionByCwd[poolKeyForCwd(resolved)]
      writeDesktopState({
        ...(nextLast ? { lastCwd: nextLast } : { lastCwd: undefined }),
        recentCwds,
        hiddenProjects,
        lastSessionByCwd,
      })
    }
  }
  return { recentWorkspaces: loadRecentDesktopWorkspaces(), hiddenProjects: loadHiddenDesktopProjects() }
}

const DEFAULT_WINDOW_FRAME: DesktopWindowFrame = {
  width: 1080,
  height: 780,
}

function desktopStatePath(): string {
  const base = process.env.MINICODE_HOME?.trim() || homedir()
  return join(base, ".minicode", "desktop-state.json")
}

function sharedHistoryPath(): string {
  const base = process.env.MINICODE_HOME?.trim() || homedir()
  return join(base, ".minicode", "history")
}

const MAX_SHARED_HISTORY_ENTRIES = 1_000

/** Baca histori prompt bersama `~/.minicode/history` (format identik dengan CLI). */
export function loadSharedPromptHistory(limit = 200): string[] {
  try {
    const raw = readFileSync(sharedHistoryPath(), "utf8")
    const out: string[] = []
    for (const line of raw.split("\n")) {
      if (!line) continue
      if (line.startsWith('"')) {
        try {
          const parsed: unknown = JSON.parse(line)
          if (typeof parsed === "string" && parsed.trim()) {
            out.push(parsed)
            continue
          }
        } catch {}
      }
      const trimmed = line.trim()
      if (trimmed) out.push(trimmed)
    }
    return out.slice(-Math.max(1, limit))
  } catch {
    return []
  }
}

const SHARED_HISTORY_LOCK_WAIT_MS = 2_000
const SHARED_HISTORY_LOCK_STALE_MS = 5_000
const SHARED_HISTORY_LOCK_RETRY_CODES = new Set(["EPERM", "EACCES", "EBUSY", "EAGAIN", "ENOTEMPTY"])

function isTransientSharedHistoryLockError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code
  return typeof code === "string" && SHARED_HISTORY_LOCK_RETRY_CODES.has(code)
}

function unlinkSharedHistoryLockFile(path: string): boolean {
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      unlinkSync(path)
      return true
    } catch (err) {
      if ((err as NodeJS.ErrnoException | null)?.code === "ENOENT") return true
      if (!isTransientSharedHistoryLockError(err)) return false
      Bun.sleepSync(10 * (attempt + 1))
    }
  }
  return false
}

function releaseSharedHistoryLock(path: string, token: string): void {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      if (readFileSync(path, "utf8") !== token) return
      unlinkSharedHistoryLockFile(path)
      return
    } catch (err) {
      if ((err as NodeJS.ErrnoException | null)?.code === "ENOENT") return
      if (!isTransientSharedHistoryLockError(err)) return
      Bun.sleepSync(10 * (attempt + 1))
    }
  }
}

function tryReclaimStaleSharedHistoryLock(lock: string, token: string): boolean {
  const guard = `${lock}.reclaim`
  let fd: number | undefined
  try {
    fd = openSync(guard, "wx", 0o600)
    writeFileSync(fd, token, "utf8")
    closeSync(fd)
    fd = undefined
  } catch (err) {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {}
    }
    if ((err as NodeJS.ErrnoException | null)?.code === "EEXIST") {
      try {
        const gst = statSync(guard)
        if (Date.now() - gst.mtimeMs > SHARED_HISTORY_LOCK_STALE_MS) unlinkSharedHistoryLockFile(guard)
      } catch {}
    }
    return false
  }
  try {
    const st = statSync(lock)
    if (Date.now() - st.mtimeMs > SHARED_HISTORY_LOCK_STALE_MS) {
      unlinkSharedHistoryLockFile(lock)
      return true
    }
    return false
  } catch (err) {
    return (err as NodeJS.ErrnoException | null)?.code === "ENOENT"
  } finally {
    releaseSharedHistoryLock(guard, token)
  }
}

/** Tambahkan entri prompt ke `~/.minicode/history` secara atomik agar sinkron ke CLI. */
// Antrean tulis history: dipanggil per submit prompt dari main process.
// Versi sinkron lama memblokir event loop (read+parse+tulis+lock sleepSync);
// kini dijadwalkan berurutan secara async dan bisa di-flush di test.
let sharedHistoryChain: Promise<void> = Promise.resolve()

/** Tunggu antrean tulis history selesai (untuk test). */
export function flushSharedPromptHistory(): Promise<void> {
  return sharedHistoryChain
}

async function withSharedHistoryLockAsync<T>(file: string, fn: () => Promise<T>): Promise<T> {
  const lock = `${file}.lock`
  const token = randomUUID()
  const deadline = Date.now() + SHARED_HISTORY_LOCK_WAIT_MS
  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
  for (;;) {
    try {
      const handle = await openAsync(lock, "wx", 0o600)
      try {
        await handle.writeFile(token, "utf8")
      } finally {
        await handle.close()
      }
      break
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code
      if (code !== "EEXIST") {
        if (isTransientSharedHistoryLockError(err) && Date.now() < deadline) {
          await sleep(15)
          continue
        }
        throw err
      }
    }
    try {
      const st = await statAsync(lock)
      if (Date.now() - st.mtimeMs > SHARED_HISTORY_LOCK_STALE_MS) {
        tryReclaimStaleSharedHistoryLock(lock, token)
        if (Date.now() < deadline) {
          await sleep(5)
          continue
        }
      }
    } catch (err) {
      if (isTransientSharedHistoryLockError(err) && Date.now() < deadline) {
        await sleep(15)
        continue
      }
      if ((err as NodeJS.ErrnoException | null)?.code === "ENOENT") continue
    }
    if (Date.now() >= deadline) throw new Error(`shared history lock timeout: ${lock}`)
    await sleep(10)
  }
  try {
    return await fn()
  } finally {
    releaseSharedHistoryLock(lock, token)
  }
}

async function appendSharedPromptHistoryAsync(clean: string): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const file = sharedHistoryPath()
      await mkdirAsync(dirname(file), { recursive: true })
      await withSharedHistoryLockAsync(file, async () => {
        const existing = loadSharedPromptHistory(MAX_SHARED_HISTORY_ENTRIES).filter(
          (e) => e !== clean,
        )
        existing.push(clean)
        const capped = existing.slice(-MAX_SHARED_HISTORY_ENTRIES)
        const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`
        try {
          const payload = `${capped.map((e) => JSON.stringify(e)).join("\n")}\n`
          await writeFileAsync(tmp, payload, {
            encoding: "utf8",
            mode: 0o600,
            flag: "wx",
          })
          await renameAsync(tmp, file)
        } catch (err) {
          try {
            await unlinkAsync(tmp)
          } catch {}
          throw err
        }
      })
      return
    } catch (err) {
      if (!isTransientSharedHistoryLockError(err) || attempt === 4) return
      await new Promise<void>((r) => setTimeout(r, 15 * (attempt + 1)))
    }
  }
}

/** Tambahkan entri prompt ke `~/.minicode/history` secara atomik (async antre). */
export function appendSharedPromptHistory(entry: string): void {
  const clean = entry.trim()
  if (!clean) return
  sharedHistoryChain = sharedHistoryChain
    .then(() => appendSharedPromptHistoryAsync(clean))
    .catch(() => {})
}

/**
 * Baca snapshot sesi & status aktif proyek lain secara READ-ONLY tanpa membuat berkas
 * maupun men-spawn daemon baru, agar sidebar multi-proyek selalu lengkap & sinkron.
 */
export function readWorkspaceSessionsSnapshotReadOnly(
  wsCwd: string,
  now = Date.now(),
): DesktopSessionListDto {
  // Satu koneksi read-only untuk ringkasan + running (sebelumnya dua open DB
  // terpisah per proyek setiap poll). Handle selalu ditutup sebelum kembali.
  const sessionsDb = openLocalSessionReadOnly(wsCwd)
  let storedRows: ReturnType<typeof listSessionSummariesReadOnly>
  let runningBySid: ReturnType<typeof listRunningSessionsReadOnly>
  try {
    // Sesi tanpa pesan/turn (mount kosong yang belum pernah menerima prompt)
    // tidak boleh muncul di sidebar; `hasContent` juga menutup sesi legacy yang
    // punya histori tanpa baris turn_ledger.
    storedRows = listSessionSummariesReadOnly(wsCwd, {
      excludeEmpty: false,
      localOnly: true,
      ...(sessionsDb ? { db: sessionsDb } : {}),
    }).filter((s) => s.hasContent)
    if (storedRows.length === 0) return { hosted: [], stored: [] }
    runningBySid = listRunningSessionsReadOnly(wsCwd, {
      localOnly: true,
      ...(sessionsDb ? { db: sessionsDb } : {}),
    })
  } finally {
    try {
      sessionsDb?.close()
    } catch {}
  }
  const authorities = readActiveSessionAuthoritiesReadOnly(wsCwd, now)
  const authBySid = new Map(authorities.map((a) => [a.sessionId, a]))
  const disc = discover(wsCwd, now)
  const daemonPid = disc.lease?.pid ?? null
  const hosted: DesktopSessionListDto["hosted"] = []
  const stored: DesktopSessionListDto["stored"] = storedRows.map((s) => {
    const auth = authBySid.get(s.id)
    let activeOwner: DesktopSessionOwnerDto | undefined
    if (auth) {
      const alive = isProcessAlive(auth.ownerPid)
      if (alive) {
        const isDaemon = daemonPid !== null && auth.ownerPid === daemonPid
        const run = runningBySid.get(s.id)
        activeOwner = {
          source: isDaemon ? "daemon" : "cli",
          pid: auth.ownerPid,
          alive: true,
          running: Boolean(run),
          ...(run?.runId ? { runId: run.runId } : {}),
        }
        if (isDaemon && run) {
          hosted.push({
            sid: s.id,
            hosted: true,
            cwd: s.cwd || wsCwd,
            runId: run.runId,
            runStatus: "RUNNING",
          })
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
    return {
      sid: s.id,
      createdAt: s.created_at,
      updatedAt: s.updated_at,
      cwd: s.cwd || wsCwd,
      hasContent: true,
      ...(s.title ? { title: s.title } : {}),
      ...(s.preview ? { preview: s.preview } : {}),
      ...(s.pinned ? { pinned: true } : {}),
      ...(s.archived ? { archived: true } : {}),
      turnCount: s.turnCount,
      ...(activeOwner ? { activeOwner } : {}),
    }
  })
  return { hosted, stored }
}

function readDesktopState(): DesktopPersistedState {
  try {
    const raw = readFileSync(desktopStatePath(), "utf8")
    const parsed = JSON.parse(raw) as unknown
    if (parsed && typeof parsed === "object") return parsed as DesktopPersistedState
  } catch {}
  return {}
}

function writeDesktopState(patch: Partial<DesktopPersistedState>): void {
  try {
    const target = desktopStatePath()
    const next = { ...readDesktopState(), ...patch }
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, JSON.stringify(next, null, 2), "utf8")
  } catch {}
}

export function sanitizeWindowFrame(raw: unknown): DesktopWindowFrame {
  if (!raw || typeof raw !== "object") return { ...DEFAULT_WINDOW_FRAME }
  const r = raw as Record<string, unknown>
  const w = typeof r.width === "number" && Number.isFinite(r.width)
    ? Math.max(360, Math.min(3840, Math.round(r.width)))
    : DEFAULT_WINDOW_FRAME.width
  const h = typeof r.height === "number" && Number.isFinite(r.height)
    ? Math.max(320, Math.min(2160, Math.round(r.height)))
    : DEFAULT_WINDOW_FRAME.height
  // Abaikan koordinat minimize Win32 (~ -32000) agar jendela tidak pernah muncul di luar layar.
  const validX =
    typeof r.x === "number" && Number.isFinite(r.x) && r.x >= -3200 && r.x <= 7680
      ? Math.round(r.x)
      : undefined
  const validY =
    typeof r.y === "number" && Number.isFinite(r.y) && r.y >= -2160 && r.y <= 4320
      ? Math.round(r.y)
      : undefined
  return {
    width: w,
    height: h,
    ...(validX !== undefined && validY !== undefined ? { x: validX, y: validY } : {}),
    ...(r.maximized === true ? { maximized: true } : {}),
  }
}

export function loadWindowFrame(): DesktopWindowFrame {
  return sanitizeWindowFrame(readDesktopState().windowFrame)
}

export function saveWindowFrame(frame: DesktopWindowFrame): void {
  const prev = readDesktopState().windowFrame
  const cleaned = sanitizeWindowFrame(frame)
  // Saat maximized, pertahankan dimensi non-maximized sebelumnya supaya unmaximize kembali rapi.
  if (cleaned.maximized && prev) {
    writeDesktopState({
      windowFrame: {
        width: prev.width,
        height: prev.height,
        ...(prev.x !== undefined && prev.y !== undefined ? { x: prev.x, y: prev.y } : {}),
        maximized: true,
      },
    })
    return
  }
  writeDesktopState({ windowFrame: cleaned })
}

export interface DesktopUiPrefs {
  sidebarWidth?: number
  sidebarOpen?: boolean
  notificationsEnabled?: boolean
  notificationsPausedUntil?: number
}

export function loadDesktopUiPrefs(): DesktopUiPrefs {
  const s = readDesktopState()
  const out: DesktopUiPrefs = {}
  if (typeof s.sidebarWidth === "number" && Number.isFinite(s.sidebarWidth)) {
    out.sidebarWidth = Math.max(180, Math.min(440, Math.round(s.sidebarWidth)))
  }
  if (typeof s.sidebarOpen === "boolean") {
    out.sidebarOpen = s.sidebarOpen
  }
  if (typeof s.notificationsEnabled === "boolean") {
    out.notificationsEnabled = s.notificationsEnabled
  }
  if (typeof s.notificationsPausedUntil === "number" && Number.isFinite(s.notificationsPausedUntil)) {
    out.notificationsPausedUntil = Math.max(0, Math.round(s.notificationsPausedUntil))
  }
  return out
}

export function saveDesktopUiPrefs(patch: DesktopUiPrefs): void {
  const next: Partial<DesktopPersistedState> = {}
  if (typeof patch.sidebarWidth === "number" && Number.isFinite(patch.sidebarWidth)) {
    next.sidebarWidth = Math.max(180, Math.min(440, Math.round(patch.sidebarWidth)))
  }
  if (typeof patch.sidebarOpen === "boolean") {
    next.sidebarOpen = patch.sidebarOpen
  }
  if (typeof patch.notificationsEnabled === "boolean") {
    next.notificationsEnabled = patch.notificationsEnabled
  }
  if (typeof patch.notificationsPausedUntil === "number" && Number.isFinite(patch.notificationsPausedUntil)) {
    next.notificationsPausedUntil = Math.max(0, Math.round(patch.notificationsPausedUntil))
  }
  if (Object.keys(next).length > 0) writeDesktopState(next)
}

export function loadLastReportedUpdateTxId(): string | undefined {
  const raw = readDesktopState().lastReportedUpdateTxId
  return typeof raw === "string" && raw.trim() ? raw.trim() : undefined
}

export function saveLastReportedUpdateTxId(txId: string): void {
  const clean = txId.trim()
  if (!clean) return
  writeDesktopState({ lastReportedUpdateTxId: clean })
}

export function formatWindowTitle(_cwd?: string): string {
  return "Minicode"
}

function isInternalAppDir(dir: string): boolean {
  const norm = dir.replace(/\\/g, "/").replace(/\/+$/, "")
  return (
    /\/desktop\/build\//i.test(norm) ||
    /\/MiniCode(?:-dev|-canary)?\/bin$/i.test(norm) ||
    /\.app\/Contents\/MacOS$/i.test(norm) ||
    /\/Resources\/app(?:\/|$)/i.test(norm) ||
    existsSync(join(norm, "..", "Resources", "app", "minicode-core", "cli", "index.ts")) ||
    /\/desktop$/i.test(norm)
  )
}

export function loadLastDesktopCwd(): string | undefined {
  const parsed = readDesktopState()
  if (
    typeof parsed.lastCwd === "string" &&
    parsed.lastCwd.trim() &&
    existsSync(parsed.lastCwd) &&
    !isInternalAppDir(parsed.lastCwd)
  ) {
    return parsed.lastCwd
  }
  return undefined
}

/**
 * Tentukan workspace awal desktop. Saat Electrobun launcher dijalankan dari
 * `.../desktop/build/.../MiniCode-dev/bin` atau `.../desktop`, naik ke root repo
 * (atau `homedir()` bila di luar repo) supaya daemon tidak berjalan di folder bin.
 */
export function resolveDefaultDesktopCwd(
  rawCwd = process.cwd(),
  saved = loadLastDesktopCwd(),
  envCwd = process.env.MINICODE_DESKTOP_CWD,
): string {
  const fromEnv = envCwd?.trim()
  if (fromEnv) return resolve(fromEnv)
  if (saved && !isInternalAppDir(saved)) return resolve(saved)

  const cur = resolve(rawCwd)
  if (isInternalAppDir(cur)) {
    let dir = cur
    for (let i = 0; i < 10; i++) {
      if (!isInternalAppDir(dir) && (existsSync(join(dir, "cli", "index.ts")) || existsSync(join(dir, ".git")))) {
        return dir
      }
      const parent = dirname(dir)
      if (parent === dir) break
      dir = parent
    }
    return homedir()
  }
  return cur
}

export function saveLastDesktopCwd(cwd: string): void {
  recordRecentDesktopCwd(cwd)
}

/** Temukan root repo lokal (`cli/index.ts`), bundle `minicode-core/cli/index.ts`, atau executable `minicode`. */
export function resolveDaemonCommand(
  cwd: string,
  opts?: { execPath?: string; moduleDir?: string },
): { cmd: string; argsPrefix: string[] } {
  // moduleDir default harus menunjuk bundle Desktop, bukan folder launcher.
  return resolveDaemonSpawnCommand(cwd, { ...opts, moduleDir: opts?.moduleDir ?? import.meta.dir })
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

export function isAllowedExternalUrl(raw: string): boolean {
  try {
    const u = new URL(raw)
    if (u.protocol !== "https:") return false
    // Jangan arahkan browser ke admin lokal/plaintext dari link buatan model.
    // Satu sumber kebenaran dengan web_fetch/MCP: menormalkan trailing dot,
    // bracket IPv6, .localhost, IPv4-mapped/ULA/link-local, dan rentang privat.
    return !isPrivateHost(u.hostname)
  } catch {
    return false
  }
}

const MIME_TO_EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
}
const MAX_CLIPBOARD_IMAGE_BYTES = 15 * 1024 * 1024
const TEMP_ATTACHMENT_DIR = join(tmpdir(), "minicode-desktop-paste")
const TEMP_ATTACHMENT_TTL_MS = 60 * 60 * 1000

const WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i

function cleanAttachmentName(raw: string): string {
  const leaf = String(raw ?? "").replace(/\\/g, "/").split("/").pop() ?? ""
  let clean = leaf
    .replace(/[<>:"|?*\u0000-\u001f\u007f]/g, "_")
    .replace(/[. ]+$/g, "")
    .trim()
    .slice(0, 180)
  if (!clean || clean === "." || clean === "..") return "attachment"
  if (WINDOWS_RESERVED_NAME.test(clean)) clean = `_${clean}`
  return clean || "attachment"
}

function decodeAttachmentBase64(raw: string, expectedSize: number): Buffer | null {
  const maxEncodedChars = Math.ceil(MAX_ATTACHMENT_FILE_BYTES / 3) * 4
  if (
    raw.length > maxEncodedChars ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(raw)
  ) {
    return null
  }
  const bytes = Buffer.from(raw, "base64")
  if (bytes.byteLength !== expectedSize || bytes.toString("base64") !== raw) return null
  return bytes
}

function isPathWithin(rootPath: string, targetPath: string): boolean {
  const rel = relative(resolve(rootPath), resolve(targetPath))
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel)
}

function pruneStaleTempAttachments(dir = TEMP_ATTACHMENT_DIR, maxAgeMs = TEMP_ATTACHMENT_TTL_MS): void {
  try {
    if (!existsSync(dir)) return
    const now = Date.now()
    for (const name of readdirSync(dir)) {
      const full = join(dir, name)
      try {
        const st = lstatSync(full)
        if (now - st.mtimeMs <= maxAgeMs) continue
        if (st.isDirectory()) rmSync(full, { recursive: true, force: true })
        else if (st.isFile()) unlinkSync(full)
      } catch {}
    }
  } catch {}
}

/** Hapus path sementara + parent UUID kosong milik drop folder (tanpa mengikuti symlink). */
function removeTempAttachmentPath(rawPath: string): void {
  const target = resolve(rawPath)
  const root = resolve(TEMP_ATTACHMENT_DIR)
  const rel = relative(root, target)
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return
  if (existsSync(target)) {
    const st = lstatSync(target)
    if (st.isDirectory()) rmSync(target, { recursive: true, force: true })
    else unlinkSync(target)
  }
  const parent = dirname(target)
  if (parent !== root && dirname(parent) === root && existsSync(parent)) {
    try {
      if (readdirSync(parent).length === 0) rmdirSync(parent)
    } catch {}
  }
}

/** Hapus berkas/folder sementara hanya bila masih berada di direktori attachment Desktop. */
export function discardStagedTempAttachment(rawPath: string): { ok: boolean } {
  try {
    const target = resolve(rawPath)
    const root = resolve(TEMP_ATTACHMENT_DIR)
    const rel = relative(root, target)
    const inside = rel !== "" && !rel.startsWith("..") && !isAbsolute(rel)
    if (!inside) return { ok: false }
    removeTempAttachmentPath(target)
    return { ok: true }
  } catch {
    return { ok: false }
  }
}

interface FolderUploadSession {
  sid: string
  tempParent: string
  folderRoot: string
  name: string
  fileCount: number
  totalBytes: number
  bytesReceived: number
  seenPaths: Set<string>
  createdAt: number
}

const MAX_FOLDER_UPLOAD_CHUNK_BYTES = 1024 * 1024
const MAX_FOLDER_UPLOAD_BASE64_CHARS = Math.ceil(MAX_FOLDER_UPLOAD_CHUNK_BYTES / 3) * 4

function normalizeSafeRelativeFolderPath(raw: unknown): string | null {
  if (typeof raw !== "string") return null
  const rel = raw.replace(/\\/g, "/")
  const parts = rel.split("/")
  if (
    rel === "" ||
    rel.startsWith("/") ||
    parts.some(
      (part) =>
        part === "" ||
        part === "." ||
        part === ".." ||
        part.includes("\0") ||
        part.includes(":") ||
        /[<>:"|?*\u0000-\u001f\u007f]/.test(part) ||
        WINDOWS_RESERVED_NAME.test(part),
    )
  ) {
    return null
  }
  return rel
}

interface FolderFileEntry {
  relPath: string
  absPath: string
  sizeBytes: number
}

function collectFolderFiles(root: string): { files: FolderFileEntry[]; sizeBytes: number } | { error: string } {
  const files: FolderFileEntry[] = []
  let totalBytes = 0
  const walk = (dir: string, prefix: string, depth: number): string | null => {
    if (depth > MAX_ATTACHMENT_FOLDER_DEPTH) return "folder terlalu dalam"
    let entries: string[]
    try {
      entries = readdirSync(dir)
    } catch {
      return "folder tidak dapat dibaca"
    }
    entries.sort()
    for (const name of entries) {
      const abs = join(dir, name)
      const rel = prefix ? `${prefix}/${name}` : name
      let st
      try {
        st = lstatSync(abs)
      } catch {
        return "isi folder tidak dapat dibaca"
      }
      if (st.isSymbolicLink()) return `symlink tidak didukung: ${rel}`
      if (st.isDirectory()) {
        const sub = walk(abs, rel, depth + 1)
        if (sub) return sub
        continue
      }
      if (!st.isFile()) continue
      if (files.length >= MAX_ATTACHMENT_FOLDER_FILES) return `maksimal ${MAX_ATTACHMENT_FOLDER_FILES} berkas per folder`
      if (st.size > MAX_ATTACHMENT_FILE_BYTES) return `${name} (lebih dari 15 MiB)`
      totalBytes += st.size
      files.push({ relPath: rel, absPath: abs, sizeBytes: st.size })
    }
    return null
  }
  const err = walk(root, "", 0)
  if (err) return { error: err }
  return { files, sizeBytes: totalBytes }
}

async function collectFolderFilesAsync(
  root: string,
): Promise<{ files: FolderFileEntry[]; sizeBytes: number } | { error: string }> {
  const files: FolderFileEntry[] = []
  let totalBytes = 0
  const walk = async (dir: string, prefix: string, depth: number): Promise<string | null> => {
    if (depth > MAX_ATTACHMENT_FOLDER_DEPTH) return "folder terlalu dalam"
    let entries: import("node:fs").Dirent[]
    try {
      entries = await readdirAsync(dir, { withFileTypes: true })
    } catch {
      return "folder tidak dapat dibaca"
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      const name = entry.name
      const abs = join(dir, name)
      const rel = prefix ? `${prefix}/${name}` : name
      let st
      try {
        st = await lstatAsync(abs)
      } catch {
        return "isi folder tidak dapat dibaca"
      }
      if (st.isSymbolicLink()) return `symlink tidak didukung: ${rel}`
      if (st.isDirectory()) {
        const sub = await walk(abs, rel, depth + 1)
        if (sub) return sub
        continue
      }
      if (!st.isFile()) continue
      if (files.length >= MAX_ATTACHMENT_FOLDER_FILES) return `maksimal ${MAX_ATTACHMENT_FOLDER_FILES} berkas per folder`
      if (st.size > MAX_ATTACHMENT_FILE_BYTES) return `${name} (lebih dari 15 MiB)`
      totalBytes += st.size
      if (totalBytes > MAX_ATTACHMENT_TOTAL_BYTES) return "ukuran folder melebihi 30 MiB"
      files.push({ relPath: rel, absPath: abs, sizeBytes: st.size })
    }
    return null
  }
  const err = await walk(root, "", 0)
  if (err) return { error: err }
  return { files, sizeBytes: totalBytes }
}

async function copyFolderSecureAsync(src: string, dest: string): Promise<void> {
  const measured = await collectFolderFilesAsync(src)
  if ("error" in measured) throw new Error(measured.error)
  mkdirSync(dest, { recursive: true })
  for (const file of measured.files) {
    // Cek ulang: jika file berubah menjadi symlink setelah pengukuran, jangan ikuti.
    const st = await lstatAsync(file.absPath)
    if (st.isSymbolicLink() || !st.isFile()) throw new Error("berkas berubah saat disalin")
    const target = join(dest, ...file.relPath.split("/"))
    const rel = relative(dest, target)
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) throw new Error("path folder tidak aman")
    mkdirSync(dirname(target), { recursive: true })
    await copyFileAsync(file.absPath, target)
  }
}

function copyFolderSecure(src: string, dest: string): void {
  const measured = collectFolderFiles(src)
  if ("error" in measured) throw new Error(measured.error)
  mkdirSync(dest, { recursive: true })
  for (const file of measured.files) {
    const target = join(dest, ...file.relPath.split("/"))
    const rel = relative(dest, target)
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) throw new Error("path folder tidak aman")
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(file.absPath, target)
  }
}

// Alias untuk konsumen/test lama yang hanya mengenal gambar clipboard.
export const discardStagedClipboardImage = discardStagedTempAttachment

/** Pastikan semua lampiran tersedia di workspace aktif agar tool dapat membacanya. */
export interface StagedPromptAttachments {
  paths: string[]
  error?: string
  /** Salinan host-owned yang dapat dibersihkan bila daemon menolak turn. */
  copiedPaths?: string[]
  /** File clipboard sementara; dihapus hanya setelah daemon menerima turn. */
  temporarySources?: string[]
}

const READABLE_IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"])

/**
 * Lampiran hasil staging disalin ke dalam workspace agar bisa dibaca model.
 * Saat sesi dihapus, salinan itu ikut dihapus — kalau tidak, isi berkas user
 * menetap di `.minicode/attachments/<sid>` selamanya.
 */
export function removeSessionAttachmentDir(cwd: string, sid: string): void {
  const safeSid = sid.replace(/[^A-Za-z0-9_-]/g, "_") || "session"
  try {
    rmSync(join(cwd, ".minicode", "attachments", safeSid), { recursive: true, force: true })
  } catch {}
}

export function stagePromptAttachments(
  cwd: string,
  sid: string,
  filePaths: string[],
  opts: { deferTempCleanup?: boolean } = {},
): StagedPromptAttachments {
  if (!Array.isArray(filePaths)) {
    return { paths: [], error: "Daftar lampiran tidak valid." }
  }
  if (filePaths.length === 0) return { paths: [] }
  if (filePaths.length > MAX_ATTACHMENT_COUNT) {
    return { paths: [], error: `Maksimal ${MAX_ATTACHMENT_COUNT} lampiran per pesan.` }
  }
  const wsRoot = resolve(cwd)
  const tempRoot = resolve(TEMP_ATTACHMENT_DIR)
  const safeSid = sid.replace(/[^A-Za-z0-9_-]/g, "_") || "session"
  const destDir = join(wsRoot, ".minicode", "attachments", safeSid)
  const candidates: Array<{
    src: string
    name: string
    insideWs: boolean
    temporary: boolean
    sizeBytes: number
    isFolder: boolean
  }> = []
  const failed: string[] = []

  for (const raw of filePaths) {
    if (typeof raw !== "string" || !raw.trim()) {
      failed.push("berkas tidak valid")
      continue
    }
    let src: string
    try {
      src = resolve(raw)
    } catch {
      failed.push("berkas tidak valid")
      continue
    }
    if (!existsSync(src)) {
      failed.push(basename(src) || "berkas")
      continue
    }
    let sizeBytes: number
    let isFolder = false
    try {
      const stat = lstatSync(src)
      if (stat.isSymbolicLink()) {
        failed.push(`${basename(src) || "berkas"} (symlink tidak didukung)`)
        continue
      }
      if (stat.isDirectory()) {
        const measured = collectFolderFiles(src)
        if ("error" in measured) {
          failed.push(`${basename(src) || "folder"} (${measured.error})`)
          continue
        }
        isFolder = true
        sizeBytes = measured.sizeBytes
      } else if (stat.isFile()) {
        if (stat.size > MAX_ATTACHMENT_FILE_BYTES) {
          failed.push(`${basename(src) || "berkas"} (lebih dari 15 MiB)`)
          continue
        }
        sizeBytes = stat.size
      } else {
        failed.push(basename(src) || "berkas")
        continue
      }
    } catch {
      failed.push(basename(src) || "berkas")
      continue
    }
    const relWs = relative(wsRoot, src)
    const insideWs = relWs !== "" && !relWs.startsWith("..") && !isAbsolute(relWs)
    const relTemp = relative(tempRoot, src)
    const temporary = relTemp !== "" && !relTemp.startsWith("..") && !isAbsolute(relTemp)
    candidates.push({
      src,
      name: cleanAttachmentName(basename(src) || (isFolder ? "folder" : "berkas")),
      insideWs,
      temporary,
      sizeBytes,
      isFolder,
    })
  }
  const sizeError = validateAttachmentEntries(
    candidates.map((candidate) => ({
      sizeBytes: candidate.sizeBytes,
      kind: candidate.isFolder ? ("folder" as const) : ("file" as const),
    })),
  )
  if (sizeError) failed.push(sizeError)
  if (failed.length > 0) {
    return {
      paths: [],
      error: `Gagal menyiapkan lampiran berkas: ${failed.join(", ")}. Periksa izin folder workspace dan coba lagi.`,
    }
  }

  const out: string[] = []
  const copiedPaths: string[] = []
  const temporarySources: string[] = []
  for (const candidate of candidates) {
    if (candidate.insideWs) {
      out.push(candidate.src)
      continue
    }
    try {
      mkdirSync(destDir, { recursive: true })
      const rawExt = extname(candidate.src)
      const ext = /^\.[A-Za-z0-9_-]{1,24}$/.test(rawExt) ? rawExt.toLowerCase() : ""
      const stem = basename(candidate.src, rawExt).replace(/[^A-Za-z0-9_-]+/g, "-").slice(0, 48) || "attachment"
      const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
      const dest = candidate.isFolder
        ? join(destDir, `${stem}-${suffix}`)
        : join(destDir, `${stem}-${suffix}${ext}`)
      if (candidate.isFolder) copyFolderSecure(candidate.src, dest)
      else copyFileSync(candidate.src, dest)
      out.push(dest)
      copiedPaths.push(dest)
      if (candidate.temporary) temporarySources.push(candidate.src)
    } catch {
      failed.push(basename(candidate.src) || "berkas")
      for (const copied of copiedPaths) {
        try {
          rmSync(copied, { recursive: true, force: true })
        } catch {}
      }
      return {
        paths: [],
        error: `Gagal menyiapkan lampiran berkas: ${failed.join(", ")}. Periksa izin folder workspace dan coba lagi.`,
      }
    }
  }

  if (!opts.deferTempCleanup) {
    for (const source of temporarySources) {
      try {
        removeTempAttachmentPath(source)
      } catch {}
    }
  }
  return {
    paths: out,
    copiedPaths,
    ...(opts.deferTempCleanup && temporarySources.length > 0 ? { temporarySources } : {}),
  }
}

export async function stagePromptAttachmentsAsync(
  cwd: string,
  sid: string,
  filePaths: string[],
  opts: { deferTempCleanup?: boolean } = {},
): Promise<StagedPromptAttachments> {
  if (!Array.isArray(filePaths)) return { paths: [], error: "Daftar lampiran tidak valid." }
  if (filePaths.length === 0) return { paths: [] }
  if (filePaths.length > MAX_ATTACHMENT_COUNT) {
    return { paths: [], error: `Maksimal ${MAX_ATTACHMENT_COUNT} lampiran per pesan.` }
  }
  const wsRoot = resolve(cwd)
  const tempRoot = resolve(TEMP_ATTACHMENT_DIR)
  const safeSid = sid.replace(/[^A-Za-z0-9_-]/g, "_") || "session"
  const destDir = join(wsRoot, ".minicode", "attachments", safeSid)
  const candidates: Array<{
    src: string
    insideWs: boolean
    temporary: boolean
    sizeBytes: number
    isFolder: boolean
  }> = []
  const failed: string[] = []
  for (const raw of filePaths) {
    if (typeof raw !== "string" || !raw.trim()) {
      failed.push("lampiran tidak valid")
      continue
    }
    let src: string
    try {
      src = resolve(raw)
    } catch {
      failed.push("lampiran tidak valid")
      continue
    }
    let sizeBytes: number
    let isFolder = false
    try {
      const stat = await lstatAsync(src)
      if (stat.isSymbolicLink()) {
        failed.push(`${basename(src) || "lampiran"} (symlink tidak didukung)`)
        continue
      }
      if (stat.isDirectory()) {
        const measured = await collectFolderFilesAsync(src)
        if ("error" in measured) {
          failed.push(`${basename(src) || "folder"} (${measured.error})`)
          continue
        }
        isFolder = true
        sizeBytes = measured.sizeBytes
      } else if (stat.isFile()) {
        if (stat.size > MAX_ATTACHMENT_FILE_BYTES) {
          failed.push(`${basename(src) || "berkas"} (lebih dari 15 MiB)`)
          continue
        }
        sizeBytes = stat.size
      } else {
        failed.push(basename(src) || "lampiran")
        continue
      }
    } catch {
      failed.push(basename(src) || "lampiran")
      continue
    }
    const relWs = relative(wsRoot, src)
    const insideWs = relWs !== "" && !relWs.startsWith("..") && !isAbsolute(relWs)
    const relTemp = relative(tempRoot, src)
    const temporary = relTemp !== "" && !relTemp.startsWith("..") && !isAbsolute(relTemp)
    candidates.push({ src, insideWs, temporary, sizeBytes, isFolder })
  }
  const sizeError = validateAttachmentEntries(
    candidates.map((candidate) => ({
      sizeBytes: candidate.sizeBytes,
      kind: candidate.isFolder ? ("folder" as const) : ("file" as const),
    })),
  )
  if (sizeError) failed.push(sizeError)
  if (failed.length > 0) {
    return {
      paths: [],
      error: `Gagal menyiapkan lampiran berkas: ${failed.join(", ")}. Periksa izin folder workspace dan coba lagi.`,
    }
  }

  const out: string[] = []
  const copiedPaths: string[] = []
  const temporarySources: string[] = []
  for (const candidate of candidates) {
    if (candidate.insideWs) {
      out.push(candidate.src)
      continue
    }
    try {
      mkdirSync(destDir, { recursive: true })
      const rawExt = extname(candidate.src)
      const ext = /^\.[A-Za-z0-9_-]{1,24}$/.test(rawExt) ? rawExt.toLowerCase() : ""
      const stem = basename(candidate.src, rawExt).replace(/[^A-Za-z0-9_-]+/g, "-").slice(0, 48) || "attachment"
      const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
      const dest = candidate.isFolder
        ? join(destDir, `${stem}-${suffix}`)
        : join(destDir, `${stem}-${suffix}${ext}`)
      if (candidate.isFolder) await copyFolderSecureAsync(candidate.src, dest)
      else await copyFileAsync(candidate.src, dest)
      out.push(dest)
      copiedPaths.push(dest)
      if (candidate.temporary) temporarySources.push(candidate.src)
    } catch {
      failed.push(basename(candidate.src) || "lampiran")
      for (const copied of copiedPaths) {
        try {
          rmSync(copied, { recursive: true, force: true })
        } catch {}
      }
      return {
        paths: [],
        error: `Gagal menyiapkan lampiran berkas: ${failed.join(", ")}. Periksa izin folder workspace dan coba lagi.`,
      }
    }
  }
  if (!opts.deferTempCleanup) {
    for (const source of temporarySources) {
      try {
        removeTempAttachmentPath(source)
      } catch {}
    }
  }
  return {
    paths: out,
    copiedPaths,
    ...(opts.deferTempCleanup && temporarySources.length > 0 ? { temporarySources } : {}),
  }
}

// Alias untuk konsumen lama yang hanya mengirim gambar.
export type StagedPromptImageAttachments = StagedPromptAttachments
export const stagePromptImageAttachments = stagePromptAttachments

/** Simpan gambar hasil Ctrl+V ke direktori temporer terisolasi untuk preview sebelum kirim. */
export function stageClipboardImage(params: {
  mimeType: string
  base64: string
  name?: string
}): { ok: boolean; path?: string; error?: string } {
  const ext = MIME_TO_EXT[params.mimeType.trim().toLowerCase()]
  if (!ext) return { ok: false, error: `Format gambar clipboard tidak didukung: ${params.mimeType}` }
  const cleanB64 = params.base64.replace(/^data:[^;]+;base64,/, "").trim()
  if (!cleanB64) return { ok: false, error: "Data gambar clipboard kosong" }
  const buf = Buffer.from(cleanB64, "base64")
  if (buf.byteLength === 0 || buf.byteLength > MAX_CLIPBOARD_IMAGE_BYTES) {
    return { ok: false, error: "Ukuran gambar melebihi batas 15 MB" }
  }
  mkdirSync(TEMP_ATTACHMENT_DIR, { recursive: true })
  pruneStaleTempAttachments()
  const rawStem = (params.name ?? "clipboard").replace(/[^A-Za-z0-9_-]+/g, "-").slice(0, 24) || "clipboard"
  const filePath = join(TEMP_ATTACHMENT_DIR, `${rawStem}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.${ext}`)
  writeFileSync(filePath, buf)
  return { ok: true, path: filePath }
}

export class DaemonManager {
  /** Batas percobaan reconnect otomatis beruntun sebelum menyerah dan meminta aksi user. */
  static readonly MAX_RECONNECT_ATTEMPTS = 5
  readonly #sink: DaemonEmitSink
  readonly #attachmentSelections = new AttachmentSelections()
  readonly #folderUploads = new Map<string, FolderUploadSession>()
  #lastAttachmentSweepAt = 0
  /** Pool LRU koneksi TCP daemon lintas proyek (maks 4) agar bolak-balik proyek instan tanpa handshake ulang. */
  readonly #clientPool = new Map<string, PooledClient>()
  readonly #idleReapTimers = new Map<string, ReturnType<typeof setTimeout>>()
  /** Kegagalan reap berturut-turut; polling tak boleh berputar selamanya. */
  readonly #idleReapAttempts = new Map<string, number>()
  readonly #crossProjectCache = new Map<
    string,
    { stamp: string; snap: DesktopSessionListDto; at: number }
  >()
  readonly #workspaceMetaCache = new Map<string, { at: number; meta: DesktopWorkspaceMetaDto }>()
  /** Histori sesi terakhir per sid (main process) untuk pindah-sesi bolak-balik. */
  readonly #sessionHistoryCache = new Map<string, SessionHistoryEntry>()
  readonly #workspaceSessionsCache = new Map<string, { at: number; list: DesktopSessionListDto }>()
  readonly #touchedCwds = new Set<string>()
  readonly #pooledIdleReapMs: number
  #cwd: string
  #client: DaemonClient | null = null
  #unsubClient: (() => void) | null = null
  #activeSid: string | null = null
  /** true = `#activeSid` sedang ditampilkan dari proyeksi lokal, bukan kernel. */
  #peekActive = false
  /** Timer ringan saat peek: deteksi tulisan CLI/proses lain tanpa `fs.watch`. */
  #peekWatchTimer: ReturnType<typeof setInterval> | null = null
  #peekWatchStamp: string | null = null
  #lastAckSeq = -1
  #openSeq = 0
  #clientIssuedAt = 0
  #intentionalDisconnect = false
  #updatingForRestart = false
  /** Snapshot workspace/sesi yang harus dihidupkan lagi bila applyUpdate gagal. */
  #updateRecovery: { cwd: string; sid: string | null; aliveCwds: string[] } | null = null
  #haltedReason: string | null = null
  #reconnectTimer: ReturnType<typeof setTimeout> | null = null
  #reconnectAttempts = 0
  #lastReconnectAt = 0
  #connectPromise: { cwd: string; promise: Promise<DaemonClient> } | null = null
  #opTail: Promise<void> = Promise.resolve()
  // Fase 6: fase tampilan untuk `phase_transition`, plus satu sampel boot_ms
  // per proses (open pertama = bootstrap renderer).
  #phase: DesktopPhase = "idle"
  #bootStartedAt = performance.now()
  #bootRecorded = false

  // Buffer batching replay event: mengumpulkan semua event antara `subscribed(replay)`
  // hingga `tail_marker(live)` agar sesi berat dikirim dalam 1-2 panggilan IPC, bukan ribuan.
  #replayActiveSid: string | null = null
  #replayBuffer: Array<{ seq: number; provenance: string; event: unknown }> = []

  // Buffer koalesensi delta live (~20ms) agar Webview tidak kebanjiran frame IPC.
  #deltaSid: string | null = null
  #deltaTurnId: number | undefined
  #pendingText = ""
  #pendingThinking = ""
  #deltaTimer: ReturnType<typeof setTimeout> | null = null

  // Coalesce ack agar replay/burst ratusan event tidak memicu transaksi SQLite per event.
  #pendingAckSid: string | null = null
  #pendingAckSeq = -1
  #ackTimer: ReturnType<typeof setTimeout> | null = null

  constructor(sink: DaemonEmitSink, initialCwd: string, opts?: { pooledIdleReapMs?: number }) {
    this.#sink = sink
    this.#cwd = resolve(initialCwd)
    this.#pooledIdleReapMs = Math.max(0, opts?.pooledIdleReapMs ?? POOLED_IDLE_REAP_MS)
    // Sapu sisa file/folder sementara dari run sebelumnya sejak awal host hidup.
    pruneStaleTempAttachments()
  }

  get cwd(): string {
    return this.#cwd
  }

  get activeSid(): string | null {
    return this.#activeSid
  }

  #setPhase(to: DesktopPhase, reason: string): void {
    const from = this.#phase
    if (from === to) return
    this.#phase = to
    recordDesktopMetric({ metric: "phase_transition", from, to, reason })
  }

  #recordBoot(phase: DesktopPhase, sid?: string): void {
    if (this.#bootRecorded) return
    this.#bootRecorded = true
    recordDesktopMetric({
      metric: "boot_ms",
      ms: roundMetricMs(performance.now() - this.#bootStartedAt),
      phase,
      ...(sid ? { sid } : {}),
    })
  }

  #clearDeltaBuffer(): void {
    if (this.#deltaTimer) {
      clearTimeout(this.#deltaTimer)
      this.#deltaTimer = null
    }
    this.#deltaSid = null
    this.#deltaTurnId = undefined
    this.#pendingText = ""
    this.#pendingThinking = ""
  }

  #clearAckBuffer(): void {
    if (this.#ackTimer) {
      clearTimeout(this.#ackTimer)
      this.#ackTimer = null
    }
    this.#pendingAckSid = null
    this.#pendingAckSeq = -1
  }

  #clearReplayBuffer(): void {
    this.#replayActiveSid = null
    this.#replayBuffer = []
  }

  #flushReplayBuffer(): void {
    const sid = this.#replayActiveSid
    if (!sid || this.#replayBuffer.length === 0) return
    const batch = this.#replayBuffer
    this.#replayBuffer = []
    if (this.#sink.replayBatch) {
      this.#sink.replayBatch({ sid, events: batch })
    } else {
      for (const item of batch) {
        this.#sink.domainEvent({ sid, ...item })
      }
    }
  }

  #clearIdleReapTimer(key: string): void {
    const t = this.#idleReapTimers.get(key)
    if (t) {
      clearTimeout(t)
      this.#idleReapTimers.delete(key)
    }
  }

  #clearAllIdleReapTimers(): void {
    for (const t of this.#idleReapTimers.values()) clearTimeout(t)
    this.#idleReapTimers.clear()
    this.#idleReapAttempts.clear()
  }

  #retryIdleReap(key: string): void {
    const failures = (this.#idleReapAttempts.get(key) ?? 0) + 1
    if (failures >= 6) {
      this.#idleReapAttempts.delete(key)
      const entry = this.#clientPool.get(key)
      if (entry) this.#closePooledEntry(entry, "desktop-idle-reap-failed")
      return
    }
    this.#idleReapAttempts.set(key, failures)
    this.#schedulePooledIdleReap(key, 10_000)
  }

  #schedulePooledIdleReap(key: string, delayMs = this.#pooledIdleReapMs): void {
    this.#clearIdleReapTimer(key)
    if (
      delayMs <= 0 ||
      this.#intentionalDisconnect ||
      this.#updatingForRestart ||
      key === poolKeyForCwd(this.#cwd)
    ) {
      return
    }
    const timer = setTimeout(() => {
      this.#idleReapTimers.delete(key)
      void this.#reapPooledDaemonIfIdle(key)
    }, delayMs)
    timer.unref?.()
    this.#idleReapTimers.set(key, timer)
  }

  async #reapPooledDaemonIfIdle(key: string): Promise<void> {
    if (
      this.#intentionalDisconnect ||
      this.#updatingForRestart ||
      key === poolKeyForCwd(this.#cwd)
    ) {
      return
    }
    const entry = this.#clientPool.get(key)
    if (!entry || entry.client.closed) return
    try {
      const listRes = await entry.client.control("session.list", {}, `reap-${Date.now()}`, 1_500)
      if (
        this.#intentionalDisconnect ||
        this.#updatingForRestart ||
        key === poolKeyForCwd(this.#cwd) ||
        this.#clientPool.get(key) !== entry ||
        entry.client.closed
      ) {
        return
      }
      if (!listRes.ok || !Array.isArray(listRes.result)) {
        this.#retryIdleReap(key)
        return
      }
      this.#idleReapAttempts.delete(key)
      const hosted = listRes.result as Array<{
        runStatus?: string | null
        backgroundJobs?: number
        schedulerActive?: boolean
      }>
      const hasActiveWork = hosted.some(
        (s) =>
          s.runStatus === "RUNNING" ||
          (typeof s.backgroundJobs === "number" && s.backgroundJobs > 0) ||
          s.schedulerActive === true,
      )
      if (hasActiveWork) {
        // Turn atau skrip latar masih berjalan: biarkan hidup dan cek ulang berkala.
        this.#schedulePooledIdleReap(key, 15_000)
        return
      }
      if (key === poolKeyForCwd(this.#cwd)) return
      try {
        await entry.client.control(
          "daemon.shutdown",
          { reason: "desktop-idle-switch" },
          `reap-stop-${Date.now()}`,
          1_500,
        )
      } catch {}
      this.#closePooledEntry(entry, "desktop-idle-reap")
    } catch {
      this.#retryIdleReap(key)
    }
  }

  #closePooledEntry(entry: PooledClient, reason = "desktop-disconnect"): void {
    this.#clearIdleReapTimer(entry.key)
    try {
      entry.unsub()
    } catch {}
    try {
      entry.client.close(reason)
    } catch {}
    if (this.#clientPool.get(entry.key) === entry) {
      this.#clientPool.delete(entry.key)
    }
    if (this.#client === entry.client) {
      this.#client = null
      this.#unsubClient = null
      this.#clientIssuedAt = 0
    }
  }

  #evictClientPoolOverflow(): void {
    while (this.#clientPool.size > MAX_POOLED_CLIENTS) {
      let victim: PooledClient | undefined
      for (const entry of this.#clientPool.values()) {
        if (entry.client !== this.#client) {
          victim = entry
          break
        }
      }
      if (!victim) break
      this.#closePooledEntry(victim, "desktop-pool-evict")
    }
  }

  #flushAck(): void {
    if (this.#ackTimer) {
      clearTimeout(this.#ackTimer)
      this.#ackTimer = null
    }
    const sid = this.#pendingAckSid
    const seq = this.#pendingAckSeq
    this.#pendingAckSid = null
    this.#pendingAckSeq = -1
    if (!this.#client || this.#client.closed || !sid || seq <= this.#lastAckSeq) return
    this.#client.ack(sid, seq)
    this.#lastAckSeq = seq
  }

  #queueAck(sid: string, seq: number): void {
    if (this.#pendingAckSid && this.#pendingAckSid !== sid) {
      this.#flushAck()
    }
    if (seq <= this.#lastAckSeq && !this.#pendingAckSid) return
    this.#pendingAckSid = sid
    if (seq > this.#pendingAckSeq) this.#pendingAckSeq = seq
    if (!this.#ackTimer) {
      this.#ackTimer = setTimeout(() => this.#flushAck(), ACK_COALESCE_MS)
      this.#ackTimer.unref?.()
    }
  }

  #flushDeltas(): void {
    if (this.#deltaTimer) {
      clearTimeout(this.#deltaTimer)
      this.#deltaTimer = null
    }
    const sid = this.#deltaSid
    const textDelta = this.#pendingText
    const thinkingDelta = this.#pendingThinking
    const turnId = this.#deltaTurnId
    this.#pendingText = ""
    this.#pendingThinking = ""
    if (!sid || (!textDelta && !thinkingDelta)) return
    this.#sink.liveDelta({
      sid,
      ts: Date.now(),
      ...(textDelta ? { textDelta } : {}),
      ...(thinkingDelta ? { thinkingDelta } : {}),
      ...(turnId !== undefined ? { turnId } : {}),
    })
  }

  #queueDelta(sid: string, kind: "text" | "thinking", data: unknown): void {
    const rec = (data && typeof data === "object" ? data : {}) as {
      delta?: unknown
      turnId?: unknown
    }
    const chunk = typeof rec.delta === "string" ? rec.delta : ""
    if (!chunk) return
    if (this.#deltaSid && this.#deltaSid !== sid) this.#flushDeltas()
    this.#deltaSid = sid
    if (typeof rec.turnId === "number") this.#deltaTurnId = rec.turnId
    if (kind === "text") this.#pendingText += chunk
    else this.#pendingThinking += chunk
    if (!this.#deltaTimer) {
      this.#deltaTimer = setTimeout(() => this.#flushDeltas(), DELTA_FLUSH_MS)
      this.#deltaTimer.unref?.()
    }
  }

  async daemonInfo(): Promise<DesktopDaemonInfo> {
    const probe = await probeDaemon(this.#cwd, 600)
    return {
      alive: probe.alive,
      cwd: this.#cwd,
      port: probe.target?.port ?? probe.discovery.endpoint?.port ?? null,
      incarnation: probe.discovery.endpoint?.incarnation ?? null,
      pid: probe.discovery.lease?.pid ?? null,
      connected: Boolean(this.#client && !this.#client.closed && probe.alive),
      ...(probe.reason ? { reason: probe.reason } : {}),
    }
  }

  /** Putus koneksi client SAJA — membiarkan `minicode daemon` tetap jalan di background. */
  disconnect(): void {
    this.#intentionalDisconnect = true
    this.#clearAllIdleReapTimers()
    if (this.#reconnectTimer) {
      clearTimeout(this.#reconnectTimer)
      this.#reconnectTimer = null
    }
    this.#flushAck()
    this.#clearDeltaBuffer()
    this.#clearAckBuffer()
    this.#clearReplayBuffer()
    for (const entry of [...this.#clientPool.values()]) {
      this.#closePooledEntry(entry, "desktop-disconnect")
    }
    this.#clientPool.clear()
    if (this.#unsubClient) {
      try {
        this.#unsubClient()
      } catch {}
      this.#unsubClient = null
    }
    if (this.#client) {
      try {
        this.#client.close("desktop-disconnect")
      } catch {}
      this.#client = null
    }
    this.#clientIssuedAt = 0
    this.#activeSid = null
    this.#peekActive = false
    this.#stopPeekWatch()
  }

  #withOpLock<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.#opTail
    let release!: () => void
    this.#opTail = new Promise<void>((r) => {
      release = r
    })
    return prev.then(fn).finally(release)
  }

  #buildInfoFromDiscovery(cwd: string, connected: boolean, epOverride?: DaemonEndpoint | null): DesktopDaemonInfo {
    const disc = discover(cwd)
    const ep = epOverride ?? disc.endpoint
    return {
      alive: connected || Boolean(ep),
      cwd,
      port: ep?.port ?? null,
      incarnation: ep?.incarnation ?? null,
      pid: disc.lease?.pid ?? null,
      connected,
    }
  }

  async #spawnDetachedDaemon(cwd: string): Promise<DaemonEndpoint> {
    if (this.#updatingForRestart) {
      throw new Error("Aplikasi sedang memasang pembaruan")
    }
    const res = await ensureDaemonRunning({
      cwd,
      spawnCommand: resolveDaemonCommand(cwd),
      waitMs: DAEMON_SPAWN_WAIT_MS,
      // Keputusan 2026-12: daemon desktop STAY ALIVE setelah app ditutup (tanpa
      // auto-exit idle-koneksi). Minimalisasi resource ditangani rilis berbasis
      // kerja di dalam daemon (LSP dilepas pasca 2 menit idle kerja) + Stop
      // Daemon manual dari Settings.
      idleTimeoutMs: 0,
      consumer: "desktop",
      restartOutdatedIfIdle: true,
    })
    return res.endpoint
  }

  async #ensureClient(cwd: string, reason = "unspecified"): Promise<DaemonClient> {
    if (this.#updatingForRestart) {
      throw new Error("Aplikasi sedang memasang pembaruan")
    }
    const targetCwd = resolve(cwd)
    this.#touchedCwds.delete(targetCwd)
    this.#touchedCwds.add(targetCwd)
    while (this.#touchedCwds.size > MAX_WORKSPACE_CACHE) {
      const oldest = this.#touchedCwds.values().next()
      if (oldest.done) break
      this.#touchedCwds.delete(oldest.value)
    }
    const capFresh = Date.now() - this.#clientIssuedAt < CAPABILITY_TTL_MS - 10 * 60_000
    if (sameWorkspacePath(targetCwd, this.#cwd) && this.#client && !this.#client.closed && capFresh) {
      return this.#client
    }
    // Single-flight mutex: panggilan paralel pada cwd yang sama berbagi satu spawn/connect
    // sehingga tidak pernah melahirkan dua proses daemon berbarengan.
    if (this.#connectPromise && sameWorkspacePath(this.#connectPromise.cwd, targetCwd)) {
      return this.#connectPromise.promise
    }
    const prevFlight = this.#connectPromise?.promise
    const promise = (async () => {
      if (prevFlight) {
        try {
          await prevFlight
        } catch {}
      }
      let prevProjectKey: string | null = null
      if (!sameWorkspacePath(targetCwd, this.#cwd)) {
        prevProjectKey = poolKeyForCwd(this.#cwd)
        // Pindah proyek: hentikan langganan sesi lama, biarkan koneksi TCP proyek lama
        // tetap hangat singkat di `#clientPool`; bila proyek lama idle tanpa turn/skrip,
        // `#schedulePooledIdleReap` langsung mematikannya setelah grace 3 dtk.
        this.#flushAck()
        this.#clearDeltaBuffer()
        this.#clearAckBuffer()
        this.#clearReplayBuffer()
        if (this.#activeSid && this.#client && !this.#client.closed) {
          try {
            this.#client.unsubscribe(this.#activeSid)
          } catch {}
        }
        this.#cwd = targetCwd
        this.#activeSid = null
        this.#peekActive = false
        this.#client = null
        this.#unsubClient = null
        this.#clientIssuedAt = 0
      } else if (
        this.#client &&
        !this.#client.closed &&
        Date.now() - this.#clientIssuedAt >= CAPABILITY_TTL_MS - 10 * 60_000
      ) {
        // Capability hampir kedaluwarsa: tutup entry proyek ini lalu terbitkan token baru yang segar.
        const stale = this.#clientPool.get(poolKeyForCwd(targetCwd))
        if (stale) this.#closePooledEntry(stale, "desktop-cap-refresh")
        else this.disconnect()
      }
      this.#intentionalDisconnect = false
      if (this.#client && !this.#client.closed) {
        return this.#client
      }

      // Cek pool koneksi hangat untuk proyek sasaran terlebih dahulu (0ms switch).
      const targetKey = poolKeyForCwd(this.#cwd)
      this.#clearIdleReapTimer(targetKey)
      if (prevProjectKey && prevProjectKey !== targetKey) {
        this.#schedulePooledIdleReap(prevProjectKey)
      }
      const pooled = this.#clientPool.get(targetKey)
      if (pooled) {
        const pooledFresh = Date.now() - pooled.issuedAt < CAPABILITY_TTL_MS - 10 * 60_000
        if (!pooled.client.closed && pooledFresh) {
          this.#clientPool.delete(targetKey)
          this.#clientPool.set(targetKey, pooled)
          this.#client = pooled.client
          this.#unsubClient = pooled.unsub
          this.#clientIssuedAt = pooled.issuedAt
          this.#haltedReason = null
          this.#reconnectAttempts = 0
          const info = this.#buildInfoFromDiscovery(this.#cwd, true, pooled.ep)
          this.#sink.daemonStatus(info)
          return pooled.client
        }
        this.#closePooledEntry(pooled, "desktop-pool-stale")
      }

      // `spawn_reason` hanya dicatat bila benar-benar melahirkan proses baru;
      // attach ke daemon/pool yang sudah hidup bukan spawn.
      const spawnStartedAt = performance.now()
      const probe = await probeDaemon(this.#cwd, 350)
      let spawned = !probe.alive
      let ep = probe.alive
        ? (probe.discovery.endpoint ?? readEndpoint(this.#cwd))
        : await this.#spawnDetachedDaemon(this.#cwd)
      if (!ep) {
        throw new Error(`Gagal terhubung ke minicode daemon di ${this.#cwd}`)
      }

      const connectEndpoint = async (endpoint: DaemonEndpoint): Promise<DaemonClient> => {
        const cap = issueCapabilityFromEndpoint(endpoint, {
          scopes: DESKTOP_SCOPES,
          who: "desktop",
          ttlMs: CAPABILITY_TTL_MS,
        })
        return DaemonClient.connect({
          target: { host: endpoint.host, port: endpoint.port },
          capability: cap,
          consumer: "desktop",
        })
      }

      let client = await connectEndpoint(ep)
      if (client.welcome?.interactive !== true) {
        // Daemon warisan (mis. CLI global v0.53.4) belum mendukung RPC interaktif Desktop:
        // hentikan bersih lalu spawn daemon baru yang kompatibel agar Desktop tidak crash `socket tertutup`.
        if (probe.alive) {
          try {
            await client.control(
              "daemon.shutdown",
              { reason: "desktop-upgrade-legacy-daemon" },
              `upg-${Date.now()}`,
              1_500,
            )
          } catch {}
          try {
            client.close()
          } catch {}
          const deadDeadline = Date.now() + 2_500
          while (Date.now() < deadDeadline) {
            if (!(await probeDaemon(this.#cwd, 200)).alive) break
            await sleep(60)
          }
          ep = await this.#spawnDetachedDaemon(this.#cwd)
          spawned = true
          client = await connectEndpoint(ep)
        }
        if (client.welcome?.interactive !== true) {
          try {
            client.close()
          } catch {}
          throw new Error(
            "Daemon minicode tidak mendukung RPC interaktif Desktop (versi terlalu lama). Perbarui minicode ke v0.54+.",
          )
        }
      }

      if (spawned) {
        recordDesktopMetric({
          metric: "spawn_reason",
          reason,
          ms: roundMetricMs(performance.now() - spawnStartedAt),
        })
      }

      const issuedAt = Date.now()
      const boundCwd = this.#cwd
      const boundKey = poolKeyForCwd(boundCwd)
      const unsub = client.on((ev) => {
        if (ev.kind === "closed") {
          const entry = this.#clientPool.get(boundKey)
          if (entry?.client === client) this.#clientPool.delete(boundKey)
          if (this.#client !== client) return
          this.#clearDeltaBuffer()
          this.#clearAckBuffer()
          this.#clearReplayBuffer()
          this.#client = null
          this.#unsubClient = null
          this.#clientIssuedAt = 0
          const halted = this.#haltedReason
          if (!halted) {
            void this.daemonInfo().then((info) => {
              this.#sink.daemonStatus(info)
              // Jika daemon masih hidup dan putus bukan disengaja, coba pulihkan stream
              // dengan backoff eksponensial; hitungan di-reset setelah jeda panjang.
              if (
                !this.#intentionalDisconnect &&
                info.alive &&
                this.#activeSid &&
                !this.#reconnectTimer
              ) {
                if (
                  this.#reconnectAttempts > 0 &&
                  Date.now() - this.#lastReconnectAt > 10 * 60_000
                ) {
                  this.#reconnectAttempts = 0
                }
if (this.#reconnectAttempts < DaemonManager.MAX_RECONNECT_ATTEMPTS) {
                  this.#reconnectAttempts++
                  this.#lastReconnectAt = Date.now()
                  const delayMs = Math.min(
                    250 * 2 ** (this.#reconnectAttempts - 1),
                    10_000,
                  )
                  const sid = this.#activeSid
                  const cwdSnap = this.#cwd
                  this.#reconnectTimer = setTimeout(() => {
                    this.#reconnectTimer = null
                    if (!this.#intentionalDisconnect && !this.#client && this.#activeSid === sid) {
                      void this.openWorkspaceAndSession({ cwd: cwdSnap, sid }).catch(() => {})
                    }
                  }, delayMs)
                  this.#reconnectTimer.unref?.()
                } else {
                  // Menyerah: beri tahu UI agar menawarkan pemulihan manual, bukan diam-diam mati.
                  this.#sink.daemonStatus({ ...info, reconnectExhausted: true })
                }
              }
            })
          }
          return
        }
        // Koneksi dari pool proyek lain tidak boleh membocorkan pesan ke tampilan proyek aktif,
        // namun penyelesaian turn/background job proyek latar memicu evaluasi auto-reap cepat.
        if (this.#client !== client) {
          if (ev.kind === "message") {
            const m = ev.msg
            const isBgDone =
              m.t === "live_delta" &&
              m.kind === "notice" &&
              Boolean((m.data as { bgJobFinished?: unknown } | undefined)?.bgJobFinished)
            const isTerminalState =
              m.t === "state_changed" &&
              m.kind === "session_state" &&
              (m.live as { runState?: { status?: unknown } } | undefined)?.runState?.status !== "RUNNING"
            if (isBgDone || isTerminalState) {
              this.#schedulePooledIdleReap(boundKey, 500)
            }
          }
          return
        }
        if (ev.kind !== "message") return
        this.#handleServerMessage(ev.msg)
      })
      const pooledEntry: PooledClient = {
        key: boundKey,
        cwd: boundCwd,
        client,
        issuedAt,
        unsub,
        ep,
      }
      this.#clientPool.set(boundKey, pooledEntry)
      this.#client = client
      this.#unsubClient = unsub
      this.#clientIssuedAt = issuedAt
      this.#haltedReason = null
      this.#reconnectAttempts = 0
      this.#evictClientPoolOverflow()

      const info = this.#buildInfoFromDiscovery(this.#cwd, true, ep)
      this.#sink.daemonStatus(info)
      return client
    })()

    this.#connectPromise = { cwd: targetCwd, promise }
    try {
      return await promise
    } finally {
      if (this.#connectPromise?.promise === promise) {
        this.#connectPromise = null
      }
    }
  }

  #handleServerMessage(msg: ServerMessage): void {
    switch (msg.t) {
      case "subscribed": {
        this.#flushAck()
        this.#clearDeltaBuffer()
        this.#clearReplayBuffer()
        this.#lastAckSeq = Math.max(-1, msg.cursor)
        if (msg.phase === "replay" && this.#sink.replayBatch) {
          this.#replayActiveSid = msg.sid
        }
        this.#sink.streamReset({ sid: msg.sid, phase: msg.phase })
        break
      }
      case "event": {
        this.#flushDeltas()
        if (this.#replayActiveSid === msg.sid && this.#sink.replayBatch) {
          this.#replayBuffer.push({
            seq: msg.seq,
            provenance: msg.provenance,
            event: msg.event,
          })
          if (this.#replayBuffer.length >= REPLAY_BATCH_CHUNK) {
            this.#flushReplayBuffer()
          }
          this.#queueAck(msg.sid, msg.seq)
          break
        }
        this.#sink.domainEvent({
          sid: msg.sid,
          seq: msg.seq,
          provenance: msg.provenance,
          event: msg.event,
        })
        this.#queueAck(msg.sid, msg.seq)
        const evType = (msg.event as { type?: unknown } | null)?.type
        if (
          evType === "turn.completed" ||
          evType === "turn.failed" ||
          evType === "turn.cancelled" ||
          evType === "turn.continued"
        ) {
          this.#flushAck()
        }
        break
      }
      case "tail_marker": {
        this.#flushReplayBuffer()
        this.#replayActiveSid = null
        this.#flushAck()
        this.#sink.streamPhase({ sid: msg.sid, phase: msg.phase, atSeq: msg.atSeq })
        break
      }
      case "live_delta": {
        if (msg.kind === "text" || msg.kind === "thinking") {
          this.#queueDelta(msg.sid, msg.kind, msg.data)
        } else if (msg.kind === "progress") {
          const d = msg.data as { toolCallId?: string; message?: string; turnId?: number }
          if (d?.toolCallId && d?.message) {
            this.#sink.liveDelta({
              sid: msg.sid,
              ...(typeof d.turnId === "number" ? { turnId: d.turnId } : {}),
              progress: { toolCallId: d.toolCallId, message: d.message },
            })
          }
        } else if (msg.kind === "retry") {
          this.#sink.liveDelta({ sid: msg.sid, retry: msg.data })
        } else if (msg.kind === "metrics") {
          this.#sink.liveDelta({ sid: msg.sid, metrics: msg.data })
        } else if (msg.kind === "attempt") {
          // Flush delta teks/thinking yang tertunda dulu supaya rollback attempt
          // invalidated diterapkan SETELAH delta milik attempt tersebut.
          this.#flushDeltas()
          const d = msg.data as
            | {
                phase?: unknown
                attemptId?: unknown
                hadVisibleOutput?: unknown
                reason?: unknown
              }
            | undefined
          if (d && typeof d === "object") {
            this.#sink.liveDelta({
              sid: msg.sid,
              attempt: {
                ...(typeof d.phase === "string" ? { phase: d.phase } : {}),
                ...(typeof d.attemptId === "number" ? { attemptId: d.attemptId } : {}),
                ...(typeof d.hadVisibleOutput === "boolean"
                  ? { hadVisibleOutput: d.hadVisibleOutput }
                  : {}),
                ...(typeof d.reason === "string" ? { reason: d.reason } : {}),
              },
            })
          }
        } else if (msg.kind === "notice") {
          const d = msg.data as
            | {
                line?: string
                sessionTitle?: string
                sessionReleased?: { sid?: string; reason?: string }
              }
            | undefined
          if (typeof d?.sessionTitle === "string" && d.sessionTitle.trim()) {
            this.#sink.liveDelta({ sid: msg.sid, sessionTitle: d.sessionTitle.trim() })
          }
          if (d?.sessionReleased && typeof d.sessionReleased.sid === "string") {
            this.#sink.liveDelta({
              sid: msg.sid,
              sessionReleased: {
                sid: d.sessionReleased.sid,
                ...(typeof d.sessionReleased.reason === "string"
                  ? { reason: d.sessionReleased.reason }
                  : {}),
              },
            })
          }
          const line = d?.line
          if (typeof line === "string" && line.trim()) {
            this.#sink.liveDelta({ sid: msg.sid, notice: line })
          }
        }
        break
      }
      case "approval": {
        this.#sink.approvalRequested({
          ...msg.approval,
          // Otoritas policy dari broker; undefined (daemon lama/restart) =
          // jangan tawarkan Always (fail-closed).
          canAlways: msg.approval.canAlways === true,
        })
        break
      }
      case "approval_settled": {
        this.#sink.approvalSettled?.({ approvalId: msg.approvalId, sid: msg.sid, state: msg.state })
        break
      }
      case "ask": {
        this.#sink.askRequested(msg.ask)
        break
      }
      case "ask_settled": {
        this.#sink.askSettled?.({ askId: msg.askId, sid: msg.sid, reason: msg.reason })
        break
      }
      case "state_changed": {
        if (msg.kind === "sessions_changed") {
          this.#workspaceSessionsCache.delete(poolKeyForCwd(this.#cwd))
        } else if (msg.kind === "config_changed") {
          this.#workspaceMetaCache.delete(poolKeyForCwd(this.#cwd))
        }
        this.#sink.stateChanged?.({
          kind: msg.kind,
          ...(msg.sid !== undefined ? { sid: msg.sid } : {}),
          ...(msg.live !== undefined ? { live: msg.live as DesktopLiveSummary } : {}),
          ...(msg.activeSid !== undefined ? { activeSid: msg.activeSid } : {}),
          ...(msg.lang === "id" || msg.lang === "en" ? { lang: msg.lang } : {}),
          ...(msg.providersChanged !== undefined ? { providersChanged: msg.providersChanged } : {}),
        })
        break
      }
      case "halt": {
        this.#haltedReason = msg.reason
        this.#clearDeltaBuffer()
        this.#clearAckBuffer()
        this.#clearReplayBuffer()
        this.#sink.daemonStatus({
          alive: false,
          cwd: this.#cwd,
          port: null,
          incarnation: null,
          pid: null,
          connected: false,
          reason: msg.reason,
        })
        break
      }
    }
  }

  /** Simpan sesi terakhir per proyek agar boot peek deterministik. */
  #rememberLastSession(cwd: string, sid: string): void {
    try {
      const state = readDesktopState()
      const key = poolKeyForCwd(cwd)
      if (state.lastSessionByCwd?.[key] === sid) return
      writeDesktopState({
        lastSessionByCwd: { ...(state.lastSessionByCwd ?? {}), [key]: sid },
      })
    } catch {}
  }

  #lastSessionFor(cwd: string): string | undefined {
    return readDesktopState().lastSessionByCwd?.[poolKeyForCwd(cwd)]
  }

  #stopPeekWatch(): void {
    if (this.#peekWatchTimer) {
      clearInterval(this.#peekWatchTimer)
      this.#peekWatchTimer = null
    }
    this.#peekWatchStamp = null
  }

  /**
   * Poll stamp DB saat peek. Tanpa daemon tidak ada event stream, jadi sidebar
   * bisa basi bila CLI menulis sesi yang sama. Interval (bukan fs.watch) dipilih
   * karena semantik watcher berbeda antar Windows/jaringan; 4 dtk cukup murah.
   */
  #startPeekWatch(cwd: string): void {
    this.#stopPeekWatch()
    this.#peekWatchStamp = this.#workspaceFilesStamp(cwd)
    const timer = setInterval(() => {
      if (!this.#peekActive || this.#client) {
        this.#stopPeekWatch()
        return
      }
      const stamp = this.#workspaceFilesStamp(cwd)
      if (stamp === this.#peekWatchStamp) return
      this.#peekWatchStamp = stamp
      this.#workspaceSessionsCache.delete(poolKeyForCwd(cwd))
      this.#sink.stateChanged?.({ kind: "sessions_changed" })
    }, 4_000)
    // Jangan tahan proses hidup hanya karena watcher tampilan.
    timer.unref?.()
    this.#peekWatchTimer = timer
  }

  /** Pilih sesi stored (idle) untuk diproyeksikan lokal, tanpa spawn. */
  async #peekTarget(cwd: string, sid?: string): Promise<PeekedSession | null> {
    if (sid) return peekSession({ cwd, sid })
    return peekLatestSession({ cwd, preferSid: this.#lastSessionFor(cwd) })
  }

  /**
   * Bentuk `DesktopSessionStateDto` dari proyeksi lokal. Daemon sengaja TIDAK
   * disentuh: `alive` hanya mencerminkan discovery, `connected:false`, dan
   * state kernel (skills/live/tools/approval) dikosongkan + ditandai parsial.
   */
  async #buildPeekState(
    peeked: PeekedSession,
    targetCwd: string,
    recentWorkspaces: DesktopRecentWorkspaceDto[],
    // Snapshot sidebar sudah dibaca pemanggil untuk memutuskan jalur peek;
    // memakai hasil yang sama menghindari query DB kedua (dulu ~paruh stateMs).
    listDto: DesktopSessionListDto,
  ): Promise<DesktopSessionStateDto> {
    const meta = await loadLocalWorkspaceMeta({ cwd: targetCwd, langFallback: "id" }).catch(
      () => null,
    )
    const hadActiveSession = Boolean(this.#activeSid)
    this.#activeSid = peeked.sid
    this.#peekActive = true
    this.#rememberLastSession(targetCwd, peeked.sid)
    this.#startPeekWatch(targetCwd)
    this.#setPhase("peek", hadActiveSession ? "switch" : "boot")
    this.#recordBoot("peek", peeked.sid)
    const metaDto = meta as DesktopWorkspaceMetaDto | null
    return {
      phase: "peek",
      metaPartial: true,
      daemon: this.#buildInfoFromDiscovery(targetCwd, false),
      live: {
        sid: peeked.sid,
        ...(peeked.title ? { title: peeked.title } : {}),
        cwd: peeked.cwd,
        // Peek menyimpan WorkMode kanonik CLI (EXECUTE); DTO Desktop memakai
        // label tampilan BUILD. Tanpa pemetaan ini mode UI jatuh ke default.
        workMode: peeked.workMode === "EXECUTE" ? "BUILD" : "DISCUSS",
        permissionMode: peeked.permissionMode,
        model: peeked.model,
        // Token konteks hanya diketahui kernel; peek menampilkan netral.
        contextTokens: 0,
        contextWindow: peeked.contextWindow,
        usage: {
          inputTokens: peeked.usageSummary.inputTokens,
          outputTokens: peeked.usageSummary.outputTokens,
          totalTokens: peeked.usageSummary.totalTokens,
          cost: peeked.usageSummary.totalCostUsd ?? null,
          cacheReadTokens: peeked.usageSummary.cacheReadTokens,
          cacheWriteTokens: peeked.usageSummary.cacheWriteTokens,
        },
        runState: peeked.runState,
        toolsCount: 0,
        openApprovals: [],
        openAsks: [],
        startupNotices: [],
      },
      messages: peeked.messages,
      turns: peeked.turns.map((t) => ({
        ordinal: t.ordinal,
        turnId: t.turnId,
        prompt: t.prompt,
        ts: t.ts,
        eventSeq: t.eventSeq,
        ...(t.checkpointId !== undefined ? { checkpointId: t.checkpointId } : {}),
        ...(t.status ? { status: t.status } : {}),
      })),
      usageSummary: {
        inputTokens: peeked.usageSummary.inputTokens,
        outputTokens: peeked.usageSummary.outputTokens,
        totalTokens: peeked.usageSummary.totalTokens,
        cost: peeked.usageSummary.totalCostUsd ?? null,
        cacheReadTokens: peeked.usageSummary.cacheReadTokens,
        cacheWriteTokens: peeked.usageSummary.cacheWriteTokens,
        turnCount: peeked.usageSummary.turnCount,
      },
      lang: metaDto?.lang === "en" ? "en" : "id",
      sessions: this.#mergeCrossProjectSessions(listDto),
      ...(metaDto ? { meta: metaDto } : {}),
      recentWorkspaces,
      hiddenProjects: loadHiddenDesktopProjects(),
      promptHistory: loadSharedPromptHistory(),
      uiPrefs: loadDesktopUiPrefs(),
    }
  }

  #supersededState(cwd: string): DesktopSessionStateDto {
    return {
      superseded: true,
      daemon: this.#buildInfoFromDiscovery(cwd, Boolean(this.#client && !this.#client.closed)),
      live: {
        sid: this.#activeSid ?? "",
        cwd,
        workMode: "DISCUSS",
        permissionMode: "ask",
        model: "",
        contextTokens: 0,
        contextWindow: 0,
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        runState: { runId: null, status: null },
        toolsCount: 0,
        openApprovals: [],
        openAsks: [],
        startupNotices: [],
      },
      messages: [],
      turns: [],
      usageSummary: { inputTokens: 0, outputTokens: 0, totalTokens: 0, cost: null },
      lang: "id",
    }
  }

  #workspaceFilesStamp(cwd: string): string {
    const mini = join(cwd, ".minicode")
    const parts: string[] = []
    // `tasks.db` ikut: authority/lease sesi hidup di sana, jadi watcher peek
    // perlu melihat perpindahan pemilik yang tidak menyentuh sessions.db.
    // `tasks.db-wal` wajib ikut: authority/lease ditulis ke WAL sehingga
    // `tasks.db` utama tidak berubah sampai checkpoint. Tanpa ini pelepasan
    // authority (CLI tutup) tak terdeteksi dan snapshot lintas-proyek basi.
    for (const file of [
      "sessions.db",
      "sessions.db-wal",
      "daemon-lease.json",
      "tasks.db",
      "tasks.db-wal",
    ]) {
      try {
        const st = statSync(join(mini, file))
        parts.push(`${st.mtimeMs}:${st.size}`)
      } catch {
        parts.push("0")
      }
    }
    return parts.join("|")
  }

  /** Subscribe dengan opt-out snapshot bila daemon mendukung (Desktop tidak
   * memakai snapshot 400 event; replay window tetap datang lewat `event`). */
  #subscribeSession(client: DaemonClient, sid: string, fromEventSeq: number): void {
    const caps = client.welcome?.capabilities ?? []
    const canOptOut = caps.includes("subscribe.snapshot.optout")
    const canBatch = caps.includes("subscribe.event_batch")
    const from = Number.isFinite(fromEventSeq) && fromEventSeq > 0 ? Math.floor(fromEventSeq) : 0
    client.subscribe(
      sid,
      from,
      canOptOut || canBatch
        ? { ...(canOptOut ? { snapshot: false } : {}), ...(canBatch ? { batch: true } : {}) }
        : undefined,
    )
  }

  #mergeCrossProjectSessions(activeList: DesktopSessionListDto): DesktopSessionListDto {
    const activeCwd = this.#cwd
    const hostedBySid = new Map<string, DesktopSessionListDto["hosted"][number]>()
    for (const h of activeList.hosted) {
      hostedBySid.set(h.sid, { ...h, cwd: h.cwd ?? activeCwd })
    }
    const storedBySid = new Map<string, DesktopSessionListDto["stored"][number]>()
    for (const s of activeList.stored) {
      storedBySid.set(s.sid, s)
    }
    for (const rw of loadRecentDesktopWorkspaces()) {
      if (sameWorkspacePath(rw.cwd, activeCwd)) continue
      try {
        const cacheKey = poolKeyForCwd(rw.cwd)
        const stamp = this.#workspaceFilesStamp(rw.cwd)
        // Cache juga dibatasi TTL: snapshot menyimpan fakta hidup (`alive`,
        // `running`) yang bisa basi tanpa perubahan file (proses di-kill paksa,
        // lease kedaluwarsa karena waktu). Tanpa TTL, Live hantu bertahan
        // selamanya sampai kebetulan ada tulisan DB.
        const cached = this.#crossProjectCache.get(cacheKey)
        const now = Date.now()
        const snap =
          cached && cached.stamp === stamp && now - cached.at < CROSS_PROJECT_SNAPSHOT_TTL_MS
            ? cached.snap
            : (() => {
                const fresh = readWorkspaceSessionsSnapshotReadOnly(rw.cwd, now)
                this.#crossProjectCache.delete(cacheKey)
                this.#crossProjectCache.set(cacheKey, { stamp, snap: fresh, at: now })
                trimLruMap(this.#crossProjectCache, MAX_CROSS_PROJECT_CACHE)
                return fresh
              })()
        for (const h of snap.hosted) {
          if (!hostedBySid.has(h.sid)) hostedBySid.set(h.sid, h)
        }
        for (const s of snap.stored) {
          if (!storedBySid.has(s.sid)) storedBySid.set(s.sid, s)
        }
      } catch {}
    }
    return {
      hosted: [...hostedBySid.values()],
      stored: [...storedBySid.values()],
    }
  }

  async #openReadOnlyWatchSession(params: {
    client: DaemonClient
    targetCwd: string
    watchSid: string
    watch: DesktopReadOnlyWatchDto
    listDto?: DesktopSessionListDto
    recentWorkspaces: DesktopRecentWorkspaceDto[]
  }): Promise<DesktopSessionStateDto> {
    const { client, targetCwd, watchSid, watch, recentWorkspaces } = params
    this.#peekActive = false
    this.#stopPeekWatch()
    const prevActiveSid = this.#activeSid
    if (prevActiveSid && prevActiveSid !== watchSid) {
      try {
        client.unsubscribe(prevActiveSid)
      } catch {}
    }
    this.#activeSid = watchSid

    const [histRes, metaRes, postListRes] = await Promise.all([
      client.interactive("session.history", {
        sid: watchSid,
        turnLimit: desktopHistoryTurnLimit(),
      }),
      client.interactive("workspace.meta", { fast: true }),
      params.listDto ? Promise.resolve(null) : client.interactive("session.listAll", {}),
    ])
    const hist = histRes.ok
      ? (histRes.result as {
          messages: unknown[]
          turns: DesktopTurnRecord[]
          usageSummary: DesktopSessionStateDto["usageSummary"]
          live?: DesktopLiveSummary
          window?: DesktopHistoryWindowDto
        })
      : {
          messages: [],
          turns: [],
          usageSummary: { inputTokens: 0, outputTokens: 0, totalTokens: 0, cost: null },
        }
    const metaDto = metaRes.ok ? (metaRes.result as DesktopWorkspaceMetaDto) : undefined
    const lang: DesktopLang = metaDto?.lang === "en" ? "en" : "id"
    const mergedSessions = this.#mergeCrossProjectSessions(
      postListRes?.ok
        ? (postListRes.result as DesktopSessionListDto)
        : (params.listDto ?? { hosted: [], stored: [] }),
    )
    const storedEntry = mergedSessions.stored.find((s) => s.sid === watchSid)
    const fallbackLive: DesktopLiveSummary = hist.live ?? {
      sid: watchSid,
      ...(storedEntry?.title ? { title: storedEntry.title } : {}),
      cwd: storedEntry?.cwd || targetCwd,
      workMode: metaDto?.live?.workMode ?? "DISCUSS",
      permissionMode: metaDto?.live?.permissionMode ?? "ask",
      model: metaDto?.live?.model ?? "",
      contextTokens: 0,
      contextWindow: 0,
      usage: {
        inputTokens: hist.usageSummary?.inputTokens ?? 0,
        outputTokens: hist.usageSummary?.outputTokens ?? 0,
        totalTokens: hist.usageSummary?.totalTokens ?? 0,
        ...(hist.usageSummary?.cost != null ? { cost: hist.usageSummary.cost } : {}),
      },
      // Mode pantau baca-saja tidak memiliki run daemon interaktif untuk sid ini.
      runState: { runId: null, status: null },
      toolsCount: 0,
      openApprovals: [],
      openAsks: [],
      startupNotices: [],
    }

    this.#subscribeSession(client, watchSid, hist.window?.fromEventSeq ?? 0)
    this.#setPhase("live", "watch")
    this.#recordBoot("live", watchSid)

    return {
      daemon: this.#buildInfoFromDiscovery(this.#cwd, !client.closed),
      live: { ...fallbackLive, runState: { runId: null, status: null } },
      messages: hist.messages ?? [],
      turns: hist.turns ?? [],
      usageSummary: hist.usageSummary ?? {
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        cost: null,
      },
      lang,
      sessions: mergedSessions,
      ...(metaDto ? { meta: metaDto } : {}),
      recentWorkspaces,
      hiddenProjects: loadHiddenDesktopProjects(),
      readOnlyWatch: watch,
      promptHistory: loadSharedPromptHistory(),
      uiPrefs: loadDesktopUiPrefs(),
      ...(hist.window ? { historyWindow: hist.window } : {}),
    }
  }

  async openWorkspaceAndSession(opts: {
    cwd?: string
    sid?: string
    resumeId?: string
    createNew?: boolean
  }): Promise<DesktopSessionStateDto> {
    // Latest-wins: jika klik baru masuk saat klik lama masih antre di `#withOpLock`,
    // klik lama langsung di-skip tanpa membebani daemon/TCP/IPC.
    const seq = ++this.#openSeq
    const fallbackCwd = resolve(opts.cwd ?? this.#cwd)
    return this.#withOpLock(async () => {
      if (seq !== this.#openSeq) return this.#supersededState(fallbackCwd)
      return this.#openWorkspaceAndSessionImpl(opts, seq)
    })
  }

  async #openWorkspaceAndSessionImpl(
    opts: {
      cwd?: string
      sid?: string
      resumeId?: string
      createNew?: boolean
    },
    openSeq?: number,
  ): Promise<DesktopSessionStateDto> {
    const targetCwd = resolve(opts.cwd ?? this.#cwd)
    const isStale = () => openSeq !== undefined && openSeq !== this.#openSeq
    if (isStale()) return this.#supersededState(targetCwd)
    // Pindah proyek: bersihkan upload folder parsial milik proyek lama agar temp tidak tertahan.
    if (!sameWorkspacePath(targetCwd, this.#cwd)) {
      this.#abortAllFolderUploads()
    }
    const recentWorkspaces = recordRecentDesktopCwd(targetCwd)

    // P3: sesi stored idle dibuka dari proyeksi lokal tanpa men-spawn daemon.
    // Owner hidup/RUNNING atau sesi hosted tetap lewat jalur attach/watch lama
    // karena hanya kernel yang punya state live-nya.
    if (desktopPeekEnabled() && !opts.resumeId && !opts.createNew && !this.#client) {
      // peek_ms mencakup snapshot sidebar + proyeksi sesi + meta lokal, yaitu
      // latensi yang benar-benar dirasakan saat boot/pindah tanpa daemon.
      const peekStartedAt = performance.now()
      const snapshotStartedAt = performance.now()
      const snapshot = readWorkspaceSessionsSnapshotReadOnly(targetCwd)
      const snapshotMs = performance.now() - snapshotStartedAt
      if (snapshot.hosted.length === 0) {
        const sessionStartedAt = performance.now()
        const peeked = await this.#peekTarget(targetCwd, opts.sid)
        const sessionMs = performance.now() - sessionStartedAt
        if (isStale()) return this.#supersededState(targetCwd)
        if (peeked && !(peeked.owner?.alive ?? false) && peeked.runState.status !== "RUNNING") {
          const stateStartedAt = performance.now()
          const state = await this.#buildPeekState(peeked, targetCwd, recentWorkspaces, snapshot)
          recordDesktopMetric({
            metric: "peek_ms",
            ms: roundMetricMs(performance.now() - peekStartedAt),
            sid: peeked.sid,
            messages: peeked.messages.length,
            snapshotMs: roundMetricMs(snapshotMs),
            sessionMs: roundMetricMs(sessionMs),
            stateMs: roundMetricMs(performance.now() - stateStartedAt),
          })
          return state
        }
      }
    }
    const client = await this.#ensureClient(targetCwd, "open-live")
    if (isStale()) return this.#supersededState(targetCwd)
    const phaseBeforeOpen = this.#phase
    this.#peekActive = false
    this.#stopPeekWatch()

    let targetSid = opts.sid
    let targetResume = opts.resumeId
    let listDto: DesktopSessionListDto | undefined
    if (!targetSid && !targetResume && !opts.createNew) {
      const listRes = await client.interactive("session.listAll", {})
      if (isStale()) return this.#supersededState(targetCwd)
      if (listRes.ok) {
        listDto = listRes.result as DesktopSessionListDto
        if (listDto.hosted.length > 0) {
          targetSid = listDto.hosted[0]!.sid
        } else {
          // Saat membuka proyek yang daemon-nya baru hidup, resume sesi tersimpan terbaru
          // milik proyek tersebut alih-alih selalu membuat sesi kosong baru.
          const latestStored = listDto.stored.find(
            (s) =>
              !s.archived &&
              sameWorkspacePath(s.cwd, targetCwd) &&
              !(s.activeOwner?.alive && s.activeOwner.source === "cli") &&
              // `hasContent` menutup sesi legacy berhistori tanpa turn/preview.
              (s.hasContent === true ||
                (s.turnCount ?? 0) > 0 ||
                Boolean(s.preview?.trim())),
          )
          if (latestStored) targetResume = latestStored.sid
        }
      }
    }

    const switchStartedAt = opts.resumeId || opts.sid ? performance.now() : null
    const openStartedAt = performance.now()
    const opened = await client.interactive(
      "session.open",
      {
        ...(targetSid ? { sid: targetSid } : {}),
        ...(targetResume ? { resumeId: targetResume } : {}),
        ...(opts.createNew ? { createNew: true } : {}),
      },
      undefined,
      30_000,
    )
    if (isStale()) return this.#supersededState(targetCwd)
    if (!opened.ok) {
      const refusal = opened.refusal
      const watchSid = targetResume ?? targetSid
      if (
        watchSid &&
        refusal?.code === "LEASE_LOST" &&
        refusal.detail?.ownerAlive === true
      ) {
        const pid = typeof refusal.detail.ownerPid === "number" ? refusal.detail.ownerPid : undefined
        const running = refusal.detail.running === true
        return this.#openReadOnlyWatchSession({
          client,
          targetCwd,
          watchSid,
          watch: {
            mode: "cli-active",
            ...(pid !== undefined ? { pid } : {}),
            running,
          },
          listDto,
          recentWorkspaces,
        })
      }
      if (
        watchSid &&
        refusal?.code === "RUN_TERMINAL" &&
        typeof refusal.detail?.busySid === "string" &&
        refusal.detail.busySid !== watchSid
      ) {
        return this.#openReadOnlyWatchSession({
          client,
          targetCwd,
          watchSid,
          watch: {
            mode: "daemon-busy",
            busySid: refusal.detail.busySid,
          },
          listDto,
          recentWorkspaces,
        })
      }
      const msg = refusal?.message ?? "gagal membuka sesi di daemon"
      if (/NO_PROVIDER|no provider configured/i.test(msg)) {
        // First-run tanpa provider tetap izinkan desktop boot agar user bisa menambah provider di Pengaturan.
        this.#activeSid = null
        const [metaRes, postListRes] = await Promise.all([
          client.interactive("workspace.meta", { fast: true }),
          listDto ? Promise.resolve(null) : client.interactive("session.listAll", {}),
        ])
        const metaDto = metaRes.ok ? (metaRes.result as DesktopWorkspaceMetaDto) : undefined
        const lang: DesktopLang = metaDto?.lang === "en" ? "en" : "id"
        if (postListRes?.ok) {
          listDto = postListRes.result as DesktopSessionListDto
        }
        const mergedSessions = listDto ? this.#mergeCrossProjectSessions(listDto) : undefined
        this.#setPhase("idle", "no-provider")
        this.#recordBoot("idle")
        return {
          noProvider: true,
          daemon: this.#buildInfoFromDiscovery(this.#cwd, !client.closed),
          live: {
            sid: "",
            cwd: targetCwd,
            workMode: "DISCUSS",
            permissionMode: "ask",
            model: "",
            contextTokens: 0,
            contextWindow: 0,
            usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
            runState: { runId: null, status: null },
            toolsCount: 0,
            openApprovals: [],
            openAsks: [],
            startupNotices: [],
          },
          messages: [],
          turns: [],
          usageSummary: { inputTokens: 0, outputTokens: 0, totalTokens: 0, cost: null },
          lang,
          ...(mergedSessions ? { sessions: mergedSessions } : {}),
          ...(metaDto ? { meta: metaDto } : {}),
          recentWorkspaces,
          hiddenProjects: loadHiddenDesktopProjects(),
          promptHistory: loadSharedPromptHistory(),
          uiPrefs: loadDesktopUiPrefs(),
        }
      }
      throw new Error(msg)
    }
    const prevActiveSid = this.#activeSid
    const live = opened.result as DesktopLiveSummary
    if (prevActiveSid && prevActiveSid !== live.sid) {
      client.unsubscribe(prevActiveSid)
    }
    this.#activeSid = live.sid

    const openMs = roundMetricMs(performance.now() - openStartedAt)
    // Jalankan history + meta cepat (pakai cache segar lintas-klik sesi di proyek yang sama
    // agar klik sidebar tidak mengulang scan file workspace / buka SQLite proyek lain setiap kali).
    const cwdCacheKey = poolKeyForCwd(targetCwd)
    const now = Date.now()
    if (!listDto) {
      const cachedList = this.#workspaceSessionsCache.get(cwdCacheKey)
      if (
        cachedList &&
        !opts.createNew &&
        now - cachedList.at < 15_000 &&
        (cachedList.list.hosted.some((h) => h.sid === live.sid) ||
          cachedList.list.stored.some((s) => s.sid === live.sid))
      ) {
        listDto = cachedList.list
      }
    } else {
      this.#workspaceSessionsCache.set(cwdCacheKey, { at: now, list: listDto })
    }
    const cachedMetaEntry = this.#workspaceMetaCache.get(cwdCacheKey)
    const metaCacheValid =
      Boolean(cachedMetaEntry) &&
      !opts.createNew &&
      now - cachedMetaEntry!.at < 15_000
    const needListRefresh =
      !listDto ||
      (!listDto.hosted.some((h) => h.sid === live.sid) &&
        !listDto.stored.some((s) => s.sid === live.sid))
    const stateStartedAt = performance.now()
    // Bolak-balik pindah sesi tidak perlu membaca ulang seluruh histori bila
    // stempel sesi (updatedAt + turnCount) sama: isi `messages`/`turns` identik.
    const storedRow = listDto?.stored.find((s) => s.sid === live.sid) ?? null
    const historyKey = historyCacheKey(cwdCacheKey, live.sid)
    const cachedHistory = this.#sessionHistoryCache.get(historyKey)
    const reuseHistory = canReuseHistory(
      cachedHistory,
      storedRow
        ? { updatedAt: storedRow.updatedAt, turnCount: storedRow.turnCount }
        : null,
      now,
    )
    if (reuseHistory) {
      // Segarkan urutan LRU: sesi yang sering dibuka tidak boleh terbuang.
      this.#sessionHistoryCache.delete(historyKey)
      this.#sessionHistoryCache.set(historyKey, cachedHistory)
    }
    const [histRes, metaRes, postListRes] = await Promise.all([
      reuseHistory
        ? Promise.resolve(null)
        : client.interactive("session.history", {
            sid: live.sid,
            turnLimit: desktopHistoryTurnLimit(),
          }),
      metaCacheValid
        ? Promise.resolve(null)
        : client.interactive("workspace.meta", { fast: true }),
      needListRefresh ? client.interactive("session.listAll", {}) : Promise.resolve(null),
    ])
    if (isStale()) return this.#supersededState(targetCwd)
    const hist =
      reuseHistory && cachedHistory
        ? {
            messages: cachedHistory.messages,
            turns: cachedHistory.turns,
            usageSummary: cachedHistory.usageSummary,
            ...(cachedHistory.live ? { live: cachedHistory.live } : {}),
            ...(cachedHistory.historyWindow ? { window: cachedHistory.historyWindow } : {}),
          }
        : histRes?.ok
          ? (histRes.result as {
              messages: unknown[]
              turns: DesktopTurnRecord[]
              usageSummary: DesktopSessionStateDto["usageSummary"]
              live?: DesktopLiveSummary
              window?: DesktopHistoryWindowDto
            })
          : {
              messages: [],
              turns: [],
              usageSummary: { inputTokens: 0, outputTokens: 0, totalTokens: 0, cost: null },
            }
    if (!reuseHistory && storedRow && typeof storedRow.updatedAt === "number") {
      this.#sessionHistoryCache.set(historyKey, {
        at: Date.now(),
        updatedAt: storedRow.updatedAt,
        turnCount: storedRow.turnCount ?? 0,
        messages: hist.messages ?? [],
        turns: hist.turns ?? [],
        usageSummary: hist.usageSummary ?? {
          inputTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          cost: null,
        },
        ...("live" in hist && hist.live ? { live: hist.live } : {}),
        ...("window" in hist && hist.window ? { historyWindow: hist.window } : {}),
      })
      trimHistoryCache(this.#sessionHistoryCache)
    }

    let metaDto: DesktopWorkspaceMetaDto | undefined
    if (metaRes?.ok) {
      metaDto = metaRes.result as DesktopWorkspaceMetaDto
      this.#workspaceMetaCache.delete(cwdCacheKey)
      this.#workspaceMetaCache.set(cwdCacheKey, { at: Date.now(), meta: metaDto })
      trimLruMap(this.#workspaceMetaCache, MAX_WORKSPACE_CACHE)
    } else if (metaCacheValid) {
      metaDto = cachedMetaEntry!.meta
    }
    const lang: DesktopLang = metaDto?.lang === "en" ? "en" : "id"
    if (postListRes?.ok) {
      listDto = postListRes.result as DesktopSessionListDto
      this.#workspaceSessionsCache.delete(cwdCacheKey)
      this.#workspaceSessionsCache.set(cwdCacheKey, { at: Date.now(), list: listDto })
      trimLruMap(this.#workspaceSessionsCache, MAX_WORKSPACE_CACHE)
    }
    const mergedSessions = listDto ? this.#mergeCrossProjectSessions(listDto) : undefined

    const historyWindow = "window" in hist ? hist.window : undefined
    this.#subscribeSession(client, live.sid, historyWindow?.fromEventSeq ?? 0)
    this.#setPhase("live", phaseBeforeOpen === "peek" ? "owner-live" : "open")
    this.#recordBoot("live", live.sid)

    if (switchStartedAt !== null) {
      // Instrumentasi pindah sesi: tanpa angka ini, "lemot" hanya tebakan.
      // Nyalakan dengan MINICODE_DESKTOP_METRICS=1 lalu lihat desktop-metrics.jsonl.
      recordDesktopMetric({
        metric: "switch_ms",
        ms: roundMetricMs(performance.now() - switchStartedAt),
        sid: live.sid,
        openMs,
        stateMs: roundMetricMs(performance.now() - stateStartedAt),
        messages: hist.messages?.length ?? 0,
        turns: hist.turns?.length ?? 0,
      })
    }

    return {
      daemon: this.#buildInfoFromDiscovery(this.#cwd, !client.closed),
      // Saat memakai cache histori, `live` dari `session.open` (baru dimount)
      // lebih segar daripada salinan cache (approval/ask bisa sudah berubah).
      live: reuseHistory ? live : (hist.live ?? live),
      messages: hist.messages ?? [],
      turns: hist.turns ?? [],
      usageSummary: hist.usageSummary ?? {
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        cost: null,
      },
      lang,
      ...(mergedSessions ? { sessions: mergedSessions } : {}),
      ...(metaDto ? { meta: metaDto } : {}),
      recentWorkspaces,
      hiddenProjects: loadHiddenDesktopProjects(),
      promptHistory: loadSharedPromptHistory(),
      uiPrefs: loadDesktopUiPrefs(),
      ...(historyWindow ? { historyWindow } : {}),
    }
  }

  async loadEarlierHistory(params: {
    sid: string
    beforeOrdinal: number
    turnLimit?: number
  }): Promise<DesktopHistoryPageDto> {
    return this.#withOpLock(async () => {
      try {
        const sid = params.sid.trim()
        if (!sid) return { ok: false, messages: [], turns: [], error: "sid wajib diisi" }
        const beforeOrdinal = Number.isFinite(params.beforeOrdinal)
          ? Math.floor(params.beforeOrdinal)
          : 0
        if (beforeOrdinal <= 0)
          return { ok: false, messages: [], turns: [], error: "beforeOrdinal tidak valid" }
        if (!this.#client || this.#client.closed) {
          if (this.#peekActive)
            return { ok: true, messages: [], turns: [], historyWindow: undefined }
          await this.#ensureClient(this.#cwd, "history-page")
        }
        const client = await this.#ensureClient(this.#cwd, "history-page")
        const res = await client.interactive("session.history", {
          sid,
          beforeOrdinal,
          turnLimit: Math.min(120, Math.max(1, Math.floor(params.turnLimit ?? desktopHistoryTurnLimit()))),
        })
        if (!res.ok) {
          return {
            ok: false,
            messages: [],
            turns: [],
            error: res.refusal?.message ?? "gagal memuat histori sebelumnya",
          }
        }
        const data = res.result as {
          messages?: unknown[]
          turns?: DesktopTurnRecord[]
          window?: DesktopHistoryWindowDto
        }
        return {
          ok: true,
          messages: data.messages ?? [],
          turns: data.turns ?? [],
          ...(data.window ? { historyWindow: data.window } : {}),
        }
      } catch (e) {
        return {
          ok: false,
          messages: [],
          turns: [],
          error: formatFriendlyError(e, { fallback: "Gagal memuat histori sebelumnya" }).summary,
        }
      }
    })
  }

  async listSessions(): Promise<DesktopSessionListDto> {
    // P3: saat belum ada koneksi (mode peek), sidebar dibaca lokal — membaca
    // daftar sesi bukan alasan yang cukup untuk men-spawn daemon.
    if (desktopPeekEnabled() && !this.#client) {
      return this.#mergeCrossProjectSessions(readWorkspaceSessionsSnapshotReadOnly(this.#cwd))
    }
    const client = await this.#ensureClient(this.#cwd, "list-sessions")
    const res = await client.interactive("session.listAll", {})
    if (!res.ok) throw new Error(res.refusal?.message ?? "gagal memuat daftar sesi")
    const listDto = res.result as DesktopSessionListDto
    this.#pruneOrphanAttachmentDirs(listDto)
    const listKey = poolKeyForCwd(this.#cwd)
    this.#workspaceSessionsCache.delete(listKey)
    this.#workspaceSessionsCache.set(listKey, { at: Date.now(), list: listDto })
    trimLruMap(this.#workspaceSessionsCache, MAX_WORKSPACE_CACHE)
    return this.#mergeCrossProjectSessions(listDto)
  }

  async manageSession(params: {
    sid: string
    cwd?: string
    action: "pin" | "unpin" | "archive" | "unarchive" | "delete" | "rename"
    /** Wajib untuk `rename`: nama sesi baru dari operator. */
    title?: string
  }): Promise<{
    ok: boolean
    error?: string
    sessions?: DesktopSessionListDto
    replacement?: DesktopSessionStateDto
  }> {
    return this.#withOpLock(async () => {
      try {
        const targetCwd = params.cwd?.trim() ? resolve(params.cwd.trim()) : this.#cwd
        // Rename divalidasi di main process juga: cabang proyek asing menulis DB
        // langsung tanpa melewati daemon, jadi jalur itu tak boleh menerima judul
        // kosong/placeholder.
        const renameTitle =
          params.action === "rename" ? normalizeUserSessionTitle(params.title ?? "") : ""
        if (params.action === "rename" && !renameTitle) {
          return { ok: false, error: "Nama sesi tidak valid (kosong atau placeholder)." }
        }
        const isForeignProject = !sameWorkspacePath(targetCwd, this.#cwd)
        if (isForeignProject) {
          // Aksi klik kanan pada sesi milik proyek latar: gunakan koneksi pool proyek
          // tersebut bila hangat, atau mutasi langsung DB lokal secara aman (tolak jika aktif).
          const pooled = this.#clientPool.get(poolKeyForCwd(targetCwd))
          if (pooled && !pooled.client.closed) {
            const remoteRes = await pooled.client.interactive("session.manage", {
              sid: params.sid,
              action: params.action,
              ...(renameTitle ? { title: renameTitle } : {}),
            })
            if (!remoteRes.ok) return this.#failResult(remoteRes.refusal, "Gagal memperbarui sesi")
            if (params.action === "delete") removeSessionAttachmentDir(targetCwd, params.sid)
          } else {
            if (params.action === "delete" || params.action === "archive") {
              const auth = readActiveSessionAuthoritiesReadOnly(targetCwd).find(
                (a) => a.sessionId === params.sid,
              )
              const running = listRunningSessionsReadOnly(targetCwd, { localOnly: true }).has(
                params.sid,
              )
              if (auth && isProcessAlive(auth.ownerPid) && running) {
                return {
                  ok: false,
                  error:
                    "Sesi sedang aktif berjalan di proyek lain; hentikan dulu sebelum mengarsipkan atau menghapus.",
                }
              }
            }
            if (params.action === "rename") {
              if (!setSessionTitle(params.sid, renameTitle, targetCwd, { source: "user" })) {
                return { ok: false, error: "Sesi tidak ditemukan untuk diperbarui." }
              }
            } else if (params.action === "pin" || params.action === "unpin") {
              if (!setSessionFlags(params.sid, { pinned: params.action === "pin" }, targetCwd)) {
                return { ok: false, error: "Sesi tidak ditemukan untuk diperbarui." }
              }
            } else if (params.action === "archive" || params.action === "unarchive") {
              if (
                !setSessionFlags(params.sid, { archived: params.action === "archive" }, targetCwd)
              ) {
                return { ok: false, error: "Sesi tidak ditemukan untuk diperbarui." }
              }
            } else {
              deleteSessionPermanently(params.sid, targetCwd)
              removeSessionAttachmentDir(targetCwd, params.sid)
            }
          }
          const sessions = await this.listSessions()
          return { ok: true, sessions }
        }

        const client = await this.#ensureClient(this.#cwd, "manage")
        const res = await client.interactive("session.manage", {
          sid: params.sid,
          action: params.action,
          ...(renameTitle ? { title: renameTitle } : {}),
        })
        if (!res.ok) return this.#failResult(res.refusal, "Gagal memperbarui sesi")
        if (params.action === "delete") removeSessionAttachmentDir(this.#cwd, params.sid)
        const data = res.result as {
          wasCurrent?: boolean
          sessions?: DesktopSessionListDto
        }
        let replacement: DesktopSessionStateDto | undefined
        if (data.wasCurrent && (params.action === "delete" || params.action === "archive")) {
          const nextSid = data.sessions?.stored.find(
            (s) =>
              !s.archived &&
              s.sid !== params.sid &&
              !(s.activeOwner?.alive && s.activeOwner.source === "cli") &&
              // Jangan buka sesi kosong sebagai pengganti sesi yang dihapus.
              (s.hasContent === true ||
                (s.turnCount ?? 0) > 0 ||
                Boolean(s.preview?.trim())),
          )?.sid
          replacement = await this.#openWorkspaceAndSessionImpl({
            cwd: this.#cwd,
            ...(nextSid ? { resumeId: nextSid } : { createNew: true }),
          })
        }
        const mergedSessions = replacement?.sessions
          ? replacement.sessions
          : data.sessions
            ? this.#mergeCrossProjectSessions(data.sessions)
            : undefined
        return {
          ok: true,
          ...(mergedSessions ? { sessions: mergedSessions } : {}),
          ...(replacement ? { replacement } : {}),
        }
      } catch (e) {
        return { ok: false, error: formatFriendlyError(e, { fallback: "Gagal memperbarui sesi" }).summary }
      }
    })
  }

  async submitPrompt(params: {
    sid: string
    prompt: string
    attachmentSelectionIds?: string[]
    idempotencyKey?: string
  }): Promise<{ ok: boolean; error?: string; mentionNotes?: string[]; deduplicated?: boolean }> {
    if (params.sid !== this.#activeSid) {
      return { ok: false, error: "Sesi aktif berubah. Pilih sesi yang benar lalu coba lagi." }
    }
    const ids = params.attachmentSelectionIds ?? []
    if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string")) {
      return { ok: false, error: "Daftar lampiran tidak valid." }
    }
    this.#pruneAttachmentSelections()
    const selections = this.#attachmentSelections.resolveMany(params.sid, ids)
    if (!selections) return { ok: false, error: "Lampiran tidak berlaku untuk sesi ini. Pilih ulang berkasnya." }
    const quotaError = validateAttachmentEntries(
      selections.map((selection) => ({
        sizeBytes: selection.sizeBytes,
        kind: selection.kind === "folder" ? ("folder" as const) : ("file" as const),
        mode: selection.mode === "linked" ? ("linked" as const) : ("inline" as const),
      })),
    )
    if (quotaError) return { ok: false, error: quotaError }
    for (const selection of selections) {
      if (selection.mode !== "linked") continue
      try {
        const st = lstatSync(selection.path)
        if (st.isSymbolicLink()) {
          return { ok: false, error: `Lampiran tautan tidak valid (symlink): ${selection.name}.` }
        }
        const wantFolder = selection.kind === "folder"
        if (wantFolder ? !st.isDirectory() : !st.isFile()) {
          return { ok: false, error: `Lampiran tautan berubah jenis: ${selection.name}. Pilih ulang.` }
        }
      } catch {
        return { ok: false, error: `Lampiran tautan tidak ditemukan: ${selection.name}. Pilih ulang.` }
      }
    }

    const client = await this.#ensureClient(this.#cwd, "prompt")
    // P3/Fase 4: prompt pertama dari peek = satu-satunya spawn yang disengaja.
    // Sesi harus di-mount dulu; staging lampiran menulis ke `.minicode/<sid>`,
    // jadi mount didahulukan agar tulisan itu tidak mendahului pemilik sesi.
    let promptSid = params.sid
    if (this.#peekActive) {
      // `resumeId` (bukan `sid`) WAJIB di sini: `sid` berarti "buat sesi baru
      // dengan id itu" sehingga histori yang dibaca peek akan tertimpa. Jalur
      // lama juga memakai `resumeId` untuk sesi stored yang belum ter-mount.
      const opened = await client.interactive(
        "session.open",
        { resumeId: params.sid },
        undefined,
        30_000,
      )
      if (!opened.ok) {
        return {
          ok: false,
          error: opened.refusal?.message ?? "Gagal membuka sesi untuk menjalankan prompt.",
        }
      }
      const live = opened.result as DesktopLiveSummary
      promptSid = live.sid
      this.#activeSid = live.sid
      this.#peekActive = false
      this.#stopPeekWatch()
      this.#setPhase("live", "first-prompt")
      this.#subscribeSession(client, live.sid, 0)
    }
    let fullPrompt = params.prompt.trim()
    let staged: StagedPromptAttachments | undefined
    const stagedBySelection = new Map<string, string>()
    const inlineSelections = selections.filter((selection) => selection.mode !== "linked")
    if (inlineSelections.length > 0) {
      const sourcePaths = inlineSelections.map((selection) => selection.stagedPath ?? selection.path)
      staged = await stagePromptAttachmentsAsync(this.#cwd, promptSid, sourcePaths, {
        deferTempCleanup: true,
      })
      if (staged.error) return { ok: false, error: staged.error }
      const safeSid = promptSid.replace(/[^A-Za-z0-9_-]/g, "_") || "session"
      const stagedRoot = join(this.#cwd, ".minicode", "attachments", safeSid)
      for (let i = 0; i < inlineSelections.length; i++) {
        const selection = inlineSelections[i]
        const stagedPath = staged.paths[i]
        if (selection && stagedPath) {
          this.#attachmentSelections.updateStagedPath(selection.selectionId, stagedPath, stagedRoot)
          stagedBySelection.set(selection.selectionId, stagedPath)
        }
      }
    }
    if (selections.length > 0) {
      const refs = selections
        .map((selection) => {
          const p = selection.mode === "linked" ? selection.path : stagedBySelection.get(selection.selectionId) ?? ""
          if (!p) return ""
          const suffix = selection.mode === "linked" ? " (linked)" : ""
          if (selection.kind === "folder") {
            return `[Attached folder${suffix}: ${p} — inspect files with glob or read_file as needed]`
          }
          return READABLE_IMAGE_EXTS.has(extname(p).toLowerCase())
            ? `[Attached image${suffix}: ${p} — inspect via read_image if needed]`
            : `[Attached file${suffix}: ${p} — read or inspect this file as needed]`
        })
        .filter(Boolean)
        .join("\n")
      fullPrompt = fullPrompt ? `${fullPrompt}\n\n${refs}` : refs
    }
    const idemKey =
      typeof params.idempotencyKey === "string" ? params.idempotencyKey.trim().slice(0, 128) : ""
    const res = await client.interactive("turn.submit", {
      sid: promptSid,
      prompt: fullPrompt,
      ...(idemKey ? { idempotencyKey: idemKey } : {}),
    })
    if (!res.ok) return this.#failResult(res.refusal, "Gagal mengirim pesan")
    const data = res.result as { mentionNotes?: string[]; deduplicated?: boolean }
    // Submit ter-dedup (retry ambigu): jangan duplikasi histori prompt lokal.
    if (params.prompt.trim() && data.deduplicated !== true) appendSharedPromptHistory(params.prompt)
    for (const selection of inlineSelections) {
      const stagedPath = stagedBySelection.get(selection.selectionId)
      if (!stagedPath) continue
      if (selection.temporary) discardStagedTempAttachment(selection.path)
      let sizeBytes = selection.sizeBytes
      if (selection.kind !== "folder") {
        try {
          const st = statSync(stagedPath)
          if (st.isFile()) sizeBytes = st.size
        } catch {}
      }
      this.#attachmentSelections.promote(selection.selectionId, stagedPath, sizeBytes)
    }
    return {
      ok: true,
      ...(data.deduplicated === true ? { deduplicated: true } : {}),
      ...(data.mentionNotes ? { mentionNotes: data.mentionNotes } : {}),
    }
  }

  async pickAttachmentFiles(
    sid: string,
    paths: string[],
    opts: { mode?: "inline" | "linked" } = {},
  ): Promise<{ selections: DesktopAttachmentSelectionDto[]; error?: string }> {
    const mode = opts.mode === "linked" ? "linked" : "inline"
    if (sid !== this.#activeSid) return { selections: [], error: "Sesi aktif berubah. Coba lampirkan lagi." }
    this.#pruneAttachmentSelections()
    if (!Array.isArray(paths)) return { selections: [], error: "Daftar lampiran tidak valid." }
    if (paths.length === 0) return { selections: [] }
    if (paths.length > MAX_ATTACHMENT_COUNT) {
      return { selections: [], error: `Maksimal ${MAX_ATTACHMENT_COUNT} lampiran per pesan.` }
    }

    const candidates: Array<{
      path: string
      name: string
      sizeBytes: number
      kind: "file" | "folder"
      mode: "inline" | "linked"
    }> = []
    for (const rawPath of paths) {
      try {
        const path = resolve(rawPath)
        const st = await lstatAsync(path)
        if (st.isSymbolicLink()) {
          return { selections: [], error: "Symlink tidak dapat dilampirkan." }
        }
        if (st.isDirectory()) {
          let sizeBytes = 0
          if (mode !== "linked") {
            const measured = await collectFolderFilesAsync(path)
            if ("error" in measured) {
              return { selections: [], error: `Folder tidak dapat dilampirkan: ${measured.error}.` }
            }
            sizeBytes = measured.sizeBytes
          }
          candidates.push({
            path,
            name: cleanAttachmentName(basename(path) || "folder"),
            sizeBytes,
            kind: "folder",
            mode,
          })
          continue
        }
        if (!st.isFile()) return { selections: [], error: "Pilih berkas atau folder biasa." }
        if (mode !== "linked" && st.size > MAX_ATTACHMENT_FILE_BYTES) {
          return { selections: [], error: "Ukuran satu lampiran maksimal 15 MiB." }
        }
        candidates.push({
          path,
          name: cleanAttachmentName(basename(path)),
          sizeBytes: st.size,
          kind: "file",
          mode,
        })
      } catch {
        return { selections: [], error: "Satu atau beberapa lampiran tidak dapat dibaca." }
      }
    }
    const quotaError = validateAttachmentEntries(
      candidates.map((item) => ({ sizeBytes: item.sizeBytes, kind: item.kind, mode: item.mode })),
    )
    if (quotaError) return { selections: [], error: quotaError }

    const issued: AttachmentSelection[] = []
    for (const candidate of candidates) {
      const selection = this.#attachmentSelections.issue({
        sid,
        path: candidate.path,
        name: candidate.name,
        sizeBytes: candidate.sizeBytes,
        kind: candidate.kind,
        mode: candidate.mode,
        temporary: false,
      })
      if (!selection) {
        for (const previous of issued) this.#attachmentSelections.discard(sid, previous.selectionId)
        return { selections: [], error: "Terlalu banyak lampiran yang masih menunggu. Hapus lampiran lama lalu coba lagi." }
      }
      issued.push(selection)
    }
    return { selections: issued.map((selection) => this.#attachmentDto(selection)) }
  }

  stageDroppedFiles(params: {
    sid: string
    files: Array<{ name: string; sizeBytes: number; base64: string }>
  }): { selections: DesktopAttachmentSelectionDto[]; error?: string } {
    if (params.sid !== this.#activeSid) return { selections: [], error: "Sesi aktif berubah. Coba jatuhkan berkas lagi." }
    this.#pruneAttachmentSelections()
    if (!Array.isArray(params.files)) return { selections: [], error: "Daftar berkas tidak valid." }
    const quotaError = validateAttachmentEntries(
      params.files.map((file) => ({
        sizeBytes: file?.sizeBytes,
        kind: "file" as const,
      })),
    )
    if (quotaError) return { selections: [], error: quotaError }

    const prepared: Array<{ name: string; bytes: Buffer }> = []
    for (const file of params.files) {
      if (typeof file?.name !== "string" || typeof file.base64 !== "string") {
        return { selections: [], error: "Data berkas yang dijatuhkan tidak valid." }
      }
      const bytes = decodeAttachmentBase64(file.base64, file.sizeBytes)
      if (!bytes) return { selections: [], error: "Data berkas tidak lengkap atau rusak. Coba jatuhkan lagi." }
      prepared.push({ name: cleanAttachmentName(file.name), bytes })
    }
    if (prepared.length === 0) return { selections: [] }

    mkdirSync(TEMP_ATTACHMENT_DIR, { recursive: true })
    pruneStaleTempAttachments()
    const written: string[] = []
    const issued: AttachmentSelection[] = []
    try {
      for (const file of prepared) {
        const rawExt = extname(file.name)
        const ext = /^\.[A-Za-z0-9_-]{1,24}$/.test(rawExt) ? rawExt.toLowerCase() : ""
        const path = join(TEMP_ATTACHMENT_DIR, `${randomUUID()}${ext}`)
        writeFileSync(path, file.bytes, { flag: "wx" })
        written.push(path)
        const selection = this.#attachmentSelections.issue({
          sid: params.sid,
          path,
          name: file.name,
          sizeBytes: file.bytes.byteLength,
          temporary: true,
        })
        if (!selection) throw new Error("quota")
        issued.push(selection)
      }
    } catch {
      for (const selection of issued) this.#attachmentSelections.discard(params.sid, selection.selectionId)
      for (const path of written) {
        try {
          unlinkSync(path)
        } catch {}
      }
      return { selections: [], error: "Tidak bisa menyiapkan lampiran sekarang. Hapus lampiran lama lalu coba lagi." }
    }
    return { selections: issued.map((selection) => this.#attachmentDto(selection)) }
  }

  stageDroppedFolder(params: {
    sid: string
    name: string
    files: Array<{ relativePath: string; sizeBytes: number; base64: string }>
  }): { selections: DesktopAttachmentSelectionDto[]; error?: string } {
    if (params.sid !== this.#activeSid) {
      return { selections: [], error: "Sesi aktif berubah. Coba jatuhkan folder lagi." }
    }
    this.#pruneAttachmentSelections()
    if (!Array.isArray(params.files)) return { selections: [], error: "Daftar berkas folder tidak valid." }
    if (params.files.length > MAX_ATTACHMENT_FOLDER_FILES) {
      return { selections: [], error: `Maksimal ${MAX_ATTACHMENT_FOLDER_FILES} berkas per folder.` }
    }
    const folderName = cleanAttachmentName(typeof params.name === "string" ? params.name : "folder")
    const tempParent = join(TEMP_ATTACHMENT_DIR, randomUUID())
    const folderRoot = join(tempParent, folderName)
    // Validasi seluruh metadata + ukuran kumulatif SEBELUM decode base64.
    const prepared: Array<{ relPath: string; sizeBytes: number; base64: string }> = []
    const seenPaths = new Set<string>()
    let totalBytes = 0
    for (const file of params.files) {
      if (
        typeof file?.relativePath !== "string" ||
        typeof file.base64 !== "string" ||
        !Number.isSafeInteger(file.sizeBytes) ||
        file.sizeBytes < 0
      ) {
        return { selections: [], error: "Data folder yang dijatuhkan tidak valid." }
      }
      const rel = file.relativePath.replace(/\\/g, "/")
      const parts = rel.split("/")
      if (
        rel === "" ||
        rel.startsWith("/") ||
        parts.some(
          (p) =>
            p === "" ||
            p === "." ||
            p === ".." ||
            p.includes("\0") ||
            p.includes(":") ||
            /[<>:"|?*\u0000-\u001f\u007f]/.test(p) ||
            WINDOWS_RESERVED_NAME.test(p),
        )
      ) {
        return { selections: [], error: "Path folder yang dijatuhkan tidak aman." }
      }
      if (seenPaths.has(rel.toLowerCase())) {
        return { selections: [], error: "Folder berisi path duplikat." }
      }
      seenPaths.add(rel.toLowerCase())
      const expectedBase64Length = Math.ceil(file.sizeBytes / 3) * 4
      if (file.base64.length !== expectedBase64Length || file.base64.length > Math.ceil(MAX_ATTACHMENT_FILE_BYTES / 3) * 4) {
        return { selections: [], error: "Data berkas folder tidak lengkap atau rusak." }
      }
      totalBytes += file.sizeBytes
      if (totalBytes > MAX_ATTACHMENT_TOTAL_BYTES) {
        return { selections: [], error: "Ukuran folder maksimal 30 MiB." }
      }
      prepared.push({ relPath: rel, sizeBytes: file.sizeBytes, base64: file.base64 })
    }
    const quotaError = validateAttachmentEntries([{ sizeBytes: totalBytes, kind: "folder" }])
    if (quotaError) return { selections: [], error: quotaError }
    try {
      mkdirSync(folderRoot, { recursive: true })
      for (const file of prepared) {
        const bytes = decodeAttachmentBase64(file.base64, file.sizeBytes)
        if (!bytes) throw new Error("Data berkas folder tidak lengkap atau rusak.")
        const target = resolve(folderRoot, ...file.relPath.split("/"))
        const relCheck = relative(folderRoot, target)
        if (!relCheck || relCheck.startsWith("..") || isAbsolute(relCheck)) {
          throw new Error("path tidak aman")
        }
        mkdirSync(dirname(target), { recursive: true })
        writeFileSync(target, bytes, { flag: "wx" })
      }
      const selection = this.#attachmentSelections.issue({
        sid: params.sid,
        path: folderRoot,
        name: folderName,
        sizeBytes: totalBytes,
        kind: "folder",
        temporary: true,
      })
      if (!selection) {
        removeTempAttachmentPath(tempParent)
        return { selections: [], error: "Terlalu banyak lampiran yang masih menunggu. Hapus lampiran lama lalu coba lagi." }
      }
      return { selections: [this.#attachmentDto(selection)] }
    } catch (error) {
      removeTempAttachmentPath(tempParent)
      return { selections: [], error: `Gagal menyiapkan folder lampiran: ${(error as Error).message}` }
    }
  }

  beginDroppedFolder(params: {
    sid: string
    name: string
    fileCount: number
    totalBytes: number
  }): { uploadId?: string; error?: string } {
    if (params.sid !== this.#activeSid) return { error: "Sesi aktif berubah. Coba jatuhkan folder lagi." }
    this.#pruneFolderUploads()
    if (!Number.isSafeInteger(params.fileCount) || params.fileCount < 0 || params.fileCount > MAX_ATTACHMENT_FOLDER_FILES) {
      return { error: `Maksimal ${MAX_ATTACHMENT_FOLDER_FILES} berkas per folder.` }
    }
    if (
      !Number.isSafeInteger(params.totalBytes) ||
      params.totalBytes < 0 ||
      params.totalBytes > MAX_ATTACHMENT_TOTAL_BYTES
    ) {
      return { error: "Ukuran folder maksimal 30 MiB." }
    }
    const folderName = cleanAttachmentName(typeof params.name === "string" ? params.name : "folder")
    const tempParent = join(TEMP_ATTACHMENT_DIR, randomUUID())
    const folderRoot = join(tempParent, folderName)
    try {
      mkdirSync(folderRoot, { recursive: true })
    } catch {
      return { error: "Gagal menyiapkan folder lampiran." }
    }
    const uploadId = randomUUID()
    this.#folderUploads.set(uploadId, {
      sid: params.sid,
      tempParent,
      folderRoot,
      name: folderName,
      fileCount: params.fileCount,
      totalBytes: params.totalBytes,
      bytesReceived: 0,
      seenPaths: new Set(),
      createdAt: Date.now(),
    })
    return { uploadId }
  }

  appendDroppedFolderChunk(params: {
    sid: string
    uploadId: string
    relativePath: string
    offset: number
    base64: string
  }): { ok: boolean; error?: string } {
    const upload = this.#folderUploads.get(params.uploadId)
    if (!upload || upload.sid !== params.sid || params.sid !== this.#activeSid) {
      return { ok: false, error: "Upload folder sudah tidak berlaku." }
    }
    const rel = normalizeSafeRelativeFolderPath(params.relativePath)
    if (!rel) {
      this.#abortFolderUpload(params.uploadId)
      return { ok: false, error: "Path folder yang dijatuhkan tidak aman." }
    }
    if (
      typeof params.base64 !== "string" ||
      params.base64.length > MAX_FOLDER_UPLOAD_BASE64_CHARS ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(params.base64)
    ) {
      this.#abortFolderUpload(params.uploadId)
      return { ok: false, error: "Data chunk folder tidak valid." }
    }
    const bytes = Buffer.from(params.base64, "base64")
    if (bytes.toString("base64") !== params.base64 || bytes.byteLength > MAX_FOLDER_UPLOAD_CHUNK_BYTES) {
      this.#abortFolderUpload(params.uploadId)
      return { ok: false, error: "Data chunk folder rusak." }
    }
    if (!Number.isSafeInteger(params.offset) || params.offset < 0) {
      this.#abortFolderUpload(params.uploadId)
      return { ok: false, error: "Offset chunk tidak valid." }
    }
    const nextTotal = upload.bytesReceived + bytes.byteLength
    if (nextTotal > upload.totalBytes || nextTotal > MAX_ATTACHMENT_TOTAL_BYTES) {
      this.#abortFolderUpload(params.uploadId)
      return { ok: false, error: "Ukuran folder melebihi batas." }
    }
    const relKey = rel.toLowerCase()
    const target = resolve(upload.folderRoot, ...rel.split("/"))
    const relCheck = relative(upload.folderRoot, target)
    if (!relCheck || relCheck.startsWith("..") || isAbsolute(relCheck)) {
      this.#abortFolderUpload(params.uploadId)
      return { ok: false, error: "Path folder yang dijatuhkan tidak aman." }
    }
    try {
      if (params.offset === 0) {
        if (upload.seenPaths.has(relKey)) throw new Error("duplikat")
        if (upload.seenPaths.size >= upload.fileCount) throw new Error("terlalu banyak")
        upload.seenPaths.add(relKey)
        mkdirSync(dirname(target), { recursive: true })
        writeFileSync(target, bytes, { flag: "wx" })
      } else {
        if (!upload.seenPaths.has(relKey)) throw new Error("offset tanpa awal")
        const st = statSync(target)
        if (!st.isFile() || st.size !== params.offset) throw new Error("offset tidak cocok")
        writeFileSync(target, bytes, { flag: "a" })
      }
      upload.bytesReceived = nextTotal
      return { ok: true }
    } catch {
      this.#abortFolderUpload(params.uploadId)
      return { ok: false, error: "Gagal menulis chunk folder." }
    }
  }

  finishDroppedFolder(params: { sid: string; uploadId: string }): {
    selections: DesktopAttachmentSelectionDto[]
    error?: string
  } {
    const upload = this.#folderUploads.get(params.uploadId)
    if (!upload || upload.sid !== params.sid || params.sid !== this.#activeSid) {
      return { selections: [], error: "Upload folder sudah tidak berlaku." }
    }
    if (upload.bytesReceived !== upload.totalBytes || upload.seenPaths.size !== upload.fileCount) {
      this.#abortFolderUpload(params.uploadId)
      return { selections: [], error: "Upload folder tidak lengkap." }
    }
    this.#folderUploads.delete(params.uploadId)
    const selection = this.#attachmentSelections.issue({
      sid: params.sid,
      path: upload.folderRoot,
      name: upload.name,
      sizeBytes: upload.bytesReceived,
      kind: "folder",
      mode: "inline",
      temporary: true,
    })
    if (!selection) {
      removeTempAttachmentPath(upload.tempParent)
      return { selections: [], error: "Terlalu banyak lampiran yang masih menunggu. Hapus lampiran lama lalu coba lagi." }
    }
    return { selections: [this.#attachmentDto(selection)] }
  }

  cancelDroppedFolder(params: { sid: string; uploadId: string }): { ok: boolean } {
    const upload = this.#folderUploads.get(params.uploadId)
    if (!upload || upload.sid !== params.sid) return { ok: false }
    this.#abortFolderUpload(params.uploadId)
    return { ok: true }
  }

  #abortFolderUpload(uploadId: string): void {
    const upload = this.#folderUploads.get(uploadId)
    if (!upload) return
    this.#folderUploads.delete(uploadId)
    try {
      removeTempAttachmentPath(upload.tempParent)
    } catch {}
  }

  #abortAllFolderUploads(): void {
    for (const uploadId of [...this.#folderUploads.keys()]) {
      this.#abortFolderUpload(uploadId)
    }
  }

  #pruneFolderUploads(now = Date.now()): void {
    for (const [uploadId, upload] of this.#folderUploads) {
      if (now - upload.createdAt > TEMP_ATTACHMENT_TTL_MS) this.#abortFolderUpload(uploadId)
    }
  }

  stageClipboardAttachment(params: {
    sid: string
    mimeType: string
    base64: string
    name?: string
  }): { ok: boolean; selection?: DesktopAttachmentSelectionDto; error?: string } {
    if (params.sid !== this.#activeSid) return { ok: false, error: "Sesi aktif berubah. Coba tempel ulang gambar." }
    this.#pruneAttachmentSelections()
    const staged = stageClipboardImage(params)
    if (!staged.ok || !staged.path) return staged
    const name = cleanAttachmentName(params.name ?? `clipboard.${extname(staged.path).slice(1)}`)
    let sizeBytes = 0
    try {
      sizeBytes = statSync(staged.path).size
    } catch {
      discardStagedTempAttachment(staged.path)
      return { ok: false, error: "Gambar clipboard tidak dapat dibaca." }
    }
    const selection = this.#attachmentSelections.issue({
      sid: params.sid,
      path: staged.path,
      name,
      sizeBytes,
      temporary: true,
    })
    if (!selection) {
      discardStagedTempAttachment(staged.path)
      return { ok: false, error: "Terlalu banyak lampiran yang masih menunggu. Hapus lampiran lama lalu coba lagi." }
    }
    return { ok: true, selection: this.#attachmentDto(selection) }
  }

  discardAttachmentSelection(sid: string, selectionId: string): { ok: boolean } {
    const selection = this.#attachmentSelections.discard(sid, selectionId)
    if (!selection) return { ok: false }
    this.#cleanupAttachmentSelection(selection)
    return { ok: true }
  }

  #attachmentDto(selection: AttachmentSelection): DesktopAttachmentSelectionDto {
    return {
      selectionId: selection.selectionId,
      sid: selection.sid,
      name: selection.name,
      sizeBytes: selection.sizeBytes,
      ...(selection.kind ? { kind: selection.kind } : {}),
      ...(selection.mode ? { mode: selection.mode } : {}),
    }
  }

  /**
   * Bersihkan direktori lampiran yang sesinya sudah tidak ada. Dibatasi 24 jam
   * agar race dengan sesi yang baru dibuat/diimpor tidak menghapus data hidup;
   * sweep maksimal sekali per 10 menit agar `listSessions` tetap ringan.
   */
  #pruneOrphanAttachmentDirs(list: DesktopSessionListDto): void {
    const now = Date.now()
    if (now - this.#lastAttachmentSweepAt < 10 * 60 * 1000) return
    this.#lastAttachmentSweepAt = now
    const root = join(this.#cwd, ".minicode", "attachments")
    if (!existsSync(root)) return
    const active = new Set<string>()
    for (const s of [...list.hosted, ...list.stored]) {
      active.add(s.sid.replace(/[^A-Za-z0-9_-]/g, "_") || "session")
    }
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || active.has(entry.name)) continue
      const full = join(root, entry.name)
      try {
        if (now - statSync(full).mtimeMs < 24 * 60 * 60 * 1000) continue
        rmSync(full, { recursive: true, force: true })
      } catch {}
    }
  }

  #pruneAttachmentSelections(): void {
    this.#pruneFolderUploads()
    for (const selection of this.#attachmentSelections.prune()) this.#cleanupAttachmentSelection(selection)
  }

  #cleanupAttachmentSelection(selection: AttachmentSelection): void {
    if (selection.temporary) discardStagedTempAttachment(selection.path)
    if (
      selection.stagedPath &&
      selection.stagedPath !== selection.path &&
      selection.stagedRoot &&
      isPathWithin(selection.stagedRoot, selection.stagedPath)
    ) {
      try {
        if (existsSync(selection.stagedPath)) {
          const st = lstatSync(selection.stagedPath)
          if (st.isDirectory()) rmSync(selection.stagedPath, { recursive: true, force: true })
          else unlinkSync(selection.stagedPath)
        }
      } catch {}
    }
  }

  #failResult(
    refusal: { message?: string } | undefined,
    fallback: string,
  ): { ok: false; error: string } {
    return { ok: false, error: formatFriendlyError(refusal?.message, { fallback }).summary }
  }

  async steerTurn(params: {
    sid: string
    text: string
    attachmentSelectionIds?: string[]
  }): Promise<{ steered: boolean; refusal?: string }> {
    const ids = params.attachmentSelectionIds ?? []
    if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string")) {
      return { steered: false, refusal: "Daftar lampiran tidak valid." }
    }
    this.#pruneAttachmentSelections()
    const selections = ids.length > 0 ? this.#attachmentSelections.resolveMany(params.sid, ids) : []
    if (selections === null) {
      return { steered: false, refusal: "Lampiran tidak berlaku untuk sesi ini. Pilih ulang berkasnya." }
    }
    for (const selection of selections) {
      if (selection.mode !== "linked") continue
      try {
        const st = lstatSync(selection.path)
        if (st.isSymbolicLink()) {
          return { steered: false, refusal: `Lampiran tautan tidak valid (symlink): ${selection.name}.` }
        }
        const wantFolder = selection.kind === "folder"
        if (wantFolder ? !st.isDirectory() : !st.isFile()) {
          return { steered: false, refusal: `Lampiran tautan berubah jenis: ${selection.name}. Pilih ulang.` }
        }
      } catch {
        return { steered: false, refusal: `Lampiran tautan tidak ditemukan: ${selection.name}. Pilih ulang.` }
      }
    }

    const inlineSelections = selections.filter((selection) => selection.mode !== "linked")
    let staged: StagedPromptAttachments | undefined
    const stagedBySelection = new Map<string, string>()
    if (inlineSelections.length > 0) {
      const sourcePaths = inlineSelections.map((selection) => selection.stagedPath ?? selection.path)
      staged = await stagePromptAttachmentsAsync(this.#cwd, params.sid, sourcePaths, {
        deferTempCleanup: true,
      })
      if (staged.error) return { steered: false, refusal: staged.error }
      for (let i = 0; i < inlineSelections.length; i++) {
        const selection = inlineSelections[i]
        const stagedPath = staged.paths[i]
        if (selection && stagedPath) {
          stagedBySelection.set(selection.selectionId, stagedPath)
        }
      }
    }
    const refs = selections
      .map((selection) => {
        const p = selection.mode === "linked" ? selection.path : stagedBySelection.get(selection.selectionId) ?? ""
        if (!p) return ""
        const suffix = selection.mode === "linked" ? " (linked)" : ""
        if (selection.kind === "folder") {
          return `[Attached folder${suffix}: ${p} — inspect files with glob or read_file as needed]`
        }
        return READABLE_IMAGE_EXTS.has(extname(p).toLowerCase())
          ? `[Attached image${suffix}: ${p} — inspect via read_image if needed]`
          : `[Attached file${suffix}: ${p} — read or inspect this file as needed]`
      })
      .filter(Boolean)
      .join("\n")
    const fullText = refs ? `${params.text}\n\n${refs}` : params.text
    const client = await this.#ensureClient(this.#cwd, "control")
    const res = await client.interactive("turn.steer", { sid: params.sid, text: fullText })
    if (!res.ok) {
      for (const copied of staged?.copiedPaths ?? []) {
        try {
          rmSync(copied, { recursive: true, force: true })
        } catch {}
      }
      return {
        steered: false,
        refusal: formatFriendlyError(res.refusal?.message, { fallback: "Steer ditolak" }).summary,
      }
    }
    const result = res.result as { steered?: unknown } | null
    const steered = result?.steered === true
    if (!steered) {
      for (const copied of staged?.copiedPaths ?? []) {
        try {
          rmSync(copied, { recursive: true, force: true })
        } catch {}
      }
      return { steered: false }
    }
    for (const selection of inlineSelections) {
      const stagedPath = stagedBySelection.get(selection.selectionId)
      if (stagedPath) {
        if (selection.temporary) discardStagedTempAttachment(selection.path)
        let sizeBytes = selection.sizeBytes
        if (selection.kind !== "folder") {
          try {
            const st = statSync(stagedPath)
            if (st.isFile()) sizeBytes = st.size
          } catch {}
        }
        this.#attachmentSelections.promote(selection.selectionId, stagedPath, sizeBytes)
      }
    }
    // Lampiran sudah dikirim bersama steer: lepaskan tiket agar tidak terkirim dua kali.
    for (const selection of selections) {
      this.#attachmentSelections.discard(params.sid, selection.selectionId)
    }
    return { steered: true }
  }

  async interruptRun(params: {
    sid: string
    runId?: string | null
    force?: boolean
  }): Promise<{
    ok: boolean
    code?: string
    message?: string
    runState?: DesktopLiveSummary["runState"]
    forced?: boolean
    recovered?: boolean
  }> {
    const client = await this.#ensureClient(this.#cwd, "control")
    if (params.force) {
      const forcedRes = await client.interactive("session.forceStop", { sid: params.sid })
      if (!forcedRes.ok) {
        return {
          ok: false,
          ...(forcedRes.refusal?.code ? { code: forcedRes.refusal.code } : {}),
          message: formatFriendlyError(forcedRes.refusal?.message, {
            fallback: "Gagal menghentikan paksa sesi",
          }).summary,
        }
      }
      const data = (forcedRes.result ?? {}) as {
        forced?: boolean
        recovered?: boolean
        runState?: DesktopLiveSummary["runState"]
      }
      return {
        ok: true,
        forced: Boolean(data.forced),
        recovered: Boolean(data.recovered),
        ...(data.runState ? { runState: data.runState } : {}),
      }
    }

    const res = await client.control(
      "run.interrupt",
      { sid: params.sid, ...(params.runId !== undefined ? { runId: params.runId } : {}) },
      `int-${Date.now()}`,
    )
    if (!res.ok) {
      const code = res.refusal?.code
      let runState: DesktopLiveSummary["runState"] | undefined
      if (code === "RUN_TERMINAL" || code === "SESSION_MISMATCH" || code === "LEASE_LOST") {
        // Ambil status run otoritatif: bisa jadi run memang sudah selesai, ATAU
        // `params.runId` yang dikirim UI masih basi dari turn sebelumnya.
        try {
          const hist = await client.interactive("session.history", { sid: params.sid })
          const live = hist.ok
            ? (hist.result as { live?: DesktopLiveSummary } | undefined)?.live
            : undefined
          runState = live?.runState ?? { runId: null, status: null }
        } catch {
          runState = { runId: null, status: null }
        }
        // Bila run ternyata MASIH RUNNING dengan runId baru (stale runId race),
        // langsung coba ulang `run.interrupt` memakai runId otoritatif yang benar!
        if (
          code === "RUN_TERMINAL" &&
          runState?.status === "RUNNING" &&
          runState.runId &&
          runState.runId !== params.runId
        ) {
          const retryRes = await client.control(
            "run.interrupt",
            { sid: params.sid, runId: runState.runId },
            `int-retry-${Date.now()}`,
          )
          if (retryRes.ok) {
            return { ok: true, runState }
          }
        }
      }
      return {
        ok: false,
        ...(code ? { code } : {}),
        message: formatFriendlyError(res.refusal?.message, { fallback: "Gagal menghentikan sesi" }).summary,
        ...(runState ? { runState } : {}),
      }
    }
    return { ok: true }
  }

  async terminateExternalCli(params: {
    sid: string
    cwd?: string
    pid: number
  }): Promise<{ ok: boolean; state?: DesktopSessionStateDto; error?: string }> {
    return this.#withOpLock(async () => {
      const targetCwd = params.cwd?.trim() ? resolve(params.cwd.trim()) : this.#cwd
      const res = await terminateVerifiedCliProcess(params.pid)
      if (!res.terminated) {
        return {
          ok: false,
          error:
            res.reason === "pid-not-verified-cli"
              ? "Proses tidak terverifikasi sebagai CLI Minicode — penghentian dibatalkan demi keamanan."
              : "Gagal menghentikan proses CLI eksternal.",
        }
      }
      const deadline = Date.now() + 800
      while (Date.now() < deadline && isProcessAlive(params.pid)) {
        await sleep(60)
      }
      const state = await this.#openWorkspaceAndSessionImpl({
        cwd: targetCwd,
        resumeId: params.sid,
      })
      return { ok: true, state }
    })
  }

  async setWorkspaceRoots(params: {
    sid: string
    roots: Array<{ id: string; path: string }>
  }): Promise<{ ok: boolean; roots?: Array<{ id: string; path: string }>; error?: string }> {
    const client = await this.#ensureClient(this.#cwd, "control")
    const res = await client.interactive("workspace.roots.set", params)
    if (!res.ok) return this.#failResult(res.refusal, "Gagal mengatur workspace roots")
    const result = res.result as { workspaceRoots?: Array<{ id: string; path: string }> }
    return { ok: true, roots: result.workspaceRoots ?? [] }
  }

  async setMode(params: {
    sid: string
    workMode?: DesktopWorkMode
    permissionMode?: DesktopPermissionMode
  }): Promise<{ ok: boolean; live?: DesktopLiveSummary; error?: string }> {
    const client = await this.#ensureClient(this.#cwd, "control")
    const res = await client.interactive("mode.set", params)
    if (!res.ok) return this.#failResult(res.refusal, "Gagal mengubah mode")
    return { ok: true, live: res.result as DesktopLiveSummary }
  }

  async setModel(params: {
    sid: string
    model: string
  }): Promise<{ ok: boolean; live?: DesktopLiveSummary; error?: string }> {
    const client = await this.#ensureClient(this.#cwd, "control")
    const res = await client.interactive("model.set", params)
    if (!res.ok) return this.#failResult(res.refusal, "Gagal mengganti model")
    return { ok: true, live: res.result as DesktopLiveSummary }
  }

  async decideApproval(params: {
    sid: string
    approvalId: string
    decision: "accept" | "deny" | "always"
  }): Promise<{ ok: boolean; error?: string }> {
    const client = await this.#ensureClient(this.#cwd, "control")
    if (params.decision === "always") {
      const res = await client.interactive("approval.allowAlways", {
        sid: params.sid,
        approvalId: params.approvalId,
      })
      if (!res.ok) return this.#failResult(res.refusal, "Gagal memproses persetujuan")
      return { ok: true }
    }
    const res = await client.control(
      "approval.decide",
      { sid: params.sid, approvalId: params.approvalId, decision: params.decision },
      `apr-${params.approvalId}-${params.decision}`,
    )
    if (!res.ok) return this.#failResult(res.refusal, "Gagal memproses persetujuan")
    return { ok: true }
  }

  async answerAsk(params: {
    sid: string
    askId: string
    answer: string | null
  }): Promise<{ ok: boolean; error?: string }> {
    const client = await this.#ensureClient(this.#cwd, "control")
    const res = await client.interactive("ask.answer", params)
    if (!res.ok) return this.#failResult(res.refusal, "Gagal mengirim jawaban")
    return { ok: true }
  }

  /**
   * Rekonsiliasi dialog tertunda. Sumber kebenaran tetap broker daemon: event
   * approval/ask bersifat ephemeral (tidak di-replay), jadi snapshot ulang ini
   * mencegah dialog hantu (masih tampil padahal sudah diputuskan klien lain)
   * dan dialog hilang (event terlewat saat koneksi putus).
   */
  async getPendingRuntime(params: {
    sid: string
  }): Promise<{ approvals: DesktopApprovalDto[]; asks: DesktopAskDto[]; error?: string }> {
    try {
      const client = await this.#ensureClient(this.#cwd, "control")
      const res = await client.interactive("runtime.pending", { sid: params.sid })
      if (!res.ok) {
        return {
          approvals: [],
          asks: [],
          ...this.#failResult(res.refusal, "Gagal membaca dialog tertunda"),
        }
      }
      const data = res.result as
        | { approvals?: DesktopApprovalDto[]; asks?: DesktopAskDto[] }
        | null
        | undefined
      return { approvals: data?.approvals ?? [], asks: data?.asks ?? [] }
    } catch (e) {
      return { approvals: [], asks: [], error: (e as Error)?.message ?? String(e) }
    }
  }

  async rewindTurn(params: {
    sid: string
    action: "undo" | "redo"
    turnOrdinal?: number
  }): Promise<{
    ok: boolean
    state?: DesktopSessionStateDto
    restoredFiles?: string[]
    prompt?: string
    error?: string
  }> {
    return this.#withOpLock(async () => {
      const client = await this.#ensureClient(this.#cwd, "rewind")
      const res = await client.interactive("session.rewind", params, undefined, 30_000)
      if (!res.ok) return this.#failResult(res.refusal, "Gagal melakukan rewind sesi")
      const data = res.result as { branchId?: string; restoredFiles?: string[]; prompt?: string }
      const state = await this.#openWorkspaceAndSessionImpl({
        cwd: this.#cwd,
        ...(data.branchId ? { resumeId: data.branchId } : { sid: params.sid }),
      })
      return {
        ok: true,
        state,
        restoredFiles: data.restoredFiles ?? [],
        ...(typeof data.prompt === "string" ? { prompt: data.prompt } : {}),
      }
    })
  }

  async getWorkspaceMeta(refresh = false): Promise<DesktopWorkspaceMetaDto> {
    // P3: selama peek belum di-mount, meta dijawab lokal (tanpa tasks/skills).
    if (desktopPeekEnabled() && this.#peekActive && !this.#client) {
      if (refresh) clearWorkspaceFilesCache(this.#cwd)
      const local = await loadLocalWorkspaceMeta({ cwd: this.#cwd, langFallback: "id" })
      return local as DesktopWorkspaceMetaDto
    }
    const client = await this.#ensureClient(this.#cwd, "meta")
    const res = await client.interactive("workspace.meta", refresh ? { refresh: true } : {})
    if (!res.ok) throw new Error(res.refusal?.message ?? "gagal membaca metadata workspace")
    return res.result as DesktopWorkspaceMetaDto
  }

  async saveConfig(params: {
    action: "lang" | "provider.save" | "provider.remove" | "provider.clearKey" | "provider.test" | "provider.sync" | "model.reasoning"
    lang?: DesktopLang
    id?: string
    providerId?: string
    model?: string
    effort?: "default" | "low" | "medium" | "high"
    keepExistingKey?: boolean
    provider?: {
      id: string
      baseUrl: string
      apiKey?: string
      models?: string[]
    }
  }): Promise<{
    ok: boolean
    error?: string
    models?: string[]
    updated?: Array<{ id: string; from: number; to: number }>
    failed?: Array<{ id: string; reason: string }>
  }> {
    const client = await this.#ensureClient(this.#cwd, "settings")
    const res = await client.interactive("config.save", params)
    if (!res.ok) return this.#failResult(res.refusal, "Gagal menyimpan pengaturan")
    const extra = res.result && typeof res.result === "object" ? (res.result as Record<string, unknown>) : {}
    return { ok: true, ...extra }
  }

  async stopBackgroundDaemon(): Promise<DesktopDaemonInfo> {
    return this.#withOpLock(async () => this.#stopBackgroundDaemonImpl())
  }

  async #stopBackgroundDaemonImpl(): Promise<DesktopDaemonInfo> {
    const cwd = this.#cwd
    const preDisc = discover(cwd)
    const targetPid = preDisc.lease?.pid
    const targetInc = preDisc.endpoint?.incarnation ?? preDisc.lease?.incarnation

    if (this.#client && !this.#client.closed) {
      try {
        await this.#client.control(
          "daemon.shutdown",
          { reason: "desktop-user" },
          `stop-${Date.now()}`,
          2_500,
        )
      } catch {}
    } else {
      const probe = await probeDaemon(cwd, 400)
      const ep = probe.discovery.endpoint ?? readEndpoint(cwd)
      if (probe.alive && ep) {
        try {
          const cap = issueCapabilityFromEndpoint(ep, { scopes: ["admin"], who: "desktop" })
          const c = await DaemonClient.connect({
            target: { host: ep.host, port: ep.port },
            capability: cap,
            consumer: "desktop",
          })
          try {
            await c.control("daemon.shutdown", { reason: "desktop-user" }, `stop-${Date.now()}`, 2_500)
          } finally {
            c.close()
          }
        } catch {}
      }
    }
    const stoppedEntry = this.#clientPool.get(poolKeyForCwd(cwd))
    if (stoppedEntry) {
      this.#flushAck()
      this.#clearDeltaBuffer()
      this.#clearAckBuffer()
      this.#clearReplayBuffer()
      this.#closePooledEntry(stoppedEntry, "desktop-user")
      this.#activeSid = null
    } else {
      this.disconnect()
    }

    // Tunggu daemon benar-benar mati agar restart tidak pernah bertabrakan dengan proses lama.
    const deadline = Date.now() + 2_500
    let exited = false
    while (Date.now() < deadline) {
      const probe = await probeDaemon(cwd, 200)
      if (!probe.alive && (typeof targetPid !== "number" || !isPidAlive(targetPid))) {
        exited = true
        break
      }
      await sleep(60)
    }

    if (!exited) {
      const forced = await terminateStuckDaemonProcess({
        pid: targetPid ?? null,
        incarnation: targetInc ?? null,
        cwd,
      })
      if (forced.terminated) {
        const forcedDeadline = Date.now() + 1_000
        while (Date.now() < forcedDeadline) {
          const probe = await probeDaemon(cwd, 150)
          const pidAlive = typeof targetPid === "number" && isPidAlive(targetPid)
          if (!probe.alive && !pidAlive) {
            exited = true
            break
          }
          await sleep(50)
        }
      }
    }

    const info = await this.daemonInfo()
    this.#sink.daemonStatus(info)
    if (!exited || info.alive) {
      throw new Error(
        `daemon masih berjalan setelah permintaan stop${typeof targetPid === "number" ? ` (PID ${targetPid})` : ""}; coba lagi atau periksa proses workspace`,
      )
    }
    return info
  }

  async daemonAction(action: "status" | "stop" | "restart"): Promise<{
    ok: boolean
    daemon: DesktopDaemonInfo
    state?: DesktopSessionStateDto
    error?: string
  }> {
    try {
      if (action === "status") {
        return { ok: true, daemon: await this.daemonInfo() }
      }
      if (action === "stop") {
        const daemon = await this.stopBackgroundDaemon()
        return { ok: !daemon.alive, daemon, ...(!daemon.alive ? {} : { error: "Daemon masih berjalan setelah stop." }) }
      }
      return this.#withOpLock(async () => {
        await this.#stopBackgroundDaemonImpl()
        const state = await this.#openWorkspaceAndSessionImpl({ cwd: this.#cwd })
        return { ok: true, daemon: state.daemon, state }
      })
    } catch (e) {
      return {
        ok: false,
        daemon: await this.daemonInfo(),
        error: formatFriendlyError(e, { fallback: "Aksi daemon gagal" }).summary,
      }
    }
  }

  cancelAppUpdatePreparation(): void {
    this.#updatingForRestart = false
    this.#intentionalDisconnect = false
  }

  /**
   * Dipanggil HANYA setelah `Updater.applyUpdate()` gagal. `prepareForAppUpdate`
   * sudah mematikan daemon; tanpa langkah ini UI tetap terputus dan turn yang
   * sedang berjalan hilang tanpa jejak. Snapshot disimpan sebelum disconnect,
   * lalu daemon workspace aktif dihidupkan dan sesi yang sama di-subscribe ulang.
   */
  async recoverAfterAppUpdateFailure(): Promise<void> {
    const recovery = this.#updateRecovery
    this.#updateRecovery = null
    this.#updatingForRestart = false
    this.#intentionalDisconnect = false
    if (!recovery) return

    // Workspace lain yang tadi hidup cukup dihidupkan kembali di latar; UI hanya
    // perlu state workspace aktif. Jangan biarkan satu kegagalan menghalangi yang lain.
    const others = recovery.aliveCwds.filter((cwd) => !sameWorkspacePath(cwd, recovery.cwd))
    await Promise.all(
      others.map(async (cwd) => {
        try {
          await this.#spawnDetachedDaemon(cwd)
        } catch (error) {
          console.warn(`[MiniCode Desktop] Gagal memulihkan daemon ${cwd}:`, error)
        }
      }),
    )

    const reopen = (sid?: string) =>
      this.#withOpLock(() =>
        this.#openWorkspaceAndSessionImpl({
          cwd: recovery.cwd,
          ...(sid ? { sid } : {}),
        }),
      )
    try {
      await reopen(recovery.sid ?? undefined)
    } catch (error) {
      // Sesi lama bisa sudah tidak valid setelah shutdown paksa; coba sesi terbaru
      // di workspace yang sama sebelum menyerah. Error asli update tetap di caller.
      console.warn("[MiniCode Desktop] Gagal membuka sesi lama setelah update gagal:", error)
      if (recovery.sid) {
        try {
          await reopen()
        } catch (fallbackError) {
          console.warn("[MiniCode Desktop] Gagal memulihkan workspace setelah update gagal:", fallbackError)
        }
      }
    }
  }

  /**
   * Hentikan koneksi dan seluruh daemon latar yang berjalan dari direktori aplikasi
   * sebelum `Updater.applyUpdate()` menukar folder `app/` di Windows (`AccessDenied` fix).
   */
  async prepareForAppUpdate(): Promise<void> {
    this.#updatingForRestart = true
    const candidates: string[] = []
    const aliveCwds: string[] = []
    const addCandidate = (raw: string | undefined) => {
      if (!raw?.trim()) return
      let abs: string
      try {
        abs = resolve(raw)
      } catch {
        return
      }
      if (!candidates.some((p) => sameWorkspacePath(p, abs))) candidates.push(abs)
    }
    addCandidate(this.#cwd)
    for (const cwd of this.#touchedCwds) addCandidate(cwd)
    for (const ws of loadRecentDesktopWorkspaces()) addCandidate(ws.cwd)

    // Simpan sebelum disconnect: `#activeSid` dikosongkan oleh disconnect.
    this.#updateRecovery = { cwd: this.#cwd, sid: this.#activeSid, aliveCwds }
    this.disconnect()

    await Promise.all(
      candidates.map(async (ws) => {
        const pre = discover(ws)
        const pid = pre.lease?.pid
        const inc = pre.endpoint?.incarnation ?? pre.lease?.incarnation
        const probe = await probeDaemon(ws, 250).catch(() => ({ alive: false as const, discovery: pre }))
        const ep = probe.alive ? (probe.discovery.endpoint ?? readEndpoint(ws)) : null
        if (probe.alive) aliveCwds.push(ws)
        if (probe.alive && ep) {
          try {
            const cap = issueCapabilityFromEndpoint(ep, { scopes: ["admin"], who: "desktop" })
            const c = await DaemonClient.connect({
              target: { host: ep.host, port: ep.port },
              capability: cap,
              consumer: "desktop",
            })
            try {
              await c.control("daemon.shutdown", { reason: "desktop-app-update" }, `upd-${Date.now()}`, 1_200)
            } finally {
              c.close()
            }
          } catch {}
        }
        const deadline = Date.now() + 1_200
        while (Date.now() < deadline) {
          const p = await probeDaemon(ws, 120).catch(() => ({ alive: false as const }))
          if (!p.alive && (typeof pid !== "number" || !isPidAlive(pid))) return
          await sleep(50)
        }
        if (typeof pid === "number" && isPidAlive(pid)) {
          await terminateStuckDaemonProcess({ pid, incarnation: inc ?? null, cwd: ws }).catch(() => {})
        }
      }),
    )

    // Lapisan pengaman OS Windows: bersihkan proses eksternal tersisa dari folder instalasi `app/`
    // (mis. daemon workspace lama yang tidak ada lagi di recentWorkspaces).
    await stopAppInstallLockProcesses({ waitMs: 1_500 }).catch(() => {})
  }
}
