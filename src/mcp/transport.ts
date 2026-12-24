import { type ChildProcess, spawn } from "node:child_process"
import { LIMITS } from "../constants.ts"
import { sanitizeIncoming } from "../daemon/sanitize.ts"
import { killProcessTree, killProcessTreeAsync } from "../lib/process-tree.ts"
import { resolveSpawnTarget } from "../lib/trusted-exec.ts"
import { sanitizeSpawnEnv } from "../policy/scrub.ts"
import { McpRemoteRpcError } from "./errors.ts"

const MAX_WRITE_QUEUE = 256

export class McpTransport {
  private readonly maxFrameBytes: number
  constructor(opts: { maxFrameBytes?: number } = {}) {
    this.maxFrameBytes = opts.maxFrameBytes ?? LIMITS.MCP_STDIO_FRAME_MAX_BYTES
  }
  private proc: ChildProcess | null = null
  private winCmdTree = false
  private stdoutChunks: Buffer[] = []
  private stdoutBytes = 0
  private pending = new Map<
    string | number,
    {
      resolve: (v: unknown) => void
      reject: (e: Error) => void
      timer: ReturnType<typeof setTimeout>
      /** Reset deadline saat server mengirim notifications/progress. */
      resetTimer?: () => void
      /** Lepas listener abort saat request settle (RL-5 — anti bocor). */
      unsubscribe?: () => void
    }
  >()
  private progressListeners = new Set<(params: unknown) => void>()

  /** Subscribe notifikasi progres MCP (untuk menjaga watchdog liveness turn/sub-agent tetap hidup). */
  onProgress(listener: (params: unknown) => void): () => void {
    this.progressListeners.add(listener)
    return () => {
      this.progressListeners.delete(listener)
    }
  }
  private seq = 0
  private closed = false
  // abort HANYA saat close() — bukan timeout, agar server tidak mati sendiri
  private killSignal = new AbortController()

  /** Liveness transport untuk reconnect policy (bukan sekadar cek objek proses ada). */
  get isClosed(): boolean {
    return (
      this.closed ||
      this.proc === null ||
      this.proc.exitCode !== null ||
      this.proc.signalCode !== null
    )
  }

  async connect(command: string, args: string[], env: Record<string, string> = {}): Promise<void> {
    if (this.proc) throw new Error("transport already connected")

    const target = resolveSpawnTarget(command, args)
    this.winCmdTree = target.windowsVerbatimArguments === true
    this.proc = spawn(target.command, target.args, {
      stdio: ["pipe", "pipe", "pipe"],
      // Grup proses sendiri di POSIX agar close()/rejectOversizedFrame()
      // dapat memutus cucu server MCP (bukan cuma proses induk).
      detached: process.platform !== "win32",
      windowsHide: true,
      // env kredensial di-strip; env eksplisit config server menang setelahnya
      env: sanitizeSpawnEnv(process.env, env),
      signal: this.killSignal.signal,
      ...(target.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    })

    this.proc.on("error", (err) => {
      this.closed = true
      this.writeQueue = []
      this.draining = false
      this.failAll(err)
    })
    this.proc.stdin?.on("error", (err) => {
      // Server dapat keluar tepat sebelum request ditulis. EPIPE pada stdin
      // tetap harus menjadi penolakan request, bukan uncaught exception proses.
      this.closed = true
      this.writeQueue = []
      this.draining = false
      this.failAll(err)
    })
    this.proc.stdout?.on("error", () => {})
    this.proc.on("exit", (code) => {
      const wasClosed = this.closed
      this.closed = true
      this.writeQueue = []
      this.draining = false
      if (!wasClosed) this.failAll(new Error(`MCP server exited with code ${code}`))
    })
    this.proc.stderr?.on("data", (d: Buffer) => {
      const clean = sanitizeIncoming(d.toString()).trim().slice(0, 1000)
      if (clean) process.stderr.write(`[mcp:${sanitizeIncoming(command)}] ${clean}\n`)
    })
    this.stdoutChunks = []
    this.stdoutBytes = 0
    this.proc.stdout!.on("data", (chunk: Buffer) => this.consumeStdout(chunk))
  }

  async request(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs: number = LIMITS.MCP_REQUEST_TIMEOUT_MS,
    signal?: AbortSignal,
  ): Promise<unknown> {
    // Batal sebelum tulis: jangan kirim request ke server yang sudah tak ditunggu.
    signal?.throwIfAborted()
    const id = ++this.seq
    this.write({ jsonrpc: "2.0", id, method, params })
    return new Promise((resolve, reject) => {
      const startedMono = performance.now()
      const maxActiveMs = Math.max(timeoutMs * 10, timeoutMs)
      const entry = {
        resolve,
        reject,
        timer: undefined as unknown as ReturnType<typeof setTimeout>,
        resetTimer: undefined as (() => void) | undefined,
        unsubscribe: undefined as (() => void) | undefined,
      }
      const armTimer = () => {
        clearTimeout(entry.timer)
        const elapsed = Math.max(0, performance.now() - startedMono)
        const remaining = Math.max(1, maxActiveMs - Math.floor(elapsed))
        const stepMs = Math.min(timeoutMs, remaining)
        entry.timer = setTimeout(() => {
          this.pending.delete(id)
          entry.unsubscribe?.()
          reject(new Error(`MCP request ${method} timed out after ${timeoutMs}ms`))
        }, stepMs)
        entry.timer.unref?.()
      }
      entry.resetTimer = armTimer
      const onAbort = () => {
        if (!this.pending.has(id)) return
        this.pending.delete(id)
        clearTimeout(entry.timer)
        // Beri tahu server MCP agar bisa membatalkan kerja in-flight;
        // best-effort tanpa memblokir atau menutupi penolakan abort.
        try {
          if (!this.closed && this.proc) {
            this.notify("notifications/cancelled", { requestId: id, reason: "aborted" })
          }
        } catch {}
        const reason = signal?.reason
        reject(reason instanceof Error ? reason : new Error(`MCP request ${method} aborted`))
      }
      // [RL-5] Simpan pembersih listener agar request yang settle normal
      // (respon masuk / timeout) melepas `onAbort` dari signal — anti bocor.
      entry.unsubscribe = () => signal?.removeEventListener("abort", onAbort)
      signal?.addEventListener("abort", onAbort, { once: true })
      armTimer()
      this.pending.set(id, entry)
    })
  }

  private writeQueue: string[] = []
  private draining = false

  notify(method: string, params: Record<string, unknown> = {}) {
    this.write({ jsonrpc: "2.0", method, params })
  }

  async close(): Promise<void> {
    if (this.closed && !this.proc) return
    this.closed = true
    this.writeQueue = []
    this.draining = false
    this.failAll(new Error("transport closed"))
    try {
      this.proc?.stdin?.end()
    } catch {}
    // Untuk shim .cmd/.bat di Windows, bunuh seluruh subtree SEBELUM killSignal.abort()
    // karena abort() hanya menghentikan wrapper cmd.exe dan meninggalkan anak (node/Chromium).
    const cleanEnv = sanitizeSpawnEnv(process.env)
    const killPromise =
      this.winCmdTree &&
      process.platform === "win32" &&
      this.proc &&
      this.proc.exitCode === null &&
      this.proc.signalCode === null
        ? killProcessTreeAsync(this.proc, { env: cleanEnv })
        : Promise.resolve()
    this.killSignal.abort()
    if (this.proc) {
      const p = this.proc
      if (p.exitCode === null && p.signalCode === null) {
        await Promise.race([
          killPromise,
          new Promise<void>((r) => {
            const t = setTimeout(() => {
              void killProcessTreeAsync(p, { env: cleanEnv }).finally(r)
            }, 500)
            t.unref?.()
            p.once("exit", () => {
              clearTimeout(t)
              r()
            })
          }),
        ])
      }
    }
    await killPromise
    this.proc = null
  }

  private write(msg: unknown) {
    const proc = this.proc
    if (!proc?.stdin) throw new Error("transport not connected")
    if (this.closed || proc.exitCode !== null || proc.signalCode !== null || proc.stdin.destroyed) {
      throw new Error(
        `MCP transport is closed${proc.exitCode === null ? "" : ` (exit ${proc.exitCode})`}`,
      )
    }
    let line: string
    try {
      line = `${JSON.stringify(msg)}\n`
    } catch {
      throw new Error("circular JSON in MCP message")
    }
    if (this.draining) {
      if (this.writeQueue.length >= MAX_WRITE_QUEUE) {
        throw new Error("MCP transport write queue overflow")
      }
      this.writeQueue.push(line)
      return
    }
    const ok = proc.stdin.write(line)
    if (!ok) {
      this.draining = true
      proc.stdin.once("drain", () => {
        this.draining = false
        this.flushQueue()
      })
    }
  }

  private flushQueue() {
    if (!this.proc?.stdin || this.draining) return
    while (this.writeQueue.length > 0) {
      const next = this.writeQueue.shift()!
      const ok = this.proc.stdin.write(next)
      if (!ok) {
        this.draining = true
        this.proc.stdin.once("drain", () => {
          this.draining = false
          this.flushQueue()
        })
        break
      }
    }
  }

  /** Frame parsing stays incremental so a peer cannot make readline buffer an unlimited line. */
  private consumeStdout(chunk: Buffer): void {
    let start = 0
    for (let i = 0; i < chunk.length; i++) {
      if (chunk[i] !== 0x0a) continue
      const part = chunk.subarray(start, i)
      const frameBytes = this.stdoutBytes + part.length
      if (frameBytes > this.maxFrameBytes) {
        this.rejectOversizedFrame(frameBytes)
        return
      }
      // Kumpulkan potongan buffer lalu concat SEKALI saat newline ditemukan:
      // menghindari penyalinan ulang seluruh prefiks tiap chunk untuk frame besar.
      const frame =
        this.stdoutChunks.length === 0
          ? part
          : Buffer.concat([...this.stdoutChunks, part], frameBytes)
      this.stdoutChunks = []
      this.stdoutBytes = 0
      this.handleFrame(frame)
      if (this.closed) return
      start = i + 1
    }
    if (start < chunk.length) {
      const remainder = chunk.subarray(start)
      if (this.stdoutBytes + remainder.length > this.maxFrameBytes) {
        this.rejectOversizedFrame(this.stdoutBytes + remainder.length)
        return
      }
      this.stdoutChunks.push(Buffer.from(remainder))
      this.stdoutBytes += remainder.length
    }
  }

  private handleFrame(frame: Buffer): void {
    if (frame.length === 0) return
    try {
      const msg = JSON.parse(frame.toString("utf8"))
      if (msg.id != null && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id)!
        clearTimeout(p.timer)
        p.unsubscribe?.()
        this.pending.delete(msg.id)
        if (msg.error) {
          p.reject(
            new McpRemoteRpcError(
              msg.error.message || "MCP server returned an error",
              typeof msg.error.code === "number" ? msg.error.code : undefined,
            ),
          )
        } else p.resolve(msg.result)
      } else if (msg.method === "notifications/progress") {
        // Server masih melaporkan progres: perpanjang timeout request terkait (atau
        // semua request aktif bila progressToken tidak menunjuk id spesifik).
        for (const p of this.pending.values()) p.resetTimer?.()
        for (const listener of [...this.progressListeners]) {
          try {
            listener(msg.params)
          } catch {}
        }
      }
    } catch {
      process.stderr.write("[mcp] ignoring invalid JSON from server\n")
    }
  }

  private rejectOversizedFrame(size: number): void {
    const error = new Error(
      `MCP stdio frame exceeds ${this.maxFrameBytes} bytes (at least ${size})`,
    )
    this.closed = true
    this.stdoutChunks = []
    this.stdoutBytes = 0
    this.writeQueue = []
    this.draining = false
    this.failAll(error)
    this.killSignal.abort(error)
    if (this.proc) killProcessTree(this.proc, { env: sanitizeSpawnEnv(process.env) })
  }

  private failAll(err: Error) {
    for (const p of this.pending.values()) {
      clearTimeout(p.timer)
      p.unsubscribe?.()
      p.reject(err)
    }
    this.pending.clear()
  }
}
