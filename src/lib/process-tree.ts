import { type ChildProcess, spawnSync, spawn as winSpawn } from "node:child_process"
import { resolveTrustedExecutable } from "./trusted-exec.ts"

/** Kirim sinyal ke grup proses POSIX (`-pid`, butuh `detached: true`). */
export function signalProcessGroup(p: Pick<ChildProcess, "pid">, signal: NodeJS.Signals): boolean {
  if (process.platform === "win32" || p.pid === undefined) return false
  try {
    process.kill(-p.pid, signal)
    return true
  } catch {
    return false
  }
}

/** Eskalasi sopan POSIX: SIGTERM ke process group, fallback ke proses tunggal. */
export function signalProcessGroupGraceful(
  pid: number | undefined,
  fallback: { kill: (signal?: NodeJS.Signals | number) => boolean },
  opts: {
    platform?: NodeJS.Platform
    killGroup?: (pid: number, signal: NodeJS.Signals) => boolean
  } = {},
): "group" | "fallback" {
  const platform = opts.platform ?? process.platform
  if (platform !== "win32" && typeof pid === "number" && pid > 0) {
    const killGroup =
      opts.killGroup ??
      ((target: number, signal: NodeJS.Signals): boolean => process.kill(target, signal))
    try {
      if (killGroup(-pid, "SIGTERM")) return "group"
    } catch {}
  }
  try {
    fallback.kill("SIGTERM")
  } catch {}
  return "fallback"
}

/** Hentikan proses beserta subtree: Windows `taskkill /T /F`, POSIX SIGKILL `-pid`. */
export function killProcessTree(
  p: Pick<ChildProcess, "pid" | "kill">,
  opts: { env?: NodeJS.ProcessEnv } = {},
): void {
  try {
    if (process.platform === "win32" && p.pid !== undefined) {
      const r = spawnSync(
        resolveTrustedExecutable("taskkill"),
        ["/pid", String(p.pid), "/T", "/F"],
        {
          stdio: "ignore",
          // Batasi waktu sinkron agar UI/event-loop tidak membeku jika taskkill tersendat.
          timeout: 2_000,
          windowsHide: true,
          ...(opts.env ? { env: opts.env } : {}),
        },
      )
      if (r.status === 0) return
    } else if (signalProcessGroup(p, "SIGKILL")) {
      return
    }
  } catch {}
  try {
    p.kill("SIGKILL")
  } catch {}
}

/**
 * Hentikan proses beserta subtree secara non-blocking agar teardown paralel
 * (MCP, LSP, daemon stop) tidak membekukan event loop.
 */
export async function killProcessTreeAsync(
  p: Pick<ChildProcess, "pid" | "kill">,
  opts: { env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): Promise<void> {
  const pid = p.pid
  if (process.platform === "win32" && typeof pid === "number" && pid > 0) {
    await killWindowsPidTreeAsync(pid, opts)
    return
  }
  if (!signalProcessGroup(p, "SIGKILL")) {
    try {
      p.kill("SIGKILL")
    } catch {}
  }
}

/** Hentikan subtree PID Windows lewat `taskkill /T /F` dengan batas tunggu terikat. */
export async function killWindowsPidTreeAsync(
  pid: number,
  opts: { env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): Promise<boolean> {
  if (process.platform !== "win32" || !Number.isInteger(pid) || pid <= 0) return false
  const timeoutMs = Math.max(200, opts.timeoutMs ?? 2_000)
  return await new Promise<boolean>((resolve) => {
    try {
      const child = spawnSyncOrAsyncKill(pid, opts.env)
      let settled = false
      const finish = (ok: boolean) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(ok)
      }
      const timer = setTimeout(() => {
        try {
          child.kill()
        } catch {}
        finish(false)
      }, timeoutMs)
      timer.unref?.()
      child.once("exit", (code) => finish(code === 0))
      child.once("error", () => finish(false))
    } catch {
      resolve(false)
    }
  })
}

function spawnSyncOrAsyncKill(pid: number, env?: NodeJS.ProcessEnv): ChildProcess {
  return winSpawn(resolveTrustedExecutable("taskkill"), ["/pid", String(pid), "/T", "/F"], {
    stdio: "ignore",
    windowsHide: true,
    ...(env ? { env } : {}),
  })
}
