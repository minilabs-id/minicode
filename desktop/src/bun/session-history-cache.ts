// Cache histori sesi di main process untuk pindah-sesi bolak-balik.
//
// `session.history` (daemon) membaca ulang seluruh pesan sesi + sanitasi tiap
// pesan + transfer JSON besar ke renderer. Untuk sesi panjang itu mahal dan
// terjadi setiap klik sidebar. Cache ini hanya dipakai bila stempel sesi
// (`updatedAt` + `turnCount`) sama dengan daftar sesi terbaru — artinya tidak
// ada turn baru — sehingga isi histori identik.

import type {
  DesktopHistoryWindowDto,
  DesktopLiveSummary,
  DesktopSessionStateDto,
} from "../shared/rpc.ts"

export interface SessionHistoryEntry {
  at: number
  /** Stempel sesi saat entri dibuat (dari daftar sesi). */
  updatedAt: number
  turnCount: number
  messages: DesktopSessionStateDto["messages"]
  turns: DesktopSessionStateDto["turns"]
  usageSummary: DesktopSessionStateDto["usageSummary"]
  /** `live` hasil `session.history` (berisi approval/ask terbuka saat itu). */
  live?: DesktopLiveSummary
  historyWindow?: DesktopHistoryWindowDto
}

export interface SessionStamp {
  updatedAt?: number
  turnCount?: number
}

export function historyCacheKey(poolKey: string, sid: string): string {
  return `${poolKey}\u0000${sid}`
}

/**
 * Boleh pakai cache hanya bila stempel sama DAN entri belum terlalu tua.
 * Tanpa stempel (daftar sesi belum dimuat) cache tidak dipakai: lebih baik
 * lambat satu kali daripada menampilkan histori yang salah.
 */
export function canReuseHistory(
  entry: SessionHistoryEntry | undefined,
  stamp: SessionStamp | null,
  now: number,
  ttlMs = 5 * 60_000,
): entry is SessionHistoryEntry {
  if (!entry || !stamp) return false
  if (now - entry.at > ttlMs) return false
  if (typeof stamp.updatedAt !== "number" || typeof stamp.turnCount !== "number") return false
  return entry.updatedAt === stamp.updatedAt && entry.turnCount === stamp.turnCount
}

/** Batasi jumlah entri: cukup untuk beberapa sesi yang sering dibolak-balik. */
export function trimHistoryCache<T>(cache: Map<string, T>, max = 6): void {
  while (cache.size > max) {
    const oldest = cache.keys().next()
    if (oldest.done) return
    cache.delete(oldest.value)
  }
}
