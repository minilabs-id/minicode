// Sumber kebenaran ringkasan "attention" untuk notifikasi Desktop.
//
// Renderer membangun item dari antrean dialog per-sesi (approval/ask), main
// process memakainya untuk judul jendela, tray, dan OS toast. Semua fungsi di
// sini murni + JSON-safe agar bisa diuji tanpa DOM maupun Electron/Electrobun.

import type { DesktopLang } from "./rpc.ts"

export interface AttentionApproval {
  approvalId: string
  sid: string
  tool: string
  expiresAt: number | null
}

export interface AttentionAsk {
  askId: string
  sid: string
  expiresAt: number
}

export interface AttentionItem {
  sid: string
  /** Judul sesi yang sudah dibersihkan; boleh kosong. */
  title: string
  kind: "approval" | "ask"
  /** Jumlah dialog tertunda di sesi ini (approval + ask). */
  count: number
  /** Nama tool untuk approval; kosong untuk ask. */
  label: string
  expiresAt: number | null
}

export interface AttentionPayload {
  focused: boolean
  items: AttentionItem[]
  lang: DesktopLang
  /** Sesi yang sedang dibuka pengguna (turn-nya tidak perlu dinotifikasi). */
  activeSid?: string
  /** Turn yang berakhir dan belum dilihat pengguna (untuk toast, bukan tray). */
  turns?: TurnOutcomeItem[]
}

export interface AttentionToast {
  id: string
  title: string
  body: string
}

export interface AttentionNotifyState {
  /** Signature terakhir yang sudah dinotifikasi per sesi. */
  seen: Record<string, { count: number; at: number }>
  lastAnyAt: number
}

const DEFAULT_MIN_TTL_MS = 8_000
const PER_SESSION_COOLDOWN_MS = 20_000
const GLOBAL_COOLDOWN_MS = 10_000

/** Gabungkan dialog per sesi; lewati yang sisa waktunya tak cukup untuk dijawab. */
export function deriveAttentionItems(input: {
  approvalsBySid: Record<string, AttentionApproval[]>
  asksBySid: Record<string, AttentionAsk[]>
  titleBySid?: Record<string, string>
  now?: number
  minTtlMs?: number
}): AttentionItem[] {
  const now = input.now ?? Date.now()
  const minTtl = input.minTtlMs ?? DEFAULT_MIN_TTL_MS
  const sids = new Set([
    ...Object.keys(input.approvalsBySid),
    ...Object.keys(input.asksBySid),
  ])
  const items: AttentionItem[] = []
  for (const sid of sids) {
    if (!sid) continue
    const approvals = (input.approvalsBySid[sid] ?? []).filter(
      (a) => a.expiresAt === null || a.expiresAt > now + minTtl,
    )
    const asks = (input.asksBySid[sid] ?? []).filter((a) => a.expiresAt > now + minTtl)
    const count = approvals.length + asks.length
    if (count === 0) continue
    const expiries = [
      ...approvals.map((a) => a.expiresAt),
      ...asks.map((a) => a.expiresAt),
    ].filter((x): x is number => typeof x === "number")
    items.push({
      sid,
      title: (input.titleBySid?.[sid] ?? "").slice(0, 80),
      kind: approvals.length > 0 ? "approval" : "ask",
      count,
      label: approvals.length === 1 ? approvals[0]!.tool : "",
      expiresAt: expiries.length > 0 ? Math.min(...expiries) : null,
    })
  }
  items.sort((a, b) => (a.expiresAt ?? Number.POSITIVE_INFINITY) - (b.expiresAt ?? Number.POSITIVE_INFINITY))
  return items
}

export function attentionTotal(items: readonly AttentionItem[]): number {
  return items.reduce((n, item) => n + item.count, 0)
}

/** Judul jendela: prefix jumlah hanya saat ada antrean dan jendela tidak fokus. */
export function formatAttentionTitle(base: string, total: number, focused: boolean): string {
  return total > 0 && !focused ? `(${total}) ${base}` : base
}

/**
 * Toast sengaja minim & aman: tanpa args/path/pertanyaan mentah. Detail tetap
 * dilihat di dialog aplikasi.
 */
export function formatAttentionToast(item: AttentionItem, lang: DesktopLang): AttentionToast {
  const isEn = lang === "en"
  const kind = item.kind === "approval" ? (isEn ? "Approval" : "Persetujuan") : isEn ? "Question" : "Pertanyaan"
  const detail = item.label ? ` · ${item.label}` : ""
  const more = item.count > 1 ? ` +${item.count - 1}` : ""
  const where = item.title ? ` · ${item.title}` : ""
  const body = `${kind}${detail}${more}${where}`.slice(0, 120)
  return {
    id: `mc-attention-${item.sid}`,
    title: isEn ? "MiniCode needs you" : "MiniCode butuh kamu",
    body,
  }
}

/**
 * Putuskan toast yang layak dikirim: hanya saat unfokus/aktif/tidak dijeda,
 * hanya bila jumlah bertambah, dengan cooldown global + per sesi.
 * Maksimal satu toast per pembaruan agar tidak membanjiri notification center.
 */
export function planAttentionToasts(input: {
  items: readonly AttentionItem[]
  focused: boolean
  enabled: boolean
  pausedUntil?: number | null
  now: number
  state: AttentionNotifyState
}): { toasts: AttentionItem[]; state: AttentionNotifyState } {
  const active = input.items.filter((item) => item.count > 0)
  const seen: AttentionNotifyState["seen"] = {}
  for (const item of active) {
    const prev = input.state.seen[item.sid]
    if (prev) seen[item.sid] = prev
  }
  const next: AttentionNotifyState = { seen, lastAnyAt: input.state.lastAnyAt }
  const paused = typeof input.pausedUntil === "number" && input.pausedUntil > input.now
  if (!input.enabled || input.focused || paused || active.length === 0) {
    return { toasts: [], state: next }
  }
  if (input.now - input.state.lastAnyAt < GLOBAL_COOLDOWN_MS) {
    return { toasts: [], state: next }
  }
  const candidate = active
    .filter((item) => {
      const prev = input.state.seen[item.sid]
      if (!prev) return true
      if (item.count <= prev.count) return false
      return input.now - prev.at >= PER_SESSION_COOLDOWN_MS
    })
    .sort((a, b) => (a.expiresAt ?? Number.POSITIVE_INFINITY) - (b.expiresAt ?? Number.POSITIVE_INFINITY))[0]
  if (!candidate) return { toasts: [], state: next }
  next.seen[candidate.sid] = { count: candidate.count, at: input.now }
  next.lastAnyAt = input.now
  return { toasts: [candidate], state: next }
}

// ── Turn selesai/gagal: notifikasi informatif + penanda baris sidebar ───────
//
// Beda dari antrean dialog: turn berakhir tanpa perlu dijawab, jadi toast-nya
// informatif ("Selesai"), bukan "butuh kamu". Aturan yang mahal kalau kambuh:
// jangan menotifikasi sesi yang SEDANG dilihat, dedupe per `turnId` (push
// berulang/replay tidak boleh mengirim dua kali), dan jangan membanjiri
// notification center (cooldown global + per sesi).

export interface TurnOutcomeItem {
  sid: string
  /** Judul sesi yang sudah dibersihkan renderer (boleh kosong). */
  title: string
  status: "completed" | "failed"
  /** Kunci dedupe stabil: `turn:<turnId>` (event live) atau `run:<runId>` (polling). */
  key: string
  /** Durasi turn (ms); null bila tidak diketahui. */
  durationMs: number | null
}

export interface TurnNotifyState {
  /** sid → kunci terakhir yang sudah dikirim + kapan. */
  seen: Record<string, { key: string; at: number }>
  lastAnyAt: number
}

export interface TurnToast {
  id: string
  title: string
  body: string
}

const TURN_PER_SESSION_COOLDOWN_MS = 15_000
const TURN_GLOBAL_COOLDOWN_MS = 5_000

/** Durasi ringkas untuk badan notifikasi (`1 mnt 20 dtk` / `1m 20s`). */
export function formatOutcomeDuration(ms: number | null, lang: DesktopLang): string {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 1_000) return ""
  const total = Math.floor(ms / 1_000)
  const minutes = Math.floor(total / 60)
  const seconds = total % 60
  const isEn = lang === "en"
  if (minutes === 0) return isEn ? `${seconds}s` : `${seconds} dtk`
  return isEn
    ? `${minutes}m ${String(seconds).padStart(2, "0")}s`
    : `${minutes} mnt ${String(seconds).padStart(2, "0")} dtk`
}

/**
 * Toast turn: judul = nama sesi (identitas), badan = status + durasi. Tidak
 * pernah memuat prompt/tool/args mentah — teks model adalah data tak tepercaya.
 */
export function formatTurnToast(item: TurnOutcomeItem, lang: DesktopLang): TurnToast {
  const isEn = lang === "en"
  const status = item.status === "failed" ? (isEn ? "Failed" : "Gagal") : isEn ? "Finished" : "Selesai"
  const duration = formatOutcomeDuration(item.durationMs, lang)
  const title = item.title.trim() || (isEn ? "MiniCode session" : "Sesi MiniCode")
  return {
    // ID toast dibatasi karakter aman: kunci bisa memuat `:` (`turn:3`), dan
    // notification center Windows memakai ID sebagai identitas grup.
    id: `mc-turn-${item.sid}-${item.key.replace(/[^a-zA-Z0-9_-]+/g, "-")}`,
    title: title.slice(0, 80),
    body: duration ? `${status} · ${duration}` : status,
  }
}

/**
 * Pilih toast turn yang layak dikirim (maksimal satu per pembaruan).
 * - Sesi yang sedang dilihat (`focused` + `activeSid`) tidak pernah dinotifikasi.
 * - Hormati mute/jeda, cooldown global 5 dtk dan per sesi 15 dtk.
 * - Dedupe memakai kunci stabil (`turn:<id>` / `run:<id>`); notifikasi yang
 *   terlewat karena cooldown dibuang, bukan dikirim terlambat.
 */
export function planTurnToasts(input: {
  turns: readonly TurnOutcomeItem[]
  focused: boolean
  activeSid?: string
  enabled: boolean
  pausedUntil?: number | null
  now: number
  state: TurnNotifyState
}): { toasts: TurnOutcomeItem[]; state: TurnNotifyState } {
  const seen: TurnNotifyState["seen"] = { ...input.state.seen }
  const state: TurnNotifyState = { seen, lastAnyAt: input.state.lastAnyAt }
  const paused = typeof input.pausedUntil === "number" && input.pausedUntil > input.now
  if (!input.enabled || paused || input.turns.length === 0) return { toasts: [], state }

  const valid = input.turns
    .filter((item) => Boolean(item.sid) && Boolean(item.key))
    .filter((item) => !(input.focused && item.sid === input.activeSid))
  const candidate = valid.find((item) => seen[item.sid]?.key !== item.key)

  let picked: TurnOutcomeItem | null = null
  if (candidate) {
    const prev = seen[candidate.sid]
    const globalOk = input.now - input.state.lastAnyAt >= TURN_GLOBAL_COOLDOWN_MS
    const sessionOk = !prev || input.now - prev.at >= TURN_PER_SESSION_COOLDOWN_MS
    if (globalOk && sessionOk) picked = candidate
  }

  // Tandai semua yang terlihat supaya hasil lama tidak muncul terlambat;
  // `at` hanya maju saat toast benar-benar dikirim (cooldown tetap adil).
  for (const item of valid) {
    seen[item.sid] = { key: item.key, at: seen[item.sid]?.at ?? 0 }
  }
  if (!picked) return { toasts: [], state }
  seen[picked.sid] = { key: picked.key, at: input.now }
  state.lastAnyAt = input.now
  return { toasts: [picked], state }
}

export type SessionStatusMarker = "question" | "failed" | "completed"

/**
 * Penanda status satu baris sesi. Prioritas: pertanyaan (perlu jawaban) >
 * gagal > selesai. Approval tertunda tidak masuk sini — itu sudah punya titik
 * badge sendiri dan bisa kedaluwarsa.
 */
export function sessionStatusMarker(input: {
  askPending: boolean
  outcome: "completed" | "failed" | null
}): SessionStatusMarker | null {
  if (input.askPending) return "question"
  if (input.outcome === "failed") return "failed"
  if (input.outcome === "completed") return "completed"
  return null
}
