# Evaluasi Kecocokan Rencana & Riset dengan Arsitektur MiniCode

Tanggal: 2026-12-02
Objek evaluasi:
- `.audit/2026-12-02-riset-risiko-residu.md`
- `.audit/2026-12-02-rencana-perbaikan-risiko-residu.md`
Metode: pembacaan kode + dokumen arsitektur repo ini (bukan sekadar asumsi dari plan).

Dokumen yang diperiksa:
- `docs/architecture.md` (tiga lapisan, DI, alur prompt, catatan performa persistence)
- `src/session/persistence.ts` (`saveSession`, `purgeExpired`, `deleteSession`, `shrinkThreadHistory`, `branchSession`, `loadSession`)
- `src/session/db/schema.ts` (stamp migrasi, `SESSION_REQUIRED_COLUMNS`, `needsDdl`)
- `src/providers/router.ts` (`fixRequest`, `needsBinaryFix`)
- `src/providers/responses.ts`, `src/providers/anthropic.ts`, `vendor/minicore/src/providers/openai-compat.ts`
- `vendor/minicore/VENDOR.md`
- `cli/commands/sessions.ts` (export)
- `src/tools/read_image.ts`, `vendor/minicore/src/core/tokens.ts`

---

## 1. Verdict ringkas

| PR | Isi | Verdict | Alasan utama |
|---|---|---|---|
| PR-1 | GC TTL/purge + hash/rename + docs | **Cocok dengan revisi** | GC file harus setelah commit; cwd sesi bukan cwd pemanggil |
| PR-2 | OpenAI tool-image split | **Cocok dengan revisi** | Vendor host-editable; tapi `needsBinaryFix` juga harus membebaskan `responses` |
| PR-3 | Estimator gambar | **Cocok sebagian** | Butuh seam capability per provider; flat 1.500 bisa undercount 4K/custom provider |
| PR-4 | Blob ref table | **Cocok dengan revisi besar** | Tabel baru tak akan dibuat tanpa update predicate migrasi; backfill harus saat migrasi; quota tak boleh rewrite history |
| PR-5 | Media budget + cap Anthropic | **Cocok sebagian** | Cap jumlah gambar lebih sederhana/tepat daripada cap 3000px; retry text-only kompleks |
| PR-6 | Early microcompact relatif | **Ditunda** | Nilai kecil; butuh window per run; jangan campur |
| PR-7 | Docs | **Cocok** | Tidak menyentuh runtime |

**Kesimpulan:** riset dan arah perbaikan **cocok** dengan MiniCode, tetapi rencana versi pertama mengandung 5 asumsi yang tidak sesuai kontrak repo. Setelah revisi di bawah, plan layak dieksekusi bertahap. PR-4 bukan “perbaikan kecil”; ia harus jadi rilis terpisah.

---

## 2. Konflik nyata yang ditemukan (wajib revisi)

### 2.1 Tabel `blob_meta`/`blob_refs` tidak akan pernah dibuat di DB existing

**Bukti:** `src/session/db/schema.ts:244-250`

```ts
const stamp = dbSchemaStamp(p, db)
const stampMatches = stamp !== null && migratedSessionStamps.get(p) === stamp
const needsDdl = !stampMatches && !daemonApprovalsMigrated(db)
```

`daemonApprovalsMigrated()` hanya memeriksa kolom di `SESSION_REQUIRED_COLUMNS`
(`sessions`, `messages`, `daemon_approvals`, `runs`, `history_projections`).
DB v0.53.2 sudah lolos semua kolom itu → `needsDdl = false` → blok DDL yang
berisi `CREATE TABLE blob_*` **tidak dijalankan**. `stamp` juga tidak berubah
karena `PRAGMA schema_version` belum berubah.

**Revisi:** tambahkan `blob_meta` dan `blob_refs` ke verifikasi migrasi
(entah di `SESSION_REQUIRED_COLUMNS` atau `SESSION_REQUIRED_TABLES` baru).
Dengan begitu DB lama mengembalikan `false` → DDL berjalan → tabel dibuat.
Tambahkan test `session-db-migration` yang membuka DB v0.53.2 lalu memastikan
kedua tabel + index ada.

### 2.2 `purgeExpired` berjalan DI DALAM transaksi `saveSession`

**Bukti:** `src/session/persistence.ts:783` (`txn`), `975-982` memanggil
`purgeExpired(db, now)` sebelum `await withBusyRetry(() => txn())` di baris 984.

**Konsekuensi:** Rencana “GC file setelah purge” tidak boleh melakukan
`unlink` di dalam `purgeExpired`, karena itu file I/O di dalam transaksi tulis
SQLite (memperpanjang lock; gagal unlink bisa memicu rollback DB).

**Revisi:**
- `purgeExpired` hanya menghapus baris DB (`blob_refs`, `blob_meta`).
- Kembalikan `{ removed, cwds }` (atau `orphanHashes`) dari fungsi internal.
- `saveSession` menjalankan sweep file **setelah** `txn()` selesai.
- `deleteSession` (async) tetap melakukan sweep setelah commit.
- `sessions purge` memanggil sweep setelah `purgeExpired`.

Catatan: `purgeExpired` sudah melakukan file I/O lain (`deleteTodoFilesSync`)
di dalam txn; itu warisan, bukan alasan untuk menambah I/O baru.

### 2.3 `sessions export` sekarang rusak oleh hidrasi R10b

**Bukti:** `cli/commands/sessions.ts:80-86` memakai `loadSession()` lalu
`JSON.stringify(m)`. `loadSession` kini mengubah marker menjadi `Uint8Array`
(`src/session/persistence.ts:1109-1127`). `JSON.stringify(new Uint8Array(...))`
menghasilkan `{"0":137,"1":80,...}` — bukan gambar, bukan marker.

**Revisi:**
- `loadSession(id, cwd, { hydrate?: boolean })`; default `true` untuk runtime.
- Export memakai `hydrate:false` (marker JSON) atau raw rows.
- `--with-blobs` menyalin file berdasarkan marker.
- Test export: output tidak mengandung index map; marker utuh.

### 2.4 Gambar pada provider `responses` tidak pernah sampai (bug R10b)

**Bukti:** `src/providers/responses.ts:151` menandai `kind: "responses"`.
`src/providers/router.ts:40-46`:

```ts
function needsBinaryFix(p) {
  const kind = p.kind
  return kind !== "anthropic" && kind !== "openai-compat"
}
```

Jadi `responses` dianggap non-native → `fixRequest` mengubah `Uint8Array`
menjadi base64 string sebelum adapter `responses` melihatnya. Cabang
`input_image` yang kita tambahkan di `responses.ts` **dead code**.

**Revisi:** `needsBinaryFix` harus `kind !== "anthropic" && kind !==
"openai-compat" && kind !== "responses"`. Tambah test wire `responses` yang
memastikan `function_call_output.output` berisi `input_image`, bukan string
base64.

### 2.5 Capability/estimator belum terhubung ke provider/model

**Bukti:** `src/providers/vision.ts` hanya dipanggil `read_image` via
`defaultVisionCapability()` (env). Ia tidak tahu model/provider aktif.
`ToolContext` tidak membawa model. Kernel `estimateContent` memanggil
`estimateImageTokens` langsung.

**Konsekuensi:**
- Flat 1.500 benar untuk Anthropic/OpenAI vision, tetapi **undercount** untuk
  provider kustom yang menerima base64 sebagai teks (router `needsBinaryFix`).
- `read_image({binary:true})` pada model text-only tetap mengirim bytes.
- Capability per model yang ditulis di plan tidak benar-benar dipakai.

**Revisi (pilih satu):**
- **A. Seam aditif di kernel:** `SessionConfig.estimateImage?: (bytes, dims) =>
  number`; host mengisi berdasarkan provider aktif. Unknown provider memakai
  estimasi teks base64.
- **B. ToolContext membawa `model`/`vision`:** composition root mengisi
  capability; `read_image` memutuskan bytes vs descriptor.
- **C. Minimal:** `defaultVisionCapability().image = false` kecuali env
  mengaktifkan; estimator kernel tetap flat 1.500 untuk content part (hanya
  muncul kalau binary diizinkan). Ini paling kecil tetapi mengurangi fitur.

Rekomendasi: **A + B** (kecil, additive). Tanpa ini, PR-3 belum aman untuk
provider kustom.

### 2.6 Kuota/eviction tidak boleh menulis ulang `messages`

**Bukti:** `saveSession` menolak rewrite (`REFUSED_HISTORY_REWRITE`,
`src/session/persistence.ts:889-928`); jalur resmi rewrite hanya
`shrinkThreadHistory` (dengan epoch + run mati).

**Konsekuensi:** rencana “eviction gambar tertua → ganti marker dengan
descriptor” akan melanggar append-only jika dilakukan dengan mengubah baris
lama.

**Revisi:** eviction dilakukan **tanpa mengubah content**:
- hapus `blob_refs` + `blob_meta` + file untuk hash tertua;
- marker di `messages` tetap ada;
- saat load, marker tanpa ref/file menjadi descriptor.
Ini kompatibel dengan append-only dan tetap memberi ruang kuota.

### 2.7 Blob memakai `cwd` pemanggil, bukan `sessions.cwd`

**Bukti:** `persistMessageBlobs(messages, cwd)` dan
`decodeMessageRows(rows, cwd)` memakai argumen `cwd` dari pemanggil.
`loadSession` sudah punya `sess.cwd` tetapi tidak dipakai untuk blob.
DB bisa global (`resolveDbPath`) sementara `cwd` sesi berbeda.

**Konsekuensi:** resume sesi dari workspace lain (DB global) akan mencari blob
di workspace pemanggil dan menampilkan descriptor.

**Revisi:** selalu resolusi blob dengan `sessions.cwd` (fallback ke `cwd`
pemanggil bila NULL). Tambah test: sesi dibuat di `dirA`, di-load dengan
`cwd=dirB`, gambar tetap dimuat dari `dirA/.minicode/blobs`.

### 2.8 `persistMessageBlobs` memindai seluruh history setiap save

**Bukti:** `src/session/persistence.ts:777-779` memanggil
`persistMessageBlobs(messages, cwd)` sebelum txn; fungsi memindai semua pesan
(`1150+`). `docs/architecture.md:103-107` secara eksplisit menolak sidecar
per-turn karena biaya O(history):
“history 400 pesan terukur 62 ms encode + 53 ms blob write tiap turn … jalur
`messages` prefix-compare 10 ms”.

**Konsekuensi:** untuk sesi dengan banyak gambar, setiap save melakukan
`existsSync` per gambar (bukan tulis ulang, tetapi tetap O(gambar)).

**Revisi:**
- Simpan `Set<hash>` di level proses untuk hash yang sudah ditulis; lewati
  `existsSync` bila sudah dikenal.
- Idealnya hanya persist baris baru (`known..`), tetapi `known` baru diketahui
  di dalam txn; alternatif: hitung `known` dari `stored` di luar txn atau
  pindahkan penulisan blob untuk baris baru ke setelah `known` dihitung
  (masih sebelum commit DB; file idempoten).
- Ukur dengan `perfCount` yang sudah ada; target <2 ms untuk sesi 400 pesan.

### 2.9 Ref table & legacy `thread_id NULL`

**Bukti:** `messages.thread_id` nullable; query load memakai
`(thread_id = ? OR thread_id IS NULL)`. `saveSession` selalu menulis `tid`.

**Konsekuensi:** PK `(session_id, thread_id, seq, hash)` gagal/ambiguous untuk
baris legacy NULL.

**Revisi:** gunakan `COALESCE(thread_id, DEFAULT_THREAD_ID)` saat backfill dan
saat sync; jangan mengubah baris lama.

### 2.10 Backfill harus saat migrasi, bukan lazy saat load

**Alasan:** kalau `hydrate` masih mempercayai marker ketika refs kosong,
pemalsuan marker tetap berhasil. Backfill lazy juga membuat perilaku
tergantung urutan load.

**Revisi:** saat DDL pertama kali membuat `blob_refs`, isi refs dari seluruh
`messages` yang punya marker (satu kali, dalam transaksi migrasi, batched).
Setelah itu `hydrate` **hanya** mempercayai refs. Kegagalan backfill harus
menggagalkan migrasi (agar diulang), bukan ditelan.

### 2.11 Vendor: perubahan harus dicatat

**Bukti:** `vendor/minicore/VENDOR.md` punya daftar “Sentuhan host”. PR-2
(mengubah `openai-compat.ts`) dan PR-3 (mengubah `tokens.ts`) wajib dicatat di
sana agar tidak hilang saat sinkronisasi vendor.

---

## 3. Bagian plan yang cocok tanpa perubahan

- **Vendor host-editable**: PR-2 legal; `VENDOR.md` menegaskan unfrozen.
- **Lapisan**: tidak ada PR yang mengimpor `src/ui/**` dari `src/` non-ui;
  PR-2 hanya vendor; PR-3 hanya kernel+tool; PR-4 hanya `src/session`.
- **Ref table additive**: tidak mengubah `messages`; DB lama tetap terbaca.
- **OpenCode pattern**: `blob_v2` + `BlobRefTable` + `releaseSession` persis
  desain yang diusulkan; bukan spekulasi.
- **Cline pattern**: synthetic user message setelah tool result adalah pola
  produksi, bukan eksperimen.
- **Test/gate**: `test/ui-boundary`, `session-db-migration`,
  `persistence-rewrite`, `writer-inventory` tetap relevan; tidak perlu gate
  baru selain test yang disebut.

---

## 4. Revisi urutan eksekusi

Plan lama: PR-1 → PR-2 → PR-3 → PR-4 → PR-5 → PR-6.

Revised:

1. **PR-0 (baru, 0,5 hari):** perbaiki bug fit yang sudah ada:
   - `needsBinaryFix` membebaskan `responses`;
   - `sessions export` memakai `hydrate:false`;
   - blob resolution memakai `sessions.cwd`;
   - test regresi untuk ketiganya.
2. **PR-2 (gambar tool OpenAI):** wire split + test paralel tool.
3. **PR-1 (GC/hash/rename):** GC setelah commit, verifikasi hash, retry EPERM.
4. **PR-3 (estimator):** seam `estimateImage` + capability; flat/patch; test.
5. **PR-4 (blob refs):** predicate migrasi, DDL, backfill saat migrasi,
   ref sync, quota tanpa rewrite, export `--with-blobs`; rilis terpisah.
6. **PR-5 (media budget/cap):** cap jumlah gambar Anthropic; budget total;
   text-only fallback **ditunda** sampai ada seam retry yang jelas.
7. **PR-7 (docs).**
8. **PR-6 (early microcompact relatif):** ditunda / opsional.

Alasan urutan: PR-0 menutup regresi yang sudah ada sebelum menambah fitur;
PR-2+PR-3 adalah nilai terbesar dengan risiko DB nol; PR-4 baru setelah
predicate migrasi dipahami.

---

## 5. Yang sebaiknya dihapus/ditunda dari plan

- **Retry otomatis model text-only** (PR-5): menambah jalur recovery baru di
  provider yang bisa berinteraksi dengan recovery/rate-limit. Ganti dengan
  descriptor default untuk provider yang capability-nya unknown.
- **Cap 3000px Anthropic**: lebih sederhana membatasi **jumlah** gambar
  (drop/descriptor yang tertua) daripada menghitung dimensi di adapter.
- **PR-6 early microcompact**: bukan risiko aktif (default mati). Jangan
  menambah perubahan kernel/loop sebelum PR-4 stabil.
- **Kuota per sesi dengan eviction**: butuh desain ref; jangan lakukan di
  PR-1 filesystem-only.

---

## 6. Estimasi ulang

| PR | Estimasi | Catatan |
|---|---|---|
| PR-0 | 0,5 hari | 3 bug fit + test |
| PR-2 | 1–1,5 hari | vendor + wire test |
| PR-1 | 1 hari | GC/hash/rename + test |
| PR-3 | 1,5–2 hari | seam + parser + test |
| PR-4 | 4–6 hari | migrasi/backfill/ref sync/quota/export |
| PR-5 | 1 hari | cap jumlah + budget total |
| PR-7 | 0,5 hari | docs |
| PR-6 | ditunda | — |

PR-4 tidak cocok disebut “tuning kecil”; perlu cabang rilis sendiri dan
persetujuan pemilik.

---

## 7. Acceptance tambahan dari evaluasi ini

- DB v0.53.2 lama dibuka → `blob_meta`/`blob_refs` dibuat, backfill jalan,
  gambar lama tetap tampil.
- `sessions export` default mengeluarkan marker JSON, bukan `{"0":...}`;
  `--with-blobs` menyalin file.
- `responses` provider benar-benar mengirim `input_image` (bukan base64 text).
- Sesi dibuat di `dirA`, di-load dari `dirB` (DB global) → blob dari `dirA`
  dimuat.
- Save sesi 400 pesan dengan 20 gambar < 2 ms tambahan (perfCount).
- Eviction kuota tidak mengubah baris `messages`; marker lama menjadi
  descriptor saat load.
- Tidak ada `image_url` di role `tool` untuk OpenAI chat.
- Footer/recap token gambar turun wajar (persetujuan pemilik).

---

## 8. Jawaban singkat: cocok atau tidak?

**Cocok, dengan revisi.** Arah riset (flat/patch estimator, synthetic user
message, ref table) sesuai pola produksi Cline/OpenCode dan tidak melanggar
lapisan MiniCode. Namun plan versi pertama belum memperhitungkan:
1) predicate migrasi yang membuat tabel baru tidak dibuat,
2) `purgeExpired` di dalam transaksi,
3) regresi export akibat hidrasi,
4) `responses` yang masih di-base64-kan router,
5) capability yang belum tersambung ke provider.

Setelah PR-0 dan revisi PR-4 di atas, plan layak dieksekusi. PR-4 harus jadi
rilis tersendiri, bukan “perbaikan kecil”.
