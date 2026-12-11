# Audit Performa 2026-12-09 — arsitektur/desain yang membuat Minicode lemot/hang

Status: audit, belum diperbaiki. Ini akar desain, bukan daftar typo.

Ringkasan penyebab utama lemot/hang:
1. TUI: paint penuh tiap 50ms saat busy + proyeksi ulang transkrip per append.
2. Desktop: render per-turn DOM ulang untuk tail yang sedang streaming.
3. Startup: fase serial (provider → RAG → resume → tool-layer → kernel).
4. Persistensi: sudah WAL; masalah tersisa adalah volume tulis (event per seq) + retry contention Windows.

---

## 1. TUI — akar lemot paling besar

### T1 (high) — Activity clock paint penuh tiap 50ms saat busy
- `src/ui/tui/app.ts:2515` — saat busy dengan live animation, clock memanggil `paintCurrent()` tiap 50ms.
- `paint()` (`app.ts:3877`) selalu memanggil `buildLayout()` penuh.
- `buildLayout()` (`app.ts:3534`) membangun ulang frame utuh: menu, composer, footer, truncation, padding.

Dampak: 20 fps repaint penuh terus-menerus selama turn berjalan. Di mesin lambat/Windows, ini dirasakan sebagai lemot/hang, apalagi saat transkrip besar.

### T2 (high) — Setiap append memproyeksikan ulang lebar cached
- `src/ui/tui/transcript.ts:1964` `applyAppend()` memperbarui SETIAP cached width projection dan memproyeksikan ulang baris baru di hingga 3 lebar.

Dampak: biaya per append bukan O(1), melainkan O(jumlah lebar x baris). Saat streaming cepat, ini menumpuk.

### T3 (high) — Tail streaming dirender ulang O(pending) per frame
- `src/ui/tui/transcript.ts:2278` — sebelum prefix-cache 4KB aktif, render tail streaming adalah O(pending) per frame.

Dampak: teks model/tool yang panjang membuat frame makin mahal seiring output bertambah dalam satu turn.

### T4 (medium) — Width measurement berulang
- `src/ui/render/width.ts:205` — `displayWidth()` berulang mem-tokenisasi string styled/non-ASCII (grapheme segmentation + Unicode check berulang).

Dampak: kata yang sama diukur berulang kali di layout, cursor, dan wrap.

## 2. Desktop — DOM churn pada tail live

### D1 (medium) — Render per-turn, tapi turn aktif dibangun ulang penuh
- `desktop/src/mainview/index.ts:2717` `renderTranscript()` memakai signature cache per turn (`2801`): turn selesai yang tidak berubah di-skip. Itu bagus.
- Masalahnya di `2819`: turn yang `revision`-nya berubah (tail streaming) dibangun ulang dengan `article.innerHTML = buildTurnInnerHtml(turn)` — seluruh HTML turn.
- Windowing berbasis turn ada (`2735` visibleTurnsLimit + CSS content-visibility), tetapi turn aktif tetap full innerHTML tiap delta.

Dampak: saat model/tool streaming, satu turn besar dirender ulang berulang. Bukan histori yang berat, melainkan tail live.

### D2 (medium-low) — Render dipicu oleh banyak jalur event
- `renderTranscript()` dipanggil dari banyak jalur: `state_changed` (1060, 1097), domainEvent (731-733), replay selesai (1582/1588), snapshot (1728), undo/redo (3183, 3205, 3232), dll.

Dampak: burst event/ack yang tak ter-koales jadi banyak render berurutan. Ada debounce replay 120ms, tetapi live delta tetap langsung.

## 3. Startup — fase serial, bukan paralel

### S1 (medium-high) — Rantai startup serial
Urutan di `cli/setup.ts`:
1. `provider-layer` (1369)
2. `loadContextWindowOverlay` (1479) — await sebelum RAG
3. `rag-layer` (1486) — skills + memory/embedding
4. jalur resume: `resume-session` (1564) → `resume-history` (1571) → `resume-projection` (1617) → `resume-select` (1672) → `resume-workspace` (1734)
5. `tool-layer` (2245) — MCP/LSP connect di dalam setupToolLayer
6. `kernel-session` (2322)

Semua `await` berurutan. Budget embedding sudah dibatasi (`EMBEDDING_TOTAL_TIMEOUT_MS` 10s di `src/constants.ts`), tetapi 10s serial tanpa paralel tetap terasa hang di awal sesi. MCP handshake 15s (`MCP_HANDSHAKE_TIMEOUT_MS`) juga serial di `tool-layer`.

### S2 (medium) — Resume membaca histori penuh sekali decode
- `cli/setup.ts:1569-1573` sudah diperbaiki: histori dibaca SEKALI (`loadThreadHistoryWithSeq`), dulu dua kali decode — akar lemot resume lama sudah ditutup sebagian.
- Sisa biaya: proyeksi + seleksi konteks atas histori penuh tetap O(histori) di setiap resume.

## 4. Persistensi — bukan WAL, tapi volume

### P1 (positif) — SQLite sudah sehat
- `src/session/db/schema.ts:336` — `journal_mode=WAL`, `busy_timeout`, `synchronous=NORMAL`, `journal_size_limit`, `wal_autocheckpoint` sudah disetel.

### P2 (medium) — Tiap event durable = satu transaksi + cek duplikat per baris
- `src/session/persistence.ts:712-750` `appendPresentationEventsInTxn`: untuk SETIAP event, `SELECT payload` lalu `INSERT OR IGNORE`. Ada dedup kanonis (`sameCanonicalPayload` parse+canonicalize JSON saat tabrakan).
- `appendPresentationEvents` (753) memakai `withBusyRetry` 3x dengan sleep eksponensial (804-816).

Dampak: pada sesi bervolume event besar (ratusan tool), overhead per event (SELECT+INSERT+parse) kecil per item tetapi menumpuk. Di Windows, contention dengan sub-agent Pool(3) bisa memicu retry.

### P3 (low-medium) — Payload turn lama sudah dipangkas, tetapi DB tetap tumbuh
- `persistence.ts:2128` memangkas `before_messages` turn lama (sisakan 5 terbaru) agar WAL tidak bengkak. Bagus, tetapi tetap ada pertumbuhan untuk sesi sangat panjang.

## 5. Tool loop / hang — timeout panjang by design

### H1 (medium) — Timeout provider & kompaksi sangat panjang
- `src/constants.ts`: `PROVIDER_REQUEST_TIMEOUT_MS` 300_000 (5 menit), `PROVIDER_FIRST_BYTE_TIMEOUT_MS` 90_000, `PROVIDER_IDLE_TIMEOUT_MS` 60_000, `COMPACTION_LLM_BUDGET_MS` 180_000, `COMPACTION_LLM_TIMEOUT_MS` 120_000.

Dampak: provider yang diam (tanpa byte SSE) bisa menahan UI berpuluh detik sampai idle-timeout. Ini "hang" yang dirasakan user, padahal by design.

### H2 (medium) — Bash unrestricted 30 menit
- `UNRESTRICTED_BASH_TIMEOUT_MS` 1_800_000 (30 menit), idle cap 120_000 (`constants.ts:39-43`).

Dampak: perintah yang terus mengeluarkan output boleh jalan sangat lama; hanya perintah diam yang diputus idle watchdog.

### H3 (low) — Sub-agent timeout 1 jam
- `SUB_AGENT_TIMEOUT_MS` default 3_600_000 (`constants.ts:211`). Watchdog liveness 2 dtk ada, tetapi plafonnya 1 jam.

## Peringkat prioritas perbaikan (bila pemilik setuju)
1. T1+T2+T3/T4: TUI — batasi paint busy ke region status, cache proyeksi lebar per append, cache width per string. Ini dampak terbesar ke rasa lemot.
2. D1/D2: Desktop — render tail streaming secara inkremental, bukan innerHTML penuh per delta; koales burst render.
3. S1/S2: startup — paralelkan fase independen (overlay konteks + RAG), jangan tunggu MCP sebelum shell siap.
4. P2: persistensi — kurangi SELECT per event (insert + cek collision hanya saat conflict), batch.
5. H1/H2: pertimbangkan menurunkan idle/first-byte timeout provider agar hang terdeteksi lebih cepat (keputusan produk).
