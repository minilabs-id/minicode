// Sumber tunggal budget ukuran paket (dipakai `scripts/pack-check.ts` dan `test/pack-integrity.test.ts`).
// Satuan: KiB (1 KiB = 1024 byte), diukur dari `unpackedSize` `npm pack --dry-run --json`.
// Budget 5.800 KiB berfungsi sebagai alarm regresi agar test/artefak/node_modules tak ikut terkemas.
// [Re-baseline 5.500 -> 5.800 KiB, disetujui pemilik 2026-12-04, rilis v0.53.4]
// Bukti: paket v0.53.3 sudah 5.469,5 KiB; pertumbuhan sah v0.53.4 (ketahanan jaringan/outage,
// ergonomi composer, tabel markdown adaptif, hardening sesi/rewind, ketahanan LLM compaction,
// serta sinkronisasi dokumen) membawa aktual ke 5.569 KB (352 file; 22/23 cek pack lulus;
// tanpa node_modules/test/artefak/rahasia). Memberi margin ~231 KiB agar alarm regresi tetap ketat.
export const PACK_SIZE_BUDGET_KIB = 5800

/**
 * True bila ukuran paket (KiB) masih di dalam budget.
 *
 * Ketat (`<`, bukan `<=`): paket tepat di batas dianggap melimpah, supaya
 * batas berarti "di bawah N" dan tidak ada dua angka yang sama dengan dua
 * makna.
 */
export function withinSizeBudget(
  unpackedKb: number,
  budgetKb: number = PACK_SIZE_BUDGET_KIB,
): boolean {
  return unpackedKb < budgetKb
}
