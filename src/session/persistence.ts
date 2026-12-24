import { Database } from "bun:sqlite"
import { createHash, randomUUID } from "node:crypto"
import { existsSync, rmSync } from "node:fs"
import { join, resolve } from "node:path"
import { LIMITS } from "../constants.ts"
import { isSqliteContention } from "../lib/db-path.ts"
// [Audit F-04 2026-11-22] Instrumentasi durasi; nonaktif = no-op O(1).
import { perfCount, perfEnabled } from "../lib/perf-debug.ts"
import { scrubSecrets } from "../policy/scrub.ts"
import { type DomainEvent, DURABILITY, EVENT_SCHEMA_VERSION } from "../presentation/events.ts"
import {
  blobPath,
  collectImageHashes,
  collectImageMarkers,
  gcOrphanBlobs,
  hashBytes,
  imageMimeOfBytes,
  MAX_BLOB_BYTES,
  makeImageMarker,
  markerJson,
  markerObject,
  readBlobSync,
  writeBlob,
} from "./blobs.ts"
import { deleteSessionCheckpointsSync } from "./checkpoint.ts"
// `local=true` = SELALU `<cwd>/.minicode/sessions.db`, tanpa fallback ke
// `~/.minicode` global. Fallback global itu benar untuk histori lintas-repo,
// tetapi salah untuk state per-workspace (offset konsumen & persetujuan
// daemon): proyek A yang "melanjutkan" dari progres proyek B adalah bocoran
// scope yang tak pernah bisa dilihat pemakai.
import {
  advanceRunCursor,
  advanceRunCursorInTxn,
  allocateRunId,
  assessRunRecoveryStatus,
  completeRun,
  createRun,
  failRun,
  getActiveRun,
  getRun,
  interruptRun,
  isRunId,
  listRunningSessionsReadOnly,
  listSessionRuns,
  RUN_TERMINAL,
  RunCursorError,
  type RunningSessionInfo,
  RunPendingError,
  type RunRow,
  RunRunningExistsError,
  type RunStatus,
  RunStatusError,
  RunTerminalConflictError,
  setRunPendingTools,
  tombstoneDeadRuns,
  transitionRun,
} from "./db/runs.ts"
import {
  assertWriterEpochInTxn,
  dbPath,
  execBusyRetryOrThrow,
  openSessionHandle as open,
  openSessionDb,
  openWorkspaceSessionDb,
  readWriterEpoch,
  StaleWriterError,
  sessionRowExistsInTxn,
  withBusyRetrySync,
  withSessionDb,
  withSessionDbAsync,
  withSessionRetryTxn,
  withSessionTxn,
} from "./db/schema.ts"
import { deleteJournalFile } from "./journal.ts"
import type { SessionTitleSource } from "./title.ts"
import { normalizeSessionTitle } from "./title.ts"

export type { RunningSessionInfo, RunRow, RunStatus }
export {
  advanceRunCursor,
  allocateRunId,
  assessRunRecoveryStatus,
  completeRun,
  createRun,
  failRun,
  getActiveRun,
  getRun,
  interruptRun,
  isRunId,
  listRunningSessionsReadOnly,
  listSessionRuns,
  openSessionDb,
  openWorkspaceSessionDb,
  RunCursorError,
  RunPendingError,
  RunRunningExistsError,
  RunStatusError,
  RunTerminalConflictError,
  readWriterEpoch,
  StaleWriterError,
  setRunPendingTools,
  tombstoneDeadRuns,
  transitionRun,
  withBusyRetrySync,
}

// JSON-safe serialization: konten binary (Uint8Array) jangan di-stringify jadi
// array ribuan angka — cukup placeholder agar DB tidak menggembung.
// [Audit 2026-12-01 / R10] Binary image tak bisa disimpan utuh di kolom TEXT
// (dan jangan sampai JSON.stringify(Uint8Array) meledak jadi index map).
// Simpan deskriptor actionable; model bisa memanggil read_image lagi.
function describeBinaryForStorage(bytes: Uint8Array): string {
  const mime = imageMimeOfBytes(bytes)
  return mime
    ? `[image omitted after resume: ${mime}, ${bytes.byteLength} bytes; call read_image again to reload]`
    : `[binary: ${bytes.byteLength} bytes]`
}

function safeContent(value: unknown): string {
  if (value instanceof Uint8Array) {
    if (value.byteLength > MAX_BLOB_BYTES) return JSON.stringify(describeBinaryForStorage(value))
    return markerJson(makeImageMarker(value))
  }
  if (Array.isArray(value)) {
    // ContentPart[] dengan image: teks dipertahankan, data menjadi marker hash.
    const hasImage = value.some(
      (p) =>
        p instanceof Uint8Array ||
        (p != null &&
          typeof p === "object" &&
          (p as { data?: unknown }).data instanceof Uint8Array),
    )
    if (hasImage) {
      const parts = value.map((p) => {
        if (p && typeof p === "object" && "text" in p) {
          return { type: "text", text: String((p as { text: unknown }).text) }
        }
        const data =
          p instanceof Uint8Array
            ? p
            : (p as { data?: unknown } | null)?.data instanceof Uint8Array
              ? (p as { data: Uint8Array }).data
              : null
        if (!data) return p
        if (data.byteLength > MAX_BLOB_BYTES) {
          return { type: "text", text: describeBinaryForStorage(data) }
        }
        const mime = (p as { mime?: unknown } | null)?.mime
        return {
          $minicodeImage: makeImageMarker(data, typeof mime === "string" ? mime : undefined),
        }
      })
      return JSON.stringify(parts)
    }
  }
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

const MAX_STORED_EVENT_CHARS = 200_000
const MAX_STORED_STRING_CHARS = 32_000

function hasControlOrEsc(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code === 27 || code === 127 || (code < 32 && code !== 9 && code !== 10 && code !== 13)) {
      return true
    }
  }
  return false
}

function stripAnsi(value: string): string {
  // Fast-path: mayoritas teks bersih dari escape/kontrol — kembalikan langsung
  // tanpa menyalin karakter satu per satu (O(1) alokasi).
  if (!hasControlOrEsc(value)) return value
  let out = ""
  let segStart = 0
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code === 27) {
      if (i > segStart) out += value.slice(segStart, i)
      const next = value[i + 1]
      if (next === "[") {
        i += 2
        while (i < value.length) {
          const current = value.charCodeAt(i)
          if (current >= 0x40 && current <= 0x7e) break
          i++
        }
        segStart = i + 1
        continue
      }
      if (next === "]" || next === "P" || next === "_" || next === "^" || next === "X") {
        i += 2
        while (i < value.length) {
          if (value.charCodeAt(i) === 7) break
          if (value.charCodeAt(i) === 27 && value[i + 1] === "\\") {
            i++
            break
          }
          i++
        }
        segStart = i + 1
        continue
      }
      segStart = i + 1
      continue
    }
    if ((code < 32 && code !== 9 && code !== 10 && code !== 13) || code === 127) {
      if (i > segStart) out += value.slice(segStart, i)
      segStart = i + 1
    }
  }
  if (segStart < value.length) out += value.slice(segStart)
  return out
}

function scrubStoredValue(value: unknown): unknown {
  // [Audit 2026-12-01 / R10] Jangan Object.entries(Uint8Array) -> jutaan index.
  if (value instanceof Uint8Array) return describeBinaryForStorage(value)
  if (typeof value === "string") {
    const clean = stripAnsi(scrubSecrets(value))
    return clean.length > MAX_STORED_STRING_CHARS
      ? `${clean.slice(0, MAX_STORED_STRING_CHARS)}…[truncated]`
      : clean
  }
  if (Array.isArray(value)) return value.slice(0, 1000).map((item) => scrubStoredValue(item))
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = scrubStoredValue(item)
    }
    return out
  }
  return value
}

function encodePresentationEvent(event: DomainEvent): string {
  const value = scrubStoredValue(event) as Record<string, unknown>
  let encoded = JSON.stringify(value)
  if (encoded.length > MAX_STORED_EVENT_CHARS) {
    for (const key of ["message", "summary", "action", "cause", "text", "content"]) {
      if (typeof value[key] === "string")
        value[key] = `[omitted: ${String(value[key]).length} chars]`
    }
    encoded = JSON.stringify(value)
  }
  if (encoded.length > MAX_STORED_EVENT_CHARS) {
    encoded = JSON.stringify({
      eventSeq: event.eventSeq,
      ts: event.ts,
      sessionId: event.sessionId,
      turnId: event.turnId,
      type: event.type,
      truncated: true,
    })
  }
  return encoded
}

function rebasePresentationPayload(payload: string, from: string, to: string): string {
  try {
    const value = JSON.parse(payload) as Record<string, unknown>
    if (value.sessionId === from) value.sessionId = to
    return JSON.stringify(value)
  } catch {
    return payload
  }
}

/**
 * Bentuk minimum tiap tipe event durable. N4.
 *
 * Sebelumnya `decodePresentationEvent` hanya memeriksa enam field skalar lalu
 * `return value as DomainEvent` — blind cast. Akibatnya event yang lolos
 * validasi tapi bentuknya salah (payload terpotong oleh
 * `encodePresentationEvent`, atau baris yang ditulis proses versi lain) tetap
 * masuk ke `reduce`, dan `reduce` yang membaca field yang tidak ada melempar
 * TypeError. Satu event rusak itu menghapus SELURUH presentation state sesi,
 * karena `setup.ts` menangkap lemparannya di sekitar `rebuildFromDurable`.
 *
 * Aturan: lebih baik membuang satu event daripada kehilangan seluruh state.
 * Pembuangan tidak senyap — `loadPresentationEventsWithStats` menghitungnya.
 */
function isValidPlanStep(s: unknown): boolean {
  if (!s || typeof s !== "object") return false
  const step = s as { stepId?: unknown; status?: unknown }
  if (typeof step.stepId !== "string") return false
  return PLAN_STEP_STATUSES.has(step.status as string)
}

const PLAN_STEP_STATUSES = new Set(["pending", "active", "completed", "cancelled", "blocked"])
const PLAN_STATUSES = new Set(["open", "completed", "cancelled"])
// F-TASK-1: status task kanonik (cermin local dari events.ts — persistence tidak
// mengimpor src/ui; literal display distabilkan di sini untuk validasi shape).
const TASK_STATUS_DISPLAY = new Set([
  "PENDING",
  "IN_PROGRESS",
  "VERIFYING",
  "BLOCKED",
  "FAILED",
  "RETRYING",
  "COMPLETED",
  "CANCELLED",
])

/** P2.1: boundary validation untuk link anak (opsional tetapi shape-nya ketat). */
function isValidParentLink(value: unknown): boolean {
  if (value === undefined) return true
  if (!value || typeof value !== "object") return false
  const link = value as Record<string, unknown>
  if (typeof link.parentToolCallId !== "string" || typeof link.childSessionId !== "string")
    return false
  for (const key of ["parentSessionId", "runId"]) {
    if (link[key] !== undefined && typeof link[key] !== "string") return false
  }
  return true
}

function isValidTaskVerification(value: unknown): boolean {
  if (value === undefined) return true
  if (!value || typeof value !== "object") return false
  const v = value as Record<string, unknown>
  return (
    (v.verdict === "passed" || v.verdict === "failed" || v.verdict === "unverified") &&
    typeof v.checkedAt === "string"
  )
}

export function isValidEventShapeForTest(value: Record<string, unknown>): boolean {
  return isValidEventShape(value)
}

function isValidEventShape(value: Record<string, unknown>): boolean {
  const isStr = (k: string): boolean => typeof value[k] === "string"
  const isNum = (k: string): boolean => typeof value[k] === "number"
  const isArr = (k: string): boolean => Array.isArray(value[k])
  const validAttemptId =
    value.attemptId === undefined ||
    (Number.isSafeInteger(value.attemptId) && (value.attemptId as number) > 0)
  if (!isValidParentLink(value.parentLink)) return false
  switch (value.type) {
    case "plan.updated":
      return (
        isStr("planId") &&
        PLAN_STATUSES.has(value.status as string) &&
        isArr("steps") &&
        (value.steps as unknown[]).every(isValidPlanStep)
      )
    case "tool.started": {
      const identity = value.identity as { name?: unknown; qualified?: unknown } | undefined
      const argsSummary = value.argsSummary as { target?: unknown } | undefined
      return (
        isStr("toolCallId") &&
        isNum("stepId") &&
        !!identity &&
        typeof identity.name === "string" &&
        typeof identity.qualified === "string" &&
        !!argsSummary &&
        typeof argsSummary === "object"
      )
    }
    // v7.31: `||` dulu membuat tool.completed dengan hanya `paths` lolos decode,
    // lalu reducer membaca `event.toolCallId` undefined ⇒ seluruh state sesi
    // terhapus. Tool events WAJIB punya toolCallId; hanya file.changed yang
    // boleh divalidasi lewat `paths`.
    case "tool.progress":
    case "tool.completed":
    case "tool.failed":
    case "tool.denied":
    case "tool.cancelled":
      return isStr("toolCallId")
    case "file.changed":
      return isArr("paths")
    // v7.27: `step.started` durable untuk invalidasi cache snapshot UI. Tanpa
    // validator ini, decodePresentationEvent menolaknya saat replay (default false)
    // sehingga prefix progres hilang walau barisnya tersimpan.
    case "step.started":
      return (
        Number.isSafeInteger(value.step) &&
        (value.step as number) >= 0 &&
        (value.total === undefined ||
          (Number.isSafeInteger(value.total) && (value.total as number) > 0)) &&
        (value.label === undefined || isStr("label"))
      )
    case "turn.completed":
      return !!value.summary
    case "turn.continued":
      return (
        typeof value.stepLimit === "number" &&
        Number.isSafeInteger(value.stepLimit) &&
        value.stepLimit > 0 &&
        typeof value.stepsUsed === "number" &&
        Number.isSafeInteger(value.stepsUsed) &&
        value.stepsUsed >= 0 &&
        typeof value.segmentIndex === "number" &&
        Number.isSafeInteger(value.segmentIndex) &&
        value.segmentIndex >= 1 &&
        typeof value.nextStepLimit === "number" &&
        Number.isSafeInteger(value.nextStepLimit) &&
        value.nextStepLimit > 0
      )
    case "turn.failed":
    case "turn.cancelled":
    case "user.message":
    case "turn.started":
    case "checkpoint.created":
      return true
    case "model.delta":
    case "reasoning.delta":
      return isStr("delta") && validAttemptId
    case "model.completed":
      return (
        isStr("text") &&
        (value.stepId === undefined ||
          (Number.isSafeInteger(value.stepId) && (value.stepId as number) >= 0))
      )
    case "reasoning.completed": {
      // ReasoningCompletedEvent menyimpan `{ truncated, expandRef }` tanpa `text`.
      // Menyatukannya dengan `model.completed` dulu menolak seluruh baris
      // `reasoning.completed` saat replay dan memutus paginasi daemon di tengah sesi.
      const ref = value.expandRef as { toolCallId?: unknown; idx?: unknown } | undefined
      return (
        typeof value.truncated === "boolean" &&
        !!ref &&
        typeof ref === "object" &&
        typeof ref.toolCallId === "string" &&
        typeof ref.idx === "number"
      )
    }
    // v7.31: self-title sub-agent (activity.label) adalah durable — tanpa
    // validator ini decodePresentationEvent menolaknya saat replay dan judul
    // manusiawi kembali ke `explore-N` setelah restart.
    case "activity.label":
      return isStr("toolCallId") && isStr("label") && isValidParentLink(value.parentLink)
    case "approval.requested":
      return isStr("approvalId")
    case "approval.settled":
      return isStr("approvalId") && !!value.outcome
    case "test.completed":
      return isNum("passed") && isNum("failed")
    case "verification.observed":
      return (
        isStr("toolCallId") &&
        isStr("invocationId") &&
        (value.verdict === "present" ||
          value.verdict === "absent" ||
          value.verdict === "inconclusive") &&
        isStr("method") &&
        isNum("observedAt")
      )
    case "context.compacted":
      return isStr("reason")
    case "finding.detected":
      return isStr("findingId") && isStr("category")
    case "result.produced":
      return isStr("resultId") && !!value.status
    case "diagnostic.raised":
      return isStr("category") && isStr("message") && validAttemptId
    case "consequence.decided":
      return isStr("verdict") && isStr("failureClass") && isStr("nextAction") && isStr("rationale")
    case "context.cutoff":
      return isStr("reason")
    case "task.status":
      return (
        isStr("taskId") &&
        isStr("status") &&
        TASK_STATUS_DISPLAY.has(value.status as string) &&
        isValidTaskVerification(value.verification)
      )
    default:
      // P2.1: fail-safe. Tipe durable baru wajib punya validator eksplisit;
      // default-true membuat payload rusak dari versi lain lolos ke reducer.
      return false
  }
}

function decodePresentationEvent(payload: string): DomainEvent | null {
  try {
    const value = JSON.parse(payload) as Partial<DomainEvent>
    if (
      typeof value !== "object" ||
      value === null ||
      typeof value.type !== "string" ||
      !DURABILITY[value.type]?.durable ||
      typeof value.eventSeq !== "number" ||
      typeof value.ts !== "number" ||
      typeof value.sessionId !== "string" ||
      typeof value.turnId !== "number"
    )
      return null
    // Stub hasil truncate (`encodePresentationEvent`) hanya punya Base +
    // `truncated`. Tolak eksplisit supaya tidak pernah sampai ke `reduce`.
    if ((value as { truncated?: unknown }).truncated === true) return null
    // P2.1: versi skema. Absen = v1 (kompatibilitas replay lama); versi masa
    // depan ditolak fail-safe, bukan dibaca dengan cast yang berasumsi shape.
    const version = (value as { v?: unknown }).v
    if (
      version !== undefined &&
      (typeof version !== "number" ||
        !Number.isInteger(version) ||
        version < 1 ||
        version > EVENT_SCHEMA_VERSION)
    )
      return null
    if (!isValidEventShape(value as unknown as Record<string, unknown>)) return null
    return value as DomainEvent
  } catch {
    return null
  }
}

export interface PresentationEventLoad {
  events: DomainEvent[]
  /** Baris yang dibuang `decodePresentationEvent`. N4: tidak boleh senyap. */
  rejected: number
}

export function loadPresentationEventsWithStats(id: string, cwd?: string): PresentationEventLoad {
  const db = open(cwd)
  try {
    const rows = db
      .prepare("SELECT payload FROM presentation_events WHERE session_id = ? ORDER BY event_seq")
      .all(id) as { payload: string }[]
    const events: DomainEvent[] = []
    let rejected = 0
    for (const row of rows) {
      const event = decodePresentationEvent(row.payload)
      if (event) events.push(event)
      else rejected++
    }
    return { events, rejected }
  } finally {
    db.close()
  }
}

export function loadPresentationEvents(id: string, cwd?: string): DomainEvent[] {
  return loadPresentationEventsWithStats(id, cwd).events
}

/**
 * Muat hanya event `user.message` sebelum `beforeEventSeq` (untuk sesi legacy pra-turn_ledger)
 * agar `listUserTurns()` tidak perlu menarik dan mem-parse ribuan event tool/delta.
 */
export function loadLegacyUserMessageEvents(
  sessionId: string,
  beforeEventSeq: number,
  cwd?: string,
  opts?: { readOnly?: boolean },
): Array<Extract<DomainEvent, { type: "user.message" }>> {
  if (!Number.isFinite(beforeEventSeq) || beforeEventSeq <= 1) return []
  const db = opts?.readOnly ? openSessionReadOnly(cwd) : open(cwd)
  if (!db) return []
  try {
    const rows = db
      .prepare(
        "SELECT payload FROM presentation_events WHERE session_id = ? AND type = 'user.message' AND event_seq < ? ORDER BY event_seq",
      )
      .all(sessionId, beforeEventSeq) as { payload: string }[]
    const out: Array<Extract<DomainEvent, { type: "user.message" }>> = []
    for (const row of rows) {
      const ev = decodePresentationEvent(row.payload)
      if (ev && ev.type === "user.message") out.push(ev)
    }
    return out
  } finally {
    db.close()
  }
}

/** Hitung kompaksi durable via kolom `type` (jangan muat+decode seluruh
 * presentation_events — resume dulu tarik semua baris hanya untuk hitung revisi). */
export function countDurableCompactionEvents(sessionId: string, cwd?: string): number {
  const db = open(cwd)
  try {
    const row = db
      .prepare(
        "SELECT COUNT(*) AS n FROM presentation_events WHERE session_id = ? AND type = 'context.compacted'",
      )
      .get(sessionId) as { n: number } | null
    return row?.n ?? 0
  } finally {
    db.close()
  }
}

// P2.12 — baca rentang untuk replay konsumen. WAJIB ada: `loadPresentationEvents`
// memuat SELURUH riwayat ke memori, dan konsumen yang attach dengan offset lama
// akan menarik seluruh sesi (ratusan ribu baris) hanya untuk 200 event terakhir
// yang belum diproses. Rentang + LIMIT membuat pemakaian memori daemon terikat
// pada apa yang benar-benar diminta, bukan pada usia sesi.
export interface PresentationEventRange {
  events: DomainEvent[]
  rejected: number
  /** Kepala kanonik sesi saat baca (untuk memastikan replay tak meleset). */
  head: number
  /** `event_seq` tertinggi yang dipindai di halaman ini (termasuk baris yang ditolak). */
  lastSeq?: number
}

export function loadPresentationEventsRange(
  id: string,
  fromSeq: number,
  limit: number,
  cwd?: string,
): PresentationEventRange {
  const db = open(cwd)
  try {
    const head = presentationHead(id, cwd, db)
    const capped = Math.max(1, Math.min(Number.isInteger(limit) ? limit : 200, 1000))
    // Clamp ke >= 0 (bukan 1): eventSeq kanonik dimulai dari 1 pada jalur
    // produksi, tapi memotong pada 1 akan menjatuhkan baris 0 bila ada — dan
    // replay yang kehilangan SATU event pertama sudah cukup untuk merusak
    // urutan yang dijanjikan konsumen.
    const start = Number.isInteger(fromSeq) && fromSeq > 0 ? fromSeq : 0
    const rows = db
      .prepare(
        "SELECT event_seq, payload FROM presentation_events WHERE session_id = ? AND event_seq >= ? ORDER BY event_seq LIMIT ?",
      )
      .all(id, start, capped) as { event_seq: number; payload: string }[]
    const events: DomainEvent[] = []
    let rejected = 0
    let lastSeq: number | undefined
    for (const row of rows) {
      lastSeq = row.event_seq
      const event = decodePresentationEvent(row.payload)
      if (event) events.push(event)
      else rejected++
    }
    return { events, rejected, head, ...(lastSeq !== undefined ? { lastSeq } : {}) }
  } finally {
    db.close()
  }
}

/**
 * Kepala `presentation_events` (seq tertinggi). `-1` bila belum ada event —
 * -1 = "tak ada", bukan 0 (seq mulai dari 1; 0 akan disalahartikan sebagai
 * "satu event sudah terkirim").
 */
export function presentationHead(id: string, cwd?: string, reuse?: Database): number {
  if (reuse !== undefined) {
    const row = reuse
      .prepare("SELECT MAX(event_seq) AS head FROM presentation_events WHERE session_id = ?")
      .get(id) as { head: number | null } | null
    return row?.head ?? -1
  }
  return withSessionDb(cwd, (db) => {
    const row = db
      .prepare("SELECT MAX(event_seq) AS head FROM presentation_events WHERE session_id = ?")
      .get(id) as { head: number | null } | null
    return row?.head ?? -1
  })
}

/**
 * Kepala `messages` lintas thread (bukan per-thread): frontier konsumen harus
 * mewakili seluruh sesi, dan memilih satu thread akan membuat sesi dengan fork
 * terlihat "mandek" padahal terus menulis di thread lain.
 * `-1` bila belum ada pesan (sama alasan dengan `presentationHead`).
 */
export function messageHead(id: string, cwd?: string): number {
  return withSessionDb(cwd, (db) => {
    const row = db
      .prepare("SELECT MAX(seq) AS head FROM messages WHERE session_id = ?")
      .get(id) as { head: number | null } | null
    return row?.head ?? -1
  })
}

/**
 * Hitung jumlah pesan kanonik satu thread tanpa mendekode isinya. Dipakai
 * turn-start yang ringan agar tidak perlu `loadThreadHistoryWithSeq` hanya
 * untuk mengisi `before_seq` (rewind punya fallback SQL saat before_messages
 * tidak disimpan).
 */
export function countThreadMessages(id: string, threadId: string, cwd?: string): number {
  return withSessionDb(cwd, (db) => {
    const row = db
      .prepare(
        "SELECT COUNT(*) AS n FROM messages WHERE session_id = ? AND (thread_id = ? OR thread_id IS NULL)",
      )
      .get(id, threadId) as { n: number | null } | null
    return row?.n ?? 0
  })
}

export interface PresentationPersistStats {
  written: number
  duplicates: number
  collisions: number
}

/**
 * Representasi kanonis satu payload untuk perbandingan identitas P2.11:
 * stringify JSON dengan kunci terurut rekursif. Perbandingan string mentah
 * tidak stabil (urutan kunci sisipan bisa berbeda untuk payload yang sama),
 * jadi retransmisi identik harus dibandingkan dalam bentuk kanonis ini.
 */
export function canonicalizePresentationPayload(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null"
  if (Array.isArray(value)) return `[${value.map(canonicalizePresentationPayload).join(",")}]`
  const record = value as Record<string, unknown>
  const keys = Object.keys(record).sort()
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalizePresentationPayload(record[key])}`).join(",")}}`
}

/** Bandingkan dua payload tersimpan/ter-encode secara kanonis (tahan urutan kunci). */
function sameCanonicalPayload(a: string, b: string): boolean {
  if (a === b) return true
  try {
    return (
      canonicalizePresentationPayload(JSON.parse(a)) ===
      canonicalizePresentationPayload(JSON.parse(b))
    )
  } catch {
    return false
  }
}

function appendPresentationEventsInTxn(
  db: Database,
  id: string,
  durable: readonly DomainEvent[],
  opts: { expectedEpoch?: number } | undefined,
  stats: PresentationPersistStats,
): void {
  // P2.2: pagar generasi di dalam txn yang sama dengan tulis (bukan
  // check-then-write terpisah). Absennya baris sesi + ekspektasi 0 =
  // sesi pra-save pertama: diizinkan (baris dibuat oleh saveSession).
  if (opts?.expectedEpoch !== undefined) assertWriterEpochInTxn(db, id, opts.expectedEpoch)
  const existing = db.prepare(
    "SELECT payload FROM presentation_events WHERE session_id = ? AND event_seq = ?",
  )
  const insert = db.prepare(
    "INSERT OR IGNORE INTO presentation_events (session_id, event_seq, type, turn_id, ts, payload) VALUES (?, ?, ?, ?, ?, ?)",
  )
  for (const event of durable) {
    const payload = encodePresentationEvent(event)
    // P2.11: bedakan duplikat vs tabrakan pada identitas yang sama.
    // Duplikat (payload kanonis identik) = idempoten, lewati diam-diam.
    // Tabrakan (payload berbeda) = pertahankan baris existing, tolak yang
    // datang, hitung + diagnostik — jangan pernah menimpa, jangan simpulkan
    // apa pun tentang runtime dari tabrakan ini.
    const row = existing.get(id, event.eventSeq) as { payload: string } | undefined
    if (row) {
      if (sameCanonicalPayload(row.payload, payload)) {
        stats.duplicates++
      } else {
        stats.collisions++
        process.stderr.write(
          `[warn] presentation identity collision (session ${id} seq ${event.eventSeq} type ${event.type}): kept existing row, rejected incoming\n`,
        )
      }
      continue
    }
    insert.run(id, event.eventSeq, event.type, event.turnId, event.ts, payload)
    stats.written++
  }
}

export async function appendPresentationEvents(
  id: string,
  cwd: string | undefined,
  events: readonly DomainEvent[],
  opts?: { expectedEpoch?: number },
): Promise<PresentationPersistStats> {
  const stats: PresentationPersistStats = { written: 0, duplicates: 0, collisions: 0 }
  const durable = events.filter((event) => DURABILITY[event.type]?.durable)
  if (durable.length === 0) return stats
  const __t = perfEnabled() ? performance.now() : 0
  try {
    await withSessionDbAsync(cwd, async (db) => {
      const runTxn = () => appendPresentationEventsInTxn(db, id, durable, opts, stats)
      await withBusyRetry(() => withSessionTxn(db, runTxn, true))
    })
    return stats
  } finally {
    perfCount(
      "persist.appendPresentationEvents",
      perfEnabled() ? performance.now() - __t : 0,
      durable.length,
    )
  }
}

/**
 * Varian sinkron `appendPresentationEvents` untuk jalur sinyal (`SIGTERM`/`SIGHUP`)
 * agar event terminal (`turn.cancelled`) sempat tersimpan sebelum `process.exit()`.
 */
export function appendPresentationEventsSync(
  id: string,
  cwd: string | undefined,
  events: readonly DomainEvent[],
  opts?: { expectedEpoch?: number },
): PresentationPersistStats {
  const stats: PresentationPersistStats = { written: 0, duplicates: 0, collisions: 0 }
  const durable = events.filter((event) => DURABILITY[event.type]?.durable)
  if (durable.length === 0) return stats
  return withSessionRetryTxn(cwd, "appendPresentationEventsSync", (db) => {
    appendPresentationEventsInTxn(db, id, durable, opts, stats)
    return stats
  })
}

// SQLITE_BUSY / database-is-locked bisa muncul saat Pool(3) sub-agent menulis
// bersamaan meski WAL+busy_timeout aktif (terutama Windows). Retry singkat
// P0.2: async + Bun.sleep agar tidak block event-loop (sebelumnya Atomics.wait freeze 175ms).
//
// Diekspor (seam aditif, bukan refactor) supaya jalur retry bisa diuji langsung.
// Sebelum ini tidak ada satu pun test yang menyuntik SQLITE_BUSY, sehingga
// "retry bekerja" adalah klaim tanpa bukti.
export async function withBusyRetry<T>(fn: () => T, attempts = 3): Promise<T> {
  let last: unknown
  for (let i = 0; i < attempts; i++) {
    try {
      return fn()
    } catch (e) {
      if (!isSqliteContention(e)) throw e
      last = e
      await Bun.sleep(25 * 2 ** i)
    }
  }
  throw last
}

type StoredMsg = {
  role: string
  content: unknown
  toolCalls?: unknown
  toolCallId?: string
  name?: string
  reasoning?: string
  isError?: boolean
}
type Norm = [string, string, string, string | null, string | null, string | null, number]
// Cache normalisasi per objek pesan untuk jalur persist panas. Hanya dipakai
// bila field yang bisa diubah semuanya primitif (content/reasoning string,
// toolCalls absen) lalu signature dicek ulang sebelum cache dipakai — mencegah
// cache basi tanpa melemahkan prefix comparison terhadap DB.
const normalizedMessageCache = new WeakMap<
  object,
  {
    role: string
    content: string
    toolCalls: unknown
    toolCallId: unknown
    name: unknown
    reasoning: unknown
    isError: boolean
    tuple: Norm
  }
>()
function normalizeMessageTupleForDedup(m: StoredMsg): Norm {
  const cacheable =
    typeof m === "object" &&
    m !== null &&
    typeof m.role === "string" &&
    typeof m.content === "string" &&
    (m.toolCalls === undefined || m.toolCalls === null) &&
    (m.reasoning === undefined || typeof m.reasoning === "string") &&
    (m.toolCallId === undefined || m.toolCallId === null || typeof m.toolCallId === "string") &&
    (m.name === undefined || m.name === null || typeof m.name === "string")
  if (cacheable) {
    const key = m as unknown as object
    const hit = normalizedMessageCache.get(key)
    if (
      hit &&
      hit.role === m.role &&
      hit.content === m.content &&
      hit.toolCalls === m.toolCalls &&
      hit.toolCallId === m.toolCallId &&
      hit.name === m.name &&
      hit.reasoning === m.reasoning &&
      hit.isError === (m.isError === true)
    ) {
      return hit.tuple
    }
    const tuple: Norm = [
      m.role,
      safeContent(m.content),
      safeContent(m.toolCalls ?? null),
      (m.toolCallId ?? null) as string | null,
      (m.name ?? null) as string | null,
      typeof m.reasoning === "string" ? safeContent(m.reasoning) : null,
      m.isError === true ? 1 : 0,
    ]
    normalizedMessageCache.set(key, {
      role: m.role,
      content: m.content as string,
      toolCalls: m.toolCalls,
      toolCallId: m.toolCallId,
      name: m.name,
      reasoning: m.reasoning,
      isError: m.isError === true,
      tuple,
    })
    return tuple
  }
  return [
    m.role,
    safeContent(m.content),
    safeContent(m.toolCalls ?? null),
    (m.toolCallId ?? null) as string | null,
    (m.name ?? null) as string | null,
    // reasoning & is_error WAJIB ikut prefix comparison. Kalau tidak, perubahan
    // HANYA pada kedua field itu dianggap "tak berubah" dan incremental append
    // melewatkannya — persis kelas bug F-05.
    typeof m.reasoning === "string" ? safeContent(m.reasoning) : null,
    m.isError === true ? 1 : 0,
  ]
}

// Batasi pembersihan TTL otomatis dari jalur simpan panas maksimal 1× per 60 menit.
const AUTO_PURGE_INTERVAL_MS = 60 * 60 * 1000
let lastAutoPurgeAt = 0

/** Kuota blob per sesi. 0 = nonaktif. Default 32 MB. */
const DEFAULT_BLOB_SESSION_QUOTA_BYTES = 32 * 1024 * 1024

function blobSessionQuotaBytes(): number {
  const raw = process.env.MINICODE_BLOB_MAX_BYTES_PER_SESSION
  if (raw == null || raw === "") return DEFAULT_BLOB_SESSION_QUOTA_BYTES
  const n = Number(raw)
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : DEFAULT_BLOB_SESSION_QUOTA_BYTES
}

/** Byte blob yang masih direferensikan satu sesi (meta join refs). */
function sessionBlobBytes(db: Database, sessionId: string): number {
  try {
    const row = db
      .prepare(
        "SELECT COALESCE(SUM(bytes), 0) AS n FROM blob_meta WHERE hash IN (SELECT hash FROM blob_refs WHERE session_id = ?)",
      )
      .get(sessionId) as { n: number } | null
    return typeof row?.n === "number" ? row.n : 0
  } catch {
    return 0
  }
}

/**
 * Hitung jumlah turn kanonik sesi berbasis `turn_ledger.ordinal` lebih dulu
 * (mencakup turn yang gagal cepat sebelum menulis pesan), lalu fallback/max ke
 * `turns.turn_idx + 1` untuk sesi legacy atau test yang menulis `turns` langsung.
 */
function readSessionTurnCount(db: Database, sessionId: string): number {
  let ledgerMax: number | null = null
  try {
    const row = db
      .prepare("SELECT MAX(ordinal) AS m FROM turn_ledger WHERE session_id = ?")
      .get(sessionId) as { m: number | null } | null
    if (row?.m != null && Number.isFinite(row.m) && row.m > 0) ledgerMax = row.m
  } catch {
    // DB lama tanpa tabel turn_ledger jatuh ke turns.
  }
  const turnRow = db
    .prepare("SELECT MAX(turn_idx) AS m FROM turns WHERE session_id = ?")
    .get(sessionId) as { m: number | null } | null
  const turnsCount = turnRow?.m != null ? turnRow.m + 1 : 0
  return ledgerMax !== null ? Math.max(ledgerMax, turnsCount) : turnsCount
}

/**
 * Hitung `turn_idx` 0-based berikutnya pada tabel `turns`, diselaraskan dengan
 * `ordinal - 1` dari `turn_ledger` bila tersedia agar turn gagal tidak
 * menciptakan penyimpangan indeks.
 */
function nextTurnIdxInTxn(db: Database, sessionId: string, turnOrdinal?: number): number {
  const maxRow = db
    .prepare("SELECT MAX(turn_idx) as m FROM turns WHERE session_id = ?")
    .get(sessionId) as { m: number | null } | null
  const seqIdx = (maxRow?.m ?? -1) + 1
  if (typeof turnOrdinal === "number" && Number.isFinite(turnOrdinal) && turnOrdinal > 0) {
    return Math.max(seqIdx, Math.floor(turnOrdinal) - 1)
  }
  return seqIdx
}

/** Catat meta+ref untuk marker gambar pada satu baris pesan. */
function recordBlobRefs(
  db: Database,
  sessionId: string,
  threadId: string,
  seq: number,
  content: unknown,
  now = Date.now(),
): void {
  const markers = collectImageMarkers(content)
  if (markers.length === 0) return
  const insMeta = db.prepare(
    "INSERT OR IGNORE INTO blob_meta(hash, bytes, mime, created_at) VALUES (?, ?, ?, ?)",
  )
  const insRef = db.prepare(
    "INSERT OR IGNORE INTO blob_refs(session_id, thread_id, seq, hash) VALUES (?, ?, ?, ?)",
  )
  for (const marker of markers) {
    insMeta.run(marker.hash, marker.bytes, marker.mime, now)
    insRef.run(sessionId, threadId, seq, marker.hash)
  }
}

export async function saveSession(
  id: string,
  cwd: string | undefined,
  system: string | undefined,
  messages: readonly unknown[],
  usage: unknown,
  // P2.2: pagar mutasi. Disediakan composition root (satu penulis); pemanggil
  // legacy/test tanpa epoch memakai jalur tak-berpagar (tercatat di guard).
  // P2.6: runId opsional — baris BARU (bukan adopsi) dicap milik run ini dan
  // kursor run maju ke head dalam txn yang SAMA (atomik histori+kursor).
  opts?: {
    expectedEpoch?: number
    runId?: string
    workMode?: "DISCUSS" | "EXECUTE"
    model?: string
    permissionMode?: string
    turnOrdinal?: number
  },
) {
  const __t = perfEnabled() ? performance.now() : 0
  try {
    await withSessionDbAsync(cwd, async (db) => {
      const now = Date.now()
      // Kuota hanya relevan bila ada data gambar biner baru; sesi teks murni
      // tidak perlu query SUM blob_meta/blob_refs setiap save.
      let hasBlobData = false
      for (const raw of messages) {
        const content = (raw as { content?: unknown } | null)?.content
        if (content instanceof Uint8Array) {
          hasBlobData = true
          break
        }
        if (Array.isArray(content)) {
          for (const part of content) {
            if ((part as { data?: unknown } | null)?.data instanceof Uint8Array) {
              hasBlobData = true
              break
            }
          }
          if (hasBlobData) break
        }
      }
      if (hasBlobData) {
        const quota = blobSessionQuotaBytes()
        const remaining = quota > 0 ? Math.max(0, quota - sessionBlobBytes(db, id)) : Infinity
        await persistMessageBlobs(messages, cwd, remaining)
      }
      const expiredCwds = new Set<string>()
      const runTxn = () => {
        // P2.2: CAS generasi + mutasi = SATU transaksi. Lempar di sini → rollback
        // total (tak ada tulis parsial), dan withBusyRetry tak menyentuh error ini
        // (bukan SQLITE_BUSY) sehingga tak ada retry buta.
        if (opts?.expectedEpoch !== undefined) assertWriterEpochInTxn(db, id, opts.expectedEpoch)
        const existing = db
          .prepare("SELECT created_at, updated_at FROM sessions WHERE id = ?")
          .get(id) as { created_at: number; updated_at: number | null } | null
        const createdAt = existing?.created_at ?? now
        // P2.2: upsert MEMPERTAHANKAN writer_epoch. INSERT OR REPLACE menghapus
        // lalu menyisipkan ulang (epoch kembali 0!) — dilarang untuk baris sesi.
        db.prepare(
          "INSERT INTO sessions (id, created_at, updated_at, cwd, system, writer_epoch, work_mode, model, permission_mode) VALUES (?, ?, ?, ?, ?, COALESCE((SELECT writer_epoch FROM sessions WHERE id = ?), 0), ?, ?, ?) ON CONFLICT(id) DO UPDATE SET updated_at = excluded.updated_at, cwd = CASE WHEN excluded.cwd = '' THEN sessions.cwd ELSE excluded.cwd END, system = CASE WHEN excluded.system = '' THEN sessions.system ELSE excluded.system END, work_mode = COALESCE(excluded.work_mode, sessions.work_mode), model = COALESCE(excluded.model, sessions.model), permission_mode = COALESCE(excluded.permission_mode, sessions.permission_mode)",
        ).run(
          id,
          createdAt,
          now,
          cwd ?? "",
          system ?? "",
          id,
          opts?.workMode ?? null,
          opts?.model ?? null,
          opts?.permissionMode ?? null,
        )
        // P2.4: histori dimiliki default Thread — ensure atomik dalam txn yang
        // sama (sesi + thread tak pernah terpisah; tak ada sesi threadless yang
        // durable). Backfill NULL aditif; archived menolak tulis (dorman).
        const thread = ensureDefaultThreadInTxn(db, id, now)
        if (thread.status === "archived") throw new ThreadArchivedError(id, thread.thread_id)
        const tid = thread.thread_id
        const ins = db.prepare(
          "INSERT INTO messages (session_id, thread_id, seq, role, content, toolCalls, toolCallId, name, reasoning, is_error, ts, event_id, run_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        // StoredMsg/Norm/norm: modul-level (dipakai saveSession + shrinkThreadHistory).
        // F-05: JANGAN pakai messages.length sebagai proksi perubahan. Kompaksi
        // (atau replace apa pun) bisa mengganti N pesan dengan N pesan BERBEDA —
        // panjang sama, isi beda. Tanpa verifikasi prefix, tulis dilewat dan
        // resume memuat sejarah basi. Bandingkan prefix tersimpan dengan incoming:
        // sama persis = re-save (bukan turn baru, jaga guard anti turn-hantu);
        // prefix sama + tumbuh = append; selain itu = rewrite penuh.
        // P2.4: pembanding prefix dibatasi histori default Thread (inklusif NULL
        // transisional untuk baris pra-backfill; pasca-backfill tak ada NULL).
        const stored = db
          .prepare(
            "SELECT seq, role, content, toolCalls, toolCallId, name, reasoning, is_error FROM messages WHERE session_id = ? AND (thread_id = ? OR thread_id IS NULL) ORDER BY seq",
          )
          .all(id, tid) as {
          seq: number
          role: string
          content: string
          toolCalls: string
          toolCallId: string | null
          name: string | null
          reasoning: string | null
          is_error: number | null
        }[]
        const known = stored.length
        let prefixSame = stored.length <= messages.length
        if (prefixSame) {
          for (let i = 0; i < stored.length; i++) {
            const want = normalizeMessageTupleForDedup(messages[i] as StoredMsg)
            const got = stored[i]!
            if (
              got.seq !== i ||
              got.role !== want[0] ||
              // v0.33 (audit): baris legacy bisa punya content/toolCalls NULL.
              // Tanpa coalesce, prefix selalu dianggap berubah → RefusedHistoryRewrite
              // berulang tiap saveSession. Samakan dengan field lain di bawah.
              (got.content ?? "") !== (want[1] ?? "") ||
              (got.toolCalls ?? "") !== (want[2] ?? "") ||
              (got.toolCallId ?? null) !== want[3] ||
              (got.name ?? null) !== want[4] ||
              (got.reasoning ?? null) !== want[5] ||
              (got.is_error ?? 0) !== want[6]
            ) {
              prefixSame = false
              break
            }
          }
        }
        const changed = !prefixSame || stored.length !== messages.length
        if (changed && prefixSame) {
          // incremental append-only: cukup insert pesan baru (umumnya 1 turn).
          // P2.5: tiap baris baru mendapat event_id fresh SATU KALI di sini;
          // save ulang identik = no-op (prefixSame) sehingga id stabil.
          // P2.6: baris baru dicap run_id pemanggil (bila ada).
          //
          // [T-004 OBSERVATION] `ts` WAJIB per-baris, bukan satu `now` untuk seluruh
          // batch. Dengan satu nilai, seluruh riwayat yang tersimpan lewat jalur ini
          // berbagi timestamp identik (sesi 17b6a5ff: 159 pesan / 1 nilai) sehingga
          // linimasa tidak bisa direkonstruksi dari DB sama sekali. Penjaga monotonic
          // mempertahankan invariant yang selama ini tak sengaja berlaku: ts tidak
          // pernah mundur terhadap seq (jam sistem bisa mundur/NTP koreksi).
          let stamp = now
          for (let i = known; i < messages.length; i++) {
            const m = messages[i] as StoredMsg
            const w = normalizeMessageTupleForDedup(m)
            stamp = Math.max(stamp, Date.now())
            ins.run(
              id,
              tid,
              i,
              w[0],
              w[1],
              w[2],
              w[3],
              w[4],
              w[5],
              w[6],
              stamp,
              allocateHistoryEventId(),
              opts?.runId ?? null,
            )
            recordBlobRefs(db, id, tid, i, w[1], stamp)
          }
        } else if (changed) {
          // P2.7: saveSession APPEND-ONLY. Riwayat menyusut ATAU prefix berubah
          // (kompaksi N→N) DITOLAK eksplisit — bukan ditulis ulang diam-diam.
          // Jalur eksplisit: shrinkThreadHistory (berpagar epoch, menolak run
          // live, mencatat provenance, menginvalidasi proyeksi, satu txn).
          // Menghapus cabang DELETE+rewrite implisit menutup jalur destruktif
          // tanpa provenance (guard P2.7 menegakkannya tetap hilang).
          // P3.1-retarget: bedakan "kanonik tumbuh melampaui buffer" dari
          // lipatan/divergensi buffer sendiri — pembedanya dibawa dalam error
          // (grewBeyondBuffer) agar composition root menolak shrink otomatis pada
          // kasus pertama. Perbandingan field IDENTIK dengan loop prefix di atas
          // (F-05); bila loop itu berubah, sinkronkan keduanya.
          let grewBeyondBuffer = false
          if (stored.length > messages.length) {
            grewBeyondBuffer = true
            for (let i = 0; i < messages.length; i++) {
              const want = normalizeMessageTupleForDedup(messages[i] as StoredMsg)
              const got = stored[i]!
              if (
                got.seq !== i ||
                got.role !== want[0] ||
                got.content !== want[1] ||
                got.toolCalls !== want[2] ||
                (got.toolCallId ?? null) !== want[3] ||
                (got.name ?? null) !== want[4] ||
                (got.reasoning ?? null) !== want[5] ||
                (got.is_error ?? 0) !== want[6]
              ) {
                grewBeyondBuffer = false
                break
              }
            }
          }
          throw new RefusedHistoryRewriteError(
            id,
            tid,
            `stored=${stored.length} incoming=${messages.length} prefixSame=${prefixSame}`,
            grewBeyondBuffer,
          )
        }
        // P2.4: head cache = MAX(seq) histori thread ini (-1 bila kosong).
        const head = recomputeThreadHeadInTxn(db, id, tid)
        // P2.6: kursor run maju ke head DALAM txn yang sama (atomik histori +
        // kursor: event durable TANPA kursor basi, dan sebaliknya, tak mungkin
        // terpisah). Baris terminal dibekukan (persist-duplikat pasca-terminal
        // = no-op aman, bukan pergerakan).
        if (opts?.runId !== undefined) {
          // Kepemilikan run diverifikasi (bukan diasumsikan): run milik sesi+thread
          // lain tidak boleh "menyerap" kursor histori ini.
          const runRow = db
            .prepare("SELECT session_id, thread_id FROM runs WHERE run_id = ?")
            .get(opts.runId) as { session_id: string; thread_id: string } | null
          if (!runRow) throw new Error(`run not found: ${opts.runId}`)
          if (runRow.session_id !== id || runRow.thread_id !== tid)
            throw new Error(`run ${opts.runId} does not belong to ${id}/${tid}`)
          // Kursor = posisi histori milik run ini. Baris head yang dicap run lain
          // (mis. turn gagal dini dengan 0 pesan baru → `changed === false`) tak boleh
          // diklaim oleh `opts.runId` (menghindari false-alarm `RUN_CURSOR_FOREIGN`).
          // Run terminal beku: persist pasca-terminal = no-op kursor (histori tetap durable).
          if (changed && head >= 0) {
            const status = db
              .prepare("SELECT status FROM runs WHERE run_id = ?")
              .get(opts.runId) as {
              status: string
            }
            if (!RUN_TERMINAL.has(status.status)) advanceRunCursorInTxn(db, opts.runId, head, id)
          }
        }
        if (usage) {
          // Audit #08 P1 (§16): baris turns = turn SELESAI, bukan panggilan save.
          // Menyimpan ulang riwayat yang sama (retry/crash antara save dan
          // finalize) sebelumnya menambah turn_idx hantu — suppressor stitch
          // palsu di decideRecovery (turn yang tak pernah durable dikira ada).
          // Aturan: tumbuh (pesan baru), susut, atau isi berubah (rewrite
          // pasca-kompaksi) = turn terjadi; sama persis = re-save, bukan turn baru.
          if (changed) {
            const nextIdx = nextTurnIdxInTxn(db, id, opts?.turnOrdinal)
            db.prepare(
              "INSERT INTO turns (session_id, turn_idx, usage, ts) VALUES (?, ?, ?, ?)",
            ).run(id, nextIdx, JSON.stringify(usage), now)
          }
        }
        // TTL: hapus sesi basi + orphan rows dengan throttle per-jam di jalur simpan panas
        // (fungsi purgeExpired langsung tetap menjalankan penuh saat dipanggil eksplisit).
        if (now - lastAutoPurgeAt >= AUTO_PURGE_INTERVAL_MS) {
          lastAutoPurgeAt = now
          try {
            purgeExpired(db, now, expiredCwds)
          } catch (e) {
            process.stderr.write(`[warn] persistence: TTL purge failed: ${(e as Error).message}\n`)
          }
        }
      }
      await withBusyRetry(() => withSessionTxn(db, runTxn, true))
      // [Audit 2026-12-02] File GC SETELAH commit: jangan lakukan unlink di
      // dalam transaksi tulis. Grace 1 jam melindungi blob proses lain yang
      // belum sempat commit barisnya. Pakai handle DB yang SAMA (bukan buka
      // ulang per cwd, yang bisa menunjuk DB berbeda).
      for (const expiredCwd of expiredCwds) {
        sweepBlobsForDatabase(db, expiredCwd, 60 * 60 * 1000)
      }
    })
  } finally {
    perfCount("persist.saveSession", perfEnabled() ? performance.now() - __t : 0, messages.length)
  }
}

// TTL default 30 hari; MINICODE_SESSION_TTL_DAYS=0 = simpan selamanya.
export function getSessionTtlDays(): number {
  const raw = process.env.MINICODE_SESSION_TTL_DAYS
  if (raw == null || raw === "") return 30
  const n = Number(raw)
  return Number.isFinite(n) && n >= 0 ? n : 30
}

/** Hapus berkas attachment lokal milik sesi (best-effort agar purge/delete tidak meninggalkan sampah disk). */
function removeSessionAttachmentsSync(sid: string, cwd?: string): void {
  try {
    const safeSid = sid.replace(/[^A-Za-z0-9_.-]+/g, "_")
    if (safeSid) {
      rmSync(join(cwd ?? process.cwd(), ".minicode", "attachments", safeSid), {
        recursive: true,
        force: true,
      })
    }
  } catch {}
}

export function purgeExpired(
  db: Database,
  now = Date.now(),
  /**
   * [Audit 2026-12-02] Workspace yang kehilangan sesi. File sidecar TIDAK
   * dihapus di sini (ini berjalan di dalam transaksi tulis); pemanggil
   * melakukan sweep setelah commit.
   */
  expiredCwds?: Set<string>,
): number {
  const days = getSessionTtlDays()
  if (days <= 0) return 0
  const ttlMs = days * 24 * 60 * 60 * 1000
  const cutoff = now - ttlMs
  // [PHASE 6Q] F6. Collect the expiring ids BEFORE deleting anything, then run
  // each through the CANONICAL deletion operation.
  //
  // Previously this deleted `sessions` and cascaded over the session-side tables
  // but never touched `tasks.db`, so every TTL-purged session orphaned its task
  // rows AND their execution lineage - which, after 6P, would include durable
  // `execution_owner` markers pointing at generations that can never be
  // reconciled. `deleteSession` had the right behaviour (6K D4) and this did not;
  // two deletion architectures, one of them a bug.
  //
  // `purgeExpired` is SYNC, so the canonical operation is driven synchronously
  // here: the session-side deletes are the same statements, in one transaction,
  // in the same order, with the same "tasks first" residue - see
  // `deleteSessionCompletely` for the full ordering argument. It is shared rather
  // than duplicated for exactly that reason: 6O ADR-9's rule is ONE deletion
  // architecture, so the ordering cannot drift between these two entry points.
  const expiring = db
    .prepare(`SELECT id, cwd FROM sessions WHERE COALESCE(updated_at, created_at) < ?`)
    .all(cutoff) as { id: string; cwd?: string | null }[]

  if (expiring.length > 0) {
    const { TaskStore } = require("../task/store.ts") as typeof import("../task/store.ts")
    const { deleteTodoFilesSync } = require("../tools/todo.ts") as typeof import("../tools/todo.ts")
    const fallbackCwd = sessionCwdOf(db, expiring)
    const byCwd = new Map<string | undefined, string[]>()
    for (const row of expiring) {
      const key = row.cwd || fallbackCwd
      const list = byCwd.get(key) ?? []
      list.push(row.id)
      byCwd.set(key, list)
    }
    for (const [cwd, ids] of byCwd) {
      const tasks = new TaskStore(cwd)
      const resolvedCwd = cwd ?? process.cwd()
      expiredCwds?.add(resolvedCwd)
      for (const sid of ids) {
        // 1. invalidate in-flight executions, 2. remove task rows, 3. remove derived todo/plan files & attachments.
        tasks.bumpSessionIncarnation(sid)
        tasks.deleteSessionTasks(sid)
        deleteTodoFilesSync(sid, resolvedCwd)
        removeSessionAttachmentsSync(sid, resolvedCwd)
      }
    }
  }

  const gone = db
    .prepare("DELETE FROM sessions WHERE COALESCE(updated_at, created_at) < ?")
    .run(cutoff)
  // Orphan rows WAJIB selalu dibersihkan — bukan cuma saat sesi expired — karena
  // yatim bisa hadir out-of-band (crash mid-delete, atau anak tanpa baris sessions).
  // [Audit #2 C.F2] mengusulkan gate pada `gone.changes > 0`, tapi itu salah:
  // test `sub-agent-forensic.test.ts` "F" membuktikan yatim `sub_*` (tanpa baris
  // sessions) harus dibersihkan `purgeExpired` bahkan ketika `gone.changes === 0`.
  // Gate dibatalkan demi kontrak orphan-cleanup.
  db.prepare("DELETE FROM messages WHERE session_id NOT IN (SELECT id FROM sessions)").run()
  db.prepare("DELETE FROM turns WHERE session_id NOT IN (SELECT id FROM sessions)").run()
  // P2.2: yatim alias/takeover ikut dibersihkan (pola orphan yang sama).
  // Best-effort seperti presentation_events di bawah: handle mentah (purge
  // CLI, fixture uji) belum tentu punya tabel baru; open() selalu membuatnya.
  // P2.4: yatim Thread + Run + proyeksi ikut pola yang sama (tabel kosong
  // hingga P2.5/2.7 menulis; nihil-op hingga saat itu).
  try {
    // turn_ledger juga tabel baru: handle mentah (purge CLI, fixture uji) belum
    // tentu punya tabelnya, jadi orphan-cleanup-nya ikut jalur best-effort.
    db.prepare("DELETE FROM turn_ledger WHERE session_id NOT IN (SELECT id FROM sessions)").run()
    db.prepare("DELETE FROM session_aliases WHERE canonical NOT IN (SELECT id FROM sessions)").run()
    db.prepare(
      "DELETE FROM session_takeovers WHERE session_id NOT IN (SELECT id FROM sessions)",
    ).run()
    db.prepare("DELETE FROM threads WHERE session_id NOT IN (SELECT id FROM sessions)").run()
    db.prepare("DELETE FROM runs WHERE session_id NOT IN (SELECT id FROM sessions)").run()
    db.prepare(
      "DELETE FROM history_projections WHERE session_id NOT IN (SELECT id FROM sessions)",
    ).run()
    db.prepare("DELETE FROM blob_refs WHERE session_id NOT IN (SELECT id FROM sessions)").run()
  } catch {}
  try {
    db.prepare(
      "DELETE FROM presentation_events WHERE session_id NOT IN (SELECT id FROM sessions)",
    ).run()
  } catch {}
  return gone.changes
}

/** The workspace directory recorded on the expiring sessions, for TaskStore. */
function sessionCwdOf(db: Database, rows: { id: string }[]): string | undefined {
  for (const r of rows) {
    const row = db.prepare("SELECT cwd FROM sessions WHERE id = ?").get(r.id) as
      | { cwd: string | null }
      | null
      | undefined
    if (row?.cwd) return row.cwd
  }
  return undefined
}

function parseContent(s: string): unknown {
  try {
    return JSON.parse(s)
  } catch {
    return s // placeholder "[binary: N bytes]" atau data yang bukan JSON
  }
}

function describeMarker(marker: { mime: string; bytes: number }): string {
  return `[image omitted after resume: ${marker.mime}, ${marker.bytes} bytes; call read_image again to reload]`
}

/** Reload sidecar marker menjadi Uint8Array (tool result) / image part. */
function resolveStoredContent(value: unknown, cwd?: string, allowed?: Set<string>): unknown {
  const marker = markerObject(value)
  if (marker) {
    if (allowed && !allowed.has(marker.hash)) return describeMarker(marker)
    const bytes = readBlobSync(cwd, marker.hash)
    return bytes ?? describeMarker(marker)
  }
  if (Array.isArray(value)) {
    return value.map((part) => {
      const m = markerObject(part)
      if (!m) return part
      if (allowed && !allowed.has(m.hash)) return { type: "text", text: describeMarker(m) }
      const bytes = readBlobSync(cwd, m.hash)
      return bytes
        ? { type: "image", data: bytes, mime: m.mime }
        : { type: "text", text: describeMarker(m) }
    })
  }
  return value
}

/** Tulis sidecar untuk semua binary content sebelum baris DB dimaterialisasi. */
const persistedBlobBytes = new WeakMap<Uint8Array, { hash: string }>()

function blobStillStored(cwd: string | undefined, data: Uint8Array): boolean {
  const cached = persistedBlobBytes.get(data)
  return cached !== undefined && existsSync(blobPath(cwd, cached.hash))
}

async function persistMessageBlobs(
  messages: readonly unknown[],
  cwd?: string,
  budgetBytes = Number.POSITIVE_INFINITY,
): Promise<void> {
  let remaining = budgetBytes
  const limit = Number.isFinite(remaining)
  for (const raw of messages) {
    const content = (raw as { content?: unknown } | null)?.content
    if (content instanceof Uint8Array) {
      if (blobStillStored(cwd, content)) continue
      const hash = hashBytes(content)
      const already = existsSync(blobPath(cwd, hash))
      if (!already && limit && content.byteLength > remaining) continue
      const marker = await writeBlob(cwd, content).catch(() => null)
      if (marker) {
        persistedBlobBytes.set(content, marker)
        if (!already && limit) remaining -= content.byteLength
      }
      continue
    }
    if (!Array.isArray(content)) continue
    for (const part of content) {
      const data = (part as { data?: unknown } | null)?.data
      if (!(data instanceof Uint8Array)) continue
      if (blobStillStored(cwd, data)) continue
      const hash = hashBytes(data)
      const already = existsSync(blobPath(cwd, hash))
      if (!already && limit && data.byteLength > remaining) continue
      const mime = (part as { mime?: unknown } | null)?.mime
      const marker = await writeBlob(cwd, data, typeof mime === "string" ? mime : undefined).catch(
        () => null,
      )
      if (marker) {
        persistedBlobBytes.set(data, marker)
        if (!already && limit) remaining -= data.byteLength
      }
    }
  }
}

/**
 * Hash blob yang masih direferensikan messages di DB ini.
 * Dipakai sweep pasca-commit; jangan membuka DB lain untuk workspace yang
 * berbeda (DB global bisa memuat sesi dari beberapa cwd).
 */
export function referencedBlobHashes(db: Database): Set<string> {
  const referenced = new Set<string>()
  // Ref table adalah otoritas. Scan marker hanya untuk DB/legacy yang belum
  // punya ref sama sekali; setelah migrasi, hindari O(messages) tiap sweep.
  try {
    const count = db.prepare("SELECT COUNT(*) AS n FROM blob_refs").get() as { n: number } | null
    if ((count?.n ?? 0) > 0) {
      const refs = db.prepare("SELECT DISTINCT hash FROM blob_refs").all() as { hash: string }[]
      for (const row of refs) referenced.add(row.hash)
      return referenced
    }
  } catch {}
  try {
    const rows = db
      .prepare("SELECT content FROM messages WHERE content LIKE '%$minicodeImage%'")
      .all() as { content: string }[]
    for (const row of rows) for (const hash of collectImageHashes(row.content)) referenced.add(hash)
  } catch {}
  return referenced
}

export function sweepBlobsForDatabase(db: Database, cwd: string, graceMs = 0): number {
  try {
    db.prepare("DELETE FROM blob_meta WHERE hash NOT IN (SELECT hash FROM blob_refs)").run()
  } catch {}
  return gcOrphanBlobs(cwd, referencedBlobHashes(db), { graceMs })
}

/**
 * Hapus sidecar yang tidak lagi direferensikan messages mana pun.
 * Diekspor untuk sweep setelah purge TTL/CLI (di luar transaksi tulis).
 */
export async function sweepSessionBlobs(cwd?: string, graceMs = 0): Promise<number> {
  let db: Database | undefined
  try {
    db = open(cwd)
    try {
      db.prepare("DELETE FROM blob_meta WHERE hash NOT IN (SELECT hash FROM blob_refs)").run()
    } catch {}
    const referenced = referencedBlobHashes(db)
    db.close()
    db = undefined
    return gcOrphanBlobs(cwd, referenced, { graceMs })
  } catch {
    return 0
  } finally {
    try {
      db?.close()
    } catch {}
  }
}

type StoredMessageRow = {
  seq: number
  role: string
  content: string
  toolCalls: string
  toolCallId: string | null
  name: string | null
  reasoning: string | null
  is_error: number | null
}

// P2.4: dekoder baris→pesan TUNGGAL (dipakai loadSession kompatibel +
// loadThreadHistory ketat). Satu jalur decode = tak ada divergensi bentuk.
/** [Audit 2026-12-02] Ref per-seq; null = sesi legacy tanpa ref (fallback marker). */
function blobRefsForThread(
  db: Database,
  sessionId: string,
  threadId: string,
): Map<number, Set<string>> | null {
  try {
    const rows = db
      .prepare("SELECT seq, hash FROM blob_refs WHERE session_id = ? AND thread_id = ?")
      .all(sessionId, threadId) as { seq: number; hash: string }[]
    if (rows.length === 0) return null
    const bySeq = new Map<number, Set<string>>()
    for (const row of rows) {
      const set = bySeq.get(row.seq) ?? new Set<string>()
      set.add(row.hash)
      bySeq.set(row.seq, set)
    }
    return bySeq
  } catch {
    return null
  }
}

function decodeMessageRows(
  rows: StoredMessageRow[],
  cwd?: string,
  hydrate = true,
  refsBySeq?: Map<number, Set<string>> | null,
): unknown[] {
  // `reasoning` ditulis lewat safeContent (JSON) supaya ikut scrub + cap
  // seperti `content`, jadi dibalik simetris di sini. String kosong
  // diperlakukan absen: menyetel `reasoning: ""` / `isError: false` di setiap
  // pesan akan mengubah bentuk pesan saat kernel membandingkan.
  const readReasoning = (raw: string | null): string | undefined => {
    if (!raw) return undefined
    const parsed = parseContent(raw)
    return typeof parsed === "string" && parsed.length > 0 ? parsed : undefined
  }
  return rows.map((r) => {
    const reasoning = readReasoning(r.reasoning)
    // [ST-2] toolCalls WAJIB array: kolom korup (bukan array) dikembalikan
    // undefined, BUKAN string mentah, agar `message.toolCalls.map(...)` di
    // kernel tak melempar TypeError saat resume.
    const rawToolCalls =
      r.toolCalls && r.toolCalls !== "null" ? parseContent(r.toolCalls) : undefined
    return {
      role: r.role,
      content: hydrate
        ? resolveStoredContent(parseContent(r.content), cwd, refsBySeq?.get(r.seq))
        : parseContent(r.content),
      ...(Array.isArray(rawToolCalls) ? { toolCalls: rawToolCalls } : {}),
      ...(r.toolCallId ? { toolCallId: r.toolCallId } : {}),
      ...(r.name ? { name: r.name } : {}),
      ...(reasoning ? { reasoning } : {}),
      ...(r.is_error === 1 ? { isError: true } : {}),
    }
  })
}

function parseStoredWorkMode(raw: unknown): "DISCUSS" | "EXECUTE" | undefined {
  if (raw === "DISCUSS" || raw === "PLAN") return "DISCUSS"
  if (raw === "EXECUTE") return "EXECUTE"
  return undefined
}

export function loadSessionWorkMode(
  id: string,
  cwd?: string,
  opts?: { readOnly?: boolean },
): "DISCUSS" | "EXECUTE" | undefined {
  const db = opts?.readOnly ? openSessionReadOnly(cwd) : open(cwd)
  if (!db) return undefined
  try {
    const row = db.prepare("SELECT work_mode FROM sessions WHERE id = ?").get(id) as {
      work_mode?: string | null
    } | null
    return parseStoredWorkMode(row?.work_mode)
  } finally {
    db.close()
  }
}

export function saveSessionWorkMode(
  id: string,
  workMode: "DISCUSS" | "EXECUTE",
  cwd?: string,
  opts?: { expectedEpoch?: number },
): void {
  withSessionRetryTxn(cwd, "saveSessionWorkMode", (db) => {
    const existing = db.prepare("SELECT id FROM sessions WHERE id = ?").get(id) as {
      id: string
    } | null
    if (!existing) return
    if (opts?.expectedEpoch !== undefined) assertWriterEpochInTxn(db, id, opts.expectedEpoch)
    db.prepare("UPDATE sessions SET work_mode = ?, updated_at = ? WHERE id = ?").run(
      workMode,
      Date.now(),
      id,
    )
  })
}

export function loadSessionModel(
  id: string,
  cwd?: string,
  opts?: { readOnly?: boolean },
): string | undefined {
  const db = opts?.readOnly ? openSessionReadOnly(cwd) : open(cwd)
  if (!db) return undefined
  try {
    const row = db.prepare("SELECT model FROM sessions WHERE id = ?").get(id) as {
      model?: string | null
    } | null
    const val = typeof row?.model === "string" ? row.model.trim() : ""
    return val || undefined
  } finally {
    db.close()
  }
}

export function saveSessionModel(
  id: string,
  model: string,
  cwd?: string,
  opts?: { expectedEpoch?: number },
): void {
  const clean = model.trim()
  if (!clean) return
  withSessionRetryTxn(cwd, "saveSessionModel", (db) => {
    const existing = db.prepare("SELECT id FROM sessions WHERE id = ?").get(id) as {
      id: string
    } | null
    if (!existing) return
    if (opts?.expectedEpoch !== undefined) assertWriterEpochInTxn(db, id, opts.expectedEpoch)
    db.prepare("UPDATE sessions SET model = ?, updated_at = ? WHERE id = ?").run(
      clean,
      Date.now(),
      id,
    )
  })
}

export function loadSessionPermissionMode(
  id: string,
  cwd?: string,
  opts?: { readOnly?: boolean },
): string | undefined {
  const db = opts?.readOnly ? openSessionReadOnly(cwd) : open(cwd)
  if (!db) return undefined
  try {
    const row = db.prepare("SELECT permission_mode FROM sessions WHERE id = ?").get(id) as {
      permission_mode?: string | null
    } | null
    const val =
      typeof row?.permission_mode === "string" ? row.permission_mode.trim().toLowerCase() : ""
    return val === "unrestricted" || !val ? undefined : val
  } finally {
    db.close()
  }
}

export function saveSessionPermissionMode(
  id: string,
  permissionMode: string,
  cwd?: string,
  opts?: { expectedEpoch?: number },
): void {
  const clean = permissionMode.trim().toLowerCase()
  if (!clean || clean === "unrestricted") return
  withSessionRetryTxn(cwd, "saveSessionPermissionMode", (db) => {
    const existing = db.prepare("SELECT id FROM sessions WHERE id = ?").get(id) as {
      id: string
    } | null
    if (!existing) return
    if (opts?.expectedEpoch !== undefined) assertWriterEpochInTxn(db, id, opts.expectedEpoch)
    db.prepare("UPDATE sessions SET permission_mode = ?, updated_at = ? WHERE id = ?").run(
      clean,
      Date.now(),
      id,
    )
  })
}

export function loadSession(
  id: string,
  cwd?: string,
  opts?: {
    /** false = kembalikan marker JSON mentah (export), bukan byte gambar. */
    hydrate?: boolean
    /** true = baca murni (peek): tak membuat DB/DDL, null bila belum ada. */
    readOnly?: boolean
    /** Opsional: baca hanya pesan mulai seq ini (window histori Desktop). */
    fromSeq?: number
  },
): {
  messages: unknown[]
  system?: string
  cwd?: string
  turnCount?: number
  workMode?: "DISCUSS" | "PLAN" | "EXECUTE"
  title?: string
  model?: string
  permissionMode?: string
} | null {
  const db = opts?.readOnly ? openSessionReadOnly(cwd) : open(cwd)
  if (!db) return null
  try {
    const sess = db.prepare("SELECT * FROM sessions WHERE id = ?").get(id) as {
      system: string
      cwd: string
      default_thread_id: string | null
      work_mode?: string | null
      title?: string | null
      model?: string | null
      permission_mode?: string | null
    } | null
    if (!sess) {
      return null
    }
    // P2.4: histori sesi = histori default Thread (inklusif NULL transisional
    // untuk baris pra-backfill; baca kompatibel, bukan identitas ganda).
    const tid = sess.default_thread_id ?? DEFAULT_THREAD_ID
    const fromSeq =
      typeof opts?.fromSeq === "number" && Number.isFinite(opts.fromSeq) && opts.fromSeq > 0
        ? Math.floor(opts.fromSeq)
        : 0
    const rows = (
      fromSeq > 0
        ? db
            .prepare(
              "SELECT * FROM messages WHERE session_id = ? AND (thread_id = ? OR thread_id IS NULL) AND seq >= ? ORDER BY seq",
            )
            .all(id, tid, fromSeq)
        : db
            .prepare(
              "SELECT * FROM messages WHERE session_id = ? AND (thread_id = ? OR thread_id IS NULL) ORDER BY seq",
            )
            .all(id, tid)
    ) as StoredMessageRow[]
    // [Audit 2026-12-02] Sidecar blob milik `sessions.cwd`, bukan cwd pemanggil:
    // DB global bisa memuat sesi dari workspace lain tanpa kehilangan gambar.
    const refs = opts?.hydrate === false ? null : blobRefsForThread(db, id, tid)
    const messages = decodeMessageRows(rows, sess.cwd || cwd, opts?.hydrate !== false, refs)
    const turnCount = readSessionTurnCount(db, id)
    const workMode = parseStoredWorkMode(sess.work_mode)
    const title = typeof sess.title === "string" ? sess.title.trim() : ""
    const model = typeof sess.model === "string" ? sess.model.trim() : ""
    const permission =
      typeof sess.permission_mode === "string" ? sess.permission_mode.trim().toLowerCase() : ""
    return {
      messages,
      system: sess.system,
      cwd: sess.cwd,
      turnCount,
      ...(workMode ? { workMode } : {}),
      ...(title ? { title } : {}),
      ...(model ? { model } : {}),
      ...(permission && permission !== "unrestricted" ? { permissionMode: permission } : {}),
    }
  } finally {
    db.close()
  }
}

/**
 * Batas pesan untuk rewind berdasarkan event `user.message` durable.
 *
 * Prompt yang gagal sebelum persist TIDAK punya baris messages, jadi mencocokkan
 * teks saja bisa memilih prompt lama yang identik. Event timestamp menjadi
 * pengikat utama: prompt persisten dicocokkan exact (pilih yang paling dekat
 * dengan event), sedangkan prompt yang hilang memakai prefix pesan sebelum
 * timestamp event. Mengembalikan `seq` pertama yang HARUS DIBUANG.
 */
export function resolveUserTurnBoundary(
  sessionId: string,
  prompt: string,
  eventTs: number,
  cwd?: string,
): number {
  const db = open(cwd)
  try {
    const sess = db
      .prepare("SELECT default_thread_id FROM sessions WHERE id = ?")
      .get(sessionId) as { default_thread_id: string | null } | null
    const tid = sess?.default_thread_id ?? DEFAULT_THREAD_ID
    const rows = db
      .prepare(
        "SELECT seq, role, content, ts FROM messages WHERE session_id = ? AND (thread_id = ? OR thread_id IS NULL) ORDER BY seq",
      )
      .all(sessionId, tid) as {
      seq: number
      role: string
      content: string
      ts: number | null
    }[]
    let matched: { seq: number; distance: number } | null = null
    let before: { seq: number; ts: number } | null = null
    let firstAtOrAfter: { seq: number; ts: number } | null = null
    for (const row of rows) {
      if (typeof row.ts === "number") {
        if (row.ts < eventTs) {
          if (!before || row.ts > before.ts || (row.ts === before.ts && row.seq > before.seq)) {
            before = { seq: row.seq, ts: row.ts }
          }
        } else if (
          !firstAtOrAfter ||
          row.ts < firstAtOrAfter.ts ||
          (row.ts === firstAtOrAfter.ts && row.seq < firstAtOrAfter.seq)
        ) {
          firstAtOrAfter = { seq: row.seq, ts: row.ts }
        }
      }
      if (row.role !== "user") continue
      const content = parseContent(row.content)
      if (content !== prompt) continue
      // Prompt persisten ditulis saat turn selesai, jadi timestamp-nya TIDAK
      // boleh mendahului event. Syarat ini mencegah prompt berulang yang GAGAL
      // ("lanjut" kedua kali) dicocokkan ke prompt lama yang teksnya sama —
      // tanpa itu rewind memotong turn yang seharusnya dipertahankan.
      if (typeof row.ts === "number" && row.ts < eventTs - 1000) continue
      const distance =
        typeof row.ts === "number" ? Math.abs(row.ts - eventTs) : Number.MAX_SAFE_INTEGER
      if (
        !matched ||
        distance < matched.distance ||
        (distance === matched.distance && row.seq > matched.seq)
      ) {
        matched = { seq: row.seq, distance }
      }
    }
    if (matched && (!firstAtOrAfter || matched.seq <= firstAtOrAfter.seq)) return matched.seq
    // Prompt tanpa baris exact (mis. konten multimodal) atau prompt yang gagal
    // tetap punya batas di pesan PERTAMA pada/after timestamp event: pesan itu
    // milik turn target (bila parsial tersimpan) atau turn berikutnya. Memakai
    // "pesan terakhir sebelum event" akan ikut menyalin turn sesudah target.
    if (firstAtOrAfter) return firstAtOrAfter.seq
    return before ? before.seq + 1 : 0
  } finally {
    db.close()
  }
}

/**
 * Batas untuk sesi legacy tanpa presentation event: ordinal user message =
 * sumber kebenaran langsung. Mengembalikan seq pesan user ke-`ordinal`
 * (1-based), atau 0 bila ordinal di luar jangkauan.
 */
export function resolveUserTurnBoundaryByOrdinal(
  sessionId: string,
  ordinal: number,
  cwd?: string,
): number {
  const db = open(cwd)
  try {
    const sess = db
      .prepare("SELECT default_thread_id FROM sessions WHERE id = ?")
      .get(sessionId) as { default_thread_id: string | null } | null
    const tid = sess?.default_thread_id ?? DEFAULT_THREAD_ID
    const rows = db
      .prepare(
        "SELECT seq, content FROM messages WHERE session_id = ? AND (thread_id = ? OR thread_id IS NULL) AND role = 'user' ORDER BY seq",
      )
      .all(sessionId, tid) as { seq: number; content: string }[]
    return rows[ordinal - 1]?.seq ?? 0
  } finally {
    db.close()
  }
}

const FILE_MUTATION_TOOLS = new Set([
  "write_file",
  "edit",
  "apply_patch",
  "multi_edit",
  "notebook_edit",
  "delete_file",
  "move_file",
  "copy_file",
])

/**
 * Deteksi tool yang secara eksplisit mengubah berkas pada/after batas turn.
 * Dipakai rewind untuk menolak undo jika checkpoint tidak tersedia: memilih
 * "percakapan saja" saat berkas berubah akan membuat chat dan workspace
 * berpisah. Bash tidak dimasukkan (bisa read-only); event `file.changed`
 * menjadi sinyal tambahan di pemanggil.
 */
export function hasExplicitFileMutationInRange(
  sessionId: string,
  startSeq: number,
  endSeqExclusive?: number,
  cwd?: string,
): boolean {
  const db = open(cwd)
  try {
    const rows = (
      endSeqExclusive === undefined
        ? db
            .prepare(
              "SELECT toolCalls FROM messages WHERE session_id = ? AND seq >= ? AND toolCalls != '' ORDER BY seq",
            )
            .all(sessionId, startSeq)
        : db
            .prepare(
              "SELECT toolCalls FROM messages WHERE session_id = ? AND seq >= ? AND seq < ? AND toolCalls != '' ORDER BY seq",
            )
            .all(sessionId, startSeq, endSeqExclusive)
    ) as { toolCalls: string }[]
    for (const row of rows) {
      const calls = parseContent(row.toolCalls)
      if (!Array.isArray(calls)) continue
      for (const call of calls) {
        if (typeof call !== "object" || call === null) continue
        const fn = (call as { function?: { name?: unknown }; name?: unknown }).function
        const name =
          typeof fn?.name === "string"
            ? fn.name
            : typeof (call as { name?: unknown }).name === "string"
              ? (call as { name: string }).name
              : ""
        if (FILE_MUTATION_TOOLS.has(name)) return true
      }
    }
    return false
  } finally {
    db.close()
  }
}

export function hasExplicitFileMutationAtOrAfter(
  sessionId: string,
  boundarySeq: number,
  cwd?: string,
): boolean {
  return hasExplicitFileMutationInRange(sessionId, boundarySeq, undefined, cwd)
}

/**
 * Meta sesi TANPA decode histori pesan. Jalur resume hanya butuh turnCount/
 * workMode/system/cwd; histori penuh dibaca SEKALI lewat `loadThreadHistoryWithSeq`.
 * Memisahkan meta dari decode menutup bug perf: dulu resume memanggil `loadSession`
 * (decode SEMUA messages) + `loadThreadHistoryWithSeq` (decode lagi) — dua kali
 * JSON.parse seluruh histori.
 */
export function loadSessionMeta(
  id: string,
  cwd?: string,
): {
  system?: string
  cwd?: string
  turnCount: number
  workMode?: "DISCUSS" | "PLAN" | "EXECUTE"
} | null {
  const db = open(cwd)
  try {
    const sess = db.prepare("SELECT system, cwd, work_mode FROM sessions WHERE id = ?").get(id) as {
      system: string
      cwd: string
      work_mode: string | null
    } | null
    if (!sess) return null
    const turnCount = readSessionTurnCount(db, id)
    const workMode = parseStoredWorkMode(sess.work_mode)
    return {
      system: sess.system,
      cwd: sess.cwd,
      turnCount,
      ...(workMode ? { workMode } : {}),
    }
  } finally {
    db.close()
  }
}

// P2.4: baca histori SATU thread (ketat: tanpa NULL transisional).
// Beda dari loadSession (kompatibel): di sini thread scope eksplisit.
/** [Audit 2026-12-02] Blob mengikuti workspace pemilik sesi, bukan pemanggil. */
function blobCwdForSession(db: Database, sessionId: string, fallback?: string): string | undefined {
  const row = db.prepare("SELECT cwd FROM sessions WHERE id = ?").get(sessionId) as {
    cwd: string | null
  } | null
  return row?.cwd || fallback
}

export function loadThreadHistory(sessionId: string, threadId: string, cwd?: string): unknown[] {
  const db = open(cwd)
  try {
    const rows = db
      .prepare("SELECT * FROM messages WHERE session_id = ? AND thread_id = ? ORDER BY seq")
      .all(sessionId, threadId) as StoredMessageRow[]
    return decodeMessageRows(
      rows,
      blobCwdForSession(db, sessionId, cwd),
      true,
      blobRefsForThread(db, sessionId, threadId),
    )
  } finally {
    db.close()
  }
}

// P2.8 — pembaca histori thread YANG membawa seq. Beda dari loadThreadHistory
// (tanpa seq): konsumen komposisi konteks butuh tahu posisi persis tiap baris
// (batas [0,base_seq) vs ekor) tanpa mengira indeks = seq. Aditif, baca-saja,
// thread-scoped — tanpa ini perakitan konteks akan menebak.
export function loadThreadHistoryWithSeq(
  sessionId: string,
  threadId: string,
  cwd?: string,
): { seq: number; message: unknown }[] {
  return withSessionDb(cwd, (db) => {
    const rows = db
      .prepare("SELECT * FROM messages WHERE session_id = ? AND thread_id = ? ORDER BY seq")
      .all(sessionId, threadId) as StoredMessageRow[]
    const decoded = decodeMessageRows(
      rows,
      blobCwdForSession(db, sessionId, cwd),
      true,
      blobRefsForThread(db, sessionId, threadId),
    )
    return decoded.map((message, i) => ({ seq: rows[i]!.seq, message }))
  })
}

export type SessionTurnKind = "user" | "continuation" | "autonomous"

export interface SessionTurnRecord {
  ordinal: number
  runId: string
  prompt: string
  status: "RUNNING" | "COMPLETED" | "FAILED" | "INTERRUPTED" | "CONTINUED"
  kind: SessionTurnKind
  continuedFrom: number | null
  beforeSeq: number
  beforeEventSeq: number
  beforeMessages: unknown[]
  /** True bila payload `before_messages` sudah dipangkas menjadi `'[]'` saat retensi (>5 turn). */
  beforeMessagesPruned?: boolean
  checkpointId: string | null
  startedAt: number
  endedAt: number | null
}

export function listSessionTurnMetadata(
  id: string,
  cwd?: string,
  opts?: { readOnly?: boolean },
): Omit<SessionTurnRecord, "beforeMessages" | "beforeMessagesPruned">[] {
  const query =
    "SELECT ordinal, run_id, prompt, status, before_seq, before_event_seq, checkpoint_id, started_at, ended_at, kind, continued_from FROM turn_ledger WHERE session_id = ? ORDER BY ordinal"
  const mapRows = (
    rows: {
      ordinal: number
      run_id: string
      prompt: string
      status: SessionTurnRecord["status"]
      before_seq: number
      before_event_seq: number
      checkpoint_id: string | null
      started_at: number
      ended_at: number | null
      kind: SessionTurnKind
      continued_from: number | null
    }[],
  ) =>
    rows.map((row) => ({
      ordinal: row.ordinal,
      runId: row.run_id,
      prompt: row.prompt,
      status: row.status,
      kind: row.kind ?? "user",
      continuedFrom: row.continued_from ?? null,
      beforeSeq: row.before_seq,
      beforeEventSeq: row.before_event_seq,
      checkpointId: row.checkpoint_id,
      startedAt: row.started_at,
      endedAt: row.ended_at,
    }))
  if (opts?.readOnly) {
    return withReadOnlyDb(
      cwd,
      (db) => mapRows(db.prepare(query).all(id) as Parameters<typeof mapRows>[0]),
      [],
    )
  }
  return execBusyRetryOrThrow(
    () =>
      withSessionDb(cwd, (db) =>
        mapRows(db.prepare(query).all(id) as Parameters<typeof mapRows>[0]),
      ),
    "listSessionTurnMetadata",
  )
}

export interface SessionTurnMetadataWindow {
  rows: Omit<SessionTurnRecord, "beforeMessages" | "beforeMessagesPruned">[]
  totalUsers: number
  olderCount: number
  hasLegacy: boolean
}

/** Window metadata turn modern untuk histori Desktop; fallback legacy ditandai. */
export function listSessionTurnMetadataWindow(
  id: string,
  cwd: string | undefined,
  opts: { limit: number; beforeOrdinal?: number },
): SessionTurnMetadataWindow {
  return withReadOnlyDb(
    cwd,
    (db) => {
      const firstLedger = db
        .prepare(
          "SELECT before_event_seq FROM turn_ledger WHERE session_id = ? ORDER BY ordinal LIMIT 1",
        )
        .get(id) as { before_event_seq: number } | null
      const hasLegacy = Boolean(firstLedger && Number(firstLedger.before_event_seq) > 1)
      const totalRow = db
        .prepare(
          "SELECT COUNT(*) AS n FROM turn_ledger WHERE session_id = ? AND (kind = 'user' OR kind IS NULL)",
        )
        .get(id) as { n: number } | null
      const totalUsers = Number(totalRow?.n ?? 0)
      const limit = Math.max(1, Math.min(500, Math.floor(opts.limit)))
      const rows = (
        opts.beforeOrdinal !== undefined
          ? db
              .prepare(
                "SELECT ordinal, run_id, prompt, status, before_seq, before_event_seq, checkpoint_id, started_at, ended_at, kind, continued_from FROM turn_ledger WHERE session_id = ? AND (kind = 'user' OR kind IS NULL) AND ordinal < ? ORDER BY ordinal DESC LIMIT ?",
              )
              .all(id, opts.beforeOrdinal, limit)
          : db
              .prepare(
                "SELECT ordinal, run_id, prompt, status, before_seq, before_event_seq, checkpoint_id, started_at, ended_at, kind, continued_from FROM turn_ledger WHERE session_id = ? AND (kind = 'user' OR kind IS NULL) ORDER BY ordinal DESC LIMIT ?",
              )
              .all(id, limit)
      ) as Array<{
        ordinal: number
        run_id: string
        prompt: string
        status: SessionTurnRecord["status"]
        before_seq: number
        before_event_seq: number
        checkpoint_id: string | null
        started_at: number
        ended_at: number | null
        kind: SessionTurnKind | null
        continued_from: number | null
      }>
      rows.reverse()
      const firstOrdinal = rows[0]?.ordinal
      const olderRow =
        firstOrdinal !== undefined
          ? (db
              .prepare(
                "SELECT COUNT(*) AS n FROM turn_ledger WHERE session_id = ? AND (kind = 'user' OR kind IS NULL) AND ordinal < ?",
              )
              .get(id, firstOrdinal) as { n: number } | null)
          : null
      return {
        rows: rows.map((row) => ({
          ordinal: row.ordinal,
          runId: row.run_id,
          prompt: row.prompt,
          status: row.status,
          kind: row.kind ?? "user",
          continuedFrom: row.continued_from ?? null,
          beforeSeq: row.before_seq,
          beforeEventSeq: row.before_event_seq,
          checkpointId: row.checkpoint_id,
          startedAt: row.started_at,
          endedAt: row.ended_at,
        })),
        totalUsers,
        olderCount: Number(olderRow?.n ?? 0),
        hasLegacy,
      }
    },
    {
      rows: [],
      totalUsers: 0,
      olderCount: 0,
      hasLegacy: false,
    },
  )
}

export function listSessionTurns(
  id: string,
  cwd?: string,
  opts?: { readOnly?: boolean },
): SessionTurnRecord[] {
  type LedgerRow = {
    ordinal: number
    run_id: string
    prompt: string
    status: SessionTurnRecord["status"]
    before_seq: number
    before_event_seq: number
    before_messages: string
    checkpoint_id: string | null
    started_at: number
    ended_at: number | null
    kind: SessionTurnKind
    continued_from: number | null
  }
  const mapRows = (rows: LedgerRow[]) =>
    rows.map((row) => {
      let parsed: unknown[] = []
      try {
        const p = JSON.parse(row.before_messages)
        if (Array.isArray(p)) parsed = p
      } catch {}
      return {
        ordinal: row.ordinal,
        runId: row.run_id,
        prompt: row.prompt,
        status: row.status,
        kind: row.kind ?? "user",
        continuedFrom: row.continued_from ?? null,
        beforeSeq: row.before_seq,
        beforeEventSeq: row.before_event_seq,
        beforeMessages: parsed,
        ...(row.before_seq > 0 && parsed.length === 0 ? { beforeMessagesPruned: true } : {}),
        checkpointId: row.checkpoint_id,
        startedAt: row.started_at,
        endedAt: row.ended_at,
      }
    })
  if (opts?.readOnly) {
    return withReadOnlyDb(
      cwd,
      (db) =>
        mapRows(
          db
            .prepare("SELECT * FROM turn_ledger WHERE session_id = ? ORDER BY ordinal")
            .all(id) as LedgerRow[],
        ),
      [],
    )
  }
  return execBusyRetryOrThrow(
    () =>
      withSessionDb(cwd, (db) =>
        mapRows(
          db
            .prepare("SELECT * FROM turn_ledger WHERE session_id = ? ORDER BY ordinal")
            .all(id) as LedgerRow[],
        ),
      ),
    "listSessionTurns",
  )
}

export function beginSessionTurn(
  id: string,
  info: {
    runId: string
    prompt: string
    /** Opsional: API lama/tes yang butuh payload lengkap. Produksi tidak lagi
     * mengirim salinan seluruh histori; rewind memakai fallback SQL `beforeSeq`. */
    beforeMessages?: readonly unknown[]
    /** Jumlah pesan kanonik sebelum turn (pengganti `beforeMessages.length`). */
    beforeSeq?: number
    beforeEventSeq: number
    kind?: SessionTurnKind
    continuedFrom?: number | null
  },
  cwd: string,
  opts: { expectedEpoch: number },
): SessionTurnRecord {
  return withSessionRetryTxn(cwd, "beginSessionTurn", (db) => {
    assertWriterEpochInTxn(db, id, opts.expectedEpoch)
    const max = db
      .prepare("SELECT MAX(ordinal) AS n FROM turn_ledger WHERE session_id = ?")
      .get(id) as { n: number | null }
    const legacy = db
      .prepare(
        "SELECT COUNT(*) AS n FROM presentation_events WHERE session_id = ? AND type = 'user.message'",
      )
      .get(id) as { n: number }
    const ordinal = Math.max(max.n ?? 0, legacy.n) + 1
    const providedMessages = info.beforeMessages
    const explicitSeq =
      typeof info.beforeSeq === "number" && Number.isFinite(info.beforeSeq) && info.beforeSeq >= 0
        ? Math.floor(info.beforeSeq)
        : undefined
    const beforeSeq = explicitSeq ?? providedMessages?.length ?? 0
    const record: SessionTurnRecord = {
      ordinal,
      runId: info.runId,
      prompt: String(scrubStoredValue(info.prompt)),
      status: "RUNNING",
      kind: info.kind ?? "user",
      continuedFrom: info.continuedFrom ?? null,
      beforeSeq,
      beforeEventSeq: info.beforeEventSeq,
      beforeMessages: providedMessages ? [...providedMessages] : [],
      checkpointId: null,
      startedAt: Date.now(),
      endedAt: null,
    }
    db.prepare(
      "INSERT INTO turn_ledger (session_id, ordinal, run_id, prompt, status, before_seq, before_event_seq, before_messages, started_at, kind, continued_from) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(
      id,
      ordinal,
      info.runId,
      record.prompt,
      record.status,
      record.beforeSeq,
      record.beforeEventSeq,
      providedMessages ? JSON.stringify(scrubStoredValue(record.beforeMessages)) : "[]",
      record.startedAt,
      record.kind,
      record.continuedFrom,
    )
    return record
  })
}

/** Batas kumulatif payload JSON `before_messages` antar-turn selesai di `turn_ledger` (2 MiB). */
const MAX_TURN_LEDGER_SNAPSHOT_BYTES = 2 * 1024 * 1024

export function settleSessionTurn(
  id: string,
  ordinal: number,
  status: Exclude<SessionTurnRecord["status"], "RUNNING">,
  checkpointId: string | null,
  cwd: string,
  opts: { expectedEpoch: number },
): void {
  withSessionRetryTxn(cwd, "settleSessionTurn", (db) => {
    assertWriterEpochInTxn(db, id, opts.expectedEpoch)
    db.prepare(
      "UPDATE turn_ledger SET status = ?, checkpoint_id = ?, ended_at = ? WHERE session_id = ? AND ordinal = ?",
    ).run(status, checkpointId, Date.now(), id, ordinal)
    // Fast path: produksi kini selalu menyimpan before_messages '[]'. Bila tidak
    // ada satu pun snapshot lama di sesi ini, lewati query retensi/pemangkasan
    // yang sebelumnya selalu jalan tiap settle.
    const hasSnapshot = db
      .prepare(
        "SELECT 1 AS ok FROM turn_ledger WHERE session_id = ? AND before_messages != '[]' LIMIT 1",
      )
      .get(id) as { ok?: number } | null
    if (!hasSnapshot) return
    // Turn gagal/terinterupsi tanpa pesan baru identik dengan state sebelumnya:
    // kosongkan salinan JSON before_messages agar loop retry 502 tidak menggandakan MB di SQLite.
    if (status !== "COMPLETED") {
      const row = db
        .prepare("SELECT before_seq FROM turn_ledger WHERE session_id = ? AND ordinal = ?")
        .get(id, ordinal) as { before_seq: number } | undefined
      if (row) {
        const added = db
          .prepare("SELECT COUNT(*) AS n FROM messages WHERE session_id = ? AND seq >= ?")
          .get(id, row.before_seq) as { n: number }
        if (added.n === 0) {
          db.prepare(
            "UPDATE turn_ledger SET before_messages = '[]' WHERE session_id = ? AND ordinal = ?",
          ).run(id, ordinal)
        }
      }
    }
    // Segmen internal (continuation/autonomous) tidak ditampilkan sebagai turn user
    // di rewind; snapshot before_messages-nya tidak perlu menahan ruang WAL.
    db.prepare(
      "UPDATE turn_ledger SET before_messages = '[]' WHERE session_id = ? AND kind != 'user' AND status != 'RUNNING' AND before_messages != '[]'",
    ).run(id)
    // Pangkas payload JSON before_messages pada turn lama yang sudah selesai (sisakan 5 terbaru)
    // agar sesi ribuan turn tidak membengkakkan SQLite WAL/DB.
    db.prepare(
      `UPDATE turn_ledger
         SET before_messages = '[]'
       WHERE session_id = ?
         AND status != 'RUNNING'
         AND before_messages != '[]'
         AND ordinal NOT IN (
           SELECT ordinal FROM turn_ledger
           WHERE session_id = ? AND status != 'RUNNING' AND kind = 'user'
           ORDER BY ordinal DESC LIMIT 5
         )`,
    ).run(id, id)
    // Batas total byte snapshot before_messages yang dipertahankan: rewind.ts sudah punya
    // fallback SQL lewat before_seq sehingga turn besar tidak perlu menahan banyak salinan MB.
    const retained = db
      .prepare(
        `SELECT ordinal, LENGTH(before_messages) AS bytes
           FROM turn_ledger
          WHERE session_id = ?
            AND status != 'RUNNING'
            AND before_messages != '[]'
          ORDER BY ordinal DESC`,
      )
      .all(id) as { ordinal: number; bytes: number }[]
    let totalBytes = 0
    for (const r of retained) {
      if (totalBytes + r.bytes > MAX_TURN_LEDGER_SNAPSHOT_BYTES) {
        db.prepare(
          "UPDATE turn_ledger SET before_messages = '[]' WHERE session_id = ? AND ordinal = ?",
        ).run(id, r.ordinal)
      } else {
        totalBytes += r.bytes
      }
    }
  })
}

export function listPersistedTurns(id: string, cwd?: string): number[] {
  // Turn durable untuk keputusan recovery journal (baca-saja, tanpa schema).
  const db = open(cwd)
  try {
    const rows = db
      .prepare("SELECT turn_idx as t FROM turns WHERE session_id = ? ORDER BY turn_idx")
      .all(id) as { t: number }[]
    return rows.map((r) => r.t)
  } finally {
    db.close()
  }
}

export interface SessionUsageSummary {
  inputTokens: number
  outputTokens: number
  totalTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  /**
   * Hanya terisi bila seluruh turn ber-token pada sesi memiliki biaya numerik.
   * Bila ada turn ber-token tanpa harga (`cost == null`), dibiarkan `undefined`
   * supaya invariant fail-closed F-06 (`unknown-strict`) tetap berlaku lintas resume.
   */
  totalCostUsd?: number
  turnCount: number
}

/**
 * [Fase 3 / LOOP-INV-11] Agregasi pemakaian historis sesi dari tabel `turns`.
 * Dipakai saat `--resume` untuk meng-seed `createUsageCollector` sehingga
 * budget token/USD dan `turnCount` tidak ter-reset ke nol saat restart.
 */
export function loadSessionUsageSummary(
  id: string,
  cwd?: string,
  opts?: { readOnly?: boolean },
): SessionUsageSummary {
  const db = opts?.readOnly ? openSessionReadOnly(cwd) : open(cwd)
  if (!db) {
    return {
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      turnCount: 0,
    }
  }
  try {
    const rows = db
      .prepare("SELECT turn_idx, usage FROM turns WHERE session_id = ? ORDER BY turn_idx")
      .all(id) as { turn_idx: number; usage: string | null }[]
    let inputTokens = 0
    let outputTokens = 0
    let totalTokens = 0
    let cacheReadTokens = 0
    let cacheWriteTokens = 0
    let costSum = 0
    let sawPricedSegment = false
    let sawUnpricedTokenSegment = false
    let maxTurnIdx = -1

    const nonNeg = (v: unknown): number =>
      typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0

    for (const r of rows) {
      if (typeof r.turn_idx === "number" && r.turn_idx > maxTurnIdx) maxTurnIdx = r.turn_idx
      if (!r.usage) continue
      let parsed: Record<string, unknown> | null = null
      try {
        parsed = JSON.parse(r.usage) as Record<string, unknown>
      } catch {
        continue
      }
      if (!parsed || typeof parsed !== "object") continue
      const inp = nonNeg(parsed.inputTokens)
      const out = nonNeg(parsed.outputTokens)
      const tot = Math.max(inp + out, nonNeg(parsed.totalTokens))
      inputTokens += inp
      outputTokens += out
      totalTokens += tot
      cacheReadTokens += nonNeg(parsed.cacheReadTokens)
      cacheWriteTokens += nonNeg(parsed.cacheWriteTokens)
      if (typeof parsed.cost === "number" && Number.isFinite(parsed.cost) && parsed.cost >= 0) {
        costSum += parsed.cost
        sawPricedSegment = true
      } else if (tot > 0) {
        sawUnpricedTokenSegment = true
      }
    }

    const turnCount = readSessionTurnCount(db, id)
    const totalCostUsd = !sawUnpricedTokenSegment && sawPricedSegment ? costSum : undefined
    return {
      inputTokens,
      outputTokens,
      totalTokens,
      cacheReadTokens,
      cacheWriteTokens,
      ...(totalCostUsd !== undefined ? { totalCostUsd } : {}),
      turnCount,
    }
  } finally {
    db.close()
  }
}

export interface SessionSummaryRecord {
  id: string
  created_at: number
  updated_at: number
  cwd: string
  turnCount: number
  preview: string
  /**
   * Ada pesan durable atau baris turn (prompt pernah dikirim). Sesi tanpa isi
   * ini tidak boleh masuk daftar sidebar: label satu-satunya adalah hex sid.
   * Dipisah dari `turnCount`/`preview` karena sesi legacy bisa punya histori
   * di `messages` tanpa baris `turn_ledger` dan tanpa prompt preview.
   */
  hasContent: boolean
  title?: string
  pinned?: boolean
  archived?: boolean
}

/**
 * Baca judul + asalnya. `source` menentukan kebijakan auto-title: judul `user`
 * tidak pernah ditimpa model; `model`/`heuristic` boleh di-upgrade model.
 * Baris lama tanpa `title_source` dilaporkan sebagai `null` (dianggap terkurasi).
 */
export function getSessionTitleMeta(
  id: string,
  cwd?: string,
): { title: string; source: SessionTitleSource | null } | null {
  return withReadOnlyDb(
    cwd,
    (db) => {
      let row: { title: string | null; title_source: string | null } | null = null
      try {
        row = db.prepare("SELECT title, title_source FROM sessions WHERE id = ?").get(id) as {
          title: string | null
          title_source: string | null
        } | null
      } catch {
        // DB lama tanpa kolom `title_source`: baca judul saja.
        const legacy = db.prepare("SELECT title FROM sessions WHERE id = ?").get(id) as {
          title: string | null
        } | null
        row = legacy ? { title: legacy.title, title_source: null } : null
      }
      const clean = row?.title ? normalizeSessionTitle(row.title, "") : ""
      if (!clean) return null
      const raw = String(row?.title_source ?? "").trim()
      const source: SessionTitleSource | null =
        raw === "user" || raw === "model" || raw === "heuristic" || raw === "inherited" ? raw : null
      return { title: clean, source }
    },
    null,
  )
}

/** Baca judul sesi tersimpan (null bila belum diberi judul oleh model/operator). */
export function getSessionTitle(id: string, cwd?: string): string | null {
  const meta = getSessionTitleMeta(id, cwd)
  return meta ? meta.title : null
}

/**
 * Simpan judul sesi terkurasi ke kolom `sessions.title` setelah dinormalisasi.
 * `opts.source` mencatat asal judul (`user` = rename operator). Tanpa `source`,
 * kolom `title_source` tidak disentuh (kompatibel dengan pemanggil lama).
 */
export function setSessionTitle(
  id: string,
  title: string,
  cwd?: string,
  opts?: { source?: SessionTitleSource },
): boolean {
  const normalized = normalizeSessionTitle(title, "")
  if (!normalized) return false
  const source = opts?.source
  return execBusyRetryOrThrow(
    () =>
      withSessionDb(cwd, (db) => {
        const res = source
          ? db
              .prepare("UPDATE sessions SET title = ?, title_source = ? WHERE id = ?")
              .run(normalized, source, id)
          : db.prepare("UPDATE sessions SET title = ? WHERE id = ?").run(normalized, id)
        return Number(res.changes ?? 0) > 0
      }),
    "setSessionTitle",
  )
}

/** Perbarui flag pin / arsip pada baris sesi tanpa menyentuh histori percakapan. */
export function setSessionFlags(
  id: string,
  patch: { pinned?: boolean; archived?: boolean },
  cwd?: string,
): boolean {
  const sets: string[] = []
  const params: Array<number | string> = []
  if (patch.pinned !== undefined) {
    sets.push("pinned = ?")
    params.push(patch.pinned ? 1 : 0)
  }
  if (patch.archived !== undefined) {
    sets.push("archived = ?")
    params.push(patch.archived ? 1 : 0)
  }
  if (sets.length === 0) return false
  params.push(id)
  return execBusyRetryOrThrow(
    () =>
      withSessionDb(cwd, (db) => {
        const res = db.prepare(`UPDATE sessions SET ${sets.join(", ")} WHERE id = ?`).run(...params)
        return Number(res.changes ?? 0) > 0
      }),
    "setSessionFlags",
  )
}

/** Hapus permanen satu sesi beserta seluruh tabel anak & jurnal lokalnya dalam satu transaksi. */
export function deleteSessionPermanently(id: string, cwd?: string): boolean {
  const removed = execBusyRetryOrThrow(
    () =>
      withSessionDb(cwd, (db) =>
        withSessionTxn(db, () => {
          for (const table of [
            "messages",
            "turns",
            "turn_ledger",
            "presentation_events",
            "session_takeovers",
            "threads",
            "runs",
            "history_projections",
            "history_summaries",
            "consumer_offsets",
            "daemon_approvals",
            "blob_refs",
          ]) {
            db.prepare(`DELETE FROM ${table} WHERE session_id = ?`).run(id)
          }
          db.prepare("DELETE FROM session_aliases WHERE canonical = ?").run(id)
          const res = db.prepare("DELETE FROM sessions WHERE id = ?").run(id)
          return Number(res.changes ?? 0) > 0
        }),
      ),
    "deleteSessionPermanently",
  )
  try {
    deleteJournalFile(id, cwd)
  } catch {}
  try {
    deleteSessionCheckpointsSync(id, cwd)
  } catch {}
  removeSessionAttachmentsSync(id, cwd)
  return removed
}

/** Daftar sesi sekaligus ringkasan preview & jumlah turn dalam satu query tanpa parse `before_messages`. */
export function listSessionSummaries(
  cwd?: string,
  opts?: { includeSubagents?: boolean; excludeEmpty?: boolean; previewLimit?: number },
): SessionSummaryRecord[] {
  return execBusyRetryOrThrow(
    () =>
      withSessionDb(cwd, (db) => {
        const clauses: string[] = []
        if (!opts?.includeSubagents) clauses.push("sessions.parent_session_id IS NULL")
        if (opts?.excludeEmpty) {
          clauses.push("EXISTS (SELECT 1 FROM messages m WHERE m.session_id = sessions.id)")
        }
        const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : ""
        const previewN = Math.max(0, opts?.previewLimit ?? 30)
        const rows = db
          .prepare(
            `WITH page AS (
               SELECT sessions.id, sessions.created_at, sessions.updated_at, sessions.cwd,
                      sessions.title, sessions.pinned, sessions.archived
                 FROM sessions ${where}
                ORDER BY COALESCE(sessions.pinned, 0) DESC, COALESCE(sessions.updated_at, sessions.created_at) DESC
                LIMIT 60
             ),
             counts AS (
               SELECT tl.session_id AS sid, COUNT(*) AS n
                 FROM turn_ledger tl
                WHERE tl.session_id IN (SELECT id FROM page)
                GROUP BY tl.session_id
             ),
             firsts AS (
               SELECT sid, prompt FROM (
                 SELECT session_id AS sid, prompt,
                        ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY ordinal ASC) AS rn
                   FROM turn_ledger
                  WHERE session_id IN (SELECT id FROM page) AND TRIM(prompt) != ''
               ) WHERE rn = 1
             )
             SELECT page.id, page.created_at, page.updated_at, page.cwd,
                    page.title, page.pinned, page.archived,
                    COALESCE(counts.n, 0) AS turn_count,
                    (EXISTS (SELECT 1 FROM messages mx WHERE mx.session_id = page.id)
                       OR COALESCE(counts.n, 0) > 0) AS has_content,
                    firsts.prompt AS first_prompt
               FROM page
               LEFT JOIN counts ON counts.sid = page.id
               LEFT JOIN firsts ON firsts.sid = page.id
              ORDER BY COALESCE(page.pinned, 0) DESC, COALESCE(page.updated_at, page.created_at) DESC`,
          )
          .all() as Array<{
          id: string
          created_at: number
          updated_at: number | null
          cwd: string
          title: string | null
          pinned: number | null
          archived: number | null
          turn_count: number
          has_content: number
          first_prompt: string | null
        }>
        return rows.map((r, idx) => {
          const rawPreview = idx < previewN && r.first_prompt ? r.first_prompt.trim() : ""
          const preview = rawPreview ? rawPreview.replace(/\s+/g, " ").slice(0, 96) : ""
          const cleanTitle = r.title ? normalizeSessionTitle(r.title, "") : ""
          return {
            id: r.id,
            created_at: r.created_at,
            updated_at: r.updated_at ?? r.created_at,
            cwd: r.cwd,
            turnCount: Number(r.turn_count ?? 0),
            preview,
            hasContent: Boolean(r.has_content),
            ...(cleanTitle ? { title: cleanTitle } : {}),
            ...(r.pinned ? { pinned: true } : {}),
            ...(r.archived ? { archived: true } : {}),
          }
        })
      }),
    "listSessionSummaries",
  )
}

/**
 * Baca ringkasan sesi secara read-only tanpa membuat berkas/direktori DB.
 * Cocok untuk proyek latar di sidebar multi-proyek maupun proyeksi CLI.
 */
export function listSessionSummariesReadOnly(
  cwd?: string,
  opts?: {
    includeSubagents?: boolean
    excludeEmpty?: boolean
    previewLimit?: number
    localOnly?: boolean
    /** Opsional: pakai koneksi read-only bersama agar snapshot sidebar cukup satu open. */
    db?: Database
  },
): SessionSummaryRecord[] {
  const p = opts?.localOnly
    ? resolve(cwd ?? process.cwd(), ".minicode", "sessions.db")
    : dbPath(cwd)
  const shared = opts?.db
  if (!shared && !existsSync(p)) return []
  try {
    const res = withBusyRetrySync(() => {
      const db = shared ?? new Database(p, { readonly: true })
      try {
        try {
          db.exec(`PRAGMA busy_timeout=${LIMITS.SQLITE_BUSY_TIMEOUT_MS}`)
        } catch {}
        const clauses: string[] = []
        if (!opts?.includeSubagents) clauses.push("sessions.parent_session_id IS NULL")
        if (opts?.excludeEmpty) {
          clauses.push("EXISTS (SELECT 1 FROM messages m WHERE m.session_id = sessions.id)")
        }
        const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : ""
        const previewN = Math.max(0, opts?.previewLimit ?? 30)
        const hasTurnLedger = Boolean(
          db
            .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'turn_ledger'")
            .get(),
        )
        const cols = new Set(
          (db.prepare("PRAGMA table_info(sessions)").all() as Array<{ name: string }>).map(
            (c) => c.name,
          ),
        )
        const titleExpr = cols.has("title") ? "sessions.title" : "NULL"
        const pinnedExpr = cols.has("pinned") ? "sessions.pinned" : "0"
        const archivedExpr = cols.has("archived") ? "sessions.archived" : "0"
        const turnCountExpr = hasTurnLedger
          ? "(SELECT COUNT(*) FROM turn_ledger tl WHERE tl.session_id = sessions.id)"
          : "(SELECT COUNT(*) FROM messages m WHERE m.session_id = sessions.id AND m.role = 'user')"
        const firstPromptExpr = hasTurnLedger
          ? "(SELECT tl.prompt FROM turn_ledger tl WHERE tl.session_id = sessions.id AND TRIM(tl.prompt) != '' ORDER BY tl.ordinal ASC LIMIT 1)"
          : "(SELECT m.content FROM messages m WHERE m.session_id = sessions.id AND m.role = 'user' ORDER BY m.seq ASC LIMIT 1)"
        // Sesi legacy bisa punya histori di `messages` tanpa baris turn_ledger,
        // jadi "berisi" = pesan ATAU turn — bukan hanya preview/turnCount.
        const hasContentExpr = hasTurnLedger
          ? "(EXISTS (SELECT 1 FROM messages hc_m WHERE hc_m.session_id = sessions.id)\n                OR EXISTS (SELECT 1 FROM turn_ledger hc_t WHERE hc_t.session_id = sessions.id))"
          : "EXISTS (SELECT 1 FROM messages hc_m WHERE hc_m.session_id = sessions.id)"
        const rows = db
          .prepare(
            hasTurnLedger
              ? `WITH page AS (
                   SELECT sessions.id, sessions.created_at, sessions.updated_at, sessions.cwd,
                          ${titleExpr} AS title, ${pinnedExpr} AS pinned, ${archivedExpr} AS archived
                     FROM sessions ${where}
                    ORDER BY COALESCE(${pinnedExpr}, 0) DESC, COALESCE(sessions.updated_at, sessions.created_at) DESC
                    LIMIT 60
                 ),
                 counts AS (
                   SELECT tl.session_id AS sid, COUNT(*) AS n
                     FROM turn_ledger tl
                    WHERE tl.session_id IN (SELECT id FROM page)
                    GROUP BY tl.session_id
                 ),
                 firsts AS (
                   SELECT sid, prompt FROM (
                     SELECT session_id AS sid, prompt,
                            ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY ordinal ASC) AS rn
                       FROM turn_ledger
                      WHERE session_id IN (SELECT id FROM page) AND TRIM(prompt) != ''
                   ) WHERE rn = 1
                 )
                 SELECT page.id, page.created_at, page.updated_at, page.cwd,
                        page.title, page.pinned, page.archived,
                        COALESCE(counts.n, 0) AS turn_count,
                        (EXISTS (SELECT 1 FROM messages mx WHERE mx.session_id = page.id)
                           OR COALESCE(counts.n, 0) > 0) AS has_content,
                        firsts.prompt AS first_prompt
                   FROM page
                   LEFT JOIN counts ON counts.sid = page.id
                   LEFT JOIN firsts ON firsts.sid = page.id
                  ORDER BY COALESCE(page.pinned, 0) DESC, COALESCE(page.updated_at, page.created_at) DESC`
              : `SELECT sessions.id, sessions.created_at, sessions.updated_at, sessions.cwd,
                  ${titleExpr} AS title, ${pinnedExpr} AS pinned, ${archivedExpr} AS archived,
                  ${turnCountExpr} AS turn_count, ${hasContentExpr} AS has_content, ${firstPromptExpr} AS first_prompt
                 FROM sessions ${where}
                 ORDER BY COALESCE(${pinnedExpr}, 0) DESC, COALESCE(sessions.updated_at, sessions.created_at) DESC
                 LIMIT 60`,
          )
          .all() as Array<{
          id: string
          created_at: number
          updated_at: number | null
          cwd: string
          title: string | null
          pinned: number | null
          archived: number | null
          turn_count: number
          has_content: number
          first_prompt: string | null
        }>
        return rows.map((r, idx) => {
          const rawPreview = idx < previewN && r.first_prompt ? r.first_prompt.trim() : ""
          const preview = rawPreview ? rawPreview.replace(/\s+/g, " ").slice(0, 96) : ""
          const cleanTitle = r.title ? normalizeSessionTitle(r.title, "") : ""
          return {
            id: r.id,
            created_at: r.created_at,
            updated_at: r.updated_at ?? r.created_at,
            cwd: r.cwd,
            turnCount: Number(r.turn_count ?? 0),
            preview,
            hasContent: Boolean(r.has_content),
            ...(cleanTitle ? { title: cleanTitle } : {}),
            ...(r.pinned ? { pinned: true } : {}),
            ...(r.archived ? { archived: true } : {}),
          }
        })
      } finally {
        if (!shared) db.close()
      }
    })
    return res ?? []
  } catch {
    return []
  }
}

export function listSessions(
  cwd?: string,
  opts?: { includeSubagents?: boolean; excludeEmpty?: boolean },
): { id: string; created_at: number; updated_at?: number; cwd: string }[] {
  return execBusyRetryOrThrow(
    () =>
      withSessionDb(cwd, (db) => {
        const clauses: string[] = []
        if (!opts?.includeSubagents) clauses.push("sessions.parent_session_id IS NULL")
        if (opts?.excludeEmpty) {
          clauses.push("EXISTS (SELECT 1 FROM messages m WHERE m.session_id = sessions.id)")
        }
        const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : ""
        const rows = db
          .prepare(
            `SELECT id, created_at, updated_at, cwd FROM sessions ${where} ORDER BY COALESCE(updated_at, created_at) DESC LIMIT 50`,
          )
          .all() as { id: string; created_at: number; updated_at: number | null; cwd: string }[]
        return rows.map((r) => ({ ...r, updated_at: r.updated_at ?? r.created_at }))
      }),
    "listSessions",
  )
}

/**
 * [P14.2] Baca meta baris sesi (id + timestamps) TANPA membuat berkas DB.
 *
 * `open()` membuat sessions.db saat belum ada — itu benar untuk jalur tulis,
 * tetapi PROYEKSI read-only tidak boleh meninggalkan berkas hanya karena
 * dibaca. `existsSync` dipakai sebagai pagar: berkas tak ada = semua sesi
 * dianggap "meta tidak diketahui" (provenance UNKNOWN), bukan error.
 *
 * `resolveDbPath` (bukan local-only) dipakai dengan sengaja: sama dengan
 * resolusi yang dipakai `saveSession`, jadi meta yang dibaca proyeksi
 * dan meta yang ditulis lifecycle tak bisa berbeda domain.
 */
/**
 * Buka handle SQLite baca-murni untuk jalur proyeksi (peek Desktop/CLI).
 *
 * Beda dengan `open()`, helper ini TIDAK membuat berkas, WAL, atau DDL saat DB
 * belum ada — membaca sesi tidak boleh meninggalkan `.minicode/` di workspace
 * baru. `null` berarti "belum ada data", bukan error.
 */
export function openSessionReadOnly(cwd?: string): Database | null {
  const p = dbPath(cwd)
  if (!existsSync(p)) return null
  try {
    return new Database(p, { readonly: true })
  } catch {
    return null
  }
}

/** Buka sessions.db lokal workspace read-only (tanpa fallback DB global). */
export function openLocalSessionReadOnly(cwd?: string): Database | null {
  const p = resolve(cwd ?? process.cwd(), ".minicode", "sessions.db")
  if (!existsSync(p)) return null
  try {
    const db = new Database(p, { readonly: true })
    try {
      db.exec(`PRAGMA busy_timeout=${LIMITS.SQLITE_BUSY_TIMEOUT_MS}`)
    } catch {}
    return db
  } catch {
    return null
  }
}

function withReadOnlyDb<T>(cwd: string | undefined, fn: (db: Database) => T, fallback: T): T {
  if (!existsSync(dbPath(cwd))) return fallback
  try {
    const res = withBusyRetrySync(() => {
      const db = openSessionReadOnly(cwd)
      if (!db) return fallback
      try {
        try {
          db.exec(`PRAGMA busy_timeout=${LIMITS.SQLITE_BUSY_TIMEOUT_MS}`)
        } catch {}
        return fn(db)
      } finally {
        db.close()
      }
    })
    return res ?? fallback
  } catch {
    // DB rusak/tak terbaca = metadata tidak diketahui; gagal-jujur tanpa crash.
    return fallback
  }
}

export function readSessionMetaRows(
  cwd?: string,
): { id: string; created_at: number; updated_at: number }[] {
  return withReadOnlyDb(
    cwd,
    (db) =>
      db
        .prepare(
          "SELECT id, created_at, COALESCE(updated_at, created_at) AS updated_at FROM sessions",
        )
        .all() as { id: string; created_at: number; updated_at: number }[],
    [],
  )
}

// ── P14.0/P14.2 — pembaca READ-ONLY untuk inventaris & ekstraksi intent ──────
//
// Kontrak yang sama dengan `readSessionMetaRows` di atas: gerbang existsSync
// (proyeksi tidak pernah meninggalkan berkas), gagal-jujur ([]) bila DB
// rusak/tak terbaca, handle selalu ditutup. Pembacaan memakai jalur resolve
// yang sama dengan penulisnya, jadi domain data tidak bisa berbeda dua arah.

export interface SessionInventoryRow {
  readonly id: string
  readonly created_at: number
  readonly updated_at: number
  readonly cwd: string | null
  readonly parent_session_id: string | null
}

export function readSessionInventoryRows(cwd?: string): SessionInventoryRow[] {
  return withReadOnlyDb(
    cwd,
    (db) => {
      const rows = db
        .prepare(
          "SELECT id, created_at, COALESCE(updated_at, created_at) AS updated_at, cwd, parent_session_id FROM sessions",
        )
        .all() as {
        id: string
        created_at: number
        updated_at: number
        cwd?: string | null
        parent_session_id?: string | null
      }[]
      // NULL/undefined (baris legacy pra-binding) dinormalkan ke null supaya
      // pemanggil tidak pernah menghadapi undefined dari SQLite.
      return rows.map((r) => ({
        id: r.id,
        created_at: r.created_at,
        updated_at: r.updated_at,
        cwd: r.cwd ?? null,
        parent_session_id: r.parent_session_id ?? null,
      }))
    },
    [],
  )
}

export interface ReadOnlyEventLoad {
  events: DomainEvent[]
  /** Baris yang dibuang decoder — dilaporkan, tidak disembunyikan. */
  rejected: number
}

/**
 * [P14.2] Seluruh event presentasi lintas sesi, read-only, SUDAH didekode.
 *
 * Dipakai ekstraksi intent; tidak pernah dipakai jalur tulis. `rejected`
 * wajib dilaporkan pemanggil supaya bukti yang tak terbaca tidak berubah
 * jadi "seolah tidak pernah ada".
 */
export function readAllPresentationEventsReadOnly(cwd?: string): ReadOnlyEventLoad {
  return withReadOnlyDb(
    cwd,
    (db) => {
      const rows = db
        .prepare("SELECT payload FROM presentation_events ORDER BY session_id, event_seq")
        .all() as { payload: string }[]
      const events: DomainEvent[] = []
      let rejected = 0
      for (const row of rows) {
        const ev = decodePresentationEvent(row.payload)
        if (ev !== null) events.push(ev)
        else rejected++
      }
      return { events, rejected }
    },
    { events: [], rejected: 0 },
  )
}

export interface RunInventoryRow {
  readonly run_id: string
  readonly session_id: string
  readonly status: string
  readonly started_at: number
  readonly ended_at: number | null
  readonly recovery_status: string | null
}

export function readRunRowsReadOnly(cwd?: string): RunInventoryRow[] {
  return withReadOnlyDb(
    cwd,
    (db) =>
      db
        .prepare(
          "SELECT run_id, session_id, status, started_at, ended_at, recovery_status FROM runs",
        )
        .all() as RunInventoryRow[],
    [],
  )
}

// P2.1 — primitif peta alias identitas sesi (IO murni; keputusan di
// `src/session/identity.ts`). Alias = input mentah eksak; canonical &
// session row = bentuk kanonik (sudah sanitasi di pemanggil).

export interface SessionAliasRow {
  alias: string
  fs_key: string
  canonical: string
  reason: string
  created_at: number
}

export function sessionRowExists(id: string, cwd?: string): boolean {
  const db = open(cwd)
  try {
    const row = db.prepare("SELECT 1 AS ok FROM sessions WHERE id = ?").get(id) as {
      ok: number
    } | null
    return row !== null
  } finally {
    db.close()
  }
}

export function lookupSessionAlias(alias: string, cwd?: string): SessionAliasRow | null {
  const db = open(cwd)
  try {
    const row = db
      .prepare(
        "SELECT alias, fs_key, canonical, reason, created_at FROM session_aliases WHERE alias = ?",
      )
      .get(alias) as SessionAliasRow | null
    return row
  } finally {
    db.close()
  }
}

export type RecordAliasOutcome =
  | { ok: true; created: boolean }
  // Alias eksak sudah menunjuk kanonik lain → target imutabel, tolak.
  | { ok: false; reason: "alias-conflict"; existing: string }
  // fs_key alias adalah baris sesi hidup yang berbeda → tabrakan kunci.
  | { ok: false; reason: "key-hijack"; existing: string }
  // Target kanonik tak ada baris sesinya → peta menggantung, tolak.
  | { ok: false; reason: "dangling-canonical" }

export function tryRecordSessionAlias(
  alias: string,
  fsKey: string,
  canonical: string,
  reason: string,
  cwd?: string,
): RecordAliasOutcome {
  if (alias === canonical) return { ok: true, created: false }
  const db = open(cwd)
  try {
    const existing = db
      .prepare("SELECT canonical FROM session_aliases WHERE alias = ?")
      .get(alias) as { canonical: string } | null
    if (existing) {
      if (existing.canonical === canonical) return { ok: true, created: false }
      return { ok: false, reason: "alias-conflict", existing: existing.canonical }
    }
    const rowHijack = db.prepare("SELECT 1 AS ok FROM sessions WHERE id = ?").get(fsKey) as {
      ok: number
    } | null
    if (rowHijack && fsKey !== canonical)
      return { ok: false, reason: "key-hijack", existing: fsKey }
    const target = db.prepare("SELECT 1 AS ok FROM sessions WHERE id = ?").get(canonical) as {
      ok: number
    } | null
    if (!target) return { ok: false, reason: "dangling-canonical" }
    const now = Date.now()
    db.prepare(
      "INSERT INTO session_aliases (alias, fs_key, canonical, reason, created_at) VALUES (?, ?, ?, ?, ?)",
    ).run(alias, fsKey, canonical, reason, now)
    return { ok: true, created: true }
  } finally {
    db.close()
  }
}

// Kanonik lain yang berbagi fs_key: baris sesi ber-id == fsKey (bukan
// resolved) + alias lain ber-fs_key sama yang menunjuk kanonik berbeda.
export function findFsKeyConflicts(
  fsKey: string,
  resolvedCanonical: string,
  cwd?: string,
): { kind: "session-row" | "alias"; id: string; canonical: string }[] {
  const db = open(cwd)
  try {
    const out: { kind: "session-row" | "alias"; id: string; canonical: string }[] = []
    const row = db.prepare("SELECT id FROM sessions WHERE id = ?").get(fsKey) as {
      id: string
    } | null
    if (row && row.id !== resolvedCanonical) {
      out.push({ kind: "session-row", id: row.id, canonical: row.id })
    }
    const aliases = db
      .prepare("SELECT alias, canonical FROM session_aliases WHERE fs_key = ?")
      .all(fsKey) as { alias: string; canonical: string }[]
    for (const a of aliases) {
      if (a.canonical !== resolvedCanonical)
        out.push({ kind: "alias", id: a.alias, canonical: a.canonical })
    }
    return out
  } finally {
    db.close()
  }
}

// P2.2 — majukan generasi penulis tepat satu langkah, atomik terhadap
// pengambil-alihan simultan. Kunci: PRIMARY KEY (session_id, prior_epoch) —
// pecundang menabrak constraint dan MENGAMATI hasil pemenang (idempoten),
// bukan menaikkan epoch lagi. Tak ada ketergantungan Date.now untuk
// serialisasi; SQLite-lah arbiternya.
export type TakeoverEpochOutcome =
  | { outcome: "advanced"; epoch: number }
  | { outcome: "already-applied"; epoch: number }
  | { outcome: "epoch-moved-unexpected"; epoch: number }
  | { outcome: "nothing-to-fence"; epoch: 0 }

export function takeoverSessionEpoch(
  sessionId: string,
  priorEpoch: number,
  reason: string,
  boot: string,
  cwd?: string,
): TakeoverEpochOutcome {
  return withSessionRetryTxn(cwd, "takeoverSessionEpoch", (db) => {
    const row = db
      .prepare("SELECT writer_epoch AS epoch FROM sessions WHERE id = ?")
      .get(sessionId) as {
      epoch: number
    } | null
    if (row === null) return { outcome: "nothing-to-fence", epoch: 0 } as const
    if (row.epoch !== priorEpoch) {
      const rec = db
        .prepare(
          "SELECT new_epoch AS epoch FROM session_takeovers WHERE session_id = ? AND prior_epoch = ?",
        )
        .get(sessionId, priorEpoch) as { epoch: number } | null
      if (rec) return { outcome: "already-applied", epoch: rec.epoch } as const
      return { outcome: "epoch-moved-unexpected", epoch: row.epoch } as const
    }
    const ins = db
      .prepare(
        "INSERT OR IGNORE INTO session_takeovers (session_id, prior_epoch, new_epoch, reason, boot, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(sessionId, priorEpoch, priorEpoch + 1, reason, boot, Date.now())
    if (ins.changes === 0) {
      const cur = db
        .prepare("SELECT writer_epoch AS epoch FROM sessions WHERE id = ?")
        .get(sessionId) as {
        epoch: number
      }
      return { outcome: "already-applied", epoch: cur.epoch } as const
    }
    const upd = db
      .prepare(
        "UPDATE sessions SET writer_epoch = ?, updated_at = ? WHERE id = ? AND writer_epoch = ?",
      )
      .run(priorEpoch + 1, Date.now(), sessionId, priorEpoch)
    if (upd.changes === 0) {
      const cur = db
        .prepare("SELECT writer_epoch AS epoch FROM sessions WHERE id = ?")
        .get(sessionId) as {
        epoch: number
      }
      return { outcome: "already-applied", epoch: cur.epoch } as const
    }
    return { outcome: "advanced", epoch: priorEpoch + 1 } as const
  })
}

export function listSessionTakeovers(
  sessionId: string,
  cwd?: string,
): {
  prior_epoch: number
  new_epoch: number
  reason: string
  boot: string
  created_at: number
}[] {
  const db = open(cwd)
  try {
    return db
      .prepare(
        "SELECT prior_epoch, new_epoch, reason, boot, created_at FROM session_takeovers WHERE session_id = ? ORDER BY prior_epoch",
      )
      .all(sessionId) as {
      prior_epoch: number
      new_epoch: number
      reason: string
      boot: string
      created_at: number
    }[]
  } finally {
    db.close()
  }
}

// ── P2.5 — identitas event histori kanonik ─────────────────────────────
// seq = ordering di dalam Thread; event_id = identitas stabil event.
// Keduanya tak saling menurunkan. Kernel TAK PERNAH membawa event_id:
// snapshot vendor membangun objek baru field-demi-field (snapshotMessage,
// vendor/minicore/src/core/snapshot.ts:14-23) sehingga prop asing gugur di
// setiap batas — adopsi POSISIONAL di saveSession adalah satu-satunya jalur
// yang konsisten arsitektur. Jalur eksplisit per-event = appendHistoryEvent.

const ALLOCATED_EVENT_ID_RE =
  /^evt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const DERIVED_EVENT_ID_RE = /^evt_migr_[0-9a-f]{32}$/

export function isHistoryEventId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    (ALLOCATED_EVENT_ID_RE.test(value) || DERIVED_EVENT_ID_RE.test(value))
  )
}

// Allocator produksi: CSPRNG 122-bit, tanpa bergantung pada seq atau konten.
// Jika terjadi tabrakan constraint, save gagal keras tanpa merge diam-diam.
export function allocateHistoryEventId(): string {
  return `evt_${randomUUID()}`
}

// ID deterministik untuk baris legacy (NULL): stabil lintas run (sha256
// session\0thread\0seq), idempoten by-construction, bentuk turunan.
export function deriveLegacyHistoryEventId(
  sessionId: string,
  threadId: string,
  seq: number,
): string {
  const digest = createHash("sha256")
    .update(sessionId, "utf8")
    .update("\u0000", "utf8")
    .update(threadId, "utf8")
    .update("\u0000", "utf8")
    .update(String(seq), "utf8")
    .digest("hex")
    .slice(0, 32)
  return `evt_migr_${digest}`
}

export class EventIdConflictError extends Error {
  readonly code = "REFUSED_EVENT_ID_CONFLICT"
  readonly sessionId: string
  readonly threadId: string
  readonly eventId: string
  constructor(sessionId: string, threadId: string, eventId: string) {
    super(
      `[history] REFUSED_EVENT_ID_CONFLICT ${sessionId}/${threadId} event ${eventId} — same id, different event; original is authoritative`,
    )
    this.name = "EventIdConflictError"
    this.sessionId = sessionId
    this.threadId = threadId
    this.eventId = eventId
  }
}

export class EventIdInvalidError extends Error {
  readonly code = "REFUSED_EVENT_ID_INVALID"
  constructor(value: string) {
    super(
      `[history] REFUSED_EVENT_ID_INVALID "${value}" — not an allocated or derived history event id`,
    )
    this.name = "EventIdInvalidError"
  }
}
// ── P2.4 — primitif Thread ──────────────────────────────────────────────
// Identitas komposit (session_id, thread_id): 'th_default' bermakna per
// sesi. head_seq = MAX(seq) histori thread (-1 = kosong): cache, BUKAN
// sumber kebenaran. Tak ada traversal/merge di fase ini (P3+).

export const DEFAULT_THREAD_ID = "th_default"

export interface ThreadRow {
  session_id: string
  thread_id: string
  parent_thread_id: string | null
  fork_event_seq: number | null
  head_seq: number
  status: string
  read_only: number
  created_at: number
}

export class ThreadArchivedError extends Error {
  readonly code = "THREAD_ARCHIVED"
  constructor(sessionId: string, threadId: string) {
    super(`[thread] ${sessionId}/${threadId} is archived — history mutation refused`)
    this.name = "ThreadArchivedError"
  }
}

export class ThreadParentError extends Error {
  readonly code: "THREAD_PARENT_INVALID" | "THREAD_READONLY_PARENT" | "THREAD_FORK_SEQ_INVALID"
  constructor(code: ThreadParentError["code"], sessionId: string, detail: string) {
    super(`[thread] ${sessionId}: ${detail}`)
    this.name = "ThreadParentError"
    this.code = code
  }
}

function rowToThread(row: ThreadRow): ThreadRow {
  return { ...row }
}

export function getThread(sessionId: string, threadId: string, cwd?: string): ThreadRow | null {
  const db = open(cwd)
  try {
    const row = db
      .prepare(
        "SELECT session_id, thread_id, parent_thread_id, fork_event_seq, head_seq, status, read_only, created_at FROM threads WHERE session_id = ? AND thread_id = ?",
      )
      .get(sessionId, threadId) as ThreadRow | null
    return row ? rowToThread(row) : null
  } finally {
    db.close()
  }
}

// Resolve thread default: kolom sessions.default_thread_id, fallback ke
// konvensi. Murni baca (tanpa materialisasi); null = sesi/threadless.
export function getDefaultThread(sessionId: string, cwd?: string): ThreadRow | null {
  const db = open(cwd)
  try {
    const sess = db
      .prepare("SELECT default_thread_id FROM sessions WHERE id = ?")
      .get(sessionId) as {
      default_thread_id: string | null
    } | null
    const tid = sess?.default_thread_id ?? DEFAULT_THREAD_ID
    const row = db
      .prepare(
        "SELECT session_id, thread_id, parent_thread_id, fork_event_seq, head_seq, status, read_only, created_at FROM threads WHERE session_id = ? AND thread_id = ?",
      )
      .get(sessionId, tid) as ThreadRow | null
    return row ? rowToThread(row) : null
  } finally {
    db.close()
  }
}

function recomputeThreadHeadInTxn(db: Database, sessionId: string, threadId: string): number {
  const maxRow = db
    .prepare("SELECT MAX(seq) AS m FROM messages WHERE session_id = ? AND thread_id = ?")
    .get(sessionId, threadId) as { m: number | null } | null
  const head = maxRow?.m ?? -1
  db.prepare("UPDATE threads SET head_seq = ? WHERE session_id = ? AND thread_id = ?").run(
    head,
    sessionId,
    threadId,
  )
  return head
}

// Inti ensure (dipakai ensureDefaultThread + saveSession dalam txn yang
// sama — SATU-SATUNYA tempat baris Thread default dimaterialisasi).
function ensureDefaultThreadInTxn(db: Database, sessionId: string, now: number): ThreadRow {
  // P2.6: pasangan (sesi, thread) dijamin atomik — baris sesi dibuat bila
  // absen (turn-start pada sesi fresh; saveSession menimpanya dengan
  // cwd/system lengkap kemudian). Epoch fresh = 0, konsisten dengan upsert.
  db.prepare(
    "INSERT INTO sessions (id, created_at, updated_at, cwd, system, writer_epoch) VALUES (?, ?, ?, ?, ?, COALESCE((SELECT writer_epoch FROM sessions WHERE id = ?), 0)) ON CONFLICT(id) DO NOTHING",
  ).run(sessionId, now, now, "", "", sessionId)
  // INSERT OR IGNORE + baca ulang: dua ensure konkuren menghasilkan tepat
  // satu baris (pecundang mengamati, bukan duplikat). Tanpa sleep/retry.
  db.prepare(
    "INSERT OR IGNORE INTO threads (session_id, thread_id, parent_thread_id, fork_event_seq, head_seq, status, read_only, created_at) VALUES (?, ?, NULL, NULL, -1, 'active', 0, ?)",
  ).run(sessionId, DEFAULT_THREAD_ID, now)
  // Backfill aditif: HANYA thread_id (konten/seq/timestamp tak tersentuh).
  db.prepare("UPDATE messages SET thread_id = ? WHERE session_id = ? AND thread_id IS NULL").run(
    DEFAULT_THREAD_ID,
    sessionId,
  )
  db.prepare("UPDATE sessions SET default_thread_id = ? WHERE id = ?").run(
    DEFAULT_THREAD_ID,
    sessionId,
  )
  recomputeThreadHeadInTxn(db, sessionId, DEFAULT_THREAD_ID)
  const row = db
    .prepare(
      "SELECT session_id, thread_id, parent_thread_id, fork_event_seq, head_seq, status, read_only, created_at FROM threads WHERE session_id = ? AND thread_id = ?",
    )
    .get(sessionId, DEFAULT_THREAD_ID) as ThreadRow
  return rowToThread(row)
}

// ── P2.9 — Sub-Agent runtime (Model C) ───────────────────────────────────────
//
// Sub-Agent = entitas eksekusi TERSENDIRI yang direalisasi sebagai Session +
// Thread + Run kanonik sendiri, dengan lineage durable ke parent Session DAN
// parent Run. Alasannya BUKAN aesthetics tapi constraint repo:
//
//   udx_runs_single_running ON runs(session_id) WHERE status='RUNNING'
//
// ⇒ anak-anak TIDAK bisa RUNNING bersamaan dalam satu Session, sedangkan
// delegate_task menjalankan anak lewat Pool(SUB_AGENT_POOL_SIZE) (concurrency).
// Satu-satunya topologi yang memenuhi keduanya: satu child = satu Session.
//
// CATATAN IDENTITAS (P2.9 §2): id anak P1 lawas `sub_<8hex>` hanya 32-bit dan
// TERLALU LEMAH untuk jadi identitas durable kanonik. Alokator di bawah
// memberi 128-bit dengan prefiks sama (kompatibilitas jurnal/presentasi).
// `executionId` kind "child" (P1) TETAP identitas runtime — tidak ditukar
// dengan id sesi kanonik ini; keduanya hidup berdampingan.

export function allocateChildSessionId(): string {
  return `sub_${randomUUID().replace(/-/g, "")}`
}

export interface ChildSessionLink {
  parent_session_id: string | null
  parent_run_id: string | null
}

export interface ChildSessionRecord {
  sessionId: string
  parentSessionId: string
  parentRunId: string | null
  threadId: string
  runId: string
}

/**
 * Creates the canonical Sub-Agent namespace: sessions row + default Thread +
 * a CREATED Run, ALL in one transaction. Durable causality: nothing about the
 * child may become durable before its Session row exists (this is what closes
 * the phantom-namespace defect where child presentation_events were purged).
 *
 * NOT started here — the caller transitions to RUNNING (P2.6 state machine)
 * after holding the child writer admission, so the RUNNING record and the epoch
 * that authorises writes appear in the right order.
 */
export function createChildSession(opts: {
  parentSessionId: string
  parentRunId?: string | null
  cwd?: string
  childSessionId?: string
  expectedParentEpoch?: number
  system?: string
}): ChildSessionRecord {
  const cwd = opts.cwd
  const childSessionId = opts.childSessionId ?? allocateChildSessionId()
  if (!childSessionId.startsWith("sub_")) {
    throw new Error(`invalid child session id: ${childSessionId}`)
  }
  const db = open(cwd)
  const now = Date.now()
  try {
    // withBusyRetrySync: anak-anak paralel (Pool SUB_AGENT_POOL_SIZE) menulis
    // sessions.db bersamaan → SQLITE_BUSY yang wajar, BUKAN kegagalan durable.
    // Retry sinkron yang sudah ada (pola open() P1).
    const record = withBusyRetrySync<ChildSessionRecord>(() =>
      withSessionTxn(
        db,
        () => {
          if (!sessionRowExistsInTxn(db, opts.parentSessionId)) {
            // Parent belum punya baris (mis. tool dipanggil sebelum persist parent
            // selesai). Pola yang SAMA dengan ensureDefaultThreadInTxn P2.4 /
            // saveSession: materialisasi baris sesi, bukan menolak — lineage child
            // tetap menunjuk baris `sessions` kanonik. saveSession parent kemudian
            // menimpanya dengan cwd/system lengkap.
            db.prepare(
              "INSERT INTO sessions (id, created_at, updated_at, cwd, system, writer_epoch) VALUES (?, ?, ?, ?, ?, 0) ON CONFLICT(id) DO UPDATE SET cwd = CASE WHEN sessions.cwd = '' THEN excluded.cwd ELSE sessions.cwd END",
            ).run(opts.parentSessionId, now, now, cwd ?? "", opts.system ?? "")
          }
          if (opts.expectedParentEpoch !== undefined) {
            assertWriterEpochInTxn(db, opts.parentSessionId, opts.expectedParentEpoch)
          }
          // Idempotent by id: re-creating an existing child returns its record.
          const existing = db
            .prepare("SELECT parent_session_id, parent_run_id FROM sessions WHERE id = ?")
            .get(childSessionId) as ChildSessionLink | null
          if (existing) {
            if (existing.parent_session_id !== opts.parentSessionId) {
              throw new Error(
                `child session ${childSessionId} already owned by ${String(existing.parent_session_id)}`,
              )
            }
            const thread = ensureDefaultThreadInTxn(db, childSessionId, now)
            const run = db
              .prepare(
                "SELECT run_id, thread_id FROM runs WHERE session_id = ? ORDER BY created_at LIMIT 1",
              )
              .get(childSessionId) as { run_id: string; thread_id: string } | undefined
            if (run) {
              return {
                sessionId: childSessionId,
                parentSessionId: opts.parentSessionId,
                parentRunId: existing.parent_run_id,
                threadId: thread.thread_id,
                runId: run.run_id,
              }
            }
          }
          db.prepare(
            "INSERT INTO sessions (id, created_at, updated_at, cwd, system, writer_epoch, parent_session_id, parent_run_id) VALUES (?, ?, ?, ?, ?, 0, ?, ?) ON CONFLICT(id) DO UPDATE SET cwd = CASE WHEN sessions.cwd = '' THEN excluded.cwd ELSE sessions.cwd END, parent_session_id = excluded.parent_session_id, parent_run_id = excluded.parent_run_id",
          ).run(
            childSessionId,
            now,
            now,
            cwd ?? "",
            opts.system ?? "",
            opts.parentSessionId,
            opts.parentRunId ?? null,
          )
          const thread = ensureDefaultThreadInTxn(db, childSessionId, now)
          // Durable execution record = P2 Run (P2.6 state machine, no new FSM).
          const runId = allocateRunId()
          const epochRow = db
            .prepare("SELECT writer_epoch AS epoch FROM sessions WHERE id = ?")
            .get(childSessionId) as { epoch: number }
          db.prepare(
            "INSERT INTO runs (run_id, session_id, thread_id, status, started_at, ended_at, last_persisted_seq, pending_tool_ids, recovery_status, takeover_epoch, created_at) VALUES (?, ?, ?, 'CREATED', ?, NULL, 0, '[]', 'NONE', ?, ?)",
          ).run(runId, childSessionId, thread.thread_id, now, epochRow.epoch, now)
          return {
            sessionId: childSessionId,
            parentSessionId: opts.parentSessionId,
            parentRunId: opts.parentRunId ?? null,
            threadId: thread.thread_id,
            runId,
          }
        },
        true,
      ),
    )
    if (record === null) throw new Error(`child session busy: ${childSessionId}`)
    return record
  } finally {
    db.close()
  }
}

/** Durable lineage of a Session (NULL fields for a root/parent Session). */
export function getChildSessionLink(sessionId: string, cwd?: string): ChildSessionLink | null {
  const db = open(cwd)
  try {
    return (
      (db
        .prepare("SELECT parent_session_id, parent_run_id FROM sessions WHERE id = ?")
        .get(sessionId) as ChildSessionLink | null) ?? null
    )
  } finally {
    db.close()
  }
}

/** Child Sessions of a parent, newest first. */
export function listChildSessions(parentSessionId: string, cwd?: string): string[] {
  const db = open(cwd)
  try {
    const rows = db
      .prepare("SELECT id FROM sessions WHERE parent_session_id = ? ORDER BY created_at DESC")
      .all(parentSessionId) as { id: string }[]
    return rows.map((r) => r.id)
  } finally {
    db.close()
  }
}

/**
 * Orphan sweep: RUNNING child Runs whose parent is no longer live become
 * INTERRUPTED + recovery UNKNOWN (P2.6 tombstone semantics — a death is never
 * observed, so nothing may be inferred as COMPLETED). Idempotent.
 */
export function tombstoneOrphanChildRuns(
  parentSessionId: string,
  cwd?: string,
  opts?: { expectedEpoch?: number },
): string[] {
  return withSessionRetryTxn(cwd, "tombstoneOrphanChildRuns", (db) => {
    if (opts?.expectedEpoch !== undefined) {
      assertWriterEpochInTxn(db, parentSessionId, opts.expectedEpoch)
    }
    // CREATED ikut serta: Run anak yang masih CREATED saat parent jatuh =
    // sisa dari jendela sinkron createChildSession→RUNNING yang tak pernah
    // selesai. Meninggalkannya berarti ada eksekusi durable yang tak
    // terlacak; menombaknya (INTERRUPTED/UNKNOWN) jujur — ia memang tak pernah
    // berjalan. RUNNING tetap inti aturannya; CREATED hanya memperluas
    // penutupan, tak pernah melonggarkan.
    const rows = db
      .prepare(
        "SELECT r.run_id FROM runs r JOIN sessions s ON s.id = r.session_id WHERE s.parent_session_id = ? AND r.status IN ('RUNNING', 'CREATED')",
      )
      .all(parentSessionId) as { run_id: string }[]
    const out: string[] = []
    for (const row of rows) {
      // P9.3.1 (D3): laporkan hanya baris yang transisi ini benar-benar
      // pindahkan. Pemenang race (sudah terminal oleh completeRun/failRun)
      // cocok 0 baris di WHERE status IN (...) — keamanannya tetap
      // first-terminal-wins, tapi tak dihitung sebagai tombstone-an kita.
      const moved = db
        .prepare(
          "UPDATE runs SET status = 'INTERRUPTED', recovery_status = 'UNKNOWN' WHERE run_id = ? AND status IN ('RUNNING', 'CREATED')",
        )
        .run(row.run_id).changes
      if (moved > 0) out.push(row.run_id)
    }
    return out
  })
}

/**
 * Parent reached a terminal state ⇒ its children may not stay RUNNING.
 * Same rule as the orphan sweep (INTERRUPTED + UNKNOWN, ended_at NULL): we
 * cannot claim they finished, and must never leave an untracked durable
 * execution behind.
 */
export function terminalizeChildRuns(
  parentSessionId: string,
  cwd?: string,
  opts?: { expectedEpoch?: number },
): string[] {
  return tombstoneOrphanChildRuns(parentSessionId, cwd, opts)
}

// Materialisasi default Thread untuk sesi existing (resume/migrasi).
// Fenced bila expectedEpoch disediakan (mutasi sesi). Idempoten.
export function ensureDefaultThread(
  sessionId: string,
  cwd?: string,
  opts?: { expectedEpoch?: number },
): ThreadRow {
  return withSessionRetryTxn(cwd, "ensureDefaultThread", (db) => {
    if (opts?.expectedEpoch !== undefined) assertWriterEpochInTxn(db, sessionId, opts.expectedEpoch)
    return ensureDefaultThreadInTxn(db, sessionId, Date.now())
  })
}

// Primitif create untuk P2 branching/sub-agen mendatang. Tanpa CLI/UX.
// Fenced, tanpa histori awal, tanpa traversal, tanpa copy.
export function createThread(
  sessionId: string,
  cwd?: string,
  opts?: {
    threadId?: string
    parentThreadId?: string
    forkEventSeq?: number
    expectedEpoch?: number
  },
): ThreadRow {
  return withSessionRetryTxn(cwd, "createThread", (db) => {
    if (opts?.expectedEpoch !== undefined) assertWriterEpochInTxn(db, sessionId, opts.expectedEpoch)
    const hasSession = db.prepare("SELECT 1 AS ok FROM sessions WHERE id = ?").get(sessionId) as {
      ok: number
    } | null
    if (!hasSession) throw new Error(`session not found: ${sessionId}`)
    if (opts?.parentThreadId !== undefined) {
      const parent = db
        .prepare(
          "SELECT thread_id, fork_event_seq, head_seq, status, read_only FROM threads WHERE session_id = ? AND thread_id = ?",
        )
        .get(sessionId, opts.parentThreadId) as {
        thread_id: string
        fork_event_seq: number | null
        head_seq: number
        status: string
        read_only: number
      } | null
      if (!parent) {
        throw new ThreadParentError(
          "THREAD_PARENT_INVALID",
          sessionId,
          `parent thread not found: ${opts.parentThreadId}`,
        )
      }
      if (parent.read_only === 1) {
        throw new ThreadParentError(
          "THREAD_READONLY_PARENT",
          sessionId,
          `migrated lineage cannot fork: ${opts.parentThreadId}`,
        )
      }
      if (
        opts.forkEventSeq !== undefined &&
        (!Number.isInteger(opts.forkEventSeq) ||
          opts.forkEventSeq < 0 ||
          opts.forkEventSeq > parent.head_seq)
      ) {
        throw new ThreadParentError(
          "THREAD_FORK_SEQ_INVALID",
          sessionId,
          `fork seq ${opts.forkEventSeq} outside parent head ${parent.head_seq}`,
        )
      }
    }
    const now = Date.now()
    for (let attempt = 0; attempt < 3; attempt++) {
      const tid =
        opts?.threadId ??
        `th_${Math.floor(Math.random() * 0xffffffff)
          .toString(16)
          .padStart(8, "0")}`
      if (opts?.threadId && attempt > 0) {
        throw new Error(`thread already exists: ${sessionId}/${opts.threadId}`)
      }
      const ins = db
        .prepare(
          "INSERT OR IGNORE INTO threads (session_id, thread_id, parent_thread_id, fork_event_seq, head_seq, status, read_only, created_at) VALUES (?, ?, ?, ?, -1, 'active', 0, ?)",
        )
        .run(sessionId, tid, opts?.parentThreadId ?? null, opts?.forkEventSeq ?? null, now)
      if (ins.changes === 1) {
        return rowToThread({
          session_id: sessionId,
          thread_id: tid,
          parent_thread_id: opts?.parentThreadId ?? null,
          fork_event_seq: opts?.forkEventSeq ?? null,
          head_seq: -1,
          status: "active",
          read_only: 0,
          created_at: now,
        })
      }
    }
    throw new Error(`thread id allocation failed: ${sessionId}`)
  })
}

// Arsip: tetap terbaca, menolak tulis baru. Idempoten.
export function archiveThread(
  sessionId: string,
  threadId: string,
  cwd?: string,
  opts?: { expectedEpoch?: number },
): ThreadRow {
  return withSessionRetryTxn(cwd, "archiveThread", (db) => {
    if (opts?.expectedEpoch !== undefined) assertWriterEpochInTxn(db, sessionId, opts.expectedEpoch)
    const row = db
      .prepare(
        "SELECT session_id, thread_id, parent_thread_id, fork_event_seq, head_seq, status, read_only, created_at FROM threads WHERE session_id = ? AND thread_id = ?",
      )
      .get(sessionId, threadId) as ThreadRow | null
    if (!row) throw new Error(`thread not found: ${sessionId}/${threadId}`)
    db.prepare("UPDATE threads SET status = 'archived' WHERE session_id = ? AND thread_id = ?").run(
      sessionId,
      threadId,
    )
    return rowToThread({ ...row, status: "archived" })
  })
}

// ── P2.5 — backfill + append eksplisit ────────────────────────────────────
// Backfill: baris legacy (event_id NULL) mendapat id TURUNAN deterministik
// + migrated=1, TANPA menyentuh konten/seq/thread/timestamp. Idempoten
// (non-NULL dilewati; derivasi sama → hasil sama). Fenced bila diminta.
// Append eksplisit: SATU-SATUNYA jalur per-event (P2.6+ akan memakainya);
// saveSession tetap satu-satunya penulis produksi volume saat ini.

export function backfillHistoryEventIds(
  sessionId: string,
  cwd?: string,
  opts?: { expectedEpoch?: number },
): number {
  return withSessionRetryTxn(cwd, "backfillHistoryEventIds", (db) => {
    if (opts?.expectedEpoch !== undefined) assertWriterEpochInTxn(db, sessionId, opts.expectedEpoch)
    const rows = db
      .prepare(
        "SELECT seq, thread_id FROM messages WHERE session_id = ? AND event_id IS NULL ORDER BY seq",
      )
      .all(sessionId) as { seq: number; thread_id: string | null }[]
    let backfilled = 0
    const upd = db.prepare(
      "UPDATE messages SET event_id = ?, migrated = 1 WHERE session_id = ? AND seq = ? AND event_id IS NULL",
    )
    for (const r of rows) {
      // Thread derivasi: kolom thread milik ensure (P2.4); derivasi memakai
      // nilai resolved agar stabil baik sebelum maupun sesudah backfill-nya.
      const tid = r.thread_id ?? DEFAULT_THREAD_ID
      const derived = deriveLegacyHistoryEventId(sessionId, tid, r.seq)
      backfilled += upd.run(derived, sessionId, r.seq).changes
    }
    return backfilled
  })
}

export interface HistoryEventInput {
  role: string
  content: unknown
  toolCalls?: unknown
  toolCallId?: string
  name?: string
  reasoning?: string
  isError?: boolean
}

export type AppendHistoryEventOutcome =
  | { outcome: "appended"; seq: number; eventId: string }
  | { outcome: "duplicate"; seq: number; eventId: string }

// Jalur append per-event kanonik: alokasi (atau id eksplisit valid) +
// append + head, SATU txn berpagar. Duplikat identik = idempoten tanpa seq
// baru; payload beda = REFUSED_EVENT_ID_CONFLICT (asli otoritatif).
export function appendHistoryEvent(
  sessionId: string,
  threadId: string,
  event: HistoryEventInput,
  cwd?: string,
  opts?: { eventId?: string; runId?: string; expectedEpoch?: number },
): AppendHistoryEventOutcome {
  return withSessionRetryTxn(cwd, "appendHistoryEvent", (db) => {
    if (opts?.expectedEpoch !== undefined) assertWriterEpochInTxn(db, sessionId, opts.expectedEpoch)
    const thread = db
      .prepare("SELECT status FROM threads WHERE session_id = ? AND thread_id = ?")
      .get(sessionId, threadId) as { status: string } | null
    if (!thread) throw new Error(`thread not found: ${sessionId}/${threadId}`)
    if (thread.status === "archived") throw new ThreadArchivedError(sessionId, threadId)
    let eid: string
    if (opts?.eventId !== undefined) {
      if (!isHistoryEventId(opts.eventId)) throw new EventIdInvalidError(opts.eventId)
      eid = opts.eventId
    } else {
      eid = allocateHistoryEventId()
    }
    // [Audit #2 B.2] Satu sumber tuple dedup F-05 — pakai helper yang sama
    // dengan `saveSession` agar logika normalisasi tak menyimpang di dua tempat.
    const want = normalizeMessageTupleForDedup(event)
    const existing = db
      .prepare(
        "SELECT seq, role, content, toolCalls, toolCallId, name, reasoning, is_error FROM messages WHERE session_id = ? AND thread_id = ? AND event_id = ?",
      )
      .get(sessionId, threadId, eid) as {
      seq: number
      role: string
      content: string
      toolCalls: string
      toolCallId: string | null
      name: string | null
      reasoning: string | null
      is_error: number | null
    } | null
    if (existing) {
      const same =
        existing.role === want[0] &&
        existing.content === want[1] &&
        existing.toolCalls === want[2] &&
        (existing.toolCallId ?? null) === want[3] &&
        (existing.name ?? null) === want[4] &&
        (existing.reasoning ?? null) === want[5] &&
        (existing.is_error ?? 0) === want[6]
      if (!same) throw new EventIdConflictError(sessionId, threadId, eid)
      return { outcome: "duplicate", seq: existing.seq, eventId: eid } as const
    }
    const maxRow = db
      .prepare("SELECT MAX(seq) AS m FROM messages WHERE session_id = ? AND thread_id = ?")
      .get(sessionId, threadId) as { m: number | null } | null
    const seq = (maxRow?.m ?? -1) + 1
    const now = Date.now()
    db.prepare(
      "INSERT INTO messages (session_id, thread_id, seq, role, content, toolCalls, toolCallId, name, reasoning, is_error, ts, event_id, run_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(
      sessionId,
      threadId,
      seq,
      want[0],
      want[1],
      want[2],
      want[3],
      want[4],
      want[5],
      want[6],
      now,
      eid,
      opts?.runId ?? null,
    )
    recomputeThreadHeadInTxn(db, sessionId, threadId)
    // [T-005 OBSERVATION] `updated_at` sesi ikut maju di sini. Sebelumnya
    // hanya `saveSession` yang menyentuhnya, padahal turn berjalan pasca-
    // kompaksi menulis lewat jalur per-event ini — akibatnya `updated_at`
    // mandek di save terakhir (sesi 17b6a5ff: 10:45 vs jurnal 12:07) dan
    // setiap konsumen yang memakainya sebagai "terakhir aktif" salah.
    db.prepare("UPDATE sessions SET updated_at = ? WHERE id = ?").run(now, sessionId)
    // P2.6: event + kursor dalam SATU txn yang sama. Jalur append per-event
    // tak boleh jadi celah "event durable tapi kursor basi".
    if (opts?.runId !== undefined) {
      // Run terminal = kursor beku: event tetap durable (histori tak
      // dibuang diam-diam), tapi posisi run tak lagi bergerak.
      const st = db.prepare("SELECT status FROM runs WHERE run_id = ?").get(opts.runId) as {
        status: string
      } | null
      if (!st) throw new Error(`run not found: ${opts.runId}`)
      if (!RUN_TERMINAL.has(st.status)) advanceRunCursorInTxn(db, opts.runId, seq, sessionId)
    }
    return { outcome: "appended", seq, eventId: eid } as const
  })
}

// ── P2.6 — Run durable + kursor ───────────────────────────────────────────
// Run = SATU instans eksekusi pada (session_id, thread_id). BUKAN histori,
// BUKAN thread, BUKAN loop. Status minimal: CREATED→RUNNING→terminal
// (COMPLETED|INTERRUPTED|FAILED). Kursor = last_persisted_seq (posisi
// persistensi, bukan token/usaha). ≤1 RUNNING per SESSION ditegakkan
// partial-unique-index (ras-aman, tanpa TOCTOU). Semua mutasi berpagar epoch.

// ── P2.7 — Projection foundation ────────────────────────────────────────────
// Proyeksi = representasi TURUNAN dari messages (read-only build, rebuildable,
// tak pernah otoritatif). Satu-satunya jenis P2.7: "summary" (ringkasan prefix).
// base_seq EKSKLUSIF: base_seq = N ⟺ cakupan [0,N). Validitas TIDAK PERNAH
// memakai run_id / last_persisted_seq (amendemen P2.6: kursor = watermark
// posisional, bukan kepemilikan). Jangkar identitas = anchor_event_id.

// P2.7: satu-satunya projection_id yang diizinkan. Kosakata tetap (bukan
// alokasi): jenis baru milik fase mendatang, tak boleh berspekulasi kini.
export const SUMMARY_PROJECTION_ID = "summary"
const PROJECTION_IDS = [SUMMARY_PROJECTION_ID] as const
// Batas defensif ukuran ringkasan (murah vs budget token ringkasan LLM, namun
// menolak baris multi-MB akibat misuse API). Bukan kebijakan token/budget.
const MAX_PROJECTION_SUMMARY_CHARS = 512 * 1024

export class ProjectionValidationError extends Error {
  readonly code = "PROJECTION_INVALID"
  constructor(detail: string) {
    super(`[projection] PROJECTION_INVALID: ${detail}`)
    this.name = "ProjectionValidationError"
  }
}

// P2.7: saveSession HANYA append-only. Riwayat menyusut/berubah isi menuntut
// jalur eksplisit shrinkThreadHistory (provenance + invalidasi + pagar run).
export class RefusedHistoryRewriteError extends Error {
  readonly code = "REFUSED_HISTORY_REWRITE"
  /**
   * True bila kanonik TUMBUH melampaui buffer (buffer = prefix sejati stored):
   * penulis lain menambah baris setelah buffer dibaca. Composition root WAJIB
   * menolak shrink otomatis pada kasus ini (baris penulis lain tak boleh
   * dihancurkan) — lihat I2. Dihitung di titik throw agar tak perlu query lagi.
   */
  readonly grewBeyondBuffer: boolean
  constructor(sessionId: string, threadId: string, detail: string, grewBeyondBuffer = false) {
    super(
      `[persist] REFUSED_HISTORY_REWRITE ${sessionId}/${threadId}: ${detail} — use shrinkThreadHistory`,
    )
    this.name = "RefusedHistoryRewriteError"
    this.grewBeyondBuffer = grewBeyondBuffer
  }
}

// P2.7 Policy A: shrink dilarang selama ada RUNNING (tanpa rewind/clamp/rebase).
export class RefusedShrinkLiveRunError extends Error {
  readonly code = "REFUSED_SHRINK_LIVE_RUN"
  constructor(sessionId: string) {
    super(
      `[persist] REFUSED_SHRINK_LIVE_RUN ${sessionId}: shrink requires no live RUNNING run (terminal-mark first)`,
    )
    this.name = "RefusedShrinkLiveRunError"
  }
}

export interface ProjectionRow {
  session_id: string
  thread_id: string
  projection_id: string
  base_seq: number
  summary_text: string
  included_ranges: string
  built_at: number
  anchor_event_id: string | null
}

export type ProjectionState = "CURRENT" | "STALE" | "INCOMPLETE" | "CORRUPT" | "UNKNOWN"

// P3.4 N1: detail STABLE untuk sub-kasus rule-8 (head maju, jangkar utuh) pada
// getProjectionStatus. Diekspor agar pembaca (readConsumableSummaryProjection)
// dapat membedakan STALE-rule-8 (coverage-valid, consumable) dari STALE-rule-7
// (jangkar patah, TIDAK consumable) TANPA menduplikasi cek jangkar.
export const PROJECTION_STALE_HEAD_ADVANCED_DETAIL = "head advanced beyond coverage"

export interface ProjectionStatus {
  state: ProjectionState
  detail: string
}

const PROJECTION_COLUMNS =
  "session_id, thread_id, projection_id, base_seq, summary_text, included_ranges, built_at, anchor_event_id"

function rowToProjection(row: ProjectionRow): ProjectionRow {
  return { ...row }
}

function validateProjectionId(projectionId: string): void {
  if (!(PROJECTION_IDS as readonly string[]).includes(projectionId)) {
    throw new ProjectionValidationError(
      `unknown projection_id "${projectionId}" (allowed: ${PROJECTION_IDS.join(", ")})`,
    )
  }
}

// Validasi ketat bentuk kanonik P2.7: [] atau [[0,N]]. Bukan normalisasi —
// pembaca tak pernah memperbaiki data tersimpan (temuan korupsi = CORRUPT).
function parseIncludedRangesStrict(raw: string): { ok: true; end: number } | { ok: false } {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { ok: false }
  }
  if (!Array.isArray(parsed)) return { ok: false }
  if (parsed.length === 0) return { ok: true, end: 0 }
  if (parsed.length !== 1) return { ok: false }
  const only = parsed[0]
  if (!Array.isArray(only) || only.length !== 2) return { ok: false }
  const [start, end] = only as unknown[]
  if (!Number.isInteger(start) || !Number.isInteger(end)) return { ok: false }
  if ((start as number) !== 0 || (end as number) <= 0) return { ok: false }
  return { ok: true, end: end as number }
}

function canonicalRangesFor(baseSeq: number): string {
  return baseSeq === 0 ? "[]" : JSON.stringify([[0, baseSeq]])
}

function threadHeadInTxn(db: Database, sessionId: string, threadId: string): number {
  const row = db
    .prepare("SELECT MAX(seq) AS m FROM messages WHERE session_id = ? AND thread_id = ?")
    .get(sessionId, threadId) as { m: number | null } | null
  return row?.m ?? -1
}

// Kepala thread (baca-saja, tanpa txn tulis). Dipakai composition root untuk
// mendeteksi shrink sebelum memilih jalur persist.
export function getThreadHead(sessionId: string, threadId: string, cwd?: string): number {
  const db = open(cwd)
  try {
    return threadHeadInTxn(db, sessionId, threadId)
  } finally {
    db.close()
  }
}

// Baca proyeksi mentah (tanpa penilaian). NULL = "tak ada proyeksi" (bukan
// histori kosong — fallback ke messages milik pemanggil, di luar otoritas ini).
export function getProjection(
  sessionId: string,
  threadId: string,
  projectionId: string,
  cwd?: string,
): ProjectionRow | null {
  validateProjectionId(projectionId)
  const db = open(cwd)
  try {
    const row = db
      .prepare(
        `SELECT ${PROJECTION_COLUMNS} FROM history_projections WHERE session_id = ? AND thread_id = ? AND projection_id = ?`,
      )
      .get(sessionId, threadId, projectionId) as ProjectionRow | null
    return row ? rowToProjection(row) : null
  } finally {
    db.close()
  }
}

// Mesin validitas deterministik (kontrak §8). Murni baca; tak pernah rebuild,
// tak pernah mutasi, tak pernah memakai run_id/kursor.
export function getProjectionStatus(
  sessionId: string,
  threadId: string,
  projectionId: string,
  cwd?: string,
): ProjectionStatus {
  validateProjectionId(projectionId)
  const db = open(cwd)
  try {
    const thread = db
      .prepare("SELECT 1 AS ok FROM threads WHERE session_id = ? AND thread_id = ?")
      .get(sessionId, threadId) as { ok: number } | null
    // 1. Thread hilang (baris yatim) → tak dapat dibuktikan → UNKNOWN.
    if (!thread) return { state: "UNKNOWN", detail: "thread row missing" }
    const row = db
      .prepare(
        `SELECT ${PROJECTION_COLUMNS} FROM history_projections WHERE session_id = ? AND thread_id = ? AND projection_id = ?`,
      )
      .get(sessionId, threadId, projectionId) as ProjectionRow | null
    // Baris absen = "tak ada proyeksi" (bukan klaim apa pun).
    if (!row) return { state: "UNKNOWN", detail: "no projection row" }
    const head = threadHeadInTxn(db, sessionId, threadId)
    // 2. Bentuk tak-kanonik → CORRUPT (pembaca tak memperbaiki data).
    const parsed = parseIncludedRangesStrict(row.included_ranges)
    if (!parsed.ok) return { state: "CORRUPT", detail: "included_ranges not canonical" }
    // 3. base_seq wajib sama dengan ujung cakupan.
    if (!Number.isInteger(row.base_seq) || row.base_seq < 0 || row.base_seq !== parsed.end) {
      return { state: "CORRUPT", detail: "base_seq != coverage end" }
    }
    // 4. Cakupan kosong + ringkasan isi → INCOMPLETE.
    if (parsed.end === 0) {
      return row.summary_text === ""
        ? { state: "CURRENT", detail: "empty coverage, empty summary" }
        : { state: "INCOMPLETE", detail: "empty coverage with summary content" }
    }
    // 5. Klaim di luar kemungkinan → CORRUPT (jalur shrink menghapus proyeksi
    // yang terdampak secara atomik, jadi yang selamat namun mustahil = rusak).
    if (row.base_seq > head + 1) {
      return { state: "CORRUPT", detail: "base_seq beyond head+1" }
    }
    // 6. Jangkar hilang padahal cakupan isi → CORRUPT (invariant penulis).
    if (row.anchor_event_id === null) {
      return { state: "CORRUPT", detail: "missing anchor_event_id" }
    }
    // 7. Baris batas hilang/berubah identitas → STALE (sumber bergerak).
    const anchor = db
      .prepare("SELECT event_id FROM messages WHERE session_id = ? AND thread_id = ? AND seq = ?")
      .get(sessionId, threadId, row.base_seq - 1) as { event_id: string | null } | null
    if (!anchor || anchor.event_id !== row.anchor_event_id) {
      return { state: "STALE", detail: "boundary event changed or gone" }
    }
    // 8. Kepala melampaui cakupan → STALE (ada baris baru tak-tercakup).
    if (head >= row.base_seq) return { state: "STALE", detail: "head advanced beyond coverage" }
    // 9. head == base_seq-1 + jangkar cocok → CURRENT.
    return { state: "CURRENT", detail: "coverage matches head, anchor holds" }
  } finally {
    db.close()
  }
}

// ── Provenance ringkasan (tahan restart) ────────────────────────────────────
// Ditulis oleh PRODUSEN proyeksi (batas tepercaya), dibaca selector saat
// proyeksi tak bisa dipakai. Tanpa ini ringkasan yang tersimpan sebagai baris
// `messages` role user akan terbaca sebagai permintaan user setelah restart,
// lalu ikut diringkas lagi — akar nesting "Previous context:" yang berulang.
// Sengaja TIDAK diturunkan dari teks pesan: provenance tak boleh ditebak.

export function saveHistorySummary(
  sessionId: string,
  threadId: string,
  summaryText: string,
  coveredSeq: number,
  cwd?: string,
  /** Teks baris kanonik ke-0 yang dipersist, bila pemanggil tahu PERSIS.
   * Dipakai saat resume untuk pencocokan persis — tanpa ini provenance harus
   * ditebak dari isi pesan, dan itu dilarang di lapisan ini. */
  canonicalFirstText?: string,
): void {
  if (!summaryText) return
  const db = open(cwd)
  try {
    db.prepare(
      "INSERT INTO history_summaries (session_id, thread_id, covered_seq, summary_text, built_at, canonical_first_text) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(session_id, thread_id) DO UPDATE SET covered_seq = excluded.covered_seq, summary_text = excluded.summary_text, built_at = excluded.built_at, canonical_first_text = COALESCE(excluded.canonical_first_text, history_summaries.canonical_first_text)",
    ).run(
      sessionId,
      threadId,
      Math.max(0, Math.floor(coveredSeq)),
      summaryText,
      Date.now(),
      canonicalFirstText ?? null,
    )
  } finally {
    db.close()
  }
}

export function getHistorySummary(
  sessionId: string,
  threadId: string,
  cwd?: string,
): { summaryText: string; coveredSeq: number; canonicalFirstText: string | null } | null {
  const db = open(cwd)
  try {
    const row = db
      .prepare(
        "SELECT summary_text, covered_seq, canonical_first_text FROM history_summaries WHERE session_id = ? AND thread_id = ?",
      )
      .get(sessionId, threadId) as {
      summary_text: string
      covered_seq: number
      canonical_first_text: string | null
    } | null
    if (!row?.summary_text) return null
    return {
      summaryText: row.summary_text,
      coveredSeq: row.covered_seq,
      canonicalFirstText: row.canonical_first_text,
    }
  } catch {
    // DB lama tanpa tabel = tak ada provenance. Gagal-baca tidak boleh
    // menggagalkan perakitan konteks (fallback kanonik tetap berfungsi).
    return null
  } finally {
    db.close()
  }
}

// Inti build DALAM txn pemanggil: validasi → hapus-baris-lama → sisipkan.
// Dipakai buildProjection (mandiri) dan rebuildProjection (nama eksplisit).
// summaryText dari PEMANGGIL (seam kompaksi yang ada) — lapisan ini tak pernah
// membangkitkan teks (tanpa LLM, tanpa vendor, tanpa run/cursor).
function buildProjectionInTxn(
  db: Database,
  sessionId: string,
  threadId: string,
  projectionId: string,
  summaryText: string,
  baseSeq: number | undefined,
): ProjectionRow {
  validateProjectionId(projectionId)
  if (!sessionRowExistsInTxn(db, sessionId)) throw new Error(`session not found: ${sessionId}`)
  const thread = db
    .prepare("SELECT 1 AS ok FROM threads WHERE session_id = ? AND thread_id = ?")
    .get(sessionId, threadId) as { ok: number } | null
  if (!thread) throw new Error(`thread not found: ${sessionId}/${threadId}`)
  const head = threadHeadInTxn(db, sessionId, threadId)
  const b = baseSeq ?? head + 1
  if (!Number.isInteger(b) || b < 0 || b > head + 1) {
    throw new ProjectionValidationError(`base_seq ${String(b)} out of [0, head+1=${head + 1}]`)
  }
  if (typeof summaryText !== "string")
    throw new ProjectionValidationError("summary_text not a string")
  if (summaryText.length > MAX_PROJECTION_SUMMARY_CHARS) {
    throw new ProjectionValidationError("summary_text exceeds size cap")
  }
  // Emisi kanonik: cakupan kosong ⟺ ringkasan kosong (fail-closed di penulis;
  // baris INCOMPLETE hanya bisa datang dari tulisan tangan, dibaca jujur).
  if ((b === 0) !== (summaryText === "")) {
    throw new ProjectionValidationError("empty coverage requires empty summary and vice versa")
  }
  // Jangkar identitas batas + bukti tak ada event_id NULL dalam cakupan
  // (fail-closed: taksir tak boleh menutupi lubang identitas).
  let anchor: string | null = null
  if (b > 0) {
    const row = db
      .prepare("SELECT event_id FROM messages WHERE session_id = ? AND thread_id = ? AND seq = ?")
      .get(sessionId, threadId, b - 1) as { event_id: string | null } | null
    if (!row || row.event_id === null) {
      throw new ProjectionValidationError("boundary event missing event_id")
    }
    anchor = row.event_id
    const holes = db
      .prepare(
        "SELECT COUNT(*) AS n FROM messages WHERE session_id = ? AND thread_id = ? AND seq < ? AND event_id IS NULL",
      )
      .get(sessionId, threadId, b) as { n: number }
    if (holes.n > 0) throw new ProjectionValidationError("covered range has NULL event_id rows")
  }
  const now = Date.now()
  const ranges = canonicalRangesFor(b)
  db.prepare(
    "DELETE FROM history_projections WHERE session_id = ? AND thread_id = ? AND projection_id = ?",
  ).run(sessionId, threadId, projectionId)
  db.prepare(
    "INSERT INTO history_projections (session_id, thread_id, projection_id, base_seq, summary_text, included_ranges, built_at, anchor_event_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(sessionId, threadId, projectionId, b, summaryText, ranges, now, anchor)
  return {
    session_id: sessionId,
    thread_id: threadId,
    projection_id: projectionId,
    base_seq: b,
    summary_text: summaryText,
    included_ranges: ranges,
    built_at: now,
    anchor_event_id: anchor,
  }
}

// Jalur build kanonik: baca histori komit → validasi → ganti baris, SATU txn
// berpagar. Tak menyentuh messages (baca-saja atas sumber).
export function buildProjection(
  sessionId: string,
  threadId: string,
  summaryText: string,
  cwd?: string,
  opts?: { expectedEpoch?: number; baseSeq?: number; projectionId?: string },
): ProjectionRow {
  if (opts?.expectedEpoch === undefined) {
    throw new ProjectionValidationError("expectedEpoch is required for projection mutation")
  }
  return withSessionRetryTxn(cwd, "buildProjection", (db) => {
    assertWriterEpochInTxn(db, sessionId, opts.expectedEpoch as number)
    return buildProjectionInTxn(
      db,
      sessionId,
      threadId,
      opts?.projectionId ?? SUMMARY_PROJECTION_ID,
      summaryText,
      opts?.baseSeq,
    )
  })
}

// Rebuild eksplisit = build ulang dari messages kanonik (semantik identik,
// nama eksplisit untuk niat). Idempoten: sumber sama → baris ekuivalen semantik
// (built_at boleh beda — stempel waktu, bukan klaim cakupan). Pagar sendiri
// (bukan delegasi) agar setiap mutator publik visibel berpagar di guard statis.
export function rebuildProjection(
  sessionId: string,
  threadId: string,
  summaryText: string,
  cwd?: string,
  opts?: { expectedEpoch?: number; baseSeq?: number; projectionId?: string },
): ProjectionRow {
  if (opts?.expectedEpoch === undefined) {
    throw new ProjectionValidationError("expectedEpoch is required for projection mutation")
  }
  return withSessionRetryTxn(cwd, "rebuildProjection", (db) => {
    assertWriterEpochInTxn(db, sessionId, opts.expectedEpoch as number)
    return buildProjectionInTxn(
      db,
      sessionId,
      threadId,
      opts?.projectionId ?? SUMMARY_PROJECTION_ID,
      summaryText,
      opts?.baseSeq,
    )
  })
}

// Jalur shrink EKSPLISIT pengganti cabang DELETE+rewrite implisit saveSession.
// Urutan kontrak: pagar → tolak run live → ukur head (transien, tak disimpan)
// → hapus proyeksi thread → ganti histori → tandai baris ringkasan → commit.
// Baris adopsi identik mempertahankan identitas+atribusi; slot baru mendapat
// event_id fresh, run_id NULL, migrated_compacted=1 (provenance, bukan klaim
// rekonstruksi). turns tak tersentuh (catatan turn ≠ posisi seq).
export function shrinkThreadHistory(
  sessionId: string,
  threadId: string,
  newMessages: readonly unknown[],
  cwd?: string,
  opts?: { expectedEpoch?: number },
): { oldHead: number; newHead: number } {
  if (opts?.expectedEpoch === undefined) {
    throw new ProjectionValidationError("expectedEpoch is required for history shrink")
  }
  const now = Date.now()
  const __t = perfEnabled() ? performance.now() : 0
  try {
    return withSessionRetryTxn(cwd, "shrinkThreadHistory", (db) => {
      assertWriterEpochInTxn(db, sessionId, opts.expectedEpoch as number)
      if (!sessionRowExistsInTxn(db, sessionId)) throw new Error(`session not found: ${sessionId}`)
      // Pastikan thread default ada sebelum menulis riwayat.
      ensureDefaultThreadInTxn(db, sessionId, now)
      const thread = db
        .prepare("SELECT status FROM threads WHERE session_id = ? AND thread_id = ?")
        .get(sessionId, threadId) as { status: string } | null
      if (!thread) throw new Error(`thread not found: ${sessionId}/${threadId}`)
      if (thread.status === "archived") throw new ThreadArchivedError(sessionId, threadId)
      // Policy A: tanpa rewind/clamp/rebase diam-diam — shrink di bawah run
      // live DITOLAK eksplisit (terminal-mark dulu di composition root).
      const live = db
        .prepare("SELECT 1 AS ok FROM runs WHERE session_id = ? AND status = 'RUNNING'")
        .get(sessionId) as { ok: number } | null
      if (live) throw new RefusedShrinkLiveRunError(sessionId)
      // Kepala pra-shrink: pengukuran transien (cakup penghapusan), tak pernah
      // disimpan sebagai provenance (kontrak: tak ada konsumen old/new head).
      const oldHead = threadHeadInTxn(db, sessionId, threadId)
      const stored = db
        .prepare(
          "SELECT seq, role, content, toolCalls, toolCallId, name, reasoning, is_error, ts, event_id, run_id, migrated, migrated_compacted, projection_note FROM messages WHERE session_id = ? AND thread_id = ? ORDER BY seq",
        )
        .all(sessionId, threadId) as {
        seq: number
        role: string
        content: string
        toolCalls: string
        toolCallId: string | null
        name: string | null
        reasoning: string | null
        is_error: number | null
        ts: number | null
        event_id: string | null
        run_id: string | null
        migrated: number
        migrated_compacted: number
        projection_note: string | null
      }[]
      const ins = db.prepare(
        "INSERT INTO messages (session_id, thread_id, seq, role, content, toolCalls, toolCallId, name, reasoning, is_error, ts, event_id, run_id, migrated, migrated_compacted, projection_note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      db.prepare("DELETE FROM blob_refs WHERE session_id = ? AND thread_id = ?").run(
        sessionId,
        threadId,
      )
      db.prepare("DELETE FROM messages WHERE session_id = ? AND thread_id = ?").run(
        sessionId,
        threadId,
      )
      for (let i = 0; i < newMessages.length; i++) {
        const m = newMessages[i] as StoredMsg
        const w = normalizeMessageTupleForDedup(m)
        const got = stored[i]
        const same =
          got !== undefined &&
          got.seq === i &&
          got.role === w[0] &&
          got.content === w[1] &&
          got.toolCalls === w[2] &&
          (got.toolCallId ?? null) === w[3] &&
          (got.name ?? null) === w[4] &&
          (got.reasoning ?? null) === w[5] &&
          (got.is_error ?? 0) === w[6]
        if (same) {
          // Adopsi: identitas + atribusi + flag warisan dipertahankan utuh.
          ins.run(
            sessionId,
            threadId,
            i,
            w[0],
            w[1],
            w[2],
            w[3],
            w[4],
            w[5],
            w[6],
            got.ts,
            got.event_id ?? allocateHistoryEventId(),
            got.run_id,
            got.migrated,
            got.migrated_compacted,
            got.projection_note,
          )
          recordBlobRefs(db, sessionId, threadId, i, w[1], now)
        } else {
          // Slot baru/berubah: identitas fresh, tanpa atribusi run (proyeksi
          // dan validitas tak boleh membaca klaim palsu), provenance shrink.
          ins.run(
            sessionId,
            threadId,
            i,
            w[0],
            w[1],
            w[2],
            w[3],
            w[4],
            w[5],
            w[6],
            now,
            allocateHistoryEventId(),
            null,
            0,
            1,
            null,
          )
          recordBlobRefs(db, sessionId, threadId, i, w[1], now)
        }
      }
      // Shrink menomori ulang seq: proyeksi thread mana pun tak lagi valid —
      // hapus SEMUA dalam txn yang sama (tak ada proyeksi basi yang selamat).
      db.prepare("DELETE FROM history_projections WHERE session_id = ? AND thread_id = ?").run(
        sessionId,
        threadId,
      )
      const newHead = recomputeThreadHeadInTxn(db, sessionId, threadId)
      return { oldHead, newHead }
    })
  } finally {
    perfCount(
      "persist.shrinkThreadHistory",
      perfEnabled() ? performance.now() - __t : 0,
      newMessages.length,
    )
  }
}

/**
 * Catat baris `turns` setelah `shrinkThreadHistory` (jalur kompaksi menulis
 * ulang histori di luar `saveSession`, sehingga token turn itu tidak hilang).
 */
export function recordTurnUsage(
  sessionId: string,
  usage: unknown,
  cwd?: string,
  opts?: { expectedEpoch?: number; turnOrdinal?: number },
): void {
  if (!usage) return
  const db = open(cwd)
  const now = Date.now()
  try {
    withBusyRetrySync(() =>
      withSessionTxn(
        db,
        () => {
          if (opts?.expectedEpoch !== undefined) {
            assertWriterEpochInTxn(db, sessionId, opts.expectedEpoch)
          }
          if (!sessionRowExistsInTxn(db, sessionId)) return
          const nextIdx = nextTurnIdxInTxn(db, sessionId, opts?.turnOrdinal)
          db.prepare("INSERT INTO turns (session_id, turn_idx, usage, ts) VALUES (?, ?, ?, ?)").run(
            sessionId,
            nextIdx,
            JSON.stringify(usage),
            now,
          )
        },
        true,
      ),
    )
  } finally {
    db.close()
  }
}

/**
 * Operasi penghapusan sesi kanonik; `deleteSession` dan `purgeExpired` memanggilnya.
 *
 * Urutan WAJIB:
 *   1  bump incarnation sesi → invalidasi semua eksekusi in-flight lintas-proses
 *   2  hapus baris TaskStore (tasks.db)
 *   3  hapus baris sisi-sesi (sessions.db)
 *
 * Langkah 1 lebih dulu menutup celah lintas-proses: eksekusi yang masih berjalan
 * mendapati incarnation berpindah, completion-nya DITOLAK — tak bisa menandai sesi
 * terhapus maupun rekreasi id yang sama (task id tak terbedakan).
 * Task sebelum sesi karena residu gagal tak simetris: gagal hapus task menyisakan
 * sesi terlihat & bisa retry; gagal hapus sesi lebih dulu menyisakan task
 * EXECUTABLE tanpa sesi (residu berbahaya).
 *
 * TIDAK ATOMIK (dua DB terpisah, tanpa transaksi lintas-domain). Syaratnya bukan
 * atomicitas bayangan, melainkan setiap state parsial aman, terlihat, retryable:
 *   gagal di 1 → sesi utuh.
 *   gagal di 2 → incarnation berpindah (eksekusi invalid), task & sesi tersisa;
 *                retryable, tak ada stale claim.
 *   gagal di 3 → task hilang (tak ada yang executable), sesi tersisa; retryable.
 * IDEMPOTEN: mengulang langkah aman dan incarnation naik lagi → hanya invalidasi
 * lebih banyak eksekusi basi.
 */
async function deleteSessionCompletely(id: string, cwd?: string): Promise<void> {
  const { TaskStore } = await import("../task/store.ts")
  const tasks = new TaskStore(cwd)

  // 1. Invalidate in-flight executions BEFORE removing anything they could write.
  tasks.bumpSessionIncarnation(id)
  // [PHASE 6U] Beri tahu eksekusi lokal hidup untuk BERHENTI sebelum barisnya hilang.
  // Bump incarnation di atas = penghalang AUTHORITATIVE (durable, lintas-proses,
  // tak ada yang bisa menulis setelahnya). Notifikasi ini murni OPTIMISASI:
  // menghentikan turn otonom sekarang, bukan menunggu selesai melawan sesi hilang.
  // Urutan sengaja: invalidasi durable dulu, lalu sinyal, lalu hapus. Subscriber
  // yang tetap menulis ditolak oleh bump apa pun isi notifikasi ini.
  const { notifySessionInvalidated } = await import("../task/session-ownership.ts")
  notifySessionInvalidated(id)

  // 2. TaskStore rows, NOT best-effort, and still first among the deletions.
  try {
    tasks.deleteSessionTasks(id)
  } catch (e) {
    throw new Error(
      `deleteSession: task store cleanup failed for ${id}; session state left intact so the delete can be retried: ${(e as Error).message}`,
    )
  }
  // 3. Session-side rows.
  const db = open(cwd)
  const runTxn = () => {
    db.prepare("DELETE FROM messages WHERE session_id = ?").run(id)
    db.prepare("DELETE FROM turns WHERE session_id = ?").run(id)
    db.prepare("DELETE FROM turn_ledger WHERE session_id = ?").run(id)
    db.prepare("DELETE FROM presentation_events WHERE session_id = ?").run(id)
    db.prepare("DELETE FROM sessions WHERE id = ?").run(id)
    // P2.9: anak Sub-Agent milik sesi yang dihapus ikut dibersihkan (garis
    // durable yang sama). Cascade eksplisit per-sesi (tanpa FK, sesuai
    // konvensi repo) — child TIDAK boleh jadi yatim yang masih RUNNING.
    const kids = db.prepare("SELECT id FROM sessions WHERE parent_session_id = ?").all(id) as {
      id: string
    }[]
    for (const kid of kids) {
      // v7.31: provenance ringkasan ikut dihapus — session id yang dibuat ulang
      // tak boleh mewarisi canonical_first_text lama (ringkasan → pesan user).
      db.prepare("DELETE FROM history_summaries WHERE session_id = ?").run(kid.id)
      db.prepare("DELETE FROM history_projections WHERE session_id = ?").run(kid.id)
      db.prepare("DELETE FROM runs WHERE session_id = ?").run(kid.id)
      db.prepare("DELETE FROM threads WHERE session_id = ?").run(kid.id)
      db.prepare("DELETE FROM messages WHERE session_id = ?").run(kid.id)
      db.prepare("DELETE FROM turns WHERE session_id = ?").run(kid.id)
      db.prepare("DELETE FROM turn_ledger WHERE session_id = ?").run(kid.id)
      db.prepare("DELETE FROM presentation_events WHERE session_id = ?").run(kid.id)
      db.prepare("DELETE FROM blob_refs WHERE session_id = ?").run(kid.id)
      db.prepare("DELETE FROM sessions WHERE id = ?").run(kid.id)
    }
    // P2.2: peta alias + rekaman takeover ikut terhapus (satu txn sama).
    // Alias yatim ke sesi mati akan menggantung (resolve menolak via cek
    // baris, tapi akumulasi membingungkan audit); takeover yatim mengaburkan
    // generasi. Recreate id yang sama mulai bersih di SEMUA sumbu — selaras
    // dengan bump inkarnasi TaskStore (langkah 1 di atas).
    db.prepare("DELETE FROM session_aliases WHERE canonical = ?").run(id)
    db.prepare("DELETE FROM session_takeovers WHERE session_id = ?").run(id)
    // P2.4: baris Thread sesi ini (strict: handle selalu via open()).
    db.prepare("DELETE FROM threads WHERE session_id = ?").run(id)
    // P2.6: Run sesi ini ikut mati — recreate id yang sama tak boleh
    // mewarisi residu RUNNING/UNKNOWN dari incarnasi sebelumnya.
    db.prepare("DELETE FROM runs WHERE session_id = ?").run(id)
    // v7.31: hapus provenance ringkasan bersama proyeksinya (lihat atas).
    db.prepare("DELETE FROM history_summaries WHERE session_id = ?").run(id)
    db.prepare("DELETE FROM history_projections WHERE session_id = ?").run(id)
    // [Audit 2026-12-02] Ref blob ikut mati; file/meta dibersihkan sweep.
    db.prepare("DELETE FROM blob_refs WHERE session_id = ?").run(id)
  }
  try {
    await withBusyRetry(() => withSessionTxn(db, runTxn, true))
  } finally {
    db.close()
  }
}

export async function deleteSession(id: string, cwd?: string) {
  // [PHASE 6K] TaskStore rows FIRST, and NOT best-effort.
  //
  // Fase 6J: fungsi ini dulu hanya menghapus state sisi-sesi, tak menyentuh
  // tasks.db — sesi dihapus lalu dibuat ulang dengan id sama menghidupkan lagi
  // baris task beserta lineage-nya, dan Scheduler men-dispatch kerja terhapus.
  //
  // URUTAN (dua DB, TIDAK atomik): task dihapus LEBIH DULU. Residu tak simetris:
  //   gagal hapus task → sesi masih ada, terlihat incomplete & retryable. BENIGN.
  //   gagal hapus sesi → sesi tanpa task; retry no-op untuk task lalu selesai. KONVERGEN.
  // Urutan terbalik menghasilkan residu berbahaya (task hidup tanpa sesi) pada
  // kegagalan pertama.
  //
  // TIDAK ditelan: gagal hapus task → sesi sengaja dibiarkan utuh dan error
  // dipropagasi, karena melanjutkan menciptakan orphan executable.
  // Operasi kanonik memiliki bump incarnation + cleanup TaskStore + hapus baris
  // sesi, sehingga urutan/semantika gagal tak bisa menyimpang.
  await deleteSessionCompletely(id, cwd)
  // [Audit 2026-12-02 / R10b] Buang sidecar yang tidak lagi direferensikan.
  try {
    await sweepSessionBlobs(cwd)
  } catch {}
  // Lifecycle: jurnal ikut hapus sesi (best-effort; tak boleh gagalkan hapus).
  try {
    const { deleteJournalFile } = await import("./journal.ts")
    deleteJournalFile(id, cwd)
  } catch {}
  // P0-3 #10: manifes checkpoint ikut hapus sesi — sesi yang dihapus lalu
  // dibuat ulang dengan id sama tak boleh mewarisi pointer basi. Best-effort.
  try {
    const { sanitizeSessionId } = await import("./checkpoint.ts")
    const { rm } = await import("node:fs/promises")
    const { resolve: resolvePath, join: joinPath } = await import("node:path")
    const { assertDeletableTarget } = await import("../lib/safe-open.ts")
    const base = resolvePath(cwd ?? process.cwd())
    const cpDir = joinPath(base, ".minicode", "checkpoints", sanitizeSessionId(id))
    // Gerbang fail-closed (Fase 0A): hapus hanya terbukti anak dari `base`.
    // Jalur ini best-effort, jadi kegagalan gerbang = LEWATI, bukan lempar keluar.
    const safeCp = await assertDeletableTarget(
      cpDir,
      { root: base, tempScoped: false },
      { recursive: true },
    ).catch(() => null)
    if (safeCp) await rm(safeCp, { recursive: true, force: true }).catch(() => {})
  } catch {}
  // Audit #10 §17: ref shadow-git (`refs/minicode/<sesi>/*`) menunjuk tree
  // berisi ISI file saat snapshot — tanpa prune, konten sesi yang dihapus
  // tetap reachable via `git cat-file`. pruneSessionRefs sudah ada & teruji,
  // tetapi tak pernah dipanggil dari sini (jalur cleanup mati). Best-effort.
  try {
    const { pruneSessionRefs } = await import("./shadow-git.ts")
    await pruneSessionRefs(cwd ?? process.cwd(), id).catch(() => {})
  } catch {}
  // Audit #10 §17: traces.jsonl/step-traces.jsonl adalah berkas bersama
  // per-workspace — baris sesi yang dihapus bertahan sebagai residual
  // (prompt/args/error mentah masih terbaca pasca-delete). Purge baris milik
  // sesi ini saja; sesi lain tak tersentuh. Best-effort.
  try {
    const { purgeSessionTraces } = await import("../telemetry/trace.ts")
    await purgeSessionTraces(id, cwd).catch(() => {})
  } catch {}
  // Audit #13 chain 28: daftar todo + snapshot rencana adalah state milik
  // sesi — tanpa purge, isi rencana (bisa memuat secret/path kerja) bertahan
  // sebagai residual reachable pasca-delete. Best-effort.
  try {
    const { deleteTodoFiles } = await import("../tools/todo.ts")
    await deleteTodoFiles(id, cwd ?? process.cwd()).catch(() => {})
  } catch {}
}

// P13 P1 — branch: fork sesi (history + turns) ke id baru tanpa menyentuh
// sumber. Butuh untuk "coba dua arah dari titik yang sama" — tanpa ini user
// harus mengulang seluruh percakapan untuk eksplorasi alternatif.
// P2.4: salinan membawa thread_id/event_id/run_id/migrated (identitas
// thread src, cakupan komposit dst). Baris default Thread dst dipastikan ada
// (garis otoritas baru, epoch 0). Fenced bila expectedEpoch disediakan.
export async function branchSession(
  srcId: string,
  dstId: string,
  cwd?: string,
  opts?: {
    expectedEpoch?: number
    /** Prefix messages: hanya baris dengan seq < sebelumSeq yang disalin. */
    beforeSeq?: number
    /** Prefix turn: hanya turns/presentation_events dengan turn < id ini. */
    beforeTurnId?: number
    /** Prefix event presisi: hanya event_seq < nilai ini (mengalahkan beforeTurnId). */
    beforeEventSeq?: number
    /** Prefix turns berbasis waktu simpan (lebih tahan turnId duplikat). */
    beforeTurnTs?: number
    beforeMessages?: readonly unknown[]
    beforeOrdinal?: number
  },
): Promise<number> {
  if (!dstId || !/^[\w.-]{1,64}$/.test(dstId)) throw new Error("invalid branch session id")
  const db = open(cwd)
  const now = Date.now()
  let copied = 0
  const runTxn = () => {
    if (opts?.expectedEpoch !== undefined) assertWriterEpochInTxn(db, dstId, opts.expectedEpoch)
    const src = db
      .prepare(
        "SELECT cwd, system, work_mode, model, permission_mode, title, title_source FROM sessions WHERE id = ?",
      )
      .get(srcId) as {
      cwd: string
      system: string
      work_mode: string | null
      model: string | null
      permission_mode: string | null
      title: string | null
      title_source: string | null
    } | null
    if (!src) throw new Error(`session not found: ${srcId}`)
    if (db.prepare("SELECT id FROM sessions WHERE id = ?").get(dstId))
      throw new Error(`branch destination already exists: ${dstId}`)
    db.prepare(
      "INSERT INTO sessions (id, created_at, updated_at, cwd, system, work_mode, model, permission_mode, title, title_source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(
      dstId,
      now,
      now,
      src.cwd,
      src.system,
      src.work_mode,
      src.model,
      src.permission_mode,
      src.title ?? null,
      src.title_source ?? null,
    )
    // P2.2: cabang = garis otoritas BARU. Epoch sumber tak diwarisi (0):
    // penulis cabang mulai dari generasi awal domainnya sendiri.
    db.prepare("UPDATE sessions SET writer_epoch = 0, updated_at = ? WHERE id = ?").run(now, dstId)
    // P2.4: baris default Thread dst (komposit dst/th_default) + pointer.
    db.prepare(
      "INSERT OR IGNORE INTO threads (session_id, thread_id, parent_thread_id, fork_event_seq, head_seq, status, read_only, created_at) VALUES (?, ?, NULL, NULL, -1, 'active', 0, ?)",
    ).run(dstId, DEFAULT_THREAD_ID, now)
    db.prepare("UPDATE sessions SET default_thread_id = ? WHERE id = ?").run(
      DEFAULT_THREAD_ID,
      dstId,
    )
    const rows = (
      opts?.beforeSeq === undefined
        ? db
            .prepare(
              "SELECT seq, role, content, toolCalls, toolCallId, name, reasoning, is_error, ts, thread_id, event_id, run_id, migrated, migrated_compacted, projection_note FROM messages WHERE session_id = ? ORDER BY seq",
            )
            .all(srcId)
        : db
            .prepare(
              "SELECT seq, role, content, toolCalls, toolCallId, name, reasoning, is_error, ts, thread_id, event_id, run_id, migrated, migrated_compacted, projection_note FROM messages WHERE session_id = ? AND seq < ? ORDER BY seq",
            )
            .all(srcId, opts.beforeSeq)
    ) as {
      seq: number
      role: string
      content: string
      toolCalls: string
      toolCallId: string | null
      name: string | null
      reasoning: string | null
      is_error: number | null
      ts: number
      thread_id: string | null
      event_id: string | null
      run_id: string | null
      migrated: number
      migrated_compacted: number
      projection_note: string | null
    }[]
    const ins = db.prepare(
      "INSERT INTO messages (session_id, thread_id, seq, role, content, toolCalls, toolCallId, name, reasoning, is_error, ts, event_id, run_id, migrated, migrated_compacted, projection_note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    const branchRows =
      opts?.beforeMessages === undefined
        ? rows
        : opts.beforeMessages.map((message, seq) => {
            const tuple = normalizeMessageTupleForDedup(message as StoredMsg)
            return {
              seq,
              role: tuple[0],
              content: tuple[1],
              toolCalls: tuple[2],
              toolCallId: tuple[3],
              name: tuple[4],
              reasoning: tuple[5],
              is_error: tuple[6],
              ts: now,
              thread_id: DEFAULT_THREAD_ID,
              event_id: allocateHistoryEventId(),
              run_id: null,
              migrated: 0,
              migrated_compacted: 0,
              projection_note: null,
            }
          })
    for (const r of branchRows) {
      ins.run(
        dstId,
        r.thread_id ?? DEFAULT_THREAD_ID,
        r.seq,
        r.role,
        r.content,
        r.toolCalls,
        r.toolCallId,
        r.name,
        r.reasoning,
        r.is_error,
        r.ts,
        r.event_id,
        // P2.6: run_id TIDAK diwarisi. Baris run milik sesi sumber; menyalin
        // id-nya di dst = Lien Run Palsu (menunjuk run yang tak ada di dst).
        // EventId tetap dipertahankan (id event global, bukan milik run).
        null,
        r.migrated,
        r.migrated_compacted,
        r.projection_note,
      )
      recordBlobRefs(db, dstId, r.thread_id ?? DEFAULT_THREAD_ID, r.seq, r.content, now)
    }
    copied = branchRows.length
    if (opts?.beforeOrdinal !== undefined) {
      db.prepare(
        "INSERT INTO turn_ledger SELECT ?, ordinal, run_id, prompt, status, before_seq, before_event_seq, before_messages, checkpoint_id, started_at, ended_at, kind, continued_from FROM turn_ledger WHERE session_id = ? AND ordinal < ?",
      ).run(dstId, srcId, opts.beforeOrdinal)
    }
    // P2.4: baris Thread ikut disalin (identitas komposit membuat lineage
    // menunjuk dalam-dst secara otomatis; read_only warisan tetap; tanpa
    // traversal/merge — data saja). Head dihitung ulang per thread.
    db.prepare(
      "INSERT OR IGNORE INTO threads (session_id, thread_id, parent_thread_id, fork_event_seq, head_seq, status, read_only, created_at) SELECT ?, thread_id, parent_thread_id, fork_event_seq, head_seq, status, read_only, created_at FROM threads WHERE session_id = ?",
    ).run(dstId, srcId)
    const dstThreads = db
      .prepare("SELECT thread_id FROM threads WHERE session_id = ?")
      .all(dstId) as { thread_id: string }[]
    for (const t of dstThreads) recomputeThreadHeadInTxn(db, dstId, t.thread_id)
    const turns = (
      opts?.beforeTurnTs !== undefined
        ? db
            .prepare(
              "SELECT turn_idx, usage, ts FROM turns WHERE session_id = ? AND ts <= ? ORDER BY turn_idx",
            )
            .all(srcId, opts.beforeTurnTs)
        : opts?.beforeTurnId === undefined
          ? db
              .prepare(
                "SELECT turn_idx, usage, ts FROM turns WHERE session_id = ? ORDER BY turn_idx",
              )
              .all(srcId)
          : db
              .prepare(
                "SELECT turn_idx, usage, ts FROM turns WHERE session_id = ? AND turn_idx < ? ORDER BY turn_idx",
              )
              .all(srcId, opts.beforeTurnId)
    ) as { turn_idx: number; usage: string; ts: number }[]
    const insT = db.prepare(
      "INSERT INTO turns (session_id, turn_idx, usage, ts) VALUES (?, ?, ?, ?)",
    )
    for (const t of turns) insT.run(dstId, t.turn_idx, t.usage, t.ts)
    const events = (
      opts?.beforeEventSeq !== undefined
        ? db
            .prepare(
              "SELECT event_seq, type, turn_id, ts, payload FROM presentation_events WHERE session_id = ? AND event_seq < ? ORDER BY event_seq",
            )
            .all(srcId, opts.beforeEventSeq)
        : opts?.beforeTurnId === undefined
          ? db
              .prepare(
                "SELECT event_seq, type, turn_id, ts, payload FROM presentation_events WHERE session_id = ? ORDER BY event_seq",
              )
              .all(srcId)
          : db
              .prepare(
                "SELECT event_seq, type, turn_id, ts, payload FROM presentation_events WHERE session_id = ? AND turn_id < ? ORDER BY event_seq",
              )
              .all(srcId, opts.beforeTurnId)
    ) as {
      event_seq: number
      type: string
      turn_id: number
      ts: number
      payload: string
    }[]
    const insE = db.prepare(
      "INSERT OR IGNORE INTO presentation_events (session_id, event_seq, type, turn_id, ts, payload) VALUES (?, ?, ?, ?, ?, ?)",
    )
    for (const event of events) {
      insE.run(
        dstId,
        event.event_seq,
        event.type,
        event.turn_id,
        event.ts,
        rebasePresentationPayload(event.payload, srcId, dstId),
      )
    }
  }
  try {
    await withBusyRetry(() => withSessionTxn(db, runTxn, true))
  } finally {
    db.close()
  }
  return copied
}
