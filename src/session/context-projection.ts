// P3.4 — Durable Context Projection Producer (Projection Cache lifecycle).
//
// Menutup celah yang diidentifikasi audit P3.4: substrate `history_projections`
// (cache derived durable) SUDAH ada dan bisa DIBACA (P2.8 assembly + P3.3
// selector), tetapi TIDAK ADA jalur produksi yang membangunnya di jalur otomatis
// (`buildProjection`/`rebuildProjection` hanya dipakai test). Akibatnya basis
// seleksi `summary-plus-tail` tak pernah terjadi di produksi.
//
// Modul ini = PRODUSEN: membangun/menyegarkan baris proyeksi dari state kanonik
// lewat primitif yang SUDAH ADA (`buildProjection`, berpagar epoch). Batas keras:
//   - SUMBER = histori kanonik (baca-saja via loadThreadHistoryWithSeq). Bukan
//     buffer runtime, bukan state eksekusi.
//   - TULIS = HANYA `history_projections` (derived). NEVER `messages`/head/run.
//   - Bukan otoritas: proyeksi tetap cache; `saveSession` tetap satu-satunya
//     penulis kanonik.
//   - Ringkasan = render fold HOST yang SUDAH ADA (`mechanicalKeepResults` —
//     mempertahankan hasil tool) atas PREFIX kanonik [0, baseSeq); ekor
//     [baseSeq, head] tetap verbatim. BUKAN algoritma A+C lanjutan (P3.7),
//     bukan LLM/embedding/network.
//   - Deterministik: urutan kanonik, tanpa Date.now/random di jalur derivasi
//     (built_at diisi primitif P2.7, bukan klaim cakupan).
//
// Cakupan: proyeksi yang diproduksi adalah PARSIAL (base_seq < head+1) —
// "ringkasan prefix + ekor kanonik". P2.8 `assembleContext` hanya memakai
// proyeksi CURRENT (cakupan penuh); konsumen yang boleh menerima cakupan-parsial
// yang tetap VALID (jangkar utuh) adalah P3.3 selector (basis `summary-plus-tail`),
// sesuai P3.0 §8 D6 ("pembaca menerima coverage-valid, bukan hanya CURRENT").
//
// Runtime adapter / revision bridge ke runtime = P3.5 (di luar modul ini).

import { ContextStore } from "#minicore"
import type { Message } from "#minicore/core/types.ts"
import { LIMITS } from "../constants.ts"
// R10/A — pakai folder HOST (mempertahankan hasil tool) alih-alih folder kernel
// (`mechanicalCompaction`) yang menulis `<result omitted>`; proyeksi durable
// yang dipakai saat resume tidak boleh membuang fakta hasil tool.
import {
  hasNestedCompactionSummary,
  isPersistedCompactionSummary,
  mechanicalKeepResults,
  registerCompactionSummary,
} from "../policy/compaction.ts"
import { renderFullHistoryFold } from "./full-history-fold.ts"
import {
  buildProjection,
  DEFAULT_THREAD_ID,
  getHistorySummary,
  getProjection,
  getProjectionStatus,
  loadThreadHistoryWithSeq,
  PROJECTION_STALE_HEAD_ADVANCED_DETAIL,
  type ProjectionRow,
  type ProjectionState,
  SUMMARY_PROJECTION_ID,
  saveHistorySummary,
} from "./persistence.ts"

/** Kebijakan produsen — input deterministik, tanpa state mutable. */
export interface ProjectionProducePolicy {
  /**
   * Berapa turn terakhir dipertahankan verbatim sebagai ekor; prefix di atasnya
   * diringkas (render fold kernel yang SUDAH ADA). Harus >= 1 agar ada prefix.
   * Diabaikan bila `fold: "full-history"` (cakupan selalu penuh).
   */
  readonly keepRecentTurns: number
  /**
   * P3.7 — strategi fold. `"mechanical"` (default) = perilaku P3.4 yang sudah
   * ada (prefix parsial via folder host yang mempertahankan hasil tool).
   * `"full-history"` = renderer P3.7 (cakupan penuh [0, N), CURRENT-capable).
   * Default eksplisit menjaga perilaku lama bila field absen.
   */
  readonly fold?: "mechanical" | "full-history"
}

/** Hasil produksi — laporan, bukan otoritas. */
export interface ProjectionProduceResult {
  /** True bila sebuah baris proyeksi dituliskan (ada prefix untuk diringkas). */
  readonly produced: boolean
  /** Baris proyeksi yang ditulis (bila produced). */
  readonly row?: ProjectionRow
  /** Cakupan eksklusif [0, baseSeq) yang diringkas (bila produced). */
  readonly baseSeq?: number
  /** Kenapa produced / tidak. Diagnostik. */
  readonly detail: string
}

/**
 * Dua marker ringkasan kernel yang dikenal — satu sumber kebenaran untuk
 * deteksi di kanonik (derive) DAN validasi teks yang dikirim jalur kompaksi:
 *  1. "Previous context (" — ringkasan LLM / header fold kernel lama
 *     (SUMMARY_HEADER, compactActiveTurn, composeBoundedSummary).
 *  2. "Previous context:\n" — mechanical digest dari `conversationDigest`
 *     di `src/policy/compaction.ts`. `\n` wajib disertakan agar prose user biasa
 *     notes…") dan salah mengganti konteks asli dengan ringkasan palsu.
 */
function isKernelSummaryText(text: string): boolean {
  return text.startsWith("Previous context (") || text.startsWith("Previous context:\n")
}

/**
 * Derivasi DETERMINISTIK {summaryText, baseSeq} dari baris kanonik memakai render
 * fold HOST yang SUDAH ADA (`mechanicalKeepResults`, mempertahankan hasil tool).
 * MURNI (tak menyentuh DB, tak memutasi input). Mengembalikan null bila tak ada
 * prefix untuk diringkas.
 *
 * base_seq = jumlah baris prefix yang diringkas = total - |ekor verbatim|.
 */
export function deriveSummaryFromCanonical(
  messages: readonly Message[],
  policy: ProjectionProducePolicy,
): { summaryText: string; baseSeq: number } | null {
  if (messages.length === 0) return null
  // R10/T1 — bila messages[0] SUDAH merupakan ringkasan kernel (LLM/mechanical,
  // ber-prefix "Previous context"), JANGAN re-fold mekanikal (itu menurunkan
  // fidelitas: ringkasan LLM yang kaya berubah jadi head per-baris yang kasar).
  // Reuse apa adanya sehingga resume melihat ringkasan yang SAMA dengan yang
  // dilihat model saat kompaksi. baseSeq=1: ringkasan mewakili baris indeks 0,
  // ekor [1, N) verbatim.
  const first = messages[0] as { role?: unknown; content?: unknown } | undefined
  const isKernelSummary =
    first?.role === "user" &&
    typeof first.content === "string" &&
    isKernelSummaryText(first.content)
  const keep =
    Number.isInteger(policy.keepRecentTurns) && policy.keepRecentTurns >= 1
      ? policy.keepRecentTurns
      : 1
  // Ringkasan yang sudah dipersist di seq 0 bisa datang dari restart/legacy
  // tanpa keanggotaan WeakSet. Daftarkan pada salinan fold agar
  // `conversationDigest` memperlakukannya sebagai bukti prior, BUKAN user goal
  // (kalau tidak, header `Previous context` bersarang tiap siklus kompaksi).
  const firstSummaryText =
    isKernelSummary && typeof first?.content === "string" ? first.content : null
  const foldMessages: readonly Message[] =
    firstSummaryText !== null
      ? [
          registerCompactionSummary({ role: "user", content: firstSummaryText }, firstSummaryText),
          ...messages.slice(1),
        ]
      : messages
  const store = new ContextStore()
  store.appendAll(foldMessages)
  const folded = mechanicalKeepResults(store, keep)
  // Reuse ringkasan kernel apa adanya HANYA bila belum ada turn baru di luar `keepRecentTurns`.
  if (isKernelSummary && folded.length >= messages.length) {
    return { summaryText: first.content as string, baseSeq: 1 }
  }
  // Tak ada fold (prefix kosong) → tak ada cakupan untuk proyeksi.
  if (folded.length >= messages.length) return null
  const kept = folded.length - 1
  const baseSeq = messages.length - kept
  const summaryMsg = folded[0] as { role?: unknown; content?: unknown } | undefined
  const summaryText = summaryMsg && typeof summaryMsg.content === "string" ? summaryMsg.content : ""
  if (baseSeq <= 0 || summaryText.length === 0) return null
  return { summaryText, baseSeq }
}

export interface RecordedSummaryProvenance {
  readonly summaryText: string
  readonly coveredSeq: number
  readonly canonicalFirstText: string | null
}

/**
 * Tentukan provenance baris kanonik seq 0 saat resume.
 *
 * - `exact`: teks cocok persis dengan provenance yang tercatat (jalur normal).
 * - `legacy`: ringkasan persis-berheader internal tetapi provenance belum tercatat
 *   (sesi lama sebelum perbaikan / setelah restart): backfill provenance dan
 *   daftarkan ulang sebagai sintetis agar tidak ikut diringkas sebagai user goal.
 * - `null`: bukan ringkasan atau teks tidak cocok (fail-closed; jangan menebak).
 */
export function resumeSummaryProvenance(
  firstContent: unknown,
  recorded: RecordedSummaryProvenance | null,
):
  | { action: "exact"; summaryText: string }
  | { action: "legacy"; summaryText: string; coveredSeq: number; canonicalFirstText: string }
  | null {
  if (typeof firstContent !== "string" || firstContent.length === 0) return null
  if (recorded?.canonicalFirstText && recorded.summaryText) {
    if (recorded.canonicalFirstText !== firstContent) return null
    return { action: "exact", summaryText: recorded.summaryText }
  }
  if (!recorded?.canonicalFirstText && isPersistedCompactionSummary(firstContent)) {
    return {
      action: "legacy",
      summaryText: firstContent,
      coveredSeq: 1,
      canonicalFirstText: firstContent,
    }
  }
  return null
}

function boundProjectionSummary(text: string): string {
  // R10/T1 — proyeksi boleh membawa ringkasan kernel yang lebih kaya (hasil
  // `summaryCharBudgetForWindow`, hingga jendela besar). Atapnya dinaikkan dari
  // 4k char ke `COMPACTION_SUMMARY_SCALED_MAX_CHARS` supaya ringkasan LLM untuk
  // model 1M tidak terpotong di batas proyeksi. Storage hard-cap (512KB) tetap
  // dijaga lapisan persistence.
  const cap = LIMITS.COMPACTION_SUMMARY_SCALED_MAX_CHARS
  if (text.length <= cap) return text
  const marker = "\n[projection summary truncated; older details may be missing]"
  let head = text.slice(0, Math.max(0, cap - marker.length))
  if (head.length > 0) {
    const code = head.charCodeAt(head.length - 1)
    if (code >= 0xd800 && code <= 0xdbff) head = head.slice(0, -1)
  }
  return `${head}${marker}`
}

/**
 * Bungkus P3.7 `renderFullHistoryFold` untuk seam produsen: ubah baris thread
 * menjadi input renderer, dan ubah `FoldError` (cakupan tak-terbukti) menjadi
 * no-op jujur (null) — pemanggil tak boleh menebak cakupan.
 */
function foldFullHistory(
  rows: readonly { seq: number; message: unknown }[],
): { summaryText: string; baseSeq: number } | null {
  try {
    const folded = renderFullHistoryFold(rows)
    if (folded.baseSeq !== rows.length) return null
    return { summaryText: folded.summaryText, baseSeq: folded.baseSeq }
  } catch {
    return null
  }
}

/**
 * PRODUSEN PRODUKSI. Membangun/menyegarkan proyeksi ringkasan durable dari state
 * kanonik. Berpagar epoch (reuse `buildProjection`). TIDAK menyentuh `messages`.
 *
 * Cakupan = PARSIAL bila `policy.keepRecentTurns` menyisakan ekor; base_seq =
 * jumlah baris prefix. `summaryText` opsional: bila pemanggil sudah memegang teks
 * ringkasan (mis. dari jalur kompaksi kernel), ia tidak dihitung ulang.
 *
 * Idempoten secara semantik: sumber sama + policy/ringkasan sama → baris ekuivalen
 * (base_seq + summary_text + anchor sama; built_at boleh beda — stempel waktu).
 * Kegagalan build TIDAK pernah mengubah kanonik.
 */
export function produceSummaryProjection(
  sessionId: string,
  cwd: string | undefined,
  opts: {
    expectedEpoch: number
    policy: ProjectionProducePolicy
    threadId?: string
    /** Teks ringkasan yang sudah diproduksi jalur kompaksi (opsional).
     * Hanya dipakai bila memuat marker ringkasan kernel yang dikenal. */
    summaryText?: string
    /** base_seq kanonik tempat ringkasan dibuat — WAJIB bila summaryText
     * dipakai; tanpa itu derivasi lokal yang dipakai. */
    baseSeq?: number
  },
): ProjectionProduceResult {
  const threadId = opts.threadId ?? DEFAULT_THREAD_ID
  const rows = loadThreadHistoryWithSeq(sessionId, threadId, cwd)
  if (rows.length === 0) {
    return { produced: false, detail: "empty canonical history — no projection" }
  }
  let summaryText = opts.summaryText
  let baseSeq = opts.baseSeq
  // Teks dari jalur kompaksi dipakai VERBATIM — itulah satu-satunya ringkasan
  // yang benar-benar dibaca model saat kompaksi. Validasi marker dulu: prosa
  // user biasa yang diawali "Previous context:" (tanpa `\n` / `(`) bukan
  // ringkasan, dan memakainya akan menggantikan konteks asli.
  if (typeof summaryText !== "string" || !isKernelSummaryText(summaryText)) {
    summaryText = undefined
    baseSeq = undefined
    // Fallback kedua: provenance yang ditulis setup saat kompaksi. Tanpa ini,
    // turn BERIKUTNYA (yang tak mengkompaksi lagi) menjalankan derive dan
    // menimpa proyeksi LLM dengan fold mekanis — persis sebab model baru
    // menerima ringkasan miskin setelah beberapa turn. canonicalFirstText
    // bukan-null = setup memang mencatat baris sintetis asli, bukan teks
    // turunan produsen. Dilewati bila policy eksplisit meminta full-history.
    if (opts.policy.fold !== "full-history") {
      try {
        const recorded = getHistorySummary(sessionId, threadId, cwd)
        if (
          recorded &&
          isKernelSummaryText(recorded.summaryText) &&
          typeof recorded.canonicalFirstText === "string" &&
          recorded.canonicalFirstText.length > 0 &&
          isKernelSummaryText(recorded.canonicalFirstText) &&
          Number.isInteger(recorded.coveredSeq) &&
          recorded.coveredSeq > 0 &&
          recorded.coveredSeq <= rows.length
        ) {
          summaryText = recorded.summaryText
          baseSeq = recorded.coveredSeq
        }
      } catch {}
    }
  }
  if (summaryText === undefined) {
    if (opts.policy.fold === "full-history") {
      // P3.7 — fold cakupan-penuh deterministik atas SELURUH baris kanonik.
      // baseSeq SELALU == rows.length ([0, N) penuh, CURRENT-capable). Gagal
      // derivasi (baris kosong/tak-kontinyu/bentuk tak-didukung) → no-op jujur,
      // BUKAN klaim parsial sebagai penuh.
      const folded: { summaryText: string; baseSeq: number } | null = foldFullHistory(rows)
      if (!folded) {
        return {
          produced: false,
          detail: `full-history fold refused (rows=${rows.length}) — see fold detail`,
        }
      }
      summaryText = folded.summaryText
      baseSeq = folded.baseSeq
    } else {
      const derived = deriveSummaryFromCanonical(
        rows.map((r) => r.message as Message),
        opts.policy,
      )
      if (!derived) {
        return {
          produced: false,
          detail: `no foldable prefix (rows=${rows.length}, keepRecentTurns=${opts.policy.keepRecentTurns})`,
        }
      }
      summaryText = derived.summaryText
      baseSeq = derived.baseSeq
    }
  }
  if (baseSeq === undefined || baseSeq <= 0) {
    return { produced: false, detail: "no explicit/derivable baseSeq — refusing empty projection" }
  }
  summaryText = boundProjectionSummary(summaryText)
  // Tulis lewat primitif P2.7 (epoch-fenced, satu txn, delete+insert, sumber
  // kanonik UTUH). Satu-satunya efek tulis produsen = history_projections.
  const row = buildProjection(sessionId, threadId, summaryText, cwd, {
    expectedEpoch: opts.expectedEpoch,
    baseSeq,
    projectionId: SUMMARY_PROJECTION_ID,
  })
  // Provenance tahan-restart: catat teks ringkasan yang SAMA (bukan turunan
  // baru) agar selector bisa mengenalinya saat proyeksi tak bisa dipakai —
  // mis. setelah shrink menginvalidasi proyeksi atau saat produsen gagal.
  // Best-effort: kegagalan mencatat provenance tak boleh membatalkan proyeksi.
  try {
    // Tanpa `canonicalFirstText`: produsen TIDAK tahu baris kanonik mana yang
    // sintetis, dan menebaknya dari teks dilarang. Provenance persis dicatat
    // oleh lapisan persist (composition root) yang melihat pesan aslinya.
    saveHistorySummary(sessionId, threadId, summaryText, row.base_seq, cwd)
  } catch {}
  return {
    produced: true,
    row,
    baseSeq: row.base_seq,
    detail:
      row.base_seq >= rows.length
        ? `projection covers [0,${row.base_seq}) of ${rows.length} rows (full: full-history fold, CURRENT-capable)`
        : `projection covers [0,${row.base_seq}) of ${rows.length} rows (partial: prefix summary + canonical tail)`,
  }
}

/** Status proyeksi ringkasan terkini (baca-saja). */
export function summaryProjectionStatus(
  sessionId: string,
  cwd?: string,
  threadId?: string,
): { state: ProjectionState; detail: string } {
  return getProjectionStatus(sessionId, threadId ?? DEFAULT_THREAD_ID, SUMMARY_PROJECTION_ID, cwd)
}

/**
 * Baca proyeksi ringkasan yang dapat dikonsumsi SELECTOR: baris ada + VALID
 * (jangkar utuh & cakupan kanonik; STALE-dengan-jangkar-utuh DITERIMA sebagai
 * coverage-valid per P3.0 §8 D6). CORRUPT/UNKNOWN/absen → null (fallback kanonik).
 *
 * Pembedaan STALE (N1): STALE-rule-8 (head maju, JANGKAR UTUH) = consumable;
 * STALE-rule-7 (jangkar patah / batas berubah) = TIDAK consumable — ringkasan
 * tak lagi mewakili prefix kanonik. Detail status (bukan cek jangkar ulang)
 * dipakai, agar tidak menduplikasi validasi di lapisan lain.
 *
 * Mengembalikan { summaryText, baseSeq } untuk diteruskan ke `selectContext`
 * sebagai `projection`. Baca-saja; tak menulis apa pun.
 */
export function readConsumableSummaryProjection(
  sessionId: string,
  cwd?: string,
  threadId?: string,
): { summaryText: string; baseSeq: number } | null {
  const tid = threadId ?? DEFAULT_THREAD_ID
  const status = getProjectionStatus(sessionId, tid, SUMMARY_PROJECTION_ID, cwd)
  // CURRENT = cakupan penuh, consumable. STALE = HANYA sub-kasus rule-8
  // (detail "head advanced beyond coverage") yang consumable; STALE-rule-7
  // (detail lain, jangkar patah) → null. CORRUPT/INCOMPLETE/UNKNOWN/absen → null.
  if (status.state === "CURRENT") {
    // lanjut ke pembacaan baris di bawah
  } else if (status.state === "STALE" && status.detail === PROJECTION_STALE_HEAD_ADVANCED_DETAIL) {
    // rule-8: coverage-valid, consumable sebagai sumber ringkasan turunan
  } else {
    return null
  }
  const row = getProjection(sessionId, tid, SUMMARY_PROJECTION_ID, cwd)
  if (!row) return null
  if (row.base_seq <= 0 || typeof row.summary_text !== "string" || row.summary_text.length === 0) {
    return null
  }
  // Proyeksi lama dibuat sebelum perbaikan provenance bisa membawa ringkasan
  // bersarang (ringkasan lama tersalin sebagai user goal). Tolak agar resume
  // jatuh ke kanonik yang provenance-nya sudah di-backfill, lalu produsen
  // berikutnya menulis proyeksi bersih.
  if (hasNestedCompactionSummary(row.summary_text)) return null
  return { summaryText: row.summary_text, baseSeq: row.base_seq }
}
