// Adaptor semantik lama → DomainEvent V2.1 (Fase 1).
//
// Kenapa berkas ini ada: kernel meng-emit event miskin (deny/unknown/validate
// tanpa event — executor.ts:44-73; abort/timeout kini `turn:interrupted` — session.ts);
// finalText dibuang UI; approval hanya callback). Berkas ini merekonstruksi
// lifecycle yang hilang TANPA mengubah kernel: deny dari step.results,
// turn-settle dari driver (noteRunSettled), approval dari hook permission.
//
// Aturan: aditif + read-only terhadap runtime. Jam (Date.now) dan counter
// HANYA di sini (tepi), bukan di reducer (Fase 3, murni). Semua handler
// dibungkus try/catch: observability tak boleh menggagalkan turn (pola yang
// sama dengan isolasi per-handler di events kernel). Dual-subscribe dengan
// sink lama — perilaku user NOL berubah pada Fase 1.

import { HIDDEN_TOOL_ACTION_HINT, HIDDEN_TOOL_MESSAGE_RE } from "../policy/tool-contract.ts"
import { type CanonicalAssignmentTable, decodeCanonicalAssignments } from "../task/assignment.ts"
import { classifyToolResult, denyReasonOf, summarizeArgs } from "../telemetry/trace.ts"
import { setActiveDelegateCallId } from "../tools/task.ts"
import { extractCommittedTodoStatuses, normalizeTodos } from "../tools/todo.ts"
import type {
  ApprovalEventHook,
  ApprovalHookEvent,
  ApprovalRequestedEvent,
  ApprovalSettledEvent,
  ArgsSummary,
  CancelReason,
  ChildSessionLink,
  ConsequenceFailureClass,
  ConsequenceNextAction,
  ConsequenceVerdict,
  DomainEvent,
  EventBusLike,
  FailCause,
  McpSchemaDrift,
  PlanStep,
  SemanticSeverity,
  TaskStatusDisplay,
  ToolIdentity,
  ToolOutcomeStatus,
  TurnSummary,
  VerificationDisplayVerdict,
} from "./events.ts"
import { EVENT_SCHEMA_VERSION } from "./events.ts"
import { type ContentStore, MAX_SECTION_CHARS } from "./store.ts"

/**
 * Ringkas pesan error provider sebelum disimpan ke `diagnostic.raised` durable:
 * halaman HTML penuh (mis. Cloudflare 502) diekstrak menjadi 1 baris status + judul
 * agar tidak membengkakkan `sessions.db` dan payload replay.
 */
export function compactDiagnosticMessage(raw: string, maxLen = 240): string {
  const trimmed = raw.trim()
  if (!trimmed) return "provider extension error"
  if (/<!doctype\s+html|<html\b|<head\b|<title>/i.test(trimmed)) {
    const tagStart = trimmed.indexOf("<")
    const prefix = tagStart > 0 ? trimmed.slice(0, tagStart).replace(/\s+/g, " ").trim() : ""
    const title = /<title>([^<]{1,160})<\/title>/i.exec(trimmed)?.[1]?.replace(/\s+/g, " ").trim()
    const h1 = /<h1[^>]*>([^<]{1,120})<\/h1>/i.exec(trimmed)?.[1]?.replace(/\s+/g, " ").trim()
    const summary = title || h1 || ""
    const combined =
      prefix && summary
        ? `${prefix.replace(/[:\s-]+$/, "")}: ${summary}`
        : summary ||
          prefix ||
          trimmed
            .replace(/<!--[\s\S]*?-->/g, " ")
            .replace(/<[^>]+>/g, " ")
            .replace(/\s+/g, " ")
            .trim()
    return (combined || "provider HTML error").slice(0, maxLen)
  }
  const single = trimmed.replace(/\s+/g, " ")
  return single.length > maxLen ? `${single.slice(0, maxLen - 1)}…` : single
}

export interface AdapterDiagnostics {
  eventsIn: number
  emitted: number
  deniedReconstructed: number
  turnsSettled: number
  approvals: number
  /** Terminal kedua untuk id sama / settle tanpa start / open yatim. */
  anomalies: number
  errors: number
  /** Forward anak tanpa pasangan delegate_task yang bisa ditebak (Fase 2). */
  orphanChild: number
  userMessages: number
  /** Bentuk execution rusak — event dilewati, bukan crash (Fase 2). */
  malformedExecution: number
}

export interface RunSettleInfo {
  /** ctl.signal.aborted (turn sendiri gugur). */
  aborted: boolean
  /** Signal parent (REPL/Ctrl+C) gugur — pemicu user. */
  parentAborted: boolean
}

export type TurnSummaryProvider = (input: {
  sessionId: string
  turnId: number
  fallback: TurnSummary
}) => TurnSummary

/**
 * PHASE 3B: resolves canonical task identity for a declared plan.
 *
 * Returns one canonical task id (`t<n>`) per declared step, positionally
 * aligned, or `null` where no canonical identity exists yet. The implementation
 * is expected to read the authoritative TaskStore; the adapter must never
 * resolve or allocate identity itself.
 */
export type TaskIdentityProvider = (input: {
  sessionId: string
  declared: readonly PlanStep[]
}) => readonly (string | null)[] | undefined

export interface PresentationAdapter {
  onEvent(handler: (e: DomainEvent) => void): () => void
  /** Dipanggil permission/ask_user via hook DI (bukan event bus). */
  publishApproval(e: ApprovalHookEvent): void
  noteUserMessage(info: { text: string; promptRef?: string; turnId?: number }): void
  /** Segmen ditutup karena step limit dan host melanjutkan task (bukan gagal). */
  noteTurnContinued(info: {
    stepLimit: number
    stepsUsed: number
    segmentIndex: number
    nextStepLimit: number
    turnId?: number
  }): void
  /**
   * Pertahankan `turnId` aktif pada `turn:started` berikutnya ketika driver
   * mengulang eksekusi transien dalam 1 logical turn yang sama, agar auto-retry
   * tidak membelah satu prompt menjadi beberapa turn duplikat di jurnal/UI.
   */
  continueCurrentTurn(): void
  /**
   * Tetapkan `turnId` kanonik logical turn berikutnya dari ledger host SEBELUM
   * `user.message` dan `session.run`. `turn:started` berikutnya memakai id ini,
   * bukan `e.turn` kernel yang bisa melompat setelah resume sesi lama, sehingga
   * prompt dan seluruh event turn tidak terpisah id (penyebab prompt hilang di
   * histori Desktop).
   */
  beginLogicalTurn(turnId: number): void
  /** Dipanggil driver (runOnce) saat session.run reject — kernel diam di sini. */
  noteRunSettled(error: unknown, info: RunSettleInfo): void
  noteFileChanged(info: {
    toolCallId: string
    paths: string[]
    journalSeq?: number
    checkpointId?: string
    sessionId?: string
    turnId?: number
  }): void
  noteTestCompleted(info: {
    toolCallId: string
    passed: number
    failed: number
    summary: string
    sessionId?: string
    turnId?: number
  }): void
  noteCheckpoint(info: { checkpointId: string; paths?: string[]; turnId?: number }): void
  /**
   * Terbitkan `plan.updated` dari daftar yang SUDAH dinormalisasi di domain
   * task (hasil rekonsiliasi pasca-verify), bukan dari argumen mentah.
   *
   * Dipakai jalur yang tidak melalui `todo_write` — reconcile setelah verify
   * selesai. Tanpa ini, file di disk sudah `blocked` sementara durable event
   * log masih berbunyi `completed`: dua bentuk kebenaran untuk satu state.
   */
  notePlanReconciled(info: { todos: readonly unknown[]; sessionId?: string; turnId?: number }): void
  /**
   * Terbitkan observasi verifikasi yang SUDAH durable di jurnal mutasi
   * (intent/terminal/VerificationRecord). Pemanggil (composition root)
   * membaca bukti dari jurnal; adaptor hanya memproyeksikan ke event
   * observasi. Tidak pernah mengubah status/history/lifecycle.
   */
  noteVerificationObserved(info: {
    toolCallId: string
    invocationId: string
    verdict: VerificationDisplayVerdict
    method: string
    observedAt: number
    sessionId?: string
    turnId?: number
    parentLink?: ChildSessionLink
  }): void
  /** F-CTRL-1: terbitkan `consequence.decided` dari keputusan ACE (policy). */
  noteConsequenceDecided(info: {
    verdict: ConsequenceVerdict
    failureClass: ConsequenceFailureClass
    nextAction: ConsequenceNextAction
    rationale: string
    newEvidenceSinceLastAttempt?: boolean
    turnId?: number
  }): void
  /** F-CTX-1: meter jendela konteks live (non-durable). */
  noteContextWindow(info: {
    usedTokens: number
    windowTokens: number
    percent?: number
    costUsd?: number
    providerModel?: string
    turnId?: number
  }): void
  /** F-CTX-2: pemotongan mi-stream yang durable (masuk transkrip). */
  noteContextCutoff(info: {
    reason: string
    usedTokens?: number
    windowTokens?: number
    turnId?: number
  }): void
  /** F-TASK-1: transisi status task kanonik + DAG. */
  noteTaskStatus(info: {
    taskId: string
    status: TaskStatusDisplay
    parentId?: string
    dependsOn?: string[]
    revision?: number
    verification?: { verdict: "passed" | "failed" | "unverified"; checkedAt: string }
    turnId?: number
  }): void
  setTurnSummaryProvider(provider: TurnSummaryProvider | undefined): void
  getDiagnostics(): AdapterDiagnostics
  dispose(): void
}

/** Parse SEKALI di sini — renderer dilarang mem-parse string (anti-pattern). */
export function parseQualifiedName(qualified: string): ToolIdentity {
  const q = String(qualified ?? "tool")
  const dot = q.indexOf(".")
  if (dot <= 0) return { origin: "builtin", name: q, qualified: q }
  return { origin: "mcp", namespace: q.slice(0, dot), name: q.slice(dot + 1), qualified: q }
}

function extractTarget(args: unknown): string | undefined {
  if (typeof args !== "object" || args === null) return undefined
  const a = args as Record<string, unknown>
  if (typeof a.path === "string" && a.path) return a.path
  const cmd = a.cmd ?? a.command
  if (typeof cmd === "string" && cmd) return `$ ${cmd}`
  if (typeof a.file === "string" && a.file) return a.file
  // v0.33: grep/glob dipanggil tanpa `path` (hanya `pattern`/`query`/`glob`).
  // Tanpa ini baris anak tampil sebagai `grep` polos — pengguna tak tahu
  // sedang mencari apa. Semua nilai diperlakukan sebagai teks tak terpercaya
  // dan dipangkas di pemanggil (truncateToWidth + sanitizeAnsiLine).
  for (const key of ["pattern", "query", "glob", "filePath"] as const) {
    const v = a[key]
    if (typeof v === "string" && v) return `${key}=${v}`
  }
  return undefined
}

function summarizeDelegatePrompt(rawPrompt: string): string | undefined {
  let clean = ""
  for (const ch of rawPrompt.slice(0, 320)) {
    const code = ch.codePointAt(0) ?? 0
    if (
      code === 0x1b ||
      code === 0x7f ||
      (code < 0x20 && ch !== "\t" && ch !== "\n" && ch !== "\r") ||
      (code >= 0x80 && code <= 0x9f)
    )
      continue
    clean += ch === "\n" || ch === "\r" ? "\n" : ch
  }
  const firstLine =
    clean
      .split("\n")
      .map((l) => l.replace(/^[\s>*#\-+\d.)\]]+/, "").trim())
      .find((l) => l.length > 0) ?? ""
  let text = firstLine
    .replace(/`/g, "")
    .replace(/^(?:please|tolong|mohon)\s+/i, "")
    .replace(
      /^(?:delegat(?:e|ing)(?:\s+task)?|delegasi(?:\s+tugas)?|sub[\s_-]*agents?|agen\s+sub)\s*(?:[:·\-–—]\s*|\s+)/i,
      "",
    )
    .replace(/\s+/g, " ")
    .trim()
  const cut = text.search(/[.!?](?:\s|$)|;\s/)
  if (cut >= 12) text = text.slice(0, cut).trim()
  // Prompt sintetis ultra-pendek ("x") dibiarkan tanpa intent supaya fallback lama aman.
  if (Array.from(text).length < 3) return undefined
  const chars = Array.from(text)
  if (chars.length <= 56) return text
  const clipped = chars.slice(0, 55).join("")
  const sp = clipped.lastIndexOf(" ")
  return `${(sp >= 24 ? clipped.slice(0, sp) : clipped).trimEnd()}…`
}

function extractIntent(args: unknown, toolName?: string): string | undefined {
  if (typeof args !== "object" || args === null) return undefined
  const a = args as Record<string, unknown>
  const delegateName =
    toolName === "delegate_task"
      ? typeof a.name === "string" && a.name.trim()
        ? a.name
        : typeof a.role === "string" && a.role.trim()
          ? a.role
          : typeof a.prompt === "string" && a.prompt.trim()
            ? summarizeDelegatePrompt(a.prompt)
            : undefined
      : undefined
  const raw = typeof a.label === "string" && a.label.trim() ? a.label : delegateName
  if (!raw) return undefined
  let clean = ""
  for (const ch of raw) {
    const code = ch.codePointAt(0) ?? 0
    if (
      code === 0x1b ||
      code === 0x7f ||
      (code < 0x20 && ch !== "\t") ||
      (code >= 0x80 && code <= 0x9f)
    )
      continue
    clean += ch === "\n" || ch === "\r" ? " " : ch
  }
  clean = clean.replace(/\s+/g, " ").trim()
  if (!clean) return undefined
  return clean.length > 80 ? `${Array.from(clean).slice(0, 79).join("")}…` : clean
}

function summarize(args: unknown, toolName?: string): ArgsSummary {
  const intent = extractIntent(args, toolName)
  return {
    target: extractTarget(args),
    ...(intent ? { intent } : {}),
    text: summarizeArgs(args),
  }
}

function firstLine(content: unknown, max: number): string {
  // [Audit 2026-12-01 / R10] Binary image: jangan String(Uint8Array)
  // (menghasilkan daftar byte); tampilkan deskriptor ringkas.
  if (content instanceof Uint8Array) return `[image ${content.byteLength} bytes]`
  // [Audit 2026-12-02 / R10b] Content part: ambil teks pertama / ringkas gambar.
  if (Array.isArray(content)) {
    const text = content
      .map((c) => {
        const p = c as { type?: unknown; text?: unknown; data?: unknown } | null
        if (p?.type === "text" && typeof p.text === "string") return p.text
        if (p?.type === "image") {
          const bytes = p.data instanceof Uint8Array ? p.data.byteLength : 0
          return `[image ${bytes} bytes]`
        }
        return ""
      })
      .filter(Boolean)
      .join(" ")
    return text.length > max ? `${text.slice(0, max)}…` : text
  }
  const s = typeof content === "string" ? content : String(content ?? "")
  const line = s.split("\n")[0] ?? ""
  return line.length > max ? `${line.slice(0, max)}…` : line
}

/** Ekstrak teks konten tool untuk store (string | content-block array | obj). */
function contentText(content: unknown): string {
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    return content
      .map((c) => {
        if (typeof c === "string") return c
        if (c && typeof c === "object" && "text" in c) {
          const t = (c as { text?: unknown }).text
          return typeof t === "string" ? t : ""
        }
        if (c && typeof c === "object" && (c as { type?: unknown }).type === "image") {
          const data = (c as { data?: unknown }).data
          return `[image ${data instanceof Uint8Array ? data.byteLength : 0} bytes]`
        }
        return ""
      })
      .filter(Boolean)
      .join("\n")
  }
  if (content && typeof content === "object" && "text" in content) {
    const t = (content as { text?: unknown }).text
    return typeof t === "string" ? t : ""
  }
  return ""
}

function isPermissionDenied(content: unknown): boolean {
  return classifyToolResult({ isError: true, content }) === "denied"
}

/** Compatibility fallback for persisted/extension results predating outcome typing. */
function isExitCodeFailure(content: unknown): boolean {
  const text = typeof content === "string" ? content : contentText(content)
  const t = text.trimStart()
  // v7.31: timeout/abort menghasilkan `exit null`/`exit unknown`, dan code_run
  // memakai `[TOOL_OUTCOME state=UNKNOWN reason=TIMEOUT …]` — semuanya adalah
  // kegagalan dengan efek tak diketahui, bukan `tool.completed`.
  return (
    /^exit (?:[1-9]\d*|null|unknown)\b/.test(t) || /^\[TOOL_OUTCOME[^\]]*state=UNKNOWN\b/.test(t)
  )
}

/**
 * `delegate_task` mengembalikan ringkasan kegagalan sebagai STRING biasa
 * (kontrak direct-call tetap byte-identik). Tanpa deteksi ini kernel mengira
 * delegasi gagal = sukses, ledger/ACP menyembunyikan kegagalan, dan auto-recap
 * mengirim "sub-agent finished" padahal anak timeout/max steps/gagal.
 * Pola ini mengunci awalan persis yang dipancarkan task.ts; jalur sukses
 * (`sub-agent (m) done: …`) sengaja TIDAK cocok.
 */
function isSubAgentFailureSummary(content: unknown): boolean {
  const text = typeof content === "string" ? content : contentText(content)
  return /^\[sub-agent (?:skipped|[^\]\n]*error)\]/.test(text.trimStart())
}

/**
 * Tool built-in yang disembunyikan WorkMode punya redaksi khusus dari kernel
 * (seam `hiddenToolMessage`). Ini BUKAN `unknown tool` biasa dan BUKAN salah
 * argumen — bedakan supaya model tidak retry buta (bukti: sesi 9f3fee62).
 */
function isModeHiddenTool(content: unknown): boolean {
  const text = typeof content === "string" ? content : contentText(content)
  return HIDDEN_TOOL_MESSAGE_RE.test(text.trimStart())
}

function mapToolFailCause(content: unknown): FailCause {
  if (isModeHiddenTool(content)) return "permission"
  const t = String(typeof content === "string" ? content : String(content ?? ""))
  if (/^\s*(unknown tool|invalid arguments)/i.test(t)) return "invalid"
  if (/max_steps|budget|context[\s\S]{0,20}exceed/i.test(t)) return "agent"
  // Sebab provider tak terdeteksi andal dari teks hasil tool — Fase 1 tidak
  // mengarangnya (documented gap; provider cause hanya dari AgentError turn).
  return "exec"
}

/**
 * F-TOOL-1: deteksi drift skema MCP dari marker error terstruktur
 * (`mcpSchemaDriftError` di `src/mcp/client.ts`) menjadi `McpSchemaDrift`
 * terstruktur — BUKAN string mentah. Balanced, bukan menebak teks bebas.
 */
function detectSchemaDrift(content: unknown): McpSchemaDrift | undefined {
  const text = typeof content === "string" ? content : contentText(content)
  const m = /MCP_SCHEMA_DRIFT_DETECTED:\s*tool\s+"([^"]+)\.([^"]+)"/.exec(text)
  if (!m) return undefined
  return { serverId: m[1]!, toolName: m[2]! }
}

/**
 * Runtime assert bentuk execution (Fase 2): cast `as unknown` di cli/tui.ts
 * menutupi payload rusak — adaptor tidak boleh crash, hanya lewati + counter.
 */
export function assertExecutionShape(e: unknown): e is {
  execution: {
    call: { id: string; name: string; args?: unknown }
    result?: {
      isError?: boolean
      content?: unknown
      outcome?: { status?: string; code?: string }
    }
  }
  forwardedChild?: string
} {
  if (typeof e !== "object" || e === null) return false
  const exec = (e as { execution?: unknown }).execution
  if (typeof exec !== "object" || exec === null) return false
  const call = (exec as { call?: unknown }).call
  if (typeof call !== "object" || call === null) return false
  const { id, name } = call as { id?: unknown; name?: unknown }
  return typeof id === "string" && id.length > 0 && typeof name === "string" && name.length > 0
}

export interface SubmittedFinding {
  findingId: string
  category: string
  severity: SemanticSeverity
  summary: string
  evidence: string[]
}

// Temuan hanya boleh lahir dari struktur eksplisit `submit_result`, bukan dari
// menebak teks bebas. Bentuk tak valid dilewati agar kontrak ketat.
const findingSeverities: readonly SemanticSeverity[] = ["info", "warning", "error", "critical"]
function cleanFindingText(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined
  const text = value.trim().replace(/\s+/g, " ")
  if (!text) return undefined
  return text.length > max ? `${text.slice(0, max)}…` : text
}
function cleanFindingEvidence(value: unknown): string[] {
  const items = Array.isArray(value) ? value : typeof value === "string" ? [value] : []
  const out: string[] = []
  for (const item of items.slice(0, 10)) {
    const text = cleanFindingText(item, 200)
    if (text) out.push(text)
  }
  return out
}
export function findingsFromSubmitResult(args: unknown, callId: string): SubmittedFinding[] {
  if (typeof args !== "object" || args === null || !callId) return []
  const result = (args as { result?: unknown }).result
  if (typeof result !== "object" || result === null) return []
  const raw = (result as { findings?: unknown }).findings
  if (!Array.isArray(raw)) return []
  const findings: SubmittedFinding[] = []
  for (const [index, item] of raw.slice(0, 5).entries()) {
    if (typeof item !== "object" || item === null) continue
    const value = item as {
      category?: unknown
      severity?: unknown
      summary?: unknown
      evidence?: unknown
    }
    const category = cleanFindingText(value.category, 80)
    const summary = cleanFindingText(value.summary, 500)
    if (!category || !summary) continue
    if (!findingSeverities.includes(value.severity as SemanticSeverity)) continue
    findings.push({
      findingId: `finding:${callId}:${index + 1}`,
      category,
      severity: value.severity as SemanticSeverity,
      summary,
      evidence: cleanFindingEvidence(value.evidence),
    })
  }
  return findings
}

export function createPresentationAdapter(
  source: EventBusLike,
  opts: {
    sessionId: string
    contentStore?: ContentStore
    /**
     * PHASE 3B: the single seam through which canonical task identity reaches
     * the plan. Given the owning session and the declared steps, return one
     * canonical task id per declared step, positionally aligned, or `null` for
     * one that has no canonical identity yet. Returning `undefined`, throwing,
     * or returning a mismatched length all mean "no canonical identity", and
     * the plan falls back to the positional legacy shape.
     *
     * The adapter deliberately does NOT implement this. Resolution belongs to
     * TaskStore, which is the sole allocator of task identity.
     */
    taskIdentityProvider?: TaskIdentityProvider
    initialSeq?: number
    initialTurn?: number
    initialTurnStartTs?: number
  },
): PresentationAdapter {
  const sessionId = opts.sessionId
  const contentStore = opts.contentStore
  const taskIdentityProvider = opts.taskIdentityProvider
  let seq = opts.initialSeq ?? 0
  let currentTurn = opts.initialTurn ?? 0
  let hasStartedTurn = (opts.initialSeq ?? 0) > 0 || (opts.initialTurn ?? 0) > 0
  let turnStartTs = opts.initialTurnStartTs ?? 0
  let turnSummaryProvider: TurnSummaryProvider | undefined
  let currentStep = 0
  let stepText = ""
  let stepTextTruncated = false
  let reasoningText = ""
  let reasoningTruncated = false
  let activeProviderAttempt: {
    id: number
    stepTextLength: number
    stepTextTruncated: boolean
    reasoningLength: number
    reasoningTruncated: boolean
  } | null = null
  const toolStarts = new Map<string, number>()
  const openTools = new Map<
    string,
    { name: string; parentLink?: ChildSessionLink; childSessionId?: string; label?: string }
  >()
  const terminalTools = new Set<string>()
  const openApprovals = new Map<string, boolean>()
  // Fase 2: pasangan sub-anak — FIFO call.id delegate_task yang started tapi
  // belum completed; map childSessionId → taut. Paralel (>1 pending) TIDAK
  // ditebak (§12: fallback tanpa-link, jangan atribusi salah).
  const pendingDelegateCalls: string[] = []
  const childLinks = new Map<string, ChildSessionLink>()
  // Pasangan EKSPLISIT dari hint `minicode:child-link`: parentToolCallId → anak.
  // Beda dari `pendingDelegateCalls` (heuristik FIFO): hint datang dari tool
  // yang tahu identitas induknya, jadi Parallel fan-out tak perlu ditebak.
  const delegateChildren = new Map<string, Set<string>>()
  // v7.40: finding inkremental dari satu child sering berbagi 24 char awal →
  // findingId benturan (override di reducer). Pakai counter monotonic per child.
  const childFindingSeq = new Map<string, number>()
  const counts = {
    ok: 0,
    failed: 0,
    denied: 0,
    cancelled: 0,
    denialReasons: new Map<string, number>(),
  }
  const handlers = new Set<(e: DomainEvent) => void>()
  const diag: AdapterDiagnostics = {
    eventsIn: 0,
    emitted: 0,
    deniedReconstructed: 0,
    turnsSettled: 0,
    approvals: 0,
    anomalies: 0,
    errors: 0,
    orphanChild: 0,
    userMessages: 0,
    malformedExecution: 0,
  }

  const publish = (e: DomainEvent): void => {
    diag.emitted++
    for (const h of [...handlers]) {
      try {
        h(e)
      } catch {
        diag.errors++
      }
    }
  }
  const base = (turnId: number, rootExecutionId?: string) => ({
    eventSeq: ++seq,
    ts: Date.now(),
    sessionId,
    turnId,
    v: EVENT_SCHEMA_VERSION,
    executionId: `exec_${Date.now()}:${rootExecutionId || ""}:${Math.random().toString(36).slice(2, 8)}`,
    ...(rootExecutionId ? { rootExecutionId } : {}),
  })
  /** Forward anak: sessionId DomainEvent = anak; parentLink bila sudah dipasangkan. */
  const childBase = (
    turnId: number,
    childId: string,
    parentLink?: ChildSessionLink,
    rootExecutionId?: string,
  ) => ({
    eventSeq: ++seq,
    ts: Date.now(),
    sessionId: childId,
    turnId,
    v: EVENT_SCHEMA_VERSION,
    ...(parentLink ? { parentLink } : {}),
    ...(rootExecutionId ? { rootExecutionId } : {}),
    parentExecutionId: `exec_${Date.now()}:${rootExecutionId || ""}:${Math.random().toString(36).slice(2, 8)}`, // PSEUDO-UPPER: actual parent will be set by caller
  })
  const reasoningRef = (): { toolCallId: string; idx: number; kind: "reasoning" } => ({
    toolCallId: `reasoning:${sessionId}:${currentTurn}`,
    idx: 0,
    kind: "reasoning",
  })
  const flushStepNarrative = (stepId: number): void => {
    if (!stepText) return
    const text = stepText
    const truncated = stepTextTruncated
    stepText = ""
    stepTextTruncated = false
    if (!text.trim()) return
    publish({
      ...base(currentTurn),
      type: "model.completed",
      turnId: currentTurn,
      stepId,
      text,
      truncated,
    })
  }
  const finishReasoning = (): void => {
    if (!reasoningText) return
    const ref = reasoningRef()
    if (contentStore) {
      try {
        contentStore.put(ref, reasoningText, {
          kind: "reasoning",
          stream: "stderr",
          truncated: reasoningTruncated,
        })
      } catch {
        diag.errors++
      }
    }
    publish({
      ...base(currentTurn),
      type: "reasoning.completed",
      turnId: currentTurn,
      truncated: reasoningTruncated,
      expandRef: ref,
    })
    reasoningText = ""
    reasoningTruncated = false
    activeProviderAttempt = null
  }
  // Pemetaan task domain → plan presentational. Sengaja memakai
  // `normalizeTodos` (pemilik semantik domain) alih-alih memetakan status
  // sendiri: dua normalizer independen pasti bisa berbeda pendapat (mis. 2 item
  // `in_progress` → file menyimpan satu `in_progress`, adaptor lama poked dua
  // `active`), dan yang tampil ke manusia/mesin adalah adaptor.
  //
  // `normalizeTodos` juga menerapkan kebijakan completion, jadi plan mencerminkan
  // keputusan blocked yang sama dengan file.
  // PHASE 3B - two identities, one authority.
  //
  // `stepId` below is a POSITIONAL label and is not identity. Canonical identity
  // is `taskId`, and it is NEVER computed here: the adapter must not allocate or
  // resolve task identity, so it cannot even express a `t<n>`. Identity arrives
  // only through the injected `taskIdentityProvider`, the single seam through
  // which TaskStore authority reaches the plan.
  //
  // With no provider injected - the production case today, see the boundary note
  // in PHASE-3B-PLAN-PIPELINE-RECOVERY-REPORT.md - behaviour is identical to
  // before this change: positional `stepId`, no `payloadVersion`. Presentation
  // stays an observation, never an authority.
  const planFromTodos = (
    args: unknown,
    ownerSessionId: string,
    /**
     * PHASE 4A.4A - the canonical assignment produced by the SAME todo_write
     * operation, already decoded off that call's own result. Optional: absent
     * whenever the operation produced no assignment (legacy all-id-less payload,
     * truncated result, foreign session), and every one of those cases must fall
     * back to the legacy positional shape rather than claim `v2`.
     */
    assignment?: CanonicalAssignmentTable,
    resultContent?: unknown,
  ):
    | {
        steps: PlanStep[]
        status: "open" | "completed" | "cancelled"
        /** True only when EVERY step resolved to a canonical taskId. */
        canonical: boolean
      }
    | undefined => {
    if (typeof args !== "object" || args === null) return undefined
    const raw = (args as { todos?: unknown }).todos
    if (!Array.isArray(raw) || raw.length === 0) return undefined
    let list: ReturnType<typeof normalizeTodos>
    try {
      list = normalizeTodos(raw)
    } catch {
      return undefined
    }
    if (list.length === 0) return undefined
    const committed = extractCommittedTodoStatuses(resultContent, list.length)
    const steps: PlanStep[] = list.map((t, i) => {
      const effectiveStatus = committed?.[i] ?? t.status
      return {
        stepId: String(i + 1),
        // PHASE 4A.4 - the declared id is passed to the resolver as a HINT only. It
        // is kept on the step solely when TaskStore confirms that row exists for
        // this session; otherwise it is stripped below, so an unverified id can
        // never appear on a published plan.
        ...(t.taskId ? { taskId: t.taskId } : {}),
        title: t.content,
        status:
          effectiveStatus === "completed" ||
          effectiveStatus === "cancelled" ||
          effectiveStatus === "blocked"
            ? effectiveStatus
            : effectiveStatus === "in_progress"
              ? "active"
              : "pending",
      }
    })
    const status = steps.every((step) => step.status === "completed")
      ? "completed"
      : steps.every((step) => step.status === "cancelled")
        ? "cancelled"
        : "open"

    // Resolve identity through the seam only. A provider that throws, returns
    // the wrong length, or leaves any entry unresolved yields the legacy
    // positional plan. A partially-identified v2 event is never emitted: that
    // would falsely claim the event is taskId-based.
    //
    // PHASE 4A.4A - an assignment from THIS operation is the strongest identity
    // evidence available: it is the committed result of the transaction that
    // created the row, not a later lookup and not a re-query. It is accepted only
    // when it is exactly as long as the declaration AND never contradicts an id
    // the model actually declared. A mismatch means the assignment is stale or
    // belongs to another operation, and is rejected outright.
    //
    // Every rejection falls through to the provider path, which itself refuses
    // partial resolution - so no failure mode in this block can yield `v2`.
    let canonical = false
    const table = assignment
    let assigned = false
    if (table && table.length > 0 && table.length === steps.length) {
      const declaredIds = list.map((t) => t.taskId)
      let consistent = true
      for (let i = 0; i < table.length; i++) {
        const claimed = declaredIds[i]
        const a = table[i]
        if (!a || (claimed !== undefined && claimed !== a.taskId)) {
          consistent = false
          break
        }
      }
      if (consistent) {
        steps.forEach((step, i) => {
          const a = table[i]
          if (!a) return
          step.taskId = a.taskId
          step.ordinal = i
        })
        canonical = true
        assigned = true
      }
    }
    if (!assigned && taskIdentityProvider) {
      let resolved: readonly (string | null)[] | undefined
      try {
        resolved = taskIdentityProvider({ sessionId: ownerSessionId, declared: steps })
      } catch {
        resolved = undefined
      }
      if (resolved && resolved.length === steps.length) {
        const ids = resolved.map((id) => (typeof id === "string" && id.length > 0 ? id : null))
        if (ids.every((id) => id !== null)) {
          steps.forEach((step, i) => {
            step.taskId = ids[i] as string
            step.ordinal = i
          })
          canonical = true
        } else {
          // Not fully resolved: drop every unconfirmed hint so this plan stays
          // purely positional rather than advertising identity nobody verified.
          for (const step of steps) delete step.taskId
        }
      } else {
        for (const step of steps) delete step.taskId
      }
    }

    return { steps, status, canonical }
  }

  const markTerminal = (id: string): boolean => {
    if (terminalTools.has(id)) {
      diag.anomalies++
      return false
    }
    // v7.41 (audit rendering #4): toolCallId = UUID unik, tak pernah recur →
    // Set ini murni retensi. Batasi seperti reducer (4096) dengan eviksi FIFO
    // supaya sesi panjang tak bocor memori. Dedup untuk id yang masih relevan
    // tetap benar (id lama yang ter-eviksi tak mungkin muncul lagi).
    const CAP = 4096
    const trimMap = <K, V>(map: Map<K, V>) => {
      while (map.size > CAP) {
        const k = map.keys().next().value
        if (k === undefined) break
        map.delete(k)
      }
    }
    if (terminalTools.size >= CAP) {
      const oldest = terminalTools.values().next().value
      if (oldest !== undefined) terminalTools.delete(oldest)
    }
    terminalTools.add(id)
    openTools.delete(id)
    toolStarts.delete(id)
    trimMap(childLinks)
    trimMap(delegateChildren)
    trimMap(childFindingSeq)
    return true
  }

  const noteDelegateStarted = (callId: string, name: string, forwarded?: string): void => {
    // Forward anak tidak mendaftar sebagai induk; hanya call parent asli.
    if (forwarded) return
    if (name === "delegate_task") {
      pendingDelegateCalls.push(callId)
      // Kernel memancarkan event ini sinkron SEBELUM tool.execute. Menimpa
      // penunjuk aktif di sini menjamin setiap delegasi (termasuk paralel)
      // menangkap id induknya sendiri di awal execute — bukan id terakhir.
      setActiveDelegateCallId(callId, sessionId)
    }
  }

  const noteDelegateSettled = (callId: string, name: string, forwarded?: string): void => {
    if (forwarded) return
    if (name !== "delegate_task") return
    const i = pendingDelegateCalls.indexOf(callId)
    if (i >= 0) pendingDelegateCalls.splice(i, 1)
  }

  /**
   * Daftarkan tautan EKSPLISIT dari hint tool. Idempoten: hint bisa tiba
   * berulang (retry) dan event lanjutan boleh menyempurnakan runId/label.
   */
  const registerExplicitChildLink = (
    childId: string,
    parentToolCallId: string,
    runId?: string,
    label?: string,
  ): ChildSessionLink => {
    let link = childLinks.get(childId)
    if (!link) {
      link = {
        parentToolCallId,
        childSessionId: childId,
        parentSessionId: sessionId,
        ...(runId ? { runId } : {}),
        ...(label ? { label } : {}),
      }
      childLinks.set(childId, link)
    } else {
      // Hint adalah sumber kebenaran identitas induk: bila heuristik lama
      // lebih dulu membuat taut (satu pending), koreksi ke id sebenarnya.
      link.parentToolCallId = parentToolCallId
      if (runId && !link.runId) link.runId = runId
      if (label && !link.label) link.label = label
    }
    let children = delegateChildren.get(parentToolCallId)
    if (!children) {
      children = new Set()
      delegateChildren.set(parentToolCallId, children)
    }
    children.add(childId)
    return link
  }

  /**
   * Pasangkan forward anak dengan induk. Prioritas: (1) taut eksplisit dari
   * hint tool, (2) fallback lama tepat SATU pending (jalur legacy/headless),
   * (3) nol/>1 = orphan — jangan menebak pasangan paralel.
   */
  const resolveChildLink = (
    childId: string,
    runId?: string,
    label?: string,
  ): ChildSessionLink | undefined => {
    const hit = childLinks.get(childId)
    if (hit) {
      // F-AGENT-1: completed may carry the runId too; fill it if the started
      // event predated the enrichment (defensive backfill, idempotent).
      if (runId && !hit.runId) hit.runId = runId
      if (label && !hit.label) hit.label = label
      return hit
    }
    if (pendingDelegateCalls.length !== 1) {
      diag.orphanChild++
      return undefined
    }
    const link: ChildSessionLink = {
      parentToolCallId: pendingDelegateCalls[0]!,
      childSessionId: childId,
      parentSessionId: sessionId,
      ...(runId ? { runId } : {}),
      ...(label ? { label } : {}),
    }
    childLinks.set(childId, link)
    return link
  }

  const extractForward = (e: unknown): string | undefined => {
    const f = (e as { forwardedChild?: unknown } | null)?.forwardedChild
    return typeof f === "string" && f ? f : undefined
  }

  /** F-AGENT-1: id Run anak dari event forward (dipasang delegate_task). */
  const extractForwardRunId = (e: unknown): string | undefined => {
    const r = (e as { childRunId?: unknown } | null)?.childRunId
    return typeof r === "string" && r ? r : undefined
  }

  /** Label manusiawi anak dari event forward; absen = jalur lama. */
  const extractForwardLabel = (e: unknown): string | undefined => {
    const l = (e as { childLabel?: unknown } | null)?.childLabel
    return typeof l === "string" && l ? l : undefined
  }

  const cascadeOpenTools = (reason: CancelReason): void => {
    for (const [id, meta] of openTools) {
      if (!markTerminal(id)) continue
      // Tool anak tidak menghitung ke tally turn parent (1 baris delegasi).
      if (!meta.childSessionId) counts.cancelled++
      const sid = meta.childSessionId
      if (sid && meta.parentLink) {
        publish({
          ...childBase(currentTurn, sid, meta.parentLink),
          type: "tool.cancelled",
          toolCallId: id,
          reason,
          outcome: "cancelled",
        })
      } else {
        publish({
          ...base(currentTurn),
          type: "tool.cancelled",
          toolCallId: id,
          reason,
          outcome: "cancelled",
        })
      }
    }
  }

  const closeOpenApprovals = (): void => {
    for (const approvalId of openApprovals.keys()) {
      openApprovals.delete(approvalId)
      publish({
        ...base(currentTurn),
        type: "approval.settled",
        approvalId,
        outcome: { decision: "cancelled", by: "system", reason: "parent-ended" },
      })
    }
  }

  const turnSummary = (): TurnSummary => {
    const fallback: TurnSummary = {
      toolsOk: counts.ok,
      toolsFailed: counts.failed,
      toolsDenied: counts.denied,
      toolsCancelled: counts.cancelled,
      toolsInterrupted: 0,
      filesChanged: 0,
      ...(counts.denialReasons.size > 0
        ? { denialReasons: Object.fromEntries(counts.denialReasons) }
        : {}),
      durationMs: Math.max(0, Date.now() - turnStartTs),
    }
    return turnSummaryProvider?.({ sessionId, turnId: currentTurn, fallback }) ?? fallback
  }

  const resetTurnCounters = (): void => {
    counts.ok = 0
    counts.failed = 0
    counts.denied = 0
    counts.cancelled = 0
    counts.denialReasons.clear()
  }

  const unsubs: (() => void)[] = []
  // [F-TYPE-1] `any` dikesampingkan. Payload tiap call-site sudah dianotasi
  // (lihat 9 pemanggil di bawah); `sub` generik menjaga anotasi itu — E diinfer
  // dari handler — sementara bus kernel tetap `unknown` di tepi (EventBusLike.on).
  // Satu-satunya cast `e as E` menandai perpindahan unknown → bentuk yang
  // dideklarasikan call-site (bukan lagi melunturkan semuanya ke `any`).
  const sub = <E = unknown>(type: string, fn: (e: E) => void): void => {
    try {
      unsubs.push(
        source.on(type, (e: unknown) => {
          diag.eventsIn++
          try {
            fn(e as E)
          } catch {
            diag.errors++
          }
        }),
      )
    } catch {
      diag.errors++
    }
  }

  let reuseCurrentTurnOnNextStart = false
  let preassignedTurnOnNextStart = false

  sub("turn:started", (e: { turn?: unknown }) => {
    // Turn baru dengan tool yatim = anomali (kernel men-settle semua sebelum
    // selesai, kecuali abort yang lewat noteRunSettled): tutup paksa + hitung.
    if (openTools.size > 0) {
      diag.anomalies++
      cascadeOpenTools("parent-ended")
    }
    if (preassignedTurnOnNextStart) {
      // Host sudah menetapkan id logical turn (ledger). Pakai apa adanya; jangan
      // percaya `e.turn` kernel yang bisa melompat karena sisa `turns` legacy.
      preassignedTurnOnNextStart = false
      reuseCurrentTurnOnNextStart = false
      hasStartedTurn = true
    } else if (reuseCurrentTurnOnNextStart && hasStartedTurn) {
      reuseCurrentTurnOnNextStart = false
      currentStep = 0
      stepText = ""
      stepTextTruncated = false
      reasoningText = ""
      reasoningTruncated = false
      activeProviderAttempt = null
      return
    } else {
      reuseCurrentTurnOnNextStart = false
      // Sesi yang baru saja gagal me-rollback `state.turnCount` di kernel sehingga turn
      // berikutnya tetap memancarkan `e.turn` lama. Jaga `turnId` tetap monoton naik.
      const reported = typeof e?.turn === "number" ? e.turn : undefined
      if (!hasStartedTurn) {
        currentTurn = reported ?? currentTurn
        hasStartedTurn = true
      } else {
        currentTurn = reported !== undefined && reported > currentTurn ? reported : currentTurn + 1
      }
    }
    currentStep = 0
    stepText = ""
    stepTextTruncated = false
    reasoningText = ""
    reasoningTruncated = false
    activeProviderAttempt = null
    turnStartTs = Date.now()
    resetTurnCounters()
    publish({
      ...base(currentTurn),
      type: "turn.started",
      turnId: currentTurn,
      promptRef: `turn:${currentTurn}`,
    })
  })

  sub("turn:completed", (e: { result?: unknown }) => {
    reuseCurrentTurnOnNextStart = false
    stepText = ""
    stepTextTruncated = false
    const r = (e?.result ?? {}) as { finalText?: unknown }
    const text = typeof r.finalText === "string" ? r.finalText : ""
    finishReasoning()
    if (text) {
      publish({
        ...base(currentTurn),
        type: "model.completed",
        turnId: currentTurn,
        text,
        truncated: false,
      })
    }
    publish({
      ...base(currentTurn),
      type: "result.produced",
      turnId: currentTurn,
      resultId: `result:${sessionId}:${currentTurn}`,
      status: "completed",
      summary: firstLine(text, 200) || "turn completed",
    })
    diag.turnsSettled++
    publish({
      ...base(currentTurn),
      type: "turn.completed",
      turnId: currentTurn,
      summary: turnSummary(),
    })
  })

  sub("step:started", (e: { step?: { index?: unknown; total?: unknown } }) => {
    if (typeof e?.step?.index !== "number") return
    currentStep = e.step.index
    // Simpan narasi model step ini ke store durable SEBELUM tool berjalan agar
    // narasi antar-step tidak hilang setelah kompaksi atau saat pindah sesi.
    flushStepNarrative(currentStep)
    // Kernel hanya membawa `index` (0-based). `total` dibaca apa adanya bila
    // suatu jalur menyediakannya; absen = UI tampilkan "step N" tanpa pecahan.
    // Event DURABLE: seq naik → cache snapshot UI ter-invalidasi saat step baru.
    const total = typeof e.step.total === "number" ? e.step.total : undefined
    const n = currentStep + 1
    publish({
      ...base(currentTurn),
      type: "step.started",
      step: currentStep,
      ...(total !== undefined ? { total } : {}),
      // Label netral (bukan i18n) — UI menghitung ulang dari step/total via t().
      label: total !== undefined ? `step ${n}/${total}` : `step ${n}`,
    })
  })

  sub("step:completed", (e: { step?: { results?: unknown } }) => {
    const results = Array.isArray(e?.step?.results)
      ? (e.step.results as Record<string, unknown>[])
      : []
    // Rekonstruksi yang hilang: kernel tidak meng-emit execution:* untuk call
    // yang gagal di gate (executor.ts:44-73) dan untuk hasil sintetis executor
    // (pairToolResults/loop-catch) — satu-satunya jejak adalah results.
    for (const r of results) {
      const id = typeof r.toolCallId === "string" ? r.toolCallId : undefined
      if (!id || terminalTools.has(id) || !r.isError) continue
      if (isPermissionDenied(r.content)) {
        terminalTools.add(id)
        openTools.delete(id)
        const denyReason = denyReasonOf({ isError: true, content: r.content }) ?? "unknown"
        counts.denied++
        counts.denialReasons.set(denyReason, (counts.denialReasons.get(denyReason) ?? 0) + 1)
        diag.deniedReconstructed++
        publish({
          ...base(currentTurn),
          type: "tool.denied",
          toolCallId: id,
          reason: denyReason,
          message: firstLine(r.content, 200),
        })
        continue
      }
      // Hasil error tanpa execution event DAN pernah started = sintetis
      // executor (tanpa ini lifecycle-nya yatim selamanya). Tanpa started
      // (adapter dipasang telat) jangan mengarang — lewati + hitung.
      if (!openTools.has(id)) {
        diag.anomalies++
        continue
      }
      const t0 = toolStarts.get(id)
      terminalTools.add(id)
      openTools.delete(id)
      toolStarts.delete(id)
      counts.failed++
      const drift = detectSchemaDrift(r.content)
      publish({
        ...base(currentTurn),
        type: "tool.failed",
        toolCallId: id,
        durationMs: t0 !== undefined ? Math.max(0, Date.now() - t0) : 0,
        cause: mapToolFailCause(r.content),
        message: firstLine(r.content, 200),
        ...(isModeHiddenTool(r.content) ? { hint: HIDDEN_TOOL_ACTION_HINT } : {}),
        expandRef: { toolCallId: id, idx: 0 },
        ...(drift ? { schemaDrift: drift } : {}),
      })
    }
  })

  sub(
    "execution:started",
    (e: {
      execution?: { call?: { id?: unknown; name?: unknown; args?: unknown } }
      forwardedChild?: unknown
      childLabel?: unknown
    }) => {
      if (!assertExecutionShape(e)) {
        diag.malformedExecution++
        return
      }
      const call = e.execution.call
      const childId = extractForward(e)
      noteDelegateStarted(call.id, call.name, childId)
      const childRunId = extractForwardRunId(e)
      const childLabel = extractForwardLabel(e)
      const parentLink = childId ? resolveChildLink(childId, childRunId, childLabel) : undefined
      toolStarts.set(call.id, Date.now())
      openTools.set(call.id, {
        name: call.name,
        ...(parentLink ? { parentLink } : {}),
        ...(childId ? { childSessionId: childId } : {}),
        // Label ikut tersimpan di meta → event turunan (progress/completed/
        // approval) memakai parentLink yang SAMA, sehingga marker tetap stabil.
        ...(childLabel ? { label: childLabel } : {}),
      })
      if (childId) {
        publish({
          ...childBase(currentTurn, childId, parentLink),
          type: "tool.started",
          toolCallId: call.id,
          turnId: currentTurn,
          stepId: currentStep,
          identity: parseQualifiedName(call.name),
          argsSummary: summarize(call.args, call.name),
        })
        return
      }
      publish({
        ...base(currentTurn),
        type: "tool.started",
        toolCallId: call.id,
        turnId: currentTurn,
        stepId: currentStep,
        identity: parseQualifiedName(call.name),
        argsSummary: summarize(call.args, call.name),
      })
    },
  )

  sub(
    "execution:completed",
    (e: {
      execution?: {
        call?: { id?: unknown; name?: unknown; args?: unknown }
        result?: {
          isError?: unknown
          content?: unknown
          outcome?: { status?: unknown }
        }
      }
      forwardedChild?: unknown
      childLabel?: unknown
    }) => {
      if (!assertExecutionShape(e) || !e.execution.result) {
        diag.malformedExecution++
        return
      }
      const call = e.execution.call
      const result = e.execution.result
      const childId = extractForward(e)
      noteDelegateSettled(call.id, call.name, childId)
      const childRunId = extractForwardRunId(e)
      const childLabel = extractForwardLabel(e)
      const meta = openTools.get(call.id)
      const parentLink =
        meta?.parentLink ??
        (childId ? resolveChildLink(childId, childRunId, childLabel) : undefined)
      const t0 = toolStarts.get(call.id)
      const durationMs = t0 !== undefined ? Math.max(0, Date.now() - t0) : 0
      if (!markTerminal(call.id)) return
      // Anak tidak menghitung ke summary parent — ledger parent = 1 baris
      // delegasi (delegate_task sendiri), bukan N tool anak.
      const count = !childId
      // Setiap event terminal butuh eventSeq sendiri: basis bersama membuat
      // INSERT OR IGNORE durable melewatkan event berikutnya dengan seq sama.
      const nextBase = () =>
        childId ? childBase(currentTurn, childId, parentLink) : base(currentTurn)
      const withLink = <T extends DomainEvent>(ev: T): T =>
        parentLink ? { ...ev, parentLink } : ev
      // Fase 4: konten completed → store (put selalu jalan — zero user-visible
      // change; hanya expand(id) yang flag-gated di tui).
      if (contentStore) {
        try {
          const text = contentText(result.content)
          if (text) {
            contentStore.put({ toolCallId: call.id, idx: 0 }, text, {
              kind: "output",
              stream: result.isError ? "stderr" : "stdout",
              truncated: false,
            })
          }
        } catch {
          diag.errors++
        }
      }
      const typedFailure =
        result.outcome?.status === "failure" ||
        result.outcome?.status === "cancelled" ||
        result.outcome?.status === "timeout_unknown"
      // Marker hanya dibaca untuk data lama atau extension yang belum mengirim
      // outcome bertipe; hasil runtime baru tidak bergantung pada teksnya.
      const exitFailure = !result.outcome && isExitCodeFailure(result.content)
      const delegateFailure =
        call.name === "delegate_task" && !childId && isSubAgentFailureSummary(result.content)
      if (!result.isError && !typedFailure && !exitFailure && !delegateFailure) {
        if (count) counts.ok++
        if (call.name === "todo_write") {
          // Plan event terbit DI SINI — setelah tool sukses — bukan di
          // `execution:started`. Sebelumnya published dari argumen SEBELUM
          // tool jalan, sehingga `plan.updated` berstatus "completed" bisa
          // tertahan durable meski `saveTodos` gagal (disk penuh/EACCES):
          // presentasi menyatakan selesai padahal tak ada file-nya.
          //
          // Sumber kebenaran = `normalizeTodos` yang sama dengan file todo,
          // jadi status/cap tidak bisa berbeda dua arah (sebelumnya adaptor
          // memetakan status sendiri: 2 item `in_progress` jadi dua `active`
          // padahal file menyimpan satu).
          const planSessionId = childId ?? sessionId
          // PHASE 4A.4A - the assignment is read off THIS call's own result, the
          // one object the kernel emitted together with this `call`. Nothing is
          // remembered between events, so there is no state for another turn or
          // another session to consume.
          const plan = planFromTodos(
            call.args,
            planSessionId,
            decodeCanonicalAssignments(result.content, { sessionId: planSessionId }),
            result.content,
          )
          if (plan) {
            publish({
              ...(childId ? childBase(currentTurn, childId, parentLink) : base(currentTurn)),
              type: "plan.updated",
              planId: `plan:${planSessionId}:${currentTurn}`,
              status: plan.status,
              // `2` asserts this event's step identity is taskId-based. Emitted
              // only on total resolution, so the claim is always truthful.
              ...(plan.canonical ? { payloadVersion: 2 as const } : {}),
              steps: plan.steps,
            })
          }
        }
        if (call.name === "submit_result") {
          const args = call.args as { summary?: unknown }
          publish(
            withLink({
              ...nextBase(),
              type: "result.produced",
              resultId: `submit:${call.id}`,
              status: "completed",
              summary:
                typeof args.summary === "string" ? args.summary : "structured result submitted",
            }),
          )
          for (const finding of findingsFromSubmitResult(call.args, call.id)) {
            publish(
              withLink({
                ...nextBase(),
                type: "finding.detected",
                turnId: currentTurn,
                ...finding,
              }),
            )
          }
        }
        publish(
          withLink({
            ...nextBase(),
            type: "tool.completed" as const,
            toolCallId: call.id,
            durationMs,
            summary: firstLine(result.content, 200),
            expandRef: { toolCallId: call.id, idx: 0 },
            ...(result.outcome ? { outcome: result.outcome.status as ToolOutcomeStatus } : {}),
            ...(result.outcome?.code ? { outcomeCode: result.outcome.code } : {}),
          }),
        )
        return
      }
      // Pertahanan lapis-dua: hasil deny yang lolos dengan execution event
      // (tak terjadi via runCall kernel, tapi bisa via forward/executor custom).
      if (isPermissionDenied(result.content)) {
        const denyReason = denyReasonOf({ isError: true, content: result.content }) ?? "unknown"
        if (count) {
          counts.denied++
          counts.denialReasons.set(denyReason, (counts.denialReasons.get(denyReason) ?? 0) + 1)
        }
        diag.deniedReconstructed++
        publish(
          withLink({
            ...nextBase(),
            type: "tool.denied" as const,
            toolCallId: call.id,
            reason: denyReason,
            message: firstLine(result.content, 200),
          }),
        )
        return
      }
      if (count) counts.failed++
      const drift = detectSchemaDrift(result.content)
      publish(
        withLink({
          ...nextBase(),
          type: "tool.failed" as const,
          toolCallId: call.id,
          durationMs,
          ...(result.outcome ? { outcome: result.outcome.status as ToolOutcomeStatus } : {}),
          ...(result.outcome?.code ? { outcomeCode: result.outcome.code } : {}),
          // Kegagalan anak adalah kegagalan agen, bukan eksekusi shell.
          cause: delegateFailure ? "agent" : mapToolFailCause(result.content),
          message: firstLine(result.content, 200),
          ...(isModeHiddenTool(result.content) ? { hint: HIDDEN_TOOL_ACTION_HINT } : {}),
          expandRef: { toolCallId: call.id, idx: 0 },
          ...(drift ? { schemaDrift: drift } : {}),
        }),
      )
    },
  )

  sub("provider:text", (e: { text?: unknown }) => {
    if (typeof e?.text !== "string" || !e.text) return
    if (stepText.length < MAX_SECTION_CHARS) {
      const remaining = MAX_SECTION_CHARS - stepText.length
      stepText += e.text.slice(0, remaining)
      if (e.text.length > remaining) stepTextTruncated = true
    } else {
      stepTextTruncated = true
    }
    publish({
      ...base(currentTurn),
      type: "model.delta",
      turnId: currentTurn,
      delta: e.text,
      ...(activeProviderAttempt ? { attemptId: activeProviderAttempt.id } : {}),
    })
  })

  const PLACEHOLDER_CHILD_LABEL_RE = /^(?:explore|plan|sub_[a-z0-9]+)(?:-\d+)?$/i
  const publishChildActivityLabel = (
    childId: string,
    link: ChildSessionLink,
    label: string,
  ): void => {
    publish({
      ...childBase(currentTurn, childId, link),
      type: "activity.label",
      toolCallId: link.parentToolCallId,
      label,
    })
  }

  sub("provider:extension", (e: { kind?: unknown; data?: unknown }) => {
    if (e?.kind === "minicode:child-link") {
      // Ikatan eksplisit delegate_task → anak, dikirim tool saat sesi anak
      // lahir. Ini yang menyelamatkan fan-out paralel: tanpa ini adaptor hanya
      // punya >1 call pending dan membuang semua temuan awal sebagai orphan.
      // Hanya bare wire state — TIDAK mempublikasikan DomainEvent (no-drift).
      const data = e.data as {
        forwardedChild?: unknown
        parentToolCallId?: unknown
        childRunId?: unknown
        childLabel?: unknown
      } | null
      const childId =
        typeof data?.forwardedChild === "string" && data.forwardedChild
          ? data.forwardedChild
          : undefined
      const parentToolCallId =
        typeof data?.parentToolCallId === "string" && data.parentToolCallId
          ? data.parentToolCallId
          : undefined
      if (!childId || !parentToolCallId) return
      const runId = typeof data?.childRunId === "string" ? data.childRunId : undefined
      const label = typeof data?.childLabel === "string" ? data.childLabel : undefined
      const prevLabel = childLinks.get(childId)?.label
      const link = registerExplicitChildLink(childId, parentToolCallId, runId, label)
      // Ketika model sudah mengirim `name` eksplisit, side-call `minicode:child-label`
      // sengaja dilewati — teruskan label peran nyata dari `child-link` agar `entry.label`
      // induk ikut terisi sejak awal (selaras jalur auto-title).
      if (label && label !== prevLabel && !PLACEHOLDER_CHILD_LABEL_RE.test(label)) {
        publishChildActivityLabel(childId, link, label)
      }
      return
    }
    if (e?.kind === "minicode:child-label") {
      // Judul diri anak datang dari panggilan sampingan `delegate_task`.
      // BUKAN tool event: hanya menimpa label activity yang sudah ada.
      const data = e.data as { forwardedChild?: unknown; childLabel?: unknown } | null
      const childId =
        typeof data?.forwardedChild === "string" && data.forwardedChild
          ? data.forwardedChild
          : undefined
      const label =
        typeof data?.childLabel === "string" && data.childLabel ? data.childLabel : undefined
      if (!childId || !label) return
      const link = resolveChildLink(childId, undefined, label)
      if (!link) return
      // Taut yang sudah ada (dibuat tool.started anak) ikut diperbarui supaya
      // forward berikutnya memakai judul, bukan label sementara `explore-N`.
      link.label = label
      publishChildActivityLabel(childId, link, label)
      return
    }
    if (e?.kind === "minicode:child-report") {
      // v7.35: laporan inkremental dari child delegate_task. Diterjemahkan ke
      // `finding.detected` yang SUDAH ada (reducer/projection/ACP menanganinya),
      // jadi tak perlu event type baru. Parent melihat temuan SELAGI child jalan
      // dan punya jejak walau child timeout — ini kanal "catatan ke induk" yang
      // sebelumnya hilang (hanya string akhir yang dikembalikan).
      const data = e.data as {
        forwardedChild?: unknown
        childRunId?: unknown
        childLabel?: unknown
        finding?: unknown
        needsEvaluation?: unknown
      } | null
      const childId =
        typeof data?.forwardedChild === "string" && data.forwardedChild
          ? data.forwardedChild
          : undefined
      const finding =
        typeof data?.finding === "string" && data.finding.trim() ? data.finding.trim() : ""
      if (!childId || !finding) return
      const runId = typeof data?.childRunId === "string" ? data.childRunId : undefined
      const label = typeof data?.childLabel === "string" ? data.childLabel : undefined
      const parentLink = resolveChildLink(childId, runId, label)
      const seq = (childFindingSeq.get(childId) ?? 0) + 1
      childFindingSeq.set(childId, seq)
      const needsEvaluation = data?.needsEvaluation !== false
      publish({
        ...childBase(currentTurn, childId, parentLink),
        type: "finding.detected",
        findingId: `child-report:${childId}:${seq}`,
        category: "child-report",
        severity: "warning",
        // [EVALUATE] = penanda jujur: hipotesis anak, bukan kesimpulan terverifikasi.
        // v7.40: hormati flag produser — finding terverifikasi tak perlu prefiks.
        summary: `${needsEvaluation ? "[EVALUATE] " : ""}${finding}`,
        evidence: [finding],
      })
      return
    }
    if (e?.kind === "minicode:attempt") {
      const data = e.data as {
        phase?: unknown
        attemptId?: unknown
        hadVisibleOutput?: unknown
      } | null
      if (
        typeof data?.attemptId === "number" &&
        Number.isSafeInteger(data.attemptId) &&
        data.attemptId > 0
      ) {
        if (data.phase === "started") {
          activeProviderAttempt = {
            id: data.attemptId,
            stepTextLength: stepText.length,
            stepTextTruncated,
            reasoningLength: reasoningText.length,
            reasoningTruncated,
          }
        } else if (activeProviderAttempt?.id === data.attemptId && data.phase === "completed") {
          activeProviderAttempt = null
        } else if (activeProviderAttempt?.id === data.attemptId && data.phase === "invalidated") {
          stepText = stepText.slice(0, activeProviderAttempt.stepTextLength)
          stepTextTruncated = activeProviderAttempt.stepTextTruncated
          reasoningText = reasoningText.slice(0, activeProviderAttempt.reasoningLength)
          reasoningTruncated = activeProviderAttempt.reasoningTruncated
          activeProviderAttempt = null
        }
      }
      if (
        data?.phase === "invalidated" &&
        data.hadVisibleOutput === true &&
        typeof data.attemptId === "number" &&
        Number.isSafeInteger(data.attemptId)
      ) {
        publish({
          ...base(currentTurn),
          type: "diagnostic.raised",
          turnId: currentTurn,
          category: "PROVIDER_ATTEMPT_INVALIDATED",
          severity: "warning",
          message: `Provider attempt ${data.attemptId} streamed partial output; it was discarded and is excluded from the final answer.`,
          attemptId: data.attemptId,
        })
      }
      return
    }
    if (e?.kind === "error") {
      const data = e.data as { message?: unknown; error?: unknown } | null
      const rawMessage =
        typeof data?.message === "string"
          ? data.message
          : typeof data?.error === "string"
            ? data.error
            : "provider extension error"
      publish({
        ...base(currentTurn),
        type: "diagnostic.raised",
        turnId: currentTurn,
        category: "PROVIDER_ERROR",
        severity: "error",
        message: compactDiagnosticMessage(rawMessage),
      })
      return
    }
    if (e?.kind !== "reasoning") return
    const text = (e.data as { text?: unknown } | null)?.text
    if (typeof text !== "string" || !text) return
    if (reasoningText.length < MAX_SECTION_CHARS) {
      const remaining = MAX_SECTION_CHARS - reasoningText.length
      reasoningText += text.slice(0, remaining)
      if (text.length > remaining) reasoningTruncated = true
    } else {
      reasoningTruncated = true
    }
    publish({
      ...base(currentTurn),
      type: "reasoning.delta",
      turnId: currentTurn,
      delta: text,
      ...(activeProviderAttempt ? { attemptId: activeProviderAttempt.id } : {}),
    })
  })

  sub("context:compacted", (e: { reason?: unknown }) => {
    publish({
      ...base(currentTurn),
      type: "context.compacted",
      reason: typeof e?.reason === "string" ? e.reason : "",
    })
  })

  const noteUserMessage: PresentationAdapter["noteUserMessage"] = ({ text, promptRef, turnId }) => {
    try {
      if (!text) return
      diag.userMessages++
      const resolvedTurn = turnId ?? currentTurn
      publish({
        ...base(resolvedTurn),
        type: "user.message",
        text,
        promptRef: promptRef ?? `turn:${resolvedTurn}`,
      })
    } catch {
      diag.errors++
    }
  }

  const noteTurnContinued: PresentationAdapter["noteTurnContinued"] = (info) => {
    try {
      flushStepNarrative(currentStep)
      cascadeOpenTools("parent-ended")
      closeOpenApprovals()
      const resolvedTurn = info.turnId ?? currentTurn
      publish({
        ...base(resolvedTurn),
        type: "turn.continued",
        turnId: resolvedTurn,
        stepLimit: info.stepLimit,
        stepsUsed: info.stepsUsed,
        segmentIndex: info.segmentIndex,
        nextStepLimit: info.nextStepLimit,
      })
    } catch {
      diag.errors++
    }
  }

  const publishApproval: PresentationAdapter["publishApproval"] = (e) => {
    try {
      const identity = parseQualifiedName(String(e.call?.name ?? "tool"))
      const argsSummary = summarize(e.call?.args, identity.qualified)
      const toolCallId = typeof e.call?.id === "string" ? e.call.id : undefined
      const childMeta = toolCallId ? openTools.get(toolCallId) : undefined
      const eventBase = childMeta?.childSessionId
        ? childBase(currentTurn, childMeta.childSessionId, childMeta.parentLink)
        : base(currentTurn)
      diag.approvals++
      if (e.kind === "requested") {
        openApprovals.set(e.approvalId, true)
        const out: ApprovalRequestedEvent = {
          ...eventBase,
          type: "approval.requested",
          approvalId: e.approvalId,
          identity,
          argsSummary,
          via: e.via,
          ...(e.riskTier ? { riskTier: e.riskTier } : {}),
          ...(e.diffPreview ? { diffPreview: e.diffPreview } : {}),
        }
        if (toolCallId !== undefined) out.toolCallId = toolCallId
        publish(out)
        return
      }
      openApprovals.delete(e.approvalId)
      const settled: ApprovalSettledEvent = {
        ...eventBase,
        type: "approval.settled",
        approvalId: e.approvalId,
        outcome: e.outcome,
      }
      if (toolCallId !== undefined) settled.toolCallId = toolCallId
      publish(settled)
    } catch {
      diag.errors++
    }
  }

  const noteFileChanged: PresentationAdapter["noteFileChanged"] = (info) => {
    try {
      publish({
        ...base(info.turnId ?? currentTurn),
        ...(info.sessionId ? { sessionId: info.sessionId } : {}),
        type: "file.changed",
        toolCallId: info.toolCallId,
        paths: info.paths,
        ...(info.journalSeq !== undefined ? { journalSeq: info.journalSeq } : {}),
        ...(info.checkpointId !== undefined ? { checkpointId: info.checkpointId } : {}),
      })
    } catch {
      diag.errors++
    }
  }

  const noteTestCompleted: PresentationAdapter["noteTestCompleted"] = (info) => {
    try {
      publish({
        ...base(info.turnId ?? currentTurn),
        ...(info.sessionId ? { sessionId: info.sessionId } : {}),
        type: "test.completed",
        toolCallId: info.toolCallId,
        passed: info.passed,
        failed: info.failed,
        summary: info.summary,
      })
    } catch {
      diag.errors++
    }
  }

  const noteVerificationObserved: PresentationAdapter["noteVerificationObserved"] = (info) => {
    try {
      publish({
        ...base(info.turnId ?? currentTurn),
        ...(info.sessionId ? { sessionId: info.sessionId } : {}),
        type: "verification.observed",
        toolCallId: info.toolCallId,
        invocationId: info.invocationId,
        verdict: info.verdict,
        method: info.method,
        observedAt: info.observedAt,
        ...(info.parentLink ? { parentLink: info.parentLink } : {}),
      })
    } catch {
      diag.errors++
    }
  }

  const noteConsequenceDecided: PresentationAdapter["noteConsequenceDecided"] = (info) => {
    try {
      publish({
        ...base(info.turnId ?? currentTurn),
        type: "consequence.decided",
        verdict: info.verdict,
        failureClass: info.failureClass,
        nextAction: info.nextAction,
        rationale: info.rationale,
        ...(info.newEvidenceSinceLastAttempt !== undefined
          ? { newEvidenceSinceLastAttempt: info.newEvidenceSinceLastAttempt }
          : {}),
      })
    } catch {
      diag.errors++
    }
  }

  const noteContextWindow: PresentationAdapter["noteContextWindow"] = (info) => {
    try {
      publish({
        ...base(info.turnId ?? currentTurn),
        type: "context.window",
        usedTokens: info.usedTokens,
        windowTokens: info.windowTokens,
        ...(info.percent !== undefined ? { percent: info.percent } : {}),
        ...(info.costUsd !== undefined ? { costUsd: info.costUsd } : {}),
        ...(info.providerModel ? { providerModel: info.providerModel } : {}),
      })
    } catch {
      diag.errors++
    }
  }

  const noteContextCutoff: PresentationAdapter["noteContextCutoff"] = (info) => {
    try {
      publish({
        ...base(info.turnId ?? currentTurn),
        type: "context.cutoff",
        reason: info.reason,
        ...(info.usedTokens !== undefined ? { usedTokens: info.usedTokens } : {}),
        ...(info.windowTokens !== undefined ? { windowTokens: info.windowTokens } : {}),
      })
    } catch {
      diag.errors++
    }
  }

  const noteTaskStatus: PresentationAdapter["noteTaskStatus"] = (info) => {
    try {
      publish({
        ...base(info.turnId ?? currentTurn),
        type: "task.status",
        taskId: info.taskId,
        status: info.status,
        ...(info.parentId ? { parentId: info.parentId } : {}),
        ...(info.dependsOn ? { dependsOn: [...info.dependsOn] } : {}),
        ...(info.revision !== undefined ? { revision: info.revision } : {}),
        ...(info.verification ? { verification: info.verification } : {}),
      })
    } catch {
      diag.errors++
    }
  }

  const noteCheckpoint: PresentationAdapter["noteCheckpoint"] = (info) => {
    try {
      publish({
        ...base(info.turnId ?? currentTurn),
        type: "checkpoint.created",
        checkpointId: info.checkpointId,
        ...(info.paths ? { paths: info.paths } : {}),
      })
    } catch {
      diag.errors++
    }
  }

  const noteRunSettled: PresentationAdapter["noteRunSettled"] = (error, info) => {
    reuseCurrentTurnOnNextStart = false
    preassignedTurnOnNextStart = false
    try {
      diag.turnsSettled++
      flushStepNarrative(currentStep)
      const kind = (error as { kind?: unknown } | null)?.kind
      if (info.parentAborted) {
        cascadeOpenTools("parent-aborted")
        closeOpenApprovals()
        publish({
          ...base(currentTurn),
          type: "turn.cancelled",
          turnId: currentTurn,
          reason: "user",
        })
        return
      }
      if (kind === "timeout") {
        cascadeOpenTools("timeout")
        closeOpenApprovals()
        publish({
          ...base(currentTurn),
          type: "turn.cancelled",
          turnId: currentTurn,
          reason: "timeout",
        })
        return
      }
      if (kind === "budget_exceeded") {
        cascadeOpenTools("budget")
        closeOpenApprovals()
        publish({
          ...base(currentTurn),
          type: "turn.cancelled",
          turnId: currentTurn,
          reason: "budget",
        })
        return
      }
      if (kind === "aborted" || info.aborted) {
        cascadeOpenTools("parent-aborted")
        closeOpenApprovals()
        publish({
          ...base(currentTurn),
          type: "turn.cancelled",
          turnId: currentTurn,
          reason: "user",
        })
        return
      }
      cascadeOpenTools("parent-ended")
      closeOpenApprovals()
      const message =
        error instanceof Error
          ? error.message
          : typeof error === "string"
            ? error
            : String(error ?? "")
      publish({
        ...base(currentTurn),
        type: "turn.failed",
        turnId: currentTurn,
        error: {
          cause: kind === "provider" ? "provider" : "agent",
          message: message.trim() ? compactDiagnosticMessage(message, 500) : "",
        },
      })
    } catch {
      diag.errors++
    }
  }

  return {
    onEvent(handler) {
      handlers.add(handler)
      return () => {
        handlers.delete(handler)
      }
    },
    noteUserMessage,
    noteTurnContinued,
    continueCurrentTurn() {
      reuseCurrentTurnOnNextStart = true
    },
    beginLogicalTurn(turnId) {
      try {
        if (typeof turnId !== "number" || !Number.isFinite(turnId)) return
        currentTurn = Math.max(0, Math.floor(turnId))
        hasStartedTurn = true
        preassignedTurnOnNextStart = true
        reuseCurrentTurnOnNextStart = false
        turnStartTs = Date.now()
      } catch {
        diag.errors++
      }
    },
    publishApproval,
    noteRunSettled,
    noteFileChanged,
    noteTestCompleted,
    noteVerificationObserved,
    noteCheckpoint,
    noteConsequenceDecided,
    noteContextWindow,
    noteContextCutoff,
    noteTaskStatus,
    notePlanReconciled(info) {
      const owner = info.sessionId ?? sessionId
      const plan = planFromTodos({ todos: info.todos }, owner)
      if (!plan) return
      publish({
        ...base(currentTurn),
        type: "plan.updated",
        planId: `plan:${owner}:${currentTurn}`,
        status: plan.status,
        ...(plan.canonical ? { payloadVersion: 2 as const } : {}),
        steps: plan.steps,
        ...(info.turnId !== undefined ? { turnId: info.turnId } : {}),
      })
    },
    setTurnSummaryProvider(provider) {
      turnSummaryProvider = provider
    },
    getDiagnostics() {
      return { ...diag }
    },
    dispose() {
      for (const u of unsubs) {
        try {
          u()
        } catch {
          // Lepas listener tak boleh melempar.
        }
      }
      unsubs.length = 0
      handlers.clear()
      pendingDelegateCalls.length = 0
      childLinks.clear()
      delegateChildren.clear()
      openTools.clear()
      toolStarts.clear()
      openApprovals.clear()
      terminalTools.clear()
      turnSummaryProvider = undefined
    },
  }
}

/**
 * Pasang pembuangan resource anak pada SETIAP terminal turn. Kernel memancarkan
 * `turn:interrupted` saat abort/timeout (session.ts) dan TIDAK pernah
 * `turn:completed` — mendengarkan completed saja membuat adapter + jurnal anak
 * tetap hidup setelah anak mati. Idempoten: terminal pertama yang tiba membuang
 * semua listener lalu resource, terminal berikutnya jadi no-op.
 */
export function disposeOnTerminal(
  events: EventBusLike,
  dispose: () => void,
  types: readonly string[] = ["turn:completed", "turn:interrupted", "turn:failed"],
): () => void {
  let done = false
  const offs: Array<() => void> = []
  const once = (): void => {
    if (done) return
    done = true
    for (const off of offs) {
      try {
        off()
      } catch {
        // Lepas listener tak boleh melempar.
      }
    }
    offs.length = 0
    try {
      dispose()
    } catch {
      // Pembuangan tak boleh menggagalkan turn (fail-soft observability).
    }
  }
  for (const type of types) offs.push(events.on(type, once))
  return once
}

export type { ApprovalEventHook, ChildSessionLink }
