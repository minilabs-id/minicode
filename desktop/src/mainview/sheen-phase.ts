// Fase kilau judul sesi per `sid`.
//
// Semua baris "running" memakai animasi kilau yang sama. Bila semuanya mulai di
// fase 0, sapuan terjadi serentak dan terlihat seperti seluruh daftar berkedip
// bersamaan. Offset di sini deterministik dari `sid` (stabil walau baris
// dirender ulang oleh polling), tersebar pada satu siklus penuh.

/** Durasi siklus kilau (detik) — harus sama dengan `animation` di styles.css. */
export const SHEEN_CYCLE_SECONDS = 2.4

/** Hash FNV-1a 32-bit: sebaran merata walau `sid` hanya beda di digit terakhir. */
function hashSid(sid: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < sid.length; i++) {
    h ^= sid.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return h >>> 0
}

/** Offset fase dalam detik, selalu di dalam [0, SHEEN_CYCLE_SECONDS). */
export function sheenDelaySeconds(sid: string, cycleSeconds = SHEEN_CYCLE_SECONDS): number {
  const cycle = cycleSeconds > 0 ? cycleSeconds : SHEEN_CYCLE_SECONDS
  const steps = Math.max(1, Math.round(cycle * 1000))
  const seconds = (hashSid(sid) % steps) / 1000
  return seconds >= cycle ? 0 : seconds
}

/** Nilai siap pakai untuk atribut `style` judul sesi (delay negatif = fase maju). */
export function sheenDelayStyle(sid: string): string {
  return `animation-delay:-${sheenDelaySeconds(sid).toFixed(2)}s`
}
