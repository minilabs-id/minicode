import { createHash, randomBytes } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import type { ContentPart, Tool, ToolContext } from "#minicore"
import { LIMITS } from "../constants.ts"
import { sanitizeIncoming } from "../daemon/sanitize.ts"
import { fenceUntrustedToolOutput, isAlreadyFenced, scrubSecrets } from "../policy/scrub.ts"
import { readToolOutcome } from "../tools/outcome.ts"
import { McpRemoteRpcError } from "./errors.ts"
import {
  McpHttpSessionExpiredError,
  McpHttpTransport,
  type McpTransportLike,
} from "./http-transport.ts"
import { McpTransport } from "./transport.ts"

/**
 * Transport interruption after a tools/call request can race with remote
 * execution. A received JSON-RPC rejection is handled separately as a known
 * failure; only uncertain transport outcomes receive this type.
 */
/** Sesi HTTP kedaluwarsa dan pemulihan (reconnect + retry) gagal. */
class McpSessionRecoveryError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "McpSessionRecoveryError"
  }
}

function isSessionExpiredError(e: unknown): boolean {
  return (
    e instanceof McpHttpSessionExpiredError ||
    (e instanceof Error && /MCP session expired|session expired/i.test(e.message))
  )
}

export class McpCallOutcomeUnknownError extends Error {
  readonly code = "MCP_CALL_OUTCOME_UNKNOWN"

  constructor(toolName: string, cause: unknown) {
    const detail = scrubSecrets(cause instanceof Error ? cause.message : String(cause))
    super(
      `MCP tool ${toolName} outcome is unknown: ${detail}. The server may have accepted or completed the operation; inspect remote state before retrying.`,
    )
    this.name = "McpCallOutcomeUnknownError"
  }
}

// [Fase 8 / 8.2] MCP Schema Fingerprint Pinning.
//
// Bahaya yang ditutup: server MCP bisa mengubah skema toolnya SETELAH pin
// (mis. mengganti `inputSchema` menjadi looser, atau mengubah deskripsi agar
// model melakukan sesuatu yang berbeda), tanpa sepengetahuan pengguna. Tanpa
// pin, setiap refresh `tools/list` menerima skema baru secara diam-diam dan
// `mcp_call` tetap berjalan — ini adalah jalur supply-chain drift yang diam.
//
// Kontrak:
// - `computeMcpToolSchemaHash(tool)` = SHA-256 atas JSON kanonik
//   `{ name, description, inputSchema }` (kunci diurutkan → deterministik).
// - `McpSchemaPinRegistry` menyimpan pin per `serverId:toolName`.
//   ▸ `pin()`   — pin hash saat tool pertama kali didaftarkan/discover.
//   ▸ `verify()` — cek hash skema saat ini vs pin; drift → `MCP_SCHEMA_DRIFT_DETECTED`.
//   ▸ `approveMcpSchemaUpdate(serverId, toolName)` — izinkan skema baru
//     (hash baru menggantikan pin), eksplisit dari sisi pengguna.
// - `wrapTools()` memanggil `verify()` saat men-generate wrapper (setiap
//   `connectAll`/refresh) sehingga drift terdeteksi SEBELUM pemanggilan.
// - `callMcpTool()` juga memverifikasi ulang saat pemanggilan (fail-closed).

export function computeMcpToolSchemaHash(tool: {
  name: string
  description?: string
  inputSchema?: unknown
}): string {
  const canonical = JSON.stringify(
    {
      name: tool.name,
      description: tool.description ?? "",
      inputSchema: tool.inputSchema ?? {},
    },
    // Kunci diurutkan → deterministik lintas JS object insertion order.
    (_key, value) =>
      value && typeof value === "object" && !Array.isArray(value) ? sortObjectKeys(value) : value,
  )
  return createHash("sha256").update(canonical, "utf8").digest("hex")
}

function sortObjectKeys(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const k of Object.keys(obj).sort()) out[k] = obj[k]!
  return out
}

/**
 * Normalisasi `inputSchema` dari server MCP agar provider LLM yang ketat
 * (OpenAI/Gemini) tidak menolak tool saat server mengirim skema kosong atau
 * tanpa `type: "object"`/`properties`. Tidak menyentuh objek asli agar pin SHA-256 utuh.
 */
export function normalizeMcpInputSchema(schema: unknown): Tool["parameters"] {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
    return { type: "object", properties: {}, additionalProperties: true }
  }
  const obj = schema as Record<string, unknown>
  const typeVal = typeof obj.type === "string" && obj.type ? obj.type : "object"
  if (typeVal === "object" && (!obj.properties || typeof obj.properties !== "object")) {
    return {
      ...obj,
      type: "object",
      properties: {},
      ...(obj.additionalProperties === undefined ? { additionalProperties: true } : {}),
    } as Tool["parameters"]
  }
  return { ...obj, type: typeVal } as Tool["parameters"]
}

/** P2.3: sleep yang dapat dibatalkan oleh signal sesi/koneksi. */
function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("aborted"))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(new Error("aborted"))
    }
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

/**
 * P2.3: klasifikasi recoverable. Auth/schema/protocol TIDAK boleh diulang tanpa
 * batas; kegagalan transport/process boleh. Abort bukan recoverable (berhenti).
 */
function isRecoverableMcpError(e: Error): boolean {
  const m = `${e.name} ${e.message}`.toLowerCase()
  if (/abort/.test(m)) return false
  if (/schema_drift|mcp_schema_drift/.test(m)) return false
  if (/401|403|unauthor|forbidden|invalid.?token|auth/.test(m)) return false
  if (/protocol|invalid json|invalid params|method not found/.test(m)) return false
  return /exited|econnrefused|econnreset|epipe|closed|transport|fetch failed|network|socket|timeout/.test(
    m,
  )
}

function readPinsFromDisk(filePath: string): Map<string, string> | "corrupt" | null {
  if (!existsSync(filePath)) return null
  try {
    const raw = readFileSync(filePath, "utf8")
    const clean = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw
    const parsed = JSON.parse(clean) as unknown
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return "corrupt"
    const out = new Map<string, string>()
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === "string" && /^[0-9a-f]{64}$/.test(value)) out.set(key, value)
    }
    return out
  } catch {
    return "corrupt"
  }
}

export class McpSchemaPinRegistry {
  private readonly pins = new Map<string, string>()
  private readonly touchedKeys = new Set<string>()
  private resetRequested = false
  /**
   * P2.3: pin HARUS bertahan lintas restart. Tanpa persistensi, proses baru
   * mem-pin ulang skema yang sudah berubah dan drift diterima diam-diam.
   * Path null = mode in-memory (unit test / embedding tanpa workspace).
   */
  private path: string | null = null
  private loaded = false
  /** Fail-closed: bila file pin yang sudah ada gagal dibaca/parse, jangan diam-diam mem-pin ulang. */
  private corrupt = false

  /** Arahkan registry ke file pin workspace dan muat isinya sekali. */
  configure(path: string): void {
    if (this.path === path && this.loaded) return
    this.path = path
    this.loaded = false
    this.corrupt = false
    this.resetRequested = false
    this.pins.clear()
    this.touchedKeys.clear()
    this.load()
  }

  private load(): void {
    if (this.loaded) return
    this.loaded = true
    if (!this.path) return
    const disk = readPinsFromDisk(this.path)
    if (disk === null) return
    if (disk === "corrupt") {
      // File rusak = fail-closed: tandai corrupt sehingga verify/pinMany
      // mengembalikan drift dan persist tidak menimpa bukti kerusakan.
      this.corrupt = true
      this.pins.clear()
      return
    }
    for (const [key, value] of disk) this.pins.set(key, value)
  }

  /** Seam uji: hitung pemanggilan persist (tanpa mengganti implementasi FS). */
  private persist(): void {
    pinPersistProbe?.()
    if (!this.path || this.corrupt) return
    const tmp = `${this.path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`
    try {
      if (!this.resetRequested) {
        const disk = readPinsFromDisk(this.path)
        if (disk === "corrupt") {
          this.corrupt = true
          return
        }
        if (disk) {
          for (const [k, v] of disk) {
            if (!this.touchedKeys.has(k) && !this.pins.has(k)) {
              this.pins.set(k, v)
            }
          }
        }
      }
      mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 })
      const sorted = [...this.pins.entries()].sort(([a], [b]) => a.localeCompare(b))
      writeFileSync(tmp, `${JSON.stringify(Object.fromEntries(sorted), null, 2)}\n`, {
        encoding: "utf8",
        mode: 0o600,
        flag: "wx",
      })
      renameSync(tmp, this.path)
      this.resetRequested = false
    } catch {
      try {
        unlinkSync(tmp)
      } catch {}
      // Gagal menulis pin tidak boleh menjatuhkan koneksi; verify tetap
      // memakai pin in-memory untuk proses ini.
    }
  }

  list(): { serverId: string; toolName: string; hash: string }[] {
    this.load()
    return [...this.pins.entries()]
      .map(([key, hash]) => {
        const i = key.indexOf(":")
        return { serverId: key.slice(0, i), toolName: key.slice(i + 1), hash }
      })
      .sort((a, b) => `${a.serverId}.${a.toolName}`.localeCompare(`${b.serverId}.${b.toolName}`))
  }

  /** Pin hash skema. Overwrite bila sudah ada? Tidak — pin pertama adalah
   *  otoritas; refresh berikutnya harus lewat `approve`. */
  pin(serverId: string, toolName: string, hash: string): void {
    this.load()
    const key = `${serverId}:${toolName}`
    if (!this.pins.has(key)) {
      this.pins.set(key, hash)
      this.touchedKeys.add(key)
      this.persist()
    }
  }

  /**
   * E-24: pin banyak tool dalam SATU `persist()`. `wrapTools` memanggil ini
   * sekali per discover alih-alih `verify()` per tool (yang menulis berkas N×).
   * Pin pertama tetap otoritas; hash yang sudah ada TIDAK ditimpa. Drift
   * dikembalikan per-entri supaya pemanggil tetap bisa mematikan tool-nya.
   */
  pinMany(
    entries: readonly { serverId: string; toolName: string; hash: string }[],
  ): ("ok" | "pinned" | "drift")[] {
    this.load()
    if (this.corrupt) return entries.map(() => "drift" as const)
    const results = entries.map(({ serverId, toolName, hash }) => {
      const key = `${serverId}:${toolName}`
      const pinned = this.pins.get(key)
      if (pinned === undefined) {
        this.pins.set(key, hash)
        this.touchedKeys.add(key)
        return "pinned" as const
      }
      return pinned === hash ? ("ok" as const) : ("drift" as const)
    })
    this.persist()
    return results
  }

  /** Approve eksplisit: ganti pin dengan hash baru (persetujuan pengguna). */
  approveMcpSchemaUpdate(serverId: string, toolName: string, newHash: string): void {
    this.load()
    const key = `${serverId}:${toolName}`
    this.pins.set(key, newHash)
    this.touchedKeys.add(key)
    this.persist()
  }

  /** Verify: hash sama dengan pin → ok; belum ada pin → pin sekarang; beda / corrupt → drift. */
  verify(serverId: string, toolName: string, hash: string): "ok" | "pinned" | "drift" {
    this.load()
    if (this.corrupt) return "drift"
    const key = `${serverId}:${toolName}`
    const pinned = this.pins.get(key)
    if (pinned === undefined) {
      this.pins.set(key, hash)
      this.touchedKeys.add(key)
      this.persist()
      return "pinned"
    }
    return pinned === hash ? "ok" : "drift"
  }

  getPin(serverId: string, toolName: string): string | undefined {
    this.load()
    return this.pins.get(`${serverId}:${toolName}`)
  }

  /** Reset seluruh pin (uji hermetik); file hanya ditulis bila path terpasang. */
  reset(): void {
    this.pins.clear()
    this.touchedKeys.clear()
    this.resetRequested = true
    this.corrupt = false
    this.loaded = true
    this.persist()
  }
}

let pinPersistProbe: (() => void) | null = null

/** Seam uji: amati jumlah `persist()` (E-24: 1× per discover). */
export function __setMcpPinPersistProbeForTest(fn: (() => void) | null): void {
  pinPersistProbe = fn
}

export const mcpSchemaPinRegistry = new McpSchemaPinRegistry()

/** Path pin per-workspace; sengaja lokal agar proyek berbeda tak saling percaya. */
function mcpSchemaPinPath(cwd?: string): string {
  return resolve(cwd ?? process.cwd(), ".minicode", "mcp-schema-pins.json")
}

/** Muat/arahkan pin ke workspace sebelum connect; idempoten. */
export function configureMcpSchemaPins(cwd?: string): void {
  mcpSchemaPinRegistry.configure(mcpSchemaPinPath(cwd))
}

export function mcpSchemaDriftError(
  serverId: string,
  toolName: string,
  pinned?: string,
  current?: string,
): Error {
  const detail =
    pinned && current
      ? ` pinned=${pinned.slice(0, 12)} current=${current.slice(0, 12)} — run: minicode mcp approve ${serverId}.${toolName} ${current}`
      : ` — run: minicode mcp approve ${serverId}.${toolName} <current-hash>`
  const e = new Error(
    `MCP_SCHEMA_DRIFT_DETECTED: tool "${serverId}.${toolName}" schema changed since pin${detail}`,
  ) as Error & { code: string; serverId: string; toolName: string }
  e.code = "MCP_SCHEMA_DRIFT_DETECTED"
  e.serverId = serverId
  e.toolName = toolName
  return e
}

// MODEL KEPERCAYAAN MCP (baca sebelum mengubah file ini):
//
// Permission Minicode HANYA mengontrol pemanggilan (invocation): tool apa di
// server mana dengan argumen apa, satu approval per panggilan (di auto/ask;
// ditolak di readonly/plan/allowlist; bebas di allow-all).
//
// Server TIDAK dianggap trusted wrapper: capability di balik server
// (filesystem, network, process, state, API eksternal, kredensial) TIDAK
// dapat diketahui statis dan TIDAK diklasifikasikan — anggap setiap
// `tools/call` sebagai UNCLASSIFIED EXTERNAL CAPABILITY dengan efek arbitrer.
// Satu-satunya batas sisi-Minicode: validasi server-id, scrubSecrets +
// cap 100k pada hasil, dan SSRF guard untuk transport HTTP.
// Pembatalan parent menghentikan penungguan (dan request HTTP), tetapi TIDAK
// membunuh proses stdio server maupun membatalkan efek yang sudah terjadi.

export interface McpServerConfig {
  id: string
  /** stdio: perintah yang di-spawn. */
  command?: string
  args?: string[]
  env?: Record<string, string>
  /** Streamable HTTP endpoint. Bila ada, dipakai alih-alih stdio. */
  url?: string
  headers?: Record<string, string>
  allowPrivateHost?: boolean
}

interface McpToolDef {
  name: string
  description?: string
  inputSchema?: Record<string, unknown>
}

/** Resource yang di-expose server (spec: `resources/list`). */
export interface McpResourceDef {
  uri: string
  name?: string
  description?: string
  mimeType?: string
}

/** Prompt template yang di-expose server (spec: `prompts/list`). */
export interface McpPromptDef {
  name: string
  description?: string
  arguments?: { name: string; description?: string; required?: boolean }[]
}

const activeConnections = new Map<string, McpConnection>()

/** Status koneksi MCP terakhir per server (proses ini) — untuk notice/startup. */
export interface McpServerStatus {
  id: string
  state: "connected" | "failed"
  tools: number
  kind?: string
  reused?: boolean
  extra?: string
  error?: string
  at: number
}

const mcpServerStatuses = new Map<string, McpServerStatus>()

export function getMcpServerStatuses(): McpServerStatus[] {
  return [...mcpServerStatuses.values()].sort((a, b) => a.id.localeCompare(b.id))
}

/** Baris status ringkas (tanpa ANSI) — why a configured server has no tools. */
export function formatMcpStatusLines(): string[] {
  return getMcpServerStatuses().map((s) =>
    s.state === "connected"
      ? `[mcp] ${s.id} connected via ${s.kind ?? "?"} (${s.tools} tools${s.extra ? `, ${s.extra}` : ""})${s.reused ? " [reused]" : ""}`
      : `[mcp] ${s.id} failed: ${s.error ?? "unknown error"} — check \`minicode config mcp list\` or \`minicode doctor\``,
  )
}
/**
 * P2.3: reference count per server. `closeAll()` dipanggil oleh setiap sesi;
 * tanpa refcount, menutup sesi A mematikan MCP sesi B. Server ditutup hanya
 * saat ref mencapai 0 (atau force saat teardown uji).
 */
const connectionRefs = new Map<string, number>()

class McpConnection {
  /** Transport konkret; tipe union agar `connect` yang berbeda tetap tersalur. */
  private http: McpHttpTransport | null = null
  private stdio: McpTransport | null = null
  transport: McpTransportLike
  tools: McpToolDef[] = []
  resources: McpResourceDef[] = []
  prompts: McpPromptDef[] = []
  ready = false
  /** P2.3: reconnect single-flight + ownership. */
  private reconnectInFlight: Promise<void> | null = null
  private reconnectAbort: AbortController | null = null
  private reconnectWaiters = 0
  private closedByOwner = false
  /** Backoff yang tumbuh antar siklus reconnect; reset setelah sukses. */
  private reconnectFailures = 0

  constructor(public config: McpServerConfig) {
    // Transport dipilih dari bentuk config: `url` → HTTP, else stdio.
    this.transport = this.buildTransport()
  }

  private buildTransport(): McpTransportLike {
    if (this.config.url) {
      this.http = new McpHttpTransport({
        url: this.config.url,
        headers: this.config.headers,
        allowPrivateHost: this.config.allowPrivateHost,
      })
      this.stdio = null
      return this.http
    }
    // Beri ruang frame stdio 8 MiB agar screenshot/snapshot browser MCP tidak
    // memicu SIGKILL pada server (uji unit McpTransport() tetap pakai default 1 MiB).
    this.stdio = new McpTransport({ maxFrameBytes: LIMITS.MCP_HTTP_BODY_MAX_BYTES })
    this.http = null
    return this.stdio
  }

  get kind(): "http" | "stdio" {
    return this.config.url ? "http" : "stdio"
  }

  /** P2.3: siap dipakai = transport hidup DAN discovery selesai. */
  isAlive(): boolean {
    return !this.closedByOwner && this.ready && !this.transport.isClosed
  }

  /**
   * Reconnect bounded: hanya untuk kegagalan transport yang recoverable.
   * Single-flight (satu loop per koneksi), abortable, backoff eksponensial +
   * jitter. Setelah connect, discovery dijalankan ulang; pin skema diverifikasi
   * ulang oleh wrapper sebelum tool benar-benar dipanggil (fail-closed).
   */
  async reconnect(signal?: AbortSignal, maxAttempts = 6): Promise<void> {
    if (this.closedByOwner) throw new Error(`MCP server ${this.config.id} is closed`)
    if (signal?.aborted) throw new Error("aborted")
    let flight = this.reconnectInFlight
    if (!flight) {
      // Loop reconnect dimiliki bersama, jadi TIDAK memakai AbortSignal satu
      // pemanggil. Signal pemanggil hanya membatalkan penungguannya sendiri;
      // loop dibatalkan saat penunggu terakhir keluar (lihat `leave`).
      const controller = new AbortController()
      const run = this.runReconnect(controller.signal, maxAttempts).finally(() => {
        if (this.reconnectInFlight === run) {
          this.reconnectInFlight = null
          this.reconnectAbort = null
        }
      })
      // Semua penunggu bisa abort sebelum loop selesai; jangan biarkan
      // rejection loop menjadi unhandledRejection.
      void run.catch(() => {})
      this.reconnectInFlight = run
      this.reconnectAbort = controller
      flight = run
    }
    this.reconnectWaiters += 1
    let settled = false
    const leave = (abort: boolean): void => {
      if (settled) return
      settled = true
      this.reconnectWaiters -= 1
      if (abort && this.reconnectWaiters === 0 && this.reconnectInFlight === flight) {
        this.reconnectAbort?.abort(new Error("aborted"))
      }
    }
    if (!signal) {
      try {
        await flight
      } finally {
        leave(false)
      }
      return
    }
    await new Promise<void>((resolve, reject) => {
      const onAbort = (): void => {
        leave(true)
        reject(new Error("aborted"))
      }
      if (signal.aborted) {
        onAbort()
        return
      }
      signal.addEventListener("abort", onAbort, { once: true })
      flight.then(
        () => {
          signal.removeEventListener("abort", onAbort)
          leave(false)
          resolve()
        },
        (e) => {
          signal.removeEventListener("abort", onAbort)
          leave(false)
          reject(e)
        },
      )
    })
  }

  private async runReconnect(signal: AbortSignal, maxAttempts: number): Promise<void> {
    let lastError: Error | null = null
    const baseAttempt = this.reconnectFailures
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      signal.throwIfAborted()
      const step = baseAttempt + attempt
      if (step > 0) {
        const backoff = Math.min(8_000, 250 * 2 ** (step - 1))
        const jitter = Math.floor(Math.random() * Math.max(1, Math.floor(backoff / 4)))
        await abortableSleep(backoff + jitter, signal)
      }
      try {
        await this.transport.close().catch(() => {})
        this.ready = false
        this.transport = this.buildTransport()
        await this.connect()
        this.reconnectFailures = 0
        return
      } catch (e) {
        lastError = e as Error
        if (!isRecoverableMcpError(lastError)) throw lastError
      }
    }
    this.reconnectFailures = Math.min(6, baseAttempt + maxAttempts)
    throw new Error(
      `MCP reconnect failed for ${this.config.id} after ${maxAttempts} attempts: ${lastError?.message ?? "unknown"}`,
    )
  }

  /**
   * Request publik yang pulih dari sesi HTTP kedaluwarsa: 404 berarti server
   * tidak mengeksekusi request, jadi reconnect (initialize ulang) lalu ulangi
   * SEKALI. Bila tool diminta, verifikasi existence + schema pin diulang
   * setelah reconnect (fail-closed terhadap drift).
   */
  private async requestRecoveringSession(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number | undefined,
    signal: AbortSignal | undefined,
    verifyToolName?: string,
  ): Promise<unknown> {
    try {
      return await this.transport.request(method, params, timeoutMs, signal)
    } catch (e) {
      if (!isSessionExpiredError(e) || this.closedByOwner) throw e
      if (signal?.aborted) throw e
      this.ready = false
      try {
        await this.reconnect(signal)
      } catch (re) {
        throw new McpSessionRecoveryError(
          `MCP session expired and reconnect failed: ${(re as Error)?.message ?? String(re)}`,
        )
      }
      if (verifyToolName !== undefined) {
        const tool = this.tools.find((t) => t.name === verifyToolName)
        if (!tool) {
          throw new McpSessionRecoveryError(
            `MCP tool ${this.config.id}.${verifyToolName} missing after session reinitialize`,
          )
        }
        const hash = computeMcpToolSchemaHash(tool)
        if (mcpSchemaPinRegistry.verify(this.config.id, verifyToolName, hash) === "drift") {
          throw mcpSchemaDriftError(this.config.id, verifyToolName)
        }
      }
      try {
        return await this.transport.request(method, params, timeoutMs, signal)
      } catch (retryErr) {
        if (isSessionExpiredError(retryErr)) {
          throw new McpSessionRecoveryError(
            "MCP session expired again after reinitialize (HTTP 404)",
          )
        }
        throw retryErr
      }
    }
  }

  async connect(): Promise<void> {
    try {
      if (this.http) {
        await this.http.connect()
      } else {
        if (!this.config.command) throw new Error("MCP config needs `command` or `url`")
        await this.stdio!.connect(
          this.config.command,
          this.config.args ?? [],
          this.config.env ?? {},
        )
      }

      let handshakeOk = false
      // Standar MCP mewajibkan `initialize` sebagai pesan pertama; mengirim
      // `server/discover` lebih dulu membuang 2 dtk timeout dan membuat server
      // ketat (Playwright/Puppeteer/SDK resmi) menutup koneksi.
      try {
        await this.transport.request(
          "initialize",
          {
            protocolVersion: "2025-06-18",
            // Deklarasikan seluruh kapabilitas yang kita KONSUMSI. Server memakai
            // ini untuk memutuskan apa yang layak diiklankan; sebelumnya kita
            // hanya menyebut `tools` sehingga server yang sopan tidak menawarkan
            // resources/prompts sama sekali.
            capabilities: { tools: {}, resources: {}, prompts: {} },
            clientInfo: { name: "minicode", version: "0.1.0" },
          },
          LIMITS.MCP_HANDSHAKE_TIMEOUT_MS,
        )
        // wajib per spec: notification initialized setelah initialize
        this.transport.notify("notifications/initialized", {})
        handshakeOk = true
      } catch (initErr) {
        const msg = (initErr as Error)?.message ?? ""
        if (
          this.kind === "stdio" &&
          !this.transport.isClosed &&
          /method not found|-32601/i.test(msg)
        ) {
          try {
            const disc = (await this.transport.request(
              "server/discover",
              {
                _meta: {
                  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                  "io.modelcontextprotocol/clientInfo": { name: "minicode", version: "0.1.0" },
                  "io.modelcontextprotocol/clientCapabilities": { tools: {} },
                },
              },
              2_000,
            )) as Record<string, unknown>
            if (disc?.capabilities) handshakeOk = true
          } catch {
            throw initErr
          }
        } else {
          throw initErr
        }
      }
      if (!handshakeOk) throw new Error("handshake failed")

      // P2.3: hormati `nextCursor`. Mengabaikannya membuat server >1 halaman
      // tampil sebagai daftar parsial yang disangka lengkap.
      this.tools = await this.listAll<McpToolDef>("tools/list", "tools")

      // Resources & prompts bersifat OPSIONAL di spec: banyak server tidak
      // mengimplementasikannya dan membalas "method not found". Kegagalan di sini
      // tidak boleh membatalkan koneksi yang tool-nya sudah berhasil dimuat.
      this.resources = await this.listSafely<McpResourceDef>("resources/list", "resources")
      this.prompts = await this.listSafely<McpPromptDef>("prompts/list", "prompts")

      this.ready = true
    } catch (err) {
      // Tutup transport saat handshake/discovery gagal agar proses anak stdio
      // atau sesi HTTP tidak tertinggal yatim.
      this.ready = false
      await this.transport.close().catch(() => {})
      throw err
    }
  }

  /** Baca seluruh halaman `method`; batas 100 halaman mencegah loop server jahat. */
  private async listAll<T>(method: string, key: string): Promise<T[]> {
    const out: T[] = []
    // Cap total, bukan hanya per-frame: server hostil bisa mengirim 100 halaman
    // berukuran 8 MiB dan menghabiskan memori sebelum tool call pertama.
    const MAX_LIST_ITEMS = 10_000
    const MAX_LIST_BYTES = 32 * 1024 * 1024
    let totalBytes = 0
    let cursor: string | undefined
    for (let page = 0; page < 100; page++) {
      const res = (await this.transport.request(
        method,
        cursor ? { cursor } : {},
        LIMITS.MCP_HANDSHAKE_TIMEOUT_MS,
      )) as Record<string, unknown> | undefined
      const arr = res?.[key]
      if (Array.isArray(arr)) {
        out.push(...(arr as T[]))
        totalBytes += Buffer.byteLength(JSON.stringify(arr))
        if (out.length > MAX_LIST_ITEMS || totalBytes > MAX_LIST_BYTES) {
          throw new Error(
            `MCP_LIST_LIMIT: ${method} exceeded ${MAX_LIST_ITEMS} items or ${MAX_LIST_BYTES} bytes`,
          )
        }
      }
      const next = res?.nextCursor
      if (typeof next !== "string" || next.length === 0) return out
      cursor = next
    }
    throw new Error(`MCP_PAGINATION_LIMIT: ${method} exceeded 100 pages`)
  }

  private async listSafely<T>(method: string, key: string): Promise<T[]> {
    try {
      return await this.listAll<T>(method, key)
    } catch (e) {
      // "method not found" adalah normal untuk resources/prompts. Batas
      // pagination BUKAN normal: operator harus tahu daftar tidak lengkap.
      const msg = (e as Error).message
      if (msg.includes("MCP_PAGINATION_LIMIT") || msg.includes("MCP_LIST_LIMIT")) {
        process.stderr.write(`[mcp] ${method}: ${msg}; list incomplete, treated as unavailable\n`)
      }
      return []
    }
  }

  /** Baca satu resource. Return teks gabungan dari semua `contents`. */
  async readResource(uri: string, signal?: AbortSignal): Promise<string> {
    const res = (await this.requestRecoveringSession(
      "resources/read",
      { uri },
      undefined,
      signal,
    )) as { contents?: unknown[] } | undefined
    const contents = Array.isArray(res?.contents) ? res.contents : []
    if (contents.length === 0) return ""
    const parts: string[] = []
    for (const c of contents) {
      const item = c as { text?: unknown; blob?: unknown; uri?: unknown; mimeType?: unknown }
      if (typeof item.text === "string") {
        parts.push(item.text)
      } else if (typeof item.blob === "string") {
        // Blob base64: jangan tumpahkan ribuan karakter base64 ke konteks model.
        parts.push(
          `[binary ${String(item.mimeType ?? "application/octet-stream")}, ${item.blob.length} base64 chars — skipped]`,
        )
      }
    }
    return parts.join("\n")
  }

  /** Ambil prompt template yang sudah di-render server. */
  async getPrompt(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<string> {
    const res = (await this.requestRecoveringSession(
      "prompts/get",
      {
        name,
        arguments: args,
      },
      undefined,
      signal,
    )) as { messages?: unknown[]; description?: string } | undefined
    const msgs = Array.isArray(res?.messages) ? res.messages : []
    const lines: string[] = []
    if (res?.description) lines.push(`# ${res.description}`)
    for (const m of msgs) {
      const msg = m as { role?: unknown; content?: unknown }
      const role = typeof msg.role === "string" ? msg.role : "user"
      // content bisa objek tunggal {type,text} atau array blok
      const blocks = Array.isArray(msg.content) ? msg.content : [msg.content]
      const text = blocks
        .map((b) => {
          const blk = b as { type?: unknown; text?: unknown }
          if (typeof blk?.text === "string") return blk.text
          if (typeof b === "string") return b
          return ""
        })
        .filter(Boolean)
        .join("\n")
      if (text) lines.push(`[${role}] ${text}`)
    }
    return lines.join("\n")
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    // Abort before entering transport is known not to have sent a request.
    signal?.throwIfAborted()
    let result: Record<string, unknown>
    try {
      result = (await this.requestRecoveringSession(
        "tools/call",
        {
          name,
          arguments: args,
        },
        undefined,
        signal,
        name,
      )) as Record<string, unknown>
    } catch (error) {
      if (error instanceof McpSessionRecoveryError) {
        throw new Error(
          `MCP tool ${sanitizeIncoming(name)} failed: ${capMcpText(sanitizeIncoming(error.message))}`,
        )
      }
      if (
        error instanceof Error &&
        (error as { code?: string }).code === "MCP_SCHEMA_DRIFT_DETECTED"
      ) {
        throw error
      }
      if (error instanceof McpRemoteRpcError) {
        const rpcCode =
          typeof error.rpcCode === "number"
            ? `mcp_rpc_${Math.abs(error.rpcCode)}`
            : "mcp_remote_error"
        throw new Error(
          `[TOOL_OUTCOME status=failure code=${rpcCode}] MCP tool ${sanitizeIncoming(name)} was rejected: ${capMcpText(sanitizeIncoming(error.message))}`,
        )
      }
      // Once the transport call begins, timeout/abort/connection failure does
      // not prove the remote server stopped or rolled back the operation.
      throw new McpCallOutcomeUnknownError(name, error)
    }
    if (result && typeof result.isError === "boolean" && result.isError) {
      const content = Array.isArray(result.content)
        ? result.content.map((c: any) => c.text ?? JSON.stringify(c)).join("\n")
        : String(result.content)
      const outcome = readToolOutcome(result)
      const outcomeMarker = outcome
        ? `[TOOL_OUTCOME status=${outcome.status}${outcome.code ? ` code=${outcome.code}` : ""}] `
        : ""
      throw new Error(
        `MCP tool ${sanitizeIncoming(name)}: ${outcomeMarker}${scrubSecrets(sanitizeIncoming(content))}`,
      )
    }
    return result
  }

  wrapTools(serverId: string): Tool[] {
    // E-24: SATU persist untuk seluruh discover. `verify()` per-tool dulu
    // menulis file pin N kali (N = jumlah tool server). `pinMany` mempertahankan
    // semantik "pin pertama otoritas" dan mengembalikan verdict per tool.
    const hashes = this.tools.map((t) => computeMcpToolSchemaHash(t))
    const verdicts = mcpSchemaPinRegistry.pinMany(
      this.tools.map((t, i) => ({ serverId, toolName: t.name, hash: hashes[i]! })),
    )
    return this.tools
      .map((t, index): Tool | null => {
        // F8.2: drift menolak SATU tool (fail-closed) — server yang mengubah
        // skema tanpa persetujuan dianggap tidak tepercaya hingga
        // `approveMcpSchemaUpdate` eksplisit.
        const hash = hashes[index]!
        const v = verdicts[index]!
        if (v === "drift") {
          // Fail-closed: tool drift TIDAK diekspos. Sebelumnya tool tetap masuk
          // daftar (baru ditolak saat execute) — model melihat tool yang pasti
          // gagal. Approve eksplisit lewat CLI `mcp approve`.
          process.stderr.write(
            `[mcp] ${serverId}.${t.name} schema drift detected — tool disabled; ${mcpSchemaDriftError(serverId, t.name, mcpSchemaPinRegistry.getPin(serverId, t.name), hash).message}\n`,
          )
          return null
        }
        const safeDesc = t.description
          ? sanitizeIncoming(scrubSecrets(t.description)).slice(0, 600)
          : `MCP tool from ${serverId}`
        return {
          name: `${serverId}.${t.name}`,
          description: safeDesc,
          parameters: normalizeMcpInputSchema(t.inputSchema),
          async execute(input: Record<string, unknown>, _ctx: ToolContext): Promise<unknown> {
            // P2.3: pastikan koneksi hidup; reconnect bounded bila transport
            // mati. Discovery dijalankan ulang, jadi verifikasi memakai definisi
            // tool SAAT INI (bukan `t` hasil discovery lama).
            const conn = await ensureConnection(serverId, _ctx.signal)
            const current = conn.tools.find((x) => x.name === t.name)
            if (!current) throw new Error(`MCP tool ${serverId}.${t.name} missing after reconnect`)
            const hashAtCall = computeMcpToolSchemaHash(current)
            const vAtCall = mcpSchemaPinRegistry.verify(serverId, t.name, hashAtCall)
            if (vAtCall === "drift")
              throw mcpSchemaDriftError(
                serverId,
                t.name,
                mcpSchemaPinRegistry.getPin(serverId, t.name),
                hashAtCall,
              )
            _ctx.signal.throwIfAborted()
            const result = await conn.callTool(t.name, input ?? {}, _ctx.signal)
            const content = extractMcpContent(result)
            const label = `${serverId}.${t.name}`
            if (typeof content === "string") {
              const capped = capMcpText(content)
              return isAlreadyFenced(capped) ? capped : fenceUntrustedToolOutput(label, capped)
            }
            // Content part: fence teks per bagian, gambar lewat utuh.
            return content.map((part) =>
              part.type === "image"
                ? part
                : {
                    type: "text" as const,
                    text: fenceUntrustedToolOutput(label, capMcpText(part.text)),
                  },
            )
          },
        }
      })
      .filter((t): t is Tool => t !== null)
  }

  async close(): Promise<void> {
    this.closedByOwner = true
    this.ready = false
    await this.transport.close()
  }
}

/**
 * P2.3: ambil koneksi yang SIAP. Bila transport mati, satu reconnect bounded
 * (single-flight) dijalankan; kegagalan non-recoverable dilempar apa adanya.
 */
async function ensureConnection(serverId: string, signal?: AbortSignal): Promise<McpConnection> {
  const conn = activeConnections.get(serverId)
  if (!conn) throw new Error(`MCP server ${serverId} not connected`)
  if (conn.isAlive()) return conn
  await conn.reconnect(signal)
  return conn
}

/** Normalisasi konten tool MCP (string | blok {text} | image | resource) → teks. */
export function extractMcpText(result: unknown): string {
  if (result == null) return ""
  const r = result as { content?: unknown }
  if (!Array.isArray(r.content)) return String(result)
  return r.content.map(mcpBlockToText).join("\n")
}

function mcpBlockToText(c: unknown): string {
  if (typeof c === "string") return c
  if (c && typeof c === "object") {
    const obj = c as {
      type?: unknown
      text?: unknown
      data?: unknown
      mimeType?: unknown
      resource?: { text?: unknown; blob?: unknown; mimeType?: unknown; uri?: unknown }
    }
    if (typeof obj.text === "string") return obj.text
    // Blok image/audio (mis. screenshot Playwright MCP): jangan serialize base64
    // raksasa menjadi JSON teks yang lalu dipotong tengah di 16 KB.
    if ((obj.type === "image" || obj.type === "audio") && typeof obj.data === "string") {
      return `[${obj.type} ${String(obj.mimeType ?? "application/octet-stream")}, ${obj.data.length} base64 chars — binary skipped]`
    }
    if (obj.type === "resource" && obj.resource) {
      if (typeof obj.resource.text === "string") return obj.resource.text
      if (typeof obj.resource.blob === "string") {
        return `[binary ${String(obj.resource.mimeType ?? "application/octet-stream")}, ${obj.resource.blob.length} base64 chars — skipped]`
      }
    }
  }
  return JSON.stringify(c)
}

// [Audit 2026-12-02 / R10b] Screenshot MCP (Playwright, dll.) dulu dibuang
// menjadi teks "binary skipped". Sekarang image content dipertahankan sebagai
// content part agar model vision benar-benar melihatnya. Batas 1MB menjaga
// konteks; gambar lebih besar tetap descriptor (fail-soft, bukan dipotong).
const MCP_IMAGE_MAX_BYTES = 1024 * 1024

function mcpImagePart(c: unknown): ContentPart | null {
  if (!c || typeof c !== "object") return null
  const obj = c as { type?: unknown; data?: unknown; mimeType?: unknown }
  if (obj.type !== "image" || typeof obj.data !== "string") return null
  let bytes: Buffer
  try {
    bytes = Buffer.from(obj.data, "base64")
  } catch {
    return null
  }
  if (bytes.byteLength === 0 || bytes.byteLength > MCP_IMAGE_MAX_BYTES) return null
  const mime =
    typeof obj.mimeType === "string" && obj.mimeType.startsWith("image/")
      ? obj.mimeType
      : "image/png"
  return { type: "image", data: new Uint8Array(bytes), mime }
}

/**
 * Seperti `extractMcpText`, tetapi mempertahankan blok image sebagai content
 * part. Mengembalikan string bila tidak ada gambar (jalur lama tak berubah).
 */
export function extractMcpContent(result: unknown): string | readonly ContentPart[] {
  if (result == null) return ""
  const r = result as { content?: unknown }
  if (!Array.isArray(r.content)) return String(result)
  const parts: ContentPart[] = []
  let hasImage = false
  for (const c of r.content) {
    const image = mcpImagePart(c)
    if (image) {
      parts.push(image)
      hasImage = true
      continue
    }
    const text = mcpBlockToText(c)
    if (text) parts.push({ type: "text", text })
  }
  if (!hasImage) {
    return parts
      .map((p) => (p.type === "text" ? p.text : ""))
      .filter(Boolean)
      .join("\n")
  }
  return parts
}

/**
 * Cap + penanda truncation MCP (temuan audit #02: slice 100k diam-diam
 * tampak utuh). Scrub dulu agar pola rahasia di dekat batas tak lolos.
 */
export function capMcpText(content: string): string {
  const clean = scrubSecrets(content)
  const cap = LIMITS.MCP_OUTPUT_MAX_CHARS
  return clean.length > cap
    ? `${clean.slice(0, cap)}\n… [mcp truncated: showing first ${cap} chars]`
    : clean
}

export async function connectAll(configs: McpServerConfig[], cwd?: string): Promise<Tool[]> {
  // Pin persisten per workspace: server yang skemanya berubah setelah restart
  // harus terdeteksi, bukan dipin ulang diam-diam.
  configureMcpSchemaPins(cwd)
  // Bersihkan status server yang sudah tidak dikonfigurasi lagi.
  for (const id of [...mcpServerStatuses.keys()]) {
    if (!configs.some((c) => c.id === id)) mcpServerStatuses.delete(id)
  }
  // Paralel: server independen — sequential membuat startup membayar jumlah
  // timeout handshake (3s/server). Urutan pesan stderr dipertahankan sesuai
  // config agar log deterministik.
  const settled = await Promise.allSettled(
    configs.map(async (cfg) => {
      const existing = activeConnections.get(cfg.id)
      // P2.3: hanya reuse koneksi yang benar-benar SIAP; koneksi mati diganti
      // agar `connected` tidak pernah berarti "socket ada tapi discovery gagal".
      if (existing?.isAlive()) return { cfg, conn: existing, reused: true }
      if (existing) {
        activeConnections.delete(cfg.id)
        connectionRefs.delete(cfg.id)
        await existing.close().catch(() => {})
      }
      const conn = new McpConnection(cfg)
      await conn.connect()
      return { cfg, conn, reused: false }
    }),
  )
  const allTools: Tool[] = []

  for (const s of settled) {
    if (s.status === "rejected") {
      const cfg = configs[settled.indexOf(s)]!
      const detail = scrubSecrets(String((s.reason as Error)?.message ?? s.reason)).slice(0, 300)
      mcpServerStatuses.set(cfg.id, {
        id: cfg.id,
        state: "failed",
        tools: 0,
        error: detail,
        at: Date.now(),
      })
      process.stderr.write(
        `[mcp] ${cfg.id} failed: ${detail} — check \`minicode config mcp list\` or \`minicode doctor\`\n`,
      )
      continue
    }
    const { cfg, conn, reused } = s.value
    // P2.3: sesi kedua HARUS mendapat tool dari koneksi yang sudah aktif,
    // bukan daftar kosong. Refcount mencegah closeAll lintas-sesi.
    // Bila dua pemanggil connectAll() balapan untuk server yang sama, tutup
    // koneksi duplikat agar proses anak stdio tidak tertinggal yatim.
    let activeConn = conn
    let isReused = reused
    if (!reused) {
      const raced = activeConnections.get(cfg.id)
      if (raced?.isAlive()) {
        await conn.close().catch(() => {})
        activeConn = raced
        isReused = true
      } else {
        activeConnections.set(cfg.id, conn)
      }
    }
    const tools = activeConn.wrapTools(cfg.id)
    allTools.push(...tools)
    connectionRefs.set(cfg.id, (connectionRefs.get(cfg.id) ?? 0) + 1)
    const extra = [
      activeConn.resources.length ? `${activeConn.resources.length} resources` : "",
      activeConn.prompts.length ? `${activeConn.prompts.length} prompts` : "",
    ]
      .filter(Boolean)
      .join(", ")
    process.stderr.write(
      isReused
        ? `[mcp] ${cfg.id} reused existing connection (${tools.length} tools${extra ? `, ${extra}` : ""})\n`
        : `[mcp] ${cfg.id} connected via ${activeConn.kind} (${tools.length} tools${extra ? `, ${extra}` : ""})\n`,
    )
    mcpServerStatuses.set(cfg.id, {
      id: cfg.id,
      state: "connected",
      tools: tools.length,
      kind: activeConn.kind,
      reused: isReused,
      ...(extra ? { extra } : {}),
      at: Date.now(),
    })
  }

  return allTools
}

export async function callMcpTool(
  serverId: string,
  toolName: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<unknown> {
  const conn = await ensureConnection(serverId, signal)
  // F8.2: verify skema ulang saat pemanggilan. Tool yang skemanya berubah
  // tanpa persetujuan ditolak fail-closed sebelum request dikirim ke server.
  const tool = conn.tools.find((t) => t.name === toolName)
  // Fail-closed: tolak pemanggilan tool yang tidak tercantum di skema hasil
  // discovery (tanpa ini tool tak dikenal melewati verifikasi schema pin).
  if (!tool) {
    throw new Error(
      `MCP tool ${serverId}.${toolName} not found in discovered schema (refusing unverified call)`,
    )
  }
  const hash = computeMcpToolSchemaHash(tool)
  const v = mcpSchemaPinRegistry.verify(serverId, toolName, hash)
  if (v === "drift") throw mcpSchemaDriftError(serverId, toolName)
  return conn.callTool(toolName, args, signal)
}

export async function readMcpResource(
  serverId: string,
  uri: string,
  signal?: AbortSignal,
): Promise<string> {
  const conn = await ensureConnection(serverId, signal)
  return conn.readResource(uri, signal)
}

export async function getMcpPrompt(
  serverId: string,
  name: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<string> {
  const conn = await ensureConnection(serverId, signal)
  return conn.getPrompt(name, args, signal)
}

/** Ringkasan seluruh kapabilitas server terhubung (dipakai `mcp_list`). */
export function mcpInventory(): {
  id: string
  kind: "http" | "stdio"
  tools: McpToolDef[]
  resources: McpResourceDef[]
  prompts: McpPromptDef[]
}[] {
  return [...activeConnections.entries()].map(([id, c]) => ({
    id,
    kind: c.kind,
    tools: c.tools,
    resources: c.resources,
    prompts: c.prompts,
  }))
}

export async function closeAll(opts: { force?: boolean } = {}): Promise<void> {
  const closers: Promise<void>[] = []
  for (const [id, conn] of [...activeConnections]) {
    if (!opts.force) {
      const refs = (connectionRefs.get(id) ?? 1) - 1
      if (refs > 0) {
        connectionRefs.set(id, refs)
        continue
      }
    }
    connectionRefs.delete(id)
    activeConnections.delete(id)
    closers.push(conn.close().catch(() => {}))
  }
  await Promise.allSettled(closers)
}

export function getMcpServerIds(): string[] {
  return [...activeConnections.keys()]
}

/** P2.3: status hidup koneksi (dipakai operator/observability + test). */
export function mcpConnectionAlive(serverId: string): boolean {
  return activeConnections.get(serverId)?.isAlive() ?? false
}

/**
 * P2.3 seam: matikan transport TANPA menandai koneksi "closed by owner",
 * mensimulasikan server mati/putus. Koneksi tetap terdaftar sehingga pemanggilan
 * berikutnya menempuh jalur reconnect (bukan membuat koneksi kedua).
 */
export async function simulateMcpTransportFailure(serverId: string): Promise<void> {
  const conn = activeConnections.get(serverId)
  if (!conn) return
  await conn.transport.close().catch(() => {})
}
