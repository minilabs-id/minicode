# Audit: Kegagalan & Timeout LLM Summary / LLM Compaction

Tanggal: 2026-12-04
Status: Audit saja (belum ada perubahan kode; menunggu konfirmasi pemilik).
Scope: `src/policy/compaction.ts`, `src/policy/compaction-validate.ts`, `src/policy/recovery-budget.ts`, `src/constants.ts`, `cli/setup.ts`, `cli/bootstrap/presentation-bridge.ts`, `src/providers/{guards,router,anthropic,responses,sse-bounds}.ts`, `vendor/minicore/src/core/loop.ts`, `vendor/minicore/src/providers/openai-compat.ts`.

Konteks gejala UI: pesan transkrip `"… LLM summary failed ({reason}), using mechanical summary"` (`src/ui/i18n/en.ts:115`, `id.ts:120`) berasal langsung dari `compactStore()` (`vendor/minicore/src/core/loop.ts:576-594`) setiap kali `compactAsync` melempar galat non-abort dan jatuh ke ringkasan mekanikal yang dipagu `4_000` char (`boundedMechanical`).

---

## 1. Akar Masalah Timeout (`llm compaction first-byte timeout`, `idle timeout`, `llm compaction timeout`)

1. **Watchdog compaction jauh lebih sempit daripada chat biasa dan bertabrakan dengan timer ganda:**
   - Chat normal memakai `PROVIDER_FIRST_BYTE_TIMEOUT_MS = 90_000`, `PROVIDER_IDLE_TIMEOUT_MS = 60_000`, `PROVIDER_REQUEST_TIMEOUT_MS = 300_000` (`src/constants.ts:253-265`).
   - Compaction mengunci batas sendiri yang ketat (`src/constants.ts:104-120`):
     - `COMPACTION_LLM_FIRST_BYTE_TIMEOUT_MS = 25_000` (`compaction.ts:1258`)
     - `COMPACTION_LLM_IDLE_TIMEOUT_MS = 15_000` (`compaction.ts:1307`)
     - `COMPACTION_LLM_TIMEOUT_MS = 60_000` (`compaction.ts:797`)
     - `COMPACTION_LLM_BUDGET_MS = 90_000` (`compaction.ts:818`)
   - Input summarizer sudah dinaikkan hingga `48_000` char (`COMPACTION_LLM_INPUT_SCALED_MAX_CHARS = 48_000`, `src/constants.ts:93`), namun timeout prefill/TTFT tetap `25 dtk`. Pada endpoint lambat, antrean gateway, atau konteks besar, byte pertama sering melewati `25 dtk`.

2. **Komentar keepalive SSE (`: OPENROUTER PROCESSING`, `: ping`) TIDAK mereset timer compaction:**
   - `sse-bounds.ts:69` dan `openai-compat.ts:626` memanggil `notifyStreamActivity(signal)` via `STREAM_ACTIVITY_SYMBOL`, yang hanya mereset timer internal milik `withStreamGuards` (`guards.ts:151-155`).
   - `requestSummary` di `compaction.ts:1243-1308` membuat `watch = new AbortController()` sendiri tanpa hook `STREAM_ACTIVITY_SYMBOL`; timer hanya di-reset oleh event generator non-sintetis (`!synthetic`). Akibatnya keepalive SSE dari gateway tidak mencegah `first-byte timeout` (25 dtk) maupun `idle timeout` (15 dtk).

3. **Event router fallback (`effective-model`) menurunkan timeout first-byte menjadi 15 dtk, dan `router` + retry internal berbagi satu timer 60 dtk:**
   - `router.ts:230-242` memancarkan `extension` kind `"effective-model"` saat berpindah ke provider cadangan. Karena bukan `"minicode:attempt"`/`"usage"`, `compaction.ts:1305` menganggapnya chunk konten dan langsung menurunkan watchdog dari `25 dtk` menjadi `15 dtk` (`COMPACTION_LLM_IDLE_TIMEOUT_MS`) sebelum provider cadangan mengirim 1 byte pun.
   - Retry internal `empty summary` (`compaction.ts:1365-1370`), sleep `Retry-After` di `router` (`router.ts:310-311`), serta fallback antar-provider di `router` semuanya berada di bawah satu `timer` 60 dtk di `compactAsync`.
   - Saat timeout outer 60 dtk memutus stream adapter yang melempar `DOMException("aborted", "AbortError")` (`openai-compat.ts:612-619`, `responses.ts:372`, `anthropic.ts:201`) alih-alih `signal.reason`, `timedOut` (`compaction.ts:809`) bernilai `false`.

4. **Tidak membaca `networkProfile`, `stalled`, maupun mengizinkan retry `429` (`rate_limit`):**
   - `compactAsync` mengunci `budgetMs: LIMITS.COMPACTION_LLM_BUDGET_MS` (`90_000`) secara statis (`compaction.ts:818`), mengabaikan `recoveryProfile` (`resilient` / `patient`) dari config sesi.
   - `planRecovery` dipanggil tanpa `allowRateLimit: true` (`recovery-budget.ts:109, 408-413` menolak `rate_limit` saat `allowRateLimit` tidak diset) dan tanpa `stalled: true`. HTTP 429 pada jalur compaction (atau setelah fallback router habis / pinned) langsung `stop ("not-transient")` tanpa retry.
   - Dengan `COMPACTION_LLM_TIMEOUT_MS = 60_000` dan `BUDGET_MS = 90_000`, satu attempt yang timeout ~60 dtk membuat attempt ke-2 hanya punya sisa budget <30 dtk dan langsung gagal `budget-exhausted` bila belum selesai cepat.

---

## 2. Akar Masalah `empty summary` & Ketidakcocokan Model Reasoning / Thinking

5. **`maxTokens` terlalu sempit dan model reasoning/thinking tidak dimatikan saat compaction:**
   - `summaryBudgetTokens` dihitung dari `Math.floor(summaryBudgetChars / 4)` (`compaction.ts:1187-1192`), misalnya ~`976` token (window <= 100k / default 4k char) atau ~`1_256` token (window 128k), dan dikirim sebagai `maxTokens` (`compaction.ts:1265`).
   - Compaction memanggil provider dengan `model` aktif sesi tetapi **tidak** menonaktifkan thinking/reasoning:
     - `openai-compat.ts:125-138` mengirim `max_tokens` (~976–1.256) sekaligus `reasoning_effort` (bila dikonfigurasi) tanpa `enable_thinking: false` kecuali env `MINICORE_THINKING=off`.
     - `responses.ts:242-251` mengirim `max_output_tokens` + `reasoning: { effort }`.
     - `anthropic.ts:114-123, 149-154` mengirim `thinking: { type: "adaptive" }` / `legacyBudget` + `max_tokens`.
   - Model reasoning menghabiskan seluruh budget ~1k token untuk token berpikir sebelum menghasilkan `<goal>`, sehingga stream berhenti dengan `finish: "length"` dan teks kosong (`""`) -> memicu retry internal lalu `throw new Error("empty summary")` (`compaction.ts:1371`), atau XML terpotong sebelum `</open>`.
   - Catatan tambahan: `compactWithLlm` memutus stream pada `if (ev.type === "finish") break` (`compaction.ts:1333`), sehingga event `usage` yang dikirim setelah `finish` oleh `openai-compat.ts:233-247` / `anthropic.ts:258-270` terlewat (atribusi usage compaction sering kosong).

---

## 3. Akar Masalah Kegagalan Routing, Env Hijack, dan Konfigurasi

6. **`DEEPSEEK_API_KEY` membajak compaction semua provider dan mem-bypass `router`:**
   - Di `cli/setup.ts:2042-2051`, keberadaan `process.env.DEEPSEEK_API_KEY` memaksa compaction utama memakai `createOpenAICompatProvider` tunggal ke `DEEPSEEK_BASE_URL ?? "https://api.deepseek.com/v1"` dengan `model: "deepseek-chat"` — mengabaikan provider aktif sesi (Anthropic/OpenAI/OpenRouter/lokal), `router` fallback, circuit breaker, OAuth, maupun rate limiter.
   - Jika `DEEPSEEK_API_KEY` kadaluarsa/habis kuota/dibatasi atau `DEEPSEEK_BASE_URL` menunjuk proxy privat (`compaction.ts:1114`: `isPrivateHostWithDns(..., { strict: true, noCache: true })` menolak host privat sebagai `private host rejected` -> `invalid_request`), semua compaction langsung gagal.
   - `createChildCompaction` (`cli/bootstrap/presentation-bridge.ts:394-409`) berbeda perilaku (tidak mengecek `DEEPSEEK_API_KEY`), namun memanggil `getWindow(opts.model)` memakai `opts.model` statis dan `getModel` mengembalikan `provider::model` yang mem-pin router tanpa fallback lintas provider (`router.ts:162-166`).
   - `compactWithLlm` mendeklarasikan `opts.getModel` di tipe (`compaction.ts:1070`), namun `compactionModel` di baris `1232` hanya membaca `opts.model ?? "deepseek-chat"`.

7. **Pin model `"provider::model"` mematikan fallback router saat gangguan:**
   - `router.ts:162-208` melarang fallback lintas provider untuk model dengan prefix `"providerId::modelName"`. Saat `modelRef.current` di-pin lewat `/model`, `router` gagal permanen saat provider tersebut `503`/`rate_limit` meskipun ada provider cadangan yang sehat.

---

## 4. Akar Masalah Validator & Anti-Thrash False Positive

8. **`validateCompactionSummary` menolak ringkasan valid sebagai error terminal (`invalid_request`, 0 retry):**
   - `compactWithLlm` memotong `scrubbedPrefix` secara agresif (`compaction.ts:1139-1178`): pesan user/assistant `250` char, argumen tool `60` char (`head(safeStringify(args), 60)` — path panjang di Windows hampir selalu terpotong sebelum nama file), tool output non-fact `250` char / fact `800` char, lalu `safeHead(..., maxIn)`.
   - Namun `validateCompactionSummary` (`compaction-validate.ts:38-39, 59-63, 108-122`) menolak seluruh ringkasan sebagai `InvalidCompactionSummaryError` (`category = "invalid_request"`) jika menemukan path `(?:src|test|docs)/...` yang tidak muncul utuh di `scrubbedPrefix` dan tidak ada di `join(cwd, path)`:
     - Kasus nyata yang salah ditolak: file rencana yang belum dibuat, file yang dihapus, path di repo/subpaket (`packages/a/src/...` tertangkap sebagai `src/...`), atau path yang terpotong dari `args` (60 char) / `maxIn`.
   - `STRUCTURED_XML_RE = /<goal>[\s\S]*<\/open>/i` (`compaction-validate.ts:54, 84-89`) hanya mengecualikan boilerplate 8 tag XML jika **kedua** `<goal>` dan `</open>` utuh. Bila respons terpotong oleh `maxTokens`, `streamElision` (`compaction.ts:1318`), atau penyelamatan parsial `idle timeout` (`compaction.ts:1349`) sebelum `</open>`, seluruh tag XML dihitung ke `effectiveLen` dan rentan ditolak sebagai `summary-not-shorter-than-input`.
   - `duplicate-previous-context-marker` (`compaction-validate.ts:92-97`) juga dapat menolak ringkasan bila percakapan sendiri mengutip teks `"Previous context ("` / `"Previous context:\n"` lebih dari satu kali.

9. **Bug matematika anti-thrash membuat jalur LLM terkunci 10 menit / 3 turn:**
   - Di `compactAsync` (`compaction.ts:836-874`):
     - `llmCompactionScope` (`compaction.ts:929-952`) menghitung `prefix` dari `rest = messages.slice(1)` (**tidak** menyertakan `prior[0]` ringkasan sebelumnya).
     - Namun `compactWithLlm` (`compaction.ts:1449`) mengembalikan `out = [combined, ...keptTail]`, di mana `combined` adalah gabungan `prior[0] + summary baru`.
     - Akibatnya `scopeBefore` (hanya `prefix`) dibandingkan melawan `scopeAfter` (`[combined]` yang berisi `prior + fresh`), sehingga `tokenProgress` sering negatif. Bila `prefix.length === 1` (satu pesan di depan ekor), `countProgress` juga `0` (`(1 - 1) / 1`).
     - Terjadi `2x` beruntun -> `llmDisabled = true` (`600_000 ms` / `3 turns`), sehingga panggilan berikutnya langsung gagal dengan `"llm compaction disabled after thrash (cooldown)"` (`compaction.ts:752`).
