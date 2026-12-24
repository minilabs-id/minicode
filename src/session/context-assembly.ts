// Perakitan konteks = lapisan tunggal antara histori kanonik/proyeksi turunan
// dan buffer runtime. Aturan kontrak:
//
//   HANYA proyeksi CURRENT yang boleh ikut. State lain (STALE / INCOMPLETE /
//   CORRUPT / UNKNOWN / absen) -> fallback ke histori kanonik penuh.
//
// Batas modul:
//   - BACA SAJA. Nol tulis ke messages / history_projections / runs / sessions.
//   - Tanpa reads atas runs / run_id / last_persisted_seq.
//   - Tanpa kebijakan budget / pemicu kompaksi (milik vendor).
//   - Tanpa ringkasan baru atau rebuild; tanpa state durable.
//
// Bentuk ringkasan sintetis mengikuti konvensi `vendor/minicore/src/core/compact.ts`
// (`{role: "user", content: "Previous context:..."}`) tanpa field persistence-only.

import type { Message } from "#minicore/core/types.ts"
import { registerCompactionSummary } from "../policy/compaction.ts"
import {
  getProjection,
  getProjectionStatus,
  loadThreadHistoryWithSeq,
  type ProjectionState,
  SUMMARY_PROJECTION_ID,
} from "./persistence.ts"
import { buildRuntimeStateHeader, type OperationalStateSnapshot } from "./runtime-header.ts"

/** Asal isi view: proyeksi turunan, atau histori kanonik (fallback). */
export type ContextSource = "projection" | "messages"

/**
 * View konteks turunan — nilai RAM saja, bukan state persistensi.
 * Tidak diserialisasi dan tidak pernah menjadi otoritas resume.
 */
export interface ContextView {
  /** Ringkasan cakupan [0, coveredSeq); absen bila fallback penuh. */
  summary?: string
  /** Cakupan eksklusif yang diwakili ringkasan; 0 bila tak ada ringkasan. */
  coveredSeq: number
  source: ContextSource
  status: ProjectionState
  /** Materialisasi untuk di-seed ke ContextStore vendor (appendAll). */
  messages: Message[]
  /**
   * Artefak context-only yang tertanam di `messages[0]` (bila proyeksi
   * dipakai). Wajib dibuang oleh jalur persist agar artefak turunan tak
   * masuk ke histori kanonik. `undefined` pada fallback.
   */
  contextOnly?: ContextOnlyArtifact
  /**
   * [Fase 4 / LOOP-13, LOOP-INV-16] Header operasional deterministik yang
   * disuntikkan ke `messages[0]` (di depan ringkasan) saat state tersedia.
   * Disimpan terpisah agar jalur persist bisa membuangnya bersama artifact.
   */
  runtimeHeader?: ContextOnlyArtifact
  /** Alasan diagnostik kenapa proyeksi tidak dipakai (kosong bila CURRENT). */
  detail: string
}

/**
 * Bentuk vendor minimum yang valid untuk ringkasan sintetis: UserMessage
 * (role+content). Field persistence-only DILARANG di sini.
 */
export function syntheticSummaryMessage(summary: string, coveredSeq: number): Message {
  return registerCompactionSummary(
    {
      role: "user",
      // Penanda cakupan eksplisit supaya model (dan pembaca log) tahu ini
      // ringkasan prefix [0,N), bukan pesan kanonik.
      content: `Previous context [0,${coveredSeq}):\n${summary}`,
    },
    summary,
  )
}

/**
 * Batas pemotongan aman. Memotong antara assistant(toolCalls) dan hasil
 * tool-nya menghasilkan tool result yatim pada konteks — pasangan rusak yang
 * kernel/provider tak boleh terima. Border tak aman → fallback penuh
 * (deterministik; bukan heuristik).
 *
 * Diekspor untuk dipakai bersama P3.3 selector (satu sumber kebenaran batas;
 * P3.3 memilih segmen kanonik, ia wajib memakai batas yang SAMA).
 */
function hasToolCalls(m: unknown): boolean {
  const toolCalls = (m as { toolCalls?: unknown } | undefined)?.toolCalls
  return Array.isArray(toolCalls) && toolCalls.length > 0
}

/** Versi berindeks: O(1) per cek batas (dipakai selector dalam loop). */
export function boundaryIsSafeIndexed(
  bySeq: Map<number, { seq: number; message: unknown }>,
  boundarySeq: number,
): boolean {
  if (boundarySeq <= 0) return true
  const lastCovered = bySeq.get(boundarySeq - 1)
  const firstTail = bySeq.get(boundarySeq)
  if (lastCovered && hasToolCalls(lastCovered.message)) return false
  if (firstTail && (firstTail.message as { role?: string } | undefined)?.role === "tool")
    return false
  return true
}

export function boundaryIsSafe(
  rows: { seq: number; message: unknown }[],
  boundarySeq: number,
): boolean {
  if (boundarySeq <= 0) return true
  let lastCovered: { seq: number; message: unknown } | undefined
  let firstTail: { seq: number; message: unknown } | undefined
  for (const r of rows) {
    if (r.seq === boundarySeq - 1) lastCovered = r
    if (r.seq === boundarySeq) firstTail = r
    if (lastCovered && firstTail) break
  }
  if (lastCovered && hasToolCalls(lastCovered.message)) return false
  if (firstTail && (firstTail.message as { role?: string } | undefined)?.role === "tool")
    return false
  return true
}

/**
 * Identitas artefak context-only yang HANYA boleh hidup di ContextStore.
 *
 * Mengapa tidak memakai field tambahan: vendor `snapshotMessage`
 * (`vendor/minicore/src/core/snapshot.ts`) untuk role `"user"` hanya
 * mempertahankan `{role, content}` dan membuang field lain. Karena modul ini
 * menjaga adapter bebas-edit, pencocokan dilakukan memakai exact byte match
 * pada konten artefak yang dibuat sendiri, bukan pola heuristik.
 *
 * Batasnya jelas: hanya cocok untuk satu pesan (index 0) dan hanya bila
 * role+content identik_byte dengan artefak yang dicatat. Kalau kernel
 * sudah mengompak (artefak terlipat ke summary vendor), fingerprint tak
 * cocok lagi → tak ada yang dibuang.
 */
export interface ContextOnlyArtifact {
  role: "user"
  content: string
}

/**
 * Buang artefak context-only dari array yang akan dipersist.
 * Fungsi MURNI, gagal-closed: tanpa fingerprint → tak mengubah apa pun.
 */
export function stripContextOnly<T>(
  messages: readonly T[],
  artifact: ContextOnlyArtifact | undefined,
): T[] {
  if (!artifact) return messages as T[]
  const first = messages[0] as { role?: unknown; content?: unknown } | undefined
  if (!first) return messages as T[]
  if (first.role !== artifact.role) return messages as T[]
  if (first.content !== artifact.content) return messages as T[]
  return messages.slice(1)
}

/** Gabungkan artifact header + summary + canonical tail menjadi messages. */
function assembleViewMessages(
  messages: Message[],
  operationalState?: OperationalStateSnapshot | null,
  summaryArtifact?: ContextOnlyArtifact,
): { messages: Message[]; contextOnly?: ContextOnlyArtifact; runtimeHeader?: ContextOnlyArtifact } {
  // Kasus tanpa header: perilaku lama persis.
  if (!operationalState) {
    return {
      messages,
      ...(summaryArtifact ? { contextOnly: summaryArtifact } : {}),
    }
  }

  const headerText = buildRuntimeStateHeader(operationalState)
  // Bila ada artifact ringkasan (proyeksi), GABUNG header + ringkasan menjadi
  // SATU pesan context-only di index 0. Ini menjaga invariant stripContextOnly
  // (yang hanya memeriksa index 0) tetap benar: tidak ada artefak turunan yang
  // bergeser ke index 1 lalu bocor ke histori kanonik.
  if (summaryArtifact) {
    const combinedContent = `${headerText}\n\n${summaryArtifact.content}`
    const combined: ContextOnlyArtifact = { role: "user", content: combinedContent }
    const rest = messages.slice(1) // buang synthetic lama (index 0)
    return {
      messages: [registerCompactionSummary(combined as Message, summaryArtifact.content), ...rest],
      contextOnly: combined,
      runtimeHeader: { role: "user", content: headerText },
    }
  }

  // Fallback (tanpa ringkasan): header berdiri sendiri di index 0.
  const runtimeHeader: ContextOnlyArtifact = { role: "user", content: headerText }
  return {
    messages: [runtimeHeader as Message, ...messages],
    runtimeHeader,
  }
}

/**
 * Rakit view konteks untuk satu thread.
 *
 * Fallback = histori kanonik utuh, tanpa filter/urutan/transformasi — identik
 * dengan replay `loadSession` hari ini.
 *
 * LEGACY (T7): tidak lagi di-wire ke jalur produksi — `selectContext`
 * (context-selector.ts) adalah satu-satunya selector produksi (superset:
 * CURRENT + STALE-rule-8 + budget-tail + fallback-unknown). Fungsi ini dan
 * primitif di bawahnya (`boundaryIsSafe`, `syntheticSummaryMessage`, …) TETAP
 * diekspor karena dipakai sebagai primitif bersama oleh selector P3.3 dan
 * diuji langsung oleh `context-assembly.test.ts`.
 */
export function assembleContext(
  sessionId: string,
  threadId: string,
  cwd?: string,
  operationalState?: OperationalStateSnapshot | null,
): ContextView {
  const status = getProjectionStatus(sessionId, threadId, SUMMARY_PROJECTION_ID, cwd)
  const rows = loadThreadHistoryWithSeq(sessionId, threadId, cwd)
  const all: Message[] = rows.map((r) => r.message as Message)

  // Fallback: tak ada proyeksi yang bisa dipakai. Histori kanonik utuh.
  const fallback = (detail: string, state: ProjectionState = status.state): ContextView => {
    const assembled = assembleViewMessages(all, operationalState)
    return {
      coveredSeq: 0,
      source: "messages",
      status: state,
      messages: assembled.messages,
      ...(assembled.runtimeHeader ? { runtimeHeader: assembled.runtimeHeader } : {}),
      detail,
    }
  }

  // HANYA CURRENT boleh ikut. State lain → fallback, tanpa blend.
  if (status.state !== "CURRENT") return fallback(`projection ${status.state}: ${status.detail}`)

  const projection = getProjection(sessionId, threadId, SUMMARY_PROJECTION_ID, cwd)
  // Baris CURRENT tapi hilang saat dibaca = tak dapat dibuktikan → fallback.
  if (!projection) return fallback("projection CURRENT but unreadable", "UNKNOWN")
  const baseSeq = projection.base_seq
  // base_seq=0: cakupan vakum → tak ada ringkasan; histori utuh apa adanya.
  if (baseSeq <= 0) return fallback("empty coverage (base_seq=0)", "CURRENT")

  if (!boundaryIsSafe(rows, baseSeq)) {
    return fallback("unsafe boundary: tool call/result pair would split", "CURRENT")
  }

  const tail = rows.filter((r) => r.seq >= baseSeq).map((r) => r.message as Message)
  const summary = projection.summary_text
  if (typeof summary !== "string" || summary.length === 0) {
    return fallback("CURRENT projection carries no summary text", "CURRENT")
  }
  const synthetic = syntheticSummaryMessage(summary, baseSeq)
  const artifact: ContextOnlyArtifact = {
    role: "user",
    content: synthetic.content as string,
  }
  const assembled = assembleViewMessages([synthetic, ...tail], operationalState, artifact)
  return {
    summary,
    coveredSeq: baseSeq,
    source: "projection",
    status: "CURRENT",
    messages: assembled.messages,
    ...(assembled.contextOnly ? { contextOnly: assembled.contextOnly } : {}),
    ...(assembled.runtimeHeader ? { runtimeHeader: assembled.runtimeHeader } : {}),
    detail: `summary covers [0,${baseSeq}) + canonical tail`,
  }
}
