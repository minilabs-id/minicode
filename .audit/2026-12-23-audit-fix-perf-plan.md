# Audit performa & efisiensi — perbaikan (2026-12-23)

Lingkup: TUI Transcript, streaming Markdown Desktop, reducer presentasi, dan
hot path ketikan TUI. Tidak ada gate penuh yang dijalankan; verifikasi berupa
`tsc`, `lint`, test terarah, probe bench, dan smoke WebView terisolasi.

## Temuan & perbaikan

1. **TUI Transcript — streaming fence & baris tunggal raksasa O(n²)**
   - `findSafePendingSplit` menolak split di dalam fence, sehingga seluruh
     pending diparse/dinormalisasi ulang tiap delta. Baris tunggal >16 KB juga
     diproyeksikan ulang penuh tiap frame.
   - Split sekarang boleh di batas baris dalam fence; prefix menyimpan state
     `FenceCursor`, tail/delta dirender dengan state fence terbuka.
   - `formatAssistantSpacing` dan `parseMarkdownBlocks` menerima `initialFence`
     agar isi kode (termasuk baris mirip tabel) tetap literal.
   - Baris tunggal raksasa memakai jendela pratinjau ekor 8 KB; teks penuh tetap
     di `pending` dan tampil utuh setelah commit.

2. **Desktop streaming — fence kode O(n²)**
   - Selama fence belum ditutup, `splitCompletedMarkdownPrefix` mengembalikan
     null; setiap delta me-render/highlight ulang entire code dan mengganti DOM.
   - Modul `desktop/src/mainview/streaming-md.ts` mendeteksi fence terbuka,
     meng-cache prefix blok selesai, meng-highlight baris selesai sekali, dan
     menambal DOM (`[data-md-code-done]` append, `[data-md-code-live]` update).
   - Tombol salin fence streaming membaca teks dari `pre code` saat diklik;
     setelah fence ditutup, render final kembali memakai blok ter-highlight
     penuh dengan `data-copy-text`.

3. **Reducer presentasi — ringkasan turn O(n²) & bucket aktivitas**
   - `refreshTurnSummary` memindai seluruh aktivitas turn tiap event terminal
     (5000 tool event ~215 ms), dan bucket `byTurn` array melakukan
     `splice`/`indexOf` O(n) saat eviction.
   - Ditambahkan cache agregat ringkasan per turn yang disinkronkan saat
     aktivitas tambah/ubah/evict/force-close/rebuild; `deriveTurnSummary` tetap
     murni untuk pemanggil langsung. Bucket indeks aktivitas memakai `Set`.
   - Test regresi membandingkan ringkasan inkremental dengan `deriveTurnSummary`
     setelah update receipt dan eviction.

4. **Hot path ketikan TUI**
   - `activeSuggestions` menyegmentasi grapheme seluruh baris tiap ketikan
     walau tidak ada `@`; callback hints juga memanggil `toGraphemes(line).length`.
   - Guard `line.includes("@")`, pakai `pointLength`, dan tambah fast path ASCII
     di `pointLength`/`unitIndex`/`insertAt`/`deletePrevUnit`.

## Hasil ukur (sebelum → sesudah, mesin sama)

- TUI Transcript 500 KB, 489 frame stream+paint:
  - fence: **11.0 dtk → ~0.64–0.74 dtk**
  - satu baris raksasa: **37.7 dtk → ~1.1–1.5 dtk**
- Desktop segmentasi streaming 300 KB, 300 frame:
  - fence: **~7.8 dtk → ~0.41 dtk**
  - fence satu baris: ~0.03 dtk; prosa+fence: ~0.32 dtk
- `bench-render`: `reducer / 5000 tool events` p50 **~215 ms → ~34 ms**
- `bench-typing`:
  - `applyKey char · prompt 5000` → ~10.2 µs (dari ~58 µs)
  - `applyKey char · prompt 200` → ~1.3 µs (dari ~4.4 µs)
  - burst 500 karakter tanpa bracketed paste → ~12.3 ms (dari ~19.4 ms)

## Verifikasi

- `bun x tsc --noEmit` (root dan desktop): bersih.
- `bun run lint`: 987 file bersih.
- Test terarah root (perf, transcript, tui, presentation, prompt-engine):
  346 pass / 0 fail.
- Suite Desktop penuh: 358 pass / 0 fail.
- Smoke WebView2 Desktop terisolasi dengan fake provider streaming fence panjang:
  `doneLen` tumbuh 621 → 30720, `liveLen` aktif, satu `.assistant-md`, setelah
  selesai marker stream hilang, kode final 31169 karakter utuh, heading benar,
  tanpa error/toast. Semua proses/berkas sementara sudah dibersihkan.

## Catatan sisa

- Prosa non-fence satu baris sangat panjang di Desktop masih memakai render
  Markdown penuh per delta; sengaja tidak diubah karena memotong tampilan
  mengubah perilaku UI yang terlihat (perlu keputusan pemilik).
