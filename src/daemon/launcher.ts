// Peluncur daemon bersama lintas proses (dipakai CLI TUI maupun Desktop).
//
// Menjaga tiga invarian:
//   1. Anti double-spawn: lockfile atomik `<cwd>/.minicode/daemon-start.lock`
//      (`O_CREAT | O_EXCL`) sehingga CLI & Desktop yang start bersamaan pada
//      milidetik sama tetap berbagi SATU proses daemon.
//   2. Kompatibilitas versi/kapabilitas: daemon lama yang sedang IDLE boleh
//      di-restart otomatis agar CLI/Desktop tak membentur RPC yang belum ada;
//      daemon yang sedang RUNNING TIDAK pernah dibunuh.
//   3. Batas lapisan murni `src/daemon/`: tanpa impor `cli/` maupun `src/ui/`,
//      dan 0 writer `console.*`/`stdout`/`stderr`.

import { spawn } from "node:child_process"
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs"
import { homedir } from "node:os"
import { basename, delimiter, dirname, join, resolve } from "node:path"
import { issueCapabilityFromEndpoint } from "./capability.ts"
import { DaemonClient, probeDaemon } from "./client.ts"
import {
  type DaemonEndpoint,
  type DaemonStartLock,
  readDaemonCoreVersion,
  readEndpoint,
  tryAcquireDaemonStartLock,
} from "./discovery.ts"
import type { DaemonScope } from "./protocol.ts"

/** Default idle auto-reap untuk daemon yang di-spawn otomatis oleh CLI/Desktop (20 detik). */
export const DEFAULT_AUTO_DAEMON_IDLE_MS = 20_000

/** Batas ukuran `.minicode/daemon.log` sebelum dirotasi ke `daemon.log.prev` saat spawn (2 MiB). */
export const MAX_DAEMON_LOG_BYTES = 2 * 1024 * 1024

/**
 * Rotasi `.minicode/daemon.log` ke `.minicode/daemon.log.prev` bila ukurannya melampaui ambang.
 * Fail-soft: kegagalan I/O (mis. file terkunci proses lain di Windows) tidak menghalangi spawn.
 */
export function rotateDaemonLogIfOversized(
  logPath: string,
  maxBytes: number = MAX_DAEMON_LOG_BYTES,
): boolean {
  try {
    if (!existsSync(logPath)) return false
    const size = statSync(logPath).size
    if (size <= maxBytes) return false
    const prevPath = `${logPath}.prev`
    try {
      rmSync(prevPath, { force: true })
    } catch {}
    renameSync(logPath, prevPath)
    return true
  } catch {
    return false
  }
}

const DEFAULT_SPAWN_WAIT_MS = 15_000

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

export interface ResolvedDaemonSpawnCommand {
  cmd: string
  argsPrefix: string[]
}

const WIN_SHIM_TARGET_RE = /(?:%~dp0%?|%dp0%)[\\/]?([^\s"'|&<>]+\.(?:[cm]?js|ts))/gi

/**
 * Ekstrak target JS/TS langsung dari shim `.cmd`/`.bat` Windows (npm/pnpm/bun)
 * agar daemon dapat di-spawn via `bun`/`node` tanpa membungkus `cmd.exe`
 * (menghindari alokasi jendela `conhost.exe` saat `detached: true`).
 */
export function resolveWindowsGlobalShim(
  shimPath: string,
  opts?: {
    bunBin?: string | null
    nodeBin?: string | null
    readFileFn?: (path: string) => string
    existsFn?: (path: string) => boolean
  },
): ResolvedDaemonSpawnCommand | null {
  if (!/\.(?:cmd|bat)$/i.test(shimPath)) return null
  const existsFn = opts?.existsFn ?? existsSync
  let raw = ""
  try {
    raw = (opts?.readFileFn ?? ((p: string) => readFileSync(p, "utf8")))(shimPath).slice(0, 4096)
  } catch {
    return null
  }
  const shimDir = dirname(shimPath)
  const matches = [...raw.matchAll(WIN_SHIM_TARGET_RE)]
  for (const m of matches) {
    const rel = m[1]?.replace(/[\\/]+/g, "/")
    if (!rel) continue
    const absTarget = resolve(shimDir, rel)
    if (!existsFn(absTarget)) continue
    const wantsBun = /\.(?:ts|mts|cts)$/i.test(absTarget) || /\bbun(?:\.exe)?\b/i.test(raw)
    const bunBin = opts?.bunBin !== undefined ? opts.bunBin : (Bun.which("bun") ?? null)
    const nodeBin = opts?.nodeBin !== undefined ? opts.nodeBin : (Bun.which("node") ?? null)
    const runtime = wantsBun ? (bunBin ?? nodeBin) : (nodeBin ?? bunBin)
    if (!runtime) continue
    return { cmd: runtime, argsPrefix: [absTarget] }
  }
  return null
}

/**
 * Selesaikan perintah binary global (`minicode` / `minicode.cmd`) menjadi
 * target langsung bila memungkinkan sebelum fallback ke `cmd.exe /d /c`.
 */
export function resolveGlobalCliSpawn(
  globalBin: string,
  opts?: {
    platform?: NodeJS.Platform
    bunBin?: string | null
    nodeBin?: string | null
    readFileFn?: (path: string) => string
    existsFn?: (path: string) => boolean
  },
): ResolvedDaemonSpawnCommand {
  const platform = opts?.platform ?? process.platform
  if (platform === "win32" && /\.(?:cmd|bat)$/i.test(globalBin)) {
    const resolvedShim = resolveWindowsGlobalShim(globalBin, opts)
    if (resolvedShim) return resolvedShim
    const comspec = process.env.ComSpec?.trim() || "cmd.exe"
    return { cmd: comspec, argsPrefix: ["/d", "/c", globalBin] }
  }
  return { cmd: globalBin, argsPrefix: [] }
}

/**
 * Resolusi perintah untuk men-spawn `minicode daemon start`:
 * cari `MINICODE_CLI_ENTRY` → `cli/index.ts` repo → bundle `minicode-core/cli/index.ts` →
 * binary global `minicode` di PATH.
 */
export function resolveDaemonSpawnCommand(
  cwd: string,
  opts?: { execPath?: string; moduleDir?: string; cliEntry?: string },
): ResolvedDaemonSpawnCommand {
  void cwd // parameter dipertahankan untuk API; sengaja tidak dipakai memilih executable
  const envEntry = opts?.cliEntry?.trim() || process.env.MINICODE_CLI_ENTRY?.trim()
  const execPath = opts?.execPath ?? process.execPath
  const modDir = opts?.moduleDir ?? import.meta.dir
  const execDir = dirname(execPath)
  const bunName = process.platform === "win32" ? "bun.exe" : "bun"
  const siblingBunCandidates = [
    join(execDir, bunName),
    join(execDir, "..", "bin", bunName),
    join(modDir, "..", "..", "..", "bin", bunName),
  ]
  const siblingBun = siblingBunCandidates.find((p) => existsSync(p)) ?? null
  const isDevBuildPath = (p: string): boolean => /[\\/]build[\\/]dev-[^\\/]+(?:[\\/]|$)/i.test(p)
  const safePath = (process.env.PATH ?? "")
    .split(delimiter)
    .filter((entry) => entry.trim() && !isDevBuildPath(entry))
    .join(delimiter)
  const rawSystemBun = Bun.which("bun", { PATH: safePath, cwd: homedir() }) ?? Bun.which("bun")
  const homeBun = join(homedir(), ".bun", "bin", bunName)
  const systemBun =
    rawSystemBun && !isDevBuildPath(rawSystemBun)
      ? rawSystemBun
      : existsSync(homeBun)
        ? homeBun
        : null
  const isDevBuildExec = isDevBuildPath(execDir) || isDevBuildPath(modDir)
  const fallbackSelfBun = basename(execPath).toLowerCase().includes("bun") ? execPath : null
  const bunBin = isDevBuildExec
    ? (systemBun ?? siblingBun ?? fallbackSelfBun)
    : (siblingBun ?? systemBun ?? fallbackSelfBun)

  if (envEntry && existsSync(envEntry) && bunBin) {
    return { cmd: bunBin, argsPrefix: [envEntry] }
  }

  // Hanya lokasi aplikasi/module tepercaya. Jangan pernah memindai process.cwd()
  // atau cwd workspace: repo tak tepercaya yang berisi `cli/index.ts` bisa
  // dieksekusi otomatis saat daemon di-spawn sebelum fallback global binary.
  const starts = [modDir, execDir]
  if (isDevBuildExec && bunBin) {
    for (const start of starts) {
      let dir = resolve(start)
      for (let i = 0; i < 12; i++) {
        const candidate = join(dir, "cli", "index.ts")
        if (existsSync(candidate) && !isDevBuildPath(candidate)) {
          return { cmd: bunBin, argsPrefix: [candidate] }
        }
        const parent = dirname(dir)
        if (parent === dir) break
        dir = parent
      }
    }
  }
  for (const start of starts) {
    let dir = resolve(start)
    for (let i = 0; i < 12; i++) {
      for (const candidate of [
        join(dir, "cli", "index.ts"),
        join(dir, "minicode-core", "cli", "index.ts"),
        join(dir, "Resources", "app", "minicode-core", "cli", "index.ts"),
      ]) {
        if (existsSync(candidate) && bunBin) {
          return { cmd: bunBin, argsPrefix: [candidate] }
        }
      }
      const parent = dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  }

  const globalBin = Bun.which("minicode")
  if (globalBin) {
    return resolveGlobalCliSpawn(globalBin, { bunBin })
  }

  throw new Error(
    "Tidak menemukan `cli/index.ts` maupun binary `minicode` di PATH untuk menjalankan minicode daemon.",
  )
}

export interface EnsureDaemonOptions {
  cwd?: string
  /** Override perintah spawn (mis. resolusi khusus Desktop atau test). */
  spawnCommand?: ResolvedDaemonSpawnCommand
  /** Batas tunggu sampai daemon menjawab probe TCP (default 15 dtk). */
  waitMs?: number
  /** Idle auto-reap dalam ms (default 15 menit; 0 = tak pernah auto-exit). */
  idleTimeoutMs?: number
  /** Argumen tambahan untuk `daemon start` (mis. `--allow-local-config`). */
  extraDaemonArgs?: readonly string[]
  /** Kapabilitas minimum yang diharapkan dari daemon hidup. */
  requiredCapabilities?: readonly string[]
  /** Versi core klien saat ini (default `readDaemonCoreVersion()`). */
  expectedCoreVersion?: string
  /** Bila true dan daemon lama sedang IDLE (0 turn RUNNING), restart otomatis. */
  restartOutdatedIfIdle?: boolean
  /** Identitas konsumen untuk probe kontrol/restart. */
  consumer?: string
}

export interface EnsureDaemonResult {
  endpoint: DaemonEndpoint
  spawned: boolean
  restarted: boolean
  versionMismatch: boolean
  runningBusy?: boolean
  existingCoreVersion?: string
}

function hasRequiredCapabilities(ep: DaemonEndpoint, required?: readonly string[]): boolean {
  if (!required || required.length === 0) return true
  const caps = new Set(ep.capabilities ?? [])
  return required.every((cap) => caps.has(cap))
}

async function tryShutdownOutdatedIdleDaemon(
  ep: DaemonEndpoint,
  cwd: string,
  consumer: string,
): Promise<"stopped" | "busy" | "failed"> {
  const scopes: DaemonScope[] = ["read:session", "admin"]
  let client: DaemonClient | null = null
  try {
    const cap = issueCapabilityFromEndpoint(ep, { scopes, who: consumer, ttlMs: 30_000 })
    client = await DaemonClient.connect({
      target: { host: ep.host, port: ep.port },
      capability: cap,
      consumer,
      connectTimeoutMs: 1_500,
      helloTimeoutMs: 1_500,
    })
    const listRes = await client.control(
      "session.list",
      {},
      `chk-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      2_000,
    )
    if (listRes.ok && Array.isArray(listRes.result)) {
      const running = (listRes.result as Array<{ runStatus?: unknown }>).some(
        (s) => s?.runStatus === "RUNNING",
      )
      if (running) return "busy"
    }
    const stopRes = await client.control(
      "daemon.shutdown",
      { reason: "core-upgrade" },
      `upg-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      2_500,
    )
    if (!stopRes.ok) return "failed"
  } catch {
    return "failed"
  } finally {
    try {
      client?.close("upgrade-check")
    } catch {}
  }

  const deadline = Date.now() + 3_500
  while (Date.now() < deadline) {
    const probe = await probeDaemon(cwd, 200)
    if (!probe.alive) return "stopped"
    await sleep(60)
  }
  return "failed"
}

/**
 * Pastikan tepat SATU proses `minicode daemon` hidup untuk workspace `cwd`.
 * Aman dipanggil bersamaan dari CLI TUI dan Desktop berkat lockfile atomik.
 */
export async function ensureDaemonRunning(
  opts: EnsureDaemonOptions = {},
): Promise<EnsureDaemonResult> {
  const cwd = resolve(opts.cwd ?? process.cwd())
  const waitMs = Math.max(1_000, opts.waitMs ?? DEFAULT_SPAWN_WAIT_MS)
  const idleTimeoutMs = Math.max(0, opts.idleTimeoutMs ?? DEFAULT_AUTO_DAEMON_IDLE_MS)
  const expectedVer = opts.expectedCoreVersion ?? readDaemonCoreVersion()
  const consumer = opts.consumer ?? `launcher-${process.pid}`

  const checkExisting = async (): Promise<EnsureDaemonResult | "need-restart" | null> => {
    const probe = await probeDaemon(cwd, 400)
    const ep = probe.alive ? (probe.discovery.endpoint ?? readEndpoint(cwd)) : null
    if (!probe.alive || !ep) return null
    const capsOk = hasRequiredCapabilities(ep, opts.requiredCapabilities)
    const verMismatch = Boolean(ep.coreVersion && expectedVer && ep.coreVersion !== expectedVer)
    if (capsOk && !verMismatch) {
      return {
        endpoint: ep,
        spawned: false,
        restarted: false,
        versionMismatch: false,
        ...(ep.coreVersion ? { existingCoreVersion: ep.coreVersion } : {}),
      }
    }
    if (opts.restartOutdatedIfIdle === true) {
      const outcome = await tryShutdownOutdatedIdleDaemon(ep, cwd, consumer)
      if (outcome === "stopped") return "need-restart"
      return {
        endpoint: ep,
        spawned: false,
        restarted: false,
        versionMismatch: true,
        runningBusy: outcome === "busy",
        ...(ep.coreVersion ? { existingCoreVersion: ep.coreVersion } : {}),
      }
    }
    return {
      endpoint: ep,
      spawned: false,
      restarted: false,
      versionMismatch: true,
      ...(ep.coreVersion ? { existingCoreVersion: ep.coreVersion } : {}),
    }
  }

  const fast = await checkExisting()
  let restarted = false
  if (fast && fast !== "need-restart") return fast
  if (fast === "need-restart") restarted = true

  // Akuisisi lock lintas proses; jika proses lain sedang men-spawn daemon, tunggu sampai hidup.
  let lock: DaemonStartLock | null = null
  const deadline = Date.now() + waitMs
  while (Date.now() < deadline) {
    lock = tryAcquireDaemonStartLock(cwd)
    if (lock) break
    const peerReady = await probeDaemon(cwd, 250)
    const peerEp = peerReady.alive ? (peerReady.discovery.endpoint ?? readEndpoint(cwd)) : null
    if (peerReady.alive && peerEp) {
      return {
        endpoint: peerEp,
        spawned: false,
        restarted,
        versionMismatch:
          !hasRequiredCapabilities(peerEp, opts.requiredCapabilities) ||
          Boolean(peerEp.coreVersion && expectedVer && peerEp.coreVersion !== expectedVer),
        ...(peerEp.coreVersion ? { existingCoreVersion: peerEp.coreVersion } : {}),
      }
    }
    await sleep(50)
  }

  if (!lock) {
    throw new Error(`Timeout menunggu lock startup minicode daemon di ${cwd}`)
  }

  try {
    // Double-check setelah memegang lock — peer bisa saja baru saja selesai boot.
    const recheck = await probeDaemon(cwd, 300)
    const recheckEp = recheck.alive ? (recheck.discovery.endpoint ?? readEndpoint(cwd)) : null
    if (recheck.alive && recheckEp) {
      return {
        endpoint: recheckEp,
        spawned: false,
        restarted,
        versionMismatch:
          !hasRequiredCapabilities(recheckEp, opts.requiredCapabilities) ||
          Boolean(recheckEp.coreVersion && expectedVer && recheckEp.coreVersion !== expectedVer),
        ...(recheckEp.coreVersion ? { existingCoreVersion: recheckEp.coreVersion } : {}),
      }
    }

    const { cmd, argsPrefix } = opts.spawnCommand ?? resolveDaemonSpawnCommand(cwd)
    const minicodeDir = join(cwd, ".minicode")
    mkdirSync(minicodeDir, { recursive: true })
    const logPath = join(minicodeDir, "daemon.log")
    rotateDaemonLogIfOversized(logPath)
    const logFd = openSync(logPath, "a")

    const spawnArgs = [
      ...argsPrefix,
      "daemon",
      "start",
      "--cwd",
      cwd,
      // Selalu dikirim eksplisit (termasuk "0" = never auto-exit): tanpa flag,
      // daemon memakai default internal (30 menit) dan tetap mati sendiri —
      // daemon yang di-spawn Desktop harus tetap hidup pasca app ditutup.
      "--idle-timeout-ms",
      String(idleTimeoutMs),
      ...(opts.extraDaemonArgs ?? []),
    ]

    let exitedCode: number | null = null
    let spawnErr: Error | null = null
    try {
      const child = spawn(cmd, spawnArgs, {
        cwd,
        detached: true,
        windowsHide: true,
        stdio: ["ignore", logFd, logFd],
        env: process.env,
      })
      child.once("error", (e) => {
        spawnErr = e
      })
      child.once("exit", (code) => {
        exitedCode = code ?? 1
      })
      child.unref()
    } finally {
      try {
        closeSync(logFd)
      } catch {}
    }

    let attempt = 0
    while (Date.now() < deadline) {
      if (spawnErr) throw spawnErr
      if (exitedCode !== null && exitedCode !== 0) {
        throw new Error(
          `minicode daemon berhenti saat startup (exit ${exitedCode}); lihat ${logPath}`,
        )
      }
      const probe = await probeDaemon(cwd, 250)
      const ep = probe.alive ? (probe.discovery.endpoint ?? readEndpoint(cwd)) : null
      if (probe.alive && ep) {
        return {
          endpoint: ep,
          spawned: true,
          restarted,
          versionMismatch: false,
          ...(ep.coreVersion ? { existingCoreVersion: ep.coreVersion } : {}),
        }
      }
      attempt++
      await sleep(attempt < 8 ? 30 : 75)
    }

    throw new Error(`Timeout menunggu minicode daemon siap di ${cwd}; lihat ${logPath}`)
  } finally {
    lock.release()
  }
}
