# Plan perbaikan audit UI/turn/render/performa — 2026-12-23

1. **Desktop attempt rollback**: teruskan `minicode:attempt` sebagai live delta
   `attempt` (daemon → Desktop), flush delta tertunda sebelum event attempt, lalu
   rollback segmen teks/thinking Desktop ke snapshot saat attempt `started`.
   Test regresi store: partial attempt invalidated tidak tersisa setelah turn gagal.
2. **Streaming TUI O(N²) + CRLF**: perbaiki `findSafePendingSplit` agar memakai
   offset baris mentah (LF/CRLF benar) dan perluas prefix cache secara inkremental
   (render hanya blok baru, bukan seluruh prefix tiap 4KB). Tambah test/bench
   perbandingan output incremental vs full + probe CRLF.
3. **Render Markdown Desktop**: ganti bypass cache >48k dengan cache LRU berbatas
   karakter; streaming tail memakai cache prefix per-segmen yang bertambah
   inkremental serta struktur DOM `prefix + [data-md-tail]` yang dipatch di tempat
   (hanya tailor/block baru, bukan outerHTML seluruh jawaban).
4. **Footer layout thrash**: hapus pembacaan `elFooter.clientWidth` dari
   `renderFooter` per frame; reflow tetap dipicu ResizeObserver/resize/sidebar.

Verifikasi: tsc root+desktop, lint, test desktop store/markdown/prompt, TUI transcript &
perf, lalu bench-render/typing + probe streaming. Tidak commit.

## Status

Selesai (2026-12-23). Verifikasi: tsc root+desktop bersih, biome 987 file bersih, test desktop penuh 355 lulus, test TUI/perf/daemon terarah lulus. Probe: streaming TUI 1MB 11.9s -> 2.26s (worst 103ms -> 18.5ms); CRLF 100KB 402ms -> 68ms; markdown cache 49-200KB warm ~0ms; simulasi streaming 164KB 1.32s -> 325ms (159 render prefix penuh -> 1). Tidak commit.
