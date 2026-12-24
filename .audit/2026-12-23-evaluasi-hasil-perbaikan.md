# Evaluasi Hasil Perbaikan Performa Backend

Tanggal: 2026-12-23. Status: evaluasi read-only atas working tree setelah Fase 0
dan Fase 1 final plan.

## 1. Ringkasan status

| Perubahan | Status | Bukti/verifikasi |
|---|---|---|
| Benchmark `scripts/bench-backend.ts` | Berhasil | `bun run bench:backend` menghasilkan baseline |
| Token dual-count satu pass | Berfungsi, ada risiko performa | `tsc`, test token/context lulus; belum ada parity/perf test khusus |
| DB handle pool daemon | Berfungsi di scope host | test ack/offset/approval/handshake lulus |
| SQL window `listSessionTurnMetadataWindow` | Berfungsi | test window + `session.history` lulus |
| `saveSession` field pruning | Berfungsi | test persistensi/rewind lulus |
| Compaction tail sekali | Berfungsi | test compaction/budget lulus |
| Journal fd reuse | Berfungsi | 60 test recovery/redo lulus |
| `event_batch` replay | Berfungsi di client | test batch lulus; belum ada uji byte-cap wire |

## 2. Yang terbukti membaik

- Persistensi teks murni sekarang terukur: save ~10.5–10.8 ms,
  append ~11.1–11.5 ms, begin ~4.8–6.3 ms, settle ~7.7–8.8 ms.
- `session.history` untuk ledger modern tidak lagi memuat semua metadata turn
  sebelum memotong window; fallback legacy/kompaksi tetap ada.
- Daemon store tidak lagi open/migrasi/close SQLite pada setiap ack/approval
  selama daemon hidup; handle ditutup saat shutdown.
- Compaction fit summary tidak memindai seluruh tail tiap iterasi binary search.
- Journal tidak lagi open/close file setiap record; durability intent tetap
  `fsyncSync`.
- Replay batch mengurangi frame ketika klien baru meminta `batch:true`; default
  klien lama tetap per-event.

## 3. Kelemahan/resiko yang masih ada

1. **Token dual-count menghapus cache estimasi.** Dual estimator tidak punya
   `cacheKey`, sehingga sesi panjang dengan factor >1 memindai ulang seluruh
   pesan tiap request. Benchmark belum mengukur regresi ini. Perlu cache
   dual/raw-calibrated per objek atau parity+benchmark sebelum dianggap final.
2. **Belum ada parity test eksplisit** yang membandingkan hasil dual-count
   dengan estimator terkalibrasi lama pada kombinasi CJK/code/JSON, factor >1,
   dan BPE.
3. **`event_batch` belum punya batas byte per batch** (hanya maks 64 event).
   Event besar bisa mendekati `MAX_FRAME_BYTES`; perlu batas ukuran estimasi
   atau fallback ke event individual.
4. **`SessionHistoryWindow` memakai handle write (`withSessionDb`)**; untuk
   pembacaan murni sebaiknya memakai handle read-only/transaksi read agar tidak
   mengunci writer.
5. **DB handle pool hanya aktif di `DaemonHost`**; jalur daemon/store lain yang
   tidak membuka scope tetap buka-tutup. Jika nanti ada proses daemon lain,
   perlu memastikan scope dipanggil.
6. **Tidak ada test jumlah open/close SQLite** atau benchmark ack/approval
   sebelum/sesudah pool; klaim performa belum terukur langsung.
7. **Checkpoint persistent index / reuse tree belum dikerjakan**; itu tetap
   bottleneck I/O terbesar di repo besar.
8. **Live fan-out durable masih per-frame**; `event_batch` baru replay, belum
   live. Latensi terminal/approval belum diukur.
9. **Benchmark backend belum mencakup checkpoint, journal, daemon frame, dan
   kompaksi**; baseline baru persistensi teks.
10. **Kontrak test penuh belum dijalankan**; verifikasi hanya targeted + tsc +
    lint sesuai aturan gate pemilik.

## 4. Rekomendasi evaluasi lanjutan (prioritas)

1. Tambahkan test parity token + benchmark estimasi factor >1/BPE.
2. Tambahkan byte-cap pada `event_batch` dan test raw wire.
3. Ganti window history ke read-only handle + test legacy session.
4. Benchmark ack/approval open-vs-pool dan checkpoint repo kecil/besar.
5. Lanjutkan Fase 2: prototype persistent shadow index (env flag) dan live
   batching hanya setelah baseline/ukuran terbukti.
