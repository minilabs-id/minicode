# Pendalaman & Plan Penyempurnaan Bottleneck Tersisa

Tanggal: 2026-12-23. Status: **rencana / read-only** (belum ada source diubah).
Rujukan benchmark: `.audit/2026-12-23-audit-performa-fitur.md` dan
`.audit/2026-12-23-audit-arsitektur-perf-efisiensi.md`.
Prinsip: jangan melemahkan durability, security, kontrak protokol, atau test
kontrak pemilik; semua perubahan struktural lewat capability/flag dan benchmark
sebelum/sesudah.

## 1. Baseline terukur (audit terakhir)

- TUI render `long-2000` p50 0.004 ms; burst 500 delta p50 1.935 ms.
- Reducer 5000 tool event p50 20.61 ms (~4 µs/event).
- TUI keystroke p50 0.36–0.43 ms; burst 500 char 7.57 ms.
- Desktop Markdown 50 KB p50 2.066 ms, p95 3.506 ms.
- Desktop store delta p50 <0.01 ms.
- Persistensi 512 KB (audit sebelumnya): `saveSession` ~21 ms,
  `beginSessionTurn` ~21 ms, `settleSessionTurn` ~15 ms (~57 ms sinkron/turn).
  Perubahan terakhir sudah menghapus salinan `before_messages` dan menambah
  fast path settle; angka 57 ms adalah baseline historis untuk dibandingkan.

## 2. Bottleneck tersisa — pendalaman

### B1. Checkpoint per turn (prioritas tinggi)

**Bukti source**
- `cli/setup.ts` memanggil `void captureBeforeTurn()` di setiap turn EXECUTE
  (snapshot pre di latar) dan `finalizeTurnCheckpoint()` di akhir turn
  (snapshot post + `workspaceChangedPaths` + record checkpoint).
- `src/session/shadow-git.ts` melakukan `git add -A` + `write-tree` pada
  snapshot; biaya terjadi untuk pre dan post setiap turn, termasuk turn yang
  tidak mengeksekusi tool mutasi.
- `test/checkpoint-lifecycle.test.ts` mengunci kontrak: manifest checkpoint
  harus tersedia untuk turn tanpa tool sekalipun (mode non-Git). Lazy skip
  sebelumnya dibuat lalu dikembalikan karena test ini.

**Opsi**
- A. **Reuse tree antar turn**: simpan `treeAfter` turn sebelumnya sebagai
  `pre` turn berikutnya bila workspace tidak berubah sejak checkpoint terakhir
  (verifikasi ringan/stempel); hanya ambil satu `post` tree per turn.
  - Pro: memotong ~50% biaya snapshot Git pada turn normal.
  - Risiko: edit eksternal di antara turn (di luar sesi) bisa membuat undo
    salah bila reuse buta. Mitigasi: verifikasi status/stempel worktree;
    fallback snapshot penuh bila ragu; jangan reuse saat mode files/non-Git.
- B. **Lazy/skip turn tanpa tool mutasi** (setelah kontrak test disetujui
  pemilik): hanya mulai checkpoint saat event tool mutasi pertama. Membutuhkan
  penyesuaian test `checkpoint-lifecycle` dan definisi undo untuk turn chat-only.
- C. **Snapshot hanya post tree** dengan baseline `HEAD`/index bila repo bersih;
  tidak aman untuk worktree kotor tanpa baseline; tidak direkomendasikan.

**Rekomendasi**: A dulu (aman, additive, tidak mengubah kontrak manifest),
ukur ulang; B sebagai keputusan pemilik setelah test kontrak disesuaikan.

**Verifikasi**: benchmark pre+post git pada repo kecil/besar; test undo/redo
untuk turn sukses/gagal/eksternal edit; test non-Git simetris tetap lulus.

### B2. Journal intent/terminal fsync per tool (prioritas tinggi)

**Bukti source**
- `src/session/journal.ts` `appendLine()` membuka file (`open(path, "a")`),
  `appendFile`, `sync()`, lalu `close()` setiap record; intent di-await sebelum
  efek (wajib durable), terminal di-await saat `flushPending` sebelum settle.
- Tool mutasi menghasilkan dua open+fsync+close; banyak tool = banyak biaya
  syscall/fsync, terutama Windows.

**Opsi**
- A. **Handle writer per-session** (append-only handle tetap terbuka) dengan
  `sync()` setelah append; tutup handle saat `finalizeJournal`/session close.
  - Pro: menghilangkan open/close berulang; durability intent tetap.
  - Risiko: handle terbuka menahan file di Windows (test cleanup EBUSY),
    writer ganda/crash. Mitigasi: registry handle ber-refcount, close pada
    shutdown/finalize/failure; fallback open-close bila registry tidak aman;
    pertahankan O_APPEND + fsync.
- B. **Group commit terminal** (intent tetap fsync; terminal dibatch per turn
  atau ~10 ms). Pro: mengurangi fsync terminal; risiko: crash sebelum flush
  kehilangan terminal record; recovery harus menganggap pending ambigu dan
  tool dianggap UNKNOWN. Butuh test crash-injection; jangan default.
- C. Kurangi record journal (hanya tool mutasi) — sudah dilakukan lewat
  `shouldJournal`; tidak banyak ruang lagi.

**Rekomendasi**: A (handle reuse) dulu; B ditunda/opsional flag.

### B3. Estimasi token ganda (prioritas sedang)

**Bukti source**
- `src/app/session.ts` menghitung `localInputTokens` dengan
  `minicodeEstimator` lebih dulu, lalu menghitung ulang `inputTokens` dengan
  estimator aktif bila BPE tersedia atau factor kalibrasi > 1. Jalur streaming
  dan usage SSE bisa memicu pemindaian pesan dua kali.
- `estimateMessages` sudah cache per objek+key, tetapi dua key berbeda
  (`minicode:heur:v1` vs `minicode:cal:*`/`bpe:*`) tetap memindai dua kali.

**Opsi**
- A. Pilih estimator aktif sekali di awal; untuk diagnostik `localInputTokens`
  gunakan nilai mentah yang dihitung sekali (mis. estimator calibrated
  mengekspos `rawTokens(text)`/`detail`) atau turunkan dari hasil terkalibrasi.
  - Pro: satu pass per request; hemat CPU untuk histori besar.
  - Risiko: kalibrasi berubah basis (raw vs BPE); mitigasi: simpan `raw` di
    `CalibratedEstimator`/result, test estimator dan context-budget.
- B. Lazy hitung `localInputTokens` hanya saat event context-limit dibutuhkan.
  - Pro: request normal tidak perlu angka diagnostic; hemat lebih besar.
  - Risiko: event diagnostic butuh estimasi saat overflow; boleh fallback
    `lastRequestLocalEstimate`/estimator aktif.

**Rekomendasi**: B + A (hitung satu pass, diagnostic lazy).

### B4. Replay server masih frame-per-event (prioritas sedang)

**Bukti source**
- `src/daemon/server.ts` `#replayRange` memanggil `#send` `{t:"event"}` per
  event; Desktop main membatch IPC (`REPLAY_BATCH_CHUNK=400`) tetapi server
  tetap membuat/parse frame TCP per event; snapshot sudah opt-out.
- `DaemonClient` meneruskan setiap `event` ke listener; TUI/Desktop punya
  loop per event.

**Opsi**
- A. Tambah capability `subscribe.event_batch`: server mengirim `event_batch`
  berisi array event per halaman (mis. maks 128 event / 256 KiB), klien
  membongkar atau menerima callback batch; default perilaku lama untuk klien
  lama.
  - Pro: mengurangi jumlah frame/JSON overhead dan syscall; tidak mengubah
    semantik per-event.
  - Risiko: backpressure/ordering/ack cursor; mitigasi: batch tetap memiliki
    seq per event, ack max seq, hormati `MAX_FRAME_BYTES` dan pause saat
    `write()` false; test ordering `tail_marker`/`replay_done`/multi-consumer.
- B. Hanya optimasi serialization di server (tetap frame per-event) — lebih
  kecil dampak; tidak menyelesaikan overhead frame.
- C. Ack offset handle pool: `src/daemon/store.ts` membuka/menutup DB per
  `read/writeConsumerOffset`; cache handle per workspace di proses daemon
  dengan LRU + close saat host shutdown. Risiko Windows cleanup; mitigasi
  registry handle + close hook.

**Rekomendasi**: A (capability-gated) + C (handle pool) setelah test protokol.

### B5. Persistensi `saveSession` prefix scan & blob query (prioritas sedang-rendah)

**Bukti source**
- `src/session/persistence.ts` `saveSession`: `sessionBlobBytes` query setiap
  save; lalu `SELECT` seluruh pesan thread dan loop prefix compare (wajib untuk
  tamper detection). Normalisasi pesan sudah di-cache WeakMap untuk field
  primitif.

**Opsi**
- A. Skip `sessionBlobBytes` bila tidak ada image marker di input (scan murah
  atau flag dari pemanggil); kurangi query saat sesi tanpa gambar.
- B. Kolom hash prefix ditambah additive + migrasi; tetap perlu memverifikasi
  baris DB agar tamper test tetap menangkap perubahan langsung. Karena tamper
  test mengubah `messages` tanpa mengubah hash tersimpan, hash saja tidak
  cukup; butuh pemindaian/hash DB-side atau trigger. **Jangan** ganti prefix
  compare dengan cursor buta.
- C. Kurangi kolom yang di-select / prepared statement reuse (hanya field
  prefix); tetap O(n) membaca konten untuk keamanan.

**Rekomendasi**: A + C sekarang; B hanya riset lanjutan dengan skema/trigger
dan test tamper eksplisit.

### B6. Query sidebar correlated subqueries (prioritas rendah)

**Bukti source**
- `listSessionSummariesReadOnly` / `listSessionSummaries` memakai 2–3 correlated
  subquery per sesi (`turn_count`, `first_prompt`, `has_content`) dengan LIMIT
  60. Sudah dikurangi open DB (satu koneksi read-only) dan poll 8/30 dtk.

**Opsi**: agregasi `GROUP BY`/CTE per page sesi; cache ringkasan per stamp DB
sudah ada di daemon. Risiko SQL compatibility DB legacy; test dengan
`hasTurnLedger=false` tetap fallback.

### B7. Typewriter DOM & WebView paint (prioritas rendah, perlu telemetry)

**Bukti source**: `wrapTypewriterTextNodes` membuat maks 40 span per delta,
dengan timer cleanup; `appendStreamFlowDelta` dan `animateStreamTailBlock`
menambah node/animation. Benchmark yang ada hanya CPU reducer/markdown, belum
mengukur longtask/paint WebView.

**Rencana**: metrik opt-in `performance.mark/measure` + `PerformanceObserver`
longtask; uji jawaban 100 KB + streaming cepat. Bila regresi: turunkan
`STREAM_TYPE_MAX_UNITS`, gabungkan delta dalam antrean, atau aktifkan
typewriter hanya saat `document.visibilityState === "visible"`.

### B8. Renderer string building per delta (prioritas rendah)

`buildTurnInnerHtmlParts` membangun ulang string semua blok turn tiap delta
walau `patchTurnArticle` hanya mengganti blok berubah. Untuk turn sangat
panjang ini O(ukuran turn) per delta. Rencana: cache HTML block per
`turn.revision`/segmen; ukur dulu dengan longturn benchmark.

## 3. Urutan eksekusi yang disarankan

### Fase 1 — Quick wins aman (1–2 iterasi)

1. Token estimator satu pass + diagnostic lazy (B3).
2. `saveSession` skip blob quota query tanpa image; prepared field read (B5-A/C).
3. Optimasi SQL sidebar agregat + fallback legacy (B6).
4. Typewriter telemetry opt-in + batas unit adaptif (B7).
5. Benchmark ulang baseline + regresi test.

### Fase 2 — Structural (perlu test protokol/durability)

1. Journal handle reuse dengan close hook (B2-A).
2. Replay `event_batch` capability + ack handle pool (B4-A/C).
3. Checkpoint pre-tree reuse dengan verifikasi worktree (B1-A).
4. Renderer block cache untuk turn panjang (B8).

### Fase 3 — Opsional atas keputusan pemilik

- Checkpoint lazy/skip turn tanpa tool setelah kontrak test diubah (B1-B).
- Group commit terminal journal (B2-B).
- Hash/trigger skema untuk `saveSession` (B5-B).
- Metrik WebView + longtask dashboard.

## 4. Risk register & mitigasi

| Risiko | Mitigasi | Verifikasi |
|---|---|---|
| Checkpoint reuse salah setelah edit eksternal | Verifikasi stempel/status worktree; fallback snapshot penuh; jangan reuse non-Git | Test undo setelah edit eksternal, turn gagal, redo |
| Journal handle bocor/EBUSY Windows | Refcount + close saat finalize/shutdown; fallback open-close | Test cleanup temp dir, crash/restart |
| Token undercount setelah satu pass | Test estimator BPE/non-BPE/CJK/JSON + budget boundary; pertahankan fallback kalibrasi | Test context-budget & compaction |
| Event batch salah urutan/ack | Batch ber-seq, ack max seq, backpressure pause, default lama | Test p2-daemon/stream-phase/ordering |
| DB handle pool menahan file | LRU + close saat shutdown/eviction; inode check | Test Windows cleanup & reconnect |
| Typewriter menambah longtask | Cap units + queue/visibility guard + telemetry | Smoke WebView 100 KB |
| SQL sidebar legacy rusak | Fallback query lama saat `turn_ledger` tidak ada | Test sesi legacy/read-only |

## 5. Metrik target sebelum/sesudah

- Token estimation request 512 KB turun ≥40% CPU.
- Save turn 512 KB turun ≥20% (setelah skip blob query/cache).
- Replay 1000 event: jumlah frame turun ≥80% (bila event_batch aktif),
  waktu replay turun ≥30%.
- Checkpoint Git per turn turun ≥40% (reuse tree) dengan hasil undo identik.
- Journal tool banyak: syscall open/close turun ≥80%, durasi turn turun.
- WebView streaming 100 KB: tidak ada longtask >50 ms; p95 frame stabil.

## 6. Keputusan yang diperlukan dari pemilik

1. Apakah kontrak checkpoint boleh berubah untuk turn tanpa tool (lazy skip) —
   saat ini test mengunci manifest selalu dibuat.
2. Apakah `event_batch` wire capability boleh ditambahkan (aditif, default
   klien lama tetap per-event).
3. Apakah journal terminal boleh group-commit (default tetap fsync per record).

## 7. Status eksekusi (2026-12-23)

Diterapkan di working tree:

- **Token estimator satu pass**: `src/app/session.ts` memilih estimator aktif
  sekali; BPE tidak lagi memindai ulang dengan heuristik, factor kalibrasi >1
  memakai skala dari hasil heuristik tanpa pass kedua.
- **saveSession**: query kuota blob (`blob_meta`/`blob_refs`) dilewati bila
  pesan tidak memuat data biner/gambar; `persistMessageBlobs` juga hanya
  dipanggil saat ada blob.
- **SQL sidebar**: `listSessionSummaries` dan
  `listSessionSummariesReadOnly` (saat `turn_ledger` ada) memakai CTE
  `page`/`counts`/`firsts`; fallback query legacy dipertahankan.
- **Journal handle reuse**: `src/session/journal.ts` memakai fd mentah
  per-jurnal dengan `writeSync`+`fsyncSync`, idle close 750 ms, serta close
  sinkron di finalize/sweep/delete (menghindari open/close per record dan
  EBUSY di Windows).
- **Replay event batch**: capability `subscribe.event_batch`; server
  mengirim `event_batch` (maks 64 event) bila klien meminta `batch:true`;
  `DaemonClient` mengekspansi batch menjadi event individual untuk kompatibel;
  Desktop memakai batch + snapshot opt-out. Default klien lama tetap per-event.
- **Test baru**: `test/p2-daemon.test.ts` kasus subscribe batch.

Ditunda/butuh keputusan pemilik:
- Checkpoint pre-tree reuse & lazy skip turn tanpa tool (kontrak
  `checkpoint-lifecycle` masih mengunci manifest untuk turn tanpa tool).
- Aduk/group-commit terminal journal (default tetap fsync per record).
- Pool handle `consumer_offsets` di daemon store.
- Typewriter WebView longtask telemetry dan renderer block cache.

Verifikasi yang dijalankan: `tsc` root+desktop bersih, lint 988 file bersih,
test token/context 32 pass, journal/recovery/redo 60 pass, persistensi/rewind
17 pass, subscribe batch p2-daemon pass. Gate penuh belum dijalankan.
