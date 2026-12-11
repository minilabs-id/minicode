// Pengaman pre-swap auto-update Electrobun di Windows:
//   - Menemukan root instalasi `<channel>/app` saat Desktop berjalan dari build terpasang.
//   - Menghentikan proses anak/daemon yang binary-nya berada di dalam `app/` via Win32 FFI
//     sebelum `Updater.applyUpdate()` menukar folder `app/`.
//   - Menyaring hanya proses daemon MiniCode (command line), bukan semua proses di folder app.
//   - Mencoba `taskkill` tanpa `/F` lebih dulu agar daemon sempat flush state sebelum force kill.
//   - Membaca hasil transaksi update Electrobun terakhir bila tahap `swapping` pernah gagal.

import { existsSync, readFileSync } from "node:fs"
import { win32 as winPath } from "node:path"

export interface WindowsAppLockProcess {
  pid: number
  imagePath: string
  commandLine?: string
}

export interface ElectrobunUpdateFailureInfo {
  transactionId: string
  version?: string
  phase?: string
  message?: string
}

/** Normalisasi path Windows untuk perbandingan prefiks direktori secara case-insensitive. */
export function isPathInsideWindowsDir(targetPath: string, rootDir: string): boolean {
  const cleanTarget = winPath.resolve(targetPath).replace(/[\\/]+$/, "").toLowerCase()
  const cleanRoot = winPath.resolve(rootDir).replace(/[\\/]+$/, "").toLowerCase()
  if (!cleanTarget || !cleanRoot) return false
  return cleanTarget === cleanRoot || cleanTarget.startsWith(`${cleanRoot}\\`)
}

/**
 * Kembalikan direktori root `app` instalasi Electrobun (mis. `...\stable\app`)
 * bila executable saat ini berjalan di dalam `<appRoot>\bin\<exe>` bersama `Resources\`.
 */
export function resolveWindowsAppInstallRoot(opts?: {
  platform?: NodeJS.Platform
  execPath?: string
  existsFn?: (p: string) => boolean
}): string | null {
  const platform = opts?.platform ?? process.platform
  if (platform !== "win32") return null
  const execPath = opts?.execPath ?? process.execPath
  const binDir = winPath.dirname(winPath.resolve(execPath))
  if (winPath.basename(binDir).toLowerCase() !== "bin") return null
  const appRoot = winPath.dirname(binDir)
  const existsFn = opts?.existsFn ?? existsSync
  if (!existsFn(winPath.join(appRoot, "Resources"))) return null
  return appRoot
}

/**
 * Command line daemon MiniCode mengandung entry CLI dan subcommand `daemon`.
 * Path saja tidak cukup: proses user lain yang kebetulan berada di folder app
 * tidak boleh ikut dibunuh saat update.
 */
export function isMiniCodeDaemonCommandLine(commandLine: string | undefined): boolean {
  const line = (commandLine ?? "").trim()
  if (!line) return false
  return /\bdaemon\b/i.test(line) && /(?:minicode|cli[\\/]index\.ts)/i.test(line)
}

/**
 * Baca command line kandidat PID lewat PowerShell/CIM. Kegagalan query berarti
 * daftar kosong (fail-closed): lebih baik update gagal karena AccessDenied
 * daripada membunuh proses user yang tidak terkait.
 */
export function readWindowsProcessCommandLines(pids: number[]): Map<number, string> {
  const ids = pids.filter((pid) => Number.isSafeInteger(pid) && pid > 0)
  if (process.platform !== "win32" || ids.length === 0) return new Map()
  const script =
    `$ids=@(${ids.join(",")}); ` +
    `Get-CimInstance Win32_Process | Where-Object { $ids -contains [int]$_.ProcessId } | ` +
    `ForEach-Object { "$($_.ProcessId)\`t$($_.CommandLine)" }`
  try {
    const res = Bun.spawnSync(
      ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script],
      { stdout: "pipe", stderr: "ignore", windowsHide: true },
    )
    if (res.exitCode !== 0) return new Map()
    const out = res.stdout.toString("utf8")
    const map = new Map<number, string>()
    for (const line of out.split(/\r?\n/)) {
      const tab = line.indexOf("\t")
      if (tab <= 0) continue
      const pid = Number(line.slice(0, tab))
      if (!Number.isSafeInteger(pid) || pid <= 0) continue
      map.set(pid, line.slice(tab + 1))
    }
    return map
  } catch {
    return new Map()
  }
}

/**
 * Daftarkan PID proses aktif (selain proses ini & parent `launcher.exe`) yang
 * file executable-nya berada di dalam folder `appRoot` via Toolhelp32 `kernel32.dll`.
 * Hanya proses dengan command line daemon MiniCode yang dikembalikan.
 */
export async function listExternalProcessesInAppDir(
  appRoot: string,
  opts?: {
    selfPid?: number
    commandLineFn?: (pids: number[]) => Map<number, string>
  },
): Promise<WindowsAppLockProcess[]> {
  if (process.platform !== "win32") return []
  const selfPid = opts?.selfPid ?? process.pid
  const { dlopen, FFIType, ptr } = await import("bun:ffi")
  const kernel32 = dlopen("kernel32.dll", {
    CreateToolhelp32Snapshot: { args: [FFIType.u32, FFIType.u32], returns: FFIType.ptr },
    Process32FirstW: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.bool },
    Process32NextW: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.bool },
    CloseHandle: { args: [FFIType.ptr], returns: FFIType.bool },
    OpenProcess: { args: [FFIType.u32, FFIType.bool, FFIType.u32], returns: FFIType.ptr },
    QueryFullProcessImageNameW: {
      args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr],
      returns: FFIType.bool,
    },
  })

  const TH32CS_SNAPPROCESS = 0x2
  const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
  const snap = kernel32.symbols.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)
  if (!snap) return []
  const snapVal = typeof snap === "bigint" ? snap : BigInt(snap)
  if (snapVal === -1n || snapVal === 0xffffffffffffffffn) return []

  const rawList: Array<{ pid: number; ppid: number; imagePath: string }> = []
  let selfPpid = 0
  try {
    // PROCESSENTRY32W x64 = 568 byte: th32ProcessID @ offset 8, th32ParentProcessID @ offset 32.
    const entry = new Uint8Array(568)
    const dv = new DataView(entry.buffer)
    dv.setUint32(0, 568, true)
    let ok = kernel32.symbols.Process32FirstW(snap, ptr(entry))
    while (ok) {
      const pid = dv.getUint32(8, true)
      const ppid = dv.getUint32(32, true)
      if (pid === selfPid) {
        selfPpid = ppid
      } else if (pid > 0) {
        const procHandle = kernel32.symbols.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
        if (procHandle) {
          try {
            const pathBuf = new Uint16Array(1024)
            const lenBuf = new Uint32Array([pathBuf.length])
            const queried = kernel32.symbols.QueryFullProcessImageNameW(
              procHandle,
              0,
              ptr(pathBuf),
              ptr(lenBuf),
            )
            if (queried && lenBuf[0]! > 0) {
              const imagePath = Buffer.from(pathBuf.buffer, 0, lenBuf[0]! * 2).toString("utf16le")
              rawList.push({ pid, ppid, imagePath })
            }
          } finally {
            kernel32.symbols.CloseHandle(procHandle)
          }
        }
      }
      ok = kernel32.symbols.Process32NextW(snap, ptr(entry))
    }
  } finally {
    kernel32.symbols.CloseHandle(snap)
  }

  const candidates = rawList.filter(
    (item) =>
      item.pid !== selfPid &&
      (selfPpid <= 0 || item.pid !== selfPpid) &&
      isPathInsideWindowsDir(item.imagePath, appRoot),
  )
  const commandLines = opts?.commandLineFn
    ? opts.commandLineFn(candidates.map((item) => item.pid))
    : readWindowsProcessCommandLines(candidates.map((item) => item.pid))
  return candidates
    .filter((item) => isMiniCodeDaemonCommandLine(commandLines.get(item.pid)))
    .map(({ pid, imagePath }) => ({
      pid,
      imagePath,
      ...(commandLines.get(pid) ? { commandLine: commandLines.get(pid) } : {}),
    }))
}

/**
 * Hentikan seluruh proses eksternal yang masih mengunci folder `app/` di Windows
 * (seperti daemon latar yang di-spawn dari `app/bin/bun.exe`) dan tunggu hingga keluar.
 */
export async function stopAppInstallLockProcesses(opts?: {
  appRoot?: string | null
  waitMs?: number
  graceMs?: number
  listFn?: (appRoot: string) => Promise<WindowsAppLockProcess[]>
  gracefulKillFn?: (pid: number) => void
  killFn?: (pid: number) => void
  sleepFn?: (ms: number) => Promise<void>
}): Promise<{ stoppedPids: number[]; remainingPids: number[] }> {
  const appRoot = opts?.appRoot === undefined ? resolveWindowsAppInstallRoot() : opts.appRoot
  if (!appRoot) return { stoppedPids: [], remainingPids: [] }
  const listFn = opts?.listFn ?? listExternalProcessesInAppDir
  const gracefulKillFn =
    opts?.gracefulKillFn ??
    ((pid: number) => {
      // Tanpa /F: minta proses menutup diri; daemon yang punya handler bisa flush.
      try {
        Bun.spawnSync(["taskkill.exe", "/PID", String(pid)], {
          stdout: "ignore",
          stderr: "ignore",
          windowsHide: true,
        })
      } catch {}
    })
  const killFn =
    opts?.killFn ??
    ((pid: number) => {
      try {
        process.kill(pid, "SIGTERM")
      } catch {
        try {
          process.kill(pid)
        } catch {}
      }
    })
  const sleepFn = opts?.sleepFn ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)))

  const waitMs = Math.max(100, opts?.waitMs ?? 1_500)
  const graceMs = Math.min(Math.max(0, opts?.graceMs ?? 750), Math.max(0, waitMs - 100))
  const stopped = new Set<number>()
  const graceful = new Set<number>()
  const forced = new Set<number>()
  const deadline = Date.now() + waitMs
  const graceDeadline = Date.now() + graceMs
  let current = await listFn(appRoot).catch(() => [] as WindowsAppLockProcess[])

  while (current.length > 0 && Date.now() < deadline) {
    const inGrace = Date.now() < graceDeadline
    for (const proc of current) {
      if (inGrace) {
        if (graceful.has(proc.pid)) continue
        graceful.add(proc.pid)
        stopped.add(proc.pid)
        try {
          gracefulKillFn(proc.pid)
        } catch {}
      } else {
        if (forced.has(proc.pid)) continue
        forced.add(proc.pid)
        stopped.add(proc.pid)
        try {
          killFn(proc.pid)
        } catch {}
      }
    }
    await sleepFn(60)
    current = await listFn(appRoot).catch(() => [] as WindowsAppLockProcess[])
  }

  return {
    stoppedPids: [...stopped],
    remainingPids: current.map((p) => p.pid),
  }
}

/**
 * Baca status transaksi pembaruan Electrobun terakhir dari `<channelDir>`.
 * Mengembalikan info hanya bila `success === false` (mis. `phase: "swapping"`, `message: "AccessDenied"`).
 */
export function readPendingDesktopUpdateFailure(opts?: {
  appRoot?: string | null
  readFileFn?: (p: string) => string
}): ElectrobunUpdateFailureInfo | null {
  const appRoot = opts?.appRoot === undefined ? resolveWindowsAppInstallRoot() : opts.appRoot
  if (!appRoot) return null
  const channelDir = winPath.dirname(appRoot)
  const readFn = opts?.readFileFn ?? ((p: string) => readFileSync(p, "utf8"))
  try {
    const obsRaw = readFn(winPath.join(channelDir, ".electrobun-observed-update-result.json"))
    const obs = JSON.parse(obsRaw) as { transaction_id?: unknown }
    const txId = typeof obs.transaction_id === "string" ? obs.transaction_id.trim() : ""
    if (!txId || !/^[A-Za-z0-9._-]+$/.test(txId)) return null

    const resRaw = readFn(winPath.join(channelDir, `.electrobun-update-${txId}.result.json`))
    const res = JSON.parse(resRaw) as {
      success?: unknown
      version?: unknown
      phase?: unknown
      message?: unknown
    }
    if (res.success !== false) return null
    return {
      transactionId: txId,
      ...(typeof res.version === "string" && res.version.trim() ? { version: res.version.trim() } : {}),
      ...(typeof res.phase === "string" && res.phase.trim() ? { phase: res.phase.trim() } : {}),
      ...(typeof res.message === "string" && res.message.trim() ? { message: res.message.trim() } : {}),
    }
  } catch {
    return null
  }
}
