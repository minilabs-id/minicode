# Audit Performa Backend — 2026-12-23

Status: read-only audit pada working tree (setelah perbaikan token, journal,
SQL sidebar, blob quota, dan event_batch). Fokus: CLI/TUI backend, daemon
host/server/store, persistensi SQLite, checkpoint/journal, task/tool/provider.

## 1. Benchmark lokal yang dijalankan ulang

Persistensi teks murni (working tree sekarang; 110/410/810 pesan):

| Ukuran | Resave sama | Append 1 pesan | `beginSessionTurn` | `settleSessionTurn` |
|---|---:|---:|---:|---:|
| 110 pesan | ~20.0 ms | ~11.7 ms | ~4.9 ms | ~7.6 ms |
| 410 pesan | ~10.8 ms | ~9.5 ms | ~4.3 ms | ~7.0 ms |
| 810 pesan | ~12.1 ms | ~11.6 ms | ~6.0 ms | ~8.3 ms |

Catatan: benchmark sebelumnya (64–512 KB) mencatat ~57 ms sinkron/turn
(save+begin+settle); pemisahan sekarang menunjukkan biaya utama ada di
persistensi append/resave. Angka bervariasi karena SQLite/WAL dan ukuran teks.

Benchmark backend/TUI lain:
- `bench:render`: long-2000 p50 0.004 ms; burst-500 p50 1.935 ms;
  reducer 5000 tool event p50 20.61 ms.
- `bench:typing`: keystroke p50 0.36–0.43 ms; burst 500 char 7.57 ms.
- `bench:early-microcompact`: hemat 79.9% / 91.2% / 94.7%.
- `desktop/bench/ui-stream-smoke`: markdown 50 KB p50 2.066 ms.

## 2. Temuan bottleneck backend

### P1 — Checkpoint snapshot per turn (I/O tertinggi)

**Lokasi**: `cli/setup.ts` (`captureBeforeTurn`, `finalizeTurnCheckpoint`),
`src/session/shadow-git.ts` (`snapshotTreeDetailed`).

Setiap turn EXECUTE membuat snapshot pre di latar lalu snapshot post di akhir
turn. Mode Git menjalankan `git add -A` + `git write-tree` dengan index
sementara; repo besar/Windows mahal dan terjadi dua kali per turn, termasuk
turn yang hanya membaca. Test `checkpoint-lifecycle` mengunci manifest tetap
ada untuk turn tanpa tool.

**Dampak**: latensi akhir turn, CPU/IO daemon/CLI, persistensi WAL/checkpoint.
**Rekomendasi**: reuse tree post turn sebelumnya sebagai pre turn berikutnya
dengan verifikasi worktree; fallback penuh bila ragu. Lazy-skip turn tanpa
tool hanya setelah kontrak test disetujui pemilik.

### P1 — Daemon store membuka/menutup SQLite per operasi

**Lokasi**: `src/daemon/store.ts` (`readConsumerOffset`, `writeConsumerOffset`,
`createApproval`, `getApproval`, `listApprovals`, `transitionApproval`), semua
memanggil `openWorkspaceSessionDb(cwd)` lalu `db.close()`.

**Dampak**: ack konsumen (walau sudah dicoalesce 180 ms di klien) dan alur
approval melakukan open/PRAGMA/migrasi/close berulang di event loop daemon;
kontensi WAL dan latensi approval bertambah. `event_batch` mengurangi jumlah
event replay, tetapi ack tetap menulis per batch klien.

**Rekomendasi**: handle per-workspace di proses daemon (LRU + inode check +
close hook saat shutdown/eviction); pisahkan read-only handle untuk lookup.
Risiko Windows EBUSY harus ditutup dengan test cleanup.

### P2 — `saveSession` masih O(histori) untuk prefix check

**Lokasi**: `src/session/persistence.ts` (`saveSession`).

Prefix compare membaca seluruh baris `messages` thread setiap save. Ini wajib
untuk tamper detection (test mengubah isi DB langsung); `WeakMap` hanya
menghemat serialisasi input. Biaya append ~9.5–11.7 ms pada 110–810 pesan.
Query kuota blob sudah dilewati untuk teks murni.

**Rekomendasi**: kurangi kolom yang dibaca/prepared statement; jangan
mengganti prefix check dengan cursor buta. Hash kolom hanya aman bila ada
trigger/integritas DB yang juga mendeteksi perubahan langsung; perlu riset
skema terpisah.

### P2 — `session.history` / `listUserTurns` memuat semua metadata turn

**Lokasi**: `cli/commands/daemon-interactive.ts` (`sessionHistory`),
`src/session/rewind.ts` (`listUserTurns`).

Window histori sudah memotong pesan/event, tetapi `listUserTurns` membaca
metadata seluruh `turn_ledger` sebelum slice 40 turn. Sesi ribuan turn masih
O(jumlah turn) untuk query/metadata.

**Rekomendasi**: query SQL langsung dengan `ordinal`/LIMIT untuk halaman
window, dengan fallback legacy untuk turn dari presentation event.

### P2 — Live fan-out/event daemon masih per-frame

**Lokasi**: `src/daemon/server.ts` (`#fanout`, `#pump`).

Replay sudah punya `event_batch` opt-in, tetapi live event durable masih
dikirim satu per frame dan `#send` memanggil `encodeFrame` per event. Live
delta text sudah dicoalesce di Desktop, tetapi burst event live multi-consumer
masih mahal.

**Rekomendasi**: batch live fan-out per tick/antrean (kapasitas kecil, hormati
backpressure) atau drain beberapa item sekaligus; ukur latency tambahan dan
jaga urutan/ack.

### P2 — Token/context estimator: satu pass sudah, tetapi masih ada pemanggilan ganda di compaction

**Lokasi**: `src/app/session.ts`, `src/policy/compaction.ts`,
`vendor/minicore/src/core/tokens.ts`.

`session.stream` sudah satu pass. Compaction/fit summary masih memanggil
`estimateMessages` berulang saat binary-search ukuran ringkasan; cache per
objek membantu tetapi objek kandidat baru dibuat tiap iterasi.

**Rekomendasi**: estimasi inkremental per bagian saat fit summary, atau batasi
binary search dengan budget estimasi; benchmark sesi 500 KB + kompaksi.

### P2 — Journal fsync per intent/terminal

**Lokasi**: `src/session/journal.ts`.

Handle fd sudah di-reuse (mengurangi open/close), tetapi setiap intent dan
terminal tetap `fsyncSync`. Ini biaya durability yang tidak boleh dilepas tanpa
keputusan. Untuk turn dengan banyak tool, fsync berulang tetap signifikan.

**Rekomendasi**: opsi group-commit terminal dengan flag + test crash-injection;
intent tetap fsync sebelum efek.

### P3 — Resource/telemetry/polling kecil

- `src/daemon/resource.ts` probe statis berkala (30 dtk) — kecil, tapi cek
  implementasi `fs.statfs`/sync call saat backlog.
- `src/daemon/host.ts` lease timer dan heartbeat menulis file periodik.
- `src/repo/repomap.ts` masih `saveExtractCache` menulis file JSON penuh saat
  cold build; LRU memory sudah ditambah.
- `src/task/store.ts` operasi sinkron SQLite; handle LRU 8 sudah ditambah.

## 3. Yang sudah sehat / tidak perlu diubah dulu

- TUI render/input, reducer presentasi, early microcompact.
- SSE bounds fast path dan validasi frame.
- Journal handle reuse (sudah diuji 60 pass termasuk recovery/redo).
- Cache LRU repomap/workspace/task/draft dan polling sidebar 8/30 dtk.
- Window histori + snapshot opt-out + event_batch replay.
- Token estimator satu pass (test token/context 32 pass).

## 4. Rekomendasi urutan perbaikan backend

1. **Checkpoint reuse tree** (paling besar, perlu test undo/redo eksternal).
2. **Daemon store handle pool** untuk ack/approval.
3. **SQL `listUserTurns` window**.
4. **Live fan-out batching** (capability/flag).
5. **Compaction estimator incremental**.
6. **Journal group-commit terminal** (opsional, butuh persetujuan durability).

## 5. Metrik target

- Turn end latency (checkpoint+settle+save) turun ≥30% pada repo besar.
- Approval/ack latency turun ≥40% dengan handle pool, tanpa WAL error.
- Sesi 2000 turn: `session.history` metadata query turun dari O(turn) ke
  O(window), p95 turun ≥50%.
- Live burst 100 event: jumlah frame turun ≥5× tanpa keterlambatan ack.
- Compaction 500 KB: waktu estimasi turun ≥25%, hasil budget identik.

Belum ada source yang diubah di audit ini; semua benchmark memakai temp dir
dan sudah dibersihkan. Gate penuh belum dijalankan.
