// Statistik bench yang murni + bisa diuji tanpa menjalankan runner.
//
// KENAPA dipisah: `bench/runner.ts` punya side effect di top level (argumen
// dibaca, sesi dibuat). Mengimpor runner dari test akan menjalankan bench.
// Rumus median juga dulu salah untuk n genap: `sort()[floor(n/2)]` mengambil
// elemen ATAS, sehingga `--runs 2` melaporkan angka maksimum sebagai "median".
// Perilaku itu membuat angka token/durasi bias ke atas saat dikutip.

/** Median sebenarnya: rata-rata dua nilai tengah bila panjang genap. */
export function median(values: readonly number[]): number {
  if (values.length === 0) return 0
  const sorted = values.slice().sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  if (sorted.length % 2 === 1) return sorted[mid]!
  return (sorted[mid - 1]! + sorted[mid]!) / 2
}

/** Median satu kolom numerik dari hasil per-task (abaikan nilai non-angka). */
export function medianOf(
  results: readonly Record<string, unknown>[],
  key: string,
  fallback = 0,
): number {
  const nums = results
    .map((r) => r[key])
    .filter((v): v is number => typeof v === "number" && Number.isFinite(v))
  return nums.length === 0 ? fallback : median(nums)
}
