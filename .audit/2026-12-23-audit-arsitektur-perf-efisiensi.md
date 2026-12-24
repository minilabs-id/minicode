# Audit Mendalam Arsitektur Performa & Efisiensi — MiniCode v0.91.2

Tanggal: 2026-12-23. Mode: **read-only audit** (tidak ada source yang diubah).
Lingkup: CLI/TUI, daemon + protokol IPC, Desktop main/renderer, session
persistence/ledger, context/token budget, provider SSE, checkpoint/git, task
store, cache/memory. Verifikasi: `tsc` root + Desktop bersih, seluruh Desktop
test (sebelum audit ini) 381 pass/0 fail; benchmark lokal dijalankan ulang.

## Ringkasan eksekutif

Efisiensi jangka pendek (render TUI, reducer, input, compact) sudah kuat.
Masalah performa terbesar sekarang ada di **batas sesi/daemon/Desktop**, bukan
di renderer:

1. **Double full-history load** saat membuka sesi Desktop: `session.history`
   mengirim seluruh pesan/turn, lalu Desktop juga subscribe dari event `0`
   → replay seluruh `presentation_events`; daemon juga mengirim `snapshot`
   400 event yang tidak dipakai client.
2. **Persistensi per turn masih O(panjang histori)**: setiap turn start
   membaca ulang seluruh histori lalu menyimpan salinan JSON
   `before_messages`; `saveSession` juga membaca + men-serialisasi ulang semua
   pesan lama untuk prefix-compare. Total kerja per sesi ~kuadratik.
3. **Polling sidebar Desktop** membuka beberapa SQLite read-only per proyek
   setiap 3/12 detik, termasuk PRAGMA introspeksi skema dan beberapa DB
   (`sessions.db` + `tasks.db`) tanpa connection pooling.
4. **Protokol event per-frame**: replay mengirim satu frame JSON per event,
   ack durable menulis SQLite sinkron per ack (180 ms coalesce), live delta
   per chunk tanpa batching server-side.
5. **Cache proses panjang tanpa eviction** (Desktop main + daemon: cross
   project cache, repomap memo yang bisa menyimpan isi file, task DB handles,
   workspace file cache). Daemon Desktop hidup permanen (`idleTimeoutMs: 0`).
6. **I/O berat per turn**: shadow-git `git add -A` + `write-tree` dua kali per
   turn EXECUTE, journal fsync dua kali per tool mutasi, dan checkpoint/tree
   diff diselesaikan sebelum turn dianggap selesai.

## Pengukuran yang dijalankan

### Benchmark bawaan (hasil lokal)

- `bench-render`:
  - TUI `long-2000 / view 80x24`: p50 **0.004 ms**, p95 0.005 ms
  - `burst-500 deltas + view`: p50 **1.773 ms**, p95 3.235 ms
  - `reducer / 5000 tool events`: p50 **20.198 ms** (~4 µs/event)
  - `reducer / 1000 turn events`: p50 **0.372 ms**
- `bench-typing`:
  - keystroke skenario 2000 baris: p50 **0.32–0.38 ms**, ~2.1–2.6 rb keys/s
  - `wrap composer · prompt 5000 @100`: **180 µs/op**
  - `renderFooter · 100 cols` cache hit: ~0.66 µs; miss: 11.5 µs
  - burst 500 char tanpa bracketed: 7.16 ms (1 paint)
- `bench-early-microcompact`: penghematan token **79.9% / 91.2% / 94.7%**
  pada sesi sedang/panjang/ekstrem.
- `desktop/bench/ui-stream-smoke.ts`:
  - markdown 50 KB: p50 **1.775 ms**, p95 2.975 ms
  - reducer delta store: <0.01 ms p50 (catatan: fixture bench ini tidak
    menulis `textDelta` ke turn karena `sid` tidak cocok — hasil store-nya
    hanya valid sebagai smoke parsing, bukan bukti performa streaming UI).

### Benchmark khusus audit ini (temp workspace, dibersihkan)

Syntetic `saveSession` incremental + `beginSessionTurn`/`settleSessionTurn`
(600 char/pesan):

| histori | `saveSession` | `beginSessionTurn` | `settleSessionTurn` |
|---:|---:|---:|---:|
| 100 pesan (~64 KB) | 11.5 ms | 17.9 ms | 10.3 ms |
| 400 pesan (~256 KB) | 16.7 ms | 16.8 ms | 12.7 ms |
| 800 pesan (~512 KB) | 21.2 ms | 20.8 ms | 14.6 ms |

Artinya satu turn di sesi 512 KB bisa membayar ~21 ms `saveSession` + ~21 ms
`beginSessionTurn` + ~15 ms `settleSessionTurn` ≈ **57 ms sinkron** di event
loop daemon (belum termasuk baca histori `loadThreadHistoryWithSeq` di start
turn, flush presentasi, checkpoint git, dan journal). Ini belum termasuk
pertumbuhan O(n²) untuk sesi yang jauh lebih besar.

## Temuan (prioritas)

### P0-1 — Double full-history load saat membuka sesi Desktop

**Bukti:**
- `desktop/src/bun/daemon-manager.ts:2494-2553` memanggil
  `session.history` (semua `messages` + `turns`) dan lalu
  `client.subscribe(live.sid, 0)`; jalur watch/rename juga subscribe `0`
  (`:2217`, `:2775`).
- `cli/commands/daemon-interactive.ts:1028-1051` `sessionHistory`:
  `loadSession` (SELECT * semua messages + decode JSON), `listUserTurns`,
  `loadSessionUsageSummary`, lalu `sanitizeJsonMessages` mengkloning seluruh
  array; `sanitizeJsonMessages` dipanggil untuk seluruh histori.
- `src/daemon/server.ts:500-520`: setiap subscribe menghitung frontiers,
  mengirim `snapshot` (hingga 400 event terakhir, `buildSnapshot` di
  `src/daemon/feed.ts:85-113`) lalu replay dari `fromSeq`.
- `desktop/src/bun/daemon-manager.ts` tidak menangani pesan `snapshot`
  (`handleServerMessage` hanya `subscribed`/`event`/`tail_marker`/...): JSON
  snapshot 400 event tetap diserialisasi, dikirim lewat TCP, diparse client,
  lalu dibuang.
- `desktop/src/mainview/store.ts:1161-1269` menghidrasi turn dari `messages`
  (`buildTurnsFromMessages`) sementara `applyReplayBatchToStore` (`:1472-1479`)
  juga memproses seluruh event replay yang sama; `TRANSCRIPT_INITIAL_WINDOW = 14`
  tetapi seluruh histori tetap ditransfer.
- `src/daemon/server.ts:550-580` replay satu frame `event` per event;
  `src/daemon/framing.ts:15-22` `JSON.stringify` + alokasi/copy Buffer per
  frame.

**Dampak:** buka/pindah sesi panjang = beberapa kali baca seluruh histori
(SQLite decode + JSON clone + IPC serialize/parse) + seluruh event durable
replay + hydrate ganda di renderer. Semakin panjang sesi, semakin lambat dan
puncak memorinya naik (dua representasi besar sekaligus). Ini kemungkinan
penyebab utama “switch sesi terasa berat” pada sesi panjang.

**Rekomendasi arsitektur:**
- Tambah API `session.view` / `session.history` **berhalaman** (mis. 20–50 turn
  terakhir + ringkasan/indeks), bukan seluruh `messages`/`turns`.
- Pisahkan “hydrate dari histori” dan “replay event”: kalau client sudah
  menghidrasi dari `messages` + metadata, subscribe dengan `from = head+1`
  atau `tail` (plus checkpoint offset per sesi), bukan `0`. Replay penuh hanya
  untuk permintaan eksplisit / verifikasi.
- Jangan kirim `snapshot` kecuali client memintanya (capability/flag di
  subscribe); hilangkan snapshot 400 event yang saat ini dibuang.
- Batch event replay dalam satu frame (array event per halaman) dan/atau
  kompresi frame; satu `JSON.stringify` per batch, bukan per event.
- Di renderer, hanya bangun DOM untuk slice yang terlihat; simpan event cursor
  per sesi agar switch balik tidak replay ulang.

---

### P0-2 — Snapshot `before_messages` per turn + saveSession O(histori)

**Bukti:**
- `cli/setup.ts:3778-3784` setiap mulai turn memanggil
  `loadThreadHistoryWithSeq(...).map(row => row.message)` untuk mengisi
  `beforeMessages` ke `beginSessionTurn`.
- `src/session/persistence.ts:2113-2165` `beginSessionTurn` me-scrub rekursif
  (`scrubStoredValue`) lalu `JSON.stringify` seluruh histori ke kolom
  `turn_ledger.before_messages`. `settleSessionTurn` (`:2171-2250`) baru
  memangkas menjadi 5 turn terbaru + batas 2 MiB **setelah** baris besar
  ditulis; jadi setiap turn tetap membayar serialisasi + tulis WAL penuh.
- `saveSession` (`:929-1178`) membaca `SELECT ... FROM messages ORDER BY seq`
  semua baris lalu membandingkan prefix dengan
  `normalizeMessageTupleForDedup` (`:825-838`) yang memanggil `safeContent`
  → `JSON.stringify` untuk content/toolCalls/reasoning setiap pesan, setiap
  persist. Persistensi append-only sudah benar, tetapi biaya prefix-compare
  tetap O(total histori bytes).
- Benchmark di atas: ~11–21 ms `saveSession`, ~17–21 ms `beginSessionTurn`,
  ~10–15 ms `settleSessionTurn` per turn pada histori 64–512 KB.

**Dampak:** CPU + alokasi + WAL/SQLite write per turn tumbuh linear dengan
histori (total sesi kuadratik); memblokir event loop daemon (Bun SQLite sync)
dan memperlambat turn start/finish, terutama pada Desktop yang menunggu
`persistCurrent` + checkpoint.

**Rekomendasi:**
- Jangan simpan `before_messages` penuh. Rewind sudah punya `before_seq` dan
  `messages` kanonik + checkpoint; simpan hanya metadata (`beforeSeq`,
  `beforeEventSeq`, checkpoint/tree id) atau delta terbatas. Jika snapshot
  diperlukan untuk forensik, potong **sebelum** serialisasi dan pakai
  kompresi/table terpisah dengan retensi ketat.
- Hilangkan `loadThreadHistoryWithSeq` kedua di awal turn; `persistCurrent`
  sudah memegang buffer histori. Untuk `beginSessionTurn` cukup kirim panjang
  (`beforeMessages.length`) atau prefix hash, bukan seluruh array.
- Optimalkan `saveSession` prefix-compare: simpan hash per pesan/prefix atau
  bandingkan langsung kolom mentah tanpa `JSON.stringify` ulang; gunakan
  cursor/`seq` dan append-only fast path jika `messages.length` tumbuh dan
  belum ada rewrite.
- Instrumentasi `perfCount` sudah ada untuk `saveSession`/presentation; tambah
  metrik ukuran payload `before_messages` dan durasi `beginSessionTurn`.

---

### P1-1 — Polling sidebar Desktop membuka banyak SQLite/scan berulang

**Bukti:**
- `desktop/src/mainview/index.ts:2846-2900`: poll adaptif 3 dtk saat run aktif,
  12 dtk saat idle, memanggil `rpc.request.listSessions()`.
- `desktop/src/bun/daemon-manager.ts:2594-2606`: `listSessions` → daemon
  `session.listAll` lalu `#mergeCrossProjectSessions` (`:2106-2147`) untuk
  hingga 8 recent workspace; tiap proyek `#workspaceFilesStamp` = 5 `statSync`
  dan cache snapshot TTL hanya **5 dtk** — poll 12 dtk selalu me-refresh
  hampir semua proyek.
- `readWorkspaceSessionsSnapshotReadOnly` (`:549-620`):
  `listSessionSummariesReadOnly` buka `sessions.db` readonly lalu jalankan
  `PRAGMA table_info(sessions)`, cek `sqlite_master`, query dengan correlated
  `COUNT(*)`, `EXISTS(...)`, dan subquery `first_prompt` per sesi
  (`src/session/persistence.ts:2576-2660`); lalu `readActiveSessionAuthoritiesReadOnly`
  buka `tasks.db` (schema check + query); lalu `listRunningSessionsReadOnly`
  buka `sessions.db` lagi (readonly, query `runs`); lalu `discover` stat file.
- Di daemon, `listStoredWithOwners` (`cli/commands/daemon-interactive.ts:655-706`)
  melakukan pola yang sama untuk workspace aktif: authorities (tasks.db),
  running (sessions.db), `discover`, `listSessionSummaries` (sessions.db).
- `desktop/src/bun/daemon-manager.ts` tidak memakai connection pool untuk
  snapshot read-only; setiap panggilan `new Database(..., { readonly: true })`
  lalu `close()`.

**Dampak:** dengan 8 proyek, setiap poll bisa membuka belasan koneksi SQLite
dan menjalankan puluhan query/stat, meskipun daftar sesi jarang berubah. Ini
membebani main process Desktop dan disk (terutama Windows), serta menambah
latensi saat polling bertabrakan dengan aksi user.

**Rekomendasi:**
- Ubah sidebar menjadi **event-driven**: daemon mengirim `sessions_changed`
  dengan delta (sid, updatedAt, activeOwner, runStatus) saat sesi/run berubah;
  polling hanya fallback jarang (mis. 30–60 dtk) atau saat window fokus.
- Pool satu koneksi read-only per workspace (dengan cek inode/rotasi DB) dan
  gabungkan `listSessionSummaries` + authorities + running dalam satu
  koneksi/transaksi; cache hasil PRAGMA/schema per file stamp (seperti
  `migratedSessionStamps`).
- Naikkan TTL cache proyek latar saat idle / hanya refresh proyek yang
  stamp-nya berubah; jangan refresh semua proyek pada setiap poll.
- Hindari correlated subquery per sesi di setiap poll; simpan `turn_count`,
  `first_prompt`, `has_content` sebagai kolom terdenormalisasi atau cache
  ringkasan per sid yang diinvalidasi saat write.

---

### P1-2 — Protokol daemon: snapshot terbuang, replay per-event, ack = tulis SQLite sinkron

**Bukti:**
- `src/daemon/server.ts:495-520`: subscribe selalu `feed.frontiers()` (4 query
  DB), `buildSnapshot` lalu `feed.head()` dan `readRange` (query lagi), dan
  mengirim `snapshot` 400 event. `src/daemon/client.ts` tidak memproses
  `snapshot`, dan `desktop/src/bun/daemon-manager.ts` / `cli/daemon-tui-session.ts`
  hanya merespons event.
- `#replayRange` (`server.ts:540-580`) mengirim satu pesan `{t:"event"}` per
  event; setiap `#send` memanggil `encodeFrame` (`framing.ts:15-22`) yang
  `JSON.stringify` + `Buffer.from` + `Buffer.allocUnsafe` + copy.
- Ack: `desktop/src/bun/daemon-manager.ts:96` `ACK_COALESCE_MS = 180`;
  `#flushAck` → `client.ack` → server `#onAck` → `sub.ack` →
  `writeConsumerOffset` (`src/daemon/store.ts:38-72`): `openWorkspaceSessionDb`
  membuka handle baru, transaksi `BEGIN IMMEDIATE` SELECT+UPDATE/INSERT, commit,
  close — semua sinkron di event loop daemon.
- Live delta: `src/daemon/server.ts:753` mengirim satu frame `live_delta` per
  chunk dari provider; client Desktop baru menggabungkan delta setelah tiba
  (`DELTA_FLUSH_MS`), tetapi biaya TCP/JSON/parse per chunk tetap ada.

**Dampak:** subscribe = query berulang + transfer snapshot sia-sia + replay
ribuan frame; ack tiap 180 ms memicu transaksi SQLite sinkron dan membuka
handle baru; streaming cepat membebani serialisasi frame.

**Rekomendasi:**
- Hapus/opsionalkan `snapshot` (hanya bila client minta); satukan query
  frontiers/head/range menjadi satu koneksi/transaksi.
- Batch event replay dan live delta dalam array/frame periodik (~16–50 ms);
  bisa memakai `JSON.stringify` sekali per batch.
- Ack offset disimpan di memori daemon dan di-flush periodik/akhir turn/close
  (atau reuse handle session scope + satu transaksi batch); jangan buka/tutup
  DB tiap ack.
- Tambah dukungan `subscribe` dengan cursor per sesi di Desktop/TUI, bukan
  selalu `from=0`.

---

### P1-3 — I/O checkpoint + journal per turn/tool

**Bukti:**
- `cli/setup.ts:2903-2915` `captureBeforeTurn` memanggil `beginTurnSnapshot`
  setiap turn `EXECUTE` (kecuali readonly/plan); `finalizeTurnCheckpoint`
  (`:2944-2995`) memanggil `snapshotTree` post-turn; `shadow-git.ts:322-374`
  menjalankan `git add -A` + `git write-tree` + pin ref dengan index temp.
  Jadi dua scan penuh worktree per turn, di-await sebelum turn selesai.
  `skipResumeWorkspaceCheck` hanya melewati validasi resume, bukan checkpoint.
- `src/session/journal.ts:698-710` setiap intent/terminal/verification
  melakukan `open("a")` + `appendFile` + `fsync` + close. Satu tool mutasi
  biasanya menghasilkan minimal 2 fsync (intent + terminal).
- `src/session/checkpoint.ts:464` pre-turn snapshot dan `:291`
  `ephemeralTree` juga `git add -A` untuk diff tree.

**Dampak:** pada repo besar (terutama Windows/NTFS), scan git + fsync
mendominasi waktu turn selesai dan bisa memblokir antrean event/streaming.
Keamanan/undo membutuhkan durability, tetapi biayanya bisa dikurangi tanpa
menghapus bukti.

**Rekomendasi:**
- Checkpoint: reuse post-tree turn sebelumnya sebagai pre-tree turn berikutnya
  (incremental), atau buat snapshot hanya jika turn benar-benar memanggil
  tool mutasi (event `execution:completed`/dirty marker) atau ada perubahan
  worktree; `git status --porcelain` murah sebagai gate sebelum `git add -A`.
  Pertimbangkan `git add -A -- <dirty paths>` untuk edit yang diketahui, tetap
  fallback full untuk bash/git.
- Journal: tetap fsync untuk intent sebelum efek (keamanan), tetapi terminal
  bisa di-group/commit periodik atau gunakan file append + fsync batch saat
  akhir turn bila kontrak crash-recovery mengizinkan; ukur tradeoff dengan
  test recovery yang ada. Minimal hindari membuka/menutup file dua kali per
  tool dengan handle append yang di-reuse selama sesi.

---

### P1-4 — Cache proses panjang tanpa eviction (memory growth)

**Bukti:**
- `desktop/src/bun/daemon-manager.ts:1063-1075`: `#clientPool`,
  `#crossProjectCache`, `#workspaceMetaCache`, `#workspaceSessionsCache`,
  `#touchedCwds`, `#idleReapAttempts` adalah `Map`/`Set` yang tidak dipangkas;
  daemon Desktop `idleTimeoutMs: 0` (`:1470`) hidup terus setelah app ditutup.
- `src/session/workspace-files.ts:15` `workspaceFilesCache` TTL 15 dtk tetapi
  tidak menghapus entri kedaluwarsa; key per root+limit.
- `src/repo/repomap.ts:624-765` `depGraphMemo`, `repomapMemo`, `compactMapMemo`
  adalah Map per cwd tanpa LRU/eviction; jalur non-persist `depGraphMemo`
  menyimpan `contentsByPath` isi file. TTL hanya membuat rebuild, bukan
  membebaskan memori.
- `src/task/db/schema.ts` `handles` Map menyimpan handle SQLite per workspace
  sampai `closeTaskStoreHandle` dipanggil; `desktop-manager` membuka DB read-only
  baru tiap snapshot.
- `desktop/src/mainview/draft-store.ts` `SessionDraftStore` tidak dibatasi
  jumlah sesi (draft teks/lampiran) selama app hidup.

**Dampak:** memory RSS daemon/main process naik seiring banyak proyek/sesi dan
tidak turun; pada mesin dengan banyak workspace atau sesi besar bisa memicu
GC/swap/latensi.

**Rekomendasi:**
- Semua cache per-workspace diberi LRU cap + TTL sweeper (mis. max 8–16 cwd)
  dan ukuran byte; `depGraphMemo` jangan menyimpan `contentsByPath` bila
  `symbolsByPath`/cache ekstraksi tersedia, atau evict segera setelah format.
- Tutup `TaskStore`/SQLite handle workspace yang sudah tidak aktif (idle
  eviction) dan reuse handle saat snapshot.
- `#crossProjectCache` dibatasi ke recent workspace aktif; hapus entry project
  yang di-hide/di-forget.
- `SessionDraftStore` cap jumlah draft + total karakter/lampiran, buang LRU.

---

### P2-1 — Provider SSE memproses byte demi byte di JavaScript

**Bukti:** `src/providers/sse-bounds.ts:34-108` `boundedSseBody` melakukan
`for (const byte of value)` untuk setiap chunk guna menghitung `lineBytes`/
`frameBytes`; stream dibungkus `ReadableStream`/reader lagi sebelum parser
provider (`anthropic.ts:653`, `responses.ts:354`). Setiap chunk melewati loop
JS per byte + dua lapis reader.

**Dampak:** CPU naik proporsional jumlah byte stream (terutama output besar /
banyak token), padahal pemeriksaan bisa dilakukan per baris/`indexOf`.

**Rekomendasi:** fast path `Buffer.indexOf(0x0a)` / chunk tanpa newline hanya
menambah panjang; validasi CR/LF dan cap menggunakan indeks byte; atau
lakukan pengecekan batas di parser yang sudah memecah baris. Pertahankan
perilaku penolakan frame/total yang sama dan test batas.

---

### P2-2 — Estimasi token ganda + seluruh histori tiap request

**Bukti:** `src/app/session.ts:1564-1595`:
- selalu menghitung `localInputTokens` dengan `minicodeEstimator` atas
  `estimateMessages(messages)` + system + tools;
- lalu bila BPE tersedia atau `admittedFactor > 1`, menghitung lagi
  `inputTokens` dengan `estimator` (BPE/calibrated) atas messages + system +
  tools yang sama.
- Vendor `src/core/tokens.ts` sudah meng-cache per objek pesan/tool/system
  berdasarkan `cacheKey` (`:25-43`, `:148-199`), tetapi untuk model BPE kedua
  pass memakai cache key berbeda dan loop seluruh histori tetap dijalankan dua
  kali; `estimateTools(liveToolSchemas(), ...)` bergantung referensi objek
  skema yang bisa berubah.

**Dampak:** untuk histori besar/model BPE, overhead CPU di jalur kritis
sebelum request provider; juga memori alokasi string/JSON tool schema bila
objek tidak stabil.

**Rekomendasi:** pilih satu estimator aktif per request; hitung estimator
heuristik hanya lazily bila benar-benar dibutuhkan untuk kalibrasi/diagnostik
(atau kalibrasi dari `lastRequestLocalEstimate`). Pertahankan objek schema tool
stabil per turn; cache total system/tools per `(cacheKey, systemHash,
toolsVersion)`.

---

### P2-3 — Renderer Desktop: sisa biaya turn aktif & monolit

**Bukti:**
- `desktop/src/mainview/store.ts:482-497` `syncTurnDerived` menggabungkan
  seluruh segmen teks/thinking (`join("\n\n")`) pada setiap delta.
- `desktop/src/mainview/index.ts:4580-4760` `buildTurnInnerHtmlParts`
  membangun ulang HTML string semua blok turn aktif + `buildTurnDisplayBlocks`
  + `summarizeTurnFooter` tiap render pump; patch streaming sudah incremental
  untuk tail tetapi part list tetap dihitung ulang.
- `desktop/src/mainview/index.ts` ~10.9k baris / 443 KB; bundle WebView ~545 KB
  (parse/compile startup). `renderTranscript` tetap membuat signature string &
  map per frame; `layoutResponsiveFooter` membaca layout saat resize (sudah
  dikoales).
- Benchmark TUI/markdown/reducer bagus; belum ada pengukuran frame WebView
  nyata (p95 frame/dropped frame) untuk sesi 1000+ turn / stream 100 KB.

**Rekomendasi:**
- Cache HTML blok per `turn.revision`/segmen; hanya rebuild part yang berubah
  (bukan seluruh parts array) dan update `assistantText` secara inkremental
  saat delta teks (hindari join penuh).
- Tambah metrik opt-in WebView (`PerformanceObserver longtask`, rAF delta,
  ukuran DOM) saat streaming panjang; jadikan benchmark smoke terukur.
- Pertimbangkan pecah `index.ts` menjadi modul render/controller/store agar
  bundle bisa di-code-split dan hot path lebih mudah diuji; jangan lakukan
  refactor besar tanpa kebutuhan terukur.

---

## Yang sudah baik (jangan dirusak)

- TUI render & input sudah sangat cepat (lihat benchmark di atas); tidak ada
  animasi di subtree transkrip; streaming prefix cache & fence increment.
- Presentation reducer sudah incremental summary cache; `MAX_STATE_ENTRIES`
  4096, `ContentStore` cap 500 KB, `seenEventSeqs` cap 8192.
- SQLite WAL + `synchronous=NORMAL` + `journal_size_limit` +
  `wal_autocheckpoint` sudah dipasang; busy retry tersedia; DB session scope
  pool untuk handle aktif CLI.
- `saveSession` append-only dengan prefix guard; journal cache terbatas;
  shadow-git memakai index sementara dan hardening filter/hook.
- Streaming Markdown Desktop incremental per segmen/fence + LRU cache;
  finalisasi mempertahankan node `.assistant-md`; motion reduce & hidden pause.

## Rekomendasi roadmap bertahap

### Fase A — Quick wins (risiko rendah, dampak besar)

1. **Paginate `session.history`** (mis. 50 turn terakhir default, cursor/limit)
   dan hentikan pengiriman seluruh `messages` bila client hanya butuh window
   awal; update cache key untuk halaman.
2. **Subscribe tanpa replay penuh** setelah hydrate: tambah parameter/opsi
   `subscribe(from: "tail"|seq)` per sesi di Desktop; simpan cursor terakhir
   per sesi; replay `0` hanya explicit.
3. **Hapus snapshot 400 event default** di server subscribe (atau hanya kirim
   bila client capability meminta); batch replay event per halaman.
4. **Hentikan `before_messages` full-history** di `beginSessionTurn`; ganti
   dengan metadata `beforeSeq`/checkpoint atau snapshot kecil terkompresi;
   hilangkan `loadThreadHistoryWithSeq` kedua di `cli/setup.ts:3783`.
5. **Ack offset in-memory** + flush berkala/akhir turn (bukan SQLite sinkron
   tiap ack); jeda poll sidebar idle/jangan refresh semua proyek.

### Fase B — Struktural (setelah pengukuran A)

1. Satu service `SessionViewService` di daemon/Desktop: snapshot sesi
   (ringkasan + window turn) + event delta incremental, tanpa double source.
2. Push invalidation `sessions_changed` dari daemon; polling jadi fallback.
3. Connection pool read-only per workspace + schema capability cache +
   ringkasan sesi denormalisasi (`turn_count`, `first_prompt`, `has_content`).
4. Optimasi `saveSession` prefix compare (hash/cursor) dan checkpoint
   incremental (reuse tree/gate dirty, lazy pre/post).
5. LRU/TTL semua cache; batasi `TaskStore`/repomap memo memory.

### Fase C — Hot path lanjutan (ukur dulu)

1. Batch/coalesce live delta server-side + protokol frame batching.
2. `boundedSseBody` scanning per baris/fast path.
3. Token estimator satu pass + cache system/tools.
4. Telemetry performa opt-in untuk WebView (longtask, frame time, DOM count)
   dan daemon (`perfCount` untuk sessionHistory/replay/ack/poll).
5. Benchmark stress: sesi 2000 turn, riwayat 5 MB, 8 workspace sidebar,
   streaming 100 KB, 500 event/menit, ack/replay.

## Kesimpulan

Arsitektur sudah matang di lapisan render lokal dan durability, tetapi beban
utama sekarang ada di **duplikasi transfer/replay histori**, **persistensi
full-history per turn**, dan **polling multi-DB**. Tiga hal itu (P0-1, P0-2,
P1-1) adalah prioritas pertama karena berdampak langsung pada latency pindah
sesi, konsumsi CPU/IO daemon, dan pertumbuhan memori saat sesi/proyek banyak.
