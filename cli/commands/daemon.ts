// P2.12 — perintah `minicode daemon …`: composition root untuk host daemon.
//
// Semua penimbunan lintas-lapisan terjadi DI SINI (bukan di src/daemon):
// src/daemon tidak boleh mengimpor cli/, dan sebaliknya. `ControlActions`,
// `FeedRegistry`, dan capability diterbitkan dari sini.
//
// Keluaran mengikuti docs/TERMINAL_CONTRACT.md: perintah human = stdout polos
// (tanpa ANSI/cursor control), diagnostik = stderr. Setiap jalur mengumpulkan
// output ke array lalu menulis SEKALI — bukan satu tulis per baris —
// agar jumlah writer tetap kecil dan terinventaris.

import { resolve as resolvePath } from "node:path"
import { issueCapabilityFromEndpoint } from "../../src/daemon/capability.ts"
import { DaemonClient, probeDaemon } from "../../src/daemon/client.ts"
import type { ControlActions, HostedSessionInfo } from "../../src/daemon/control.ts"
import {
  type DaemonEndpoint,
  discover,
  isPidAlive,
  readEndpoint,
  terminateStuckDaemonProcess,
} from "../../src/daemon/discovery.ts"
import type { SessionFeed } from "../../src/daemon/feed.ts"
import { createStoreFeed } from "../../src/daemon/feed.ts"
import type { DaemonHost } from "../../src/daemon/host.ts"
import { DAEMON_SCOPES, type DaemonScope } from "../../src/daemon/protocol.ts"
import { sanitizeLabel } from "../../src/daemon/sanitize.ts"
import { STEP_LIMIT_CEILING, STEP_LIMIT_CONTINUE_PROMPT } from "../../src/policy/step-escalation.ts"
import { VerifyWorkModeConflictError } from "../../src/policy/work-mode.ts"
import {
  type RuntimeProductionMode,
  resolveRuntimeMode,
} from "../../src/runtime/production-execution.ts"
import {
  getSessionTitle,
  getSessionTitleMeta,
  listRunningSessionsReadOnly,
  loadSessionPermissionMode,
  setSessionTitle,
} from "../../src/session/persistence.ts"
import {
  deriveFallbackSessionTitle,
  sessionTitleSourceIsUpgradable,
} from "../../src/session/title.ts"
import { readActiveSessionAuthoritiesReadOnly, TaskStore } from "../../src/task/store.ts"
import {
  killBackgroundJobsForSessionAsync,
  listBackgroundJobs,
  onBackgroundJobFinished,
} from "../../src/tools/bash.ts"
import { t } from "../../src/ui/i18n/locale.ts"
import {
  allowLocalSubcommand,
  displayWorkMode,
  flagNameOf,
  parseRuntimeNumericFlags,
  resolveWorkModeFlag,
  valueFlags,
} from "../args.ts"
import type { CliSession, CliSessionOptions } from "../setup.ts"
import {
  buildHostedSessionFeed,
  buildHostedSessionInfo,
  createDaemonInteractiveActions,
  liveSessionSummary,
} from "./daemon-interactive.ts"

export async function handleDaemon(
  // P11.3 — router mengirim argv scoped TANPA token subcommand ("daemon"):
  // flag global yang dikenal (sebelum subcommand) + semua token sesudahnya.
  // Irisan lokal `args[0] === "daemon"` lama hanya benar bila daemon token
  // pertama; dengan flag global mendahului, token routing dibaca sebagai
  // nama aksi ("unknown daemon subcommand: daemon", exit 2 palsu). Handler
  // mempercayai argv yang sudah scoped — jangan iris lagi di sini.
  sub: string[],
  getArg: (name: string) => string | undefined,
  HELP: string,
  prepareAgentRuntime?: () => Promise<void>,
): Promise<void> {
  const first = firstPositional(sub)
  // Bantuan cetak `<mulai|...>` (bahasa Indonesia) tapi perintahnya `start`;
  // terima keduanya supaya yang menyalin dari --help tidak kena "unknown".
  const action = first === "mulai" ? "start" : (first ?? "status")
  // `--json` dibaca via includes (tak tergantung posisi): argv scoped selalu
  // memuat flag global + token setelah subcommand. `getArg` (= subGetArg
  // router) membaca --cwd/--port/--prompt/--who/--scopes/--ttl di mana pun.
  const json = sub.includes("--json")
  const cwdRaw = getArg("--cwd")
  const cwd = cwdRaw ? cwdRaw : undefined

  if (action === "help" || sub.includes("--help") || sub.includes("-h")) {
    process.stdout.write(`${DAEMON_HELP}\n`)
    // Nilai dispatch DIABAIKAN cli/index.ts (lihat catatannya: handler subcommand
    // keluar sendiri). Tanpa exit, proses jatuh ke jalur prompt biasa dan
    // "minicode daemon help" justru mencoba menjalankan sesi.
    process.exit(0)
  }

  if (action === "start") {
    // Tumpang-tindihkan inisialisasi factory sub-agen dengan start host daemon
    // agar subcommand ringan tidak terdampak sekaligus mempercepat kesiapan socket start.
    const runtimePrep = prepareAgentRuntime?.()
    await startDaemon(sub, getArg, cwd, json, runtimePrep)
    return
  }

  if (action === "status") {
    await statusDaemon(cwd, json)
    return
  }

  if (action === "stop") {
    await stopDaemon(cwd, json)
    return
  }

  if (action === "issue") {
    await issueCapability(cwd, getArg, json)
    return
  }

  if (action === "sessions") {
    await listSessions(cwd, json)
    return
  }

  process.stderr.write(
    `${t("cli.daemonUnknownSub", { v: sanitizeLabel(action, 40) })}\n${DAEMON_HELP}\n`,
  )
  void HELP
  process.exit(2)
}

const DAEMON_HELP = `minicode daemon <mulai|status|stop|issue|sessions|help>

  start   [--port N] [--cwd D] [--prompt P] [--session S] [--runtime <mode>] [--work-mode <mode>] [--json]
          Jalankan host daemon (blocking). Tanpa --prompt hanya melayani
          konsumen; dengan --prompt sesi di-host di dalam proses daemon.
          --runtime constructed|owned menyalakan runtime ter-supervisi pada
          sesi yang di-host (default: off = jalur legacy).
  status  [--cwd D] [--json]
          Baca endpoint + PROBE koneksi. "alive" hanya bila probe berhasil.
  stop    [--cwd D] [--json]
          Minta daemon berhenti lewat kontrol (admin scope).
  issue   --scopes <a,b> --who <nama> [--ttl <ms>] [--cwd D] [--json]
          Terbitkan capability bercakupan dari berkas endpoint.
  sessions[--cwd D] [--json]
          Daftar sesi yang di-host daemon.`

/**
 * Token positional pertama yang benar-benar subcommand: lewati flag dan
 * NILAINYA (daftar `valueFlags` di cli/args.ts). Tanpa ini,
 * `daemon --cwd D:\x` akan membaca "D:\x" sebagai nama subcommand.
 */
function firstPositional(argv: string[]): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]
    if (!token) continue
    if (token === "--") return argv[i + 1]
    const flag = flagNameOf(token)
    if (flag) {
      if (valueFlags.has(flag) && !token.includes("=")) i++
      continue
    }
    // flag tak dikenal: jangan dianggap subcommand (konsisten dengan hasFlag)
    if (token.startsWith("-")) continue
    return token
  }
  return undefined
}

/**
 * Tulis keluaran SEKALI, lalu (opsional) keluar.
 *
 * `exitCode = null` hanya untuk jalur yang TIDAK boleh berakhir di sini —
 * `start` masih harus melayani konsumen setelah baris "listening" tercetak.
 * Semua subcommand lain selalu keluar, karena `dispatch` di cli/index.ts
 * mengabaikan hasilnya (komentar di sana: handler memanggil process.exit).
 */
function emit(lines: string[], json: string | null, exitCode: number | null = null): void {
  // SATU tulisan per stream — lihat komentar kepala berkas.
  if (json !== null) process.stdout.write(`${json}\n`)
  else if (lines.length > 0) process.stdout.write(`${lines.join("\n")}\n`)
  if (exitCode !== null) process.exit(exitCode)
}

/**
 * Tulis diagnostik manusia ke stderr + payload JSON ke stdout, lalu keluar.
 *
 * `json` adalah payload MENTAH (objek) — encoding terjadi SEKALI di sini;
 * `null` = jalur ini memang tak punya kontrak JSON. Jalur kegagalan `stop` dan
 * `sessions` dulu mewariskan string yang SUDAH `JSON.stringify`, jadi payload
 * ter-encode dua kali: stdout berisi string-JSON terbungkus dan
 * `JSON.parse(stdout)` pada konsumen mesin menghasilkan string, bukan objek.
 * Jangan me-stringify di call site.
 */
function fail(json: unknown, human: string, code = 1): never {
  process.stderr.write(`${human}\n`)
  if (json !== null) process.stdout.write(`${JSON.stringify(json)}\n`)
  process.exit(code)
}

function failUser(json: boolean, reason: string): never {
  fail(json ? { ok: false, code: "USER_ERROR", reason } : null, reason, 2)
}

async function openClient(
  cwd: string | undefined,
  scopes: DaemonScope[],
  who: string,
  json = false,
): Promise<{ client: DaemonClient; ep: DaemonEndpoint }> {
  const ep = readEndpoint(cwd)
  const msg = "daemon: tidak ada endpoint — jalankan `minicode daemon start` dulu"
  if (!ep) fail(json ? { ok: false, reason: "no-endpoint", message: msg } : null, msg, 3)
  const cap = issueCapabilityFromEndpoint(ep, { scopes, who })
  const client = await DaemonClient.connect({
    target: { host: ep.host, port: ep.port },
    capability: cap,
    consumer: who,
  })
  return { client, ep }
}

// ---------------------------------------------------------------------------
// start
// ---------------------------------------------------------------------------

/**
 * P13.3 Stage C — kebijakan scheduler daemon.
 *
 * Hanya jalur eksplisit `--runtime owned` yang menyalakan scheduler. Default
 * legacy (`off`) dan `constructed` TIDAK menyalakannya: keduanya bukan jalur
 * ownership runtime yang menyediakan admission, TaskStore, dan lease yang
 * dibutuhkan kerja durable. Mengecualikan satu pun dari itu berarti scheduler
 * berjalan tanpa bukti yang menjadi syarat kontinuitasnya.
 */
export function schedulerEnabledForDaemon(mode: RuntimeProductionMode): boolean {
  return mode === "owned"
}

export async function startDaemonHostedRuntime(opts: {
  readonly sub: readonly string[]
  readonly getArg: (name: string) => string | undefined
  readonly cwd: string | undefined
  /**
   * [P13.6] Seam uji deterministik: injeksi append presentasi untuk tes
   * forensik live-vs-durable. Produksi TIDAK mengeset ini (default jalur
   * append sesungguhnya).
   */
  readonly presentationAppend?: CliSessionOptions["presentationAppend"]
  /**
   * P2.3: jalankan `--prompt` yang di-host. Default false agar tes komposisi
   * yang tidak ingin turn tetap deterministik; `startDaemon` (produksi)
   * menyalakannya.
   */
  readonly autoRunPrompt?: boolean
  /** Callback opsional saat daemon shutdown otomatis karena idle timeout (untuk `process.exit(0)` di `startDaemon`). */
  readonly onIdleShutdown?: () => void
  /** Fallback idle timeout (ms) bila `--idle-timeout-ms` & `MINICODE_DAEMON_IDLE_MS` tidak diisi (0 = nonaktif). */
  readonly defaultIdleTimeoutMs?: number
}): Promise<DaemonHostedRuntime> {
  const { sub, getArg, cwd } = opts
  const portRaw = getArg("--port")
  const port = portRaw !== undefined && /^\d+$/.test(portRaw) ? Number(portRaw) : 0
  const idleRaw = getArg("--idle-timeout-ms") ?? process.env.MINICODE_DAEMON_IDLE_MS
  const idleTimeoutMs =
    idleRaw !== undefined && /^\d+$/.test(idleRaw.trim())
      ? Number(idleRaw.trim())
      : Math.max(0, opts.defaultIdleTimeoutMs ?? 0)
  const prompt = getArg("--prompt")
  const sessionFlag = getArg("--session") ?? ""
  // [P13.2] Mode runtime memakai FLAG GLOBAL YANG SAMA dengan CLI, default
  // "off" → jalur legacy utuh (tak ada runtime yang dibangun, tak ada jurnal
  // runtime, tak ada perubahan pada cara turn dieksekusi). Daemon yang mau
  // menjalankan runtime ter-supervisi memintanya eksplisit.
  const runtimeMode = resolveRuntimeMode(sub).mode
  // [P13.3 Stage C] Scheduler mengikuti mode runtime, bukan flag terpisah:
  // daemon `owned` memang ingin kerja durable berlanjut; mode lain tetap inert.
  const schedulerEnabled = schedulerEnabledForDaemon(runtimeMode)
  // Daemon mengikuti default DISCUSS serta fallback DISCUSS untuk nilai invalid.
  const workModeResolved = resolveWorkModeFlag(getArg)
  const daemonNums = parseRuntimeNumericFlags(getArg, () => {})

  const { DaemonHost } = await import("../../src/daemon/host.ts")
  const feeds = new Map<string, SessionFeed>()
  const hosted = new Map<string, HostedSessionInfo>()

  // Holder terpisah: aksi dipanggil BELUM tentu saat host sudah ada (bisa
  // lewat kontrol lebih dulu), dan `const` berikutnya akan menolak dibaca
  // sebelum inisialisasi. Dengan holder, "host belum siap" = penolakan jujur.
  let hostRef: DaemonHost | null = null

  // [Phase B] Pool multi-session konkuren: satu proses daemon dapat me-mount
  // hingga MAX_MOUNTED_SESSIONS sesi bersamaan dengan isolasi per-sid.
  const MAX_MOUNTED_SESSIONS = 6
  interface MountedSessionEntry {
    session: CliSession
    closed: boolean
    activeRunCtl: AbortController | null
    activeTurnPromise: Promise<void> | null
    activeTitleCtl: AbortController | null
    periodicTrigger: { stop(): void } | null
    unsubTurnBroadcast: (() => void) | null
    lastUsedAt: number
  }
  const mounted = new Map<string, MountedSessionEntry>()
  let defaultSid: string | null = null
  // Hitung percobaan auto-title per sesi: jangan blacklist permanen bila Turn 1 kena 502/timeout.
  const MAX_AUTO_TITLE_ATTEMPTS = 5
  const titleAttemptCounts = new Map<string, number>()
  const titleCompletedSids = new Set<string>()
  let idleSoftTimer: ReturnType<typeof setTimeout> | null = null
  let idleHardTimer: ReturnType<typeof setTimeout> | null = null
  let unsubBgFinished: (() => void) | null = null

  const getMountedEntry = (sid?: string): MountedSessionEntry | null => {
    if (sid) return mounted.get(sid) ?? null
    if (defaultSid && mounted.has(defaultSid)) return mounted.get(defaultSid)!
    const first = mounted.values().next().value
    return first ?? null
  }

  const isEntryRunning = (entry: MountedSessionEntry): boolean =>
    entry.activeRunCtl !== null ||
    entry.activeTurnPromise !== null ||
    entry.session.runState().status === "RUNNING"

  const clearIdleTimers = (): void => {
    if (idleSoftTimer) {
      clearTimeout(idleSoftTimer)
      idleSoftTimer = null
    }
    if (idleHardTimer) {
      clearTimeout(idleHardTimer)
      idleHardTimer = null
    }
  }

  const isDaemonIdle = (): boolean => {
    const h = hostRef
    if (!h || h.closing) return false
    if (h.server.readyConnectionCount > 0) return false
    for (const entry of mounted.values()) {
      if (isEntryRunning(entry)) return false
      if (
        entry.session.productionScheduler.enabled &&
        entry.session.productionScheduler.isActive()
      ) {
        return false
      }
    }
    const liveBg = listBackgroundJobs().some((j) => !j.done)
    if (liveBg) return false
    return true
  }

  // ── Rilis LSP berbasis kerja (warm idle) ────────────────────────────────
  // Proses daemon dirancang tetap hidup (terutama yang di-spawn Desktop), tetapi
  // bila `workIdleMs` tanpa kerja nyata, language server dilepas — pemakan RAM
  // terbesar setelah proses daemon itu sendiri. AMAN: `getConnection()` spawn
  // ulang server secara otomatis saat ekstensi file berikutnya disentuh. Berbeda
  // dengan watchdog idle-koneksi di atas, pemicunya "ada kerja atau tidak", bukan
  // "ada koneksi atau tidak" — koneksi Desktop tidak memblokir rilis ini. MCP
  // sengaja TIDAK dirilis di sini: wrapper tool-nya tidak bisa reconnect
  // on-demand (melempar "not connected"), jadi rilis MCP harus dipasangkan
  // dengan unmount sesi (perubahan tersendiri).
  const workIdleRaw = getArg("--work-idle-ms") ?? process.env.MINICODE_DAEMON_WORK_IDLE_MS
  const workIdleMs =
    workIdleRaw !== undefined && /^\d+$/.test(workIdleRaw.trim())
      ? Number(workIdleRaw.trim())
      : DEFAULT_WORK_IDLE_RELEASE_MS
  let workReleaseTimer: ReturnType<typeof setTimeout> | null = null

  const hasRealWork = (): boolean => {
    const h = hostRef
    if (!h || h.closing) return false
    for (const entry of mounted.values()) {
      if (isEntryRunning(entry)) return true
      if (
        entry.session.productionScheduler.enabled &&
        entry.session.productionScheduler.isActive()
      ) {
        return true
      }
    }
    if (listBackgroundJobs().some((j) => !j.done)) return true
    if (h.approvals.pendingCount > 0) return true
    if (h.asks.pendingCount > 0) return true
    return false
  }

  const refreshWorkRelease = (): void => {
    if (workReleaseTimer) {
      clearTimeout(workReleaseTimer)
      workReleaseTimer = null
    }
    if (workIdleMs <= 0 || hostRef?.closing) return
    if (hasRealWork()) return
    workReleaseTimer = setTimeout(() => {
      workReleaseTimer = null
      void (async () => {
        // Verifikasi ulang saat fire: kerja bisa mulai setelah timer dipasang
        // (trigger terlewat) — tidak rilis keliru, cukup re-arm.
        if (!hasRealWork()) {
          try {
            const { closeAllLsp } = await import("../../src/lsp/client.ts")
            await closeAllLsp()
          } catch {}
        }
        refreshWorkRelease()
      })()
    }, workIdleMs)
    workReleaseTimer.unref?.()
  }

  const refreshIdleWatchdog = (): void => {
    // Rilis berbasis kerja berjalan mandiri dari timer idle-koneksi: ikut
    // berjalan meski idleTimeoutMs = 0 (daemon Desktop memang stay alive).
    refreshWorkRelease()
    if (idleTimeoutMs <= 0) return
    if (!isDaemonIdle()) {
      clearIdleTimers()
      return
    }
    if (idleHardTimer) return
    // Lepas subproses MCP/LSP lebih awal (1/3 waktu idle, maks 5 mnt) untuk hemat RAM
    // sebelum daemon benar-benar keluar pada `idleTimeoutMs`.
    const softMs = Math.min(5 * 60_000, Math.max(1_000, Math.floor(idleTimeoutMs / 3)))
    if (softMs < idleTimeoutMs) {
      idleSoftTimer = setTimeout(() => {
        idleSoftTimer = null
        if (!isDaemonIdle()) return
        void Promise.all([import("../../src/mcp/client.ts"), import("../../src/lsp/client.ts")])
          .then(([{ closeAll }, { closeAllLsp }]) =>
            Promise.allSettled([closeAll(), closeAllLsp()]),
          )
          .catch(() => {})
      }, softMs)
      idleSoftTimer.unref?.()
    }
    idleHardTimer = setTimeout(() => {
      idleHardTimer = null
      clearIdleTimers()
      if (!isDaemonIdle()) return
      const h = hostRef
      if (!h || h.closing) return
      void h
        .shutdown("idle-timeout")
        .then(() => {
          opts.onIdleShutdown?.()
        })
        .catch(() => {
          opts.onIdleShutdown?.()
        })
    }, idleTimeoutMs)
    idleHardTimer.unref?.()
  }

  unsubBgFinished = onBackgroundJobFinished((id, code, ownerSid) => {
    const targetEntry = ownerSid ? (mounted.get(ownerSid) ?? null) : getMountedEntry()
    if (targetEntry && !targetEntry.closed) {
      const sid = targetEntry.session.sessionId
      try {
        targetEntry.session.session.events.emit({
          type: "provider:extension",
          kind: "session-notice",
          data: {
            sid,
            bgJobFinished: { id, code: code ?? null },
            backgroundJobs: listBackgroundJobs(sid).reduce((n, j) => (j.done ? n : n + 1), 0),
          },
        })
      } catch {}
    }
    refreshIdleWatchdog()
  })

  const closeSingleEntry = async (
    entry: MountedSessionEntry,
    keepSharedSubprocesses: boolean,
  ): Promise<void> => {
    if (entry.closed) return
    entry.closed = true
    const sid = entry.session.sessionId
    mounted.delete(sid)
    if (defaultSid === sid) {
      const nextEntry = mounted.values().next().value
      defaultSid = nextEntry ? nextEntry.session.sessionId : null
    }
    try {
      entry.periodicTrigger?.stop()
    } catch {}
    entry.periodicTrigger = null
    try {
      entry.unsubTurnBroadcast?.()
    } catch {}
    entry.unsubTurnBroadcast = null
    try {
      entry.activeTitleCtl?.abort(new Error("session closed"))
    } catch {}
    entry.activeTitleCtl = null
    try {
      entry.activeRunCtl?.abort(new Error("session closed"))
    } catch {}
    entry.activeRunCtl = null
    if (entry.activeTurnPromise) {
      await Promise.race([
        entry.activeTurnPromise.catch(() => {}),
        new Promise<void>((r) => {
          const t = setTimeout(r, 400)
          t.unref?.()
        }),
      ])
    }
    try {
      hostRef?.approvals.cancelSession(sid)
    } catch {}
    try {
      hostRef?.asks.cancelSession(sid)
    } catch {}
    hosted.delete(sid)
    feeds.set(sid, createStoreFeed(sid, cwd))
    // Lepaskan live listener dari CliSession lama agar tidak bocor atau menahan rebind.
    hostRef?.server.refreshLive(sid)
    await entry.session.close({ keepSharedSubprocesses })
  }

  const closeHostedSession = async (closeOpts?: {
    sid?: string
    keepSharedSubprocesses?: boolean
  }): Promise<void> => {
    if (closeOpts?.sid) {
      const entry = mounted.get(closeOpts.sid)
      if (entry) {
        await closeSingleEntry(entry, closeOpts.keepSharedSubprocesses ?? true)
      }
      refreshIdleWatchdog()
      return
    }
    const keepShared = closeOpts?.keepSharedSubprocesses === true
    if (!keepShared) {
      clearIdleTimers()
      try {
        unsubBgFinished?.()
      } catch {}
      unsubBgFinished = null
    }
    const all = [...mounted.values()]
    await Promise.allSettled(all.map((entry) => closeSingleEntry(entry, true)))
    if (!keepShared) {
      const [
        { closeAll: mcpCloseAll },
        { closeAllLsp: lspCloseAll, setLspProcessSupervisor },
        { installRuntimeStatusProvider },
      ] = await Promise.all([
        import("../../src/mcp/client.ts"),
        import("../../src/lsp/client.ts"),
        import("../../src/runtime/runtime-status-provider.ts"),
      ])
      installRuntimeStatusProvider(null)
      setLspProcessSupervisor(null)
      await Promise.allSettled([mcpCloseAll(), lspCloseAll()])
      try {
        TaskStore.close(cwd ?? process.cwd())
      } catch {}
    }
  }

  /**
   * Siarkan judul baru ke UI: notice per-sesi (delta live) + daftar sesi agar
   * sidebar & Settings ikut berubah tanpa menunggu polling.
   */
  const publishSessionTitle = (session: CliSession, sid: string, title: string): void => {
    try {
      session.session.events.emit({
        type: "provider:extension",
        kind: "session-notice",
        data: { sid, sessionTitle: title },
      })
    } catch {}
    hostRef?.server.broadcastState({ kind: "sessions_changed", activeSid: sid })
  }

  /**
   * Nama sesi sementara yang STABIL setelah auto-title gagal: ditulis sebagai
   * `source: "heuristic"` supaya sidebar berhenti menurunkan ulang teks mentah
   * prompt dan model masih boleh meng-upgradenya di lain waktu.
   */
  const persistHeuristicTitle = (session: CliSession, firstUserPrompt: string): void => {
    const sid = session.sessionId
    const meta = getSessionTitleMeta(sid, cwd)
    if (meta && !sessionTitleSourceIsUpgradable(meta.source)) return
    if (meta?.source === "heuristic") return
    const fallback = deriveFallbackSessionTitle(firstUserPrompt)
    if (!fallback) return
    if (setSessionTitle(sid, fallback, cwd, { source: "heuristic" })) {
      session.setSessionLabel?.(fallback)
      publishSessionTitle(session, sid, fallback)
      try {
        // Diagnostik hanya ke log (bukan TTY): nama final kini stabil di sidebar.
        if (process.stderr.isTTY !== true) {
          process.stderr.write(`[session-title] fallback heuristik: ${fallback}\n`)
        }
      } catch {}
    }
  }

  /** Beri judul otomatis memakai model aktif setelah turn selesai tanpa menghambat input berikutnya. */
  const scheduleSessionAutoTitle = (session: CliSession, turnPrompt: string): void => {
    const sid = session.sessionId
    const entry = mounted.get(sid)
    if (!entry || entry.closed || entry.session !== session || !session.suggestSessionTitle) return
    if (titleCompletedSids.has(sid)) return
    const priorAttempts = titleAttemptCounts.get(sid) ?? 0
    // Judul operator (`user`) atau model yang sudah ada TIDAK PERNAH ditimpa.
    // `heuristic` boleh di-upgrade model; baris lama tanpa sumber (null) dianggap
    // terkurasi agar perilaku DB lama tidak berubah.
    const meta = getSessionTitleMeta(sid, cwd)
    if (meta && !sessionTitleSourceIsUpgradable(meta.source)) {
      titleCompletedSids.add(sid)
      return
    }
    // Backfill saat mount hanya untuk sesi tanpa judul; judul heuristic tidak
    // ditimpa hanya karena sesi dibuka ulang (nama tetap stabil).
    if (!turnPrompt.trim() && meta) return

    const history = session.session.state.history as Array<{ role?: string; content?: unknown }>
    const userPrompts: string[] = []
    for (const msg of history) {
      if (msg.role === "user" && typeof msg.content === "string" && msg.content.trim()) {
        userPrompts.push(msg.content.trim())
      }
    }
    let firstUserPrompt = turnPrompt.trim()
    if (userPrompts.length > 0) firstUserPrompt = userPrompts[0]!
    if (!firstUserPrompt) return
    const recentPrompts = userPrompts.slice(1).slice(-2)

    // Percobaan habis: tulis nama heuristik yang stabil (0 token) alih-alih
    // membiarkan sidebar menampilkan prompt mentah selamanya.
    if (priorAttempts >= MAX_AUTO_TITLE_ATTEMPTS) {
      persistHeuristicTitle(session, firstUserPrompt)
      return
    }

    // Sumber judul = prompt pertama + jawaban assistant PERTAMA yang substantif.
    // Pesan assistant terakhir sering hanya narasi pendek ("Saya cek dulu.") dan
    // menghasilkan judul generik; fallback ke pesan terakhir bila tak ada yang panjang.
    let assistantSummary = ""
    let firstAssistant = ""
    let lastAssistant = ""
    for (const m of history) {
      if (m.role !== "assistant" || typeof m.content !== "string") continue
      const text = m.content.trim()
      if (!text) continue
      lastAssistant = text
      if (!firstAssistant && text.length >= 40) firstAssistant = text
    }
    assistantSummary = firstAssistant || lastAssistant

    titleAttemptCounts.set(sid, priorAttempts + 1)
    try {
      entry.activeTitleCtl?.abort(new Error("superseded"))
    } catch {}
    const titleCtl = new AbortController()
    entry.activeTitleCtl = titleCtl

    void (async () => {
      try {
        const title = await session.suggestSessionTitle?.(
          firstUserPrompt,
          assistantSummary || undefined,
          titleCtl.signal,
          { recentPrompts },
        )
        if (!title || titleCtl.signal.aborted || entry.closed || mounted.get(sid) !== entry) return
        // Re-cek setelah await: rename operator atau judul lain yang selesai lebih
        // dulu tidak boleh tertimpa model; pulihkan label runtime ke judul DB.
        const latestMeta = getSessionTitleMeta(sid, cwd)
        if (latestMeta && !sessionTitleSourceIsUpgradable(latestMeta.source)) {
          session.setSessionLabel?.(latestMeta.title)
          titleCompletedSids.add(sid)
          return
        }
        if (setSessionTitle(sid, title, cwd, { source: "model" })) {
          titleCompletedSids.add(sid)
          // Model langsung menerima namanya sendiri di system prompt turn berikutnya.
          session.setSessionLabel?.(title)
          publishSessionTitle(session, sid, title)
        }
      } catch {
      } finally {
        if (entry.activeTitleCtl === titleCtl) entry.activeTitleCtl = null
      }
    })()
  }

  // P2.3: abort run yang benar-benar berjalan. runId dari state kanonik; call
  // dengan runId lain ditolak agar sinyal tidak salah arah ke sesi/run lain.
  const abortHostedRun = (
    sid: string,
    runId: string | null,
    reason: string,
  ): { ok: true } | { ok: false; code: "RUN_TERMINAL" | "SESSION_MISMATCH"; message: string } => {
    const entry = mounted.get(sid)
    if (!entry || entry.closed)
      return { ok: false, code: "SESSION_MISMATCH", message: "sesi bukan milik daemon ini" }
    const state = entry.session.runState()
    if (!state.runId || state.status !== "RUNNING")
      return { ok: false, code: "RUN_TERMINAL", message: "tidak ada run aktif untuk dihentikan" }
    if (runId !== null && runId !== state.runId)
      return { ok: false, code: "RUN_TERMINAL", message: `run ${runId} bukan run aktif` }
    if (!entry.activeRunCtl || entry.activeRunCtl.signal.aborted)
      return { ok: false, code: "RUN_TERMINAL", message: "run tidak dapat diinterupsi" }
    entry.activeRunCtl.abort(new Error(reason))
    return { ok: true }
  }

  // Aksi kontrol dibangun dari state yang benar-benar diketahui proses ini.
  // Tanpa sesi yang di-host, operasi yang butuh aksi MENOLAK — bukan berpura-
  // pura berhasil (lihat control.ts).
  const actions: ControlActions = {
    listSessions: () => [...hosted.values()],
    sessionStatus: (sid) => hosted.get(sid) ?? null,
    interrupt: (sid, runId) => abortHostedRun(sid, runId, "interrupted by daemon operator"),
    cancel: (sid, runId) => abortHostedRun(sid, runId, "cancelled by daemon operator"),
    shutdown: (reason) => {
      const h = hostRef
      if (!h) return
      void h
        .shutdown(reason)
        .then(() => process.exit(0))
        .catch(() => process.exit(1))
    },
  }

  const allowLocalDefault = allowLocalSubcommand(sub)
  const buildSession = async (buildOpts: {
    sessionId: string
    resumeId?: string
    prompt?: string
    workMode?: "DISCUSS" | "EXECUTE"
    workModeExplicit?: boolean
    permissionMode?: string
    modelOverride?: string
    allowLocalConfig?: boolean
    quietStartup?: boolean
    takeover?: boolean
  }): Promise<CliSession> => {
    const { createCliSession } = await import("../setup.ts")
    const reqPerm = (
      buildOpts.permissionMode ??
      (buildOpts.resumeId ? loadSessionPermissionMode(buildOpts.resumeId, cwd) : undefined)
    )?.toLowerCase()
    const askFlag = reqPerm === undefined ? true : reqPerm === "ask"
    const autoFlag = reqPerm === "auto" || reqPerm === "unrestricted"
    // Ikat sid & runId langsung ke instans sesi ini (bukan global `sessionRef`) agar
    // approval dan ask_user multi-session selalu tertuju ke sesi yang tepat.
    let boundSession: CliSession | null = null
    let boundSid = buildOpts.resumeId || buildOpts.sessionId || ""
    const s = await createCliSession({
      cwd,
      sessionId: buildOpts.sessionId,
      ...(buildOpts.resumeId ? { resumeId: buildOpts.resumeId } : {}),
      ...(buildOpts.modelOverride ? { modelOverride: buildOpts.modelOverride } : {}),
      prompt: buildOpts.prompt ?? "",
      enterRepl: false,
      verbose: false,
      allowAll: false,
      ask: askFlag,
      auto: autoFlag,
      allowConcurrentSession: true,
      ...(buildOpts.quietStartup ? { quietStartup: true, skipResumeWorkspaceCheck: true } : {}),
      // [P13.6] Ask-mode pada sesi hosted: prompt TTY selalu deny di proses
      // daemon non-TTY. Satu-satunya jembatan sah adalah broker persetujuan
      // durable (approvals.ts) & broker `ask_user` (ask.ts).
      permissionAsk: host.approvals.asPermissionAsk({
        sid: () => boundSession?.sessionId ?? boundSid,
        runId: () => boundSession?.runState().runId ?? null,
      }),
      askTextFn: host.asks.asAskTextFn({
        sid: () => boundSession?.sessionId ?? boundSid,
      }),
      allowNonTtyAsk: true,
      allowLocalConfig: buildOpts.allowLocalConfig ?? allowLocalDefault,
      allowlist: false,
      verify: sub.includes("--verify"),
      workMode: buildOpts.workMode ?? workModeResolved.workMode,
      workModeExplicit: buildOpts.workModeExplicit ?? workModeResolved.explicit,
      ...(sub.includes("--autonomous") ? { autonomous: true } : {}),
      ...(buildOpts.takeover || sub.includes("--takeover") ? { takeover: true } : {}),
      ...(daemonNums.timeoutMs !== undefined ? { timeoutMs: daemonNums.timeoutMs } : {}),
      ...(daemonNums.wallTimeoutMs !== undefined
        ? { wallTimeoutMs: daemonNums.wallTimeoutMs }
        : {}),
      ...(daemonNums.maxEpochs !== undefined ? { maxEpochs: daemonNums.maxEpochs } : {}),
      ...(daemonNums.maxCostPerHour !== undefined
        ? { maxCostHour: daemonNums.maxCostPerHour }
        : {}),
      runtimeMode,
      schedulerEnabled,
      ...(opts.presentationAppend ? { presentationAppend: opts.presentationAppend } : {}),
    })
    boundSession = s
    boundSid = s.sessionId
    if (
      reqPerm === "readonly" ||
      reqPerm === "plan" ||
      reqPerm === "auto" ||
      reqPerm === "ask" ||
      reqPerm === "unrestricted" ||
      reqPerm === "allow-all" ||
      reqPerm === "allowlist"
    ) {
      s.permissions?.setMode(reqPerm)
    }
    return s
  }

  const broadcastMountedSessionState = (session: CliSession, includeSessionsList = false): void => {
    const h = hostRef
    if (!h || h.closing) return
    try {
      h.server.broadcastState({
        kind: "session_state",
        sid: session.sessionId,
        live: liveSessionSummary(session, h),
      })
      if (includeSessionsList) {
        h.server.broadcastState({
          kind: "sessions_changed",
          activeSid: session.sessionId,
        })
      }
    } catch {}
  }

  const mountSession = (session: CliSession): void => {
    const sid = session.sessionId
    const entry: MountedSessionEntry = {
      session,
      closed: false,
      activeRunCtl: null,
      activeTurnPromise: null,
      activeTitleCtl: null,
      periodicTrigger: null,
      unsubTurnBroadcast: null,
      lastUsedAt: Date.now(),
    }
    mounted.set(sid, entry)
    defaultSid = sid
    const feed = buildHostedSessionFeed(session, cwd)
    feeds.set(sid, feed)
    hosted.set(sid, buildHostedSessionInfo(session, feed, cwd))
    // Backfill judul AI saat sesi dibuka: sesi lama yang kolom `title`-nya kosong
    // hanya akan dinamai bila user mengirim turn BARU — tanpa backfill ini judul
    // heuristik di sidebar bisa bertahan selamanya. Hanya jalan bila histori sudah
    // punya prompt user; percobaan tetap dibatasi MAX_AUTO_TITLE_ATTEMPTS.
    scheduleSessionAutoTitle(session, "")
    // Siarkan runState terbaru (termasuk runId baru) segera saat turn.started terbit
    // supaya Desktop & CLI TUI selalu memegang runId aktif untuk interrupt/Stop.
    entry.unsubTurnBroadcast = session.onDomainEvent((ev) => {
      if (ev.type === "turn.started" && !entry.closed && mounted.get(sid) === entry) {
        broadcastMountedSessionState(session, true)
      }
    })
    hostRef?.server.refreshLive(sid)
    if (sub.includes("--autonomous") && schedulerEnabled) {
      const trig = session.productionScheduler.getTrigger()
      if (trig) {
        void import("../../src/task/trigger.ts").then(({ createPeriodicTrigger }) => {
          if (entry.closed || mounted.get(sid) !== entry) return
          const pump = createPeriodicTrigger({
            intervalMs: 5_000,
            trigger: trig,
            isRunning: () => !entry.closed && session.productionScheduler.isActive(),
          })
          pump.start()
          entry.periodicTrigger = pump
        })
      }
    }
  }

  const startTurn = (
    session: CliSession,
    runPrompt: string,
    autonomousPrompt: boolean,
  ): boolean => {
    const sid = session.sessionId
    const entry = mounted.get(sid)
    if (!entry || entry.closed) return false
    if (
      entry.activeRunCtl !== null ||
      entry.activeTurnPromise !== null ||
      session.runState().status === "RUNNING"
    ) {
      return false
    }
    entry.lastUsedAt = Date.now()
    clearIdleTimers()
    // Kerja baru mulai: batalkan hitung mundur rilis LSP seketika.
    refreshWorkRelease()
    const ctl = new AbortController()
    entry.activeRunCtl = ctl
    const turnTask = (async () => {
      let turnErr: unknown = null
      try {
        if (!autonomousPrompt) {
          // Tugas panjang (termasuk sesi Desktop): saat turn mentok langkah,
          // sesi menaikkan batas satu tangga; kita lanjut otomatis alih-alih
          // menggantung menunggu user mengetik "lanjut". Berhenti saat tidak
          // ada kenaikan nyata (batas error <= batas sebelumnya) atau plafon
          // tercapai, lalu error diteruskan apa adanya.
          const isStepLimit = (e: unknown): boolean =>
            (e as { kind?: string } | undefined)?.kind === "max_steps_exceeded" ||
            /max.?steps/i.test(String((e as { message?: string } | undefined)?.message ?? ""))
          let promptForTurn = runPrompt
          let prevLimit = 0
          for (;;) {
            if (ctl.signal.aborted) return
            let err: unknown = null
            try {
              await session.runPromptWithVerify(promptForTurn, ctl.signal)
            } catch (e) {
              err = e
            }
            if (ctl.signal.aborted) {
              if (err !== null) throw err
              return
            }
            if (err === null) return
            if (!isStepLimit(err)) throw err
            const details = (err as { details?: { maxSteps?: unknown } } | null)?.details
            const limit = typeof details?.maxSteps === "number" ? details.maxSteps : null
            if (limit === null || limit <= prevLimit || limit >= STEP_LIMIT_CEILING) {
              throw err
            }
            prevLimit = limit
            promptForTurn = STEP_LIMIT_CONTINUE_PROMPT
          }
        }
        const { createAutonomousLoopController } = await import(
          "../../src/policy/autonomous-loop.ts"
        )
        const loopCtl = createAutonomousLoopController({
          workMode: session.workMode,
          maxEpochs: session.maxEpochs,
          maxCostUsd: session.budget,
          maxCostPerHourUsd: session.maxCostHour,
        })
        const isStepLimit = (e: unknown): boolean =>
          (e as { kind?: string } | undefined)?.kind === "max_steps_exceeded" ||
          /max.?steps/i.test(String((e as { message?: string } | undefined)?.message ?? ""))
        let prevCost = session.usage.getSession(session.modelRef.current).cost ?? 0
        for (let i = 0; ; i++) {
          if (ctl.signal.aborted) break
          let stepPrompt = runPrompt
          if (i > 0) {
            const gate = loopCtl.canStartNextEpoch(Date.now(), ctl.signal)
            if (!gate.allow) break
            stepPrompt = loopCtl.formatEpochPrompt(
              runPrompt,
              "Previous turn hit --max-steps; continue cleanly from preserved state.",
            )
          }
          let err: unknown = null
          try {
            await session.runPromptWithVerify(stepPrompt, ctl.signal)
          } catch (e) {
            err = e
          }
          const curCost = session.usage.getSession(session.modelRef.current).cost ?? 0
          const costDelta = Math.max(0, curCost - prevCost)
          prevCost = curCost
          const rec = loopCtl.recordEpoch({
            // Step limit bukan progres (lihat autonomous-loop).
            progressed: err === null,
            costUsd: costDelta,
            completed: err === null,
          })
          if (err === null) break
          if (!isStepLimit(err)) throw err
          if (rec.stopped) break
        }
      } catch (e) {
        turnErr = e
        throw e
      } finally {
        // Jangan tulis persist/judul dari promise turn lama bila sesi sudah ditutup/di-rebuild.
        const stillActiveEntry = !entry.closed && mounted.get(sid) === entry
        try {
          if (turnErr === null && stillActiveEntry) {
            await session.persistCurrent(session.usage.get(session.modelRef.current))
            if (!ctl.signal.aborted && !entry.closed && mounted.get(sid) === entry) {
              scheduleSessionAutoTitle(session, runPrompt)
            }
          }
        } catch {}
        session.usage.reset()
      }
    })()
      .catch((e) => {
        if (!ctl.signal.aborted) {
          process.stderr.write(`${t("cli.daemonRunFailed", { msg: (e as Error).message })}\n`)
        }
      })
      .finally(() => {
        if (entry.activeRunCtl === ctl) entry.activeRunCtl = null
        if (entry.activeTurnPromise === turnTask) entry.activeTurnPromise = null
        if (!entry.closed && mounted.get(sid) === entry) {
          broadcastMountedSessionState(session, true)
        }
        refreshIdleWatchdog()
      })
    entry.activeTurnPromise = turnTask
    return true
  }

  /**
   * Eskalasi paksa-henti untuk run daemon yang macet setelah interrupt normal:
   * abort signal + batalkan approval/ask terbuka + matikan job bash sesi target +
   * bila masih menggantung, tutup & muat ulang HANYA sesi target agar sesi lain tak terganggu.
   */
  const forceStopHostedRun = async (
    sid: string,
  ): Promise<{ forced: boolean; recovered: boolean }> => {
    const entry = mounted.get(sid)
    if (!entry || entry.closed) return { forced: false, recovered: false }
    const s = entry.session
    const hadRunning = entry.activeRunCtl !== null || s.runState().status === "RUNNING"
    try {
      if (entry.activeRunCtl && !entry.activeRunCtl.signal.aborted) {
        entry.activeRunCtl.abort(new Error("force-stopped by daemon operator"))
      }
    } catch {}
    try {
      hostRef?.approvals.cancelSession(sid)
    } catch {}
    try {
      hostRef?.asks.cancelSession(sid)
    } catch {}
    try {
      await killBackgroundJobsForSessionAsync(sid)
    } catch {}
    if (entry.activeTurnPromise) {
      await Promise.race([
        entry.activeTurnPromise.catch(() => {}),
        new Promise<void>((r) => {
          const timer = setTimeout(r, 600)
          timer.unref?.()
        }),
      ])
    }
    const stillStuck =
      mounted.get(sid) === entry &&
      (entry.activeRunCtl !== null || s.runState().status === "RUNNING")
    if (stillStuck) {
      const prevWorkMode = s.workMode
      const prevPerm = s.permissions?.getMode() ?? s.permissionMode
      const prevModel = s.modelRef.current
      entry.activeRunCtl = null
      entry.activeTurnPromise = null
      await closeHostedSession({ sid, keepSharedSubprocesses: true })
      const rebuilt = await buildSession({
        sessionId: sid,
        resumeId: sid,
        workMode: prevWorkMode,
        workModeExplicit: true,
        permissionMode: prevPerm,
        ...(prevModel ? { modelOverride: prevModel } : {}),
        quietStartup: true,
        takeover: true,
      })
      mountSession(rebuilt)
      broadcastMountedSessionState(rebuilt, true)
      return { forced: true, recovered: true }
    }
    return { forced: hadRunning, recovered: false }
  }

  const interactive = createDaemonInteractiveActions({
    cwd,
    allowLocalConfig: allowLocalDefault,
    runtimeMode,
    schedulerEnabled,
    defaultWorkMode: workModeResolved.workMode,
    workModeExplicit: workModeResolved.explicit,
    verify: sub.includes("--verify"),
    autonomous: sub.includes("--autonomous"),
    takeover: sub.includes("--takeover"),
    ...(daemonNums.timeoutMs !== undefined ? { timeoutMs: daemonNums.timeoutMs } : {}),
    ...(daemonNums.wallTimeoutMs !== undefined ? { wallTimeoutMs: daemonNums.wallTimeoutMs } : {}),
    ...(daemonNums.maxEpochs !== undefined ? { maxEpochs: daemonNums.maxEpochs } : {}),
    ...(daemonNums.maxCostPerHour !== undefined ? { maxCostHour: daemonNums.maxCostPerHour } : {}),
    feeds,
    hosted,
    getHost: () => hostRef,
    getSession: (sid) => getMountedEntry(sid)?.session ?? null,
    getAllSessions: () => [...mounted.values()].filter((e) => !e.closed).map((e) => e.session),
    touchSession: (sid) => {
      const entry = mounted.get(sid)
      if (entry && !entry.closed) {
        entry.lastUsedAt = Date.now()
        defaultSid = sid
      }
    },
    evictIdleSession: async (excludeSid) => {
      let victim: MountedSessionEntry | null = null
      for (const entry of mounted.values()) {
        if (entry.closed || entry.session.sessionId === excludeSid) continue
        if (isEntryRunning(entry)) continue
        if (!victim || entry.lastUsedAt < victim.lastUsedAt) victim = entry
      }
      if (!victim) return false
      await closeSingleEntry(victim, true)
      return true
    },
    maxMountedSessions: MAX_MOUNTED_SESSIONS,
    isRunning: (sid) => {
      const entry = getMountedEntry(sid)
      return entry ? entry.activeRunCtl !== null : false
    },
    waitIfSettling: async (sid) => {
      // Hanya tunggu bila runState sudah keluar dari RUNNING (turn tuntas dan tinggal checkpoint/persist).
      const entry = getMountedEntry(sid)
      if (
        entry &&
        entry.activeRunCtl !== null &&
        entry.session.runState().status !== "RUNNING" &&
        entry.activeTurnPromise
      ) {
        await Promise.race([
          entry.activeTurnPromise.catch(() => {}),
          new Promise<void>((r) => setTimeout(r, 3_000)),
        ])
      }
    },
    buildSession: (bOpts) => {
      const storedPerm = bOpts.resumeId ? loadSessionPermissionMode(bOpts.resumeId, cwd) : undefined
      // Nilai eksplisit dari request tetap dihormati; fallback DB hanya untuk
      // mode yang tidak menaikkan otoritas saat resume tanpa flag.
      const safeStoredPerm =
        storedPerm === "auto" ||
        storedPerm === "ask" ||
        storedPerm === "readonly" ||
        storedPerm === "plan"
          ? storedPerm
          : undefined
      const restoredPerm = bOpts.permissionMode ?? safeStoredPerm
      return buildSession({
        ...bOpts,
        permissionMode: restoredPerm ?? "ask",
        quietStartup: true,
      })
    },
    mountSession,
    closeSession: closeHostedSession,
    startTurn,
    forceStopRun: forceStopHostedRun,
  })

  const host: DaemonHost = await DaemonHost.start({
    ...(cwd !== undefined ? { cwd } : {}),
    port,
    feeds: {
      get: (sid) => feeds.get(sid) ?? createStoreFeed(sid, cwd),
      known: () => [...feeds.keys()],
    },
    actions,
    interactive,
    // [P13.2] Sesi yang di-host ditutup saat daemon berhenti: lifecycle-nya
    // (jurnal runtime + anak proses yang disupervisi) SELESAI sebelum daemon
    // menutup dirinya. Tanpa ini, proses anak bisa tertinggal (yatim).
    closeHostedSession: async () => {
      await closeHostedSession()
    },
    onConnectionChange: () => {
      refreshIdleWatchdog()
    },
    workspace: resolvePath(cwd ?? process.cwd()),
  })
  hostRef = host
  refreshIdleWatchdog()

  let ctx: CliSession | null = null
  if (prompt !== undefined && prompt.trim().length > 0) {
    try {
      ctx = await buildSession({
        sessionId: sessionFlag,
        prompt,
        workMode: workModeResolved.workMode,
        workModeExplicit: workModeResolved.explicit,
      })
    } catch (e) {
      // [P13.2] Sesi gagal dibangun → daemon TIDAK boleh meninggalkan socket
      // listening di belakang: host hidup tanpa sesi = daemon zombie yang tak
      // bisa dilayani dan tak berguna. Host ditutup lebih dulu, lalu kegagalan
      // ASLI diteruskan (bukan ditelan).
      try {
        const [{ installRuntimeStatusProvider }, { setLspProcessSupervisor }] = await Promise.all([
          import("../../src/runtime/runtime-status-provider.ts"),
          import("../../src/lsp/client.ts"),
        ])
        installRuntimeStatusProvider(null)
        setLspProcessSupervisor(null)
        await host.shutdown("session-setup-failed")
      } catch {
        // Kegagalan shutdown host tak menutupi kegagalan sesi yang sebenarnya.
      }
      throw e
    }
    mountSession(ctx)
    if (opts.autoRunPrompt === true && prompt !== undefined && prompt.trim().length > 0) {
      startTurn(ctx, prompt, sub.includes("--autonomous"))
    }
  } else if (sub.includes("--verify") && workModeResolved.workMode !== "EXECUTE") {
    // P0.2 (Q4): fail-closed sekalipun daemon start dipanggil dengan --verify
    // tanpa --prompt pada mode non-EXECUTE.
    try {
      await host.shutdown("verify-work-mode-conflict")
    } catch {
      /* abaikan error shutdown */
    }
    throw new VerifyWorkModeConflictError(workModeResolved.workMode)
  }

  return {
    host,
    session: ctx,
    closeHostedSession,
    workMode: displayWorkMode(ctx?.workMode ?? workModeResolved.workMode),
    ...(workModeResolved.warning ? { workModeWarning: workModeResolved.warning } : {}),
  }
}

/**
 * [P13.2] Hasil start daemon: host + sesi yang di-host.
 *
 * Dipisah dari `startDaemon` supaya lifecycle-nya bisa diuji tanpa menjalankan
 * perintah yang "tak pernah selesai" (loop serve). Fungsi ini TIDAK menulis ke
 * stdout/stderr — semua keluaran tetap milik `startDaemon` (writer inventory).
 */
export interface DaemonHostedRuntime {
  readonly host: DaemonHost
  /** Sesi yang di-host (null bila daemon dijalankan tanpa `--prompt`). */
  readonly session: CliSession | null
  /** Tutup sesi yang di-host (idempoten). Dipakai daemon saat shutdown. */
  readonly closeHostedSession: () => Promise<void>
  /** P0.2 (Q5): WorkMode efektif daemon / sesi yang di-host. */
  readonly workMode: "DISCUSS" | "BUILD"
  /** P0.2 (Q5): Peringatan bila nilai `--work-mode` / env tidak valid. */
  readonly workModeWarning?: string
}

/** Default idle auto-reap untuk `minicode daemon start` manual tanpa flag (30 menit; `--idle-timeout-ms 0` menonaktifkan). */
export const DEFAULT_MANUAL_DAEMON_IDLE_MS = 30 * 60_000

/**
 * Default rilis berbasis kerja (2 menit): daemon tetap hidup, tetapi language
 * server dilepas bila tidak ada turn/background job/scheduler/approval berjalan.
 * `--work-idle-ms 0` atau env `MINICODE_DAEMON_WORK_IDLE_MS=0` menonaktifkan.
 */
export const DEFAULT_WORK_IDLE_RELEASE_MS = 2 * 60_000

async function startDaemon(
  sub: string[],
  getArg: (name: string) => string | undefined,
  cwd: string | undefined,
  json: boolean,
  runtimePrep?: Promise<void>,
): Promise<void> {
  const portRaw = getArg("--port")
  if (portRaw !== undefined && (!/^\d+$/.test(portRaw) || Number(portRaw) > 65535)) {
    failUser(json, `daemon start: --port harus bilangan bulat 0..65535, diterima "${portRaw}"`)
  }
  let started: DaemonHostedRuntime
  try {
    ;[started] = await Promise.all([
      startDaemonHostedRuntime({
        sub,
        getArg,
        cwd,
        autoRunPrompt: true,
        defaultIdleTimeoutMs: DEFAULT_MANUAL_DAEMON_IDLE_MS,
        onIdleShutdown: () => process.exit(0),
      }),
      runtimePrep ?? Promise.resolve(),
    ])
  } catch (e) {
    if (e instanceof VerifyWorkModeConflictError) failUser(json, e.message)
    throw e
  }
  const { host, session, workMode, workModeWarning } = started

  const lines = [
    `daemon: listening on ${host.port} (incarnation ${host.incarnation})`,
    `endpoint: ${host.endpointPath ?? "?"}`,
    // Jangan pernah menulis token capability admin plaintext ke `.minicode/daemon.log`
    // saat stdout bukan TTY (proses detached). Operator interaktif dapat tetap melihatnya
    // di TTY atau menerbitkan token via `minicode daemon issue`.
    ...(process.stdout.isTTY === true
      ? [`capability: ${host.issueCapability({ scopes: [...DAEMON_SCOPES], who: "operator" })}`]
      : []),
  ]
  const payload = {
    ok: true,
    port: host.port,
    incarnation: host.incarnation,
    endpoint: host.endpointPath,
    hostedSessions: session ? [session.sessionId] : [],
    workMode,
    ...(workModeWarning ? { warning: workModeWarning } : {}),
  }
  emit(lines, json ? JSON.stringify(payload) : null)

  const onSignal = () => {
    void host
      .shutdown("signal")
      .then(() => process.exit(0))
      // Kegagalan shutdown (mis. sesi yang di-host tak bisa ditutup) TIDAK boleh
      // hilang: proses keluar dengan kode gagal, bukan "beres".
      .catch(() => process.exit(1))
  }
  process.on("SIGINT", onSignal)
  process.on("SIGTERM", onSignal)

  // Biarkan proses hidup melayani konsumen; server listen menahan event loop.
  await new Promise<void>(() => {
    /* sengaja tak pernah selesai sampai signal/control shutdown */
  })
}

// ---------------------------------------------------------------------------
// status / stop / issue / sessions
// ---------------------------------------------------------------------------

async function statusDaemon(cwd: string | undefined, json: boolean): Promise<void> {
  const probe = await probeDaemon(cwd)
  const payload = {
    alive: probe.alive,
    reason: probe.reason,
    status: probe.discovery.status,
    incarnation: probe.discovery.endpoint?.incarnation ?? null,
    port: probe.discovery.endpoint?.port ?? null,
    leaseAgeMs: probe.discovery.lease ? Date.now() - probe.discovery.lease.updatedAt : null,
  }
  const lines = probe.alive
    ? [
        `daemon: alive on ${probe.target?.host}:${probe.target?.port}`,
        `incarnation: ${payload.incarnation ?? "?"}`,
        `lease age: ${payload.leaseAgeMs ?? "?"}ms`,
      ]
    : [`daemon: not alive (${probe.reason})`, `discovery: ${probe.discovery.status}`]
  emit(lines, json ? JSON.stringify(payload) : null, probe.alive ? 0 : 3)
}

async function stopDaemon(cwd: string | undefined, json: boolean): Promise<void> {
  const probe = await probeDaemon(cwd)
  const targetPid = probe.discovery.lease?.pid
  const targetInc = probe.discovery.endpoint?.incarnation ?? probe.discovery.lease?.incarnation
  if (!probe.alive) {
    // Bila port tak merespon tetapi PID daemon dari lease masih nyangkut, hentikan paksa aman + bersihkan discovery.
    if (typeof targetPid === "number" && targetPid > 0 && isPidAlive(targetPid)) {
      const forced = await terminateStuckDaemonProcess({
        pid: targetPid,
        incarnation: targetInc ?? null,
        cwd,
      })
      if (forced.terminated) {
        emit(
          ["daemon: proses macet dihentikan paksa"],
          json ? JSON.stringify({ ok: true, refusal: null, forced: true }) : null,
          0,
        )
        return
      }
    }
    // Objek mentah, bukan string: `fail()` yang meng-encode (lihat kontraknya).
    fail(json ? { ok: false, reason: probe.reason } : null, `daemon: ${probe.reason}`, 3)
  }

  let res: { ok: boolean; refusal?: { code?: string; message?: string } | null } | null = null
  try {
    const { client } = await openClient(cwd, ["admin"], "operator", json)
    try {
      res = await client.control("daemon.shutdown", { reason: "cli" }, `stop-${Date.now()}`)
    } finally {
      client.close()
    }
  } catch (e) {
    // Koneksi/hello/control timeout saat daemon hang: eskalasi ke terminasi terverifikasi.
    const forced = await terminateStuckDaemonProcess({
      pid: targetPid ?? null,
      incarnation: targetInc ?? null,
      cwd,
    })
    if (forced.terminated) {
      emit(
        ["daemon: proses tidak merespon, dihentikan paksa"],
        json ? JSON.stringify({ ok: true, refusal: null, forced: true }) : null,
        0,
      )
      return
    }
    const msg = `daemon: gagal menghubungi — ${String((e as Error).message ?? e)}`
    fail(json ? { ok: false, error: msg } : null, msg, 1)
  }

  // Tunggu daemon benar-benar selesai keluar (maks 2.5 dtk), baru eskalasi bila tetap hidup.
  if (res.ok) {
    const deadline = Date.now() + 2_500
    while (Date.now() < deadline) {
      const p = await probeDaemon(cwd, 200)
      if (!p.alive && (typeof targetPid !== "number" || !isPidAlive(targetPid))) {
        emit(["daemon: dihentikan"], json ? JSON.stringify({ ok: true, refusal: null }) : null, 0)
        return
      }
      await Bun.sleep(60)
    }
    const forced = await terminateStuckDaemonProcess({
      pid: targetPid ?? null,
      incarnation: targetInc ?? null,
      cwd,
    })
    if (forced.terminated) {
      emit(
        ["daemon: timeout graceful, dihentikan paksa"],
        json ? JSON.stringify({ ok: true, refusal: null, forced: true }) : null,
        0,
      )
      return
    }
  }

  emit(
    res.ok ? ["daemon: shutdown diminta"] : [`daemon: ditolak ${res.refusal?.code ?? ""}`],
    json ? JSON.stringify({ ok: res.ok, refusal: res.refusal ?? null }) : null,
    res.ok ? 0 : 1,
  )
}

async function issueCapability(
  cwd: string | undefined,
  getArg: (name: string) => string | undefined,
  json: boolean,
): Promise<void> {
  const who = getArg("--who") ?? "consumer"
  const raw = getArg("--scopes") ?? ""
  const ttlRaw = getArg("--ttl")
  const scopes = raw
    .split(",")
    .map((s) => s.trim())
    .filter((s): s is DaemonScope => (DAEMON_SCOPES as readonly string[]).includes(s))
  if (scopes.length === 0) {
    failUser(
      json,
      `daemon issue: --scopes wajib berisi salah satu dari: ${DAEMON_SCOPES.join(", ")}`,
    )
  }
  const MAX_CAP_TTL_MS = 86_400_000
  if (
    ttlRaw !== undefined &&
    (!/^\d+$/.test(ttlRaw) || Number(ttlRaw) <= 0 || Number(ttlRaw) > MAX_CAP_TTL_MS)
  ) {
    failUser(
      json,
      `daemon issue: --ttl harus bilangan bulat positif 1..${MAX_CAP_TTL_MS} (milidetik, maks 24 jam), diterima "${ttlRaw}"`,
    )
  }
  const ep = readEndpoint(cwd)
  if (!ep)
    fail(
      json
        ? { ok: false, reason: "no-endpoint", message: "daemon issue: tidak ada endpoint" }
        : null,
      "daemon issue: tidak ada endpoint",
      3,
    )
  const ttl = ttlRaw !== undefined ? Number(ttlRaw) : undefined
  const token = issueCapabilityFromEndpoint(ep, {
    scopes,
    who,
    ...(ttl !== undefined ? { ttlMs: ttl } : {}),
  })
  emit([token], json ? JSON.stringify({ ok: true, capability: token, scopes, who }) : null, 0)
}

async function listSessions(cwd: string | undefined, json: boolean): Promise<void> {
  try {
    const { client } = await openClient(cwd, ["read:session"], "operator", json)
    const res = await client.control("session.list", {}, `list-${Date.now()}`)
    client.close()
    if (!res.ok)
      // Objek mentah — `fail()` meng-encode sekali (D-1).
      fail(
        json ? { ok: false, refusal: res.refusal } : null,
        `daemon: ${res.refusal?.code} ${res.refusal?.message}`,
        1,
      )
    const rows = Array.isArray(res.result) ? (res.result as HostedSessionInfo[]) : []
    const hostedIds = new Set(rows.map((r) => r.sid))
    const disc = discover(cwd)
    const daemonPid = disc.lease?.pid ?? null
    const runningMap = listRunningSessionsReadOnly(cwd)
    const externalSessions = readActiveSessionAuthoritiesReadOnly(cwd)
      .filter((a) => !hostedIds.has(a.sessionId) && isPidAlive(a.ownerPid))
      .map((a) => {
        const run = runningMap.get(a.sessionId)
        const title = getSessionTitle(a.sessionId, cwd)
        return {
          sid: a.sessionId,
          source: daemonPid !== null && a.ownerPid === daemonPid ? "daemon" : "cli",
          pid: a.ownerPid,
          running: Boolean(run),
          runId: run?.runId ?? null,
          ...(title ? { title } : {}),
        }
      })
    const lines: string[] = []
    if (rows.length === 0 && externalSessions.length === 0) {
      lines.push("(tidak ada sesi yang di-host)")
    } else {
      for (const r of rows) {
        const title = getSessionTitle(r.sid, cwd)
        const titlePart = title ? ` "${sanitizeLabel(title, 48)}"` : ""
        const modePart = r.workMode ? ` mode=${r.workMode}` : ""
        lines.push(
          `${r.sid}${titlePart} [daemon] head=${r.presentationHead} run=${r.runStatus ?? "-"}${modePart}`,
        )
      }
      for (const ext of externalSessions) {
        const titlePart = ext.title ? ` "${sanitizeLabel(ext.title, 48)}"` : ""
        lines.push(
          `${ext.sid}${titlePart} [${ext.source} pid=${ext.pid}] run=${ext.running ? "RUNNING" : "IDLE"}`,
        )
      }
    }
    emit(
      lines,
      json
        ? JSON.stringify({
            ok: true,
            sessions: rows,
            ...(externalSessions.length > 0 ? { externalSessions } : {}),
          })
        : null,
      0,
    )
  } catch (e) {
    const msg = `daemon: gagal menghubungi — ${String((e as Error).message ?? e)}`
    fail(json ? { ok: false, error: msg } : null, msg, 1)
  }
}
