# Audit Tool & Sistem/Runtime Konteks

Tanggal: 2026-12-24  
Lingkup: `src/tools/**`, `src/policy/{context,context-budget,microcompact,compaction,executor,tool-args-coerce}.ts`, `src/app/{session,tool-layer}.ts`, `src/constants.ts`.

## Ringkasan Ukuran Terukur (Checkout ini)

- **45 tool schema di wire:** `33.188 char` (`~8.960 token`) — **2,6×** lebih besar dari system prompt penuh (`~3.429 token`).
- **Top 5 tool terberat:** `todo_write` (531t), `delegate_task` (424t), `grep` (354t), `bash` (354t), `apply_patch` (325t).
- **Tool yang bisa disembunyikan saat kapabilitas nonaktif (`computeUnavailableWireTools`):**
  - MCP (4 tool): **500t**
  - LSP (9 tool): **1.685t**
  - `code_run` + `ask_user` (2 tool): **347t**
  - **Total: 2.532t (28,3% dari seluruh definisi tool).**
- **System prompt aktual (`buildSystemPrompt`, `allowLocalConfig: true`):**
  - `win=32k` (`cap=8.000`): `7.991c` (`~1.998t`) — terpotong ketat.
  - `win=128k` (`cap=15.360`): `13.531c` (`~3.383t`).
  - `win=200k` / `1M` (`cap=16.000`): `13.715c` (`~3.429t`).
  - Pecahan: inti (`# Language` + `# How to work` + `# Communication` + `# Environment`) `4.943c` (`~1.237t`), `MEMORY.md` `3.185c` (`~797t`), `AGENTS.md` `3.002c` (`~751t`, **terpotong** di `LIMITS.AGENTS_MD_MAX_CHARS = 3.000`), repo map `2.471c` (`~643t`).

## Yang Sudah Ideal / Kuat

1. **Estimasi & kalibrasi token adaptif** (`src/policy/context.ts`): `minicodeEstimator` membedakan prosa/CJK/kode-JSON + `createCalibratedEstimator` dengan gerbang anti-sampel in-flight, `cacheKey`, dan dual-count satu pass di `session.ts`.
2. **Anggaran konteks terpusat & proporsional** (`src/policy/context-budget.ts`): `outputReserveFor`, `compactBufferFor`, `systemPromptCharsFor`, dan `shouldReclassifyAsOverflow` berskala monotonik terhadap jendela.
3. **Microcompact aman & diturunkan dari kontrak** (`src/policy/microcompact.ts`): daftar recoverable diturunkan dari `TOOL_CONTRACTS`, batch aktif dilindungi, dan `bash`/`code_run` memakai sentinel peringatan agar mutasi tak diulang buta.
4. **Prompt berlapis & cache safety** (`src/policy/context.ts`, `src/app/session.ts`): pemisahan `instructions` / `catalog` / `data`, pelabelan `UNTRUSTED DATA`, `stripMemoryPromptTags()`, coalescing baca in-flight tanpa TTL basi, serta `cachedLiveSystem` dengan key stabil.
5. **Konkurensi executor ketat** (`src/policy/executor.ts`): file lock ber-normalisasi case Windows, serialisasi batch campuran baca+tulis dan tulis tanpa kunci (`bash`, `move_file`), lock internal `todo_read`/`todo_write`, dan `drainGraceMs` untuk tool yang mengabaikan abort.
6. **Normalisasi argumen sempit** (`src/policy/tool-args-coerce.ts`): hanya alias terdaftar (`command` → `cmd`) dan decode JSON-string sesuai schema; error properti asing tetap terlihat.

## Celah & Kekurangan (Prioritas)

### P0 / Dampak Tertinggi (Efisiensi Token & Stabilitas)
1. **~~`computeUnavailableWireTools()` tidak dipasang di sesi utama~~ → KOREKSI:** sudah terpasang di `cli/setup.ts:2342-2345, 2494, 4951` (termasuk sesi anak otonom), serta `cli/commands/mcp.ts:44-66`. (Pencarian PowerShell awal memakai glob yang melewatkan `cli/setup.ts`.)
2. **Pergantian `baseSystem` (warm repo map) memutus prefix prompt cache di tengah sesi.**
   - Bukti: `src/app/session.ts:944-985, 1017` — turn pertama bisa memakai `baseSystem` tanpa repo map (`12.058c`), lalu `warmSystemPrompt()` selesai dan mengganti `baseSystem` (`13.715c`) serta mereset `cachedLiveSystem = null`.
   - `sessionLabelHint` sengaja **tidak** dipindah karena dikunci `test/session-label-prompt.test.ts`.
   - Status: ditahan (keputusan desain fast-mount vs warm repo map; ubah hanya bila pemilik meminta).
3. **`maxToolsPerBatch` tidak aktif di produksi.** — **SELESAI**
   - `LIMITS.EXECUTOR_MAX_TOOLS_PER_BATCH = 20` ditambahkan di `src/constants.ts` dan diteruskan ke `parallelExecutor(...)` di `src/app/session.ts`. Default `parallelExecutor` tetap `0` agar kontrak uji unit langsung tak berubah.

### P1 / Efisiensi I/O & Kualitas Konteks
4. **`read_file` membaca seluruh file meskipun `limit` kecil.** — **SELESAI (untuk file > 2 MB)**
   - `formatHandleRange()` di `src/tools/read_file.ts` kini berhenti segera setelah ada data melewati baris `end` saat `st.size > LIMITS.READ_FILE_MAX_BYTES`, dan menampilkan `… more lines (continue: offset=N)`. File `<= 2 MB` tetap menghitung total baris eksak.
5. **`AGENTS.md` terpotong keras di 3.000 karakter.** — **SELESAI**
   - `buildSystemPrompt()` di `src/policy/context.ts` kini menskalakan `agentMaxChars` secara proporsional (`3.000` pada cap `8k` → maks `6.000` pada cap `16k`) dan memasukkannya ke `staticPromptSectionsCache` key.
6. **`earlyMicrocompactTokens` opt-in & default mati.**
   - Bukti: `src/app/session.ts:1526-1536, 1861` — default `undefined`, baru aktif bila env `MINICODE_EARLY_MICROCOMPACT >= 64000` disetel.
   - Dampak: pada model berjendela 200k–1M, hasil tool gemuk menumpuk jauh sampai mendekati 65% jendela sebelum microcompact memangkasnya (boros biaya token per turn).
   - Rekomendasi: aktifkan ambang default terukur pada jendela besar (tetap dengan penghormatan prefix cache/jeda batch).
7. **Tool schema `lsp_*` dan `todo_write` bisa dirampingkan.**
   - `todo_write` sendiri `531t`, `delegate_task` `424t`, `lsp_code_action` + `lsp_format` + `lsp_rename` `842t`. Penyingkatan deskripsi redundant / enum verbose bisa memangkas 15–25% overhead wire tanpa mengubah fungsi.

### P2 / Kebersihan & Observabilitas
8. **Double heading di blok `MEMORY.md`**: output `buildSystemPrompt` memuat `# MEMORY (hybrid RAG) — UNTRUSTED DATA ...` lalu diikuti `# D:\Github\minicode\.minicode\MEMORY.md` (hemat kecil tapi bising & membuka path absolut lokal).
9. **`TOOL_ARG_ALIASES` baru hanya berisi `bash: { command: "cmd" }`**: bisa dievaluasi dari telemetri tool-error nyata bila ada alias model populer lain (jangan menebak tanpa bukti).
10. **Peringatan `executor.ts` saat `write` tanpa path**: dua `edit`/`write_file` paralel tetap aman ber-lock path, tetapi `move_file` + `edit` atau 2 `bash` diserialisasi penuh (keputusan konservatif F-01 yang tepat demi kebenaran).
