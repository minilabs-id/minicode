# Plan Perbaikan: LLM Summary & LLM Compaction Reliability

Tanggal: 2026-12-04
Status: Rencana (menunggu persetujuan pemilik sebelum implementasi; mengacu hasil audit di `2026-12-04-audit-llm-summary-compaction.md`).

---

## Ringkasan Tujuan

Membuat jalur LLM summary/compaction tahan terhadap timeout prefill/streaming, model reasoning/thinking, gangguan provider sementara (429/5xx/stall), pembajakan env `DEEPSEEK_API_KEY`, penolakan palsu validator, dan false-positive anti-thrash — tanpa merusak kontrak batas lapisan (`test/ui-boundary.test.ts`, `test/p2-architecture-guards.test.ts`), tanpa mengubah tata letak UI (`TERMINAL_CONTRACT.md`), dan tanpa menukar provider secara diam-diam saat model di-pin.

---

## Batch 1 — Routing, Model Resolution, & Hapus Env Hijack `DEEPSEEK_API_KEY`

**Berkas target:**
- `cli/setup.ts`
- `cli/bootstrap/presentation-bridge.ts`
- `src/policy/compaction.ts`

**Detail perubahan:**
1. **`cli/setup.ts` (sekitar baris 2036–2081):**
   - Hapus prioritas otomatis `process.env.DEEPSEEK_API_KEY` yang selama ini membajak compaction untuk seluruh sesi dan mem-bypass `router`.
   - Default utama compaction memakai `provider: router`, `getModel: () => effectiveDefaultModel()`, dan `recoveryProfile` sesi.
   - Sediakan override summarizer hanya secara **opt-in eksplisit** lewat `MINICODE_COMPACTION_API_KEY` (+ `MINICODE_COMPACTION_BASE_URL` & `MINICODE_COMPACTION_MODEL`), atau `MINICODE_COMPACTION_USE_DEEPSEEK=1` bila operator sengaja memakai `DEEPSEEK_API_KEY` untuk compaction.
2. **`cli/bootstrap/presentation-bridge.ts` (`createChildCompaction`, baris 394–409):**
   - Ubah `getContextWindowTokens` agar memanggil `getWindow(opts.getContextModel?.() ?? opts.model)` (bukan hanya `opts.model` statis).
   - Teruskan opsi `recoveryProfile` bila tersedia dari induk (`cli/index.ts` & `cli/setup.ts`).
3. **`src/policy/compaction.ts` (baris 1108–1135, 1232):**
   - Perbaiki resolusi model di `compactWithLlm` agar membaca `opts.getModel?.() ?? opts.model ?? opts.provider?.models?.[0] ?? "deepseek-chat"` (sebelumnya `opts.getModel` pada interface diabaikan dan langsung fallback ke `"deepseek-chat"`).
   - Bungkus direct provider (`opts.apiKey` tanpa `opts.provider`) dengan `withStreamGuards(..., { timeoutMs: LIMITS.COMPACTION_LLM_TIMEOUT_MS, firstByteTimeoutMs: LIMITS.COMPACTION_LLM_FIRST_BYTE_TIMEOUT_MS, idleTimeoutMs: LIMITS.COMPACTION_LLM_IDLE_TIMEOUT_MS })`.

---

## Batch 2 — Thinking/Reasoning Suppression, Wire Output Headroom, & Isolasi Responses Chain

**Berkas target:**
- `vendor/minicore/src/core/provider.ts` (catatan host sentuhan di `vendor/minicore/VENDOR.md`)
- `src/providers/anthropic.ts`
- `src/providers/effort.ts`
- `src/providers/responses.ts`
- `src/policy/compaction.ts`
- `src/tools/task.ts` (opsional, untuk konsistensi `CHILD_TITLE`)

**Detail perubahan:**
1. **`vendor/minicore/src/core/provider.ts`:**
   - Tambah dua field opsional aditif pada `StreamRequest`:
     - `readonly disableThinking?: boolean`
     - `readonly purpose?: "compaction" | "title"`
2. **`src/providers/anthropic.ts` (baris 106–160):**
   - Saat `request.disableThinking === true`: lewati `legacyBudget`, `adaptiveEffort`, `thinking`, `output_config`, dan `betaThinking` agar seluruh token output dipakai untuk ringkasan, bukan thinking tersembunyi.
3. **`src/providers/effort.ts` (baris 109–147):**
   - Di `withStrippedRetry` (`withEffortFallback`): saat `request.disableThinking === true`, langsung jalankan `fallback.stream(request, signal)` tanpa param `reasoningEffort` tambahan.
4. **`src/providers/responses.ts` (baris 192–254, 448–456):**
   - Saat `request.disableThinking === true`: bila model termasuk `"openai-reasoning"` (`o1`/`o3`/`o4`/`gpt-5`), pakai level effort minimum yang didukung (`allowedEfforts(modelKey)[0]`, umumnya `"low"`), selain itu omit param `reasoning`.
   - Saat `request.purpose === "compaction"`: jangan baca/hapus/timpa `lastResponseByModel` milik percakapan utama (dan kirim `store: false` atau tanpa mutasi chain state).
5. **`src/policy/compaction.ts` (baris 1183–1192, 1259–1268, 1310–1339):**
   - Kirim `disableThinking: true` dan `purpose: "compaction"` ke `provider.stream(...)`.
   - Tetap pakai `summaryBudgetTokens` (`Math.floor(summaryBudgetChars / 4)`) di teks instruksi `"max N tokens"` dan tetap hormati `opts.maxSummaryTokens` bila pemanggil mengaturnya secara eksplisit (menjaga kontrak test).
   - Bila `opts.maxSummaryTokens` **tidak** diset secara eksplisit (jalur produksi), beri headroom wire `maxTokens` (mis. `Math.max(summaryBudgetTokens, isReasoning ? 4_096 : 1_536)` untuk window ≥ 16k; tetap dipotong aman oleh `summaryBudgetChars` di sisi stream) agar output XML tidak habis oleh overhead thinking atau terpotong tepat sebelum `</open>`.
   - Periksa event `extension` (`usage`) sesudah `finish` dengan grace singkat (mis. sampai stream selesai atau batas timeout pendek ~500 ms) sebelum keluar loop stream agar usage compaction ikut tercatat tanpa risiko soket menggantung.

---

## Batch 3 — Timeout Realistis, Penerusan Keepalive SSE, & Recovery Sesuai `networkProfile`

**Berkas target:**
- `src/constants.ts`
- `src/providers/guards.ts`
- `src/providers/router.ts`
- `src/policy/compaction.ts`
- `cli/setup.ts`

**Detail perubahan:**
1. **`src/constants.ts` (baris 104–120):**
   - Naikkan konstanta compaction agar proporsional dengan input hingga `48_000` char:
     - `COMPACTION_LLM_FIRST_BYTE_TIMEOUT_MS`: `25_000` -> `60_000`
     - `COMPACTION_LLM_IDLE_TIMEOUT_MS`: `15_000` -> `30_000`
     - `COMPACTION_LLM_TIMEOUT_MS`: `60_000` -> `120_000`
     - `COMPACTION_LLM_BUDGET_MS`: `90_000` -> `180_000`
2. **`src/providers/guards.ts` (baris 132–136) + `src/providers/router.ts` (baris 310–311) + `src/policy/compaction.ts` (baris 1243–1308):**
   - Saat `guards.ts` menjalankan `armIdle(true)` dari sinyal aktivitas wire SSE, teruskan pula sinyal ke `(signal as Record<symbol, unknown>)[STREAM_ACTIVITY_SYMBOL]` milik pemanggil (bila terpasang).
   - Di `router.ts`, saat menunggu `waitAbortable` (HTTP `429 Retry-After`), picu notifikasi `STREAM_ACTIVITY_SYMBOL` secara periodik atau sebelum sleep agar watchdog caller tidak memutus backoff sah di tengah jalan (tetap batal seketika pada abort user).
   - Di `requestSummary` (`compaction.ts`):
     - Pasang hook `STREAM_ACTIVITY_SYMBOL` pada `watch.signal` sehingga komentar keepalive SSE (`: ping`, `: OPENROUTER PROCESSING`) memperpanjang timer (mencegah `first-byte timeout` palsu saat gateway mengantrekan request).
     - Tangani `extension` event dengan benar: `kind === "effective-model"` (router pindah provider cadangan) harus me-reset watchdog ke **`COMPACTION_LLM_FIRST_BYTE_TIMEOUT_MS`**, bukan menurunkannya ke `IDLE_TIMEOUT_MS`.
3. **`src/policy/compaction.ts` (`compactAsync`, baris 756–831, 1365–1371) + `cli/setup.ts`:**
   - Tambah opsi `recoveryProfile?: RecoveryProfileConfig` di `LlmCompactionOptions` dan alirkan dari `cli/setup.ts` (plus child compaction).
   - Gunakan `budgetMs = Math.max(LIMITS.COMPACTION_LLM_BUDGET_MS, profile.budgetMs * 2)` (`180_000` untuk `standard`/`resilient`, `240_000` untuk `patient`), `attemptQuota: profile.attemptQuota`, `stallRetryCap: profile.stallRetryCap`, `maxDelayMs: profile.maxDelayMs`.
   - Lacak `stallAttemptsUsed` + flag `roundTimedOut` pada outer `timer` dan pada internal `stalled` / `AbortError` (saat `!signal.aborted`), lalu teruskan `stalled: true` ke `planRecovery` agar retry timeout terkendali kuota `stallRetryCap`.
   - Izinkan retry HTTP `429` (`allowRateLimit: profile.name !== "standard"` selama bukan `isPermanentQuotaMessage`).
   - Kendalikan `empty summary`: bila round gagal karena `"empty summary"`, jangan ulangi prompt penuh yang sama hingga 6 ronde — progresif pangkas input (`50%` -> `25%`) dan batasi percobaan `empty summary` maks 2× sebelum fallback mekanikal.

---

## Batch 4 — Presisi Input Summarizer, Perbaikan Validator, & Perbaikan Anti-Thrash

**Berkas target:**
- `src/policy/compaction.ts`
- `src/policy/compaction-validate.ts`

**Detail perubahan:**
1. **Pemilihan konteks input `scrubbedPrefix` (`src/policy/compaction.ts:1174-1178`):**
   - Pertahankan `currentRequest + taskContext + goalContext` utuh, lalu bila hasil `prefix.map(lineFor)` melampaui sisa budget `maxIn`, ambil campuran **head (~25%) + elision + tail terbaru (~75%)** daripada `safeHead(..., maxIn)` yang membuang temuan, error, dan berkas terbaru di akhir prefix.
2. **Grounding & kelonggaran aman pada `validateCompactionSummary` (`src/policy/compaction.ts:1375`, `src/policy/compaction-validate.ts`):**
   - Di `compactWithLlm`, bangun `groundingText` (tidak dikirim ke model; hanya untuk validasi) dari versi tidak terpotong `args`, pesan `prefix`, `priorText`, dan `taskState` agar path panjang di Windows atau file dari siklus sebelumnya tidak pernah salah dicap `hallucinated-path`.
   - Tambah parameter opsional `opts?: { groundingText?: string }` di `validateCompactionSummary` (kompatibel 100% dengan call site & test lama).
   - Di `compaction-validate.ts`:
     - Akui format XML terstruktur bila minimal dua tag kontrak (`<goal|steering|decisions|files|findings|tasks|observations|open>`) muncul meski respons terpotong sebelum `</open>`, serta keluarkan penanda elisi stream dari `effectiveLen`.
     - Batasi deteksi `duplicate-previous-context-marker` ke marker di awal baris (`/(?:^|\n)Previous context (?:\(|:\r?\n)/g`) atau yang tidak muncul di kutipan kode/diskusi prefix.
     - Pada `SOURCE_PATH`, verifikasi juga segmen path bersarang (mis. `packages/x/src/a.ts`) agar sub-match `src/a.ts` yang berasal dari prefix sah tidak gagal `existsSync(join(cwd, "src/a.ts"))`.
3. **Matematika anti-thrash & pagu fallback mekanikal (`src/policy/compaction.ts:357, 429, 836-874`):**
   - Di `compactAsync`: hitung `replacedPrefix = beforeMessages.slice(0, Math.max(0, beforeMessages.length - keptTail.length))` (mencakup `prior[0]` jika ada, plus `prefix`) sebagai denominator `scopeBefore` dan `countProgress` agar sejajar apel-ke-apel dengan `outPrefix = [combined]`. Ini menghilangkan thrash palsu pada compaction ke-2+ sementara thrash sejati tetap memicu cooldown.
   - Di `boundedMechanical` / `compactActiveTurn`: hormati `summaryCharBudgetForWindow` bila `getContextWindowTokens` besar (>100k) sehingga fallback mekanikal pun tidak memangkas ringkasan ke `4_000` char pada jendela 200k–1M (tetap `4_000` untuk jendela ≤100k/`undefined`).

---

## Rencana Verifikasi

Semua verifikasi dilakukan bertahap pasca setiap batch sesuai aturan `AGENTS.md` (tanpa menjalankan `gate:fast` sampai ada aba-aba pemilik):
1. `bun x tsc --noEmit && bun run lint`
2. Test terarah compaction & boundary:
   - `bun test test/compaction.test.ts test/compaction-llm-guards.test.ts test/compaction-fidelity.test.ts test/compaction-audit.test.ts test/audit-fix-context-boundary-and-thrash.test.ts test/audit-context-memory-todo-regressions.test.ts`
   - `bun test test/control-plane.test.ts test/ui-boundary.test.ts test/p2-architecture-guards.test.ts test/freeze-regressions.test.ts test/long-running-autonomy.test.ts`
3. Test regresi baru untuk skenario audit:
   - SSE keepalive comment memperpanjang timeout first-byte compaction;
   - `router` fallback (`effective-model`) mereset timer ke first-byte penuh;
   - Model `disableThinking` menonaktifkan param thinking Anthropic/effort & memberi headroom token pada reasoning model;
   - `DEEPSEEK_API_KEY` di env tidak membajak `router` sesi tanpa opt-in eksplisit;
   - Path terpotong di tool `args` (>60 char) / XML terpotong sebelum `</open>` tetap lolos validator tanpa `hallucinated-path` / `summary-not-shorter-than-input` palsu;
   - Compaction ke-2+ dengan `prior` + 1 pesan `prefix` tidak memicu false-positive `llmDisabled` thrash cooldown.
