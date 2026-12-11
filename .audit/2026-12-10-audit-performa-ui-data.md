# Audit Performa UI/UX & Data — 2026-12-10

Status: **audit saja, belum ada perubahan kode** pada sesi ini.
Cakupan: TUI, Desktop, startup, dan persistensi/data. Basis awal:
`2026-12-09-audit-performa-arsitektur.md`, diverifikasi ulang ke kode
`package.json` v0.80.2 di working tree.

Metode: baca jalur kode aktual + baseline benchmark lokal
(Windows, Bun 1.4.3, `bun scripts/bench-typing.ts --json`,
`bun scripts/bench-render.ts --json`, microbench `displayWidth`).
Angka absolut bergantung mesin; yang bermakna adalah lokasi biaya dan
perbandingan pada mesin yang sama.

---

## 1. Ringkasan

- **4 temuan masih hidup:** paint penuh TUI tiap tick animasi, `displayWidth`
  non-ASCII tanpa cache, rebuild turn aktif Desktop per revisi, dan satu
  `SELECT` per event di jalur persistensi.
- **1 temuan struktural:** startup masih serial (overlay → RAG → resume →
  MCP/LSP → kernel); MCP handshake di-`await` sebelum shell siap.
- **2 temuan lama sudah tertutup/berkurang:** tail pending TUI sudah dimemo
  per baris (T3 lama), dan delta live Desktop sudah dikoales per frame rAF
  (D2 lama). Keduanya jangan dikerjakan ulang.
- **UX dasar sehat:** ketikan TUI p50 0,49–0,59 ms/tombol, footer cache hit
  ~0,7 µs, paste bracketed 500 karakter 0,73 ms. Tidak ada alasan menyentuh
  jalur ketikan biasa.

---

## 2. Temuan UI — TUI

### PERF-TUI-1 (HIGH, CONFIRMED) — activity clock membangun frame penuh tiap tick

- `src/ui/tui/app.ts:2603` `startActivityClock()` memakai
  `TYPEWRITER_INTERVAL_MS = 50` saat `transcript.hasLiveAnimation()`, dan
  `DOT_INTERVAL_MS = 200` saat tidak ada animasi live.
- Setiap tick memanggil `paintCurrent()` (`app.ts:2763`) → `paint()`
  (`app.ts:3970`) → `host.getStatus()` + `buildLayout()` penuh + diff layar.
- Artinya saat streaming/animasi, seluruh frame (menu, composer, footer,
  transkrip, padding) disusun ulang sampai 20×/detik. Diff sel tidak
  menghapus biaya penyusunan layout.
- Mitigasi yang sudah ada: fast path kursor (`app.ts:1770`), footer cache,
  dan memo transkrip. Tidak ada mitigasi untuk clock.

Dampak: rasa lemot saat turn berjalan, terutama transkrip besar/terminal
sempit. Ini kandidat dampak terbesar, tetapi juga paling berisiko karena
kontrak terminal FROZEN — butuh persetujuan pemilik sebelum diubah.

### PERF-TUI-2 (LOW, CONFIRMED BOUNDED) — append memperbarui 3 proyeksi lebar

- `applyAppend()` (`transcript.ts:1963`) mengiterasi `committedByWidth`.
  Cache dibatasi LRU 3 lebar (`transcript.ts:1846`), jadi biaya per append =
  1 baris × maksimal 3 proyeksi, **bukan** seluruh transkrip.
- Temuan T2 lama (“O(jumlah lebar × baris)”) sudah tidak akurat untuk kode ini.

### PERF-TUI-3 (CLOSED) — tail streaming dimemo per baris

- `pendingRowMemo` (maks 4000 entri, `PENDING_MEMO_MAX_ENTRIES`) +
  `pendingProjection` ber-versi (`transcript.ts:2130–2366`).
- Saat delta masuk, hanya baris yang berubah diproyeksikan ulang; baris final
  memakai memo. Temuan T3 lama sudah tertutup.
- Batas yang tersisa: baris >4096 karakter sengaja tidak dimemo.

### PERF-TUI-4 (MEDIUM, CONFIRMED + TERUKUR) — `displayWidth` non-ASCII tanpa cache

- Jalur cepat ASCII sudah ada (`width.ts:211`): ASCII printable = `s.length`.
- String dengan CJK/emoji tetap menjalankan segmentasi grapheme + lookup
  lebar setiap panggilan.
- Microbench 2026-12-10:
  - 300.000 panggilan string CJK+emoji yang sama: **6.244,9 ms**
    (~20,8 µs/panggilan).
  - 1.000 string unik × 200 putaran: **3.138,6 ms** (~15,7 µs/panggilan).
- Biaya ini muncul di wrap, caret, footer, dan pemetaan mouse/klik saat konten
  non-ASCII. Belum ada cache; cache berbatas (mis. 2048 entri, skip string
  sangat panjang) adalah perbaikan berisiko rendah.

---

## 3. Temuan UI — Desktop

### PERF-DSK-1 (MEDIUM, CONFIRMED) — turn aktif dibangun ulang penuh per revisi

- `renderTranscript()` (`desktop/src/mainview/index.ts:2710`) memakai cache
  signature per turn; turn selesai yang tidak berubah di-skip.
- Turn yang `revision`-nya berubah tetap di-rebuild dengan
  `article.innerHTML = buildTurnInnerHtml(turn)`.
- Windowing sudah ada: `TRANSCRIPT_INITIAL_WINDOW`/`TRANSCRIPT_LOAD_STEP = 14`
  (`index.ts:178`) dan `content-visibility: auto` (`styles.css:1039`).
- Jadi biaya bukan histori, melainkan tail live satu turn besar.

### PERF-DSK-2 (MITIGATED) — burst delta live sudah dikoales

- `liveDelta` memanggil `scheduleLiveRender()` (`index.ts:602`) yang
  mengoales per `requestAnimationFrame`; render langsung hanya di jalur
  snapshot/replay/undo yang memang butuh frame baru.
- Temuan D2 lama sebagian besar sudah tertutup.

---

## 4. Temuan Data / Persistensi

### PERF-DATA-1 (MEDIUM, CONFIRMED) — satu SELECT per event durable

- `appendPresentationEventsInTxn()` (`persistence.ts:712–750`) menyiapkan
  `SELECT payload ... WHERE session_id = ? AND event_seq = ?`, lalu untuk
  **setiap** event: SELECT → bandingkan payload → INSERT.
- Batch flush dikumpulkan per tick event-loop (`cli/setup.ts:1840–1901`),
  jadi ukuran batch bervariasi; burst tool/approval bisa menghasilkan banyak
  SELECT per transaksi.
- Dedup intra-batch bergantung pada SELECT yang melihat INSERT sebelumnya;
  optimasi “preload semua seq lalu INSERT” wajib memperbarui map setelah
  INSERT, jika tidak event dengan seq sama dalam satu batch akan salah
  dihitung sebagai `written`.
- Retry contention: `withBusyRetry` 3 percobaan, sleep 25/50 ms
  (`persistence.ts:805`). Di Windows dengan sub-agent Pool(3), retry menumpuk
  bila transaksi lain memegang lock.

Rekomendasi berisiko sedang: satu SELECT `IN (...)` per batch (chunk ≤500),
map seq→payload, update map setelah INSERT. Semantik duplikat/tabrakan harus
dipertahankan dan diuji, termasuk seq ganda dalam satu batch.

### PERF-DATA-2 (INFO) — pengaturan SQLite sudah sehat

- `src/session/db/schema.ts:336`: WAL, `busy_timeout`, `synchronous=NORMAL`,
  `journal_size_limit`, `wal_autocheckpoint` aktif.
- `before_messages` dipangkas: hanya 5 turn selesai terbaru + batas byte
  (`persistence.ts:2130+`).
- `presentation_events` yatim dibersihkan saat sesi dihapus/orphan sweep
  (`persistence.ts:1298`, `4237`). Tidak ada VACUUM/kompaksi periodik; sesi
  sangat panjang tetap menyimpan seluruh event durable (memang dibutuhkan
  untuk replay). Ini batas desain, bukan bug.

---

## 5. Temuan Startup

### PERF-START-1 (MEDIUM-HIGH, CONFIRMED) — rantai fase serial

- `cli/setup.ts`: `provider-layer` (1368) → `await loadContextWindowOverlay()`
  (1479) → `rag-layer` (1485) → resume history/projection/select/workspace
  (1570+) → `tool-layer` (2244) → `kernel-session` (2321), semuanya berurutan.
- `setupToolLayer` meng-`await mcpConnectAll` (`src/app/tool-layer.ts:167`),
  jadi handshake MCP (timeout 15 dtk) menahan kesiapan shell.
- Overlay konteks dan RAG secara kode tidak saling memanggil di `rag-layer`,
  tetapi sebelum diparalelkan perlu dipastikan tidak ada konsumen budget yang
  membaca resolusi overlay saat RAG berjalan.
- Resume sudah membaca histori sekali (`loadThreadHistoryWithSeq`); biaya
  tersisa adalah proyeksi/seleksi O(histori).

---

## 6. Baseline UX (tidak perlu diutak-atik dulu)

Dari `bun scripts/bench-typing.ts --json`:

- Per tombol: p50 0,489–0,592 ms; p95 1,318–1,954 ms; max 4,28 ms.
- Paste bracketed 500 karakter (1 paint): 0,73 ms.
- Chunk 500 karakter non-bracketed: 10,3 ms.
- Footer: 676–740 ns (cache hit), 30,1 µs (cache miss).
- `getStatus` replika cached counter: 15–43 ns vs state-first 9,8–55,5 µs.

Dari `bun scripts/bench-render.ts --json`:

- View/render normal: p50 0,003–0,011 ms.
- Burst 500 delta + view: p50 12,836 ms, p95 23,165 ms.
- Reducer 5.000 event tool: p50 11,944 ms.

Kesimpulan: jalur ketik/scroll normal sudah murah; biaya besar ada di paint
penuh berulang saat animasi (TUI) dan rebuild tail (Desktop).

---

## 7. Prioritas yang disarankan

1. **PERF-TUI-4** — cache `displayWidth` berbatas. Risiko rendah, tanpa
   perubahan visual, sudah ada angka baseline.
2. **PERF-DATA-1** — batch SELECT di persistensi. Risiko sedang, semantik
   dedup harus diuji ketat (terutama seq ganda intra-batch).
3. **PERF-TUI-1** — batasi paint clock ke region status/footer. Dampak
   terbesar, tetapi menyentuh kontrak terminal FROZEN → **wajib persetujuan
   pemilik** dan update `docs/TERMINAL_CONTRACT.md` + test proteksi.
4. **PERF-DSK-1** — update tail Desktop secara inkremental. Risiko DOM tinggi;
   butuh desain khusus agar seleksi/panel expand tidak rusak.
5. **PERF-START-1** — paralelkan overlay/RAG dan jadikan MCP lazy. Perlu
   pengukuran startup sebelum/sesudah dan pemeriksaan dependensi.

Belum ada gate, commit, atau perubahan kode pada audit ini.
