// Sumber tunggal budget ukuran paket (dipakai `scripts/pack-check.ts` dan `test/pack-integrity.test.ts`).
// Satuan: KiB (1 KiB = 1024 byte), diukur dari `unpackedSize` `npm pack --dry-run --json`.
// Budget berfungsi sebagai alarm regresi agar test/artefak/node_modules tak ikut terkemas.
// [Re-baseline 5.800 -> 6.000 KiB, disetujui pemilik 2026-12-09, rilis v0.70.5]
// Bukti: paket v0.70.4 sudah 5.721 KiB; pertumbuhan sah v0.70.5 (Single-Engine CLI-Desktop sync:
// `cli/daemon-tui-session.ts` +58 KiB, `src/daemon/launcher.ts` +14 KiB, kontrol interaktif &
// ketahanan daemon/checkpoint/provider) membawa aktual ke 5.902 KiB (360 file; 22/23 cek pack
// lulus; tanpa node_modules/test/artefak/rahasia).
// [Re-baseline 6.000 -> 6.200 KiB, disetujui pemilik 2026-12-11, rilis v0.81.0]
// Bukti: kandidat v0.81.0 aktual 6.006 KiB (364 file) — pertumbuhan sah (warm system prompt/repo-map,
// drain-grace eksekutor paralel, kunci state kritis, sinkronisasi CLI-daemon) seluruhnya source
// runtime tanpa artefak. Margin ~194 KiB di atas aktual.
// [Re-baseline 6.200 -> 6.400 KiB, disetujui pemilik 2026-12-20, rilis v0.91.0]
// Bukti: kandidat v0.90.0 6.192 KiB; pertumbuhan sah v0.91.0 (auto-continue step limit:
// `cli/setup.ts`, `src/presentation/*`, `src/session/*`; sinkronisasi docs + CHANGELOG)
// membawa aktual ke 6.213 KiB (370 file; tanpa node_modules/test/artefak/rahasia).
// Margin ~187 KiB di atas aktual.
export const PACK_SIZE_BUDGET_KIB = 6400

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
