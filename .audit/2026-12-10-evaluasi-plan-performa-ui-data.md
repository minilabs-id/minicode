# Evaluasi Temuan & Rencana Perbaikan Performa UI/UX + Data — 2026-12-10

Status: **evaluasi + rencana, belum ada perubahan kode.**
Sumber: `2026-12-10-audit-performa-ui-data.md`, diverifikasi ulang ke kode
working tree (`package.json` v0.80.2) dan benchmark lokal Windows/Bun 1.4.3.

Tujuan dokumen: menetapkan temuan mana yang benar-benar layak dikerjakan,
urutan eksekusi, bukti yang harus diambil sebelum/sesudah, serta risiko dan
kriteria penerimaan. Tidak ada gate/commit pada tahap ini.

---

## 1. Verdict per temuan

| ID | Verdict | Severity baru | Alasan singkat |
|---|---|---|---|
| PERF-TUI-1 | CONFIRMED, **turun** | MEDIUM (bukan HIGH) | Paint penuh 50ms hanya selama animasi reveal baris live; setelah reveal selesai clock 200ms. Penulisan terminal sudah diff per sel. |
| PERF-TUI-2 | CONFIRMED | LOW | LRU 3 lebar; biaya per append terbatas 1 baris × 3 proyeksi. |
| PERF-TUI-3 | CLOSED | — | `pendingRowMemo` + `pendingProjection` ber-versi sudah menutup T3 lama. |
| PERF-TUI-4 | CONFIRMED | MEDIUM | `displayWidth` non-ASCII 15–21 µs/panggilan tanpa cache; ASCII sudah cepat. |
| PERF-DSK-1 | NUANCED | MEDIUM | Turn aktif masih `innerHTML` penuh, tetapi markdown segmen selesai sudah prefix-cache; biaya lebih kecil dari klaim awal. |
| PERF-DSK-2 | MITIGATED | LOW | Delta live sudah dikoales rAF. |
| PERF-DATA-1 | CONFIRMED, **turun** | LOW–MEDIUM | 28–59 µs/event pada batch 500–1000; overhead transaksi mendominasi batch kecil. |
| PERF-DATA-2 | INFO | — | WAL/busy_timeout/prune sudah benar; tidak ada bug. |
| PERF-START-1 | CONFIRMED | MEDIUM–HIGH | Fase serial; MCP di-`await` sebelum kernel. Overlay dan RAG terbukti independen. |

---

## 2. Hasil riset mendalam (koreksi terhadap audit awal)

### 2.1 TUI paint — “paint penuh” bukan berarti menulis ulang layar

- `AltScreen.paint()` (`src/ui/runtime/screen.ts:262-290`) sudah mem-diff per
  sel: baris yang string-nya identik dilewati tanpa byte tulis; hanya baris
  berubah yang di-parse dan di-diff.
- Jadi biaya tick clock adalah **penyusunan frame** (`getStatus` +
  `buildLayout` + diff), bukan penulisan terminal penuh.
- `hasLiveAnimation()` (`transcript.ts:3634`) mengembalikan `liveAnimating`,
  yang hanya `true` selama dwell/reveal kata baris tool live
  (`transcript.ts:3699-3717`) dan di-reset setiap awal `runningRows`
  (`transcript.ts:3830`). Setelah reveal selesai, clock kembali 200ms
  (`app.ts:2607-2617`).
- Konsekuensi: T1 tetap nyata tetapi **transien**, bukan beban 20 fps sepanjang
  turn. Wajib diukur sebelum menyentuh kontrak terminal FROZEN.

### 2.2 TUI transkrip — dua temuan lama sudah tidak berlaku

- `pendingRowMemo` (4000 entri) + `pendingProjection` ber-versi
  (`transcript.ts:2130-2366`): hanya baris pending yang berubah diproyeksikan.
- `applyAppend` mengiterasi `committedByWidth` yang ber-LRU 3
  (`transcript.ts:1846, 1963`): biaya append = 1 baris × ≤3 lebar.
- Tidak ada pekerjaan ulang yang dibutuhkan untuk T2/T3.

### 2.3 Desktop — biaya tail sudah sebagian dimitigasi

- `renderTextSegmentHtml()` (`desktop/src/mainview/index.ts:2435-2456`) sudah
  memecah markdown selesai dan meng-cache prefix (>1800 karakter); hanya tail
  yang dirender ulang.
- `renderTranscript()` tetap mengganti `article.innerHTML` seluruh turn saat
  `revision` berubah (`index.ts:2812`), jadi DOM turn (user row, cluster tool,
  panel) dibangun ulang walau isinya tidak berubah.
- Delta live sudah dikoales `scheduleLiveRender()` per rAF (`index.ts:602`).

### 2.4 Persistensi — angka batch nyata

Benchmark lokal (temp DB, seq unik per batch, `appendPresentationEvents`):

- 100 event: 30,4 ms (~304 µs/event; fixed overhead transaksi dominan).
- 500 event: 29,5 ms (~59 µs/event).
- 1.000 event: 27,8 ms (~28 µs/event).
- Replay 1.000 event duplikat: 26,7 ms (~27 µs/event).

Artinya satu SELECT per event memang boros, tetapi batch flush produksi
biasanya kecil (per tick event-loop). Optimasi batch SELECT baru terasa pada
burst besar; jangan mengklaim speedup sebelum diukur pada ukuran batch nyata.

### 2.5 Startup — dua peluang aman, satu jebakan

- `loadContextWindowOverlay()` di-`await` tepat sebelum `rag-layer`
  (`cli/setup.ts:1478-1485`), padahal `src/app/rag-layer.ts` tidak mengimpor
  atau memakai resolusi context window. Keduanya independen → aman
  dijalankan bersamaan, lalu `getContextWindowTokens()` setelah keduanya.
- MCP `mcpConnectAll` di-`await` di dalam `setupToolLayer`
  (`src/app/tool-layer.ts:166-170`) sebelum kernel. Menjadikannya **lazy**
  berisiko: `hiddenWireTools` dihitung sebelum tool-layer (`setup.ts:2198`),
  skema tool berubah di tengah sesi, dan prompt cache bisa invalid. Pilihan
  lebih aman: **mulai promise MCP lebih awal dan overlap dengan fase resume**,
  bukan menunda koneksi sampai setelah shell.
- `startupPhase` sudah mencatat durasi dengan `MINICODE_DEBUG_STARTUP=1`
  (`setup.ts:1239-1258`), jadi tidak perlu instrumentasi baru untuk baseline.

### 2.6 Instrumentasi yang sudah tersedia

- `MINICODE_DEBUG_STARTUP=1` → durasi per fase startup.
- `MINICODE_DEBUG_PERF=1` + `perfCount` (`src/lib/perf-debug.ts`) → sampel
  p50/p95, sudah dipakai persistensi (`persist.appendPresentationEvents`).
- Benchmark: `bench-typing.ts`, `bench-render.ts`, `bench:smoke`.

---

## 3. Rencana perbaikan

Prinsip: **ukur dulu → perbaikan kecil → ukur lagi**. Tidak menurunkan
ambang coverage/pack budget, tidak commit/gate tanpa aba-aba pemilik.

### Fase 0 — Baseline & guardrail (S, wajib sebelum Fase 1–5)

Tujuan: angka pembanding yang bisa diulang di mesin yang sama.

1. Tambah skenario benchmark (tanpa mengubah produksi):
   - TUI busy+live reveal: ukur `paint`/`buildLayout` p50/p95 selama 2 dtk
     memakai fake TTY harness; catat `perfCount("tui.paint")`.
   - Desktop tail: sisa waktu render untuk turn 200 KB (bisa lewat DevTools
     Performance; bila tidak tersedia, catat waktu `buildTurnInnerHtml` dengan
     `performance.now()` di build sementara).
   - Persistensi: batch 10/100/500/1000 event unik + replay duplikat.
   - Startup: 3 run `MINICODE_DEBUG_STARTUP=1`, catat per fase.
2. Tetapkan ambang keputusan:
   - TUI paint p95 < 2 ms dan tidak ada frame > 16 ms → T1 **tidak dikerjakan**.
   - Startup p50 turun ≥ 15% atau ≥ 300 ms → Fase 4 layak.
   - Persistensi batch 500–1000 turun ≥ 25% → Fase 2 layak.
3. Simpan hasil di `.audit/2026-12-10-baseline-performa.md`.

Risiko: nol (benchmark/test harness). Rollback: hapus skenario bench.

### Fase 1 — Cache `displayWidth` berbatas (S, risiko rendah)

Files: `src/ui/render/width.ts`, `test/width.test.ts`,
`test/tui-scroll-width.test.ts`.

Langkah:
1. Tambah cache `Map<string, number>` berbatas (mis. 2048 entri; string
   >1024 karakter tidak di-cache). Saat penuh, `clear()` sekali (bukan LRU
   per-get agar hot path tetap murah).
2. Cache hanya hasil akhir `displayWidth`; `displayTokens` tetap murni.
3. Test: konsistensi cache hit/miss untuk ASCII, CJK, emoji ZWJ, combining
   mark, tab, dan string ber-SGR; pastikan ukuran cache tidak tumbuh melewati
   batas.
4. Ukur ulang microbench yang sama (target: penurunan bermakna pada panggilan
   berulang non-ASCII; ASCII tidak berubah).

Acceptance: semua test width/footer/scroll lulus; tidak ada perubahan output
visual; tidak ada regresi ASCII.

### Fase 2 — Batch SELECT persistensi (M, risiko sedang)

Files: `src/session/persistence.ts`, `test/p2-presentation.test.ts`,
`test/persistence-rewrite.test.ts`.

Langkah:
1. Di `appendPresentationEventsInTxn`, kumpulkan seq unik, lakukan SELECT
   `event_seq, payload ... IN (...)` per chunk (≤400 placeholder), simpan
   `Map<number, string>`.
2. Loop event seperti sekarang memakai map. **Setelah INSERT berhasil,
   `map.set(seq, payload)`** agar seq ganda dalam satu batch tetap
   diklasifikasikan duplikat/tabrakan seperti perilaku SELECT-per-event.
3. Pertahankan `stats.duplicates/collisions/written` dan pesan collision.
4. Test baru: seq ganda payload identik dalam satu batch; seq ganda payload
   berbeda; batch >400 event (batas chunk); replay penuh; urutan warning.
5. Ukur `persist.appendPresentationEvents` sebelum/sesudah dengan batch
   10/100/500/1000.

Acceptance: semantik identik (test lama + baru), batch besar membaik,
batch kecil tidak lebih lambat secara berarti.

### Fase 3 — Patch tail Desktop tanpa `innerHTML` penuh (M–L, risiko DOM)

Files: `desktop/src/mainview/index.ts`, `desktop/src/mainview/store.ts`
(helper murni), `desktop/test/desktop-store.test.ts`.

Langkah:
1. Ekstrak helper murni `canPatchTurnTail(prev, next)`:
   status, jumlah blok, jenis blok, id segmen, dan bahasa sama; hanya teks
   segmen terakhir yang berubah; tidak ada seleksi aktif.
2. Beri penanda `data-seg-id` pada wrapper segmen teks di
   `buildTurnInnerHtml`.
3. Di `renderTranscript`, bila `canPatchTurnTail` true: render hanya segmen
   teks terakhir (`renderTextSegmentHtml`) dan ganti `outerHTML` elemen itu;
   selain itu fallback ke `article.innerHTML` penuh (perilaku sekarang).
4. Lindungi: panel expand, selection, status running→selesai, dan pergantian
   bahasa tetap full rebuild.
5. Ukur via DevTools/synthetic turn 200 KB sebelum/sesudah; catat di audit.

Acceptance: tidak ada kehilangan tombol copy/undo/continue, panel expand
tetap, seleksi tidak terputus, hasil visual sama dengan full rebuild.

### Fase 4 — Overlap startup, bukan lazy MCP (M, risiko sedang)

Files: `cli/setup.ts`, `src/app/tool-layer.ts` (seam), test wire tools.

Langkah:
1. Mulai `loadContextWindowOverlay()` sebagai promise sebelum `rag-layer`;
   `await Promise.all([overlay, ragLayer])`, lalu panggil
   `getContextWindowTokens()` (warning drift tetap sekali).
2. Mulai `mcpConnectAll(cfg.mcpServers, cwd)` lebih awal (setelah `cfg`/`cwd`
   tersedia) sebagai promise; teruskan ke `setupToolLayer` lewat opsi aditif
   `mcpToolsPromise`, dan `await` di sana. Ini overlap dengan fase resume,
   bukan menunda tool.
3. Jangan ubah `hiddenWireTools`, skema tool, atau urutan kernel: tool MCP
   tetap lengkap saat kernel dibuat.
4. Ukur 3 run `MINICODE_DEBUG_STARTUP=1`; bandingkan per fase dan total.
5. Test: `audit-fix-new-tools-and-wire`, `harness-v30-regressions`,
   `audit-fix-deep-audit-session-policy`.

Acceptance: urutan/isi tool tidak berubah; startup total membaik; tidak ada
race saat MCP gagal (promise reject ditangani seperti sekarang).

### Fase 5 — TUI clock paint (L, hanya bila Fase 0 membuktikan perlu)

Files: `src/ui/tui/app.ts`, `src/ui/runtime/screen.ts`,
`test/tui-app.test.ts`, `docs/TERMINAL_CONTRACT.md`.

Prasyarat: paint p95 > 2 ms atau frame > 16 ms pada skenario busy+reveal.
Kandidat solusi, berurutan dari paling aman:
1. Saat `hasLiveAnimation()` false, jangan repaint hanya karena detik timer
   belum berubah; lewati tick yang frame-nya identik (bandingkan signature
   footer sederhana).
2. Cache bagian layout statis (menu/composer) per ukuran/status; hanya
   footer/transcript viewport yang dihitung ulang.
3. Baru jika masih kurang: primitif paint region footer (perlu update
   kontrak + test proteksi).

Acceptance: frame tetap utuh (I1), tidak ada caret/selection yang rusak,
test TUI penuh lulus, dan kontrak terminal diperbarui bila perilaku berubah.
Ini **wajib persetujuan pemilik** sebelum eksekusi.

---

## 4. Urutan eksekusi & estimasi

1. Fase 0 — baseline (S).
2. Fase 1 — width cache (S) — bisa paralel dengan Fase 0 setelah baseline.
3. Fase 2 — batch SELECT (M).
4. Fase 4 — startup overlap (M) — setelah Fase 2 atau paralel tim.
5. Fase 3 — Desktop tail (M–L) — after baseline Desktop.
6. Fase 5 — TUI clock (L) — hanya jika ambang terpenuhi + approval.

Setiap fase berdiri sendiri: bisa berhenti setelah fase mana pun tanpa
meninggalkan setengah perubahan. Tidak ada gate akhir sampai pemilik meminta.

---

## 5. Keputusan yang menunggu pemilik

1. Apakah Fase 5 (menyentuh kontrak terminal FROZEN) boleh direncanakan lebih
   jauh bila baseline menunjukkan biaya nyata.
2. Apakah Fase 3 (patch DOM parsial) layak kompleksitasnya, atau cukup
   menerima rebuild turn aktif yang sekarang (delta sudah dikoales rAF).
3. Apakah Fase 4 boleh mengubah urutan inisialisasi MCP (overlap), dengan
   jaminan skema tool tidak berubah.

---

## 6. Yang tidak dilakukan

- Tidak menurunkan ambang coverage atau menaikkan budget pack.
- Tidak commit/push/gate.

---

## 7. Hasil eksekusi (2026-12-10)

### Fase 1 — SELESAI, dipertahankan

- `src/ui/render/width.ts`: cache `displayWidth` berbatas 2048 entri, key
  maksimum 512 karakter, dibersihkan sekali saat penuh; jalur ASCII tetap
  fast-path tanpa cache.
- `test/width.test.ts`: test hit/miss, eviction, dan string panjang tidak
  di-cache.
- Microbench mesin yang sama:
  - string CJK+emoji sama, 300.000 panggilan: **6.244,9 ms → 20,7 ms**.
  - 1.000 string unik × 200 putaran: **3.138,6 ms → 94,7 ms**.
- Test width/footer/scroll: 130 lulus.

### Fase 2 — diimplementasikan lalu DIREVERT

- Batch SELECT + map seq→payload beserta test chunk >400 sempat dibuat.
- Hasil ukur setelah perubahan: 100 event 31,3 ms; 500 event 31,3 ms;
  1.000 event 26,7 ms; replay 1.000 duplikat 27,0 ms.
- Baseline sebelum perubahan: 30,4 / 29,5 / 27,8 / 26,7 ms. Tidak ada
  perbaikan bermakna (selisih dalam noise), sehingga perubahan dan test-nya
  direvert agar tidak menambah kompleksitas tanpa bukti.

### Fase 4 — diimplementasikan lalu DIREVERT

- Overlay/RAG paralel dan promise MCP awal sempat dibuat; test wire tools
  lulus.
- `loadContextWindowOverlay()` pada mesin ini hanya **0,7 ms** (cache), dan
  workspace checkout tidak punya MCP/LSP terkonfigurasi. Tidak ada bukti
  pengurangan waktu startup, jadi perubahan direvert.

### Fase 3 & 5 — belum dieksekusi

- Fase 3 menunggu baseline render turn Desktop yang representatif.
- Fase 5 menunggu bukti paint TUI > ambang dan persetujuan pemilik karena
  menyentuh kontrak terminal FROZEN.

### Verifikasi akhir eksekusi

- `bun x tsc --noEmit` exit 0.
- `bun run lint` exit 0 (921 file).
- `bun test test/width.test.ts test/p2-presentation.test.ts` 102 lulus.
- `bun test` Desktop tetap 64 lulus pada perubahan responsif sebelumnya.
- Tidak ada gate/commit/push.
