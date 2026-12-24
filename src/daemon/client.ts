// Klien IPC minimal (CLI `minicode daemon` + test). Sengaja di `src/`, bukan
// `cli/`: modul non-ui tak boleh impor `cli/`. Satu-satunya pembuktian liveness
// — `discover()` hanya "suspect"; `alive` lahir dari probe koneksi di sini
// (recency ≠ liveness).

import { connect, type Socket } from "node:net"
import { type DiscoveryResult, discover, readEndpoint } from "./discovery.ts"
import { encodeFrame, FrameDecoder } from "./framing.ts"
import {
  DAEMON_PROTOCOL,
  type DaemonStreamPhase,
  type InteractiveOp,
  type ServerMessage,
  type SubscribeFrom,
} from "./protocol.ts"

export interface ConnectTarget {
  host: string
  port: number
}

export type ClientEvent =
  | { kind: "message"; msg: ServerMessage }
  | { kind: "closed"; reason: string }
  | { kind: "protocol-error"; message: string }

export interface ProbeResult {
  alive: boolean
  reason: string
  target: ConnectTarget | null
  discovery: DiscoveryResult
}

/** Probe daemon: endpoint → TCP connect. Satu-satunya tempat yang boleh
 * menyatakan `alive: true` (bukan berdasar umur berkas). */
export async function probeDaemon(cwd?: string, timeoutMs = 800): Promise<ProbeResult> {
  const discovery = discover(cwd)
  if (!discovery.endpoint) {
    return {
      alive: false,
      reason: discovery.reason ?? "tidak ada endpoint",
      target: null,
      discovery,
    }
  }
  const target: ConnectTarget = { host: discovery.endpoint.host, port: discovery.endpoint.port }
  try {
    await openAndClose(target, timeoutMs)
    return { alive: true, reason: "probe koneksi berhasil", target, discovery }
  } catch (e) {
    return { alive: false, reason: String((e as Error).message ?? e), target, discovery }
  }
}

function connectTcp(target: ConnectTarget, timeoutMs: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const sock = connect({ host: target.host, port: target.port })
    let timer: ReturnType<typeof setTimeout> | undefined
    let settled = false
    const cleanup = () => {
      if (timer) clearTimeout(timer)
      sock.removeListener("connect", onConnect)
      sock.removeListener("error", onError)
    }
    const finish = (fn: () => void) => {
      if (settled) return
      settled = true
      cleanup()
      fn()
    }
    const onConnect = () => finish(() => resolve(sock))
    const onError = (error: Error) =>
      finish(() => {
        sock.destroy()
        reject(error)
      })
    sock.once("connect", onConnect)
    sock.once("error", onError)
    timer = setTimeout(() => {
      finish(() => {
        sock.destroy()
        reject(new Error(`daemon TCP connect timeout after ${timeoutMs} ms`))
      })
    }, timeoutMs)
    timer.unref?.()
  })
}

async function openAndClose(target: ConnectTarget, timeoutMs: number): Promise<void> {
  const sock = await connectTcp(target, timeoutMs)
  sock.destroy()
}

function withTimeout<T>(p: Promise<T>, ms: number, msg: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(msg)), ms)
    t.unref?.()
    p.then(
      (v) => {
        clearTimeout(t)
        resolve(v)
      },
      (e) => {
        clearTimeout(t)
        reject(e)
      },
    )
  })
}

export interface DaemonClientOptions {
  target: ConnectTarget
  capability: string
  consumer: string
  /** Batas waktu TCP sebelum handshake; gagal dan menutup socket bila tercapai. */
  connectTimeoutMs?: number
  helloTimeoutMs?: number
}

export class DaemonClient {
  readonly #sock: Socket
  readonly #decoder = new FrameDecoder()
  readonly #listeners = new Set<(e: ClientEvent) => void>()
  #closed = false
  welcome: Extract<ServerMessage, { t: "welcome" }> | null = null
  #pendingControl = new Map<string, (msg: ServerMessage) => void>()
  #pendingInteractive = new Map<string, (msg: ServerMessage) => void>()
  /** Fase stream per-sesi dari wire (`subscribed.phase`, lalu
   * `tail_marker.phase`) — badge replay→live tanpa menebak urutan pesan. */
  readonly #phases = new Map<string, DaemonStreamPhase>()

  private constructor(sock: Socket) {
    this.#sock = sock
    sock.on("data", (chunk: string | Buffer) => {
      let msgs: unknown[]
      try {
        // Framing butuh byte mentah; runtime dengan encoding bisa mengirim string.
        msgs = this.#decoder.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk)
      } catch (e) {
        this.#emit({ kind: "protocol-error", message: String((e as Error).message ?? e) })
        this.close("protocol-error")
        return
      }
      for (const raw of msgs) {
        if (!raw || typeof raw !== "object" || !("t" in raw)) continue
        if ((raw as { t?: unknown }).t === "event_batch") {
          const batch = raw as Extract<ServerMessage, { t: "event_batch" }>
          for (const item of batch.events) {
            this.#emit({
              kind: "message",
              msg: {
                t: "event",
                sid: batch.sid,
                consumer: batch.consumer,
                seq: item.seq,
                provenance: item.provenance,
                event: item.event,
              },
            })
          }
          continue
        }
        const msg = raw as ServerMessage
        // Latch fase stream per-sesi (dari wire, bukan tebakan).
        if (msg.t === "subscribed") this.#phases.set(msg.sid, msg.phase)
        else if (msg.t === "tail_marker") this.#phases.set(msg.sid, msg.phase)
        if (msg.t === "control_result") {
          const waiter = this.#pendingControl.get(msg.idem)
          if (waiter) {
            this.#pendingControl.delete(msg.idem)
            waiter(msg)
          }
        } else if (msg.t === "interactive_result") {
          const waiter = this.#pendingInteractive.get(msg.id)
          if (waiter) {
            this.#pendingInteractive.delete(msg.id)
            waiter(msg)
          }
        }
        this.#emit({ kind: "message", msg })
      }
    })
    sock.on("close", () => this.#markClosed("socket tertutup"))
    sock.on("error", (e) => this.#markClosed(String((e as Error).message ?? e)))
  }

  #markClosed(reason: string): void {
    if (this.#closed) return
    this.#closed = true
    this.#phases.clear()
    this.#emit({ kind: "closed", reason })
  }

  static async connect(opts: DaemonClientOptions): Promise<DaemonClient> {
    const sock = await connectTcp(opts.target, opts.connectTimeoutMs ?? 2_000)
    const client = new DaemonClient(sock)
    try {
      await client.hello(opts.capability, opts.consumer, opts.helloTimeoutMs ?? 2_000)
      return client
    } catch (error) {
      client.#abort("hello-failed")
      throw error
    }
  }

  on(fn: (e: ClientEvent) => void): () => void {
    this.#listeners.add(fn)
    return () => this.#listeners.delete(fn)
  }

  #emit(e: ClientEvent): void {
    for (const fn of [...this.#listeners]) {
      try {
        fn(e)
      } catch {
        // Listener yang melempar tidak boleh mematikan klien untuk yang lain.
      }
    }
  }

  #send(msg: unknown): void {
    if (this.#closed) return
    this.#sock.write(encodeFrame(msg))
  }

  #abort(reason: string): void {
    const wasClosed = this.#closed
    this.#closed = true
    this.#phases.clear()
    if (!this.#sock.destroyed) this.#sock.destroy()
    if (!wasClosed) this.#emit({ kind: "closed", reason })
  }

  async hello(
    capability: string,
    consumer: string,
    timeoutMs = 2_000,
  ): Promise<Extract<ServerMessage, { t: "welcome" }>> {
    let off = (): void => {}
    let timer: ReturnType<typeof setTimeout> | undefined
    const gotWelcome = new Promise<Extract<ServerMessage, { t: "welcome" }>>((resolve, reject) => {
      const finish = (fn: () => void): void => {
        if (timer) clearTimeout(timer)
        off()
        fn()
      }
      off = this.on((e) => {
        if (e.kind === "message") {
          if (e.msg.t === "welcome") {
            const welcome = e.msg as Extract<ServerMessage, { t: "welcome" }>
            finish(() => resolve(welcome))
          } else if (e.msg.t === "error") {
            const err = e.msg as Extract<ServerMessage, { t: "error" }>
            finish(() => reject(new Error(`${err.code}: ${err.message}`)))
          }
        } else if (e.kind === "closed") {
          finish(() => reject(new Error(`koneksi ditutup saat hello: ${e.reason}`)))
        }
      })
      timer = setTimeout(() => finish(() => reject(new Error("hello timeout"))), timeoutMs)
      timer.unref?.()
    })
    this.#send({ t: "hello", protocol: DAEMON_PROTOCOL, cap: capability, consumer })
    this.welcome = await gotWelcome
    return this.welcome
  }

  /** Tunggu pesan tertentu (untuk test & handshake berurutan). */
  next(pred: (m: ServerMessage) => boolean, timeoutMs = 3_000): Promise<ServerMessage> {
    return new Promise<ServerMessage>((resolve, reject) => {
      let done = false
      let timer: ReturnType<typeof setTimeout> | null = null
      const off = this.on((e) => {
        if (done) return
        if (e.kind === "message" && pred(e.msg)) {
          done = true
          if (timer) clearTimeout(timer)
          off()
          resolve(e.msg)
        }
      })
      timer = setTimeout(() => {
        if (done) return
        done = true
        // Lepas listener saat timeout agar tidak menumpuk di #listeners.
        off()
        reject(new Error("menunggu pesan timeout"))
      }, timeoutMs)
      timer.unref?.()
    })
  }

  subscribe(
    sid: string,
    from: SubscribeFrom,
    opts?: { snapshot?: boolean; batch?: boolean },
  ): void {
    this.#send({
      t: "subscribe",
      sid,
      from,
      consumer: this.welcome?.consumer ?? "",
      ...(opts?.snapshot === false ? { snapshot: false } : {}),
      ...(opts?.batch === true ? { batch: true } : {}),
    })
  }

  /** Berhenti berlangganan sesi agar event sesi lama tidak terus dikirim daemon saat pindah sesi. */
  unsubscribe(sid: string): void {
    this.#phases.delete(sid)
    this.#send({ t: "unsubscribe", sid })
  }

  /** Fase terakhir satu sesi (`replay` sebelum tail_marker, `live` sesudahnya);
   * `undefined` = belum subscribe. */
  phaseOf(sid: string): DaemonStreamPhase | undefined {
    return this.#phases.get(sid)
  }

  /**
   * Mapping eksplisit fase wire → provenance tampilan (`live`/`replay`). Kedua
   * kosakata sengaja terpisah (wire = asal event; tampilan = status rebuild),
   * jadi mapping ditulis eksplisit meski nilainya kebetulan sama.
   *
   * Badge memakai `provenanceMark` dari lapisan presentasi: replay → " [replay]",
   * live → tanpa badge.
   */
  streamProvenance(sid: string): "live" | "replay" | undefined {
    const phase = this.#phases.get(sid)
    if (phase === "replay") return "replay"
    if (phase === "live") return "live"
    return undefined
  }

  ack(sid: string, seq: number): void {
    this.#send({ t: "ack", sid, seq, consumer: this.welcome?.consumer ?? "" })
  }

  control(
    op: string,
    args: Record<string, unknown>,
    idem: string,
    timeoutMs = 3_000,
  ): Promise<Extract<ServerMessage, { t: "control_result" }>> {
    let cleanup = (): void => {}
    const waiter = new Promise<Extract<ServerMessage, { t: "control_result" }>>(
      (resolve, reject) => {
        const off = this.on((e) => {
          if (e.kind === "closed") {
            cleanup()
            reject(new Error(`koneksi ditutup: ${e.reason}`))
          }
        })
        cleanup = () => {
          off()
          this.#pendingControl.delete(idem)
        }
        this.#pendingControl.set(idem, (m) => {
          cleanup()
          resolve(m as Extract<ServerMessage, { t: "control_result" }>)
        })
      },
    )
    this.#send({ t: "control", op, idem, args, consumer: this.welcome?.consumer ?? "" })
    return withTimeout(waiter, timeoutMs, "control timeout").finally(cleanup)
  }

  interactive(
    op: InteractiveOp | string,
    args: Record<string, unknown>,
    id = `int-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    timeoutMs = 15_000,
  ): Promise<Extract<ServerMessage, { t: "interactive_result" }>> {
    if (this.#pendingInteractive.has(id)) {
      return Promise.reject(new Error(`interactive ID sudah pending: ${id}`))
    }
    let cleanup = (): void => {}
    const waiter = new Promise<Extract<ServerMessage, { t: "interactive_result" }>>(
      (resolve, reject) => {
        const off = this.on((e) => {
          if (e.kind === "closed") {
            cleanup()
            reject(new Error(`koneksi ditutup: ${e.reason}`))
          }
        })
        cleanup = () => {
          off()
          this.#pendingInteractive.delete(id)
        }
        this.#pendingInteractive.set(id, (m) => {
          cleanup()
          resolve(m as Extract<ServerMessage, { t: "interactive_result" }>)
        })
      },
    )
    this.#send({ t: "interactive", op, id, args, consumer: this.welcome?.consumer ?? "" })
    return withTimeout(waiter, timeoutMs, "interactive timeout").finally(cleanup)
  }

  ping(id: string): Promise<ServerMessage> {
    // Pasang penunggu sebelum kirim: balasan bisa mendahului listener.
    const waiter = this.next((m) => m.t === "pong" && m.id === id)
    this.#send({ t: "ping", id })
    return waiter
  }

  close(reason = "klien menutup"): void {
    if (this.#closed) return
    this.#send({ t: "goodbye" })
    this.#closed = true
    // Hapus fase saat socket tutup: klien tak boleh menampilkan "replay" untuk
    // stream mati.
    this.#phases.clear()
    try {
      this.#sock.end()
    } catch {
      this.#sock.destroy()
    }
    this.#emit({ kind: "closed", reason })
  }

  get closed(): boolean {
    return this.#closed
  }
}

/** Baca endpoint langsung (tanpa probe) — untuk diagnostik. */
export function readTarget(cwd?: string): ConnectTarget | null {
  const ep = readEndpoint(cwd)
  return ep ? { host: ep.host, port: ep.port } : null
}
