import { randomUUID } from "node:crypto"
import type { Tool } from "#minicore"
import type { ApprovalEventHook, ApprovalHookEvent } from "../presentation/events.ts"
import { sliceSafeChars } from "./context.ts"

// Tanya user di tengah run — untuk pilihan yang tidak bisa diputuskan model
// sendiri (ambiguitas kebutuhan, kredensial, "lanjut/tidak").
//
// DI seperti delegate_task: view pertanyaan di-inject dari composition root
// (cli/setup.ts), lapisan tool tidak mengimpor src/ui. Tanpa injeksi atau di
// luar TTY tool MENOLAK jalan (fail-closed) — model harus memilih default
// yang aman sendiri, bukan mengarang jawaban user.

export type AskTextOutcome = {
  answer: string | null
  reason?: "answered" | "declined" | "expired" | "cancelled"
}

export type AskTextFn = (
  question: string,
  options?: string[],
  signal?: AbortSignal,
) => Promise<string | null | AskTextOutcome>

export interface SetAskTextOptions {
  /**
   * Izinkan jalur interaktif non-TTY (mis. host daemon / desktop UI) yang
   * menyuntikkan bridge dialog eksplisit. Default `false` agar `exec`/`acp`/CI
   * tetap fail-closed.
   */
  allowNonTty?: boolean
}

let askTextFn: AskTextFn | undefined
let allowNonTtyAsk = false

export function setAskTextFn(fn: AskTextFn | undefined, opts?: SetAskTextOptions): void {
  askTextFn = fn
  allowNonTtyAsk = fn !== undefined && opts?.allowNonTty === true
}

// Hook observability Fase 1 (pola sama seperti setAskTextFn): pertanyaan dan
// hasilnya dilaporkan sebagai approval.requested/settled TANPA mengubah
// perilaku fail-closed tool. toolCallId absen di sini — ToolContext kernel
// tidak membawa id call sendiri, dan pertanyaan ini memang ditujukan ke user
// langsung, bukan gate atas tool lain.
let askApprovalHook: ApprovalEventHook | undefined

export function setAskApprovalHook(fn: ApprovalEventHook | undefined): void {
  askApprovalHook = fn
}

function emitAskApproval(e: ApprovalHookEvent): void {
  try {
    askApprovalHook?.(e)
  } catch {
    // Observability tak boleh menggagalkan tool.
  }
}

export interface ScopedAskUserDeps {
  askTextFn?: AskTextFn
  allowNonTty?: boolean
  onApproval?: ApprovalEventHook
}

function buildAskUserTool(resolveDeps: () => ScopedAskUserDeps): Tool {
  return {
    name: "ask_user",
    // v7.33 (wire contract): tag INTERACT (interaksi manusia, bukan sub-agent).
    description:
      "INTERACT: Ask the user a clarifying question mid-run and wait for the answer. Use sparingly — only when blocked on a decision you cannot safely make alone. Fails outside an interactive terminal.",
    parameters: {
      type: "object",
      properties: {
        question: { type: "string", description: "single, clear question (max 2000 chars)" },
        options: {
          type: "array",
          items: { type: "string" },
          description: "suggested choices (may be empty); empty answer cancels",
        },
      },
      required: ["question"],
      additionalProperties: false,
    },
    async execute({ question, options }, ctx) {
      ctx.signal.throwIfAborted()
      const deps = resolveDeps()
      const emit = (e: ApprovalHookEvent): void => {
        try {
          deps.onApproval?.(e)
        } catch {}
      }
      const q = sliceSafeChars(String(question ?? "").trim(), 2000)
      if (!q) throw new Error("question empty")
      const opts = Array.isArray(options)
        ? (options as unknown[]).map((o) => sliceSafeChars(String(o), 200)).slice(0, 8)
        : undefined
      // ID unik per pemanggilan, TIDAK bergantung counter modul: counter global
      // bertabrakan ketika beberapa sesi (atau beberapa turn yang di-replay)
      // berjalan di satu proses, sehingga approval.requested/settled dari sesi
      // berbeda bisa saling menimpa di reducer/adaptor. UUID menjamin keunikan
      // lintas sesi tanpa perlu menyentuh permission layer.
      const approvalId = `ap_${randomUUID()}`
      // Tanpa view ter-inject atau di luar TTY: tolak, jangan gantung.
      // Model harus melanjutkan dengan asumsi paling aman, bukan menunggu.
      const callInfo = { name: "ask_user", args: { question: q, options: opts } }
      if (!deps.askTextFn) {
        emit({ kind: "requested", approvalId, call: callInfo, via: "system" })
        emit({
          kind: "settled",
          approvalId,
          call: callInfo,
          outcome: { decision: "deny", by: "system", reason: "no-view" },
        })
        throw new Error("ask_user unavailable: no question view injected (headless run?)")
      }
      if (!process.stdin.isTTY && !deps.allowNonTty) {
        emit({ kind: "requested", approvalId, call: callInfo, via: "system" })
        emit({
          kind: "settled",
          approvalId,
          call: callInfo,
          outcome: { decision: "deny", by: "system", reason: "headless" },
        })
        throw new Error("ask_user unavailable: needs an interactive terminal")
      }
      emit({ kind: "requested", approvalId, call: callInfo, via: "prompt" })
      let answer: string | null
      let outcomeReason: AskTextOutcome["reason"]
      try {
        // v7.32: teruskan sinyal turn ke modal — abort memutus penungguan jawaban.
        const res = await deps.askTextFn(q, opts, ctx.signal)
        if (res !== null && typeof res === "object") {
          answer = res.answer
          outcomeReason = res.reason
        } else {
          answer = res
        }
      } catch (e) {
        const aborted = (e instanceof Error && e.name === "AbortError") || ctx.signal.aborted
        emit({
          kind: "settled",
          approvalId,
          call: callInfo,
          outcome: aborted
            ? { decision: "cancelled", by: "system", reason: "parent-aborted" }
            : { decision: "deny", by: "system", reason: "prompt-error" },
        })
        throw e
      }
      if (outcomeReason === "expired") {
        emit({
          kind: "settled",
          approvalId,
          call: callInfo,
          outcome: { decision: "deny", by: "system", reason: "idle-timeout" },
        })
        throw new Error("ask_user timed out (expired)")
      }
      if (outcomeReason === "cancelled") {
        emit({
          kind: "settled",
          approvalId,
          call: callInfo,
          outcome: {
            decision: "cancelled",
            by: "system",
            reason: ctx.signal.aborted ? "parent-aborted" : "parent-ended",
          },
        })
        throw new Error("ask_user cancelled (session closed)")
      }
      if (answer == null || !answer.trim()) {
        emit({
          kind: "settled",
          approvalId,
          call: callInfo,
          outcome: { decision: "deny", by: "user", reason: "declined" },
        })
        throw new Error("ask_user cancelled (empty answer)")
      }
      emit({
        kind: "settled",
        approvalId,
        call: callInfo,
        outcome: { decision: "allow", by: "user" },
      })
      return sliceSafeChars(answer.trim(), 4000)
    },
  }
}

/** Instans `ask_user` terikat per sesi (anti-konflik multi-session daemon). */
export function createAskUserTool(deps: ScopedAskUserDeps): Tool {
  return buildAskUserTool(() => deps)
}

export const askUserTool: Tool = buildAskUserTool(() => ({
  askTextFn,
  allowNonTty: allowNonTtyAsk,
  onApproval: emitAskApproval,
}))
