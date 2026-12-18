// Metrik Fase 6 (P3 peek): angka nyata untuk memutuskan default flag.
//
// Opt-in lewat `MINICODE_DESKTOP_METRICS=1` supaya jalur boot produksi tidak
// menambah IO. Ditulis JSONL ke `<MINICODE_HOME|~>/.minicode/desktop-metrics.jsonl`
// karena stdout proses Electrobun tidak praktis diambil saat QA. Setiap tulis
// dibungkus try/catch: metrik tidak boleh menggagalkan boot atau aksi user.
import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

export type DesktopPhase = "idle" | "peek" | "live"

export type DesktopMetricEntry =
  | { metric: "boot_ms"; ms: number; phase: DesktopPhase; sid?: string }
  | {
      metric: "peek_ms"
      ms: number
      sid?: string
      messages?: number
      /** Pecahan biaya: baca sidebar, proyeksi sesi, lalu meta+DTO. */
      snapshotMs?: number
      sessionMs?: number
      stateMs?: number
    }
  | { metric: "spawn_reason"; reason: string; ms?: number }
  | { metric: "phase_transition"; from: DesktopPhase; to: DesktopPhase; reason: string }
  | {
      /** Pindah sesi lewat sidebar (bukan boot): pecahan biaya per tahap. */
      metric: "switch_ms"
      ms: number
      sid: string
      /** `session.open` (resume/mount kernel; 0 bila sesi sudah ter-mount). */
      openMs: number
      /** `session.history` + meta + daftar sesi (paralel). */
      stateMs: number
      /** Jumlah pesan/turn yang ikut dikirim ke renderer (indikasi volume). */
      messages: number
      turns: number
    }

const MAX_BYTES = 1_000_000
const ROTATE_CHECK_EVERY = 64

/** Dibaca per panggilan (bukan saat import) agar test bisa menyalakan flag. */
export function desktopMetricsEnabled(): boolean {
  const raw = (process.env.MINICODE_DESKTOP_METRICS ?? "").trim().toLowerCase()
  return raw === "1" || raw === "true"
}

export function desktopMetricsPath(): string {
  const base = process.env.MINICODE_HOME?.trim() || homedir()
  return join(base, ".minicode", "desktop-metrics.jsonl")
}

/** Bulatkan ke 0,1 ms: presisi cukup, ukuran log tetap kecil. */
export function roundMetricMs(ms: number): number {
  return Math.round(Math.max(0, ms) * 10) / 10
}

let appendCount = 0

export function recordDesktopMetric(entry: DesktopMetricEntry): void {
  if (!desktopMetricsEnabled()) return
  try {
    const file = desktopMetricsPath()
    mkdirSync(dirname(file), { recursive: true })
    // Rotasi murah: berkas diagnostik tidak tumbuh tanpa batas. `statSync`
    // gagal saat berkas belum ada — jangan sampai itu membatalkan append.
    if (appendCount % ROTATE_CHECK_EVERY === 0) {
      try {
        if (statSync(file).size > MAX_BYTES) renameSync(file, `${file}.1`)
      } catch {}
    }
    appendFileSync(file, `${JSON.stringify({ ts: Date.now(), ...entry })}\n`, "utf8")
    appendCount++
  } catch {
    // Diagnostik saja: kegagalan tulis tidak boleh terlihat sebagai error app.
  }
}

/** Baca balik JSONL untuk test/harness audit. Baris rusak dilewati. */
export function readDesktopMetrics(
  file: string = desktopMetricsPath(),
): Array<Record<string, unknown>> {
  try {
    const rows: Array<Record<string, unknown>> = []
    for (const line of readFileSync(file, "utf8").split("\n")) {
      if (!line.trim()) continue
      try {
        const parsed: unknown = JSON.parse(line)
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          rows.push(parsed as Record<string, unknown>)
        }
      } catch {}
    }
    return rows
  } catch {
    return []
  }
}
