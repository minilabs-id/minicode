# Audit Performa per Fitur — 2026-12-23

Status: read-only audit pada working tree setelah perubahan performa + motion.
Fokus: CPU/paint UI, IPC/daemon, persistensi, I/O, memori, dan benchmark lokal.
Catatan: benchmark CPU tidak mengukur paint/layout WebView nyata.

## Ringkasan benchmark lokal (dijalankan ulang)

| Area | Hasil |
|---|---|
| TUI render `long-2000` | p50 0.004 ms, p95 0.005 ms |
| TUI burst 500 delta | p50 1.935 ms, p95 2.889 ms |
| Reducer 5000 tool event | p50 20.61 ms (~4 µs/event) |
| Reducer 1000 turn event | p50 0.395 ms |
| TUI keystroke | p50 0.36–0.43 ms (2.1–2.3 rb keys/s) |
| TUI burst 500 char | 7.57 ms (1 paint) |
| Early microcompact | hemat 79.9% / 91.2% / 94.7% |
| Desktop store delta | p50 <0.01 ms |
| Desktop Markdown 50 KB | p50 2.066 ms, p95 3.506 ms |
| Persistensi (audit sebelumnya, 512 KB) | save ~21 ms, begin ~21 ms, settle ~15 ms; sudah ada fast path baru untuk sebelum/settle |

## Evaluasi per fitur

### 1. Streaming narasi/jawaban (typewriter)
- Implementasi: unit `.type-glyph` per delta, maksimal ~40 unit, durasi dibatasi 420 ms; cleanup per-scope sudah benar.
- Status: **stabil**. Mutation DOM terbatas, timer dibersihkan, `prefers-reduced-motion` aman.
- Risiko: DOM node bertambah saat streaming sangat cepat; belum ada metrik frame WebView nyata.
- Rekomendasi: ukur `longtask`/paint pada jawaban 100 KB; bila perlu turunkan `STREAM_TYPE_MAX_UNITS` atau gabung delta pendek sebelum membuat span.

### 2. Rekap tool + morph angka + transisi part baru
- Implementasi: FLIP translateX untuk part lama, clip-path untuk part baru, angka roll vertikal tanpa opacity.
- Status: **stabil**. `getBoundingClientRect` hanya dipanggil saat HTML rekap berubah dan dibatch sebelum write.
- Risiko: perubahan rekap yang sangat sering dapat memicu layout/paint; normalnya hanya saat event tool.
- Rekomendasi: pertahankan guard `recapHtmlChanged`; jangan menambah layout read lain di jalur streaming teks.

### 3. Banner running/thinking di atas composer
- Implementasi: label baru diketik via unit visibility; timer dibersihkan per unit; reduced-motion langsung tampil.
- Status: **stabil**.
- Risiko kosmetik: gradient shimmer pada `.running-banner-text` perlu smoke visual WebView dengan child `.type-glyph`.
- Rekomendasi: smoke test singkat; bila gradient pecah, pindahkan shimmer ke pseudo-element teks atau pakai clip reveal.

### 4. Riwayat sesi Desktop
- Implementasi: `session.history` window 40 turn + `loadEarlierHistory`; replay mulai `fromEventSeq`; snapshot opt-out; cache histori + window.
- Status: **membaik signifikan** untuk sesi panjang (payload dan replay tidak lagi penuh).
- Risiko residual: `listUserTurns` masih membaca metadata semua turn sebelum slicing; sesi ribuan turn tetap O(turn).
- Rekomendasi: limit SQL `turn_ledger` (LIMIT/OFFSET berdasarkan ordinal) bila sesi >1000 turn jadi target.

### 5. Sidebar / polling / SQLite read-only
- Implementasi: satu koneksi sessions.db untuk summary+running, TTL cross-project 15 s, debounce push 150 ms, poll 8 s/30 s, cache daftar daemon per stamp.
- Status: **membaik**. Pengurangan open DB dan frekuensi scan jelas.
- Risiko residual: `listSessionSummariesReadOnly` masih memakai correlated subquery untuk `turn_count`/`first_prompt` per sesi.
- Rekomendasi: agregasi `GROUP BY` atau kolom denormalisasi bila proyek >50 sesi.

### 6. Persistensi turn
- Implementasi: produksi tidak lagi menyalin `before_messages`; `beforeSeq` ringan; `settleSessionTurn` skip pruning bila `'[]'`; cache normalisasi WeakMap.
- Status: **membaik**. Jalur turn-start tidak lagi decode seluruh histori.
- Risiko residual: `saveSession` tetap `SELECT` prefix seluruh pesan + `sessionBlobBytes` tiap save; O(histori) masih ada pada penulisan.
- Rekomendasi: fase berikutnya hash/kursor prefix persisten (additive) dengan tetap mempertahankan tamper check; benchmark ulang 512 KB.

### 7. Checkpoint / journal
- Implementasi: checkpoint penuh per turn masih berjalan (lazy dicoba lalu dikembalikan karena kontrak test); journal buka/tutup handle + fsync per record.
- Status: **risiko performa terbesar yang tersisa** pada turn `EXECUTE` dengan banyak tool.
- Rekomendasi: reuse snapshot/tree antar turn atau lazy hanya untuk turn tanpa tool setelah kontrak test disesuaikan pemilik; reuse file handle journal dengan scope tutup aman (perhatikan Windows).

### 8. Provider SSE / token
- SSE: fast path `indexOf` sudah terpasang; pengujian batas frame/CRLF lolos.
- Token: estimasi masih dua kali saat BPE/kalibrasi factor >1.
- Rekomendasi: satu estimator aktif per request; pertahankan kalibrasi/fallback.

### 9. Daemon / IPC
- Desktop sudah batch replay 400 event di IPC; snapshot opt-out menurunkan event tak terpakai.
- Risiko residual: server masih mengirim frame per event dan ack SQLite per coalesce; live delta per chunk.
- Rekomendasi: `event_batch` wire-level capability-gated; pool handle `consumer_offsets`.

### 10. Cache / memori
- LRU sudah ditambahkan untuk repomap, workspace-files, draft store, TaskStore handle, cache workspace/cross-project.
- Status: **stabil**; batas memori proses panjang sudah terkurung.
- Risiko residual: ukuran LRU tetap perlu dipantau dengan sesi/proyek besar.

## Risiko prioritas

1. **Tinggi–sedang**: checkpoint/journal per turn (biaya I/O nyata pada turn panjang).
2. **Sedang**: token estimasi ganda + frame replay per event server.
3. **Sedang–rendah**: typewriter DOM/paint pada jawaban sangat panjang (belum terukur WebView).
4. **Rendah**: correlated SQL sidebar dan `saveSession` prefix scan.
5. **Rendah**: gradient running banner dengan child typewriter perlu verifikasi visual.

## Kesimpulan

Tidak ditemukan regresi fungsional pada benchmark yang tersedia; fitur UI baru (typewriter, motion rekap, morph angka) tidak menambah layout read di jalur streaming normal. Bottleneck terbesar yang belum diselesaikan tetap I/O checkpoint/journal dan estimasi token ganda, bukan motion UI.
