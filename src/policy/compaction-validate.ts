// Validasi output summarizer LLM sebelum ringkasan dipersist atau di-inject.
//
// Ringkasan adalah teks tak terpercaya: model bisa mengarang path, angka,
// klaim "tes lulus", atau mengulang secret meski input sudah di-scrub. Modul ini
// MURNI — satu-satunya I/O adalah `existsSync` opsional bila `cwd` diberikan,
// dipakai untuk membedakan path nyata dari path karangan.

import { existsSync } from "node:fs"
import { isAbsolute, join } from "node:path"
import { scrubSecrets } from "./scrub.ts"

export interface CompactionValidation {
  ok: boolean
  /** `needs-verification` = fakta meragukan (klaim ringan, masih disimpan). */
  reason?: string
  normalized: string
}

/** Hitung semua kemunculan pola (regex global dipakai ulang → reset lastIndex). */
function occurrences(re: RegExp, text: string): string[] {
  re.lastIndex = 0
  const found: string[] = []
  let match = re.exec(text)
  while (match !== null) {
    found.push(match[0])
    match = re.exec(text)
  }
  return found
}

// Marker header di awal baris (dipakai jalur mekanikal maupun LLM). Lebih dari satu
// di awal baris = ringkasan lama ikut tersalin (penumpukan tiap siklus kompaksi).
const PREVIOUS_CONTEXT_OPEN = /(?:^|\n)Previous context \(/g
const PREVIOUS_CONTEXT_COLON = /(?:^|\n)Previous context:\r?\n/g

// Path di direktori source/docs paling sering dikarang model. Sengaja sempit:
// `package.json`, `README.md`, dan path relatif umum lain TIDAK diblokir.
const SOURCE_PATH =
  /\b((?:src|test|docs)\/[A-Za-z0-9_.@-]+(?:\/[A-Za-z0-9_.@-]+)*\.[A-Za-z0-9]+)\b/g

// Token fakta kunci yang jadi klaim verifikasi: versi, hash commit, exit code,
// hasil tes. Tak cocok di prefix = klaim meragukan, ditandai (bukan ditolak).
const FACT_TOKEN_PATTERNS: readonly RegExp[] = [
  /\b\d+\.\d+\.\d+\b/g, // mis. 0.43.3
  // Wajib memuat minimal satu digit agar kata bahasa Inggris berhuruf a–f
  // seperti `decode`, `decade`, `facade`, `accede` tidak memicu flag palsu.
  /\b(?=[0-9a-f]{6,40}\b)(?=[a-f]*\d)[0-9a-f]{6,40}\b/gi, // mis. 9f3a2c
  /\bexit(?:\s+code)?\s+\d+\b/gi, // mis. exit 1 / exit code 2
  /\b(?:PASS|FAIL)\b/g, // hasil tes
]

// Tag XML tetap dari kontrak prompt kompaksi; boilerplate ini bisa lebih
// panjang dari prefix sangat pendek walau isi faktanya ringkas — termasuk saat
// respons terpotong sebelum </open>.
const XML_SECTION_TAG_RE =
  /<\/?(?:goal|steering|decisions|files|findings|tasks|observations|open)>/gi
const XML_BOILERPLATE_RE =
  /<\/?(?:goal|steering|decisions|files|findings|tasks|observations|open)>|\bunknown\b/gi
const STREAM_NOTE_RE =
  /\n?\[LLM summary truncated; (?:remaining content elided|partial stream preserved)\]/g

/** Cek apakah satu path relatif terdukung oleh prefix input atau ada di disk (`cwd`). */
function isPathGrounded(path: string, normalizedPrefix: string, cwd?: string): boolean {
  if (normalizedPrefix.includes(path)) return true
  if (cwd && !isAbsolute(path) && existsSync(join(cwd, path))) return true
  return false
}

export interface ValidateCompactionOptions {
  /** Korpus penuh tanpa pemangkasan prompt untuk memverifikasi grounding path nyata. */
  groundingText?: string
}

/**
 * Validasi ringkasan kompaksi terhadap fakta yang benar-benar dikirim ke
 * summarizer. Urutan penting: keamanan (scrub) → keberadaan → penumpukan →
 * path halusinatif → flag fakta meragukan (paling longgar, karena owner minta
 * "jangan terlalu ketat").
 */
export function validateCompactionSummary(
  summary: string,
  prefixText: string,
  cwd?: string,
  opts?: ValidateCompactionOptions,
): CompactionValidation {
  // Gerbang tunggal untuk secret: input sudah di-scrub, tapi model bisa
  // membocorkan/mengarang kredensial dari potongan yang ikut terkirim.
  let normalized = scrubSecrets(summary).trim()

  // Ringkasan kosong atau bukan ringkasan (dump/echo input) = tak ada gunanya.
  // Untuk dokumen XML terstruktur (penuh maupun terpotong ≥2 tag seksi), ukur isi
  // efektif tanpa tag/placeholder "unknown" atau catatan truncasi stream.
  if (normalized.length === 0) return { ok: false, reason: "empty-summary", normalized }
  const xmlTagCount = occurrences(XML_SECTION_TAG_RE, normalized).length
  const effectiveLen =
    xmlTagCount >= 2
      ? normalized
          .replace(STREAM_NOTE_RE, "")
          .replace(XML_BOILERPLATE_RE, "")
          .replace(/\s+/g, " ")
          .trim().length
      : normalized.replace(STREAM_NOTE_RE, "").trim().length
  if (effectiveLen >= prefixText.length) {
    return { ok: false, reason: "summary-not-shorter-than-input", normalized }
  }

  // Anti penumpukan marker lintas siklus.
  const markerCount =
    occurrences(PREVIOUS_CONTEXT_OPEN, normalized).length +
    occurrences(PREVIOUS_CONTEXT_COLON, normalized).length
  if (markerCount > 1) {
    return { ok: false, reason: "duplicate-previous-context-marker", normalized }
  }

  // Normalisasi `\` → `/` pada korpus grounding (full prefix + prior bila ada)
  // agar path Windows atau path panjang dari tool args tetap terverifikasi.
  const normalizedPrefix = (opts?.groundingText ?? prefixText).replace(/\\/g, "/")

  // Path karangan: bila tak disebut di prefix DAN (saat cwd ada) tak ada di
  // disk, itu fakta buatan model — jangan sampai dipersist/di-inject.
  // Kasus gabungan tanpa pemisah (mis. `docs/cli.md/docs/config.md`) dipecah
  // lebih dulu; bila semua segmen nyata, perbaiki pemisahnya alih-alih gugur.
  for (const path of occurrences(SOURCE_PATH, normalized)) {
    if (isPathGrounded(path, normalizedPrefix, cwd)) continue
    const segments = path
      .split(/(?=\/(?:src|test|docs)\/)/)
      .map((s) => s.replace(/^\/+/, ""))
      .filter(Boolean)
    if (
      segments.length > 1 &&
      segments.every((seg) => isPathGrounded(seg, normalizedPrefix, cwd))
    ) {
      normalized = normalized.replace(path, segments.join(", "))
      continue
    }
    return { ok: false, reason: `hallucinated-path:${path}`, normalized }
  }

  // Angka/token kunci yang tak ada di prefix = klaim verifikasi meragukan.
  // Sengaja soft flag: ringkasan tetap dipakai, hanya diberi penanda ringan
  // di bukti (lihat compact.ts) supaya pembaca tahu perlu verifikasi ulang.
  for (const pattern of FACT_TOKEN_PATTERNS) {
    for (const token of occurrences(pattern, normalized)) {
      if (!normalizedPrefix.includes(token)) {
        return { ok: true, reason: "needs-verification", normalized }
      }
    }
  }

  // Tidak ada pemeriksaan struktur XML: prompt belum diubah ke format
  // terstruktur (P1 menyusul). Validasi ini murni fakta & keamanan.
  return { ok: true, normalized }
}
