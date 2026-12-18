import type { Tool } from "#minicore"

// Hasil terstruktur akhir task — pengganti response_format:json_schema yang
// tidak didukung semua provider. Tanpa tool ini model "menyimpulkan" dalam
// teks bebas dan CLI (exec --json) harus menebak batas JSON dari prosa.
// State per proses cukup: satu run CLI = satu sesi (seperti todoSession).

/** Pertanyaan terstruktur saat agent butuh keputusan manusia di mode AUTO. */
export interface NeedsInput {
  question: string
  options?: string[]
  context?: string
}

/**
 * Instruksi prompt untuk mode mesin (`exec --json`).
 *
 * Kenapa perlu: audit 2026-12-14 menemukan `submit_result` dipanggil 0× dalam
 * 13 sesi meski tool-nya ada, sehingga pipeline CI hanya menerima prosa.
 * Deskripsi tool saja tidak cukup — kontrak output mesin harus dinyatakan di
 * system prompt agar model tahu bahwa hasil terstruktur itu wajib.
 */
export const MACHINE_RESULT_INSTRUCTION =
  "\n# Machine output\nWhen the task is finished, call `submit_result` once with the final structured JSON result (`result`, optional `summary`) — do not rely on prose alone. Use `result.blocked_on_user` instead when you need a human decision."

export interface SubmittedResult {
  result: unknown
  summary?: string
  /** Ada bila `result.blocked_on_user` valid: turn berakhir "needs_input". */
  needsInput?: NeedsInput
  at: number
}

const DEFAULT_SESSION_KEY = "__default__"
const submittedBySession = new Map<string, SubmittedResult>()
let latestSessionKey: string | null = null

// Batas sederhana: pertanyaan panjang tetap terbaca di TUI/daemon, tapi tidak
// bisa dipakai model untuk membanjiri transcript atau menulis pseudo-prompt.
const MAX_QUESTION_CHARS = 1000
const MAX_OPTION_CHARS = 200
const MAX_OPTIONS = 10
const MAX_CONTEXT_CHARS = 2000

const scopeKey = (sessionId?: string): string =>
  typeof sessionId === "string" && sessionId.length > 0 ? sessionId : DEFAULT_SESSION_KEY

/**
 * Validasi `result.blocked_on_user`. Fail-closed: bentuk salah = error tool,
 * bukan "seolah-olah bertanya" yang membuat turn berhenti tanpa pertanyaan.
 */
function parseNeedsInput(value: unknown): NeedsInput | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== "object" || Array.isArray(value))
    throw new Error("blocked_on_user must be an object {question, options?, context?}")
  const raw = value as { question?: unknown; options?: unknown; context?: unknown }
  const question = typeof raw.question === "string" ? raw.question.trim() : ""
  if (!question) throw new Error("blocked_on_user.question is required")
  if (question.length > MAX_QUESTION_CHARS)
    throw new Error(`blocked_on_user.question too long (max ${MAX_QUESTION_CHARS})`)
  let options: string[] | undefined
  if (raw.options !== undefined) {
    if (!Array.isArray(raw.options))
      throw new Error("blocked_on_user.options must be an array of strings")
    const cleaned = raw.options
      .map((o) => (typeof o === "string" ? o.trim() : ""))
      .filter((o) => o.length > 0)
    if (cleaned.length > MAX_OPTIONS)
      throw new Error(`blocked_on_user.options too many (max ${MAX_OPTIONS})`)
    for (const o of cleaned) {
      if (o.length > MAX_OPTION_CHARS)
        throw new Error(`blocked_on_user.options item too long (max ${MAX_OPTION_CHARS})`)
    }
    if (cleaned.length > 0) options = cleaned
  }
  const context =
    typeof raw.context === "string" && raw.context.trim()
      ? raw.context.trim().slice(0, MAX_CONTEXT_CHARS)
      : undefined
  return { question, ...(options ? { options } : {}), ...(context ? { context } : {}) }
}

export function getSubmittedResult(sessionId?: string): SubmittedResult | null {
  if (sessionId !== undefined) {
    return submittedBySession.get(scopeKey(sessionId)) ?? null
  }
  if (latestSessionKey !== null && submittedBySession.has(latestSessionKey)) {
    return submittedBySession.get(latestSessionKey) ?? null
  }
  return submittedBySession.get(DEFAULT_SESSION_KEY) ?? null
}

/** Pertanyaan terstruktur untuk operator (null bila turn tidak meminta input). */
export function getNeedsInput(sessionId?: string): NeedsInput | null {
  return getSubmittedResult(sessionId)?.needsInput ?? null
}

export function clearSubmittedResult(sessionId?: string): void {
  if (sessionId !== undefined) {
    const key = scopeKey(sessionId)
    submittedBySession.delete(key)
    if (latestSessionKey === key) latestSessionKey = null
    return
  }
  submittedBySession.clear()
  latestSessionKey = null
}

export const submitResultTool: Tool = {
  name: "submit_result",
  // v7.33 (wire contract): tag RESULT; kontrak findings dipertahankan.
  description:
    "RESULT: Submit the final structured result as a JSON object (call once when done; exec --json surfaces it verbatim). A result.findings array of {category, severity, summary, evidence?} is also surfaced as finding.detected events. When you need a human decision instead of guessing, include result.blocked_on_user = {question, options?, context?}: the turn ends cleanly as needs_input (not an error) and the operator sees the question.",
  parameters: {
    type: "object",
    properties: {
      result: {
        type: "object",
        additionalProperties: true,
        description:
          "final structured result (JSON object, not string); may include blocked_on_user {question, options?, context?}",
      },
      summary: { type: "string", description: "one-line summary for logs" },
    },
    required: ["result"],
    additionalProperties: false,
  },
  async execute({ result, summary }, ctx) {
    ctx.signal.throwIfAborted()
    if (!result || typeof result !== "object" || Array.isArray(result))
      throw new Error("result must be a JSON object")
    const needsInput = parseNeedsInput((result as { blocked_on_user?: unknown }).blocked_on_user)
    const s = typeof summary === "string" ? summary.slice(0, 300) : undefined
    const sid = scopeKey((ctx as unknown as { sessionId?: string }).sessionId)
    submittedBySession.set(sid, {
      result,
      ...(s ? { summary: s } : {}),
      ...(needsInput ? { needsInput } : {}),
      at: Date.now(),
    })
    latestSessionKey = sid
    const bytes = JSON.stringify(result).length
    const tail = needsInput
      ? ` — needs_input: ${needsInput.question.slice(0, 300)}${needsInput.options?.length ? ` [options: ${needsInput.options.join(" | ")}]` : ""}`
      : ""
    return `submitted (${bytes} bytes)${s ? `: ${s}` : ""}${tail}`
  },
}
