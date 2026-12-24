// Token gerak bersama CSS <-> JS. Nilai fallback wajib sama dengan :root di
// styles.css; test kontrak menjaga keduanya tidak drift saat tuning berikutnya.

export type MotionTokens = {
  instantMs: number
  fastMs: number
  smoothMs: number
  exitMs: number
  splashMs: number
  easeOut: string
  easeMorph: string
}

export const FALLBACK_MOTION_TOKENS: MotionTokens = {
  instantMs: 90,
  fastMs: 140,
  smoothMs: 200,
  exitMs: 160,
  splashMs: 220,
  easeOut: "cubic-bezier(0.22, 1, 0.36, 1)",
  easeMorph: "cubic-bezier(0.4, 0, 0.2, 1)",
}

/** Parse `90ms`, `0.2s`, atau angka polos dari custom property CSS. */
export function parseCssTimeMs(raw: string | undefined | null, fallbackMs: number): number {
  const text = (raw ?? "").trim().toLowerCase()
  if (!text) return fallbackMs
  const match = /^(-?\d+(?:\.\d+)?)(ms|s)?$/.exec(text)
  if (!match) return fallbackMs
  const value = Number(match[1])
  if (!Number.isFinite(value)) return fallbackMs
  const ms = match[2] === "s" ? value * 1000 : value
  return Number.isFinite(ms) && ms >= 0 ? ms : fallbackMs
}

/** Resolusi token dari pembaca custom property (mis. getComputedStyle). */
export function resolveMotionTokens(read: (name: string) => string): MotionTokens {
  const readValue = (name: string, fallback: string): string => {
    const value = (read(name) ?? "").trim()
    return value || fallback
  }
  return {
    instantMs: parseCssTimeMs(readValue("--dur-instant", ""), FALLBACK_MOTION_TOKENS.instantMs),
    fastMs: parseCssTimeMs(readValue("--dur-fast", ""), FALLBACK_MOTION_TOKENS.fastMs),
    smoothMs: parseCssTimeMs(readValue("--dur-smooth", ""), FALLBACK_MOTION_TOKENS.smoothMs),
    exitMs: parseCssTimeMs(readValue("--dur-exit", ""), FALLBACK_MOTION_TOKENS.exitMs),
    splashMs: parseCssTimeMs(readValue("--dur-splash", ""), FALLBACK_MOTION_TOKENS.splashMs),
    easeOut: readValue("--ease-out", FALLBACK_MOTION_TOKENS.easeOut),
    easeMorph: readValue("--ease-morph", FALLBACK_MOTION_TOKENS.easeMorph),
  }
}

/**
 * Budget frame streaming adaptif: biaya render > 8ms menaikkan gap minimum
 * (16–48ms) agar frame tidak menumpuk; frame ringan (<5ms) menurunkan gap
 * perlahan sampai nol kembali. Menjaga hasil akhir tetap sama, hanya pacing.
 */
export function nextLiveRenderMinGapMs(costMs: number, prevGapMs: number): number {
  if (!Number.isFinite(costMs) || costMs < 0) return prevGapMs
  if (costMs > 8) return Math.min(48, Math.max(16, Math.ceil(costMs * 1.5)))
  if (costMs < 5 && prevGapMs > 0) return Math.max(0, prevGapMs - 8)
  return prevGapMs
}
