# Kritik, Evaluasi Ulang, dan Final Plan Performa Backend

Tanggal: 2026-12-23. Status: **final plan (read-only; belum mengubah source)**.
Rujukan: `2026-12-23-audit-performa-backend.md`,
`2026-12-23-riset-arsitektur-performa-backend.md`.

## 1. Kritik tajam terhadap usulan sebelumnya

1. **Terlalu banyak "engine/service" baru.** Usulan `SessionDbProvider`,
   `SessionHistoryService`, `CheckpointEngine`, `ReplicationPipeline`, dan
   `TokenBudgetService` berisiko menjadi refactor besar dengan bug regresi
   lintas lapisan. Repo ini menuntut perubahan sempit dan tervalidasi; solusi
   harus berupa seam kecil di modul yang sudah ada, bukan framework baru.
2. **Persistent shadow index belum terbukti menang.** `git add -A` tetap
   memindai worktree; stat-cache hanya menghindari hashing ulang. Belum ada
   benchmark repo besar yang membuktikan gain. Menulis index di `.git` user
   juga menambah risiko permission/symlink/cleanup Windows. Harus prototipe
   dikurung env flag dan benchmark dulu; lokasi lebih aman adalah
   `.minicode/` owned-state, bukan `.git`.
3. **Reuse tree post→pre berbahaya untuk edit eksternal.** Tanpa deteksi
   perubahan di luar turn, undo bisa mengembalikan state yang salah. Jangan
   masukkan ke paket awal; pertahankan pre snapshot penuh.
4. **Ack flush in-memory mengubah janji durability.** `ack_ok` saat ini
   mengembalikan cursor yang sudah ditulis; jika ack dianggap sukses sebelum
   flush, crash bisa replay/duplikat lebih banyak. Jangan lakukan dulu;
   handle DB pool saja sudah menghilangkan biaya open/close tanpa mengubah
   semantik.
5. **Perubahan token satu-pass berpotensi mengubah hasil pembulatan.** Refactor
   saat ini memakai `ceil(local * factor)` untuk factor >1, sedangkan estimator
   lama membulatkan per pemanggilan; perlu **parity test** atau implementasi
   dual-count satu pass yang persis menjumlahkan raw dan calibrated per pesan.
   Jangan mengklaim satu pass sukses sebelum equality terbukti.
6. **Batch live menambah latensi dan risiko backpressure.** Event terminal,
   approval, dan ask tidak boleh ditunda. Batch harus dibatasi event + byte,
   mempertahankan cursor/ordering, dan capability-gated. Default lama tetap.
7. **Group-commit journal berisiko durability.** Intent wajib fsync; terminal
   group-commit hanya opsional dengan flag dan crash-injection. Jangan jadi
   default.
8. **Hash/kursor `saveSession` tidak boleh melemahkan tamper check.** Test
   mengubah `messages` langsung; validasi prefix DB tetap wajib. Optimasi
   hanya field/prepared/skip query aman.
9. **Benchmark sebelumnya belum lengkap.** Pengukuran hanya persistensi teks
   dan benchmark TUI; belum mengukur checkpoint repo nyata, DB open/close,
   replay/live burst, ack latency, atau p95 pada cold/warm berbeda. Final plan
   harus dimulai dengan harness benchmark yang reproducible.
10. **SQL window histori punya kasus legacy.** Turn dari
    `presentation_events` (pra-`turn_ledger`) tidak punya `ordinal` SQL biasa;
    query modern tidak boleh memotong atau menghilangkan turn legacy. Wajib
    fallback penuh untuk sesi legacy/kompaksi sampai mapping terverifikasi.

## 2. Prinsip final plan

- Kecil, aditif, feature-flag/capability, default perilaku lama.
- Ukur dulu (Fase 0), baru optimasi; tidak ada optimasi struktural tanpa angka
  before/after.
- Jangan melemahkan: durability intent journal, tamper detection prefix
  `saveSession`, epoch/CAS, security filter Git, batas frame/queue, kontrak
  test checkpoint.
- Jangan menambah layer framework baru kecuali seam kecil yang bisa diuji
  sebagai unit terpisah.
- Setiap fase punya rollback dan test regresi eksplisit.

## 3. Fase 0 — Guardrail, benchmark, dan parity test (wajib)

1. Tambah `scripts/bench-backend.ts` (temp dir terisolasi, tanpa jaringan):
   - persist `saveSession` append/resave 100/400/800 pesan (p50/p95, cold/warm);
   - `beginSessionTurn`/`settleSessionTurn`;
   - checkpoint shadow Git repo kecil (100 file) dan sedang (1000 file), pre+post;
   - daemon replay 1000 event: jumlah frame, bytes, waktu;
   - ack/approval 1000 operasi dengan open/close vs handle pool;
   - compaction 500 KB;
   - journal 100 intent/terminal;
   - semuanya menulis JSON ringkas ke stdout, bukan artefak liar.
2. Metrik opt-in (tanpa biaya default): DB open/close count, checkpoint duration,
   frame/byte daemon, estimator pass count, journal fsync count.
3. **Parity test token**: bandingkan estimator satu-pass baru dengan estimator
   lama pada input campuran teks/kode/CJK/JSON untuk factor 1, factor >1, dan
   BPE; jika ada selisih pembulatan, perbaiki dengan dual-count sekali scan
   (`estimateMessagesDual`), bukan menerima selisih.
4. Benchmark baseline disimpan di `.audit/` sebagai bukti sebelum lanjut.

## 4. Fase 1 — Perbaikan aman & berdampak

### 1A. Handle SQLite daemon (tanpa mengubah semantics ack)
- Tambah helper kecil `withDaemonWorkspaceDb(cwd, fn)` di `src/daemon/store.ts`
  atau modul terdekat: cache handle writer/read per path dengan LRU (mis. 4–8),
  inode check, refcount transaksi, dan `closeDaemonWorkspaceDbs()` dipanggil
  saat shutdown host.
- Tetap tulis `writeConsumerOffset`/approval secara sinkron; ack_ok tetap
  berarti persisted. Hanya open/migrasi/PRAGMA/close per operasi yang hilang.
- Fallback ke `openWorkspaceSessionDb` biasa untuk test/CLI tanpa host.
- Test: ack/reconnect, approval transition/restart, cleanup temp dir Windows,
  dua workspace, eviction LRU, handle ditutup saat shutdown.

### 1B. Window histori SQL (modern ledger + fallback legacy)
- Tambah `listSessionTurnWindow(id, cwd, {limit, beforeOrdinal})` di
  persistence/rewind dengan query langsung `ordinal < ? ORDER BY ordinal DESC
  LIMIT ?` plus `totalTurns`; hanya aktif untuk sesi yang seluruh turn-nya
  berasal dari `turn_ledger` modern.
- Sesi dengan legacy `presentation_events` (legacyCutoff > 1), kompaksi, atau
  window kosong memakai `listUserTurns` lama (fallback penuh).
- `session.history` memakai satu transaksi read-only untuk window + usage;
  respons `window` tetap additive.
- Test: 100+ turn window, legacy event, kompaksi, beforeOrdinal, sesi kosong.

### 1C. `saveSession` field/prepared tanpa melemahkan tamper
- Buang kolom `event_id`/`run_id` dari SELECT prefix (tidak dipakai compare).
- Siapkan prepared statement prefix di dalam txn; tetap baca `content` dll.
- Pertahankan `WeakMap` normalisasi dan test tamper yang mengubah isi DB.
- Benchmark append 800 pesan sebelum/sesudah; target ≥10% tanpa perubahan
  perilaku.

### 1D. Compaction estimasi inkremental
- Tambah helper `fitSummary...` yang menghitung `tailTokens` sekali dan hanya
  mengestimasi potongan summary per kandidat; verifikasi hasil `targetTokens`
  identik dengan implementasi lama pada suite compaction.
- Jangan ubah API publik; feature flag jika perlu.

## 5. Fase 2 — Prototipe terukur (baru masuk produksi jika menang)

### 2A. Persistent shadow index (env flag dulu)
- Prototipe `GIT_INDEX_FILE` persisten per sesi di `.minicode/shadow-index-*`
  (bukan `.git`), permission ketat, lock per sesi, cleanup saat sesi
  dihapus/idle. Tetap pakai filter neutralizer dan hardening yang ada.
- Benchmark repo 100/1000 file: bandingkan pre+post duration dan ukur dampak
  waktu nyata; hanya promote jika gain signifikan dan test undo/redo/paralel
  lulus. Jika tidak, buang prototype.
- Jangan reuse tree post→pre di fase ini.

### 2B. Live event batch capability-gated
- Tambah `subscribe.live_batch` opt-in; batch maksimal 32 event dan batas byte
  agar tidak melewati `MAX_FRAME_BYTES`; terminal/approval/ask/test event
  dikirim langsung tanpa menunggu window.
- Cursor tetap per-event; pause backpressure menghentikan batch berikutnya;
  client lama tetap per-event; test urutan, multi-consumer, overflow, ack,
  reconnect, dan latensi terminal.

### 2C. Journal optional terminal batch
- Jangan default. Rancang `groupCommitTerminal` flag dengan test crash:
  intent tetap fsync sebelum efek; terminal boleh belum tertulis saat crash
  dan dipulihkan sebagai UNKNOWN; sweep/verify tidak boleh menganggap aman.
- Jika test crash/durability tidak meyakinkan, tolak fitur ini.

## 6. Fase 3 — Hanya jika profiling membuktikan perlu

- Prepared statement cache TaskStore/repomap; incremental disk repomap cache.
- Evaluasi `SessionDbProvider` untuk read-heavy session history jika Fase 1A
  menunjukkan bottleneck baru.
- Evaluasi reuse tree post→pre dengan deteksi perubahan worktree yang terbukti
  benar (bukan heuristik stat semata).
- Perluas benchmark ke CI lokal (`bench:smoke` tetap cepat; benchmark berat
  hanya manual atas aba-aba pemilik).

## 7. Risk register final

| Risiko | Pencegahan | Verifikasi |
|---|---|---|
| Handle SQLite menahan file Windows | LRU + refcount + close hook shutdown/evict | Test cleanup temp, spawn/shutdown daemon |
| Window SQL menghilangkan turn legacy/kompaksi | hanya aktif untuk ledger modern, fallback penuh | Test legacy/compaction/empty |
| Token undercount karena pembulatan | parity test; dual-count sekali scan | Test budget/calibration/BPE |
| Tamper detection melemah | prefix DB tetap dibaca; tanpa hash-only | Test tamper lama |
| Shadow index korup/race | lock per sesi, path owned-state, fallback index baru | Test paralel/undo/redo/hapus sesi |
| Live batch menunda event penting | terminal/approval bypass, cap byte/event | Test ordering/latency/backpressure |
| Journal group-commit kehilangan bukti | intent fsync tetap; flag off default; crash test | Test recovery/UNKNOWN/sweep |
| Over-engineering/monolit | seam kecil, tidak ada service layer baru tanpa benchmark | Review diff, tsc/lint/test terarah |

## 8. Definisi selesai

- Fase 0 harness & baseline ada dan reproducible.
- Setiap perubahan Fase 1/2 punya flag/fallback + test regresi dan benchmark
  before/after yang dicatat.
- Tidak ada perubahan default yang menurunkan durability/security atau
  mengubah kontrak protokol/checkpoint tanpa persetujuan pemilik.
- Gate penuh hanya dijalankan atas aba-aba pemilik; verifikasi lokal cukup
  `tsc`, lint, dan test/bencmark terarah.

## 9. Status eksekusi Fase 0 & 1 (2026-12-23)

- **Fase 0**: `scripts/bench-backend.ts` + script `bench:backend` ditambahkan;
  baseline persistensi teks: save ~10.5–10.8 ms, append ~11.1–11.5 ms,
  begin ~4.8–6.3 ms, settle ~7.7–8.8 ms (110–810 pesan).
- **Fase 1A**: `src/daemon/store.ts` memakai pool handle per-workspace saat
  scope daemon aktif (`beginDaemonStoreScope`/`endDaemonStoreScope`), LRU 4,
  validasi inode, close saat shutdown; di luar scope tetap buka-tutup agar test/
  CLI aman.
- **Fase 1B**: `listSessionTurnMetadataWindow` SQL window + fallback legacy/
  kompaksi/empty; `session.history` memakai window langsung untuk ledger modern,
  fallback `listUserTurns` untuk legacy. Test window ditambahkan.
- **Fase 1C**: query prefix `saveSession` tidak lagi membaca `event_id`/`run_id`
  yang tidak dipakai; prefix/tamper check tetap utuh.
- **Fase 1D**: `fitSummaryToTokenBudget` menghitung tail sekali dan hanya
  mengestimasi pesan ringkasan yang berubah per kandidat.
- **Token parity**: mode factor >1 memakai dual-count satu pass (raw dan
  calibrated per pemanggilan estimator) sehingga pembulatan identik dengan
  estimator lama.

Verifikasi terarah: `tsc` root+Desktop bersih, lint 989 file bersih, benchmark
backend berjalan, test token/context/compaction, journal, persistensi, history
window, daemon ack/offset/batch lulus. Fase 2 (persistent shadow index, live
batch) belum dieksekusi.
