# Riset & Desain Arsitektur Performa Backend MiniCode

Tanggal: 2026-12-23. Status: **riset/desain (read-only)**.
Rujukan: `.audit/2026-12-23-audit-performa-backend.md`,
`.audit/2026-12-23-plan-perbaikan-bottleneck-tersisa.md`.
Tujuan: mengubah perbaikan titik-lembur menjadi arsitektur yang stabil,
terukur, dan tidak melemahkan durability/security/kompatibilitas.

## 1. Peta backend & alur panas

```
CLI/TUI ──(createCliSession)──> persistensi SQLite + checkpoint shadow-git
   │                                      │
   ├── provider SSE/token/compaction      ├── journal intent/terminal (fsync)
   │                                      └── session turn ledger
   └── DaemonClient ──TCP/frame──> DaemonServer
                                      ├── Subscription/replay/live fan-out
                                      ├── DaemonStore (offset + approval SQLite)
                                      ├── interactive actions (session.history/open)
                                      └── TaskStore / MCP / scheduler
```

Biaya backend terbesar bukan di CPU render (TUI/markdown sudah <2 ms), melainkan:
1. operasi filesystem/Git per turn (checkpoint),
2. SQLite yang dibuka/ditutup per operasi dan scan histori,
3. fsync journal,
4. event daemon per-frame/ack,
5. estimasi token/kompaksi berulang.

## 2. Ekspansi temuan

### 2.1 Checkpoint Shadow-Git

**Fakta source**
- `shadow-git.ts` membuat index sementara unik tiap snapshot:
  `minicode-idx-<session>-<time>-<rand>`, lalu `git add -A` dan
  `git write-tree`; index dihapus di `finally`.
- Karena index selalu baru, Git tidak punya stat-cache antar snapshot: setiap
  pre/post turn harus stat/scan worktree dan menulis ulang entry index.
- Pre-snapshot dimulai di `captureBeforeTurn()` setiap turn EXECUTE; post
  snapshot di `finalizeTurnCheckpoint()` bahkan bila turn tidak mengubah file
  (lalu `workspaceChangedPaths` mengembalikan `none`).

**Ekspansi risiko**
- Di repo ribuan file/Windows, dua spawn `git add`/`write-tree` per turn
  menambah latensi end-turn dan memicu I/O antivirus.
- Test `checkpoint-lifecycle` mengunci eksistensi manifest untuk turn tanpa
  tool; menghapus checkpoint harus lewat keputusan kontrak, bukan hack.
- Model race: sesi paralel/subagent punya index sendiri sehingga aman; index
  persisten per sesi juga harus punya lock dan tidak boleh menimpa index user.

**Opsi desain**
- A. **Persistent shadow index per sesi** (rekomendasi utama): simpan index
  di `.git/minicode-index-<session>` (atau direktori state minicode), pakai
  ulang antar pre/post dan antar turn; `git add -A` memanfaatkan stat-cache.
  Pertahankan hardening filter neutralizer, `GIT_INDEX_FILE`, cleanup saat
  sesi dihapus/idle, lock per index (hindari dua snapshot paralel sesi sama).
  Ini mengurangi hashing/penulisan index tanpa mengubah semantik tree/checkpoint.
- B. **Reuse tree post sebagai pre turn berikutnya** dengan verifikasi
  perubahan eksternal; hemat satu snapshot penuh tetapi butuh deteksi edit
  luar turn yang handal; risiko undo salah. Lebih cocok setelah A.
- C. **Lazy skip turn tanpa tool mutasi**: hemat penuh untuk turn chat/read,
  tetapi melanggar test kontrak saat ini; butuh persetujuan pemilik + update
  test/definisi undo.
- D. Snapshot berbasis file/delta tanpa Git: menambah kompleksitas dan
  kehilangan manfaat Git object store; tidak direkomendasikan.

**Desain target**: `CheckpointEngine` dengan `snapshotPre()/snapshotPost()` dan
`indexScope(sessionId)`; index persisten + periodic prune; metrik
`checkpoint.indexReused`, `checkpoint.durationMs`, `checkpoint.filesStat`.
Validasi: benchmark repo 1k/10k file, test undo/redo/failed/external edit.

### 2.2 Daemon SQLite Store (offset + approval)

**Fakta source**
- `src/daemon/store.ts` memanggil `openWorkspaceSessionDb(cwd)` + `close`
  pada setiap `readConsumerOffset`, `writeConsumerOffset`, `createApproval`,
  `getApproval`, `listApprovals`, `transitionApproval`,
  `markPendingApprovalsUnknown`, `listOpenApprovals`.
- `writeConsumerOffset` membuka transaksi `BEGIN IMMEDIATE` dan menulis
  satu baris; klien Desktop/TUI sudah coalesce ack ±180 ms, tetapi daemon tetap
  melakukan open/migrasi/PRAGMA/close untuk tiap ack.
- Approval alur normal melakukan beberapa panggilan berurutan
  (`createApproval` → `transitionApproval` → `getApproval`).

**Desain target: `WorkspaceDbProvider`**
- Satu provider per workspace (daemon scope), dengan:
  - handle writer tunggal + handle read-only opsional;
  - LRU maksimum (mis. 8 workspace), validasi inode/mtime file, busy_timeout;
  - `withWrite(fn)`/`transaction(fn)` sinkron terkunci; `closeAll()` dipanggil
    shutdown daemon, `closeWorkspace` saat eviction/delete;
  - fallback ke `openWorkspaceSessionDb` untuk proses yang tidak punya provider
    (CLI/child/test) agar API publik tetap.
- `OffsetStore`: map dirty `(consumer,sid)→seq` di memori; `ack` tetap
  monotonic di memori, flush via provider tiap 100–250 ms, saat turn terminal,
  unsubscribe, atau shutdown; `ack_ok` mengembalikan cursor durable yang
  diketahui. Test crash/restart harus mengakui replay at-least-once.
- `ApprovalStore`: gunakan provider yang sama; bisa gabungkan `create` dan
  `transition(pending)` dalam satu transaksi.
- Risiko Windows EBUSY: provider menutup handle saat daemon shutdown/eviction;
  test temp-dir cleanup wajib.

### 2.3 Persistensi `saveSession` & histori turn

**Fakta source**
- `saveSession` selalu membaca seluruh `messages` thread untuk prefix compare
  (wajib untuk tamper detection; test mengubah isi SQLite langsung).
- `stored` query membawa kolom `event_id` dan `run_id` yang tidak dipakai
  prefix compare.
- `WeakMap` normalisasi hanya menghemat serialisasi input.
- `session.history` mengiris pesan dengan `fromSeq`, tetapi
  `listUserTurns` membaca semua metadata `turn_ledger` sebelum slice.
- Benchmark sekarang: append ~9.5–11.7 ms, begin ~4.3–6.0 ms, settle ~7–8 ms
  pada 110–810 pesan.

**Desain target: `SessionHistoryService`**
- `listSessionTurnWindow(sid, {limit, beforeOrdinal})` SQL langsung
  (`WHERE ordinal < ? ORDER BY ordinal DESC LIMIT ?`) + `totalTurns` count,
  fallback legacy presentation event hanya untuk sesi tanpa ledger.
- `session.history` memakai satu koneksi read-only/transaksi untuk
  `loadSession(fromSeq)` + `listSessionTurnWindow` + usage summary, mengurangi
  open berulang dan O(total turn).
- `saveSession`:
  - buang kolom unused dari SELECT; gunakan prepared statement;
  - pertahankan prefix compare sebagai invariant tamper;
  - skip blob quota sudah ada;
  - pertimbangkan `saveSession` append checkpoint cursor hanya jika ada
    mekanisme verifikasi DB setara (bukan sekarang).
- Jangan pakai hash/kursor buta untuk menghindari scan: tamper test mengubah
  `messages` tanpa mengubah metadata hash; itu akan menutup deteksi.

### 2.4 Event daemon: replay, live fan-out, ack

**Fakta source**
- Replay sudah `event_batch` opt-in (64 event) di server; klien lama tetap
  per-event.
- Live `#fanout` → `enqueue` → `#pump` mengirim satu `{t:"event"}` dan
  `encodeFrame` per event; live delta `#fanoutLiveDelta` juga per delta.
- Setiap ack klien memicu `writeConsumerOffset` yang membuka DB (lihat 2.2).

**Desain target: `ReplicationPipeline`**
- Batch replay dipertahankan; tambah **micro-batch live** per koneksi:
  kumpulkan event live di antrean selama 4–8 ms atau sampai batas 64 event,
  lalu kirim `event_batch` (capability `subscribe.live_batch`); jangan
  menunda event terminal melewati batas, dan pertahankan urutan/ack cursor.
- `#pump` drain antrean per tick; `encodeFrame` sekali per batch; backpressure
  tetap per event cursor (tidak ada event hilang).
- Live delta: `live_delta_batch` opsional untuk text/thinking (Desktop sudah
  coalesce 20 ms; TUI bisa memakai batch) dengan urutan dijamin publisher.
- Ack: provider DB + dirty offset flush (2.2), jangan menahan ack_ok lebih
  lama dari flush period; test reconnect/offset.
- Metrik: frame/s, bytes/s, queue high-water, replay/live latency, ack flush.

### 2.5 Token estimator & compaction

**Fakta source**
- `src/app/session.ts` sudah satu pass untuk request; `localInputTokens`
  diagnostik memakai estimator aktif bila BPE.
- `compaction.ts` memanggil `estimateMessages` berulang pada kandidat summary
  saat binary search `fitSummaryToTokenBudget`; cache per objek tidak membantu
  karena kandidat baru tiap iterasi.
- `vendor/minicore/src/core/tokens.ts` cache per message+key; belum ada cache
  per potongan kalimat/segmen.

**Desain target: `TokenBudgetService`**
- Satu `EstimatorContext` per request/turn: `{key, count(text), raw(text),
  countsMessages}`; hasil raw dan calibrated dihitung sekali.
- Compaction fit summary: hitung `tailTokens` sekali; model biaya summary
  sebagai fungsi panjang (`summaryCost(chars)`), binary search hanya
  `estimateText` pada potongan summary (bukan seluruh messages). Tambah cache
  per-segmen teks/tool schema.
- Pertahankan anchor provider dan test kalibrasi; tambah property test
  estimasi satu pass identik dengan lama pada threshold.

### 2.6 Journal

**Fakta source**
- `appendLine` sekarang menggunakan fd persisten + `fsyncSync` (setelah
  perbaikan), tetapi setiap intent/terminal tetap fsync.
- `appendMutationIntent`/terminal berada dalam `withFileLock`; recovery membaca
  cache yang divalidasi via `stat`.

**Desain target**
- Pertahankan wajib fsync intent sebelum efek.
- Opsi `group-commit terminal`: kumpulkan terminal beberapa tool dalam window
  pendek atau akhir turn, tulis satu batch + fsync, dengan flag opt-in dan
  test crash-injection (pending tanpa terminal = UNKNOWN). Jangan default.
- Pertimbangkan `appendLineBatch` untuk terminal yang sudah dijamin selesai
  tetapi tetap mempertahankan record per tool.

### 2.7 TaskStore, repomap, resource, tools

- `TaskStore` sudah LRU 8 handle; operasi sinkron SQLite tetap wajar untuk
  frekuensi task rendah. Tambah prepared statement cache jika profiling
  menunjukkan biaya.
- `repomap`: LRU memo sudah ada; `saveExtractCache` menulis file penuh saat
  cold build; bisa append/delta atau debounce write, riset setelah benchmark
  repo besar.
- Resource monitor 30 dtk dan lease timer periodik kecil; pastikan callback
  tidak melakukan scan SQLite besar di event loop.
- Tool ecosystem: bash/grep/git sudah streaming UTF-8; SSE fast path sudah;
  fokus berikutnya bukan parser melainkan batas I/O dan batching.

## 3. Target arsitektur ringkas

```
┌──────────────────────────────────────────────────────────────┐
│ CLI / Daemon                                                │
│  SessionHistoryService ──> SessionDbProvider (writer/read)  │
│  TokenBudgetService   ──> compaction/estimator              │
│  CheckpointEngine     ──> ShadowGitIndexScope (persistent)  │
│  JournalWriter        ──> fd cache + intent fsync           │
└───────────────┬──────────────────────────────────────────────┘
                │ IPC frames
┌───────────────▼──────────────────────────────────────────────┐
│ DaemonServer                                                  │
│  ReplicationPipeline (replay/live batch, backpressure, ack)  │
│  OffsetStore/ApprovalStore ──> SessionDbProvider             │
│  Workspace cache LRU + shutdown close hooks                  │
└──────────────────────────────────────────────────────────────┘
```

Prinsip arsitektur:
1. **Satu sumber handle SQLite per workspace/proses** (dengan boundary
   ownership yang jelas), bukan open/close ad-hoc.
2. **Batch di boundary IPC/IO**, tetapi cursor dan durability tetap per-event
   yang dapat diverifikasi.
3. **Cache hanya untuk derivasi murni**; data keamanan/tamper tetap diverifikasi
   dari sumber durable.
4. **Setiap optimasi punya flag/capability + metrik + fallback**.
5. **Tidak mengubah kontrak UI/keamanan**; perubahan kontrak test hanya lewat
   persetujuan pemilik.

## 4. Roadmap eksekusi & prioritas

### Fase 0 — Instrumentasi & benchmark (wajib)
- Tambah benchmark backend: persist 100/400/800, checkpoint repo kecil/besar,
  replay/live 1000 event, ack/approval 1000 operasi, compaction 500 KB.
- Metrik opt-in: checkpoint durasi/index reuse, DB open/close count, ack flush,
  frames/bytes, queue high-water, estimator pass.
- Gate: baseline tersimpan di `.audit/` (tanpa overhead default).

### Fase 1 — Quick wins
1. `SessionDbProvider` + pool handle untuk ack/approval (2.2).
2. `listSessionTurnWindow` + `SessionHistoryService` read connection (2.3).
3. Prepared/field pruning `saveSession`; pertahankan tamper check.
4. Compaction summary fit incremental (2.5).
5. Persistent shadow index checkbox prototype + benchmark (2.1).

### Fase 2 — Struktural
1. Checkpoint persistent index penuh + cleanup/eviction + test undo paralel.
2. Live event batching capability + `ReplicationPipeline` (2.4).
3. Checkpoint reuse tree (opsional setelah index persisten terukur).
4. Group-commit journal terminal (flag; default aman).

### Fase 3 — Lanjutan
- Repomap incremental disk cache; TaskStore statement cache.
- WebView/daemon telemetry dashboard; adaptive batching berdasarkan backpressure.
- Evaluasi ulang arsitektur proyeksi presentasi vs message store.

## 5. Risk register & mitigasi

| Risiko | Mitigasi | Bukti/verifikasi |
|---|---|---|
| Persistent shadow index korup/terkunci | lock per sesi, fallback index baru bila error, cleanup sesi delete/idle | benchmark + test undo/redo/paralel |
| Index persisten salah mendeteksi perubahan | Git stat-cache tetap membandingkan stat; jangan cache tree hasil tanpa validasi | test file modified/added/deleted/rename |
| DB provider menahan file Windows | refcount + closeAll shutdown + eviction; inode check | test temp cleanup, daemon shutdown/restart |
| Ack/offset hilang saat crash | flush terminal/close/periodik; ack cursor monotonic; at-least-once replay | test reconnect/ack/crash |
| Live batch mengubah urutan/ack | batch ber-seq, pause backpressure, terminal tidak ditunda | test ordering/overflow/multi-consumer |
| Compaction estimator undercount | property test vs estimator lama, anchor provider, fallback | test context-budget/compaction |
| Tamper check melemah | jangan ganti prefix compare dengan kursor/hash tanpa verifikasi DB | test tamper lama wajib lulus |
| Perubahan kontrak test checkpoint | minta keputusan pemilik; jangan ubah kontrak diam-diam | review test diff |

## 6. Keputusan pemilik yang diperlukan

1. Apakah persistent shadow index diizinkan menulis file state di `.git/`
   (atau `.minicode/`), termasuk cleanup/eviction?
2. Apakah checkpoint boleh mengubah kontrak test untuk skip turn tanpa tool?
3. Apakah live event batching (`subscribe.live_batch`) dan group-commit
   terminal journal boleh menjadi capability/flag opt-in?
4. Apakah `SessionDbProvider` boleh menahan handle SQLite selama daemon hidup
   (dengan close hook) untuk mengurangi open/close?
