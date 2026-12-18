// Broker pertanyaan `ask_user` untuk konsumen interaktif daemon/desktop.
//
// Mirip `ApprovalBroker`, tanpa tabel persetujuan terpisah: menunggu jawaban
// user lewat RPC daemon (`ask.answer`), gagal tertutup (`null`) pada timeout,
// abort turn, atau shutdown daemon. Tanpa `console.*` / tanpa impor UI/CLI.

import { randomUUID } from "node:crypto"
import type { AskView, RefusalBody } from "./protocol.ts"
import { sanitizeIncoming, sanitizeLabel } from "./sanitize.ts"

const DEFAULT_ASK_TTL_MS = 120_000
const MAX_ASK_ANSWER_CHARS = 4_000

export interface AskRequestInput {
  sid: string
  question: string
  options?: string[]
  ttlMs?: number
  signal?: AbortSignal
}

export type AskSettleReason = "answered" | "declined" | "expired" | "cancelled"

export interface AskOutcome {
  answer: string | null
  reason: AskSettleReason
}

export interface AskBrokerDeps {
  propose: (view: AskView) => void
  onSettled?: (info: { askId: string; sid: string; reason: AskSettleReason }) => void
  warn?: (msg: string) => void
}

interface AskWaiter {
  view: AskView
  resolve: (outcome: AskOutcome) => void
  timer: ReturnType<typeof setTimeout> | null
}

/**
 * Menjembatani pemanggilan `ask_user` di sesi daemon non-TTY ke konsumen
 * desktop yang berhak menjawab (`approve` scope).
 */
export class AskBroker {
  readonly #deps: AskBrokerDeps
  readonly #waiters = new Map<string, AskWaiter>()

  constructor(deps: AskBrokerDeps) {
    this.#deps = deps
  }

  /** Catat pertanyaan terbuka, siarkan ke konsumen, dan tunggu jawaban/TTL. */
  async request(input: AskRequestInput): Promise<string | null> {
    return (await this.requestDetailed(input)).answer
  }

  /** Varian terstruktur agar pemanggil membedakan TTL expired vs batal oleh user. */
  async requestDetailed(input: AskRequestInput): Promise<AskOutcome> {
    if (input.signal?.aborted) return { answer: null, reason: "cancelled" }
    const sid = sanitizeLabel(input.sid, 120)
    if (!sid) return { answer: null, reason: "cancelled" }
    const question = sanitizeIncoming(input.question).trim().slice(0, 2_000)
    if (!question) return { answer: null, reason: "declined" }
    const options = input.options
      ?.map((o) => sanitizeIncoming(o).trim().slice(0, 200))
      .filter((o) => o.length > 0)
      .slice(0, 8)
    const now = Date.now()
    const ttl = Math.max(1_000, input.ttlMs ?? DEFAULT_ASK_TTL_MS)
    const askId = `ask_${randomUUID()}`
    const view: AskView = {
      askId,
      sid,
      question,
      ...(options && options.length > 0 ? { options } : {}),
      createdAt: now,
      expiresAt: now + ttl,
    }

    return new Promise<AskOutcome>((resolve) => {
      let settled = false
      let onAbort: (() => void) | undefined
      const finish = (ans: string | null, reason: AskSettleReason) => {
        if (settled) return
        settled = true
        this.#waiters.delete(askId)
        if (waiter.timer) clearTimeout(waiter.timer)
        if (input.signal && onAbort) input.signal.removeEventListener("abort", onAbort)
        try {
          this.#deps.onSettled?.({ askId, sid, reason })
        } catch {}
        resolve({ answer: ans, reason })
      }
      const waiter: AskWaiter = {
        view,
        resolve: (outcome) => finish(outcome.answer, outcome.reason),
        timer: null,
      }
      this.#waiters.set(askId, waiter)
      if (input.signal) {
        onAbort = () => finish(null, "cancelled")
        if (input.signal.aborted) {
          finish(null, "cancelled")
          return
        }
        input.signal.addEventListener("abort", onAbort, { once: true })
      }
      waiter.timer = setTimeout(() => finish(null, "expired"), ttl)
      waiter.timer.unref?.()
      try {
        this.#deps.propose(view)
      } catch (e) {
        this.#deps.warn?.(
          `[daemon] gagal menyiarkan ask_user: ${String((e as Error).message ?? e)}`,
        )
      }
    })
  }

  /** Selesaikan pertanyaan `askId` dengan jawaban teks atau `null` (batal). */
  answer(
    askId: string,
    answer: string | null,
    expectedSid?: string,
  ): { ok: true; view: AskView } | { ok: false; refusal: RefusalBody } {
    const waiter = this.#waiters.get(askId)
    if (!waiter) {
      return {
        ok: false,
        refusal: { code: "NOT_FOUND", message: `ask ${sanitizeLabel(askId, 64)} tidak ditemukan` },
      }
    }
    if (expectedSid && waiter.view.sid !== expectedSid) {
      return {
        ok: false,
        refusal: {
          code: "SESSION_MISMATCH",
          message: "pertanyaan bukan milik sesi yang disebut",
          detail: { actual: waiter.view.sid },
        },
      }
    }
    if (Date.now() >= waiter.view.expiresAt) {
      waiter.resolve({ answer: null, reason: "expired" })
      return {
        ok: false,
        refusal: { code: "APPROVAL_EXPIRED", message: `ask ${askId} sudah kedaluwarsa` },
      }
    }
    const clean =
      answer === null ? null : sanitizeIncoming(answer).trim().slice(0, MAX_ASK_ANSWER_CHARS)
    const finalAns = clean && clean.length > 0 ? clean : null
    waiter.resolve({ answer: finalAns, reason: finalAns !== null ? "answered" : "declined" })
    return { ok: true, view: waiter.view }
  }

  /** Daftar pertanyaan `ask_user` yang sedang menunggu jawaban. */
  listOpen(sid?: string): AskView[] {
    const out: AskView[] = []
    for (const w of this.#waiters.values()) {
      if (!sid || w.view.sid === sid) out.push(w.view)
    }
    return out
  }

  /** Batalkan semua pertanyaan `ask_user` milik satu sesi saat sesi ditutup/diganti. */
  cancelSession(sid: string): number {
    let n = 0
    for (const w of [...this.#waiters.values()]) {
      if (w.view.sid !== sid) continue
      w.resolve({ answer: null, reason: "cancelled" })
      n++
    }
    return n
  }

  /** Jumlah pertanyaan yang masih menunggu jawaban (gate watchdog kerja). */
  get pendingCount(): number {
    return this.#waiters.size
  }

  /** Batalkan semua waiter saat shutdown daemon. */
  shutdownAll(): number {
    const waiters = [...this.#waiters.values()]
    for (const w of waiters) w.resolve({ answer: null, reason: "cancelled" })
    return waiters.length
  }

  /** Adapter `AskTextFn` untuk disuntikkan ke sesi daemon non-TTY. */
  asAskTextFn(opts: {
    sid: () => string
  }): (question: string, options?: string[], signal?: AbortSignal) => Promise<AskOutcome> {
    return async (question, options, signal) => {
      const sid = opts.sid()
      if (!sid) return { answer: null, reason: "cancelled" }
      return this.requestDetailed({
        sid,
        question,
        ...(options ? { options } : {}),
        ...(signal ? { signal } : {}),
      })
    }
  }
}
