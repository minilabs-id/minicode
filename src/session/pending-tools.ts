// [Fase 1 / LOOP-INV-06, LOOP-INV-10] Pelacakan operasi tool yang SEDANG
// berjalan, dipersistensikan ke `runs.pending_tool_ids`.
//
// Masalah yang ditutup: setelah proses mati mendadak (SIGKILL), runtime tidak
// punya daftar tool mana yang sedang berjalan. `setRunPendingTools` sudah ada
// sejak P2.6 tetapi **dormant** (nol pemanggil), sehingga kolomnya selalu
// `'[]'` dan recovery hanya bisa menebak dari jurnal mutasi (yang bahkan tidak
// mencatat tool read-only).
//
// Kontrak modul ini:
//
//   1. SINKRON & DURABLE. `setRunPendingTools` adalah tulis SQLite sinkron;
//      `beginToolInFlight` memanggilnya dan baru kembali setelah baris
//      ter-update. Pemanggil (event `execution:started`, yang di-emit kernel
//      SEBELUM `tool.execute`) karena itu menjamin entri sudah di disk sebelum
//      efek samping apa pun terjadi.
//   2. TIDAK PERNAH MENGGAGALKAN TOOL. Kegagalan persist (mis. baris run sudah
//      hilang karena sesi dihapus) adalah degradasi yang dilaporkan ke stderr,
//      bukan alasan membatalkan pekerjaan yang sudah lolos policy. Bukti
//      hilang lebih baik daripada tool yang tiba-tiba ditolak.
//   3. HANYA SATU RUN AKTIF per proses. CLI menjalankan satu turn pada satu
//      waktu; run id di-set saat run dibuat dan dilepas saat run terminal.
//      Tanpa run (sesi anak/legacy), modul ini no-op — bukan menebak run id.
//   4. Bukti sengaja TIDAK dibersihkan saat proses mati. `clearPendingTools`
//      hanya dipanggil pada akhir run yang benar-benar selesai; jalur
//      INTERRUPTED/FAILED membiarkan daftar menggantung sebagai bukti
//      forensik bahwa operasi itu berstatus UNKNOWN.

import { setRunPendingTools } from "./persistence.ts"

const DEFAULT_SCOPE = "__default__"

interface PendingRunSlot {
  runId: string | null
  cwd: string | undefined
  inFlight: Set<string>
}

const slots = new Map<string, PendingRunSlot>()

function getOrCreateSlot(scopeKey = DEFAULT_SCOPE): PendingRunSlot {
  const key = scopeKey || DEFAULT_SCOPE
  let slot = slots.get(key)
  if (!slot) {
    slot = { runId: null, cwd: undefined, inFlight: new Set<string>() }
    slots.set(key, slot)
  }
  return slot
}

/** [Fase 1] Ikat pelacakan ke run yang sedang aktif (atau lepaskan dengan null). */
export function setPendingToolsRun(
  runId: string | null,
  cwd?: string,
  scopeKey = DEFAULT_SCOPE,
): void {
  const key = scopeKey || DEFAULT_SCOPE
  if (runId === null) {
    const existing = slots.get(key)
    if (existing) {
      existing.runId = null
      existing.cwd = cwd
      if (key !== DEFAULT_SCOPE) slots.delete(key)
    }
    return
  }
  const slot = getOrCreateSlot(key)
  slot.runId = runId
  slot.cwd = cwd
  // Run baru selalu mulai dari himpunan kosong: sisa run sebelumnya bukan
  // miliknya, dan membawanya akan mengarang bukti in-flight.
  slot.inFlight.clear()
}

/** Snapshot ID yang sedang berjalan (urut stabil, untuk asersi/test). */
export function pendingToolsSnapshot(scopeKey = DEFAULT_SCOPE): readonly string[] {
  const slot = slots.get(scopeKey || DEFAULT_SCOPE)
  return slot ? [...slot.inFlight].sort() : []
}

/** Nol-kan state proses (hermetic test). */
export function resetPendingToolsForTests(): void {
  slots.clear()
}

function persistSlot(slot: PendingRunSlot): void {
  if (slot.runId === null) return
  try {
    setRunPendingTools(slot.runId, [...slot.inFlight].sort(), slot.cwd)
  } catch (e) {
    // Degradasi-diam yang terlihat: tool tetap jalan, tapi kehilangan bukti
    // in-flight run ini. Dicatat supaya tidak menjadi kebohongan pasif.
    process.stderr.write(
      `[warn] pending_tools persist failed (run ${slot.runId}): ${(e as Error).message}\n`,
    )
  }
}

/**
 * Catat tool sebagai in-flight SEBELUM efeknya. Durable saat kembali karena
 * `setRunPendingTools` sinkron.
 */
export function beginToolInFlight(toolCallId: string, scopeKey = DEFAULT_SCOPE): void {
  const slot = slots.get(scopeKey || DEFAULT_SCOPE)
  if (!slot || slot.runId === null || toolCallId === "") return
  if (slot.inFlight.has(toolCallId)) return
  slot.inFlight.add(toolCallId)
  persistSlot(slot)
}

/** Lepas tool dari himpunan in-flight setelah selesai (sukses/gagal/cancel). */
export function endToolInFlight(toolCallId: string, scopeKey = DEFAULT_SCOPE): void {
  const slot = slots.get(scopeKey || DEFAULT_SCOPE)
  if (!slot || toolCallId === "") return
  if (!slot.inFlight.delete(toolCallId)) return
  persistSlot(slot)
}

/**
 * Bersihkan daftar pada run yang berakhir NORMAL. Untuk INTERRUPTED/FAILED
 * sengaja TIDAK dipanggil: daftar yang menggantung adalah bukti.
 */
export function clearPendingTools(scopeKey = DEFAULT_SCOPE): void {
  const slot = slots.get(scopeKey || DEFAULT_SCOPE)
  if (!slot) return
  slot.inFlight.clear()
  persistSlot(slot)
}
