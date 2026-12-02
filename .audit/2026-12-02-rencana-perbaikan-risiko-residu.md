# Rencana Perbaikan Risiko Residu — MiniCode v0.53.2

Tanggal: 2026-12-02
Dasar: `.audit/2026-12-02-riset-risiko-residu.md` (temuan P0/P1/P2).
Status: **rencana**, belum ada perubahan kode pada langkah ini.
Sifat: perbaikan bertahap; tidak mencampur perubahan UI/geometri.

> **Eksekusi 2026-12-02:** PR-0 selesai (responses binary native, export hydrate:false,
> load blob dari `sessions.cwd`); PR-1 selesai untuk hash verification, rename retry Windows,
> TTL/CLI GC pasca-commit dengan grace 1h; PR-2 selesai (OpenAI Chat tool-image → placeholder
> + synthetic user per tool run); PR-3 baseline selesai (flat 1.500 + patch estimate saat
> dimensi eksplisit); PR-4 selesai untuk ref table additive, backfill migrasi, ref sync
> save/shrink/branch/delete/TTL, hidrasi berbasis ref, kuota 32 MB (fail-new), dan
> `sessions export --with-blobs`; PR-5 selesai untuk cap 20 gambar Anthropic.
> Ditunda demi stabilitas: total media budget per request, seam capability per model,
> dan early-microcompact threshold relatif.

---

## 0. Ringkasan keputusan

| Prioritas | Masalah | Keputusan desain | Alasan |
|---|---|---|---|
| P0 | Estimasi token gambar 50–400× terlalu besar | **Flat 1.500 token + patch-based bila dimensi terbaca** | Cline 1.600, OpenCode 1.500, Continue 1.024; berhenti memakai base64 |
| P0 | OpenAI chat menolak gambar di role `tool` | **Pecah: tool result jadi teks + synthetic `user` message berisi gambar** | Pola produksi Cline (`split-tool-images`), spec OpenAI |
| P0 | Blob tidak dibersihkan saat TTL/purge | **GC setelah purge + sweep saat buka DB (grace mtime)** | Menutup kebocoran privasi tanpa skema baru |
| P1 | Tidak ada kuota blob | **Kuota per sesi 32 MB + budget media per request 8 MB** | Cline memakai 8 MB total media/request |
| P1 | Blob tidak diverifikasi; rename race | **Verifikasi SHA-256 saat baca + retry EPERM/EACCES** | libuv memakai `MOVEFILE_REPLACE_EXISTING`; risiko nyata adalah sharing violation, bukan EEXIST |
| P1 | Marker `$minicodeImage` dipercaya | **Tabel ref menjadi otoritas; marker hanya pointer** | Pola OpenCode `BlobRefTable` |
| P1 | GC lintas proses | **Ref table + grace period** | Menghapus scan/tebak dari filesystem |
| P1 | Anthropic >20 gambar | **Cap 3.000 px bila >20 image part** | Spec Anthropic |
| P1 | Export tanpa blob | **`sessions export --with-blobs`** | Portabilitas |
| P2 | Estimator/description/docs usang | **Perbaiki teks + test** | Akurasi kontrak |

**Urutan PR:** P0-3 (GC) → P1-2 (hash/rename) → P0-2 (OpenAI split) → P0-1 (estimator) → PR blob refs → PR media budget/cap → docs.

---

## 1. Riset mendalam — bukti dan preseden

### 1.1 Cline: gambar tool + estimasi

- `sdk/packages/llms/src/providers/middleware/split-tool-images.ts`
  - Menyatakan eksplisit: *“The OpenAI Chat Completions wire format does NOT support multimodal tool messages — `role:"tool"` content must be a single string.”*
  - Solusi: ganti media di tool-result dengan placeholder `(see following user message for image)`, lalu sisipkan `role:"user"` sintetis berisi media setelah tool message.
  - Middleware berjalan **sebelum** converter wire, sehingga semua provider (Chat Completions, Mistral, Anthropic, Bedrock) mendapat bentuk native-nya.
- `sdk/packages/shared/src/llms/tokens.ts`
  - `CHARS_PER_TOKEN = 3` (over-estimate sengaja).
  - `ESTIMATED_TOKENS_PER_IMAGE = 1_600` dengan komentar: biaya nyata bergantung dimensi, bukan ukuran byte, dan “top out around ~1.6k tokens”.
  - Replacer mengosongkan base64 sebelum `JSON.stringify`, lalu menambahkan biaya flat per gambar.
- `sdk/packages/shared/src/llms/media.ts`
  - `DEFAULT_MAX_IMAGE_BASE64_BYTES = 5 MB`, `DECODED = 6 MB`, `TOTAL_MEDIA = 8 MB` per request.
  - Placeholder: `[media omitted: invalid or exceeds size limit]`, `[Image attached - this model cannot view images]`.

**Implikasi:** strategi gambar-di-tool dan estimasi flat sudah terbukti di produksi. Kita tidak perlu menemukan pola baru.

### 1.2 OpenCode: blob store + kompaksi

- `packages/core/src/blob-store/sql.ts`
  - Tabel `blob_v2`: `id`, `session_id`, `hash`, `mime`, `bytes`, `name`, `width`, `height`, `duration_ms`, `metadata`, timestamps.
  - File byte di `<data>/blobs/<sha256>`; baris dengan byte sama berbagi file.
- `packages/core/src/blob-store.ts`
  - Tulis ke `<id>.part` mode `0600`, hash sambil streaming, `fsync`, lalu insert DB + `rename` **dalam transaksi**.
  - `remove` menghapus baris lalu file hanya bila tidak ada baris lain dengan hash sama, dalam transaksi yang sama.
- `packages/core/src/session/blob.ts`
  - `BlobRefTable` + `syncRefs`/`release`/`releaseSession`/`releaseFrom`.
  - Ref yang blob-nya hilang menjadi `[media unavailable: <mime>]`, bukan crash.
- `packages/core/src/session/compaction.ts`
  - `IMAGE_TOKEN_ESTIMATE = 1_500`, `PDF_TOKEN_ESTIMATE = 2_000`.
  - Reserve kompaksi: 15% jendela atau minimal 16k; precompute lead 60k; tail 40%.

**Implikasi:** desain target kita (sidecar + tabel ref + metadata dimensi) persis pola yang sudah matang. R10b fase 1 (filesystem + marker) adalah interim; fase ref table adalah penyelesaian.

### 1.3 Provider (sumber primer)

- **OpenAI Chat Completions** (`/chat/completions`): `ChatCompletionToolMessageParam.content` hanya `string | text parts`. `image_url` tidak didukung di role `tool`.
- **OpenAI Responses**: `FunctionCallOutputItemParam.output` menerima `string` **atau array** `input_text` / `input_image` / `input_file`. Jalur kita sudah benar.
- **OpenAI vision**: batas 30.000 patch per gambar; `ceil(w/32)*ceil(h/32)`; gambar melebihi batas **ditolak**, bukan di-resize. `detail:"original"` bisa butuh hingga 65.535 px, jadi estimasi flat 1.500 **under-count** untuk 4K.
- **Anthropic**: 8.000×8.000 px; 10 MB base64 (5 MB Bedrock); patch 28×28; >20 gambar/request memakai batas sisi lebih ketat **3.000 px**; gambar di `tool_result` computer-use yang kebesaran **ditolak**, bukan di-resize.
- **MCP**: `ImageContent { type:"image", data: base64, mimeType }`.
- **Ollama**: API native `images: [base64 mentah]`; endpoint OpenAI-compat memakai `image_url` data URL. MiniCode memakai OpenAI-compat → data URL benar.
- **libuv/Node Windows**: `fs.rename` memakai `MoveFileExW(..., MOVEFILE_REPLACE_EXISTING)`. Race target-sudah-ada **bukan** EEXIST; yang nyata adalah `EPERM`/`EACCES` saat file sedang dibaca/di-index antivirus.

### 1.4 Kesimpulan riset

1. Estimasi gambar **wajib** berhenti memakai base64; flat 1.500 adalah baseline aman, patch-based adalah peningkatan.
2. Gambar di tool OpenAI **wajib** dipindah ke synthetic user message; jangan kirim `image_url` di role `tool`.
3. Blob **wajib** punya ref table jika ingin GC/kuota/export/trust yang benar; scan filesystem saja tidak cukup.
4. `readBlobSync` sebaiknya verifikasi hash; rename cukup retry `EPERM`, bukan mengejar EEXIST.
5. Batas >20 gambar Anthropic dan budget total media per request perlu penegakan di lapisan request, bukan hanya tool.

---

## 2. PR-1 — Perbaikan cepat (P0-3 + P1-2 + docs)

**Tujuan:** menutup kebocoran blob dan integritas file tanpa skema baru.

### 2.1 GC saat TTL/purge

**File:** `src/session/persistence.ts`, `src/session/blobs.ts`, `cli/commands/sessions.ts`

Desain:
- Tambah `sweepOrphanBlobs(db, cwd, { graceMs })`:
  - `SELECT content FROM messages WHERE content LIKE '%$minicodeImage%'`
  - Kumpulkan hash; panggil `gcOrphanBlobs(cwd, referenced, { graceMs })`.
- `gcOrphanBlobs` menerima `graceMs` (default 1 jam): jangan hapus file `mtime > now - grace`.
- Panggil setelah:
  - `purgeExpired` (per `cwd` unik dari sesi yang dihapus),
  - `minicode sessions purge`,
  - `deleteSession` (sudah ada; ganti ke sweep yang sama),
  - startup/open DB dengan throttle 1 jam (pakai `lastAutoPurgeAt` yang ada).
- Jangan blocking boot: bungkus `try/catch`, tulis warning satu baris bila gagal.

**Test:** `test/session-storage.test.ts` + test baru:
- sesi A blob, sesi B blob → `purgeExpired`/`deleteSession(A)` → blob A hilang, blob B bertahan;
- blob baru (< grace) tidak dihapus walau belum direferensikan;
- `MINICODE_SESSION_TTL_DAYS=0` tidak menyapu.

**Risiko/rollback:** rendah; hanya file yatim. Rollback = hapus panggilan sweep.

### 2.2 Verifikasi hash + retry rename

**File:** `src/session/blobs.ts`

Desain:
- `readBlobSync`: hitung `createHash("sha256")` atas byte; bila != nama file → `null` (descriptor actionable).
- `writeBlob`:
  - tulis temp `writeFile(tmp, bytes, { mode:0o600, flush:true })` (Bun mendukung `flush`? bila tidak, `fsync` via handle).
  - `rename(tmp, path)`; bila error `EPERM`/`EACCES`/`EBUSY`, coba 3× dengan jeda pendek; bila target sudah ada, verifikasi hash target; bila cocok → sukses.
- Jangan menghapus file existing; konten sama karena content-addressed.

**Test:** file blob diubah 1 byte → load descriptor; dua `writeBlob` paralel hash sama → file valid; rename error disimulasikan (monkeypatch) → retry.

**Risiko:** hashing 1 MB per load menambah ~1–3 ms; hanya saat resume, bukan tiap request.

### 2.3 Docs/description

- `src/tools/read_image.ts` deskripsi: ganti “not persisted across resume” →
  “persisted as a sidecar blob; if missing/corrupt, the descriptor asks you to call again”.
- `docs/tools.md` + `docs-en/tools.md` sinkron.
- `docs/environment.md` + `docs-en/environment.md`: tambah `MINICODE_BLOB_*` (fase ref table).

---

## 3. PR-2 — Gambar di tool OpenAI (P0-2)

**File:** `vendor/minicore/src/providers/openai-compat.ts`, test wire.

### 3.1 Desain

`toMessages` saat ini `map` 1:1. Ubah menjadi `flatMap` dengan pengelompokan **satu run tool berurutan**:

```
assistant(tool_calls=[a,b])
tool a (teks + placeholder)
tool b (teks + placeholder)
user  (label + gambar a + gambar b)   ← synthetic, hanya jika ada gambar
```

Aturan:
- Untuk setiap `role:"tool"`:
  - `Uint8Array` gambar → tool content = `[image omitted from tool result: see following user message]`.
  - Array content: pertahankan part teks; kumpulkan part gambar; tool content = teks + placeholder (jika ada gambar).
  - Tanpa gambar → perilaku lama (string / text parts).
- Setelah **seluruh run tool berurutan** selesai, jika ada gambar, dorong satu `user` message:
  - `{ type:"text", text: `Image from tool ${name}:` }` per gambar, lalu `{ type:"image_url", image_url:{ url: dataUrl } }`.
  - Jangan pecah run tool dengan user message (paralel tool call tetap valid).
- Bila tidak ada tool berurutan (satu tool), sama: tool dulu, user setelahnya.

**Kenapa satu user per run, bukan per tool:** OpenAI mewajibkan semua tool result untuk satu assistant `tool_calls` muncul sebelum pesan non-tool berikutnya. Satu user setelah run aman untuk paralel call.

### 3.2 Test

- `test/openai-compat-tool-images.test.ts` (atau wire test yang ada):
  - tool image tunggal → 2 pesan: `tool` (teks placeholder) + `user` (image_url);
  - dua tool paralel dengan gambar → 3 pesan: tool, tool, user (2 gambar);
  - tool teks saja → tidak berubah;
  - `Uint8Array` non-gambar → tetap `[binary: N bytes]`, tanpa user message;
  - pastikan tidak ada `image_url` di role `tool`.
- Regression: tool call id tetap cocok; urutan assistant/tool tidak berubah.

### 3.3 Risiko

- Provider OpenAI-compatible lain (OpenRouter, Ollama) mungkin sudah menerima image di role tool; mengubahnya ke user message tetap valid untuk mereka (user message multimodal didukung).
- Token/context: gambar pindah ke user message, tetap dihitung estimator.

**Rollback:** env `MINICODE_TOOL_IMAGE_STRATEGY=descriptor` untuk kembali ke perilaku aman (drop gambar, teks saja).

---

## 4. PR-3 — Estimator gambar (P0-1)

**File:** `vendor/minicore/src/core/tokens.ts`, `src/tools/read_image.ts`, `src/policy/context.ts`.

### 4.1 Pisahkan dua estimator

Saat ini satu fungsi dipakai untuk dua hal berbeda:

1. **Gambar sebagai content part** (binary:true / MCP) → provider menagih patch vision.
2. **Data URL sebagai teks** (binary:false) → provider menagih token teks base64.

Desain:
```ts
// kernel: image part
export function estimateVisionTokens(byteLength: number, dims?: {width;height}): number
// read_image: string data URL
export function estimateInlineImageTextTokens(byteLength: number): number
```

- `estimateInlineImageTextTokens` = `ceil(ceil(byteLength*4/3)/4)` (perilaku lama, benar untuk teks).
- `estimateVisionTokens`:
  - tanpa dimensi: `1_500` (Cline 1.600 / OpenCode 1.500 / Continue 1.024).
  - dengan dimensi: `max(openai, anthropic)`:
    - `openai = ceil(ceil(w/32)*ceil(h/32) * 1.2)` (multiplier 1.2 untuk model baru; 4o memakai tile, tetapi patch adalah batas atas yang wajar)
    - `anthropic = ceil(w/28)*ceil(h/28)`
  - batas bawah `1_500` agar gambar kecil tidak gratis; batas atas tidak dipotong (biar budget jujur).
- `estimateContent` memanggil `estimateVisionTokens(part.data.byteLength, part.width/height bila ada)`.

### 4.2 Membaca dimensi

Opsi berurutan:
1. **Dari ContentPart**: tambah field opsional `width?`, `height?` pada tipe `ContentPart` gambar (additive). `read_image` mengisinya dari `Bun.Image.metadata()` yang sudah dipanggil; MCP mengisi dari parser header.
2. **Parser header sinkron** (fallback, tanpa dependensi):
   - PNG: width @16 BE, height @20 BE setelah `IHDR`.
   - GIF: width @6 LE, height @8 LE.
   - JPEG: scan marker `FF C0–CF` (kecuali C4/C8/CC); height @+3, width @+5 (BE).
   - WebP: `VP8X` → width-1 @24 LE 24-bit, height-1 @27; `VP8L`/`VP8 ` parser bila perlu.
   - Selain itu → `undefined` (pakai flat 1.500).
3. Cache hasil parse per `(byteLength, first8, last8)` maks 256 entri; jangan WeakMap (snapshot membuat Uint8Array baru).

### 4.3 read_image

- `binary:false` (data URL): report `tokens ~ estimateInlineImageTextTokens`.
- `binary:true`: report `tokens ~ estimateVisionTokens(byteLength, {width,height})` (bila metadata tersedia).
- Jangan mengubah batas `IMAGE_B64_MAX_CHARS` (16.184) di fase ini.

### 4.4 Test

- PNG 1×1 → 1.500; PNG 1024×1024 buatan → ~1.3–1.4k, **bukan** puluhan ribu.
- Gambar 4K (bila fixture tersedia) → ~9–11k, bukan 100k+.
- JPEG/WebP/GIF header terparse benar.
- `read_image` binary:false tetap melaporkan token teks yang wajar.
- Kernel `estimateContent` untuk `ContentPart[]` dengan 2 gambar = 2× estimasi + teks.

### 4.5 Dampak UI

Angka token di footer/recap/telemetry berubah (turun drastis untuk gambar).
**Perlu persetujuan pemilik** sebelum merge karena menyentuh metrik yang tampil.

**Rollback:** `MINICODE_VISION_TOKEN_ESTIMATE=flat` untuk memakai 1.500 saja; env nilai numerik untuk override.

---

## 5. PR-4 — Blob ref table (P1-1/3/4/6)

**Tujuan:** satu otoritas untuk siklus hidup blob; menutup race, kuota, forgery, export.

### 5.1 Skema additive

`src/session/db/schema.ts` (pola `CREATE TABLE IF NOT EXISTS` yang sudah ada):

```sql
CREATE TABLE IF NOT EXISTS blob_meta (
  hash TEXT PRIMARY KEY,
  bytes INTEGER NOT NULL,
  mime TEXT NOT NULL,
  width INTEGER NULL,
  height INTEGER NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS blob_refs (
  session_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  hash TEXT NOT NULL,
  PRIMARY KEY(session_id, thread_id, seq, hash)
);
CREATE INDEX IF NOT EXISTS idx_blob_refs_hash ON blob_refs(hash);
CREATE INDEX IF NOT EXISTS idx_blob_refs_session ON blob_refs(session_id, thread_id);
```

Tanpa foreign key (seperti OpenCode) agar delete out-of-band tidak gagal; sisa yatim dibersihkan sweep.

### 5.2 Titik sinkronisasi

| Operasi | Aksi |
|---|---|
| `saveSession` (append) | Setelah `ins.run`, parse marker dari `w[1]`; `INSERT OR IGNORE blob_meta`; `INSERT OR IGNORE blob_refs(session,thread,seq,hash)` |
| `saveSession` (rewrite ditolak) | Tidak ada perubahan (tidak menulis) |
| `shrinkThreadHistory` | Sebelum replace: `DELETE blob_refs WHERE session+thread`; setelah insert: refs untuk semua baris baru; GC setelah commit |
| `branchSession` | Copy refs untuk baris `seq < beforeSeq` dengan `session_id=dst`, `thread_id` baru; file/meta tetap |
| `deleteSession` | `DELETE blob_refs WHERE session_id=?`; setelah commit GC orphans |
| `purgeExpired` | idem untuk sesi yang hilang; GC per cwd |
| `releaseFrom` (rewind) | `DELETE blob_refs WHERE session+thread AND seq>=?`; GC |
| Thread delete/archive | Archive tidak menghapus pesan; tidak perlu. Bila ada delete thread, release refs. |

### 5.3 Muat (hydrate) dengan trust

- `loadSession`/`loadThreadHistory` membaca `SET(hash)` dari `blob_refs` untuk thread.
- `resolveStoredContent(value, cwd, allowed)`:
  - marker hanya di-resolve bila `allowed.has(hash)`;
  - jika tidak ada ref → descriptor `[image omitted after resume ...]`.
- **Legacy**: bila `blob_refs` kosong untuk sesi/thread tetapi content punya marker (DB v0.53.2), jalankan `backfillRefsForThread` sekali (parse marker → insert meta/refs) sebelum resolve. Idempoten.
- Ini juga menutup pemalsuan marker: teks tool yang menyerupai marker tidak akan dibaca tanpa ref.

### 5.4 GC berbasis ref

```sql
DELETE FROM blob_meta
WHERE hash NOT IN (SELECT hash FROM blob_refs)
  AND created_at < ?   -- grace
RETURNING hash, bytes
```
- Setelah commit DB, unlink file per hash (best-effort).
- Sweep juga menghapus file `.part` yatim lebih tua dari grace.
- Tidak perlu scan `messages.content` lagi.

### 5.5 Kuota

- Per sesi: `SUM(blob_meta.bytes)` via refs.
- Default 32 MB (`MINICODE_BLOB_MAX_BYTES_PER_SESSION`).
- Saat `writeBlob`/save: bila melebihi, jangan simpan byte baru → descriptor. Opsi eviction: hapus ref gambar tertua (seq terkecil) dan ganti marker dengan descriptor; lakukan dalam txn.
- Per request: `MINICODE_MEDIA_MAX_TOTAL_BYTES` default 8 MB (Cline) — di PR-5.

### 5.6 Export

- `minicode sessions export <id> --with-blobs [--out <dir>]`:
  - `<dir>/messages.jsonl` (marker tetap),
  - `<dir>/blobs/<hash>` untuk semua ref sesi,
  - `<dir>/manifest.json` (versi, hash, mime, bytes, width, height).
- Default tanpa flag tetap stdout JSON/JSONL (kompatibel).
- Dokumentasikan bahwa tanpa blob, gambar menjadi descriptor.

### 5.7 Migrasi/backfill

- DDL additive; DB lama tetap terbuka.
- `backfillRefsForThread` lazy saat load; juga sweep startup sekali per DB (opsional, throttled) untuk mengisi meta dimensi.
- `session-db-migration.test.ts`: tambah verifikasi tabel `blob_meta`/`blob_refs`, index, dan backfill legacy.

### 5.8 Test matrix

- save → load → byte identik; refs ada.
- save → load → save ulang: prefix dedup stabil.
- branch: refs cabang ada; hapus sumber tidak menghapus blob.
- shrink: refs yang dibuang hilang; yang tersisa dimuat.
- delete/TTL: refs hilang; blob orphan hilang; blob dipakai sesi lain bertahan.
- marker palsu di content tool → descriptor, bukan bytes.
- kuota: gambar melebihi cap → descriptor; sesi lain tidak terpengaruh.
- export `--with-blobs`: semua hash ada; restore di workspace baru berhasil.
- DB lama tanpa refs → backfill → gambar lama dimuat.

### 5.9 Risiko/rollback

- Tinggi (skema/DB) tetapi additive. Rollback: abaikan tabel; loader fallback ke marker (legacy path) bila refs kosong.
- Jangan mengubah `messages` schema.

**Estimasi:** 3–4 hari.

---

## 6. PR-5 — Budget media + cap provider (P1-5/P2-2)

**File:** `src/providers/vision.ts`, `src/providers/anthropic.ts`, `vendor/minicore/src/providers/openai-compat.ts`, `src/providers/router.ts`.

Desain:
- Capability tambah `maxTotalImageBytes` (default 8 MB) dan `maxImagesPerRequest` (20 untuk Anthropic, 1.500 untuk OpenAI).
- Request shaper (dipanggil sebelum provider):
  - hitung total byte + jumlah image part;
  - bila melebihi: ganti gambar **tertua** dengan descriptor `[image omitted: media budget]` sampai muat; jangan membuang teks;
  - bila >20 gambar untuk Anthropic: turunkan cap sisi ke 3.000; gambar yang lebih besar → descriptor.
- Model text-only: bila provider mengembalikan 400 yang menyebut image/vision, retry **sekali** dengan semua gambar diganti descriptor (fail-soft), dan catat telemetry.
- Test: 21 gambar 4000px → descriptor sesuai; total 9 MB → gambar tertua diganti; model text-only → retry tanpa gambar.

**Dampak UI:** tidak ada (hanya wire). Telemetry mendapat alasan `media-budget`.

---

## 7. PR-6 — Early microcompact policy (P2-4)

**File:** `vendor/minicore/src/core/loop.ts`, `src/app/session.ts`, docs.

- Ganti ambang absolut `MINICODE_EARLY_MICROCOMPACT` (64k) menjadi relatif:
  - `trigger = max(0.5 * window, window - reserve)`, reserve 15% atau min 16k (mengikuti OpenCode).
  - env tetap bisa override numerik; default mati.
- Jangan pangkas gambar MCP/read_image kecuali tool-nya recoverable (sudah dijaga `replayIsUnsafe`).
- Tambah test: window 128k → trigger ~64–109k, bukan 64k buta; window 32k → tidak memicu di bawah 16k.

---

## 8. PR-7 — Teks/dokumentasi (P2-1)

- `read_image` description + `docs/tools.md`/`docs-en/tools.md`: binary dipersistensi sidecar.
- `docs/environment.md`/`docs-en/environment.md`: `MINICODE_BLOB_MAX_BYTES_PER_SESSION`, `MINICODE_MEDIA_MAX_TOTAL_BYTES`, `MINICODE_VISION_TOKEN_ESTIMATE`, `MINICODE_TOOL_IMAGE_STRATEGY`, `MINICODE_BLOB_GC_GRACE_MS`.
- `docs/security.md`/`docs-en/security.md`: blob plaintext 0600 di `.minicode/`; TTL/purge ikut menghapus; export membawa blob.
- `.audit` update status.

---

## 9. Urutan eksekusi dan gate lokal

1. **PR-1** (GC + hash/rename + docs kecil): `bun x tsc --noEmit`, `bun run lint`, test `session-storage`, `persistence-rewrite`.
2. **PR-2** (OpenAI split): test wire + `tool-audit`, `p2-mcp-reliability`.
3. **PR-3** (estimator): test token/vision + `new-tools`, `compaction-limits`.
4. **PR-4** (refs): test skema/migrasi + seluruh `session-*`, `persistence-*`, `rewind`.
5. **PR-5** (media budget): test provider + Anthropic.
6. **PR-6/7**: test loop/microcompact + docs.
7. Setelah semua: `bun run gate:fast` **hanya atas aba-aba pemilik**.

---

## 10. Keputusan yang perlu pemilik

1. **PR-3 estimator**: angka token gambar di footer/recap akan turun drastis; setuju?
2. **PR-2 default**: synthetic user message untuk semua OpenAI-compatible (termasuk Ollama/OpenRouter), atau hanya `api.openai.com`? Rekomendasi: semua (pola Cline), dengan env descriptor.
3. **PR-4 kuota**: 32 MB/sesi + 8 MB/request; eviction gambar tertua atau tolak gambar baru? Rekomendasi: eviction tertua.
4. **PR-4 export**: format direktori `--with-blobs` (rekomendasi) vs inline base64.
5. **R12**: fallback non-function-calling masuk roadmap atau tetap ditunda.

---

## 11. Definisi selesai (acceptance)

- Gambar 1 MB tidak lagi dihitung ratusan ribu token; footer/estimator wajar.
- OpenAI Chat Completions tidak pernah menerima `image_url` di role `tool`; gambar tetap terlihat model lewat user message.
- `purgeExpired`, `deleteSession`, `sessions purge`, dan startup sweep tidak meninggalkan blob yatim; blob dipakai sesi lain bertahan.
- Blob korup → descriptor, bukan bytes salah; dua penulis paralel tidak kehilangan file.
- Ref table menjadi otoritas: marker palsu tidak membocorkan blob; kuota dan export bekerja.
- Anthropic >20 gambar tidak ditolak; model text-only tidak menggagalkan turn.
- Docs menyatakan binary dipersistensi dan batas media yang benar.
