# Pendalaman & Plan Penyempurnaan Performa-Arsitektur MiniCode

Tanggal: 2026-12-23. Status: **plan/read-only** (belum ada source yang diubah).
Rujukan temuan: `.audit/2026-12-23-audit-arsitektur-perf-efisiensi.md`.
Lingkup: CLI/TUI, daemon + IPC, Desktop main/renderer, persistence/rewind,
context/token, provider SSE, checkpoint/git, cache/memory.

## 1. Evaluasi ulang temuan (hasil pendalaman)

### 1.1 Yang terkonfirmasi dan koreksi penting

| ID | Temuan | Status setelah pendalaman | Catatan kunci |
|---|---|---|---|
| F1 | Double full-history load saat buka sesi Desktop | **Terkonfirmasi** | `session.history` mengirim semua pesan/turn; `subscribe(sid, 0)` replay semua event; `snapshot` 400 event dikirim tapi tidak dipakai handler Desktop/TUI. |
| F2 | Persistensi per turn O(histori) | **Terkonfirmasi, lebih luas** | `beginSessionTurn` menerima seluruh `beforeMessages` (di-load ulang via `loadThreadHistoryWithSeq` di `cli/setup.ts:3783`), me-scrub + JSON.stringify ke `before_messages`; `saveSession` juga JSON.stringify seluruh pesan untuk prefix compare. |
| F3 | Polling sidebar multi-DB | **Terkonfirmasi, push sudah ada tapi belum menyelesaikan** | Daemon sudah mengirim `state_changed/sessions_changed`; Desktop menanganinya dengan memanggil `refreshSidebarSessions()` → `listSessions()` yang tetap full query + merge 8 proyek. Poll 3/12 dtk tetap jalan. |
| F4 | Replay per-event & ack SQLite sinkron | **Terkonfirmasi** | Test `p2-daemon.test.ts:960-999` mengunci urutan `frontiers → snapshot → subscribed → event`; perubahan harus additive/capability-gated agar klien lama tetap lolos. |
| F5 | Checkpoint/journal I/O | **Terkonfirmasi** | `skipResumeWorkspaceCheck` hanya melewati validasi resume; checkpoint pre/post turn tetap jalan (dua `git add -A` + `write-tree`) dan di-await di akhir turn. Journal intent/terminal masing-masing fsync. |
| F6 | Cache proses panjang tanpa eviction | **Terkonfirmasi sebagian** | `depGraphMemo` menyimpan `contentsByPath` hanya di jalur fallback/non-persist; jalur ekstraksi menyimpan `symbolsByPath` + graph. Tetap unbounded per cwd; cache Desktop main/repomap/workspace files/task handles memang tanpa LRU. |
| F7 | SSE bounds byte-per-byte | **Terkonfirmasi** | `boundedSseBody` loop per byte; parser provider jadi dua lapis reader. |
| F8 | Estimasi token ganda | **Terkonfirmasi** | `localInputTokens` heuristik selalu dihitung; untuk BPE/factor>1 dihitung ulang dengan estimator aktif. Cache vendor per objek ada, tetapi bukan pengganti loop/estimasi ganda. |
| F9 | Renderer turn aktif/rebuild parts + monolit | **Terkonfirmasi** | TUI/reducer/markdown sudah cepat; sisa biaya di Desktop: `buildTurnInnerHtmlParts` + `syncTurnDerived` join seluruh segmen tiap delta; bundle 545 KB; belum ada metrik frame WebView nyata. |

### 1.2 Batasan yang sudah ditemukan di source/test (wajib dijaga)

- **Rewind sudah punya fallback SQL** saat `before_messages` kosong/dipangkas:
  `src/session/rewind.ts:816-823` memakai `messages WHERE seq < beforeSeq`;
  test `test/undo-session-hardening.test.ts:113` sudah membuktikannya. Ini
  membuat penghentian snapshot full-history lebih aman daripada perkiraan awal.
- **Test yang mengunci perilaku lama** (jika diubah harus update kontrak
  secara sadar, bukan dilanggar):
  - `test/p2-daemon.test.ts:960-999` — urutan wire subscribe + snapshot.
  - `test/audit-fix-live-progress.test.ts`, `test/continuation-phase1.test.ts`,
    `test/long-running-autonomy.test.ts`, `test/undo-session-hardening.test.ts`
    — pruning `before_messages` dan rewind fallback.
  - `desktop/test/session-history-cache.test.ts` — `session.history` skip saat
    cache hit.
  - `desktop/test/real-work.test.ts:144` — `BG_POLL_IDLE_MS = 12_000`.
  - `test/p2-daemon.test.ts:406-408` — `ack()` semantik cursor/out-of-range.
  - `desktop/test/desktop-store.test.ts` — urutan hydrate/replay, narasi
    antar-step, orphan turn, optimistic turn.
- **Session DB scope pool** hanya aktif di `createCliSession`
  (`beginSessionDbScope`, `cli/setup.ts:1058`); `openWorkspaceSessionDb`
  (dipakai `writeConsumerOffset`, `getApproval`, dll.) dan semua jalur read-only
  (`new Database(..., { readonly: true })`) membuka handle baru.
- **Normalisasi format content**: `safeContent` menyimpan string sebagai JSON
  string; prefix compare membandingkan raw column dengan hasil
  `normalizeMessageTupleForDedup` → `safeContent`, jadi perubahan format
  penyimpanan berisiko memutus resume/rewind.
- **Sessions DB schema begitu banyak migrasi aditif**; menambah kolom baru
  harus lewat pola `execAlter` + `SESSION_REQUIRED_COLUMNS` + stamp/migrasi
  yang ada, bukan mengubah format lama secara destruktif.
- **Protocol `DAEMON_PROTOCOL = 1`** adalah kontrak; field pesan hanya boleh
  additive dan perilaku default harus mempertahankan klien/tes lama.
- **Security/durability**: jangan melemahkan fsync intent journal, hardening
  tmp/index shadow-git, batas frame/SSE, sanitasi pesan, atau guard epoch/CAS.

## 2. Desain penyempurnaan per workstream

### WS-A — Riwayat sesi & replay (P0)

**Tujuan:** buka/pindah sesi panjang tidak lagi memuat/memutar seluruh histori
dua kali.

**Perubahan inti:**
1. `session.history` (opsional, additive):
   - Argumen: `{ sid, turnLimit?: number, beforeOrdinal?: number }`.
   - Respons tambahan: `{ window: { fromEventSeq, fromSeq, hasMore, nextBeforeOrdinal, totalTurns } }`.
   - Default tanpa argumen = perilaku lama (semua), agar test/klien lama tetap
     jalan. Desktop meminta window awal (mis. 40–60 turn atau `TRANSCRIPT_INITIAL_WINDOW`
     + buffer) lalu memuat halaman lebih lama saat "load earlier".
   - `turns` dan `messages` dipotong konsisten per turn (`beforeSeq`/`beforeEventSeq`),
     dengan fallback aman untuk sesi terkompaksi/rewind/legacy (jika mapping
     tidak yakin → halaman lebih konservatif/full).
2. `subscribe` additive:
   - Tambah field opsional `snapshot?: boolean` (default `true`) dan/atau
     kapabilitas `welcome.capabilities` (`subscribe-no-snapshot`,
     `subscribe-event-batch`). Server hanya menghormati opt-out jika capability
     klien/feature aktif; client lama tetap menerima urutan lama.
   - Desktop/TUI setelah hydrate memakai `from = fromEventSeq` (event pertama
     window) atau `"tail"` bila sudah punya state lengkap; simpan cursor per
     `(workspace, sid)` agar switch balik tidak replay dari 0.
   - Replay penuh `from=0` hanya untuk permintaan eksplisit / recovery.
3. `session.history` + replay event jangan duplicate: Desktop store perlu
   jalur yang jelas: `messages/turns` = basis window; events replay =
   aktivitas/receipt untuk turn window (`fromEventSeq`); event lebih lama
   dimuat bersama halaman turn lebih lama (atau `session.view` di tahap B).
4. Batching (tahap B): pesan `event_batch` per halaman replay (array event),
   satu `JSON.stringify`/frame; client memproses batch dengan cursor/ack yang
   sama.

**Risiko & mitigasi:**
- *Riwayat terpotong/narasi hilang*: window harus memotong di batas turn
  (`beforeOrdinal`/`beforeSeq`), bukan di tengah tool/narasi; pertahankan
  fallback full jika data kompaksi/legacy meragukan; tambah test
  compacted/rewound/continued/parallel tool + urutan hydrate/replay.
- *Replay window kehilangan aktivitas turn lama*: replay dari `fromEventSeq`
  harus diuji untuk turn yang punya tool paralel, subagent, approval, dan
  continuation; jika `fromEventSeq` -1/0 fallback replay 0.
- *Kompatibilitas protokol*: semua field/opsi additive; default lama;
  capability negotiation; test client lama vs server baru dan sebaliknya.
- *Race hydrate/replay*: pertahankan `hydratedTurnsSnapshot`, `resetForReplay`,
  `seenEventSeqs`, dan urutan event; test 3 urutan IPC yang sudah ada.

### WS-B — Persistensi per turn (P0)

**Tujuan:** turn start/save tidak lagi menyalin seluruh histori.

**Perubahan inti:**
1. `beginSessionTurn`:
   - Tambah input opsional `beforeSeq?: number` / `beforeMessageCount?: number`.
   - Produksi (`cli/setup.ts:3778`) berhenti memanggil
     `loadThreadHistoryWithSeq(...).map(...)`; cukup kirim `beforeSeq` yang
     dihitung murah (count/max seq/history buffer yang sudah dipegang) dan
     `beforeEventSeq`; `before_messages` tidak perlu diisi (simpan `'[]'`).
   - API lama dengan `beforeMessages` tetap didukung untuk test/klien internal;
     jika diberikan, terapkan cap sebelum scrub/stringify (mis. potong/omit
     jika melebihi batas, simpan metadata pruned).
   - Pastikan `beforeSeq` cocok dengan `messages` kanonik setelah kompaksi/
     branch; tambah helper `countThreadMessages` murah berbasis index/thread
     row bila aman.
2. `saveSession` fast path:
   - Fase A: cache `WeakMap<Message, Norm>` (atau cache hanya untuk content
     string immutable) agar `normalizeMessageTupleForDedup` tidak
     `JSON.stringify` ulang semua pesan lama tiap persist; tetap bandingkan
     dengan raw rows DB sehingga tamper detection tetap aktif.
   - Fase B (opsional): kolom/hash prefix atau cursor persist (aditif) untuk
     menghindari `SELECT *` seluruh messages saat append; harus tetap
     mendeteksi perubahan baris lama (test tamper).
3. Kurangi scan DB lain di jalur persist: `ensureDefaultThreadInTxn` UPDATE
   massal `thread_id IS NULL` dan `recomputeThreadHead` dijalankan tiap save;
   tambah fast path bila thread sudah lengkap/head diketahui (tetap CAS).
4. Instrumentasi `perfCount`: `persist.beforeMessagesBytes`,
   `persist.saveSession.scanMs`, `persist.threadUpdateMs`.

**Risiko & mitigasi:**
- *Rewind rusak*: fallback SQL sudah ada; tambah test eksplisit untuk sesi
  baru, >5 turn, kompaksi, branch, failed turn tanpa pesan, dan legacy tanpa
  `before_messages`; verifikasi `beforeSeq` identik dengan `loadThreadHistory`.
- *Keamanan tamper/prefix*: jangan skip perbandingan DB; cache normalisasi
  hanya menghemat serialisasi input, bukan bukti isi DB; test tamper lama
  tetap wajib lulus. Hash/cursor phase B wajib invalidasi saat ada mismatch
  dan gagal-closed (RefusedHistoryRewrite).
- *Kompatibilitas DB*: tidak ada perubahan format di fase A; fase B memakai
  `ALTER TABLE` additive + `SESSION_REQUIRED_COLUMNS` + migrasi stamp.
- *Race konkuren*: tetap dalam transaksi `BEGIN IMMEDIATE` + expectedEpoch;
  jangan menambah cache lintas proses.

### WS-C — Polling/session list & koneksi SQLite (P1)

**Tujuan:** sidebar tetap segar tanpa membuka belasan DB tiap poll.

**Perubahan inti:**
1. Manfaatkan push `sessions_changed` yang sudah ada (`daemon-manager.ts`
   meneruskannya ke renderer): debounce refresh di renderer (mis. 100–200 ms),
   dan buat `listSessions` di daemon/main memakai cache ringkasan per
   workspace/stamp. Cache diinvalidasi saat manage/rename/archive/delete,
   turn terminal, dan `session.listAll` jika stamp berubah.
2. Kurangi polling: saat daemon terhubung dan push sehat, naikkan interval
   aktif/idle (mis. 15–30 dtk / 60 dtk) atau hentikan poll aktif; tetap
   fallback berkala + refresh saat window fokus/manual/peek. Untuk proyek
   latar, naikkan TTL snapshot (mis. 15–30 dtk) dan/atau pasang watcher stamp
   yang lebih murah; refresh hanya proyek yang stamp-nya berubah.
3. Konsolidasi read-only:
   - Helper `openReadOnlyWorkspaceSnapshot(cwd)` yang membuka **satu**
     koneksi `sessions.db` dan menjalankan ringkasan sesi + running dalam satu
     query/transaksi; buka `tasks.db` sekali untuk authorities.
   - Cache capability/schema per file stamp (hindari `PRAGMA table_info` +
     `sqlite_master` tiap poll).
   - Pool/handle read-only per workspace dengan cek inode/ukuran file; tutup
     pada eviction.
4. Query ringkasan: pertimbangkan kolom denormalisasi `turn_count`,
   `first_prompt`, `has_content` (additive via trigger/application write) atau
   cache ringkasan per sid; minimal hindari correlated subquery berulang untuk
   60 sesi setiap 3 dtk.

**Risiko & mitigasi:**
- *Live/status basi*: push + TTL/stamp + window focus refresh; fallback poll
  tetap ada; test daemon-manager cross-project, peek watch, session running
  selesai, rename/archive/delete, hidden project.
- *Update test interval*: `desktop/test/real-work.test.ts` mengunci
  `BG_POLL_IDLE_MS = 12_000`; ubah test bersama kontrak baru, bukan diam-diam.
- *Koneksi SQLite tergantung Windows/EBUSY*: handle readonly ditutup saat
  eviction, retry busy existing, cek inode; jangan menahan handle saat rmSync
  test; test Windows cleanup.
- *Cache stale setelah edit DB eksternal*: stamp file (`mtime/size/ino`) +
  validasi versi; jangan cache lintas stamp.

### WS-D — Protokol daemon, ack, SSE, token (P1/P2)

**Perubahan inti:**
1. **Ack offset**: fase 1 pakai handle session-scope/ter-pool (bukan buka
   handle baru tiap ack) dan satukan update; fase 2 buffer offset per
   consumer di memori, flush saat turn terminal/flush periodik (~250 ms)/
   unsubscribe/close. Jamin reconnect tetap at-least-once dan cursor tidak
   mundur; test `ack_ok`, `resume`, overflow/out-of-range.
2. **Live delta**: server-side coalesce text/thinking per window ~16 ms atau
   batch frame (capability-gated); jaga urutan dengan event durable
   (`createOrderedDomainPublisher`) dan ack cursor.
3. **Snapshot/replay**: capability opt-out snapshot; batch replay
   (`event_batch`) di fase B; query frontiers/head/range satu koneksi.
4. **SSE bounds**: fast path scan per chunk (`indexOf(0x0a)` + hitung panjang
   tanpa loop byte), tetap validasi CR/LF, incomplete frame, batas frame/total;
   parity test dengan implementasi lama pada chunk acak/CRLF/payload besar.
5. **Estimasi token**: hitung satu estimator aktif per request; heuristik
   `minicodeEstimator` hanya lazy untuk kalibrasi/diagnostik atau pakai nilai
   yang sudah dihitung; stabilkan referensi `tools` per turn; test hasil
   admission/kalibrasi identik pada batas budget.

**Risiko & mitigasi:**
- *Kehilangan event/duplikasi*: replay always dari cursor monotonic; ack
  flush tidak mengubah cursor lokal; consumer dedupe `seq`; test reconnect
  setelah crash/ack tertunda, queue overflow, backpressure.
- *Snapshot dihapus memutus klien lama*: default tetap `snapshot=true`; opt-out
  hanya lewat capability; test wire compatibility.
- *Frame batching mengubah urutan/ack*: batch tetap satu cursor per event
  atau ack batch max seq; test `tail_marker`, replay_done, live ordering
  (`p13-live-durable-ordering`), multi-consumer.
- *SSE fast path salah hitung CRLF*: property/fuzz test byte-for-byte vs old
  implementation; failed check = fail-closed dengan error yang sama.
- *Token estimator undercount*: jangan menghapus fallback kalibrasi; test
  model BPE/non-BPE, CJK/JSON/kode, ratio boundary, no silent budget expansion.

### WS-E — Checkpoint, journal, cache/memory, renderer (P1/P2)

**Perubahan inti:**
1. **Checkpoint lazy/delta**:
   - Turn tanpa tool mutasi workspace → skip pre/post snapshot (read-only
     tools/chat). Tentukan dari event tool yang benar-benar dieksekusi; untuk
     `bash`/git/MCP/remote yang bisa mengubah file tetap wajib snapshot.
   - Reuse post-tree turn N sebagai pre-tree turn N+1 bila tidak ada
     perubahan eksternal terdeteksi; fallback full bila stamp/status worktree
     berubah/tidak yakin.
   - Jangan skip durability untuk turn yang mengubah file; test rewind/undo,
     perubahan via bash, turn gagal yang sempat mengubah file.
2. **Journal**: tetap fsync intent sebelum efek. Fase 1 reuse file handle
   append per sesi (kurangi open/close); fase 2 opsional group-commit
   terminal dengan feature flag + crash/recovery test, bukan default diam-diam.
3. **Cache LRU/TTL**:
   - Desktop main: cap `#crossProjectCache`, `#workspaceMetaCache`,
     `#workspaceSessionsCache`, `#touchedCwds`, `#clientPool` (sudah ada
     overflow) dan buang workspace yang di-hide/tidak recent.
   - `workspaceFilesCache`: prune entri > TTL/size cap.
   - `repomapMemo/depGraphMemo/compactMapMemo`: LRU cap per cwd, jangan simpan
     `contentsByPath` bila ekstraksi simbol sudah cukup; evict saat workspace
     idle.
   - TaskStore: tutup handle workspace idle; `SessionDraftStore`: cap total
     sesi/karakter/lampiran.
4. **Renderer**:
   - Cache HTML part turn per revision/segmen; update `assistantText` secara
     inkremental; hanya rebuild part yang berubah.
   - Tambah metrik opt-in WebView (`longtask`, frame delta, DOM size) dan
     benchmark streaming 100 KB/sesi 1000 turn; jangan refactor besar tanpa
     data.

**Risiko & mitigasi:**
- *Undo kehilangan perubahan*: checkpoint skip hanya untuk turn yang
  terbukti tanpa mutasi; fallback snapshot full untuk semua tool yang tidak
  pasti; test rewind untuk bash/git/failed turn dan perubahan eksternal.
- *Crash durability*: intent fsync tidak diubah; group-commit terminal hanya
  opt-in dengan test crash-injeksi dan default aman.
- *Cache stale/eviction*: cache hanya mempercepat derivasi murni; setiap
  cache punya stamp/inode/TTL dan fallback hitung ulang; eviction tidak boleh
  mengubah hasil (test determinisme).
- *Memory turun tapi latency naik*: LRU terlalu kecil bisa memicu rebuild
  repomap; ukur hit rate + p95 sebelum memilih cap.
- *Renderer mismatch*: cache part harus di-key oleh revision+segmen+lang dan
  di-invalidate oleh panel expand/attachment/finalisasi; test urutan DOM,
  seleksi, scroll, streaming fence.

## 3. Tahapan eksekusi & dependency

### Fase 0 — Guardrail + instrumentasi (wajib sebelum optimasi)

- Tambah metrik opt-in (tanpa biaya default): bytes `session.history`,
  jumlah event replay/snapshot, DB open/query count per poll, ack transaction
  count, `before_messages` bytes, durasi checkpoint/journal,
  `performance.now` breakdown di daemon. Tambah benchmark stress sintetis
  (sesi 2000 turn/5 MB, 8 workspace, stream 100 KB, 500 event/menit).
- Feature flag terpusat (env/config) untuk semua perubahan perilaku besar:
  `MINICODE_PERF_FAST_SESSION`, `MINICODE_PERF_OPT_SUBSCRIBE`,
  `MINICODE_PERF_LAZY_CHECKPOINT`, dll. Default **off** sampai test/benchmark
  membuktikan aman, lalu on bertahap.
- Snapshot baseline angka sebelum menyentuh perilaku.

### Fase 1 — Quick wins aman (estimasi 1–2 iterasi)

1. WS-B: hentikan `before_messages` full-history di produksi; tambah
   `beforeSeq`; hapus `loadThreadHistoryWithSeq` kedua di turn start.
2. WS-C: konsolidasi koneksi read-only + cache schema/capability; perbesar
   TTL cross-project; debounce push `sessions_changed`; naikkan interval poll
   dengan push fallback (update test terkait).
3. WS-A: `session.history` optional `turnLimit`; Desktop memakai window awal;
   `subscribe` capability opt-out snapshot + from `fromEventSeq` bila aman.
4. WS-D/WS-B: ack memakai handle ter-pool + buffer flush periodik (dengan
   drain saat terminal/close); cache normalisasi `saveSession`.
5. WS-E: LRU cap cache yang jelas aman (workspace files, desktop caches).

### Fase 2 — Struktural (setelah Fase 1 terukur)

1. Event batch replay + ack batch final; kurangi frame per event.
2. `session.view`/pagination penuh untuk load-earlier + cursor per sesi.
3. Checkpoint lazy/reuse tree; journal handle reuse.
4. SSE fast path + token estimator satu pass.
5. Renderer part cache + metrik frame WebView.

### Fase 3 — Opsional/eksperimental

- Offload SQLite/CPU berat ke worker/thread (jika profiling menunjukkan
  blocking event loop masih signifikan).
- Format frame biner/kompresi untuk replay besar; `session.view` versi
  server-side terproyeksi penuh.
- Evaluasi ulang arsitektur `presentation_events` vs `messages` (single
  source of projection) setelah metrik Fase 2.

## 4. Risk register & mitigasi menyeluruh

| Risiko | Dampak | Pencegahan | Deteksi/verifikasi | Rollback |
|---|---|---|---|---|
| Riwayat terpotong/paginasi salah | Narasi/aktivitas hilang | Potong di batas turn (`beforeOrdinal`/`beforeSeq`), fallback full untuk legacy/compact/rewind, test multi-turn/paralel/subagent | Test store hydrate/replay 3 urutan, compact/rewind/e2e | Flag matikan paginasi → perilaku lama |
| Rewind rusak karena `beforeMessages` hilang | Undo/redo salah | Pertahankan fallback SQL yang ada; `beforeSeq` eksplisit; test >5 turn, gagal, kompaksi, branch | Suite rewind/undo + stress sesi besar | Flag `PERF_FAST_TURN` off; API lama tetap |
| Tamper/prefix check bocor | Kehilangan keamanan data | Jangan skip perbandingan DB; cache hanya normalisasi input; hash/cursor fail-closed | Test tamper lama + test mismatch hash/prefix | Revert fast path; pertahankan schema additive |
| Sidebar basi setelah poll dikurangi | Status live/sesi tidak update | Push `sessions_changed` + debounce + TTL/stamp + refresh fokus + fallback poll; test watcher peek/remote | Metric stale age, test cross-project/running selesai | Kembalikan interval lama via flag |
| Poll DB masih berat | Latensi main process | Satu koneksi per snapshot, cache stamp, kill query correlated via cache/denormalisasi | Hitung DB open/query per poll; profiler | Flag cache → query langsung |
| Snapshot opt-out memutus klien lama | Protokol rusak | Default snapshot tetap; capability negotiation; field/opsi additive; test wire lama | `p2-daemon` compatibility test, mixed version smoke | Jangan kirim opt-out jika capability absen |
| Replay batch/urutan event salah | State UI/durable salah | Batch mempertahankan seq/order; ack cursor max; backpressure; test ordering | `p13-live-durable-ordering`, multi-consumer, replay_done/tail | Flag batch off → mode per-event |
| Ack buffer hilang saat crash | Event ter-replay/duplikat | Flush terminal/close/periodik; cursor memori monoton; consumer dedupe `seq`; ack tidak pernah mundur | Test reconnect/ack/latency; crash simulasi | Flush langsung (mode lama) |
| SSE fast path salah batas CRLF | Stream gagal/terima data terpotong | Parity/fuzz test byte-for-byte vs lama; fail-closed error sama; no skip total/frame cap | Unit/properti + fixture chunk acak | Flag `SSE_FAST_PATH` off |
| Estimasi token undercount | Over-budget/request gagal | Satu estimator aktif + fallback kalibrasi; test BPE/non-BPE/CJK/JSON; jangan silent cap | Test admission/budget + benchmark token | Kembalikan double-pass |
| Checkpoint skip melewatkan mutasi | Undo kehilangan file | Skip hanya turn tanpa tool mutasi; tool tak dikenal selalu snapshot; test bash/git/failed/external | Test rewind + checkpoint notes; metric skip/ratio | Flag lazy checkpoint off |
| Journal batching melemahkan durability | Crash kehilangan bukti | Intent tetap fsync; terminal batch opt-in + crash injection; default aman | Suite recovery + fault injection | Revert ke fsync per terminal |
| Cache eviction/stale | Data salah/latensi naik | Stamp/inode/TTL + recompute on miss; LRU size diukur | Test determinisme + hit-rate/p95 | Naikkan cap / matikan LRU |
| Renderer part cache stale | Tampilan/selection rusak | Key revision+segmen+lang; invalidasi event panel/finalisasi; test DOM/scroll/selection | Desktop tests + WebView smoke streaming | Flag part-cache off |
| Perubahan kontrak test/docs | CI merah/ambigu | Update test bersama kontrak, docs architecture/event/protocol; owner cue sebelum gate | Targeted tests + lint/tsc; gate hanya atas aba-aba | Revert commit/flag |

## 5. Metrik keberhasilan yang disarankan

- Pindah sesi 500 turn: payload `session.history` turun ≥70%, jumlah event
  replay turun ≥70%, p95 switch (daemon state + render window) turun ≥50%.
- Sesi 5 MB: `before_messages` bytes produksi = 0; persist/begin turn p95
  turun ≥60%; tidak ada lonjakan WAL per turn.
- Sidebar: DB open/query per poll turun ≥80%; poll idle tidak memicu scan
  semua proyek; push refresh <200 ms.
- Daemon: ack transaction count turun ≥90% (batch/flush), max sync block
  event loop turun; ukuran frame replay/batch turun signifikan.
- Memori: RSS daemon/main stabil setelah 20 workspace/sesi dibuka-tutup.
- UI: WebView p95 frame streaming 100 KB <16.7 ms (target), tidak ada
  kehilangan narasi/turn pada 3 urutan IPC.

## 6. Urutan keputusan pemilik

Rekomendasi eksekusi dimulai dari **Fase 0 + Fase 1** (risiko rendah, dampak
paling besar). Fase 2 memerlukan persetujuan setelah angka baseline/benchmark
Fase 0 tersedia. Semua perubahan besar wajib lewat feature flag dan verifikasi
targeted test dulu; gate penuh hanya dijalankan atas aba-aba pemilik.

## 7. Status implementasi (2026-12-23, working tree)

Sudah diterapkan & diverifikasi (tsc root+desktop, lint, targeted tests):

- **WS-B**: produksi `cli/setup.ts` tidak lagi memuat/menyalin `beforeMessages`;
  `beginSessionTurn` menerima `beforeSeq` eksplisit, `countThreadMessages` murah,
  `before_messages` disimpan `'[]'` (rewind memakai fallback SQL yang sudah ada).
  `saveSession` memakai cache normalisasi WeakMap untuk field primitif tanpa
  melemahkan prefix compare DB.
- **WS-A**: `session.history` menerima `turnLimit`/`beforeOrdinal` additive dan
  mengembalikan `window` (`fromSeq`, `fromEventSeq`, `fromOrdinal`, `hasMore`,
  `nextBeforeOrdinal`, `totalTurns`), dengan fallback full untuk sesi
  terkompaksi/legacy. Desktop memuat window 40 turn (env
  `MINICODE_DESKTOP_HISTORY_TURNS`), punya RPC `loadEarlierHistory`, tombol
  "Tampilkan pesan sebelumnya" memuat halaman lebih lama, hidrasi memakai ID
  turn global dari durableTurns, dan subscribe mulai `fromEventSeq`.
  Server menerima `subscribe.snapshot=false` additive (capability
  `subscribe.snapshot.optout`); Desktop opt-out karena tidak memakai snapshot.
- **WS-C**: sidebar memakai satu koneksi read-only untuk summary+running,
  push `sessions_changed` di-debounce 150 ms, poll active/idle 8s/30s, TTL
  cross-project 15s, daemon `listStoredWithOwners` cache per stamp DB, cache
  workspace/LRU dibatasi.
- **WS-D**: `boundedSseBody` memakai fast path run byte + `indexOf`; snapshot
  opt-out; ack coalescing Desktop/TUI memang sudah ada sebelumnya (dipertahankan).
- **WS-E**: LRU untuk memo repomap, cache workspace-files, draft store, dan
  handle TaskStore. Checkpoint lazy sempat dicoba lalu dikembalikan karena test
  kontrak `checkpoint-lifecycle` mewajibkan manifest checkpoint juga untuk turn
  tanpa tool (perilaku lama dipertahankan).

Ditunda karena risiko perubahan kontrak/UI (dokumentasi tetap di atas):
event batch wire-level (IPC Desktop sudah batch replay 400 event), estimasi
token satu pass (perlu kalibrasi ulang), journal handle reuse/group-commit,
checkpoint lazy/reuse tree, renderer part-cache, denormalisasi SQL sidebar.

Verifikasi yang dijalankan: `tsc --noEmit` root+desktop bersih, `bun run lint`
bersih (988 file), Desktop suite **382 pass / 0 fail**, targeted root
(persistence/rewind/daemon/SSE/checkpoint) **57 pass / 0 fail**, plus test baru
`test/perf-history-window.test.ts`, `desktop/test/history-pagination.test.ts`,
dan test opt-out snapshot di `test/p2-daemon.test.ts`. Gate penuh tidak
dijalankan (belum ada aba-aba pemilik).
