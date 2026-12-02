# Rencana Eksekusi Rekomendasi Berikutnya (MiniCode v0.53.2)

Tanggal: 2026-12-02
Dasar: `.audit/2026-12-02-evaluasi-implementasi.md` (R1–R10 + R2b sudah diterapkan; risiko residual §4).
Status dokumen: **rencana**, belum ada perubahan kode pada langkah ini.
Label prioritas di bawah = urutan eksekusi, bukan Big Phase roadmap.

> **Status eksekusi (2026-12-02, sore):** R8, R9, R1/R1b, R2/R2b/R2c, R3, R4, R5, R6,
> R7 (opt-in + `bench:microcompact`), dan R10 fase 1+2 (sidecar `.minicode/blobs/<sha256>`,
> marker `$minicodeImage`, GC saat delete, capability `src/providers/vision.ts`,
> MCP `ImageContent`) **sudah diterapkan dan diuji lokal**. Penyimpangan dari rencana:
> byte tidak memakai tabel `blob_meta`/`blob_refs`; marker JSON + GC scan cukup dan
> tidak mengubah skema `messages`. Sisa: review pemilik (`MINICODE_VISION_*`,
> `MINICODE_EARLY_MICROCOMPACT`, `MINICODE_LOOP_GUARD_OFF`) dan keputusan roadmap R12.

---

## 0. Ringkasan keputusan

| # | Rekomendasi | Keputusan | Alasan |
|---|---|---|---|
| 1 | R8 integration test | **Kerjakan pertama** | Test-only, menutup gap observability tanpa risiko runtime |
| 2 | R9 recap `N denied (reason)` | **Kerjakan** | Nilai UX jelas; cukup satu suffix, tanpa geometri |
| 3 | R1 alias skema `command` untuk MCP/daemon | **Kerjakan** | Menutup jalur non-sesi; sudah ada normalizer sesi |
| 4 | R7 early microcompact opt-in | **Kerjakan sebagai opt-in + benchmark** | Potensi hemat ±134k token, tetapi lossy; jangan default |
| 5 | R10 blob store durable | **Kerjakan terakhir, desain bertahap** | Perubahan skema DB terbesar; butuh branch/delete/shrink/GC |

Urutan PR: **R8 → R9 → R1 → R7 → R10**. R10 jangan dicampur rilis kecil.

---

## 0.1 Riset eksternal (You.com, 2026-12-02) dan implikasinya

| Sumber | Temuan | Implikasi |
|---|---|---|
| OpenAI Images/Vision | Batas **30.000 patch 32 px**; gambar melebihi batas **ditolak**, bukan di-resize otomatis. `patches = ceil(w/32)*ceil(h/32)`. | R10 binary harus punya guard dimensi/patch, bukan hanya batas byte. |
| Anthropic Vision | Maks **8000×8000 px**; batas file/base64 5–10 MB (tergantung platform/Bedrock). | Cap 1 MB + sisi 8000 aman; guard dimensi tetap perlu. |
| SQLite limits / praktik BLOB | Maks BLOB default ~1 GB, tetapi praktik umum: >~50 KB sebaiknya di luar DB. | R10 sebaiknya simpan byte di **sidecar file** content-addressed; DB hanya metadata + refs. |
| Content-addressed storage / GC | GC berbasis ref; orphan harus disapu, deletion sinkron bisa race. | `blob_refs` + sweep; hapus blob hanya saat tidak ada ref. |

**Sudah diterapkan sebagai mitigasi awal:** `read_image` binary kini mengekspor `visionPatchCount()`/`exceedsVisionLimits()` dan menolak gambar >8000 px atau >30.000 patch dengan pesan actionable (test `new-tools`). Ini mencegah provider menolak gambar 4536×8064 (35.784 patch).

---

## 0.2 Revisi dari riset agent provider-agnostic (OpenCode/Cline/Continue/OpenHands/Aider)

Riset lengkap: `.audit/2026-12-02-riset-agent-provider-agnostic.md`.

Implikasi langsung ke rencana ini:

1. **R1 diperluas menjadi R1b:** bukan hanya alias `command`, tetapi lapisan **scoped argument coercion** (alias table, decode JSON-string/nested array-objek, validasi/decode **sebelum permission**), seperti `coerce_tool_args` Cline + kontrak runtime OpenCode. Alias skema tetap fallback non-sesi.
2. **R2b ditambah R2c:** setelah blokir jendela aktif, beri **notice sintetis** satu kali dan/atau abort turn setelah N blok; sediakan opt-out untuk polling sah. Tetap berbasis `tool+args`/`tool+headline` ternormalisasi, bukan semantic similarity.
3. **R10 ditambah capability + encoding matrix:** metadata model `toolUse/image/imageEncoding/maxImageBytes/maxImageSide/maxImagePatches`; adapter `data-url` vs `base64` mentah (kasus Ollama Cline); MCP `ImageContent`; jika model tidak punya capability image → descriptor, jangan kirim binary.
4. **R7** tetap; benchmark memakai tokenizer/capability per model.
5. **R12 (baru, roadmap):** fallback text/JSON untuk model **non-function-calling** (pola OpenHands/LiteLLM); jangan dicampur rilis kecil.

---

## 1. R8 — integration test trace denial

### Riset
- `cli/setup.ts:2695-2756` menulis `kind:"step"` dan `kind:"tool"` gate rows dari `step:completed`; `StepTrace` sudah punya `denied`/`denyReason` (`src/telemetry/trace.ts:56-79`).
- Saat ini hanya `writeStepTrace` (writer) dan `isBlocked`/detector yang diuji; **belum ada test** yang membuktikan listener `cli/setup.ts` menulis baris denial.
- `createCliSession` berat (TUI/DB/mount), jadi test langsung mahal/flaky (Windows).

### Rencana
1. Ekstrak fungsi murni `buildGateToolTraceRows(step, tracedIds): StepTrace[]` ke `src/telemetry/trace.ts`:
   - input `step` (`toolCalls`, `results`), `tracedIds: Set<string>`, `now`, `requestInputTokens?`.
   - output baris `kind:"tool"` untuk `permission denied`/`invalid arguments` yang belum ditrace; `args` = `summarizeArgs(call.args)`; `denyReason` = `denyReasonOf` atau `"invalid-arguments"`.
2. `cli/setup.ts` memakai helper itu di listener `step:completed` (menggantikan blok inline).
3. Test baru `test/trace-gate-rows.test.ts`:
   - step dengan 2 denied + 1 invalid + 1 ok + 1 sudah ditrace → hanya 3 baris, id dedup, `denied:true`, `denyReason:"bash-guard"`, `args` ter-scrub.
   - `requestInputTokens` ikut bila diberikan.
4. (Opsional) test integrasi ringan dengan fake `step` bus, bukan full CLI.

### Acceptance
- Helper test lulus; `cli/setup.ts` tetap menulis baris yang sama.
- Tidak ada perubahan runtime/UI.

### Risiko/rollback
Rendah. Rollback = kembalikan blok inline; helper tanpa efek.

**Estimasi:** 0,5 hari.

---

## 2. R9 — recap alasan denial

### Riset
- TUI sudah menampilkan `N denied` (`ts.turnDenied`, `src/ui/tui/transcript.ts:3382`) tetapi tanpa alasan.
- `TurnSummary` (`src/presentation/events.ts:99`) dan `UiTurnSummary` (`src/ui/contract.ts:81`) hanya punya `toolsDenied`.
- `Activity.denyReason` sudah dinormalisasi (`bash-guard`, `allowlist`, `jail`, `sensitive`, dll.) oleh `denyReasonOf`.
- `deriveTurnSummary` (`src/presentation/reducer.ts:320`) menghitung status; adapter fallback (`src/presentation/adapter.ts:901`) punya `counts.denied`.
- Turn summary line **tidak** dispesifikasikan di klausa recap tool `2 command · 118 read` pada `docs/TERMINAL_CONTRACT.md`; perubahan bisa tanpa amandemen kontrak, tetapi tetap UI → test + sign-off.

### Rencana
1. `TurnSummary`/`UiTurnSummary`: tambah `denialReasons?: Record<string, number>` (opsional, backward-compatible).
2. `reducer.ts` `deriveTurnSummary`: saat `activity.status === "denied"`, tambah `denyReason` yang sudah dinormalisasi ke map; fallback `"other"`. Hanya isi field bila `toolsDenied > 0`.
3. `adapter.ts` fallback `turnSummary`: tambah `counts.denialReasons` dan increment di dua jalur deny (`adapter.ts:1035`, `1255`) memakai `denyReasonOf`.
4. `transcript.ts` `turnSummary`: untuk counter `ts.turnDenied`, pilih **satu alasan dominan** (count tertinggi; tie → alfabetis) dan pakai key baru `ts.turnDeniedReason: "{n} denied ({reason})"`; fallback `ts.turnDenied`.
5. i18n `en`/`id`; sanitasi label (allowlist label normalized, max 24 char) agar tak memuat path/secret.
6. Test:
   - `presentation-reducer`: 1 denied bash-guard + 1 allowlist → `denialReasons` benar.
   - `tui-format`/`tui-transcript`: line memuat `(bash-guard)`; line tetap satu baris di kolom sempit (wrap normal, bukan baris tambahan).
   - `toolsDenied=0` tidak menambah suffix.

### Acceptance
- Ringkasan menjadi `turn 3 · 5 denied (bash-guard) · 1 files · 00:12`.
- Tanpa denial → format lama.
- Tidak ada perubahan geometri/composer/recap tool.

### Risiko/rollback
Rendah–sedang: line budget. Mitigasi: satu alasan dominan, label pendek, fallback. Rollback = hapus suffix/field.

**Estimasi:** 0,5–1 hari.

---

## 3. R1b — coercion argumen generik + alias skema

### Riset
- Normalizer R1 hanya `command` di `dynamicProvider.stream` (jalur sesi). MCP server/daemon memanggil tool langsung; bash schema tetap `cmd` required.
- OpenCode/Cline menunjukkan pola yang lebih umum: decode argumen input model **sebelum** eksekusi, termasuk alias field, JSON-string, dan elemen array/objek yang salah tipe (`coerce_tool_args`). Kami hanya menangani satu alias.
- Permission MiniCode berjalan **sebelum** validasi skema; itu akar `empty command`. Coercion/validasi harus dilakukan sebelum permission agar pesan akurat.

### Rencana
1. Buat `src/policy/tool-args-coerce.ts` (pure, berlapis):
   - `ALIASES: Record<tool, Record<alias, canonical>>` (bash: `command→cmd`; tambah hanya yang terbukti aman).
   - `coerceToolArgs(toolName, schema, args)`: decode string JSON bila properti schema bertipe array/object; coerce primitif yang jelas (string→number/boolean hanya bila schema meminta); **jangan** menormalkan properti asing.
   - Kembalikan `{args, changed: boolean, notes: string[]}` untuk trace.
2. `src/app/session.ts` `dynamicProvider.stream`: pakai `coerceToolArgs` untuk semua tool (bukan hanya bash) sebelum `yield`; log `notes` ke trace.
3. `src/policy/permission.ts` tetap alias-aware (`bashCommandFrom`); `bashDenyReason` memberi pesan `missing cmd` bila coercion tidak menghasilkan `cmd`.
4. **Alias skema** `bash` (`command` opsional, `cmd` tidak required, `execute` memakai `bashCommandFrom`) untuk MCP/daemon non-sesi; `additionalProperties:false` tetap.
5. Test:
   - `command` → `cmd` (sesi + MCP/daemon); `rm -rf /` via alias tetap deny.
   - String JSON untuk properti array/objek dinormalkan; properti asing tidak diubah; tipe ambigu tetap error.
   - `{cmd, command}` → `cmd` menang.
   - Schema test: `validateArgs({command})` ok; dangerous alias deny.
6. Docs: `docs/tools.md`/`docs-en/tools.md` (alias + coercion terbatas), trace field normalisasi.

### Acceptance
- Klien non-sesi yang mengirim `command` bisa menjalankan perintah aman; perintah berbahaya tetap deny.
- Skema sesi tetap strict (`cmd` canonical).

### Risiko/rollback
Rendah: skema lebih longgar; mitigasi test security. Rollback = hapus properti + required `["cmd"]`.

**Estimasi:** 0,5 hari.

---

## 3.1 R2c — notice/abort untuk loop guard

### Riset
- Guard eksternal (`agent-loop-guard`, issue flutter) memberi **notice sintetis** atau **abort** setelah 4–6 call identik, dengan opt-out untuk polling sah; near-duplicate/semantic similarity tidak diandalkan.
- R2b saat ini hanya menolak call berikutnya dengan pesan `[LOOP_GUARD]`; model bisa terus mencoba tool lain atau mengulang setelah jeda.

### Rencana
1. `NoProgressDetector`: hitung berapa kali `activeWindowBlock`/`activeHeadlineBlock` menolak (counter per blok).
2. Setelah N blok (mis. 3):
   - suntikkan **satu notice** ke model via error result sekali (`[LOOP_GUARD ...] You are repeating a denied call; stop and change approach`), lalu
   - jika tetap berulang, lempar `AgentError("no_progress", ...)` untuk mengakhiri turn dengan pesan jujur (bukan max-steps).
3. Opt-out env `MINICODE_LOOP_GUARD_OFF=1` (operator yang sengaja polling); default aktif.
4. Test: 3 blok → notice/abort; opt-out → call tetap jalan; polling args berbeda tidak kena.
5. Risiko: false-positive; mitigasi: hanya gate failure/headline sama, counter kecil, opt-out.

**Estimasi:** 0,5 hari.

---

## 4. R7 — early microcompact opt-in + benchmark

### Riset
- `applyMicrocompact` (`src/policy/microcompact.ts`): keepRecent 5, minSaving 20k, minToolShare 40% × budget.
- Loop kernel memicu mikrokompak/kompaksi pada `shouldCompact(pressure)`; kebijakan agresif `min(65% window, compactTrigger)`.
- Jendela 1M → ambang ±681k; sesi mencapai ±342k/request, jadi tidak terpicu.
- Simulasi offline 1.171 pesan: 180 tool result dipangkas, ±134.480 token dihemat (157k → 22k). Lossy; model harus re-read.
- `context:compacted` memunculkan notice di transkrip; early micro harus **tidak** menambah noise.

### Rencana
1. Tambah opsi `SessionConfig.earlyMicrocompactTokens?: number` (host) → `src/app/session.ts` mengisi dari `process.env.MINICODE_EARLY_MICROCOMPACT` (integer ≥64k; 0/absen = off).
2. `vendor/minicore/src/core/loop.ts`:
   - `const early = s.earlyMicrocompactTokens ?? 0`
   - sebelum blok `shouldCompact`, jika `early > 0 && contextTokens(s) >= min(early, contextWindowTokens)` → jalankan `microcompact` dengan `budgetTokens: early`.
   - Jangan emit `context:compacted` untuk early (atau reason khusus `microcompact-early` yang diabaikan UI); cukup trace/metric.
   - Kompaksi penuh tetap pada `shouldCompact` lama.
3. Benchmark offline `scripts/bench-microcompact.ts` (baru, dev-only):
   - replay `messages` sesi nyata; hitung saved/cleared pada 96k/120k/157k/200k; laporkan.
   - Jangan commit data sesi; ambil path via argumen.
4. Test:
   - `microcompact.test.ts`: early trigger memangkas; full compaction tetap di ambang lama.
   - `session.ts` env parsing (0/NaN/<64k → off).
5. Docs: `docs/environment.md` + `docs/config.md` (env opt-in, lossy, default off).

### Acceptance
- Default perilaku tidak berubah (0 event early saat env off).
- Dengan env on, prompt per step turun pada replay; benchmark tercatat.
- Tidak ada notice transkrip tambahan.

### Risiko/rollback
Sedang–tinggi (kualitas): opt-in default off; benchmark sebelum rekomendasi default. Rollback = env off/hapus opsi.

**Estimasi:** 1–1,5 hari (termasuk benchmark).

---

## 5. R10 — blob store durable (full-res image)

### Riset
- `messages.content` TEXT; `MAX_STORED_STRING_CHARS` 32k; `safeContent` saat ini menyimpan descriptor untuk `Uint8Array`/image parts.
- Binary R10 phase 1: `read_image({binary:true})` → `Uint8Array`; provider openai-compat/anthropic mengirim image part; resume hanya descriptor.
- `snapshotValue` menyalin `Uint8Array` aman; `estimateMessage` menghitung image tokens; `scrubStoredValue` sudah tidak meledak.
- Skema session DB additif: `CREATE TABLE IF NOT EXISTS` di `src/session/db/schema.ts`; migrasi lama memverifikasi kolom/tabel.
- `branchSession` menyalin messages via SQL; `deleteSession` menghapus sesi; `shrinkThreadHistory` menulis ulang messages.

### Desain yang diusulkan
**Content-addressed sidecar + metadata/refs** (byte tidak disimpan di kolom TEXT/BLOB besar):
- File: `.minicode/blobs/<sha256>` (nama hash hex, tanpa ekstensi; mime di metadata), permission 0600, ditulis atomik (temp + rename), tidak mengikuti symlink.
- DB hanya metadata + ref:
```sql
CREATE TABLE IF NOT EXISTS blob_meta (
  hash TEXT PRIMARY KEY,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS blob_refs (
  session_id TEXT NOT NULL,
  hash TEXT NOT NULL,
  PRIMARY KEY (session_id, hash)
);
```
- Cap: `MAX_BLOB_BYTES` = 1 MB (sama dengan `binary:true`); `MAX_SESSION_BLOB_BYTES` = 32 MB. Melebihi cap / tulis file gagal → simpan descriptor (fail-soft), bukan throw.
- Marker konten: string JSON `{"$minicodeImage":{"hash":"...","mime":"...","bytes":N}}` untuk tool result; untuk content parts dengan teks, simpan `[{"type":"text","text":...},{"$minicodeImage":...}]`.
- `saveSession`:
  - Scan messages sebelum dedup; untuk setiap Uint8Array/image part: hash SHA-256, kumpulkan `{hash,mime,bytes}`; ganti konten dengan marker (JSON).
  - Tulis sidecar (atomic, 0600) di luar transaksi DB; lalu `INSERT OR IGNORE INTO blob_meta`, `INSERT OR IGNORE INTO blob_refs(session_id,hash)`.
  - Dedup prefix memakai marker deterministik (hash) → resume + save ulang stabil.
- `loadSession`/`loadThreadHistory`:
  - `parseContent` mendeteksi marker; `loadBlob(hash)` membaca file (verifikasi sha256/ukuran); kembalikan `Uint8Array` (tool result) atau content part. File hilang/korup → descriptor actionable `[image omitted ... call read_image again]`.
- `branchSession`:
  - Setelah copy messages (seq < beforeSeq), scan marker di messages cabang dan `INSERT OR IGNORE INTO blob_refs(dstId, hash)`. File sidecar dibagi antar sesi via hash.
- `shrinkThreadHistory`:
  - Setelah rewrite messages, hapus refs sesi yang tidak lagi muncul (scan marker), lalu GC blob tanpa ref.
- `deleteSession`/`deleteSessionCompletely`:
  - Hapus `blob_refs WHERE session_id=?`; hapus `blob_meta`/file yang tidak punya ref (best-effort, dalam transaksi DB + unlink setelah commit).
- GC berkala: opsi `minicode sessions prune`/startup sweep; hapus file `.minicode/blobs/*` yang tidak ada di `blob_meta`/ref; jangan blocking boot. Sweep harus toleran race (file baru ditulis sebelum meta).
- Migrasi: DDL additif; tidak perlu mengubah kolom; `session-db-migration.test` tambah verifikasi tabel `blob_meta`/`blob_refs`.
- Backup/export: `.minicode/blobs/**` wajib ikut bila sesi diekspor; dokumentasikan.
- UI/telemetry: `read_image` binary sudah `[image N bytes]`; marker tidak ditampilkan ke UI (resolusi hanya saat load).
- Provider: `Uint8Array` yang dipulihkan lewat router openai-compat/anthropic; custom provider fallback base64 text (sama phase 1).
- **Capability model (dari Cline/Continue):** tambah metadata per provider/model:
  `toolUse`, `image`, `imageEncoding: "data-url" | "base64"`, `maxImageBytes`, `maxImageSide`, `maxImagePatches`.
  - `read_image({binary:true})` hanya mengirim bytes bila `image` true; jika tidak → descriptor.
  - Adapter image menghormati `imageEncoding` (OpenAI/Anthropic data URL; Ollama/base64 mentah).
  - Guard memakai `maxImageSide`/`maxImagePatches` per model (default 8000/30k).
- **MCP ImageContent:** terima image content dari server MCP sebagai content part/image; jangan buang/anggap teks kosong (kasus Cline #1865).
- Rewind/checkpoint: checkpoint shadow-git tidak menyimpan image; hanya messages. `/undo` branch menyalin refs sesuai branch.

### Test matrix
- Save binary → load mengembalikan `Uint8Array` identik (hash/bytes).
- Resume lalu provider request memuat `image_url` (openai-compat) / image block (anthropic).
- Save → load → save ulang: prefix dedup stabil, tidak `REFUSED_HISTORY_REWRITE`.
- Branch prefix: cabang hanya membawa blob yang dipakai; delete sumber tidak menghapus blob cabang.
- Delete sesi: refs hilang; blob orphan terhapus; blob yang masih dipakai sesi lain bertahan.
- Shrink: marker yang dibuang → ref/blob dibersihkan; marker yang tersisa tetap bisa dimuat.
- Cap: image >1 MB / sesi >32 MB → descriptor, bukan blob; load tetap jalan.
- DB lama: migrasi membuat tabel; sesi lama tanpa blob tetap terbaca.
- Blob hilang/korup: load memberi descriptor actionable, bukan crash.

### Acceptance
- Full-res image bertahan setelah resume dan dikirim sebagai image part.
- Tidak ada index-map/DB explosion; cap jelas.
- Branch/delete/shrink/GC tidak meninggalkan blob yatim atau menghapus blob yang dipakai.
- Test migrasi + persistence hijau.

### Risiko/rollback
Tinggi (skema/DB). Mitigasi: DDL additif, cap, fail-soft descriptor, test branch/delete/shrink, fitur di balik `binary:true` (default data URL), rollback = abaikan tabel/marker dan kembali ke descriptor.
**Jangan** mengubah `messages` schema; marker string kompatibel.

**Estimasi:** 2–3 hari.

---

## 5.1 Risk register konsolidasi

| Risiko | Peluang | Dampak | Mitigasi | Rollback |
|---|---|---|---|---|
| R8 helper diverge dari listener | Rendah | Rendah | Helper dipakai listener; test synthetic; tidak ubah runtime | Kembalikan blok inline |
| R9 line kepanjangan/denial label bocor | Sedang | Rendah | Satu alasan dominan, label normalized max 24 char, sanitasi; test kolom sempit | Hapus suffix |
| R1 alias membuka jalur tak aman | Rendah | Tinggi | `cmd` menang; guard memeriksa string yang sama; test `rm -rf /` via `command` | Hapus alias/required `cmd` |
| R7 kualitas turun | Sedang | Tinggi | Default off; env opt-in; benchmark; no transcript notice; full compaction tidak berubah | Matikan env |
| R10 sidecar hilang/korup | Sedang | Sedang | Verifikasi sha256/ukuran saat load; descriptor actionable; file 0600 | Kembali descriptor |
| R10 GC menghapus blob hidup | Rendah | Tinggi | GC hanya tanpa ref; sweep toleran race; test branch/delete | Matikan sweep |
| R10 DB/file tidak sinkron | Sedang | Sedang | Tulis file dulu, lalu meta/ref; orphan sweep; fail-soft | Hapus tabel/marker |
| R10 cap terlalu besar | Sedang | Sedang | 1 MB/gambar, 32 MB/sesi; provider patch guard 30k/8000px | Turunkan cap |
| R10 branch/rewind kehilangan image | Sedang | Sedang | Scan marker cabang → copy refs; test prefix | Descriptor/read ulang |
| R10 backup/export lupa blobs | Sedang | Sedang | Dokumentasi `.minicode/blobs/**`; test export | Regenerate dari file |
| Provider menolak dimensi | Sedang | Sedang | `exceedsVisionLimits` (sudah) + pesan `binary:false` | Auto-resize manual |

## 5.2 R12 — fallback model non-function-calling (roadmap)

**Riset:** OpenHands/LiteLLM menyediakan jalur untuk model tanpa native tool calling; MiniCode hanya mengandalkan native tool-call.
**Rencana jangka panjang:** adapter teks/JSON tool protocol (parse blok terstruktur) sebagai fallback bila `capabilities.toolUse === false`; jangan dicampur R1–R10. Risiko tinggi; perlu test model nyata.

---

## 6. Urutan, dependensi, dan gate

1. **PR-1 (R8):** helper trace + test. Tanpa dependensi.
2. **PR-2 (R9):** summary field + reducer/adapter/transcript + i18n + tests.
3. **PR-3 (R1b):** coercion generik + alias skema + security tests + docs.
4. **PR-4 (R2c):** notice/abort + opt-out, setelah R2b.
5. **PR-5 (R7):** config/env + loop + benchmark script + tests (opt-in default off).
6. **PR-6 (R10b):** sidecar blobs/refs + capability/encoding + MCP ImageContent + migration + tests.
7. **R12:** roadmap terpisah (non-function-calling).

Setiap PR: `tsc`, `lint`, test terarah; **tidak** menjalankan `gate:fast` kecuali diminta pemilik. R10 perlu test migrasi khusus dan review manual SQL transaksi.

---

## 7. Keputusan yang perlu pemilik

1. **R9:** setuju suffix `(reason)` di turn summary? (UI; rekomendasi: ya, satu alasan dominan).
2. **R7:** setuju opt-in env `MINICODE_EARLY_MICROCOMPACT` (default off), atau tahan sampai benchmark?
3. **R1b:** setuju lapisan coercion generik (alias, JSON-string/nested) + alias skema `command`? Alias apa lagi yang aman?
4. **R2c:** setuju notice/abort setelah N blok loop-guard, dan opt-out `MINICODE_LOOP_GUARD_OFF`?
5. **R10:** setuju sidecar `.minicode/blobs/<hash>` + `blob_meta`/`blob_refs` (bukan BLOB di DB), cap 1 MB/32 MB? Kebijakan GC: hapus saat sesi dihapus vs sweep berkala?
6. **R10:** setuju capability `imageEncoding`/`maxImagePatches` + dukungan MCP `ImageContent`?
7. **R10:** image cukup placeholder `[image N bytes]` di TUI, atau perlu render?
8. **R12:** fallback non-function-calling masuk roadmap, atau tidak?

---

## 8. Definition of done (per rekomendasi)

- R8: helper + test; `step-traces.jsonl` memuat denied/invalid; dedup id.
- R9: summary `N denied (reason)`; fallback lama; test reducer/transcript; no geometry change.
- R1: `command` alias berfungsi di MCP/daemon; perintah berbahaya tetap deny; docs.
- R7: env off = default identik; env on = benchmark turun; no extra transcript notice.
- R10: resume memulihkan binary; provider image part; branch/delete/shrink/GC + migration tests; cap fail-soft.
