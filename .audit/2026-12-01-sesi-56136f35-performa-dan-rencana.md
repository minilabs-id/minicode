# Review Performa Sesi MiniCode `56136f35` + Rencana Remediasi

Tanggal: 2026-12-01
**Snapshot data: 2026-12-01T07:49Z (14:49 WIB).** Sesi ini **masih hidup** (proses `minicode` PID 24908 aktif; run terakhir masih `RUNNING`), jadi angka akan terus bertambah. Semua angka di dokumen ini adalah potret pada snapshot tersebut.

> **Status implementasi (2026-12-01/02):** **R1–R6, R8, R9, R10 (phase 1), R2b sudah diterapkan** di checkout ini + test regresi. **R7** tetap ditahan (opt-in/benchmark), **R9 recap** tidak diubah (alasan denial sudah ada di ledger/`/logs`; hindari kontrak recap), **R10 full durable binary** masih defer (butuh blob store; saat ini binary opt-in + placeholder actionable). **R11** one-off. Proses `minicode` yang sudah berjalan memakai binary lama; perubahan berlaku setelah restart/rebuild.
Cakupan: sesi `56136f35` di workspace `D:\Kantor\DokumenLembur` (SQLite `sessions.db`, `step-traces.jsonl`, jurnal mutasi), binary global `minicode 0.53.2`, dan verifikasi kode sumber checkout `v0.53.2`.
Metodologi: query read-only ke DB sesi, agregasi step-trace, pembacaan kode jalur eksekusi/permission/loop-guard/compaction/provider. Tidak ada perubahan kode atau gate yang dijalankan.

---

## 0. Ringkasan eksekutif

Sesi ini **belum menyelesaikan tugas** dan sampai snapshot sudah menghabiskan **±129,6 juta token input** (9 catatan usage) dalam **7 jam 41 menit** (aktif ±3 jam 57 menit; sesi masih berjalan). Penyebab utamanya bukan lambatnya mesin MiniCode, melainkan kombinasi:

1. **Model mengirim argumen `bash` dengan nama `command`, bukan `cmd`** — 160 panggilan. Karena permission dicek **sebelum** validasi argumen, 159 di antaranya ditolak dengan pesan menyesatkan `bash-guard: empty command` (1 sisanya ditolak WorkMode DISCUSS). Model mengulang pola yang sama di hampir setiap turn, termasuk turn 11–12.
2. **Loop guard tidak melihat denial.** `NoProgressDetector` hanya mendengar `execution:completed`, sedangkan kernel **tidak** mengemit event itu untuk panggilan yang gagal di gate (permission/validasi). Akibatnya 162 denial `bash-guard` tidak pernah memicu `REPEATED_ACTION_ERROR`.
3. **Klasifikasi 429 kuota tidak lengkap.** Pesan `Daily usage limit exceeded ... resets at ...` tidak cocok dengan `isPermanentQuotaMessage`, dan pengecekan kuota di sesi hanya berlaku untuk `category === "unknown"`. Turn diulang ±8 menit untuk error yang permanen.
4. **Konteks tidak pernah dipadatkan.** Model berjendela 1M → ambang kompaksi efektif ±650k token; prompt berjalan naik ke ±342k token/step. Tidak ada event `context.compacted` sepanjang sesi.
5. **`read_image` gagal 9/15** karena batas base64 16.184 char; model hanya mengulang gambar yang terlalu besar.

Yang **bukan** bug: run dengan status `RUNNING` padahal turn `COMPLETED` — itu memang kontrak P4-E09 (run sukses tetap `RUNNING` sampai turn berikutnya/close).

---

## 1. Fakta terukur

### 1.1 Lingkungan

| Item | Nilai |
|---|---|
| Binary global | `minicode 0.53.2` (sama dengan `package.json` checkout) |
| Sesi | `56136f35` (masih berjalan) |
| Workspace | `D:\Kantor\DokumenLembur` |
| Rentang | 2026-11-30 23:56:00Z → 2026-12-01 07:37:29Z (7j 41m), masih berlanjut |
| Pesan / event / run | 1.171 / 1.689 / 12 |
| Run | 3 COMPLETED, 8 FAILED, 1 RUNNING |
| Turn tercatat (usage) | 9 (turn 0–8) |
| Work mode | `EXECUTE` |

Catatan: `config.json` global diubah pukul 12:55 lokal dan `state.json` pukul 12:56, **saat sesi masih berjalan**. Sesi sempat memakai endpoint `developer.amd.com.cn` (DeepSeek-V4.1-Flash, jendela 1.048.576), lalu `tiprouter.my.id`, lalu `ciprouter.com`. Sebagian error DNS adalah konsekuensi endpoint/config yang berubah, bukan bug MiniCode.

### 1.2 Run & durasi

| Run | Status | Durasi | Catatan |
|---|---|---|---|
| run_4b2d5693 | COMPLETED | 21m 39s | prompt "kritik dong" |
| run_54e855fd | FAILED | 30m 52s | `exceeded 200 steps` |
| run_c6f5bf2e | FAILED | 13m 40s | `ECONNREFUSED` |
| run_fd23d153 | FAILED | 24m 59s | `ENOTFOUND developer.amd.com.cn` |
| run_974fb22c | FAILED | 34m 00s | 429 kapasitas → fail |
| run_38818bac | FAILED | 1m 05s | 429 kuota harian |
| run_2de518ba | FAILED | 8m 25s | 429 kuota harian |
| run_b4c98c04 | FAILED | 3m 08s | `ENOTFOUND tiprouter.my.id` |
| run_b742640f | FAILED | 35s | `ENOTFOUND tiprouter.my.id` |
| run_fefc8998 | COMPLETED | 74m 37s | turn 9 "lanjut" |
| run_fe868208 | COMPLETED | 23m 41s | prompt "perbaiki penulisan title pegawai" |
| run_2efe1b42 | RUNNING | — | prompt "buatkan list pekerjaan + riset" |

Catatan: status `RUNNING` pada run yang turn-nya sudah selesai adalah kontrak P4-E09 (`src/session/rewind.ts:464-467`), bukan bug.

Sesi berlanjut setelah snapshot awal: user menambah prompt "perbaiki penulisan title pegawai" (run 11) dan "buatkan list pekerjaan + riset" (run 12/sedang berjalan). **Pola `command` tetap muncul** di kedua run (9 dan 8 denial `empty command`), jadi ini bukan insiden satu turn — model yang sama terus memakai key yang salah dan guard yang sama terus menolaknya.

### 1.3 Token & biaya (tabel `turns`)

| Turn | Input | Output | Cache read | Biaya |
|---|---:|---:|---:|---:|
| 0 | 1.710.354 | 10.205 | 1.643.264 | $0,144 |
| 1 | 30.667.195 | 31.883 | 30.449.152 | $2,225 |
| 2 | 12.199.994 | 6.137 | 11.945.728 | $0,912 |
| 3 | 19.834.706 | 9.312 | 19.537.152 | $1,458 |
| 4 | 25.651.664 | 10.867 | 25.324.800 | $1,873 |
| 5 | 318.339 | 217 | 0 | $0,086 |
| 6 | 17.107.154 | 39.412 | 16.442.112 | n/a |
| 7 | 7.155.948 | 14.105 | 6.802.176 | n/a |
| 8 | 14.955.792 | 21.144 | 14.558.976 | n/a |

Total: **129.601.146 input**, **143.282 output**, biaya tercatat **$6,70**; turn 6–8 tidak berharga di DB → estimasi total **±$9,5** (asumsi ±$0,073/juta token seperti turn berharga).

### 1.4 Langkah & tool

- 553 langkah model; 433 tool dimulai, **165 ditolak**, 49 gagal (di samping 384 selesai).
- Denial: **162 `bash-guard`** (159 `empty command`, 2 inline interpreter, 1 wildcard reader), 2 allowlist (`chcp`, `rem`), 1 ditolak user (`web_search`).
- Tool yang dieksekusi: `bash` 112 (109 ok, maks 14,9 dtk — skrip Python docx/xlsx), `write_file` 121, `read_file` 84, `apply_patch` 53, `read_image` 15 (**9 gagal**), `grep` 24, `edit` 10, `glob` 8, `web_fetch` 5, `web_search` 1.
- 3 kegagalan `invalid arguments: unknown property: label` (lihat T3).
- 5 kegagalan `duplicate idempotency key` (guard bekerja).
- `step-traces.jsonl`: 0 baris `"denied":true` dari 165 denial (lihat T2).

### 1.5 Provider

- 56 `diagnostic.raised`, mayoritas `PROVIDER_ERROR`.
- 8 `turn.failed`: 7 provider/jaringan, 1 batas langkah.
- Pola: `ECONNREFUSED`, `ENOTFOUND developer.amd.com.cn` (2×), `ENOTFOUND tiprouter.my.id` (2×), `ECONNRESET`, 429 kapasitas, 429 kuota harian (2×).
- Tidak ada kompaksi: 0 event `context.compacted`. Ringkasan mekanis terakhir dibuat di akhir run (`history_summaries`, `covered_seq=1050`).
- Prompt per step naik: turn 1 ±153k, turn 4 ±309k, turn 9 ±342k.

### 1.6 Korelasi langsung `command` → denial

| Ordinal (ledger) | Panggilan `bash` `cmd=` | Panggilan `bash` `command=` | Total denial turn itu |
|---|---:|---:|---:|
| 1 | 0 | 1 | 1 (WorkMode DISCUSS, bukan empty) |
| 2 | 72 | 27 | 31 |
| 3 | 14 | 13 | 13 |
| 4 | 19 | 24 | 25 |
| 5 | 13 | 38 | 38 |
| 10 | 2 | 40 | 40 |
| 11 | 0 | 9 | 9 |
| 12 | 0 | 8 | 8 |

Total 160 panggilan `command` ↔ 159 denial `empty command` (satu panggilan di turn 0 diblokir WorkMode DISCUSS). Di luar turn 0, **korelasinya 100%**: setiap `command` = `empty command`.

---

## 2. Analisis akar masalah

### T1 — `command` vs `cmd`: permission sebelum validasi (P0, memblokir tugas)

**Rantai kausal**

1. Skema bash mewajibkan `cmd`, `additionalProperties: false` (`src/tools/bash.ts:355-375`).
2. Model mengirim `{"command": "..."}` (160×). Bukti: kolom `toolCalls` di tabel `messages`.
3. Kernel menjalankan **permission lebih dulu**, baru `validateArgs` (`vendor/minicore/src/core/executor.ts:62-89`).
4. Handler permission membaca `args.cmd` saja (`src/policy/permission.ts:1034, 1245, 1285, 1347, 1469`), mendapat `""`.
5. `bashDenyReason("")` → `"empty command"` (`src/policy/permission.ts:1140-1141`).
6. Model menerima `permission denied: bash-guard: empty command`, mengulang dengan key yang sama.
7. Ironi: lapisan **lain** sudah menerima alias `command` — preview approval (`permission.ts:794`), label (`src/presentation/label.ts:70`), adapter (`src/presentation/adapter.ts:188`). Hanya jalur **keputusan** dan **eksekusi** yang strict.

**Dampak:** turn 1 (200 langkah, 30,7 jt token), turn 4 (83 langkah, 25,7 jt), turn 9 (50 langkah, 17,1 jt), ditambah loop yang sama di turn 11–12 (9 dan 8 denial). Total ±73,5 jt token pada turn awal yang didominasi loop ini; pola berulang di turn berikutnya.

### T2 — Loop guard buta terhadap gate failure (P0)

- `NoProgressDetector.recordOutcome` dipanggil hanya dari `execution:completed` (`src/app/session.ts:1498-1523`).
- Kernel **tidak mengemit** `execution:*` untuk call yang ditolak permission atau gagal validasi (`executor.ts:74-89`).
- `beforeToolEffectCheck` (yang bisa memblokir) juga hanya berjalan **setelah** permission allow (`src/app/session.ts:845-847`).
- Konsekuensi: 162 denial `bash-guard` tidak menaikkan `headlineErrorStreak`; detektor tidak pernah memblokir.
- Gap yang sama membuat `step-traces.jsonl` tidak mencatat denial: **0 baris `"denied":true` dari 165 denial**. Padahal `StepTrace` sudah punya field `denied`/`denyReason` (`src/telemetry/trace.ts:56-79`) dan `cli/setup.ts:2666-2694` hanya mendengar `execution:completed`.
- `src/presentation/adapter.ts:1022-1044` **sudah** merekonstruksi denial dari `step:completed`; dua subsistem lain belum.

**Dampak:** pengaman yang ada tidak menembak pada mode kegagalan paling mahal (retry loop).

### T3 — `label` dijanjikan prompt, ditolak skema bash produksi (P1)

- System prompt menyuruh model memberi `label` pada `bash` (`src/policy/context.ts:327`).
- `withActivityLabel` menyuntik `label` ke `allTools` (`src/tools/index.ts:97-119`).
- Namun sesi produksi **mengganti** instance bash dengan `createBashJobTools(sid)` (`src/app/tool-layer.ts:144-152`), yang dibuat `makeBashTool` tanpa wrapper label (`src/tools/bash.ts:839-851`).
- Akibat: 3 panggilan `bash` dengan `label` → `invalid arguments: unknown property: label`.

**Dampak:** kecil (3 call), tetapi kontrak prompt vs skema tidak konsisten dan membingungkan model.

### T4 — 429 kuota permanen diperlakukan sebagai rate-limit (P1)

- `isPermanentQuotaMessage` (`src/policy/recovery-budget.ts:224-232`) tidak mengenali `Daily usage limit exceeded`.
- `evaluateCappedRecovery` hanya fail-fast bila `category === "unknown"` (`src/app/session.ts:241-247`); 429 selalu `rate_limit` (`vendor/minicore/src/providers/openai-compat.ts:587-588`).
- Hasil: 4 percobaan dalam ±8 menit untuk error yang jelas permanen (reset 16:00 UTC).
- 429 kapasitas sementara tetap di-retry (wajar), tetapi pesan `retry in 6 seconds` di body tidak dipakai bila header `Retry-After` absen.

### T5 — `read_image` menolak, bukan mengecilkan (P1)

- Batas base64 = 16.184 char (`src/tools/read_image.ts:6-10,73`), sinkron dengan truncate kernel 4096 token.
- 9/15 gambar gagal (`~625k`, `~224k`, `~160k` char). Pesan sudah menyarankan kompresi, tetapi model tidak punya alat resize.
- Bun 1.4.x menyediakan `Bun.Image` (`.resize()`, `.jpeg()`, `.png()`, `.toBuffer()`), sehingga auto-downscale memungkinkan **tanpa dependensi baru**; harus feature-detect karena `engines.bun` masih `>=1.1.13`.

### T6 — Konteks 1M tidak pernah dipadatkan (P2, butuh keputusan pemilik)

- `createAggressiveBudgetPolicy` menetapkan `mediumAt = min(limit*0.65, compactTrigger)` (`src/app/session.ts:94-121`).
- Untuk jendela 1.048.576: `compactTrigger ≈ 1.015.576`, `mediumAt ≈ 681.574`.
- Prompt puncak ±342k → masih "low"; mikrokompak dan kompaksi penuh tidak pernah jalan.
- Biaya input didominasi cache-read; menurunkan plafon efektif akan menghemat biaya **dan** latensi, tetapi berpotensi mengurangi kualitas pada tugas yang benar-benar butuh konteks panjang. Ini perubahan perilaku → keputusan pemilik.

### T7 — Run `RUNNING` bukan bug

- Komentar eksplisit: "Run sukses sengaja TETAP `RUNNING` sampai turn berikutnya atau close (kontrak P4-E09)" (`src/session/rewind.ts:464-467`).
- Jadi status `RUNNING` pada run yang turn-nya sudah `COMPLETED` **bukan** inkonsistensi; tidak ada perbaikan yang diperlukan.

### 2.1 Verifikasi tambahan (riset lanjutan)

- **`step:completed` membawa args.** `Step` berisi `toolCalls` + `results` (`vendor/minicore/src/core/loop.ts:410-417`), jadi host bisa memetakan `toolCallId → args` untuk memberi fingerprint penuh ke `NoProgressDetector` dan menulis `summarizeArgs` di trace — tidak perlu mengorbankan presisi.
- **`execution:*` memang tidak ada untuk gate failure.** `runCall` mengembalikan `errorResult` tanpa emit event untuk deny/validasi (`executor.ts:74-89`); `step:completed` adalah satu-satunya sumber hasil gate. Adapter presentasi sudah memanfaatkannya (`adapter.ts:1022-1044`); detektor dan trace belum.
- **`withEvidence` tidak merusak skema.** Wrapper menyalin `...inner` (`src/tools/evidence.ts:24-38`), jadi `label` yang disuntikkan sebelum evidence tetap terlihat di schema dan stripper `label` tetap berjalan.
- **`Bun.Image` terbukti bisa dipakai di Bun 1.4.3.** `metadata()` async; `resize(width, height?)` posisional; output `jpeg()/webp()/png()` lalu `await .toBuffer()`. Contoh terukur: 1×1 → 1024px WebP q55 = 1,2–1,4 KB; 512px = 398–484 B (gambar solid; screenshot nyata lebih besar, jadi iterasi turun ke 320/256 px).
- **Microcompact punya syarat hemat.** `keepRecent=5`, `minSavingTokens=20.000`, `minToolShare=40% dari budgetTokens` (`src/policy/microcompact.ts`). Jadi menurunkan `budgetTokens` untuk pemicu awal memang membuatnya lebih agresif, tetapi tetap tidak memangkas jika hemat <20k.
- **Jalur gambar `Uint8Array` saat ini tidak terpakai lewat router.** `router.fixRequest` mengubah `Uint8Array` tool content menjadi base64 string untuk semua provider non-anthropic (`src/providers/router.ts:30-42`), sehingga cabang `image_url` di `openai-compat` (`vendor/.../openai-compat.ts:383-388`) tidak pernah tercapai lewat router. Ini alasan tambahan untuk **tidak** mengubah `read_image` menjadi `Uint8Array` pada rilis cepat; auto-resize adalah jalur aman.
- **Sumber metrik per-request sudah ada.** `usage.currentRequestTokens()`/`lastProviderTokens()` (`src/policy/usage.ts:591-601`) bisa dipakai untuk menambah `requestInputTokens` di `StepTrace`, bukan hanya `totalTokens` kumulatif.

---

## 3. Evaluasi opsi perbaikan

### T1 (argumen bash)

| Opsi | Kelebihan | Kekurangan | Rekomendasi |
|---|---|---|---|
| A. Normalisasi di batas provider (`dynamicProvider.stream`): `command` → `cmd` sebelum kernel | Satu titik; permission/validasi/eksekusi/trace/label semuanya melihat args kanonik; **skema tetap strict**; histori berikutnya berisi `cmd` sehingga model belajar | Shim kompatibilitas tersembunyi; tidak menolong caller non-provider (MCP/daemon) | **Pilih A** |
| B. Terima alias `command` di skema + permission + execute | Juga menolong caller non-provider | Skema longgar; tiga titik harus konsisten; wire contract berubah | Fallback bila A tidak disetujui |
| C. Validasi sebelum permission | Pesan `missing required property: cmd` akurat | Tidak menyelesaikan model yang keras kepala; mengubah urutan gate (risiko) | Pelengkap, bukan utama |
| D. Hanya perbaiki pesan denial | Perubahan minimal | Model tetap gagal; task tetap macet | Tidak cukup |

**Keputusan ideal:** A + D (normalisasi ingress + pesan actionable), dengan T2 sebagai jaring pengaman. B hanya jika pemilik ingin mendukung klien non-sesi yang mengirim `command`.

### T2 (loop guard)

| Opsi | Kelebihan | Kekurangan |
|---|---|---|
| A. Umpan `step:completed` → detektor + pra-cek di `permission.check` | Tanpa ubah kernel; menangkap denial **dan** invalid-args; pakai detektor yang sudah teruji | Dua titik sentuh di `session.ts` |
| B. Ubah kernel agar mengemit `execution:completed` untuk gate failure | Satu sumber kebenaran; adapter/trace/detector seragam | Perubahan kontrak kernel + risiko UI ganda |
| C. Abaikan; andalkan alias | Paling sedikit kode | Model lain bisa mengulang pola serupa |

**Pilih A** untuk rilis cepat; B dipertimbangkan sebagai pembersihan arsitektur berikutnya.

### T6 (konteks)

| Opsi | Kelebihan | Kekurangan |
|---|---|---|
| A. Mikrokompak lebih awal (mis. 120–150k) tanpa mengubah kompaksi penuh | Memangkas output tool lama; kualitas percakapan utama terjaga | Perlu ambang baru + uji |
| B. Plafon kompaksi keras (mis. 200k) untuk semua jendela besar | Penghematan paling besar | Perubahan perilaku paling besar; risiko kehilangan konteks |
| C. Biarkan | Nol risiko | Biaya/latensi tetap tinggi pada model 1M |

**Pilih A dulu**, ukur; B hanya jika benchmark menunjukkan kualitas tetap.

---

## 4. Rencana remediasi

Label **P0–P3 di dokumen ini = prioritas remediasi**, bukan Big Phase roadmap (`P1`–`P14`) milik pemilik.

Prinsip: diff kecil, fail-closed dipertahankan, pakai subsistem yang ada, perubahan UI/perilaku minta persetujuan pemilik, gate penuh hanya atas aba-aba.

### Peta perubahan per file

| File | R | Perubahan |
|---|---|---|
| `src/app/tool-call-normalize.ts` (baru) | R1 | helper pure `command`→`cmd` |
| `src/app/session.ts` (`dynamicProvider.stream`) | R1 | panggil helper sebelum `yield` |
| `src/app/session.ts` (`step:completed`, `withEffectBarrier.check`, `describeDenial`) | R2 | feed denial + pra-cek `isBlocked` |
| `src/policy/no-progress.ts` | R2/R2b | `isBlocked` pure + windowed gate-denial |
| `src/policy/permission.ts` (`bashDenyReason`) | R3 | pesan `missing cmd` + key yang dikirim |
| `src/tools/index.ts` | R4 | ekspor `withActivityLabel` |
| `src/app/tool-layer.ts` | R4 | bungkus `owned.bash` |
| `src/policy/recovery-budget.ts` | R5 | regex kuota |
| `src/app/session.ts` (`evaluateCappedRecovery`) | R5 | fail-fast kuota sebelum kategori |
| `src/tools/read_image.ts` | R6/R10 | auto-downscale + `binary:true` |
| `vendor/minicore/src/core/loop.ts` | R7 | pemicu mikrokompak awal |
| `cli/setup.ts` + `src/telemetry/trace.ts` | R8 | trace denial + `requestInputTokens` |
| `src/ui/render/errors.ts`/i18n | R9 | kuota vs kapasitas + endpoint fix |
| `src/providers/router.ts` | R10 | pertahankan `Uint8Array` untuk openai-compat |
| `src/session/persistence.ts` | R10 | placeholder image actionable (bukan index map) |
| `src/presentation/adapter.ts` | R10 | `firstLine` binary → `[image N bytes]` |
| `scripts/audit-session-replay.ts` (baru) | R11 | replay offline (defer) |


### P0 — hentikan pendarahan (wajib, diff kecil)

**R1. Normalisasi `command` → `cmd` di batas provider**
- Buat helper murni `normalizeBashToolCallArgs(args)` di `src/app/tool-call-normalize.ts` (nama bebas; yang penting pure + diekspor untuk uji): bila `args` objek, buang `command` dan isi `cmd` dari `cmd` (bila string non-kosong) atau `command` (bila string non-kosong).
- `src/app/session.ts` pada `dynamicProvider.stream` (sekitar baris 1294), sebelum `yield`: bila `event.type === "tool_call"` dan `event.name === "bash"`, ganti `event.args` dengan hasil helper (buat event baru; jangan mutasi event asli).
- Ini menormalkan **sebelum** permission/validasi, sehingga skema bash tetap strict (`cmd` required) dan semua lapisan hilir (permission, execute, trace, label) melihat `cmd`.
- **Bundle dengan R4:** model sering mengirim `label` bersama `command`; tanpa R4 panggilan yang sama akan gagal `unknown property: label`. R4 (satu baris di tool-layer) ikut PR P0.
- Defense-in-depth (opsional, bila pemilik ingin MCP/daemon juga menerima alias): `src/policy/permission.ts` memakai `bashCommandOf(args)` (`cmd` else `command`) + skema menerima `command`. **Tidak wajib** untuk jalur sesi setelah normalizer.
- **Uji:** skema tetap `required:["cmd"]`; event `{name:"bash", args:{command:"git status"}}` menjadi `{args:{cmd:"git status"}}`; `{command:"rm -rf /"}` tetap ditolak bash-guard; `{cmd:"echo", label:"x"}` tetap kena aturan label.

**R2. Loop guard melihat gate failure**
- `src/app/session.ts`: pada listener `step:completed` (sudah ada untuk trace), petakan `step.toolCalls` berdasarkan `id`, lalu untuk setiap `results` dengan `isError` dan `classifyToolResult(...)==="denied"` **atau** content berawalan `invalid arguments:`, panggil `detector.recordOutcome({ id, name, args: call?.args, content, isError: true })`.
  - `step:completed` membawa `toolCalls` + `results` (`vendor/minicore/src/core/loop.ts:410-417`), jadi fingerprint exact dan headline sama-sama bisa dihitung.
  - Hindari double-count dengan `execution:completed`: simpan `Set<string>` id yang sudah dicatat (batasi ±512, reset per turn).
  - Lewati event `forwardedChild` (sama seperti listener `execution:completed`) agar tool anak tidak mengotori streak induk.
- Di awal `withEffectBarrier.check` (sebelum `permissions.check`), panggil metode **pure baru** `detector.isBlocked(call)` yang hanya membaca `activeBlock`/`activeHeadlineBlock` **tanpa** mengonsumsi `justifiedRetries`; bila terblokir, simpan alasannya dan kembalikan `"deny"` (bukan throw) agar muncul sebagai `tool.denied` dengan pesan `[LOOP_GUARD ...]`.
  - Jangan memakai `evaluateBeforeCall` di pra-cek: fungsi itu punya efek samping `justifiedRetries`/`newEvidenceAfterBlock`, dan memanggilnya dua kali (pra-cek + `beforeToolEffectCheck`) akan memblokir retry yang seharusnya diizinkan.
- Filter agar hasil loop-guard sendiri tidak dihitung ulang (`content.includes("[LOOP_GUARD kind=")`).
- **Uji:** 5 hasil denial headline sama berturut-turut → panggilan ke-6 diblokir; 5 error berbeda headline → tidak diblokir; retry terjustifikasi tetap hanya terpakai sekali.
- **Batas:** R2 menangani pola **beruntun**. Replay sesi `56136f35` menunjukkan pola “deny → sukses → deny” tidak tertangkap sampai 5 denial beruntun di akhir turn; R1 tetap perbaikan utama. Opsi R2b (windowed denial-rate) ada di §10.

**R3. Pesan denial actionable**
- `bashDenyReason` menerima `args`; bila `cmd` kosong:
  - ada `args.command` → `missing required argument 'cmd' (received 'command'); send {"cmd":"..."}`
  - tidak ada → `missing required argument 'cmd'; bash needs {"cmd":"<command>"}`
- Tetap dinormalisasi menjadi `bash-guard` oleh `denyReasonOf`.
- Ini juga membantu kasus typo lain (`cmnd`, dsb.).

### P1 — kurangi pemborosan & perbaiki kontrak (disarankan)

**R4. `label` pada bash produksi (dibundel ke PR P0)**
- Ekspor `withActivityLabel` dari `src/tools/index.ts`; bungkus `owned.bash` di `src/app/tool-layer.ts:144-152` (bash_output/bash_kill no-op).
- **Uji:** `setupToolLayer(..., jobOwnerSid)` → schema bash punya `label`; `validateArgs` menerima `{cmd, label}`; `execute` tidak menerima `label`.

**R5. Klasifikasi kuota 429**
- Perluas `isPermanentQuotaMessage`: `daily usage limit exceeded`, `usage limit exceeded`, `at most \d+ .* per day`, `额度上限`, `用量上限`.
- Di `evaluateCappedRecovery`, panggil pengecekan ini **sebelum** cabang kategori (berlaku untuk `rate_limit` juga), bukan hanya `category === "unknown"`.
- **Uji:** pesan kuota harian → `throw` pada attempt 1; pesan "model at capacity; retry in 6 seconds" → tetap retry.
- Opsional: parse `retry in (\d+) seconds` dari body 429 bila header `Retry-After` absen.

**R6. Auto-downscale `read_image`**
- Jika base64 > batas dan `typeof Bun.Image === "function"`: `new Bun.Image(buf)`, `resize` bertahap (mis. lebar 1024 → 768 → 512), encode JPEG/PNG sampai ≤ batas; sertakan catatan "auto-resized WxH → WxH".
- Fallback: pesan sekarang + saran dimensi target (mis. "≤ 1024 px").
- **Uji:** gambar sintetis besar → hasil ≤ batas; tanpa `Bun.Image` → perilaku lama.

### P2 — observabilitas & ekonomi konteks (butuh persetujuan pemilik)

**R7. Mikrokompak lebih awal**
- Tambah ambang mikrokompak terpisah (mis. `min(compactTrigger, 120_000)` atau `25% window`) di loop host/kernel; jalankan `microcompact` saat tercapai, biarkan kompaksi penuh di ambang lama.
- **Uji:** jendela 1M + 300k token → mikrokompak jalan; 650k → kompaksi penuh jalan.
- Benchmark token sebelum/sesudah pada tugas sintetis panjang; jangan turunkan kualitas tanpa bukti.

**R8. Trace denial lengkap**
- `cli/setup.ts` `step:completed`: petakan `step.toolCalls` berdasarkan id; untuk hasil gate (denied/invalid-args) yang belum tercatat di `execution:*`, tulis baris `kind:"tool"` dengan `summarizeArgs(call.args)`, `denied`/`denyReason`; untuk invalid-args gunakan `denyReason:"invalid-arguments"` (atau field baru `gateReason`).
- Tambah `requestInputTokens` (dari `usage.lastProviderTokens()` / `currentRequestTokens()`) ke `StepTrace` agar audit biaya tidak menebak dari `totalTokens` kumulatif.
- Jaga ukuran `Set` id yang sudah ditrace (batasi ±512) agar sesi berhari-hari tidak bocor memori.

**R9. UX diagnostik (perlu persetujuan; menyentuh tampilan)**
- Ringkasan akhir turn menampilkan `N denial (reason)` dan peringatan bila streak ≥3.
- Pesan provider dibedakan: DNS/offline, kuota habis (dengan waktu reset), kapasitas model (saran ganti model/provider).
- Untuk `ENOTFOUND`/`ECONNREFUSED` berulang pada host yang sama, tawarkan `minicode providers` / ganti endpoint setelah 2 kegagalan identik — jangan diam sampai 6 percobaan.
- Non-goal: mengubah geometri/composer/ratchet/warna.

**R10. Arsitektur gambar `Uint8Array` (P3, jangan dicampur P0/P1)**
- Saat ini `read_image` mengembalikan data-URL string; router mengubah `Uint8Array` menjadi base64 string untuk provider non-anthropic (`src/providers/router.ts:30-42`), sehingga cabang `image_url` openai-compat (`vendor/.../openai-compat.ts:383-388`) tidak tercapai lewat router.
- Usulan jangka panjang: `read_image` mengembalikan `Uint8Array` + mime, router membiarkan `Uint8Array` untuk `kind: "openai-compat"` (seperti anthropic), dan adapter membentuk image part. Ini menghapus batas 16k teks, tetapi menuntut penanganan persistensi/`estimateImageTokens`/UI.
- Uji: perluas `test/router-image.test.ts` ke openai-compat; `test/tokens-image.test.ts`.

**R11. Replay harness audit (P2)**
- Skrip `scripts/audit-session-replay.ts` yang membaca `messages`/`toolCalls` sesi tertentu dan mengumpan `createNoProgressDetector` secara offline; laporkan kapan guard akan menembak. Berguna untuk memvalidasi R2 terhadap sesi `56136f35` tanpa API key.

### Non-goal / jangan diubah

- Status run `RUNNING` (kontrak P4-E09).
- Batas base64 `read_image` (desain truncate kernel) — perbaiki dengan resize, bukan menaikkan cap.
- Menurunkan `maxSteps` default atau ambang coverage.
- Mengubah urutan permission→validate secara global (cukup normalisasi ingress + pesan).
- Mengganti `cmd` menjadi `command` di seluruh skema (cukup normalisasi).

---

## 5. Uji & kriteria penerimaan

| ID | Uji | Kriteria |
|---|---|---|
| R1 | `test/tool-call-normalize.test.ts` (baru) + `test/bash-guard-*.test.ts` | helper mengubah `command`→`cmd`, membuang `command`; event non-bash tidak berubah; `rm -rf /` via `command` tetap ditolak |
| R2 | `test/p15-phase3-verifying-budget-noprogress.test.ts` (tambah kasus) | 5 denial headline sama → panggilan ke-6 `[LOOP_GUARD]`; loop 100+ denial tidak terulang |
| R3 | unit `bashDenyReason` | pesan menyebut `cmd` dan key yang dikirim |
| R4 | unit `setupToolLayer` | schema bash produksi punya `label`; tidak ada `unknown property: label` |
| R5 | `test/harness-v30-regressions.test.ts`, `test/long-running-autonomy.test.ts` | kuota harian fail-fast; kapasitas sementara tetap retry |
| R6 | `test/tokens-image.test.ts`/baru | gambar besar → auto-resize; fallback aman |
| R7 | `test/microcompact.test.ts`, `test/compaction*.test.ts` | ambang mikrokompak/kompaksi sesuai; tidak ada regresi kualitas |
| R8 | `test/harness-p1.test.ts` | baris denial muncul di `step-traces.jsonl`; `requestInputTokens` terisi |
| R10 | `test/router-image.test.ts` | openai-compat membangun `image_url` dari `Uint8Array` (bila dipilih) |
| R11 | `scripts/audit-session-replay.ts` (baru) | replay sesi `56136f35` melaporkan guard menembak ≤5 denial |

**Metrik keberhasilan (diukur ulang pada sesi serupa):**
- 0 denial `empty command` untuk panggilan `bash` ber-`command`.
- Tidak ada turn yang menghabiskan >5 langkah untuk denial headline yang sama.
- Turn dengan 429 kuota berhenti ≤2 percobaan / <30 detik.
- `read_image` sukses untuk screenshot ≤2 MB.
- (Jika R7 disetujui) prompt per step ≤ ambang; total input turun signifikan tanpa penurunan hasil tugas.

**Verifikasi lokal:** `bun x tsc --noEmit` + test terarah di atas. `gate:fast` hanya saat pemilik memberi aba-aba.

---

## 6. Rollout

1. **P0 (R1–R3 + R4)** dalam satu PR kecil; test regresi + security test.
2. **P1 (R5–R6)** PR terpisah; R5 dan R6 independen.
3. **P2 (R7–R9, R11)** setelah benchmark dan persetujuan pemilik (terutama R7/R9 yang mengubah perilaku/tampilan).
4. **P3 (R10)** terpisah, jangan dicampur rilis stabil.
5. Dokumentasi: perbarui `docs/tools.md` (perilaku normalisasi `command`), `docs/TERMINAL_CONTRACT.md` hanya jika R9 menyentuh tampilan.

---

## 7. Risiko & rollback

| Risiko | Peluang | Dampak | Mitigasi | Rollback |
|---|---|---|---|---|
| Normalizer menyembunyikan salah ketik model lain | Sedang | Rendah | Hanya `bash` + hanya key `command`; log/trace tetap mencatat args kanonik | Hapus normalizer (1 blok) |
| Loop guard memblokir retry sah | Rendah | Sedang | `isBlocked` pure; uji retry terjustifikasi; ambang 5 headline | Kembalikan pra-cek |
| Denial ganda dihitung dua kali | Sedang | Sedang | Filter `denied`/`invalid arguments`, `Set` id, reset per turn | Matikan feed `step:completed` |
| `label` wrapper menghapus label sebelum executor | Rendah | Rendah | Wrapper hanya strip setelah validasi; uji schema + execute | Kembalikan rebind |
| Kuota classifier false positive | Rendah | Sedang | Regex sempit; uji "at capacity" tetap retry | Kembalikan regex |
| `Bun.Image` tidak ada/format aneh | Sedang | Rendah | Feature-detect; fallback pesan lama; uji skip | Nonaktifkan resize |
| Mikrokompak awal menurunkan kualitas | Sedang | Tinggi | Opt-in env dulu; benchmark; owner approval | Matikan env/default |
| Trace denial menambah I/O | Rendah | Rendah | Fire-and-forget + rotasi yang sudah ada | Matikan hook trace |

## 8. Definition of done

- [x] R1: provider ingress menormalkan `command` → `cmd`; skema tetap strict; security test lolos.
- [x] R2: 5 denial headline sama → `[LOOP_GUARD]`; integration test: call ke-6 diblokir sebelum permission base.
- [x] R3: pesan denial menyebut `cmd` + key yang dikirim.
- [x] R4: schema bash produksi punya `label`; 0 `unknown property: label`.
- [x] R5: kuota harian fail-fast ≤2 percobaan; kapasitas sementara tetap retry.
- [x] R6: gambar besar auto-resize atau pesan actionable; tidak ada base64 terpotong.
- [x] R8: `step-traces.jsonl` mencatat denial + `requestInputTokens`.
- [x] R9: 429 kuota vs kapasitas + DNS endpoint actionable (recap tidak diubah).
- [x] R10 phase 1: `binary:true` → byte mentah, router openai-compat image_url, persistensi placeholder actionable (full blob store deferred).
- [x] R2b: windowed gate-denial (20 outcome/5 denial) + env disable.
- [ ] `tsc` + test terarah hijau; tidak ada penurunan coverage.
- [ ] Dokumen diperbarui bila perilaku berubah (R1/R7/R9).

---

## 9. Pertanyaan terbuka untuk pemilik

1. **R7:** apakah mikrokompak lebih awal perlu dijadikan opt-in env sekarang, atau tunggu benchmark setelah rilis R1–R8?
2. **R9:** ringkasan denial/peringatan streak cukup di `/logs`, atau boleh muncul di transkrip? (UI = butuh sign-off.)
3. **R10:** arsitektur gambar `Uint8Array` masuk roadmap, atau cukup auto-resize R6 untuk sekarang?
4. **R2b:** apakah perlu windowed denial-rate untuk pola “deny → sukses → deny” (R2 saja tidak menangkapnya)?
5. **R1:** cukup normalisasi di batas provider (rekomendasi), atau tambah alias skema juga untuk klien MCP/daemon yang mengirim `command`?

---

## 10. Keputusan untuk plan yang semula ditahan (R6–R11)

### R6 — auto-resize `read_image` → **DIPUTUSKAN: implement (default on, opt-out)**

**Riset**
- Batas 16.184 char = batas truncate kernel (`toolResultMaxTokens 4096 × 4`), bukan angka sembarang. Menaikkannya membuat base64 terpotong korup.
- `Bun.Image` tersedia di Bun 1.4.3: `metadata()`, `resize(w,h)`, `jpeg/webp({quality})`, `await toBuffer()`.
- Uji sintetis 1200×900 noisy: 256px JPEG q70 = 11.191 char (muat); 320px q55 = 14.212 char (muat); 512px q40 = 40.336 char (tidak muat). Screenshot nyata lebih mudah dikompresi.
- Test lama (`new-tools`, `tool-audit-fixes`) memakai buffer nol **bukan gambar valid**; jalur resize gagal → tetap ditolak. Kontrak “tolak buffer korup” tidak berubah.

**Keputusan**
- Auto-resize default **on** untuk gambar valid; `MINICODE_IMAGE_AUTORESIZE=0` untuk opt-out.
- Urutan: JPEG dulu (kompatibilitas), lalu WebP; lebar 1024→192; kualitas 70/55/40; berhenti di kandidat pertama yang ≤ batas.
- Jika tidak ada kandidat / gambar korup / `Bun.Image` absen → pesan lama (fail-closed).
- Output menyertakan `auto-resized WxH -> WxH (format q)`.

**Risiko & mitigasi**
| Risiko | Mitigasi |
|---|---|
| Teks screenshot jadi tidak terbaca di resolusi kecil | Catat dimensi; model bisa minta crop/zoom; prioritas JPEG 1024/768 sebelum turun |
| Provider menolak WebP | JPEG dicoba lebih dulu; WebP hanya fallback |
| Bun lama tanpa `Bun.Image` | Feature-detect; fallback pesan lama |
| Resize memakan CPU untuk gambar besar | Hanya saat > batas; maks 2 MB input; 3 kualitas × 7 lebar |

**Status:** diterapkan + test `read_image: gambar valid besar di-auto-resize...` (skip jika `Bun.Image` absen) dan test lama tetap hijau.

### R7 — mikrokompak lebih awal → **DIPUTUSKAN: tahan (opt-in setelah benchmark)**

**Riset**
- `applyMicrocompact`: `keepRecent=5`, `minSavingTokens=20.000`, `minToolShare=40% × budget`.
- Loop kernel memicu mikrokompak/kompaksi saat `shouldCompact(pressure)`; kebijakan agresif = `min(65% window, compactTrigger)`.
- Jendela 1M → ambang ±681k; sesi mencapai ±342k/request, jadi tidak pernah terpicu.
- Simulasi offline pada 1.171 pesan sesi `56136f35` (`applyMicrocompact`, budget 96k–200k): **180 tool result dipangkas, ±134.480 token dihemat** (estimasi 156.909 → 22.429). Potensi besar, tetapi lossy: observasi lama hilang dan model harus re-read.

**Keputusan**
- **Jangan ubah default** sekarang. R1 sudah menghapus sumber pemborosan terbesar (159 denial); R7 adalah optimasi biaya, bukan perbaikan correctness.
- Bila ingin, implementasikan **opt-in** `MINICODE_EARLY_MICROCOMPACT` (atau `MINICODE_MICROCOMPACT_AT`) dengan ambang 96–157k, lalu benchmark pada replay sesi panjang.
- Jangan memancarkan notice transkrip untuk mikrokompak awal (cukup trace/metric) agar UI tidak berisik; atau reason khusus `microcompact-early`.

**Risiko**
| Risiko | Mitigasi |
|---|---|
| Model kehilangan observasi lama (kualitas turun) | Opt-in; ambang tinggi; sentinel menyuruh re-read; benchmark hasil tugas |
| Notice kompaksi membanjiri transkrip | Default off; event khusus/telemetry-only |
| Perubahan kernel memperluas blast radius | Hanya pemicu, bukan mengubah strategi kompaksi penuh; test `microcompact`/`compaction` |
| Benchmark tidak representatif | Pakai replay sesi 56136f35 + tugas docx nyata |

### R8 — trace denial + `requestInputTokens` → **DIPUTUSKAN: implement**

**Riset**
- `step:completed` membawa `toolCalls` + `results`; `StepTrace` sudah punya `denied`/`denyReason` tetapi tidak pernah terisi (0 baris dari 165 denial).
- `usage.lastProviderTokens()` memberi input token request terakhir; `totalTokens` hanya kumulatif.

**Keputusan:** implement (sudah). Baris gate ditulis dari `step:completed`, id yang sudah ditrace dilacak (≤2048), args diringkas, `requestInputTokens` ditambahkan ke baris step/tool.

**Risiko:** baris ganda (set id), volume I/O (rotasi yang sudah ada), PII (args di-scrub), kompatibilitas baris lama (field opsional). **Status:** diterapkan; test telemetry/harness hijau.

### R9 — UX diagnostik → **DIEKSEKUSI (provider); recap sengaja ditahan**

**Riset:** `formatProviderError` sudah memetakan kategori, tetapi `rate_limit` menyamakan kuota permanen dan kapasitas sementara; DNS hanya pesan network umum. Ringkasan turn sudah menampilkan `N denied` (`ts.turnDenied`), sedangkan alasan per-tool sudah ada di ledger dan `/logs`.

**Keputusan/eksekusi:**
- `rate_limit`: kuota/daily/credit → `err.balance` (ganti provider/isi ulang); `at capacity`/`overloaded` → `err.modelCapacity` (ganti model/penyedia).
- `network`: ENOTFOUND/ECONNREFUSED → `err.networkEndpointFix` (cek endpoint/`minicode providers`).
- Recap `N denied (reason)` **tidak** diubah: kontrak recap FROZEN, line budget sempit, dan alasan sudah terlihat per baris tool/log. Bila tetap diinginkan, PR terpisah + amandemen kontrak.

**Risiko:** teks UI/i18n — sudah dites (`errors-usage`, VCR). Tidak menyentuh geometri/composer/recap.

### R10 — arsitektur gambar → **PHASE 1 DIEKSEKUSI; durable blob defer**

**Riset kunci:** `persistence.ts` tidak bisa menyimpan `Uint8Array` utuh (kolom TEXT, `MAX_STORED_STRING_CHARS` 32k), dan `router.fixRequest` dulu mengubah `Uint8Array` menjadi base64 string untuk semua non-anthropic sehingga cabang `image_url` openai-compat tidak tercapai.

**Keputusan/eksekusi phase 1:**
- `read_image({binary:true})` mengembalikan `Uint8Array` (magic check, maks 1 MB) untuk provider vision; default tetap data URL + auto-resize R6.
- `router.needsBinaryFix` tidak lagi mengubah `Uint8Array` untuk `kind:"openai-compat"`; adapter membentuk `image_url`.
- `presentation/adapter.ts` + `telemetry/trace.ts` menampilkan `[image N bytes]`, bukan daftar byte.
- Persistensi: `safeContent`/`scrubStoredValue` menyimpan deskriptor actionable `[image omitted after resume: mime, N bytes; call read_image again]`; tidak ada index-map/ledakan memori. Full-res **tidak** dipulihkan setelah resume (batas yang sadar); model dapat memanggil ulang.
- Test: binary raw bytes, penolakan non-image, wire openai-compat `image_url`, placeholder persistensi, estimator `tokens-image`.

**Deferred:** blob store/content-addressed untuk memulihkan full-res setelah resume, UI image rendering, dan matriks provider. **Risiko:** image turn-local; resume hanya placeholder. Mitigasi: deskriptor actionable + `binary:false` default aman.

### R11 — replay harness & R2b → **R2b DIEKSEKUSI; script replay defer**

**Riset:** replay offline sesi `56136f35` (605 tool result) menunjukkan R2 lama baru menembak di result **502** karena denial diselingi tool sukses. R1 adalah perbaikan utama; R2b menutup pola interleaved.

**Keputusan/eksekusi R2b:**
- `NoProgressDetector` menyimpan jendela 20 outcome untuk kegagalan **gate** (permission/invalid-args) dengan `tool+headline` sama; ≥5 → blokir `[LOOP_GUARD ... window=20]`.
- Sukses pada tool yang sama membersihkan jendela tool itu; sukses tool lain **tidak** (itu pola yang ingin ditangkap). New-evidence **tidak** membuka blokir jendela (gate failure tak pernah sampai `beforeToolEffectCheck`, jadi unlock tak akan dikonsumsi).
- Escape hatch: `MINICODE_GATE_DENIAL_WINDOW=0`.
- Test: deny→sukses→deny tetap memblokir; headline berbeda tidak; sukses bash membersihkan.

**Risiko:** false-positive pada probing sah (mis. allowlist). Mitigasi: hanya gate failure, kunci `tool+headline`, jendela 20, env disable. Script replay tetap one-off (tidak dikomit).

---

## Lampiran — cara reproduksi

```ts
// ringkas: sesi terakhir, run, denial, dan korelasi command
const db = new Database(".minicode/sessions.db", { readonly: true })
db.query(`select id, updated_at from sessions order by updated_at desc limit 1`).get()
db.query(`select type, count(*) c from presentation_events where session_id=? group by type`).all(sid)
db.query(`select payload from presentation_events where session_id=? and type='tool.denied'`).all(sid)
// parse toolCalls di messages, hitung args.cmd vs args.command
```

Step-trace:
```powershell
Select-String -Path .minicode\step-traces.jsonl -Pattern '"sessionId":"56136f35"'
```

Bukti kunci (snapshot 2026-12-01T07:49Z):
- 160 panggilan `command` vs 120 `cmd`.
- 165 denial; 159 `empty command` + 2 inline interpreter + 1 wildcard + 2 allowlist + 1 user-declined.
- 0 baris `"denied":true` di `step-traces.jsonl` (986 baris).
- 0 event `context.compacted`; `history_summaries.covered_seq=1050` dibuat di akhir run.
- 9/15 `read_image` gagal karena base64 > 16.184 char.
- Total 129.601.146 token input; 553 langkah; 12 run (8 failed, 3 completed, 1 running).
