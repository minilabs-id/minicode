import { readFileSync } from "node:fs"
import { appendFile, chmod, mkdir, readFile, unlink } from "node:fs/promises"
import { join, resolve } from "node:path"
import type { ToolOutcome } from "#minicore/core/types.ts"
import { LIMITS } from "../constants.ts"
import { atomicWriteText } from "../lib/atomic-write.ts"
import { scrubSecrets } from "../policy/scrub.ts"

/**
 * Baca berkas JSONL trace (`.minicode/traces.jsonl` atau `step-traces.jsonl`)
 * secara toleran: baris kosong/korup dilewati, berkas tak ada -> `[]`.
 * Dipakai bersama oleh `stats`, `providers`, dan `memory` agar tidak ada
 * tiga duplikat parser JSONL manual di `cli/commands/*.ts`.
 */
export function readTraceRows<T = RunTrace>(
  cwd?: string,
  filename: "traces.jsonl" | "step-traces.jsonl" = "traces.jsonl",
): T[] {
  try {
    return readFileSync(resolve(cwd ?? ".", ".minicode", filename), "utf8")
      .split("\n")
      .filter(Boolean)
      .flatMap((line) => {
        try {
          return [JSON.parse(line) as T]
        } catch {
          return []
        }
      })
  } catch {
    return []
  }
}

export interface RunTrace {
  sessionId: string
  runId?: string
  bootId?: string
  timestamp: string
  prompt: string
  durationMs: number
  steps: number
  turns: number
  inputTokens: number
  outputTokens: number
  cost?: number
  model?: string
  ok: boolean
  error?: string
  /** P2.3: jumlah hit RAG memory yang di-inject ke system prompt run ini. */
  memoryHits?: number
  /** Harness-P0: true bila cost sesi melewati --budget (fail-open bila cost null). */
  overBudget?: boolean
}

// Harness-P1: satu baris JSON per tool/step di .minicode/step-traces.jsonl.
// Trace per-run tak bisa menjawab "di mana contract gagal?" — ini bisa:
// tiap eksekusi tool (termasuk deny) + ringkasan tiap step tercatat.
export interface StepTrace {
  sessionId: string
  runId?: string
  childSessionId?: string
  timestamp: string
  kind: "tool" | "step"
  step: number
  tool?: string
  toolCallId?: string
  ok?: boolean
  /** Kategori mesin untuk agregasi frekuensi tanpa menyimpan output tool. */
  outcome?: ToolOutcome["status"]
  /** Kode kategori aman (mis. `timeout`, `no_match`, `exit_1`). */
  outcomeCode?: string
  /** true bila hasil diawali "permission denied"/"permission error". */
  denied?: boolean
  /** alasan deny yang sudah dinormalisasi (mis. bash-guard, jail, allowlist). */
  denyReason?: string
  durationMs?: number
  /** ringkasan argumen yang di-scrub (tanpa isi file/kode penuh). */
  args?: string
  /** khusus kind=step: jumlah tool dan yang error. */
  tools?: number
  errors?: number
  /** mode sandbox saat step berjalan — isolasi apa yang sebenarnya aktif. */
  sandbox?: string
  /** F1.2: token kumulatif SESI saat baris ditulis (usage.getSession()).
   * Monoton naik per sesi — replay file menghasilkan kurva token tanpa
   * perlu join ke traces.jsonl. Opsional: baris lama tak memilikinya. */
  totalTokens?: number
  /** [Audit 2026-12-01] Ukuran prompt (inputTokens) request provider yang
   * menghasilkan step/tool ini. `totalTokens` kumulatif tidak bisa dipakai
   * untuk mengukur biaya per-request. Opsional: baris lama tak memilikinya. */
  requestInputTokens?: number
}

// Kunci argumen yang aman diringkas; `content`/`code`/body lain SENGAJA
// dibuang (bisa megabyte + berisi secret) — yang dicatat hanya pointer.
const ARG_KEYS = [
  "path",
  "from",
  "to",
  "cmd",
  "pattern",
  "query",
  "prompt",
  "file",
  "id",
  "url",
  "dir",
  "lang",
  "name",
]

export function summarizeArgs(args: unknown): string {
  if (args == null) return ""
  if (typeof args === "string") return scrubSecrets(scrubSecrets(args).slice(0, 120))
  if (typeof args !== "object") return scrubSecrets(scrubSecrets(String(args)).slice(0, 120))
  const rec = args as Record<string, unknown>
  const parts: string[] = []
  for (const k of ARG_KEYS) {
    const v = rec[k]
    if (typeof v === "string" && v) parts.push(`${k}=${scrubSecrets(v).slice(0, 120)}`)
    else if (typeof v === "number" || typeof v === "boolean") parts.push(`${k}=${v}`)
  }
  return scrubSecrets(parts.join(" ").slice(0, 300))
}

function resultText(content: unknown): string {
  if (typeof content === "string") return content
  // [Audit 2026-12-01 / R10] binary image -> ringkas, jangan index map.
  if (content instanceof Uint8Array) return `[image ${content.byteLength} bytes]`
  if (Array.isArray(content)) {
    return content
      .map((p) => {
        const part = p as { type?: unknown; text?: unknown; data?: unknown } | null
        if (typeof p === "string") return p
        if (part?.type === "image") {
          const bytes = part.data instanceof Uint8Array ? part.data.byteLength : 0
          return `[image ${bytes} bytes]`
        }
        return typeof part?.text === "string" ? part.text : ""
      })
      .filter(Boolean)
      .join("\n")
  }
  return ""
}

// Klasifikasi observasi tool: deny permission adalah sinyal harness lapis-1
// (kuota, jail, allowlist) — tanpa ini deny tak terlihat di event stream
// karena kernel hanya meng-emit execution:* untuk call yang lolos gate.
export function classifyToolResult(result: {
  isError?: boolean
  content: unknown
}): "ok" | "denied" | "error" {
  if (!result.isError) return "ok"
  const t = resultText(result.content).toLowerCase()
  if (t.startsWith("permission denied") || t.startsWith("permission error")) return "denied"
  return "error"
}

/** Alasan deny yang dinormalisasi untuk observability (SPEC). */
export function denyReasonOf(result: { isError?: boolean; content: unknown }): string | undefined {
  const t = resultText(result.content)
  if (!t.toLowerCase().startsWith("permission")) return undefined
  // Ambil baris pertama, potong prefix "permission denied: "
  const first = t.split("\n")[0] ?? t
  const m = /permission (?:denied|error):?\s*(.*)/i.exec(first)
  const reason = (m?.[1] ?? first).trim().slice(0, 80)
  if (!reason) return "unknown"
  // Normalisasi: jail, bash-guard, allowlist, sensitive, outside
  if (/outside workspace|symlink/i.test(reason)) return "jail"
  if (/sensitive/i.test(reason)) return "sensitive"
  if (/allowlist/i.test(reason)) return "allowlist"
  if (/bash|guard|destructive|interpreter|env-dump/i.test(reason)) return "bash-guard"
  return reason.slice(0, 40)
}

// Baris trace untuk hasil gate yang tidak punya `execution:*`, termasuk tool
// tak dikenal dan kegagalan validasi. Fungsi murni (selain timestamp default).
export function buildGateToolTraceRows(input: {
  sessionId: string
  runId?: string
  childSessionId?: string
  step: {
    index: number
    toolCalls: readonly { id: string; name: string; args?: unknown }[]
    results: readonly {
      toolCallId: string
      name: string
      isError?: boolean
      content: unknown
      outcome?: ToolOutcome
    }[]
  }
  tracedIds: Set<string>
  timestamp?: string
  sandbox?: string
  totalTokens?: number
  requestInputTokens?: number
}): StepTrace[] {
  const rows: StepTrace[] = []
  const calls = new Map<string, { name: string; args?: unknown }>()
  for (const call of input.step.toolCalls) {
    if (typeof call?.id === "string" && typeof call?.name === "string")
      calls.set(call.id, { name: call.name, args: call.args })
  }
  for (const result of input.step.results) {
    if (result?.isError !== true) continue
    const id = typeof result.toolCallId === "string" ? result.toolCallId : ""
    if (!id || input.tracedIds.has(id)) continue
    const content = typeof result.content === "string" ? result.content : resultText(result.content)
    const denied = classifyToolResult({ isError: true, content }) === "denied"
    const invalid = content.trimStart().startsWith("invalid arguments:")
    input.tracedIds.add(id)
    const call = calls.get(id)
    rows.push({
      sessionId: input.sessionId,
      ...(input.runId ? { runId: input.runId } : {}),
      ...(input.childSessionId ? { childSessionId: input.childSessionId } : {}),
      timestamp: input.timestamp ?? new Date().toISOString(),
      kind: "tool",
      step: input.step.index,
      tool: result.name,
      toolCallId: id,
      ok: false,
      outcome: result.outcome?.status ?? "failure",
      ...(result.outcome?.code ? { outcomeCode: result.outcome.code } : {}),
      ...(denied ? { denied: true } : {}),
      ...(denied
        ? { denyReason: denyReasonOf({ isError: true, content }) }
        : invalid
          ? { denyReason: "invalid-arguments" }
          : {}),
      args: summarizeArgs(call?.args),
      sandbox: input.sandbox ?? process.env.MINICODE_SANDBOX ?? "none",
      ...(input.totalTokens !== undefined ? { totalTokens: input.totalTokens } : {}),
      ...(input.requestInputTokens !== undefined
        ? { requestInputTokens: input.requestInputTokens }
        : {}),
    })
  }
  return rows
}

// Opt-out privasi: MINICODE_TELEMETRY=0/false/off → tidak ada file ditulis.
function telemetryEnabled(): boolean {
  const v = (process.env.MINICODE_TELEMETRY ?? "").trim().toLowerCase()
  return v !== "0" && v !== "false" && v !== "off"
}

// Mutex per-file untuk mencegah race condition pada rotasi konkuren (A6-fix).
const rotationLocks = new Map<string, Promise<void>>()

// E-19: writeTrace/writeStepTrace dipanggil via `void` (fire-and-forget);
// keduanya ASINKRON, jadi kontennya adalah contention I/O, BUKAN blocking sinkron.
// ~2 baris ditulis per step (execution:completed + step:completed) → ~2N append.
//
// Counter di bawah HANYA pemicu rotasi: ia bukan sumber kebenaran jumlah baris.
// `purgeSessionTraces` bisa mengubah berkas di luar counter, jadi `rotateFile`
// TETAP membaca berkas nyata dan memotong `slice(-LIMITS.TRACE_MAX_LINES)`.
// Slack mencegah rotasi terjadi pada tiap append setelah ambang terlampaui.
const ROTATION_SLACK = 96
const appendCounts = new Map<string, number>()
const chmodDone = new Set<string>()
let rotationThresholdOverride: number | null = null

/** Seam uji: paksa ambang rotasi rendah tanpa mengubah konstanta produksi. */
export function __setTraceRotationThresholdForTest(n: number | null): void {
  rotationThresholdOverride = n
}

const rotationStats = { rotations: 0, chmods: 0 }

/** Seam uji: statistik rotasi/chmod (untuk memastikan ≤5× readFile & chmod 1×). */
export function __traceTelemetryStatsForTest(): { rotations: number; chmods: number } {
  return { ...rotationStats }
}

/** Seam uji: reset state modul agar test hermetik. */
export function __resetTraceTelemetryForTest(): void {
  appendCounts.clear()
  chmodDone.clear()
  rotationLocks.clear()
  rotationThresholdOverride = null
  rotationStats.rotations = 0
  rotationStats.chmods = 0
}

function rotationThreshold(): number {
  return rotationThresholdOverride ?? Math.max(1, LIMITS.TRACE_MAX_LINES - ROTATION_SLACK)
}

async function ensureChmodOnce(file: string): Promise<void> {
  if (chmodDone.has(file)) return
  rotationStats.chmods++
  try {
    await chmod(file, 0o600)
    // F-10: tandai selesai HANYA setelah chmod berhasil agar gagal I/O tetap diulang.
    chmodDone.add(file)
  } catch {}
}

/** Catat satu append; kembalikan true bila rotasi perlu dipicu. */
function noteAppend(file: string): boolean {
  const prev = appendCounts.get(file)
  // First-touch: file bisa sudah berisi baris dari proses/fixture lain (mis.
  // seed 1005 baris). Kalibrasi sekali dengan memaksa rotasi pada append
  // pertama; rotateFile tetap membaca isi nyata dan memotong ke max. Setelah
  // itu counter inkremental — tidak ada readFile per event.
  const n = prev === undefined ? rotationThreshold() : prev + 1
  if (n < rotationThreshold()) {
    appendCounts.set(file, n)
    return false
  }
  // Reset dulu: rotasi serial lewat rotationLocks, append berikutnya mulai dari 0.
  appendCounts.set(file, 0)
  return true
}

async function withTraceLock<T>(file: string, fn: () => Promise<T>): Promise<T> {
  const prev = rotationLocks.get(file) ?? Promise.resolve()
  let release!: () => void
  const gate = new Promise<void>((res) => (release = res))
  const tail = prev.then(() => gate)
  rotationLocks.set(file, tail)
  await prev
  try {
    return await fn()
  } finally {
    release()
    if (rotationLocks.get(file) === tail) rotationLocks.delete(file)
  }
}

async function rotateFileUnlocked(file: string): Promise<void> {
  rotationStats.rotations++
  try {
    const txt = await readFile(file, "utf8")
    const lines = txt.split("\n").filter(Boolean)
    if (lines.length > LIMITS.TRACE_MAX_LINES) {
      await atomicWriteText(file, `${lines.slice(-LIMITS.TRACE_MAX_LINES).join("\n")}\n`)
      chmodDone.delete(file)
    }
  } catch {}
}

// Telemetry ringan: satu baris JSON per run di .minicode/traces.jsonl.
// Tanpa OTel — cukup untuk agregasi manual / metrik sederhana.
export async function writeTrace(cwd: string | undefined, trace: RunTrace): Promise<void> {
  if (!telemetryEnabled()) return
  try {
    const dir = resolve(cwd ?? ".", ".minicode")
    await mkdir(dir, { recursive: true, mode: 0o700 }).catch(() => {})
    const file = join(dir, "traces.jsonl")
    // Scrub sebelum dipotong supaya token yang melintasi batas potong tetap tersensor.
    const safe: RunTrace = {
      ...trace,
      prompt: scrubSecrets(trace.prompt).slice(0, 2000),
      ...(trace.error ? { error: scrubSecrets(trace.error).slice(0, 1000) } : {}),
      ...(trace.model ? { model: scrubSecrets(trace.model) } : {}),
    }
    await withTraceLock(file, async () => {
      await appendFile(file, `${JSON.stringify(safe)}\n`, "utf8")
      await ensureChmodOnce(file)
      if (noteAppend(file)) await rotateFileUnlocked(file)
    })
  } catch {}
}

export async function writeStepTrace(cwd: string | undefined, step: StepTrace): Promise<void> {
  if (!telemetryEnabled()) return
  try {
    const dir = resolve(cwd ?? ".", ".minicode")
    await mkdir(dir, { recursive: true, mode: 0o700 }).catch(() => {})
    const file = join(dir, "step-traces.jsonl")
    const safe: StepTrace = { ...step, ...(step.args ? { args: scrubSecrets(step.args) } : {}) }
    await withTraceLock(file, async () => {
      await appendFile(file, `${JSON.stringify(safe)}\n`, "utf8")
      await ensureChmodOnce(file)
      if (noteAppend(file)) await rotateFileUnlocked(file)
    })
  } catch {}
}

// Audit #10 §17: penghapusan sesi wajib mencakup jejak telemetry miliknya.
// traces.jsonl/step-traces.jsonl adalah berkas bersama per-workspace (untuk
// `minicode stats`), sehingga baris sesi yang dihapus bertahan sebagai
// residual reachable — reproducer: writeTrace marker → deleteSession → marker
// masih terbaca. Fungsi ini membuang HANYA baris dengan sessionId cocok via
// rewrite atomik; baris korup (tak ter-parse) DIPERTAHANKAN (fail-closed:
// jangan hapus yang tak bisa diatribusikan).
//
// Tradeoff jujur: rewrite read-filter-write lewat withTraceLock mencegah
// balapan append/rotasi dalam satu proses. Dipanggil best-effort dari deleteSession.
export async function purgeSessionTraces(
  sessionId: string,
  cwd: string | undefined,
): Promise<number> {
  let removed = 0
  for (const name of ["traces.jsonl", "step-traces.jsonl"]) {
    try {
      const file = join(resolve(cwd ?? ".", ".minicode"), name)
      removed += await withTraceLock(file, async () => {
        let txt: string
        try {
          txt = await readFile(file, "utf8")
        } catch {
          return 0
        }
        const lines = txt.split("\n").filter(Boolean)
        if (lines.length === 0) return 0
        let localRemoved = 0
        const keep: string[] = []
        for (const line of lines) {
          try {
            const row = JSON.parse(line) as { sessionId?: unknown }
            if (row.sessionId === sessionId) {
              localRemoved++
              continue
            }
          } catch {
            // baris korup: pertahankan (lihat kontrak di atas)
          }
          keep.push(line)
        }
        if (keep.length === lines.length) return 0
        if (keep.length === 0) {
          await unlink(file).catch(() => {})
          chmodDone.delete(file)
          appendCounts.delete(file)
        } else await atomicWriteText(file, `${keep.join("\n")}\n`)
        return localRemoved
      })
    } catch {}
  }
  return removed
}
// Harness-P3: agregat step-trace untuk `minicode stats` — data observability
// per-step (P1.2) kembali menjadi keputusan: deny-rate, tool paling sering
// ditolak/gagal, mode sandbox yang terlihat. Pure agar bisa diuji.
export interface StepSummary {
  tools: number
  ok: number
  denied: number
  errors: number
  denyRate: number
  topDenied: { tool: string; n: number }[]
  topErrors: { tool: string; n: number }[]
  outcomeCounts: Record<ToolOutcome["status"], number> & { unclassified: number }
  sandboxes: string[]
  topDenyReasons: { reason: string; n: number }[]
  /** F1.2: max totalTokens antar baris = taksiran akhir kumulatif sesi.
   * 0 bila tak ada baris bertoken (format lama). */
  peakTotalTokens: number
}

export function summarizeStepTraces(rows: StepTrace[]): StepSummary {
  const tools = rows.filter((r) => r.kind === "tool")
  let ok = 0
  let denied = 0
  let errors = 0
  const deniedBy = new Map<string, number>()
  const errBy = new Map<string, number>()
  const reasonBy = new Map<string, number>()
  const sandboxes = new Set<string>()
  const outcomeCounts: StepSummary["outcomeCounts"] = {
    success: 0,
    empty: 0,
    failure: 0,
    cancelled: 0,
    timeout_unknown: 0,
    unclassified: 0,
  }
  let peakTotalTokens = 0
  for (const t of tools) {
    const name = t.tool ?? "?"
    const outcome =
      t.outcome ?? (t.ok === true ? "success" : t.ok === false || t.denied ? "failure" : undefined)
    if (outcome) outcomeCounts[outcome]++
    else outcomeCounts.unclassified++
    if (t.denied) {
      denied++
      deniedBy.set(name, (deniedBy.get(name) ?? 0) + 1)
      const r = t.denyReason ?? "unknown"
      reasonBy.set(r, (reasonBy.get(r) ?? 0) + 1)
    } else if (outcome === "cancelled") {
      // Cancellation is terminal, but it is not a tool execution failure.
    } else if (t.ok === false) {
      errors++
      errBy.set(name, (errBy.get(name) ?? 0) + 1)
    } else {
      ok++
    }
    if (t.sandbox) sandboxes.add(t.sandbox)
  }
  const top = (m: Map<string, number>) =>
    [...m.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([tool, n]) => ({ tool, n }))
  const topReason = [...reasonBy.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([reason, n]) => ({ reason, n }))
  // Peak dihitung dari SEMUA baris (tool + step) — baris step-kind juga
  // membawa totalTokens kumulatif; baris lama (tanpa field) diabaikan.
  for (const t of rows) {
    const v = t.totalTokens
    if (typeof v === "number" && Number.isFinite(v) && v > peakTotalTokens) peakTotalTokens = v
  }
  return {
    tools: tools.length,
    ok,
    denied,
    errors,
    denyRate: tools.length ? denied / tools.length : 0,
    topDenied: top(deniedBy),
    topErrors: top(errBy),
    outcomeCounts,
    sandboxes: [...sandboxes],
    topDenyReasons: topReason,
    peakTotalTokens,
  }
}
