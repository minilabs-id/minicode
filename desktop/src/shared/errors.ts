// Formatter error, kegagalan tool, penolakan, log, dan retry banner yang ringkas
// serta mudah dipahami untuk seluruh permukaan Desktop (tanpa HTML mentah/JSON/token).

import type { DesktopLang } from "./rpc.ts"

export interface FriendlyErrorView {
  summary: string
  hint?: string
}

export interface RetryBannerInput {
  attempt: number
  quota: number
  category?: string
  stalledMs?: number
  phase?: string
  nextRetryAtMs?: number
  message?: string
}

interface ParsedProviderError {
  status?: number
  host?: string
  detail?: string
  hint?: string
  isHtml: boolean
}

const ANSI_OR_CTL_RE =
  /[\u001b\u009b](?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\))|[\u0000-\u001f\u007f]/g

/** Strip kode ANSI/kontrol agar teks error tak terpercaya tetap satu baris bersih. */
export function sanitizeSingleLine(raw: string): string {
  return String(raw ?? "")
    .replace(/\r?\n+/g, " ")
    .replace(ANSI_OR_CTL_RE, " ")
    .replace(/\s+/g, " ")
    .trim()
}

/** Redaksi kredensial/token yang berpotensi memantul dari proxy atau error upstream. */
export function redactErrorSecrets(raw: string): string {
  const V = `(?:"[^"]+"|'[^']+'|[A-Za-z0-9_~+/=-]*\\d[A-Za-z0-9_~+/=-]*|[A-Za-z0-9_~+/=-]{12,})`
  const V4 = `(?:"[^"]+"|'[^']+'|[A-Za-z0-9_~+/=-]*\\d[A-Za-z0-9_~+/-]*|[A-Za-z0-9_~+/=-]{4,})`
  return String(raw ?? "")
    .replace(/\b(sk-[A-Za-z0-9_-]{20,})\b/g, "[disamarkan]")
    .replace(/\b(thk_live_[A-Za-z0-9_-]{16,})\b/g, "[disamarkan]")
    .replace(/\b(hf_[A-Za-z0-9]{20,})\b/g, "[disamarkan]")
    .replace(/\b(eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g, "[disamarkan]")
    .replace(/([?&](?:api[_-]?key|apikey|token|secret|password)=)[^&\s"'<>]*/gi, "$1[disamarkan]")
    .replace(/\bbearer\s+["']?[A-Za-z0-9._~+/-]{6,}["']?/gi, "Bearer [disamarkan]")
    .replace(
      new RegExp(
        `((?:api[_-]?key|token|authorization|secret|password|client[_-]?secret|cookie)\\s*[:=]\\s*)(?!\\[disamarkan\\])(${V})`,
        "gi",
      ),
      "$1[disamarkan]",
    )
    .replace(new RegExp(`(\\bsession[-_]?id\\s*[:=]\\s*)(${V4})`, "g"), "$1[disamarkan]")
}

function truncateText(text: string, max = 160): string {
  const clean = text.trim()
  if (clean.length <= max) return clean
  return `${clean.slice(0, Math.max(1, max - 1)).trimEnd()}…`
}

function firstCleanSentence(raw?: string, max = 140): string | undefined {
  if (!raw) return undefined
  const clean = sanitizeSingleLine(raw)
  if (!clean) return undefined
  const cut = /^(.{16,}?[.!?])\s/.exec(clean)
  return truncateText((cut ? cut[1]! : clean).replace(/\(\)/g, "").trim(), max)
}

function extractStatusCode(text: string): number | undefined {
  const m =
    /(?:server error|rate limited|auth failed|auth rejected|context too long|HTTP)\s*\(?([45]\d{2})\)?/i.exec(
      text,
    ) ??
    /^\s*([45]\d{2})\s*:/i.exec(text) ??
    /\|\s*([45]\d{2})\b/i.exec(text) ??
    /\b([45]\d{2})\b/.exec(text)
  if (!m?.[1]) return undefined
  const num = Number(m[1])
  return Number.isFinite(num) ? num : undefined
}

/** Ekstrak judul HTML, host, JSON gateway, atau kode HTTP dari error mentah tanpa meloloskan tag HTML. */
export function extractReadableDetail(raw: string): ParsedProviderError {
  const clean = sanitizeSingleLine(redactErrorSecrets(raw))
  const status = extractStatusCode(clean)
  const isHtml = /<!doctype\s+html|<html\b|<!--\[if\b|<head\b|<title>/i.test(clean)

  if (isHtml) {
    const titleRaw = /<title>([^<]{1,120})(?:<\/title>|$)/i.exec(clean)?.[1]?.trim()
    const h1Raw = /<h1[^>]*>([^<]{1,80})(?:<\/h1>|$)/i.exec(clean)?.[1]?.trim()
    const heading = titleRaw || h1Raw || ""
    let host: string | undefined
    let detail: string | undefined
    if (heading) {
      const pipe = /^([a-z0-9.-]+\.[a-z]{2,})\s*\|\s*(.+)$/i.exec(heading)
      if (pipe) {
        host = pipe[1]
        detail = pipe[2]!.trim()
      } else {
        detail = heading
      }
    }
    return {
      ...(status !== undefined ? { status } : {}),
      ...(host ? { host } : {}),
      ...(detail ? { detail: firstCleanSentence(detail) } : {}),
      isHtml: true,
    }
  }

  const brace = clean.indexOf("{")
  if (brace !== -1) {
    try {
      const parsed = JSON.parse(clean.slice(brace)) as {
        message?: string
        error?: {
          message?: string
          code?: string | number
          metadata?: { raw?: string; remedy_hint?: string; provider_name?: string }
        }
      }
      const err = parsed.error
      const meta = err?.metadata
      const detail = firstCleanSentence(meta?.raw ?? err?.message ?? parsed.message)
      const hint = firstCleanSentence(meta?.remedy_hint)
      const host = firstCleanSentence(meta?.provider_name, 48)
      return {
        ...(status !== undefined ? { status } : {}),
        ...(host ? { host } : {}),
        ...(detail ? { detail } : {}),
        ...(hint ? { hint } : {}),
        isHtml: false,
      }
    } catch {
      for (const field of ["raw", "message"]) {
        const re = new RegExp(`"${field}"\\s*:\\s*"((?:[^"\\\\]|\\\\.){1,260})"?`)
        const m = re.exec(clean.slice(brace))
        const val = m?.[1]?.replace(/\\"/g, '"').trim()
        if (val) {
          return {
            ...(status !== undefined ? { status } : {}),
            detail: firstCleanSentence(val),
            isHtml: false,
          }
        }
      }
    }
  }

  const withoutPrefix = clean
    .replace(
      /^(?:server error|rate limited|auth failed|auth rejected|context too long)\s*\([45]\d{2}\)\s*:\s*/i,
      "",
    )
    .replace(/^[45]\d{2}\s*:\s*/i, "")
    .trim()

  return {
    ...(status !== undefined ? { status } : {}),
    ...(withoutPrefix && withoutPrefix !== clean ? { detail: firstCleanSentence(withoutPrefix) } : {}),
    isHtml: false,
  }
}

/** Ubah berbagai error mentah (HTTP 5xx/Cloudflare HTML, 429, 401, network, RPC, daemon) menjadi bahasa sederhana. */
export function formatFriendlyError(
  raw: unknown,
  opts?: { cause?: string; lang?: DesktopLang; fallback?: string },
): FriendlyErrorView {
  const lang: DesktopLang = opts?.lang === "en" ? "en" : "id"
  const rawStr =
    typeof raw === "string"
      ? raw
      : raw instanceof Error
        ? raw.message || raw.name
        : raw && typeof raw === "object" && "message" in raw
          ? String((raw as { message?: unknown }).message ?? "")
          : String(raw ?? "")

  const clean = sanitizeSingleLine(redactErrorSecrets(rawStr))
  const fallback = opts?.fallback ?? (lang === "en" ? "Something went wrong. Please try again." : "Terjadi kendala yang tidak terduga. Coba lagi.")
  if (!clean) return { summary: fallback }

  const lower = clean.toLowerCase()
  const parsed = extractReadableDetail(clean)
  const cause = opts?.cause?.toLowerCase() ?? ""

  // 1. Sesi / turn masih aktif berjalan
  if (
    lower.includes("run_terminal") ||
    lower.includes("sesi aktif sedang berjalan") ||
    lower.includes("turn sedang berjalan") ||
    lower.includes("tidak dapat rewind saat turn berjalan") ||
    lower.includes("already running") ||
    /\bbusy\b/.test(lower)
  ) {
    return {
      summary:
        lang === "en"
          ? "A response is still running. Wait for it to finish or stop it first."
          : "Sesi masih berjalan. Tunggu selesai atau hentikan dulu (Esc).",
    }
  }

  // 2. Belum ada sesi / target kosong
  if (lower.includes("belum ada sesi aktif")) {
    return {
      summary: lang === "en" ? "No active session yet." : "Belum ada sesi yang terbuka.",
    }
  }
  if (lower.includes("belum ada turn untuk di-undo")) {
    return {
      summary: lang === "en" ? "Nothing to undo in this session yet." : "Belum ada giliran untuk dibatalkan.",
    }
  }
  if (lower.includes("tidak ada catatan redo")) {
    return {
      summary: lang === "en" ? "Nothing available to redo." : "Belum ada perubahan yang bisa dikembalikan (redo).",
    }
  }

  // 3. Saldo / kuota habis (402 / quota / billing / balance)
  if (
    /insufficient[\s_]?quota|insufficient[\s_]?balance|credit[\s_]?balance|credit limit|billing|requires more credits|usage[\s_]?limit[\s_]?exceeded|daily usage limit/i.test(
      lower,
    ) ||
    parsed.status === 402
  ) {
    return {
      summary:
        lang === "en"
          ? "API key balance or quota is exhausted. Top up credits or switch provider in Settings."
          : "Saldo atau kuota API key habis. Isi ulang kredit atau ganti model/provider di Settings.",
      ...(parsed.hint ? { hint: parsed.hint } : {}),
    }
  }

  // 4. Rate limit / kapasitas model (429)
  if (
    cause === "rate_limit" ||
    parsed.status === 429 ||
    /rate[\s_-]?limit|too many requests|freeusagelimit|try again later/i.test(lower)
  ) {
    if (/at capacity|overloaded/i.test(lower)) {
      return {
        summary:
          lang === "en"
            ? "Model is currently at capacity. Try again shortly or pick another model."
            : "Model sedang penuh. Tunggu sebentar lalu coba lagi atau ganti model.",
      }
    }
    return {
      summary:
        lang === "en"
          ? "Too many requests to the AI server (429). Wait a moment and retry."
          : "Terlalu banyak permintaan ke server AI (429). Tunggu sebentar lalu coba lagi.",
      ...(parsed.hint ? { hint: parsed.hint } : {}),
    }
  }

  // 5. Autentikasi gagal (401 / 403)
  if (
    cause === "auth" ||
    parsed.status === 401 ||
    parsed.status === 403 ||
    /auth failed|auth rejected|invalid api key|incorrect api key|unauthorized|authentication failed/i.test(
      lower,
    )
  ) {
    return {
      summary:
        lang === "en"
          ? "Authentication rejected by provider. Check your API key in Settings."
          : "Autentikasi ditolak penyedia AI. Periksa API key atau pilih provider lain di Settings.",
      ...(parsed.hint ? { hint: parsed.hint } : {}),
    }
  }

  // 6. Server penyedia 5xx / Cloudflare 502-526 / HTML error
  if (
    cause === "server" ||
    (parsed.status !== undefined && parsed.status >= 500) ||
    /server error|bad gateway|service unavailable|gateway timeout|overloaded/i.test(lower) ||
    parsed.isHtml
  ) {
    const codePart = parsed.status ? String(parsed.status) : ""
    const hostPart = parsed.host ? parsed.host : ""
    const meta = [codePart, hostPart].filter(Boolean).join(" · ")
    if (/overloaded|capacity/i.test(lower)) {
      return {
        summary:
          lang === "en"
            ? `AI server is overloaded${meta ? ` (${meta})` : ""}. Retry shortly or switch model.`
            : `Server AI sedang penuh${meta ? ` (${meta})` : ""}. Coba lagi sebentar atau ganti model.`,
      }
    }
    return {
      summary:
        lang === "en"
          ? `AI provider server error${meta ? ` (${meta})` : ""}. Try again later or switch model in Settings.`
          : `Server penyedia AI sedang bermasalah${meta ? ` (${meta})` : ""}. Coba lagi nanti atau ganti model di Settings.`,
      ...(parsed.hint ? { hint: parsed.hint } : {}),
    }
  }

  // 7. Belum ada provider terkonfigurasi (first-run)
  if (lower.includes("no_provider") || lower.includes("no provider configured")) {
    return {
      summary:
        lang === "en"
          ? "No AI provider configured yet. Add one in Settings → Model & Provider."
          : "Belum ada provider AI terpasang. Tambahkan di Settings → Model & Provider.",
    }
  }

  // 8. Daemon gagal / putus (dicek sebelum timeout umum agar pesan tidak menyarankan ganti model)
  if (
    lower.includes("daemon berhenti saat startup") ||
    lower.includes("timeout menunggu minicode daemon siap") ||
    lower.includes("gagal terhubung ke minicode daemon") ||
    lower.includes("gagal memuat daemon") ||
    lower.includes("koneksi ditutup") ||
    lower.includes("capability telah kedaluwarsa")
  ) {
    return {
      summary:
        lang === "en"
          ? "Background service connection closed or failed to respond. Please retry."
          : "Koneksi layanan latar belakang terputus atau gagal merespons. Silakan coba lagi.",
    }
  }

  // 8. Timeout
  if (/timed out|timeout|etimedout|sent nothing for \d+ms/i.test(lower)) {
    return {
      summary:
        lang === "en"
          ? "Request timed out. Check your connection or try a faster model."
          : "Permintaan melewati batas waktu. Coba lagi atau gunakan model yang lebih cepat.",
    }
  }

  // 9. TLS / Network
  if (/err_tls|certificate|self signed|\b(?:ssl|tls)\b/i.test(lower)) {
    return {
      summary:
        lang === "en"
          ? "Secure connection (SSL/TLS) failed. Verify the provider URL."
          : "Koneksi aman (SSL/TLS) gagal. Periksa alamat URL provider di Settings.",
    }
  }
  if (
    cause === "network" ||
    /econnrefused|enotfound|econnreset|eai_again|ehostunreach|enetunreach|connection refused|socket hang up|fetch failed/i.test(
      lower,
    )
  ) {
    return {
      summary:
        lang === "en"
          ? "Cannot reach the server. Check your internet connection or provider URL."
          : "Tidak dapat terhubung ke server. Periksa internet atau alamat URL provider.",
    }
  }

  // 9b. Alasan stop loop otonom (host melaporkan alasannya apa adanya; jangan jatuh ke saran "kirim pesan lanjutan").
  if (/no progress(?: for \d+ consecutive segments)?|consecutive segments/i.test(lower)) {
    return {
      summary:
        lang === "en"
          ? "Task stopped: no visible progress across consecutive segments."
          : "Tugas dihentikan: tidak ada kemajuan yang terlihat di beberapa segmen berturut-turut.",
    }
  }
  if (/step (?:limit )?ceiling/i.test(lower)) {
    return {
      summary:
        lang === "en"
          ? "Task stopped: step ceiling reached (step limit maxed)."
          : "Tugas dihentikan: batas puncak langkah tercapai.",
    }
  }
  if (/context rollover failed/i.test(lower)) {
    return {
      summary:
        lang === "en"
          ? "Task stopped: context rollover failed."
          : "Tugas dihentikan: rollover konteks gagal.",
    }
  }
  if (/above rollover target/i.test(lower)) {
    return {
      summary:
        lang === "en"
          ? "Task stopped: context is still too large after rollover."
          : "Tugas dihentikan: konteks masih terlalu besar setelah rollover.",
    }
  }
  if (/step budget reached/i.test(lower)) {
    return {
      summary:
        lang === "en"
          ? "Task stopped: step budget reached."
          : "Tugas dihentikan: batas langkah tugas tercapai.",
    }
  }
  if (/token budget reached/i.test(lower)) {
    return {
      summary:
        lang === "en"
          ? "Task stopped: token budget reached."
          : "Tugas dihentikan: batas token tugas tercapai.",
    }
  }
  if (/hourly cost budget reached/i.test(lower)) {
    return {
      summary:
        lang === "en"
          ? "Task stopped: hourly cost limit reached."
          : "Tugas dihentikan: batas biaya per jam tercapai.",
    }
  }
  if (/wall-clock budget reached/i.test(lower)) {
    return {
      summary:
        lang === "en"
          ? "Task stopped: wall-clock limit reached."
          : "Tugas dihentikan: batas waktu berjalan tercapai.",
    }
  }
  if (/cost budget reached/i.test(lower)) {
    return {
      summary:
        lang === "en"
          ? "Task stopped: cost budget reached."
          : "Tugas dihentikan: batas biaya tugas tercapai.",
    }
  }

  // 10. Context window / filter konten / max steps / budget
  if (/context[\s_]?length|context window|maximum context|too many tokens|prompt is too long|input is too long/i.test(lower)) {
    return {
      summary:
        lang === "en"
          ? "Conversation is too long for this model. Start a new session or pick a larger-context model."
          : "Percakapan terlalu panjang untuk model ini. Mulai sesi baru atau pilih model dengan konteks lebih besar.",
    }
  }
  if (/content[\s_]?filter|safety filter|moderation/i.test(lower)) {
    return {
      summary:
        lang === "en"
          ? "Blocked by the provider's content filter. Try rephrasing your prompt."
          : "Permintaan diblokir filter konten penyedia. Coba ubah kalimat prompt.",
    }
  }
  if (/max[\s_]?steps|exceeded \d+ steps/i.test(lower)) {
    const limit = /(?:exceeded|max[\s_]?steps[^\d]{0,16})\s*(\d+)/i.exec(lower)?.[1]
    return {
      summary:
        lang === "en"
          ? limit
            ? `Step limit reached (${limit} steps). Send a follow-up message to continue.`
            : "Step limit reached. Send a follow-up message to continue."
          : limit
            ? `Batas langkah kerja tercapai (${limit} langkah). Kirim pesan lanjutan untuk meneruskan.`
            : "Batas langkah kerja tercapai. Kirim pesan lanjutan untuk meneruskan.",
    }
  }
  if (lower.includes("budget")) {
    return {
      summary:
        lang === "en"
          ? "Stopped because the session budget limit was reached."
          : "Dihentikan karena batas anggaran tercapai.",
    }
  }

  // 11. Permintaan ditolak model/endpoint (400 / 404 / 422)
  if (parsed.status === 400 || parsed.status === 404 || parsed.status === 422 || cause === "invalid_request") {
    const brief = parsed.detail
    if (brief && /tool/i.test(brief)) {
      return {
        summary:
          lang === "en"
            ? "This model does not support tool calls required here. Switch model in Settings."
            : "Model ini tidak mendukung tool yang dibutuhkan. Coba ganti model lain di Settings.",
      }
    }
    return {
      summary:
        lang === "en"
          ? `Request rejected by provider${brief ? `: ${brief}` : ". Check selected model."}`
          : `Permintaan ditolak penyedia AI${brief ? `: ${brief}` : ". Periksa model yang dipilih."}`,
    }
  }

  // 12. Validasi form Settings (pertahankan pesan Indonesia jelas yang sudah pendek)
  if (
    lower.includes("wajib diisi") ||
    lower.includes("tidak didukung") ||
    lower.includes("melebihi batas") ||
    lower.includes("kosong")
  ) {
    return { summary: truncateText(clean.replace(/^PROTOCOL_ERROR:\s*/i, ""), 140) }
  }

  // 13. Fallback aman: bersihkan prefix protokol & sisa tag HTML agar tidak membocorkan noise
  const stripped = (parsed.detail ?? clean)
    .replace(/^(?:Error|TypeError|AgentError|ProviderError|PROTOCOL_ERROR|NOT_FOUND):\s*/i, "")
    .replace(/<[^>]{1,80}>/g, "")
    .trim()
  return {
    summary: stripped ? truncateText(stripped, 140) : fallback,
  }
}

/** Ringkas penyebab kegagalan tool menjadi tag singkat 1-3 kata pada baris ringkasan tool. */
export function formatToolFailureTag(
  rawMessage?: string,
  denyReason?: string,
  lang: DesktopLang = "id",
): string {
  const raw = sanitizeSingleLine(redactErrorSecrets(rawMessage ?? ""))
  const isEn = lang === "en"
  if (!raw && denyReason) return formatDenyReason(denyReason, lang)
  if (!raw) return isEn ? "failed" : "gagal"

  const lower = raw.toLowerCase()
  if (/duplicate idempotency key/i.test(raw)) return isEn ? "already run" : "sudah dijalankan"
  if (/sub[- ]?agent|turn exceeded|child tools?:/i.test(raw) && !/^no provider for sub[- ]?agent\b/i.test(raw)) {
    if (/step limit|\bmax[_ ]?steps|\bexceeded \d+ steps/i.test(lower)) return isEn ? "step limit" : "batas langkah"
    if (/loop_guard|thrashing/i.test(lower)) return isEn ? "loop guard" : "loop berulang"
    if (/context window|context length/i.test(lower)) return isEn ? "context full" : "konteks penuh"
    if (/aborted|cancelled/i.test(lower)) return isEn ? "cancelled" : "dibatalkan"
    if (/timed out|timeout/i.test(lower)) return isEn ? "timed out" : "waktu habis"
    return isEn ? "sub-agent failed" : "sub-agen gagal"
  }
  const exitMatch = /\bexit(?:\s+code)?\s+([+-]?\d+)\b/i.exec(raw)
  if (exitMatch?.[1] && !/^[+-]?0+$/.test(exitMatch[1])) {
    return isEn ? `exit ${exitMatch[1]}` : `keluar ${exitMatch[1]}`
  }
  if (/timed out|timeout|etimedout|melewati batas waktu/i.test(lower)) {
    return isEn ? "timed out" : "waktu habis"
  }
  if (/permission denied|outside workspace|eacces|eperm|not authorized|blocked|izin ditolak/i.test(lower)) {
    return isEn ? "permission denied" : "izin ditolak"
  }
  if (/oldstring == newstring|oldstring found multiple|patch failed|hunk failed/i.test(lower)) {
    return isEn ? "file changed" : "isi file berubah"
  }
  if (/enoent|file not found|not found/i.test(lower)) return isEn ? "not found" : "tidak ditemukan"
  if (/rate limited|\b429\b|terlalu banyak permintaan|kuota.*habis/i.test(lower)) {
    return isEn ? "rate limit" : "batas permintaan"
  }
  if (/<!doctype|<html|\b5\d\d\b|bad gateway|server error|service unavailable|server penyedia|server ai/i.test(lower)) {
    return isEn ? "server error" : "server bermasalah"
  }
  if (/econnrefused|enotfound|econnreset|fetch failed|socket hang up|eai_again|tidak dapat terhubung/i.test(lower)) {
    return isEn ? "network" : "jaringan"
  }
  if (/aborted|cancelled/i.test(lower)) return isEn ? "cancelled" : "dibatalkan"
  if (/syntaxerror|json\.parse|malformed json|invalid json|invalid arguments/i.test(lower)) {
    return isEn ? "invalid format" : "format salah"
  }
  if (/not configured|no provider/i.test(lower)) return isEn ? "not configured" : "belum diatur"
  if (/not a git repository|merge conflict|index\.lock/i.test(lower)) return isEn ? "git error" : "galat git"
  if (/^(?:mcp|lsp)\b/i.test(raw)) return isEn ? "external tool" : "layanan eksternal"

  return denyReason ? formatDenyReason(denyReason, lang) : isEn ? "failed" : "gagal"
}

/** Ubah alasan penolakan izin tool menjadi teks singkat yang mudah dipahami. */
export function formatDenyReason(reason?: string, lang: DesktopLang = "id"): string {
  const isEn = lang === "en"
  const clean = sanitizeSingleLine(redactErrorSecrets(reason ?? "")).toLowerCase()
  if (!clean || clean === "policy" || clean === "permission") {
    return isEn ? "permission policy" : "kebijakan izin"
  }
  if (clean.includes("readonly") || clean.includes("read-only")) {
    return isEn ? "read-only mode" : "mode baca-saja"
  }
  if (clean.includes("plan")) return isEn ? "plan mode" : "mode rencana"
  if (clean.includes("discuss")) return isEn ? "discuss mode" : "mode diskusi"
  if (clean.includes("outside")) return isEn ? "outside workspace" : "di luar folder kerja"
  if (clean.includes("user") || clean.includes("denied") || clean.includes("reject")) {
    return isEn ? "declined by user" : "ditolak pengguna"
  }
  if (clean.includes("timeout") || clean.includes("expired")) {
    return isEn ? "approval timed out" : "waktu konfirmasi habis"
  }
  return truncateText(sanitizeSingleLine(redactErrorSecrets(reason ?? "")), 36)
}

/** Bersihkan detail error untuk tampilan detail tool saat diklik (aman dari HTML & token). */
export function formatCompactErrorDetail(raw?: string, lang: DesktopLang = "id"): string {
  if (!raw) return ""
  const clean = sanitizeSingleLine(redactErrorSecrets(raw))
  const parsed = extractReadableDetail(clean)
  if (parsed.isHtml || braceLooksLikeJson(clean)) {
    return formatFriendlyError(clean, { lang }).summary
  }
  return truncateText(clean.replace(/<[^>]{1,80}>/g, ""), 280)
}

function braceLooksLikeJson(s: string): boolean {
  const idx = s.indexOf("{")
  return idx !== -1 && (s.includes('"error"') || s.includes('"metadata"'))
}

/** Susun pesan status retry/reconnect yang jelas dan ramah untuk banner dock. */
export function formatRetryBanner(
  rt: RetryBannerInput,
  nowMs = Date.now(),
  lang: DesktopLang = "id",
): { main: string; hint: string } {
  const isEn = lang === "en"
  const hint = isEn ? "Esc to stop" : "Esc hentikan"
  if (rt.phase === "outage" && rt.nextRetryAtMs) {
    const sec = Math.max(0, Math.ceil((rt.nextRetryAtMs - nowMs) / 1000))
    return {
      main: isEn
        ? `Reconnecting to AI server (#${rt.attempt}) · retrying in ${sec}s`
        : `Menyambung ulang ke server AI (#${rt.attempt}) · coba lagi dalam ${sec} dtk`,
      hint,
    }
  }
  if (typeof rt.stalledMs === "number" && rt.stalledMs > 0) {
    const stalledSec = Math.max(1, Math.round(rt.stalledMs / 1000))
    return {
      main: isEn
        ? `AI server unresponsive (${stalledSec}s) · retry ${rt.attempt}/${rt.quota}`
        : `Server AI belum merespons (${stalledSec} dtk) · coba lagi ${rt.attempt}/${rt.quota}`,
      hint,
    }
  }
  if (rt.category === "rate_limit") {
    return {
      main: isEn
        ? `Rate limited · retry ${rt.attempt}/${rt.quota}`
        : `Batas permintaan tercapai · coba lagi ${rt.attempt}/${rt.quota}`,
      hint,
    }
  }
  if (rt.category === "server") {
    return {
      main: isEn
        ? `AI server issue · retry ${rt.attempt}/${rt.quota}`
        : `Server AI sedang bermasalah · coba lagi ${rt.attempt}/${rt.quota}`,
      hint,
    }
  }
  if (rt.category === "network") {
    return {
      main: isEn
        ? `Network interrupted · retry ${rt.attempt}/${rt.quota}`
        : `Koneksi terputus · coba lagi ${rt.attempt}/${rt.quota}`,
      hint,
    }
  }
  const cleanMsg = rt.message ? formatFriendlyError(rt.message, { lang }).summary : ""
  return {
    main: isEn
      ? `Retrying (${rt.attempt}/${rt.quota})${cleanMsg ? ` · ${truncateText(cleanMsg, 64)}` : ""}`
      : `Mencoba ulang (${rt.attempt}/${rt.quota})${cleanMsg ? ` · ${truncateText(cleanMsg, 64)}` : ""}`,
    hint,
  }
}

/** Ringkas entri log/diagnostik agar Settings Logs tidak penuh HTML atau rahasia mentah. */
export function formatDiagnosticLogLine(
  type: "diagnostic.raised" | "finding.detected" | "context.compacted" | "context.cutoff" | "notice",
  rawText: string,
  lang: DesktopLang = "id",
): string {
  const isEn = lang === "en"
  if (type === "context.compacted") {
    const reason = sanitizeSingleLine(redactErrorSecrets(rawText))
    return isEn
      ? `Context compacted${reason ? ` (${truncateText(reason, 60)})` : ""}`
      : `Riwayat diringkas otomatis${reason ? ` (${truncateText(reason, 60)})` : ""}`
  }
  if (type === "context.cutoff") {
    const reason = sanitizeSingleLine(redactErrorSecrets(rawText))
    return isEn
      ? `Context cutoff${reason ? ` (${truncateText(reason, 60)})` : ""}`
      : `Batas konteks dipangkas${reason ? ` (${truncateText(reason, 60)})` : ""}`
  }
  if (type === "diagnostic.raised") {
    return `[${isEn ? "Warning" : "Peringatan"}] ${formatFriendlyError(rawText, { lang }).summary}`
  }
  if (type === "finding.detected") {
    return `[${isEn ? "Finding" : "Temuan"}] ${truncateText(sanitizeSingleLine(redactErrorSecrets(rawText)), 140)}`
  }
  return formatFriendlyError(rawText, { lang }).summary
}
