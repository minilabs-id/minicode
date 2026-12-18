// Ringkasan kesehatan sesi untuk tab Status Settings.
//
// Semua fungsi di sini murni (tanpa DOM) supaya layar, teks diagnostik yang
// disalin, dan unit test memakai satu sumber yang sama. Wording sengaja
// menyebut keadaan apa adanya: daemon mati/terputus, sesi dipantau CLI, kernel
// belum mount, dan turn yang masih berjalan adalah empat hal berbeda.
import type {
  DesktopDaemonInfo,
  DesktopLang,
  DesktopLiveSummary,
  DesktopReadOnlyWatchDto,
} from "../shared/rpc.ts"
import { formatElapsed } from "./store.ts"

export type StatusLevel = "ok" | "warn" | "err"

export interface StatusHealthRow {
  key: string
  value: string
  level: StatusLevel
}

export interface StatusHealthView {
  daemon: StatusHealthRow
  watch: StatusHealthRow
  kernel: StatusHealthRow
  turn: StatusHealthRow
  queue: StatusHealthRow
  lastError: StatusHealthRow
  /** Urutan tampil di kartu Kesehatan. */
  rows: StatusHealthRow[]
}

/** Batas baris tugas yang ditampilkan; sisanya diringkas menjadi satu baris. */
export const STATUS_TASK_LIMIT = 10

/**
 * Label status tugas kernel. Status mentah kernel berbahasa Inggris
 * (`in_progress`), sementara UI berbahasa Indonesia — tanpa pemetaan ini tabel
 * Status mencampur dua bahasa di satu kolom.
 */
export function taskStatusLabel(status: string, lang: DesktopLang): string {
  const isEn = lang === "en"
  switch (status.trim().toLowerCase()) {
    case "pending":
      return isEn ? "waiting" : "menunggu"
    case "in_progress":
    case "in-progress":
    case "active":
    case "running":
      return isEn ? "in progress" : "dikerjakan"
    case "completed":
    case "done":
      return isEn ? "done" : "selesai"
    case "blocked":
      return isEn ? "blocked" : "terblokir"
    case "cancelled":
    case "canceled":
      return isEn ? "cancelled" : "dibatalkan"
    case "failed":
      return isEn ? "failed" : "gagal"
    default:
      return status.trim() || (isEn ? "unknown" : "tidak diketahui")
  }
}

/** Judul kartu tugas yang jujur saat daftar dipotong. */
export function statusTaskTitle(total: number, shown: number, lang: DesktopLang): string {
  const isEn = lang === "en"
  const base = isEn ? "Tasks" : "Tugas"
  if (total > shown) {
    return isEn ? `${base} (${shown} of ${total})` : `${base} (${shown} dari ${total})`
  }
  return `${base} (${total})`
}

function daemonRow(input: {
  daemon: DesktopDaemonInfo | null
  isEn: boolean
}): StatusHealthRow {
  const { daemon, isEn } = input
  if (!daemon) {
    return { key: "daemon", value: isEn ? "unknown" : "tidak diketahui", level: "warn" }
  }
  if (!daemon.alive) {
    const reason = daemon.reason ? ` · ${daemon.reason}` : ""
    return { key: "daemon", value: `${isEn ? "stopped" : "mati"}${reason}`, level: "err" }
  }
  if (!daemon.connected) {
    const tail = daemon.reconnectExhausted
      ? isEn
        ? " · reconnect gave up"
        : " · reconnect menyerah"
      : ""
    return { key: "daemon", value: `${isEn ? "disconnected" : "terputus"}${tail}`, level: "err" }
  }
  const parts = [isEn ? "connected" : "terhubung"]
  if (daemon.pid) parts.push(`pid ${daemon.pid}`)
  if (daemon.port) parts.push(`port ${daemon.port}`)
  return { key: "daemon", value: parts.join(" · "), level: "ok" }
}

function watchRow(input: {
  watch: DesktopReadOnlyWatchDto | null
  isEn: boolean
}): StatusHealthRow {
  const { watch, isEn } = input
  if (!watch) return { key: "watch", value: "—", level: "ok" }
  if (watch.mode === "cli-active") {
    const pid = watch.pid ? ` · pid ${watch.pid}` : ""
    return {
      key: "watch",
      value: `${isEn ? "CLI holds this session" : "CLI memegang sesi"}${pid}`,
      level: "warn",
    }
  }
  const sid = watch.busySid ? ` · ${watch.busySid.slice(0, 8)}` : ""
  return {
    key: "watch",
    value: `${isEn ? "Daemon busy with another session" : "Daemon sibuk sesi lain"}${sid}`,
    level: "warn",
  }
}

function turnRow(input: {
  live: DesktopLiveSummary | null
  now: number
  isEn: boolean
}): StatusHealthRow {
  const status = input.live?.runState.status ?? null
  if (!status) return { key: "turn", value: input.isEn ? "idle" : "menganggur", level: "ok" }
  if (status === "RUNNING") {
    const startedAt = input.live?.runState.startedAt
    const tail =
      typeof startedAt === "number" && startedAt > 0
        ? ` · ${formatElapsed(input.now - startedAt)}`
        : ""
    return { key: "turn", value: `${input.isEn ? "running" : "berjalan"}${tail}`, level: "ok" }
  }
  const map: Record<string, { id: string; en: string }> = {
    COMPLETED: { id: "selesai", en: "completed" },
    FAILED: { id: "gagal", en: "failed" },
    INTERRUPTED: { id: "dihentikan", en: "interrupted" },
  }
  const label = map[status] ? (input.isEn ? map[status].en : map[status].id) : status
  return { key: "turn", value: label, level: status === "FAILED" ? "err" : "ok" }
}

function queueRow(input: {
  approvals: number
  asks: number
  isEn: boolean
}): StatusHealthRow {
  const total = input.approvals + input.asks
  if (total <= 0) return { key: "queue", value: "—", level: "ok" }
  const parts: string[] = []
  if (input.approvals > 0) {
    parts.push(`${input.approvals} ${input.isEn ? "approval" : "izin"}`)
  }
  if (input.asks > 0) parts.push(`${input.asks} ${input.isEn ? "question" : "pertanyaan"}`)
  return { key: "queue", value: parts.join(" · "), level: "warn" }
}

/**
 * Susun kartu Kesehatan: lima baris keadaan + kesalahan terakhir.
 * `now` diinjeksi supaya durasi turn bisa diuji tanpa jam sungguhan.
 */
export function resolveStatusHealth(input: {
  daemon: DesktopDaemonInfo | null
  live: DesktopLiveSummary | null
  readOnlyWatch: DesktopReadOnlyWatchDto | null
  /** true = kernel belum mount (peek/meta parsial) — angka & tugas belum ada. */
  kernelPartial: boolean
  pendingApprovals: number
  pendingAsks: number
  lastError: { message: string; hint?: string } | null
  lang: DesktopLang
  now?: number
}): StatusHealthView {
  const isEn = input.lang === "en"
  const now = input.now ?? Date.now()
  const daemon = daemonRow({ daemon: input.daemon, isEn })
  const watch = watchRow({ watch: input.readOnlyWatch, isEn })
  const kernel: StatusHealthRow = input.kernelPartial
    ? {
        key: "kernel",
        value: isEn ? "not loaded (preview)" : "belum termuat (pratinjau)",
        level: "warn",
      }
    : { key: "kernel", value: isEn ? "loaded" : "termuat", level: "ok" }
  const turn = turnRow({ live: input.live, now, isEn })
  const queue = queueRow({
    approvals: input.pendingApprovals,
    asks: input.pendingAsks,
    isEn,
  })
  const lastError: StatusHealthRow = input.lastError
    ? {
        key: "last-error",
        value: input.lastError.hint
          ? `${input.lastError.message} — ${input.lastError.hint}`
          : input.lastError.message,
        level: "warn",
      }
    : { key: "last-error", value: "—", level: "ok" }
  return {
    daemon,
    watch,
    kernel,
    turn,
    queue,
    lastError,
    rows: [daemon, watch, kernel, turn, queue, lastError],
  }
}

/** Status satu server MCP untuk baris kartu "Alat & server" di tab Status. */
export interface McpServerStatusView {
  id: string
  command: string
  value: string
  level: StatusLevel
}

/**
 * Gabungkan server MCP yang dikonfigurasi dengan status koneksi terakhir dari
 * daemon. Server yang belum punya catatan koneksi ditampilkan jujur sebagai
 * "belum terhubung" (warn), bukan dihilangkan. Murni agar mudah diuji.
 */
export function resolveMcpServersView(input: {
  configured: ReadonlyArray<{ id: string; command: string }>
  statuses?: ReadonlyArray<{
    id: string
    state: "connected" | "failed"
    tools: number
    kind?: string
    reused?: boolean
    extra?: string
    error?: string
  }>
  lang: DesktopLang
}): McpServerStatusView[] {
  const isEn = input.lang === "en"
  const byId = new Map((input.statuses ?? []).map((s) => [s.id, s]))
  const ordered = [...input.configured]
  const known = new Set(ordered.map((m) => m.id))
  for (const s of input.statuses ?? []) {
    if (!known.has(s.id)) {
      ordered.push({ id: s.id, command: "" })
      known.add(s.id)
    }
  }
  return ordered.map((m) => {
    const s = byId.get(m.id)
    if (!s) {
      return {
        id: m.id,
        command: m.command,
        value: isEn ? "not connected yet" : "belum terhubung",
        level: "warn" as const,
      }
    }
    if (s.state === "connected") {
      const parts = [
        isEn ? "connected" : "terhubung",
        s.kind ? s.kind : null,
        `${s.tools} ${s.tools === 1 ? "tool" : "tools"}`,
        s.extra ? s.extra : null,
        s.reused ? (isEn ? "reused" : "dipakai ulang") : null,
      ].filter((p): p is string => Boolean(p))
      return { id: m.id, command: m.command, value: parts.join(" · "), level: "ok" as const }
    }
    return {
      id: m.id,
      command: m.command,
      value: `${isEn ? "failed" : "gagal"}: ${s.error ?? (isEn ? "unknown error" : "kesalahan tak diketahui")}`,
      level: "err" as const,
    }
  })
}
