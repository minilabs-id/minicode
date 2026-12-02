# Evaluasi Implementasi Remediasi MiniCode (Sesi 56136f35)

Tanggal: 2026-12-02
Cakupan: seluruh perubahan R1–R10 + R2b pada checkout `v0.53.2`, diverifikasi ulang terhadap sesi nyata `56136f35` (snapshot DB live), test suite terarah, boundary/arsitektur, dan replay offline.
Metode: `tsc`, `lint`, test terarah (20 file), test boundary/arsitektur, replay offline `sessions.db` (605 tool result), simulasi normalisasi R1 terhadap 160 panggilan `command`, uji R6 pada berkas gambar nyata di workspace, dan evaluasi pesan error nyata.

---

## 1. Ringkasan status

| Item | Status | Bukti |
|---|---|---|
| R1 normalisasi `command`→`cmd` | Selesai | 159/160 panggilan `command` lolos normalisasi + skema (1 sisa = `label` di jalur default; produksi R4 menutupnya); 2 di antaranya tetap ditolak guard |
| R2 loop guard gate failure | Selesai | integration test: 6 denial → call ke-6 diblokir sebelum permission base |
| R2b windowed gate denial | Selesai | replay: blokir pertama di tool result **107** (vs 502 pada R2 lama) |
| R3 pesan `missing cmd` | Selesai | test permission; `command` berbahaya tetap ditolak guard |
| R4 `label` bash produksi | Selesai | test schema produksi + `validateArgs` |
| R5 kuota 429 | Selesai | quota fail-fast; capacity tetap retry |
| R6 auto-resize gambar | Selesai | 3 gambar nyata yang dulu gagal kini auto-resize ≤16k; 3 lainnya memang muat |
| R7 mikrokompak awal | Ditahan | butuh benchmark/keputusan owner |
| R8 trace denial + `requestInputTokens` | Selesai | test telemetry; baris gate ditulis |
| R9 diagnostik provider | Selesai | error nyata: step limit, capacity, quota, ENOTFOUND terpetakan actionable |
| R9 recap `N denied (reason)` | Tidak diubah | kontrak recap FROZEN; alasan sudah ada di ledger/`/logs` |
| R10 binary image phase 1 | Selesai | `binary:true` byte mentah; wire openai-compat `image_url`; placeholder persistensi |
| R10 full-res durable | Defer | butuh blob store; resume hanya placeholder actionable |

---

## 2. Hasil verifikasi

### 2.1 Test & statik

- `bun x tsc --noEmit` — bersih.
- `bun run lint` — bersih (886 file).
- Batch luas (20 file): **408 pass, 3 skip, 0 fail**.
- Batch fokus (13 file): **127 pass, 3 skip, 0 fail**.
- Boundary/arsitektur: `ui-boundary`, `p2-architecture-guards`, `execution-path-inventory` — **63 pass, 0 fail**.

### 2.2 Replay sesi nyata (R2/R2b)

- 605 tool result, 170 kegagalan gate.
- R2 lama: blokir pertama di result **502** (5 denial berturut-turut di akhir turn 1).
- R2b baru: blokir pertama di result **107** — jauh sebelum loop menghabiskan ratusan langkah.
- Pesan blokir: `[LOOP_GUARD ... count=5 window=20] Tool 'bash' failed 5 times within the last 20 tool outcomes with the same gate error.`

### 2.3 Simulasi R1

- 160 panggilan `bash` dengan key `command`.
- 159 lolos `normalizeBashToolCallArgs` + `validateArgs` memakai skema default; 1 sisa adalah kombinasi `label` (produksi R4 sudah menambahkan `label`).
- Dari yang lolos, **2 tetap ditolak bash-guard** (perintah berbahaya) — alias tidak membuka bypass.

### 2.4 R6 pada gambar nyata

Berkas nyata di `D:\Kantor\DokumenLembur\_KERJA`:

| Berkas | Ukuran | Hasil |
|---|---:|---|
| `sotk_hal07.png` | 469.391 B | auto-resize 910×1287 → 256×362 WebP q40, b64 15.488 |
| `sotk_k05.png` | 168.274 B | auto-resize 513×726 → 256×362 WebP q40, b64 14.640 |
| `tile_h09_00.png` | 140.670 B | auto-resize 992×702 → 384×272 WebP q55, b64 16.096 |
| `tile_h10_00.png` | 2.802 B | muat tanpa resize (b64 3.736) |
| `v10_0.jpg` | 10.163 B | muat tanpa resize (b64 13.552) |
| `b.jpg` | 8.786 B | muat tanpa resize (b64 11.716) |

Catatan: 3 gambar besar yang dulu gagal kini tertangani. Resolusi 256 px cukup untuk layout, tetapi teks dokumen mungkin kecil; `binary:true` (R10) tersedia untuk full-res.

### 2.5 R9 pada pesan error nyata

| Error nyata | Output baru |
|---|---|
| `exceeded 200 steps` | `Tool step limit reached` + saran `/resume`/`--max-steps` |
| 429 `Model ... is at capacity` | `Model is at capacity` + ganti model/penyedia |
| 429 `Daily usage limit exceeded` | `API key balance or quota is exhausted` + detail reset |
| `getaddrinfo ENOTFOUND developer.amd.com.cn` | `Failed to reach provider` + cek endpoint/`minicode providers` |
| `ECONNREFUSED` | `Failed to reach provider` + cek endpoint/`minicode providers` |

---

## 3. Temuan saat evaluasi (dan perbaikannya)

1. **VCR 429 gagal**: regex capacity awal mencocokkan `try again later`, sehingga 429 generik berubah jadi "Model is at capacity". **Diperbaiki**: capacity hanya `at capacity|capacity|overloaded`; test VCR kembali hijau.
2. **Dedup binary setelah resume**: descriptor disimpan mentah, sedangkan string di memori di-JSON-quote → `REFUSED_HISTORY_REWRITE`. **Diperbaiki**: `safeContent(Uint8Array)`/image-part menyimpan `JSON.stringify(descriptor)`; test save→resume→append lulus.
3. **Step limit dipetakan ke unknown**: `exceeded 200 steps` tidak cocok pola `max steps`. **Diperbaiki**: regex `exceeded N steps` memakai `err.steps`.
4. **R2b new-evidence unlock tidak bisa dikonsumsi**: gate failure tidak sampai `beforeToolEffectCheck`, jadi unlock akan membuat loop lolos terus. **Diperbaiki**: jendela gate tidak membuka retry lewat new-evidence; model harus memperbaiki argumen/berhenti.

---

## 4. Risiko residual (jujur)

| Risiko | Dampak | Mitigasi saat ini | Sisa |
|---|---|---|---|
| R10 full-res tidak durable | Gambar hilang setelah resume | Descriptor actionable `call read_image again`; default `binary:false` aman | Perlu blob store untuk full-res durable |
| R10 provider kustom/responses | Binary jadi base64 teks, bukan image part | openai-compat/anthropic didukung; fallback teks | Matriks provider lain belum |
| R9 recap alasan denial | Ringkasan hanya `N denied`, tanpa `(reason)` | Alasan ada di ledger/`/logs` | Butuh amandemen kontrak UI bila diinginkan |
| R2b false-positive | Denial sah berulang bisa diblokir | Hanya gate failure, key `tool+headline`, window 20, env `MINICODE_GATE_DENIAL_WINDOW=0` | Perlu telemetry produksi |
| R6 kualitas 256 px | Teks dokumen bisa tidak terbaca | `binary:true` full-res (≤1 MB) | Pilih manual/crop |
| R1 non-sesi (MCP/daemon) | Klien mengirim `command` tetap ditolak validasi | Normalisasi hanya di provider sesi; R3 pesan jelas | Alias skema belum ditambahkan |
| R8 trace gate | Baris denial ditulis dari `step:completed`; belum ada test session-level | Unit/writer + replay | Tambah integration test bila perlu |
| `requestInputTokens` | Bisa absen bila provider tak melaporkan usage | Field opsional | Tidak fatal |
| R7 | Konteks 1M tetap boros | R1/R2b mengurangi loop; R6/R10 gambar | Benchmark + opt-in |

---

## 5. Rekomendasi berikutnya

1. **R10 blob store** (content-addressed) bila full-res harus bertahan setelah resume: tabel `blobs(session_id, hash, mime, bytes)` + rehidrasi; jangan simpan base64 di `messages` (DB membengkak/32k cap).
2. **R9 recap** hanya jika pemilik menyetujui amandemen kontrak: satu baris `N denied (reason dominan)`, tanpa mengubah geometri.
3. **R7** opt-in `MINICODE_EARLY_MICROCOMPACT` + benchmark replay; jangan ubah default sebelum bukti.
4. **R8** tambah test integrasi session yang memastikan baris `denied` muncul di `step-traces.jsonl`.
5. **R1** pertimbangkan alias skema `command` untuk MCP/daemon, atau dokumentasikan bahwa jalur non-sesi wajib `cmd`.
6. **R2b** tambah telemetry `windowedGateBlock` agar false-positive bisa dipantau.

---

## 6. Catatan operasional

- Proses `minicode` yang sedang berjalan memakai binary lama; perubahan berlaku setelah restart/`bun run dev`.
- Tidak ada commit.
- Sesi `56136f35` masih hidup saat evaluasi; angka replay adalah snapshot DB saat itu.
