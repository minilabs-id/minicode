# Riset Risiko Residu — Gambar, Blob, dan Context (MiniCode v0.53.2)

Tanggal: 2026-12-02 (sore)
Lingkup: sisa risiko setelah R1–R10b diterapkan (lihat `.audit/2026-12-02-rencana-eksekusi-rekomendasi.md`).
Status: **riset + rekomendasi**, belum ada perubahan kode pada langkah ini.

Sumber primer yang dibaca langsung (2026-12-02):

- OpenAI, *Images and vision*: https://developers.openai.com/api/docs/guides/images-vision
- OpenAI, *Create chat completion*: https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create
- OpenAI OpenAPI spec: https://raw.githubusercontent.com/openai/openai-openapi/master/openapi.yaml
- Anthropic, *Vision*: https://platform.claude.com/docs/en/build-with-claude/vision
- MCP schema 2025-06-18: https://modelcontextprotocol.io/specification/2025-06-18/schema
- Ollama API: https://raw.githubusercontent.com/ollama/ollama/main/docs/api.md

---

## 1. Ringkasan eksekutif

Tiga temuan berprioritas tinggi:

1. **Estimasi token gambar terlalu besar 50–400×** karena memakai ukuran base64,
   bukan jumlah patch vision. Ini mendistorsi budget, kompaksi, dan footer.
2. **OpenAI Chat Completions tidak menerima gambar di pesan `tool`.** Adapter
   `openai-compat` saat ini mengirim `image_url` di role `tool` → 400.
3. **Blob tidak dibersihkan saat sesi kedaluwarsa (TTL) maupun `sessions purge`.**
   Screenshot tetap tersimpan di `.minicode/blobs` melewati TTL.

Sisanya menengah/rendah: kuota blob, integritas hash, race GC lintas proses,
pemalsuan marker, batas >20 gambar Anthropic, export yang tidak membawa blob,
dan dokumentasi `binary:true` yang sudah tidak akurat.

---

## 2. Register risiko

### P0-1 — Estimasi token gambar memakai ukuran base64, bukan patch

**Bukti kode:** `vendor/minicore/src/core/tokens.ts:57-58`

```ts
export function estimateImageTokens(byteLength: number): number {
  return Math.ceil(Math.ceil((byteLength * 4) / 3) / DEFAULT_CHARS_PER_TOKEN);
}
```

**Bukti eksternal:**
- OpenAI menagih gambar per **patch 32×32** (`ceil(w/32)*ceil(h/32)`), dengan
  batas 30.000 patch per gambar. Contoh dokumen: 1024×1024 `detail:high`
  ≈ 1.024 patch → ~1.229 token (multiplier 1.2).
- Anthropic menagih per **patch 28×28** (`ceil(w/28)*ceil(h/28)`). 1000×1000
  = 1.296 visual token; 1024×1024 ≈ 1.368.

**Dampak:**
- Gambar 1 MB dihitung `ceil(1.398.102/4)` ≈ **349.526 token**; gambar
  1024×1024 nyata hanya ~1.200 token. Selisih ~270–400×.
- `read_image` dengan `binary:true` atau screenshot MCP dapat memicu
  kompaksi/`budget_exceeded` padahal konteks masih lapang.
- Angka `tokens ~N` di hasil tool dan telemetri menyesatkan.

**Rekomendasi:**
- Ganti estimator menjadi berbasis dimensi: baca width/height dari header
  PNG/JPEG/WebP/GIF, lalu `patches = ceil(w/p)*ceil(h/p)` dengan `p=32`
  (OpenAI) atau `28` (Anthropic). Fallback bila dimensi tak terbaca:
  `min(base64Tokens, ceil(pixels/750))` atau batas tetap per gambar.
- Simpan `width/height` pada `ContentPart` gambar agar estimator tidak perlu
  parse ulang setiap request.
- Pertahankan ukuran byte hanya untuk pagar transport/disk, bukan token.

**Efek UI:** angka token footer/recap berubah → **perlu persetujuan pemilik**
karena menyentuh metrik yang tampil.

---

### P0-2 — Gambar di pesan `tool` ditolak OpenAI Chat Completions

**Bukti kode:** `vendor/minicore/src/providers/openai-compat.ts:378+`
(role `tool` mengirim `content: [{type:"image_url", ...}]`).

**Bukti eksternal (OpenAI API reference):**
`ChatCompletionToolMessageParam.content` = `string | array of
ChatCompletionContentPartText`; dokumentasi menyatakan *“For tool messages,
only type `text` is supported.”* Berbeda dengan `user` yang menerima
`image_url`.

**Dampak:** pada OpenAI Chat Completions, `read_image({binary:true})` dan
screenshot MCP akan menghasilkan HTTP 400 pada request berikutnya.

**Catatan penting:** jalur **Responses API sudah benar.** OpenAPI spec
`FunctionCallOutputItemParam.output` menerima `string` **atau array**
`input_text` / `input_image` / `input_file`. Jadi jangan ubah adapter
`responses.ts`.

**Rekomendasi (pilih satu, perlu keputusan pemilik):**
- **A. Turunkan ke teks + user message:** untuk adapter openai-compat,
  kirim hasil tool sebagai teks (descriptor/ringkasan), lalu sisipkan
  `user` message berisi gambar + label “Image from tool X”. Ini pola yang
  dipakai banyak agen untuk OpenAI chat.
- **B. Descriptor saja:** kirim `[image N bytes; call read_image again]`
  di role tool; model dapat meminta ulang bila perlu. Paling aman, tetapi
  model tak melihat gambar pada turn itu.
- **C. Router sadar kemampuan:** hanya kirim image-part bila provider
  mendukung (Anthropic/Responses); openai-compat chat → B.

**Test yang perlu ditambah:** request yang dibangun `openai-compat` untuk
tool result image tidak boleh memuat `image_url` di role `tool`.

---

### P0-3 — Blob tidak dibersihkan saat TTL/purge

**Bukti kode:**
- `purgeExpired()` (`src/session/persistence.ts:999-1082`) menghapus baris
  `sessions`/`messages`/tabel turunan, **tanpa** memanggil `gcSessionBlobs`.
- Hanya `deleteSession()` (`src/session/persistence.ts:3546-3567`) yang
  memanggil GC.
- `cli/commands/sessions.ts:88+` memakai `purgeExpired` untuk
  `minicode sessions purge`.

**Dampak:** screenshot/gambar tetap ada di `.minicode/blobs/<sha256>` setelah
sesi dihapus karena TTL atau purge manual. Ini bertentangan dengan
`MINICODE_SESSION_TTL_DAYS` dan ekspektasi privasi.

**Rekomendasi:**
- Setelah purge, kumpulkan hash yang masih direferensikan dari DB yang sama
  dan jalankan `gcOrphanBlobs` per `cwd` sesi yang dihapus.
- Tambah sweep saat startup (best-effort, non-blocking) untuk menutup kasus
  crash/exit sebelum GC.
- Beri **grace period** (mis. file lebih baru dari 1 jam tidak dihapus) agar
  tidak membunuh blob yang sedang ditulis proses lain (lihat P1-3).

**Catatan:** `purgeExpired` juga belum mem-prune shadow-git refs; itu gap lama,
bukan dari R10b, tapi kini menambah satu kelas residu.

---

### P1-1 — Tidak ada kuota blob per sesi/total

**Bukti:** implementasi hanya membatasi **per file** 1 MB
(`src/session/blobs.ts:15`, `MCP_IMAGE_MAX_BYTES`). Rencana awal menyebut cap
sesi ~32 MB, tetapi belum diterapkan.

**Dampak:** sesi panjang dengan banyak screenshot dapat menumbuhkan disk tanpa
batas; `.minicode/` ikut tersalin bila workspace di-backup.

**Rekomendasi:** kuota per sesi (env `MINICODE_BLOB_MAX_BYTES_PER_SESSION`,
default 32–64 MB) dan total workspace; saat terlampaui, gambar lama diganti
descriptor. Butuh tabel ref agar hitungan murah, atau scan marker sekali per
save.

---

### P1-2 — Integritas blob tidak diverifikasi; race tulis Windows

**Bukti kode:** `src/session/blobs.ts:78-105`
- `writeBlob` melakukan `existsSync` lalu `rename(tmp, path)`. Dua proses yang
  menulis hash sama bisa membuat `rename` gagal (`EEXIST`/`EPERM` di Windows).
  Pemanggil `.catch(() => null)` menelan error, padahal marker tetap ditulis
  ke DB → resume melihat blob hilang.
- `readBlobSync` hanya mengecek keberadaan file, **tidak** menghitung ulang
  sha256. File korup/terpotong dikirim diam-diam ke provider.

**Rekomendasi:**
- `readBlobSync`: hitung sha256, bandingkan dengan nama file; mismatch →
  `null` (descriptor actionable).
- `writeBlob`: bila file sudah ada, verifikasi hash; bila rename gagal karena
  target sudah ada, anggap sukses setelah verifikasi.
- Tulis via `writeFile` + `fsync` sebelum rename bila ingin durability kuat.

---

### P1-3 — Race GC lintas proses

**Bukti:** `gcSessionBlobs` (`persistence.ts:1149+`) mengumpulkan hash dari DB
lalu menghapus file yang tidak direferensikan. `saveSession` menulis blob
**sebelum** transaksi DB commit.

**Dampak:** proses A menulis blob → proses B menghapus sesi & GC → blob A
dihapus sebelum marker A commit → resume A kehilangan gambar.

**Rekomendasi:** grace period berbasis mtime (jangan hapus file < 1 jam),
dan/atau tabel `blob_refs` untuk referensi eksplisit (kembali ke desain awal
R10 jika kuota/GC makin kompleks).

---

### P1-4 — Marker `$minicodeImage` dipercaya saat load

**Bukti kode:** `resolveStoredContent` (`persistence.ts:1109-1127`) mem-parse
content apa pun; jika berbentuk `{"$minicodeImage":{hash,...}}`, ia membaca
file blob dengan hash tersebut.

**Dampak:** teks tool/model yang kebetulan/berniat berbentuk marker dapat
membuat load membaca blob lain di workspace yang sama. Hash sulit ditebak,
tetapi bukan mustahil (hash terlihat di `.minicode/blobs`). Ini kebocoran
lintas-sesi dalam satu workspace, bukan lintas mesin.

**Rekomendasi:** resolusi marker hanya untuk `role:"tool"` dengan `name` di
allowlist (`read_image`, tool MCP bertitik), atau pindah ke tabel ref di DB
agar content tidak lagi menjadi sumber kebenaran.

---

### P1-5 — Batas banyak-gambar Anthropic (>20 gambar)

**Bukti eksternal:** Anthropic menerapkan batas dimensi lebih ketat
(**3000 px**) bila satu request memuat >20 gambar (termasuk gambar dari turn
sebelumnya dan di dalam `tool_result`). Gambar computer-use/browser-use yang
melebihi batas **ditolak**, bukan di-downscale.

**Dampak:** guard kita hanya per gambar (8000 px), jadi sesi dengan banyak
screenshot bisa ditolak walau tiap gambar lolos guard.

**Rekomendasi:** hitung jumlah image part per request; bila >20, turunkan
cap sisi ke 3000 (atau pangkas gambar lama saat kompilasi request).

---

### P1-6 — Export/backup tidak membawa blob

**Bukti kode:** `minicode sessions export` hanya menulis `sess.messages`
(`cli/commands/sessions.ts:71-87`); marker hash diekspor tanpa file sidecar.

**Dampak:** hasil export tidak dapat memulihkan gambar di mesin lain.

**Rekomendasi:** opsi `--with-blobs` (tar/zip berisi `.minicode/blobs` yang
direferensikan) atau inline base64 untuk export kecil; dokumentasikan bahwa
tanpa blob gambar menjadi descriptor.

---

### P2-1 — Dokumentasi/description `binary:true` sudah tidak akurat

**Bukti:** `src/tools/read_image.ts:149-160` masih menulis *“not persisted
across resume; call again to reload”*, padahal R10b kini memulihkan byte dari
sidecar. `docs/tools.md` dan `docs-en/tools.md` juga masih menyebut tidak
dipersistensi.

**Dampak:** model/user salah paham; model memanggil ulang tanpa perlu.

**Rekomendasi:** perbarui teks menjadi “dipersistensi sebagai sidecar; bila
file hilang/korup, descriptor meminta panggil ulang”.

---

### P2-2 — Heuristik capability tidak bisa mendeteksi model text-only

**Bukti:** `src/providers/vision.ts` default `image: true`. Model text-only
yang tidak cocok pola mana pun tetap dianggap vision.

**Dampak:** `read_image({binary:true})` mengirim gambar ke model text-only →
400; turn gagal.

**Rekomendasi:** fallback retry sekali tanpa gambar saat provider menolak
image (deteksi error 400 yang menyebut image), atau daftar opt-out via config.
Jangan andalkan daftar model (cepat basi).

---

### P2-3 — `MINICODE_LOOP_GUARD_OFF` terlalu luas

**Bukti:** `src/policy/no-progress.ts:297-298` membaca env global; opt-out
berlaku untuk seluruh proses.

**Dampak:** loop sungguhan bisa lolos bila operator menyalakan env untuk satu
polling sah.

**Rekomendasi:** scope per tool/pola, atau time-box (mis. hanya 10 menit
setelah diaktifkan), atau catat event telemetri saat opt-out aktif.

---

### P2-4 — Early microcompact lossy dan tanpa default per model

**Bukti:** `vendor/minicore/src/core/loop.ts` — penghapusan isi hasil tool
lama; `MINICODE_EARLY_MICROCOMPACT` default mati.

**Dampak:** bila diaktifkan, model kehilangan output tool lama (termasuk
gambar) yang mungkin masih dibutuhkan; ambang 64k bisa terlalu agresif untuk
jendela 128k.

**Rekomendasi:** tetap opt-in; gunakan hanya tool yang recoverable
(`replayIsUnsafe` sudah ada); pertimbangkan ambang relatif (mis. 50% jendela)
dan benchmark per model.

---

### P2-5 — Gambar MCP tidak di-fence dan disimpan tanpa enkripsi

**Bukti:** `extractMcpContent` mempertahankan `ImageContent`; teks di-fence,
gambar tidak. Blob disimpan plaintext 0600.

**Dampak:** screenshot dapat memuat prompt injection (teks di dalam gambar)
atau rahasia; at-rest tidak terenkripsi. Ini batas kepercayaan yang wajar
untuk MCP, tetapi perlu disadari.

**Rekomendasi:** dokumentasikan; sediakan opsi tidak mempersistensi gambar MCP
(`MINICODE_MCP_IMAGE_PERSIST=0`) dan/atau enkripsi at-rest bila diperlukan.

---

## 3. Yang sudah tervalidasi (bukan bug)

- **OpenAI 30.000 patch/gambar** — benar; guard `maxImagePatches=30000`
  sesuai. `maxImageSide=8000` lebih konservatif dari OpenAI (hingga 65.535 px
  untuk `detail:original`), tetapi aman lintas provider.
- **Responses API `function_call_output` menerima gambar** — benar; adapter
  `responses.ts` sudah memakai `input_image` untuk `Uint8Array` dan content
  parts.
- **Anthropic 8000×8000 px** dan 10 MB (first-party) / 5 MB (Bedrock) —
  guard 1 MB kita konservatif; tidak berbahaya.
- **MCP `ImageContent`** = `{type:"image", data: base64, mimeType}` — bentuk
  yang kita baca benar.
- **Ollama**: API native memakai `images: [base64 mentah]`; endpoint
  OpenAI-compat memakai `image_url` data URL. Karena MiniCode memakai
  openai-compat, metadata `imageEncoding:"base64"` belum dipakai — bukan bug,
  hanya belum ada konsumen.

---

## 4. Urutan perbaikan yang disarankan

| Urutan | Item | Risiko | Perlu keputusan pemilik? |
|---|---|---|---|
| 1 | P0-3 GC saat TTL/purge + startup sweep | Privasi/disk | Tidak (perilaku housekeeping) |
| 2 | P1-2 verifikasi sha256 + race rename | Kehilangan gambar | Tidak |
| 3 | P0-2 strategi image untuk OpenAI chat | Turn gagal 400 | **Ya** (bentuk transcript) |
| 4 | P0-1 estimator token gambar | Budget/UI | **Ya** (angka footer/recap) |
| 5 | P1-3 grace period GC | Race lintas proses | Tidak |
| 6 | P1-1 kuota blob | Disk | **Ya** (kebijakan retensi) |
| 7 | P1-4 marker trust | Kebocoran workspace | **Ya** (skema/ref) |
| 8 | P1-5 batas >20 gambar | Request ditolak | Tidak |
| 9 | P1-6 export blob | Portabilitas | **Ya** (format export) |
| 10 | P2-1 docs binary | Kebingungan | Tidak |

---

## 5. Test yang perlu ditambah bila item di atas dikerjakan

- Estimator: 1024×1024 PNG ≈ 1.0–1.4k token (bukan puluhan ribu).
- OpenAI chat: tool result image tidak menghasilkan `image_url` di role `tool`.
- TTL purge: setelah `purgeExpired`, blob yang hanya dipakai sesi terhapus
  hilang; blob sesi lain bertahan.
- Blob korup: ubah 1 byte → load memberi descriptor, bukan bytes salah.
- Race tulis: dua `writeBlob` hash sama paralel → satu file valid.
- GC grace: blob baru (<1 jam) tidak dihapus walau belum direferensikan.
- Export: `--with-blobs` memuat semua hash yang direferensikan.
