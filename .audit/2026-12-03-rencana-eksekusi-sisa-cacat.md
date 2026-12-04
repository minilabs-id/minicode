# Rencana Eksekusi Sisa Cacat v0.53.3

Tanggal: 2026-12-03
Basis kode: `19ac77b` (v0.53.3)
Rujukan temuan: [2026-12-02-sisa-cacat-v0533.md](2026-12-02-sisa-cacat-v0533.md)
Sifat: rencana; **belum ada kode yang diubah**.

---

## 0. Evaluasi singkat

Temuan R1–R5 **valid dan masih terbuka**. Semua file yang terlibat
(`public-http.ts`, `verification.ts`, `web_search.ts`, `tui/app.ts`) tidak
berubah antara 0.53.2 dan 0.53.3, jadi perilaku yang terlihat di sesi
`56136f35` masih berlaku pada checkout ini.

Konteks penting: blocker terbesar sesi itu (alias `bash.command`) **sudah
ditutup di 0.53.3**. Paket ini bukan pemulihan insiden, melainkan hardening
sisa: akurasi diagnosa, kejujuran status, dan akuntansi turn.

Rekomendasi: kerjakan **R1, R2, R3, R5** sekarang (risiko rendah–sedang,
tanpa perubahan skema). **R4** dikerjakan setelah pemilik memilih pendekatan
(ledger-first tanpa kolom baru vs kolom `ordinal` baru).

| Item | Nilai perbaikan | Effort | Risiko regresi | Butuh persetujuan pemilik |
|------|-----------------|--------|----------------|---------------------------|
| R1 | Tinggi — salah label keamanan di 3 jalur | ~0,5–1 hari | Sedang (2 test lama berubah) | Ya (teks error tampil di UI) |
| R2 | Sedang — 5 kejadian, murah | ~2–3 jam | Rendah (teks + test) | Tidak (kecuali format pesan dianggap UI) |
| R3 | Sedang — status RUNNING yatim 2/4 sesi | ~0,5–1 hari | Sedang (jalur sinyal) | Ya (API `TuiHost` + shutdown) |
| R4 | Sedang–tinggi — limit/akuntansi lintas resume | ~1–1,5 hari | Sedang–tinggi (data turn) | Ya (pilih pendekatan) |
| R5 | Rendah — 1 kegagalan nyata | ~1–2 jam | Rendah (teks) | Tidak |

Total realistis: **~3–4 hari kerja** untuk R1+R2+R3+R5; +1–1,5 hari untuk R4.

---

## 1. Batas pekerjaan

- Tidak menambah fitur, tidak refactor besar, tidak menyentuh provider
  pengguna (AMD/tiprouter), tidak mengubah kuota/cooldown.
- Tidak ada perubahan skema DB pada R1/R2/R3/R5. R4 dijaga tanpa skema
  kecuali pemilik memilih opsi kolom baru.
- `bun run gate:fast` **hanya dijalankan atas aba-aba pemilik**. Selama
  pengerjaan cukup `tsc` + test terarah per PR.
- Semua pesan baru wajib melewati `sanitizeAnsi` di jalur tampilan yang
  sudah ada (tidak ada teks mentah baru ke layar).
- Perubahan yang terlihat pengguna (R1 teks error, R3 shutdown, R4 hitungan
  turn) dikonfirmasi lebih dulu sesuai `AGENTS.md`.

---

## 2. Urutan eksekusi dan dependensi

```
PR-1 (R1)  ──┐
PR-2 (R2)  ──┼── paralel, file berbeda
PR-3 (R5)  ──┘
PR-4 (R3)  ── setelah PR-1..3 (menyentuh klien TUI, bukan file yang sama)
PR-5 (R4)  ── terakhir, setelah keputusan pemilik
```

Alasan urutan:

1. **R1 dulu** karena satu-satunya P1: salah label keamanan dan jangkauannya
   meluas ke MCP HTTP + pricing.
2. **R2 dan R5** murni teks/klasifikasi; bisa dikerjakan paralel dan menjadi
   quick win.
3. **R3** menyentuh jalur sinyal; sebaiknya tidak dicampur dengan perubahan
   pesan agar rollback bersih.
4. **R4** paling sensitif (akuntansi turn/limit). Kerjakan sendiri, dengan
   test regresi resume/rewind.

---

## 3. PR-1 — R1: pisahkan `dns_unresolved` dari `private_host_blocked`

### Tujuan
DNS/jaringan gagal tidak lagi dilaporkan sebagai pelanggaran host privat;
penolakan koneksi tetap fail-closed.

### Perubahan
1. `src/lib/public-http.ts`
   - Tambah kelas/penanda error: `PublicHttpError` dengan
     `code: "dns_unresolved" | "private_host_blocked"` + `hostname` +
     `cause` asli.
   - Blok `catch` lookup (`:47-49`):
     - `init.signal.throwIfAborted()` tetap paling awal (jaga test caller
       abort `public-http.test.ts:169`);
     - klasifikasi `cause.code`: `ENOTFOUND`, `EAI_AGAIN`, `ETIMEOUT`,
       `TimeoutError` → `dns_unresolved`;
     - pesan: `dns resolution failed for <host> (<code>); check network/DNS/VPN and retry`.
   - Jawaban DNS kosong (`addresses.length === 0`) diklasifikasikan
     `dns_unresolved` (tidak ada alamat), bukan "blocked private host".
   - Pre-check `isPrivateHost(hostname)` dan hasil lookup privat tetap
     `blocked private host` (termasuk `(redirect target)` di `web_fetch`).
2. `src/tools/web_fetch.ts` — tidak perlu menangkap ulang; error mengalir
   apa adanya (diverifikasi: tidak ada wrapper pesan di akhir `execute`).
3. `src/mcp/http-transport.ts` dan `src/policy/pricing.ts` — tidak diubah;
   pesan baru otomatis lebih jujur. Tambah assertion bila murah.

### Test
- Ubah `test/web-fetch-dns-failclosed.test.ts` (2 kasus) agar menuntut
  `dns resolution failed` dan tetap menolak koneksi.
- Ubah satu subkasus `[]` pada loop "unsafe DNS answers"
  (`test/public-http.test.ts:186-210`) menjadi `dns_unresolved`.
- Pertahankan `test/ssrf-guard.test.ts:102/114/127` (host privat nyata) dan
  `test/public-http.test.ts:195` (jawaban privat) apa adanya.
- Tambah kasus `ENOTFOUND` vs `EAI_AGAIN` vs timeout.

### Risiko / rollback
Risiko: ada konsumen yang mencocokkan string "blocked private host" untuk
DNS gagal. Mitigasi: grep konsumen + test. Rollback: revert satu commit;
tidak ada data/skema.

### Acceptance
- DNS gagal → penolakan + pesan jaringan, bukan tuduhan host privat.
- Host/IP privat → pesan lama tetap.
- `test/public-http.test.ts`, `test/ssrf-guard.test.ts`,
  `test/web-fetch-dns-failclosed.test.ts`, `test/mcp-http.test.ts` hijau.

---

## 4. PR-2 — R2: pesan dedup berbasis fakta

### Tujuan
Model tidak lagi disuruh "retry with a new key" yang tidak bisa dilakukannya;
pesan menyebut status efek sebenarnya.

### Perubahan
1. `src/session/verification.ts:734-745`
   - Helper `describeDuplicateRecord(record)`:
     - `committed`: `already applied at <observedAt ISO> (code=<code|?>,
       ack=<ack|?>, uncertainty=<...>); an identical call is a no-op —
       change the arguments to request a new effect.`
     - `failed`: `previous identical attempt failed (<code/ack>); an
       identical retry is refused until the mutation epoch changes.`
     - `pending/unknown`: `previous identical attempt is not finalized;
       verify the target state before changing arguments.`
   - Hapus semua frasa "new key". Jangan menyertakan argumen mentah; cukup
     `argsHash` pendek bila perlu.
   - Sumber fakta: `JournalOutcome.code`, `ack`, `ackSource`,
     `uncertainty`, `observedAt`, `loss` (bukan `note`, karena `note` =
     idempotency key itu sendiri).
2. Tidak mengubah status (`committed`/`failed`/`pending`/`conflict`) atau
   logika penolakan.
3. `src/mcp/server.ts:612/619` — **di luar scope**; id di MCP dibuat klien
   sehingga "new id" masih mungkin. Catat sebagai inkonsistensi kosmetik.

### Test
- `test/recovery-side-effects.test.ts:246-282`: tetap boleh mengandung
  "already committed", tetapi tambah assertion **tidak** mengandung
  "new key" dan mengandung timestamp/outcome.
- Tambah kasus di `test/p2-verification.test.ts` (atau file baru
  `test/duplicate-message.test.ts`): committed-sukses, committed-no-op
  (`0 changes`), failed, pending.
- Pastikan panjang pesan tetap wajar (< ~300 char).

### Risiko / rollback
Risiko rendah: hanya teks. Rollback: revert.

### Acceptance
- Tidak ada lagi "new key" di `src/session/verification.ts`.
- Pesan `committed` untuk no-op tidak mengklaim efek terjadi.

---

## 5. PR-3 — R5: klasifikasi kegagalan `web_search`

### Tujuan
Saat semua penyedia keyless timeout/DNS, pengguna tidak diarahkan membeli
API key; sumber gratis lain disebut.

### Perubahan
1. `src/tools/web_search.ts:891-895`
   - Pisahkan dua situasi:
     - semua error berupa timeout/DNS/`fetch failed` → `network unavailable
       for search; retry later. Free sources: source="wikipedia"|"hn"|
       "stackoverflow"|"crossref"|"openalex"|"arxiv".`
     - minimal satu penyedia menjawab (4xx/5xx/429) → pesan lama boleh
       dipertahankan, tetapi sebut juga sumber gratis.
   - Saran `TAVILY_API_KEY`/`BRAVE_API_KEY` hanya muncul bila keyless
     dinonaktifkan atau semua keyless menolak (bukan timeout).
2. Opsional (kecil): batas total waktu rantai keyless (mis. 12 dtk) alih-alih
   8 dtk × 3; jangan ubah timeout per penyedia tanpa data.

### Test
- Tambah kasus di `test/web-search-boundary.test.ts`: mock Firecrawl/Mwmbl/
  Marginalia gagal `timeout`/`ENOTFOUND` → pesan tidak mengandung
  `TAVILY_API_KEY`/`BRAVE_API_KEY` dan menyebut minimal satu `source`.
- Kasus 429 ketiga penyedia → pesan boleh menyarankan key, tetap menyebut
  sumber gratis.

### Risiko / rollback
Risiko rendah. Rollback: revert.

### Acceptance
Kegagalan jaringan tidak lagi menjadi upsell berbayar.

---

## 6. PR-4 — R3: finalisasi Run pada jalur sinyal

### Tujuan
SIGTERM/SIGHUP tidak meninggalkan baris `runs` RUNNING; status terminal
ditulis sinkron sebelum proses mati.

### Desain (pilihan utama: DI lewat `TuiHost`)
1. `src/ui/tui/app.ts`
   - `TuiHost` tambah `onTeardown?: () => void`.
   - `restoreAndExit` memanggil `this.host.onTeardown?.()` di dalam
     try/catch **sebelum** `process.exit(code)`.
   - Tidak mengimpor `src/` non-ui; batas lapisan tetap.
2. `cli/setup.ts`
   - `CliSession` tambah `finalizeRunOnSignal: () => void`.
   - Implementasi memakai closure yang sudah ada:
     - `currentRunId === null` → no-op;
     - `completed` → `completeRun`; `interrupted` → `interruptRun`;
       `null` (mati di tengah turn) → `interruptRun`;
     - `failed` → `failRun`;
     - null-kan `currentRunId`/`lastTurnOutcome` agar `close()` tidak dobel;
     - bungkus try/catch + `warnLine` (jalur sinyal tidak boleh throw).
   - Catatan: `finalizeJournal` async **tidak** dipanggil di sini; intent
     pending tetap diselesaikan recovery saat buka berikutnya (perilaku
     yang sudah ada).
3. `cli/tui.ts` host (`~:2398`)
   - `onTeardown: () => ctx.finalizeRunOnSignal()`.

### Test
- `test/tui-signal.test.ts`: host fixture tambah spy; assert hook dipanggil
  tepat sekali pada SIGTERM/SIGHUP dan tidak dipanggil pada quit normal.
- `test/run-foundation.test.ts` atau file baru: unit untuk pemetaan
  outcome → status terminal (completed/interrupted/null/failed).
- Opsional cross-process: spawn CLI, selesaikan turn, kirim SIGTERM, baca
  `runs` → tidak ada RUNNING (pola `test/concurrency-cross-process.test.ts`).
- Verifikasi manual Windows: tutup jendela terminal → cek `runs`.

### Risiko / rollback
- Dobel finalisasi: dijaga guard `currentRunId === null`; `close()` juga
  men-null-kan.
- `expectedEpoch` basi: tangkap error, jangan gagalkan exit.
- Rollback: revert; status RUNNING yatim kembali seperti sekarang.

### Acceptance
Tidak ada baris RUNNING baru setelah SIGTERM/SIGHUP; exit code tetap
143/129 dan layar tetap dipulihkan (test TUI-001 lama hijau).

---

## 7. PR-5 — R4: satukan sumbu turn (ledger-first, tanpa skema)

### Keputusan yang diminta
Opsi A (direkomendasikan): ledger-first + `turnOrdinal` saat menulis; tanpa
kolom baru, tanpa migrasi. Opsi B: kolom `turns.ordinal` + backfill; lebih
benar untuk rewind legacy, tetapi menambah permukaan migrasi.

Rencana di bawah memakai **Opsi A**.

### Perubahan
1. `src/session/persistence.ts` — `loadSessionUsageSummary` (`:1942`)
   - Baca `SELECT MAX(ordinal) FROM turn_ledger WHERE session_id = ?`
     (try/catch: tabel mungkin belum ada di DB sangat lama).
   - `turnCount = ledgerMax ?? (maxTurnIdx + 1)`. Biaya/token tetap dari
     `turns`.
2. `saveSession` (`:810`) — `opts.turnOrdinal?: number`
   - `nextIdx = Math.max(maxRow + 1, Math.floor(turnOrdinal) - 1)`.
3. `recordTurnUsage` (`:3622`) — parameter/opsi `turnOrdinal` yang sama.
4. `cli/setup.ts` — `persistCurrentImpl` mengirim
   `turnOrdinal: logicalTurn?.ordinal`; `logicalTurn` sudah tersedia
   (di-set `:3438` dari `beginSessionTurn`).
5. Rewind legacy (`persistence.ts:3986-3992`) tidak diubah; untuk sesi
   pre-ledger tidak ada sumbu yang lebih baik. Dokumentasikan batasan.

### Test
- Baru `test/turn-ordinal.test.ts`:
  - sesi dengan turn gagal di tengah → `turns.turn_idx` = `ordinal - 1`;
  - `loadSessionUsageSummary.turnCount` = max ordinal ledger;
  - fallback ke `turns` saat ledger kosong.
- Regresi wajib: `test/p15-phase3-verifying-budget-noprogress.test.ts`
  (turnCount 2 dari `turns`, tanpa ledger) harus tetap hijau.
- `test/persistence-rewrite.test.ts:308` (totalTokens) tetap hijau.
- Periksa konsumen `listPersistedTurns` (`planRecoveryForSession`,
  `cli/setup.ts:1658`): pastikan asumsi indeks rapat tidak ada; tambah test
  recovery bila perlu.

### Risiko / rollback
- `turns` menjadi tidak rapat (gap) untuk sesi dengan turn gagal. Konsumen
  recovery/rewind harus diverifikasi; ini alasan PR terakhir.
- Tanpa skema → rollback = revert; data lama tidak berubah.
- Dampak UI: `turnCount` resume berubah (lebih benar). Perlu persetujuan
  pemilik sebelum menyentuh tampilan yang menampilkan angka turn.

### Acceptance
- Resume sesi dengan 12 ordinal → `turnCount = 12`, bukan 9.
- `--max-turns` menghitung percobaan turn, bukan penyimpanan sukses.
- Sesi baru: `turns.turn_idx` konsisten dengan `turn_ledger.ordinal`.

---

## 8. Verifikasi

Per PR (tanpa gate penuh):

```bash
bun x tsc --noEmit
bun test test/public-http.test.ts test/ssrf-guard.test.ts \
  test/web-fetch-dns-failclosed.test.ts test/mcp-http.test.ts
bun test test/recovery-side-effects.test.ts test/p2-verification.test.ts
bun test test/web-search-boundary.test.ts
bun test test/tui-signal.test.ts test/run-foundation.test.ts
bun test test/p15-phase3-verifying-budget-noprogress.test.ts \
  test/persistence-rewrite.test.ts test/turn-ordinal.test.ts
```

Setelah semua PR dan atas aba-aba pemilik:

```bash
bun run gate:fast
```

Jangan mengklaim hijau/release-ready sebelum gate akhir lulus pada kandidat
yang sama.

---

## 9. Definisi selesai

- R1: DNS gagal ≠ host privat di `web_fetch`, MCP, pricing; fail-closed.
- R2: tidak ada "new key"; pesan menyebut fakta dan langkah yang mungkin.
- R3: tidak ada RUNNING yatim setelah SIGTERM/SIGHUP; layar/exit code tetap.
- R5: kegagalan jaringan tidak menyarankan API key berbayar.
- R4: `turnCount` dan `turns.turn_idx` sepakat dengan `turn_ledger`;
  resume/limit/rewind legacy tidak memburuk.
- Semua test terarah hijau; `tsc` bersih; tidak ada perubahan di luar
  daftar file di atas.

---

## 10. Keputusan pemilik yang dibutuhkan

1. **R4**: setuju Opsi A (ledger-first, tanpa kolom baru) atau minta Opsi B?
2. **R3**: setuju menambah `onTeardown` opsional di `TuiHost` (API UI kecil,
   tanpa perubahan visual)?
3. **R1**: setuju format pesan baru (tampil di UI) — "dns resolution failed"
   vs "blocked private host"?
4. **Gate**: kapan `bun run gate:fast` dijalankan (setelah semua PR, atau
   per PR)?
5. **R5**: cukup pesan, atau sekalian batas total waktu rantai keyless?

---

## 11. Yang sengaja tidak dikerjakan

- Cooldown lintas-turn untuk kuota permanen (bukan bug; UX).
- Menyelaraskan pesan `duplicate request id` di `src/mcp/server.ts`.
- Menambah kolom `turns.ordinal` tanpa keputusan pemilik.
- Perubahan provider/config pengguna (AMD, tiprouter).
- Refactor umum `public-http`/TUI di luar kebutuhan R1/R3.
