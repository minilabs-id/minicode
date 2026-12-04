# Rencana Perbaikan Menyeluruh & Mitigasi Risiko (Basis `v0.53.3` / `19ac77b`)

Tanggal: 2026-12-03  
Rujukan evaluasi: [2026-12-03-evaluasi-mendalam-audit.md](2026-12-03-evaluasi-mendalam-audit.md) & [2026-12-03-rencana-eksekusi-sisa-cacat.md](2026-12-03-rencana-eksekusi-sisa-cacat.md)  
Status: **Gelombang A, B, dan C telah dieksekusi & terverifikasi lokal** (`tsc --noEmit`, `bun run lint`, dan 706 uji terarah lintas 53 berkas lulus pasca-edit terakhir); **Gelombang D** tetap ditunda; `bun run gate:fast` menunggu aba-aba pemilik.

---

## 0. Prinsip & Pagar Eksekusi (`AGENTS.md`)

- **Skop sempit per PR:** jangan mencampur perbaikan pesan/bug ke refactor besar atau perubahan UI.
- **Konfirmasi pemilik wajib sebelum coding** untuk item yang menyentuh teks/perilaku terlihat pengguna, metrik turn, skema DB, atau UI (`R1`, `R3`, `R4`, `F-4`, `F-5`, kebijakan `recoveryGeneration` lintas-resume).
- **Guard arsitektur & sumber yang wajib dihormati:**
  - `test/ui-boundary.test.ts` (batas `src/ui/` ↔ `src/` ↔ `cli/` ↔ `#minicore`).
  - `test/p2-architecture-guards.test.ts:725-738` (jumlah tepat panggilan `writeIntent`, `tool.execute`, `persistEffectReceipt` di `verification.ts`, `mcp/server.ts`, `task.ts`) dan `:1022-1057` (`tombstoneDeadRuns`, `resolvePending`).
  - `test/audit-fix-deep-audit-session-policy.test.ts:40-57` (inspeksi sumber `findIdempotentInvocation`).
  - `test/writer-inventory.test.ts:78,207` (plafon direct writer `cli/index.ts` ≤ 38, `cli/commands/exec.ts` ≤ 20).
  - `test/executor-abort-matrix.test.ts` (invariant `A6`: `drained` tetap menunggu batch yang sudah terlanjur jalan saat abort).
  - `test/mcp-resources-prompts.test.ts:182-223` (abort pasca-dispatch MCP `callTool` tetap melempar `McpCallOutcomeUnknownError`).
- **Verifikasi:** per PR cukup `bun x tsc --noEmit` + test terarah. `bun run gate:fast` **hanya** atas aba-aba pemilik.

---

## 1. Peta Gelombang & Urutan Eksekusi

```
Gelombang A (R1..R5 + MCP R1 lock)     ── cepat, risiko rendah–sedang, R1/R3/R4 konfirmasi dulu
   │
   ▼
Gelombang B (State/Recovery + Provider) ── tutup cacat data/rekonsiliasi & multimodal Responses/Anthropic
   │
   ▼
Gelombang C (Cancellation, Trace, Compaction/Memory, QR) ── hardening non-UI dulu, F-4/F-5 setelah sign-off
   │
   ▼
Gelombang D (Opsional / Jangka Panjang) ── dekomposisi cli/setup.ts, vision capability routing, R12
```

---

## 2. Gelombang A — Paket R1–R5 (`2026-12-03-rencana-eksekusi-sisa-cacat.md` + Perluasan R1 MCP)

Seluruh detail PR-1..PR-5 mengikuti [2026-12-03-rencana-eksekusi-sisa-cacat.md](2026-12-03-rencana-eksekusi-sisa-cacat.md), ditambah **satu perbaikan wajib pada R1** yang ditemukan saat riset:

### Tambahan Wajib pada PR-1 (R1) — Cegah Penguncian Permanen `McpHttpTransport`
- **Masalah:** `src/lib/public-http.ts:47-49` melempar `"blocked private host: ... (DNS resolution failed)"` saat DNS gagal, dan `src/mcp/http-transport.ts:186-188` menandai `this.blockedPrivate = true` untuk semua error berawalan `"blocked private host:"` — mengunci server MCP HTTP selamanya akibat gagal DNS sementara.
- **Perbaikan:**
  1. Di `src/lib/public-http.ts`: bedakan `PublicHttpError` (`code: "dns_unresolved" | "private_host_blocked"`). `addresses.length === 0` (`:55`) → `dns_unresolved`; host/IP privat (`isPrivateHost`) → `private_host_blocked` (`"blocked private host: ..."`).
  2. Di `src/mcp/http-transport.ts:185-192`: set `this.blockedPrivate = true` **hanya** jika error adalah `private_host_blocked` (atau pesan `"blocked private host:"` tanpa DNS gagal); untuk `dns_unresolved`, lempar error jaringan biasa tanpa mengunci transport.
- **Test terdampak:** `test/public-http.test.ts:187-210`, `test/web-fetch-dns-failclosed.test.ts:16-39`, `test/ssrf-guard.test.ts`, plus tambah kasus di `test/mcp-http.test.ts` (gagal DNS `ENOTFOUND` tidak menyetel `blockedPrivate` — panggilan berikutnya setelah DNS pulih berhasil).

*(PR-2 = R2 pesan dedup, PR-3 = R5 `web_search`, PR-4 = R3 `TuiHost.onTeardown`, PR-5 = R4 `turn_ledger.ordinal` Opsi A tetap sesuai rencana PR-1..PR-5.)*

---

## 3. Gelombang B — Perbaikan State, Recovery, Rewind & Provider

### B1. Pertahankan Status `UNKNOWN` pada Jalur Kanonik & Perbaiki `resolvePending`
- **File target:** `src/session/verification.ts`, `src/session/journal.ts`
- **Masalah:**
  1. `executeCanonicalInvocation` (`verification.ts:894-915`) menangkap `[TOOL_OUTCOME state=UNKNOWN ...]` dari `bash.ts:603`/`code_run.ts:35` dan memanggil `persistEffectReceipt` (`:529-531`) dengan `"failed"` — padahal mode `"canonical"` melewati `attachMutationJournal` (`journal.ts:1802`), sehingga timeout ambigu hilang setelah `finalizeJournal`. Selain itu `await writer.writeReceipt(...)` di blok `catch` tidak dibungkus guard, berisiko menelan error asli tool.
  2. `resolvePending` (`journal.ts:1163-1188`) menolak menyelesaikan record `"unknown"` karena `isTerminalJournalState` (`:32-36`) memuat `"unknown"`, tidak memakai `withFileLock`, dan menimpa `outcome.note` menjadi `"human-verified:..."` sehingga menghapus `idempotencyKey`.
- **Rencana perbaikan:**
  1. Perluas `EffectReceiptRequest.state` dan `persistEffectReceipt` (`verification.ts:480-531`) agar menerima `"committed" | "failed" | "unknown"` (dan `hasTerminalRecord` di `:513-520` mengenali `"unknown"`).
  2. Di `executeCanonicalInvocation` (`verification.ts:894-915`): parse `parseToolOutcomeTag(error.message)` (ekspor helper murni dari `journal.ts`); bila `state === "UNKNOWN"`, tulis receipt `state: "unknown"` + `uncertainty: "ambiguous-effect"` (bila timeout). Bungkus `writeReceipt` di `catch` agar gagal menulis receipt hanya memanggil `onReceiptLoss` / log tanpa menutupi error tool bila `!durable`, dan hormati `onReceiptLoss` untuk `unknown`.
  3. Di `resolvePending` (`journal.ts:1163-1188`): bungkus dengan `withFileLock`, izinkan resolusi terhadap record `"unknown"` (tolak hanya bila sudah `"committed"` atau `"failed"`), dan **pertahankan** `idempotencyKey` asli pada `outcome.note` (pindahkan keterangan `"human-verified:..."` ke field baru atau `ackSource: "human-resolution"` / `ack`) serta salin `dedup`, `invocationId`, dan `argsHash` dari record awal.
  4. **Jaga guard `p2-architecture-guards.test.ts:725-738`:** tetap gunakan **satu** call `await writer.writeIntent({` dan **satu** `await tool.execute(input, ctx)` di `verification.ts`; `findIdempotentInvocation` tidak diubah bentuk loop-nya (`audit-fix-deep-audit-session-policy.test.ts:40-57`).
- **Test:** `test/p2-verification.test.ts`, `test/audit-fix-hang-and-harness.test.ts`, `test/audit-fix-receipt-failclosed.test.ts`, `test/journal.test.ts`, `test/recovery-idempotency.test.ts`, `test/p2-architecture-guards.test.ts` + kasus baru timeout `bash` di mode kanonik menghasilkan jurnal `"unknown"` dan bertahan setelah `finalizeJournal` + `resolvePending` mempertahankan idempotency lookup.

### B2. `preTargetHash` Best-Effort & Kabel `VerificationMethod` (Fase Lanjutan B1)
- **File target:** `src/session/journal.ts`, `src/session/verification.ts`, `src/tools/evidence.ts`
- **Masalah:** `targetHashesFor` (`journal.ts:336-363`) dilewati di mode `"canonical"`; `reconcileWorkspaceMutationIntent` dan `appendVerificationRecord` tidak punya pemanggil produksi.
- **Rencana perbaikan:**
  1. Ekspor `targetHashesFor` dari `journal.ts` dan isi `preTargetHash` (best-effort, non-throwing, skip file > batas / biner besar, gunakan `ToolContext.cwd`) di `executeCanonicalInvocation` sebelum `writeIntent` (hanya untuk `write_file`/`edit`/`apply_patch`/`delete_file`/`move_file`), lalu `postTargetHash` saat receipt.
  2. Pada `planRecoveryForSession` (`journal.ts:2056-2160`): bila ada `attention` berstatus `"unknown"` atau `"pending"` untuk tool mutasi berkas yang punya `preTargetHash`, jalankan `reconcileWorkspaceMutationIntent` secara read-only untuk melaporkan apakah target berkas sesuai `preTargetHash` atau sudah termutasi sebelum memberi saran ke operator/model.
  3. Untuk `appendVerificationRecord`: biarkan sebagai writer opsional saat `reconcileWorkspaceMutationIntent` / verifier memastikan bukti (tetap patuhi `decideRecovery` membaca `verification` hanya sebagai penanda bukti bila ditambahkan nanti — jaga kompatibilitas test `journal.test.ts`).
- **Test:** `test/p15-phase2-contracts-approval-recovery.test.ts`, `test/recovery-side-effects.test.ts`, `test/p2-architecture-guards.test.ts`.

### B3. Perbaiki `filePlan` Rewind (`"none"`/`null` & `turn_ledger` Orphan) + Ketahanan `recoveryGeneration`
- **File target:** `src/session/rewind.ts`, `src/session/persistence.ts`, `src/session/db/runs.ts`, `cli/setup.ts`
- **Masalah:**
  1. `cli/setup.ts:3512` menormalisasi `"none"` → `null` di `settleSessionTurn`, sedangkan `filePlan()` (`rewind.ts:320`) melempar error `"turn checkpoint unavailable; refusing partial rewind"` jika `turn.checkpointId === null`, memblokir `/undo` pada turn tanpa mutasi berkas!
  2. `tombstoneDeadRuns` (`runs.ts:356-376`) menutup `runs` yang `RUNNING`, tetapi `turn_ledger` berstatus `RUNNING` (`checkpoint_id = NULL`) tetap tertinggal sehingga `filePlan()` juga gagal setelah crash.
  3. `recoveryGeneration` dan `workspaceMutationEpoch` (`cli/setup.ts:2063,2070`) selalu mulai dari `0` setelah `--resume`, berpotensi menabrak key `gen1` yang bertahan di jurnal setelah `sweepJournal`.
- **Rencana perbaikan:**
  1. Di `cli/setup.ts:3512` & `rewind.ts:320`: bedakan **"turn selesai tanpa mutasi berkas (`"none"`)"** dari **"checkpoint hilang karena crash (`checkpoint_id IS NULL` dengan `status === 'RUNNING'`)"**. Simpan `"none"` secara eksplisit di `turn_ledger.checkpoint_id` saat turn selesai tanpa perubahan berkas (atau di `filePlan` izinkan `checkpointId === null` bila `status !== "RUNNING"` dan belum ada mutasi berkas tercatat? Lebih bersih & aman: simpan `"none"` pada turn tanpa mutasi saat settle, dan di `filePlan:320` hanya tolak `status === "RUNNING"` atau `(status === "COMPLETED" && checkpointId === null)` jika memang wajib ada checkpoint; cek test `session-rewind.test.ts:180,284` agar kasus "checkpoint hilang saat ada mutasi" tetap ditolak!).
  2. Di `tombstoneDeadRuns` (atau helper pendamping `tombstoneDeadTurns` yang dipanggil bersamaan di `cli/setup.ts:992`): ubah baris `turn_ledger` berstatus `RUNNING` untuk `run_id` yang di-tombstone menjadi `INTERRUPTED` (`ended_at` tidak disentuh pada `runs` agar invariant `run-foundation.test.ts` utuh). Untuk `/undo` melewati turn yang `INTERRUPTED` tanpa mutasi, `filePlan` mengizinkan jika tidak ada file termutasi di rentang itu atau beri pesan jelas bila ada mutasi tak ber-checkpoint.
  3. **Seed `recoveryGeneration` pasca-resume (perlu konfirmasi pemilik):** seed `recoveryGeneration` dari `MAX(ordinal)` `turn_ledger` (atau jumlah run/generation tersimpan di `sessions`) alih-alih `0`, sehingga key `genN` tidak pernah mengulang `gen1` setelah `--resume`. (Tidak menyentuh skema DB jika memakai `MAX(ordinal)` `turn_ledger`.)
  4. **Guard `rewind.ts:499-540`:** tulis `pending.json` (fase `"prepared"`) **sebelum** `branchSession` / `saveCheckpointManifest` sehingga `recoverRewindWorkspace` (`:426-462`) bisa membersihkan sesi/manifest `rewind_*` yatim jika proses mati di tengah rewind.
- **Test:** `test/session-rewind.test.ts`, `test/audit-fix-kernel-rewind-lock.test.ts`, `test/run-foundation.test.ts`, `test/session-epoch.test.ts`, `test/p2-daemon-recovery.test.ts`, plus test baru rewind melewati turn tanpa mutasi berkas (`"none"`), tombstone `turn_ledger`, dan collision `gen1` pasca-`--resume`.

### B4. Perbaikan Provider Serialization & `Retry-After` (`responses.ts`, `anthropic.ts`)
- **File target:** `src/providers/responses.ts`, `src/providers/anthropic.ts`
- **Masalah:**
  1. `responses.ts:110` menjalankan `JSON.stringify(m.content ?? null)` untuk pesan `user` & `assistant` (memecah `ContentPart[]` multimodal menjadi JSON string, dan mengubah `assistant` ber-`content: []`/`null` menjadi `"[]"`/`"null"`).
  2. `responses.ts:275-282` mem-parse `retry-after` dengan `Number(retryAfter) * 1000` (abaikan HTTP-date, tak ada batas `RETRY_AFTER_MAX_MS`, terima angka negatif).
  3. `anthropic.ts:563-579` (`toContent`) tidak menjaga non-array/`Uint8Array` dan tak memakai fallback `sniffImageMime(p.data)` di `user`; `:464-466` mendorong blok `{ type: "text", text: "" }` kosong pada `assistant` yang ditolak Anthropic HTTP 400.
- **Rencana perbaikan:**
  1. Di `responses.ts:109-138`: ekstrak helper konversi `ContentPart[]` untuk `user` menjadi `input_text` / `input_image` (mengikuti logika mime + base64 yang sama dengan `toolOutput`), dan lewati push pesan `assistant` kosong bila `content` adalah `null`, `undefined`, `""`, atau `[]` saat `toolCalls` ada.
  2. Di `responses.ts:274-283`: gunakan `parseRetryAfterMs(headers.get("retry-after"))` yang sudah ada di `src/providers/sse-bounds.ts:199-212` (mengembalikan `undefined` untuk negatif/NaN dan men-cap di `LIMITS.RETRY_AFTER_MAX_MS`). Samakan juga deteksi overflow `input is too long` di `responses.ts:297-298`.
  3. Di `anthropic.ts:464-466` & `:563-579`: skip part teks kosong (`if (p.type === "text" && p.text.length > 0)`), tambahkan guard `Array.isArray` + fallback `sniffImageMime(p.data)` pada `toContent`.
- **Test:** `test/providers-p11.test.ts`, `test/context-audit.test.ts`, `test/providers.test.ts`, `test/prompt-caching.test.ts`, `test/vision-content-parts.test.ts`, `test/router-image.test.ts`, plus kasus baru multimodal `user` di `responses.ts` & `Retry-After` HTTP-date/negatif.

---

## 4. Gelombang C — Cancellation, Observability, Compaction/Memory & QR Residu

### C1. Tutup Kebocoran Cancellation (`exec.ts`, `index.ts`, `tui.ts`/`mentions.ts`, `mcp`, `executor.ts`)
- **Perbaikan non-UI (aman tanpa ubah tampilan):**
  1. **`cli/commands/exec.ts` & `cli/index.ts` (one-shot):** pasang handler `SIGINT`/`SIGTERM`/`SIGHUP` yang men-trigger `AbortController` bersama, meneruskan `signal` ke `expandMentions` & `runPromptWithVerify`, memutus loop `autoContinue`/`autonomous` saat abort, memastikan `ctx.close()` dipanggil tepat sekali sebelum exit (kode `130`/`143`/`129`), melepas listener di `finally`, dan **tidak menambah** `process.std*.write`/`console.*` baru (patuhi plafon `test/writer-inventory.test.ts`).
  2. **`src/app/mentions.ts` & `cli/tui.ts`:** tambahkan parameter opsional `signal?: AbortSignal` ke `expandMentions(line, cwd, signal?)` (cek `signal?.throwIfAborted()` sebelum tiap iterasi file). Di `cli/tui.ts:1630-1643` (`runTurnOnce`), buat `ctrl = new AbortController()` & set `abort = ctrl` **sebelum** `await expandMentions(..., ctrl.signal)`. Di `submit` steer (`:2504-2558`), gunakan controller abort turn/steer dan tangani error abort dengan tenang (decrement `pendingMentionSteers`, jangan `pushError` mentah ke transkrip).
  3. **`src/mcp/transport.ts:134-140` & `src/mcp/http-transport.ts:170-192`:** saat `signal` membatalkan request yang sudah dikirim (`id` sudah dialokasikan dan transport belum closed/blockedPrivate), kirim best-effort `this.notify("notifications/cancelled", { requestId: id, reason: "aborted" })` (telan error notify agar tidak menutupi penolakan abort), sambil **tetap menjaga** `McpConnection.callTool` melempar `McpCallOutcomeUnknownError` (`test/mcp-resources-prompts.test.ts:182-223`).
  4. **`src/policy/executor.ts:336`:** cek `if (deps.signal.aborted) throw abortError(deps.signal)` di awal callback `drained.then(...)` sebelum masuk `runBatch`, sehingga batch yang sudah dibatalkan saat antre tidak menyentuh registry/permission — sambil **tetap mempertahankan** `drained = running.then(...)` untuk invariant `A6` (`test/executor-abort-matrix.test.ts`).
- **Test:** `test/exec-json-envelope.test.ts`, `test/cli-session.test.ts`, `test/writer-inventory.test.ts`, `test/file-mention.test.ts` (tambah kasus abort), `test/mcp-server.test.ts` + `test/mcp-resources-prompts.test.ts`, `test/executor-abort.test.ts`, `test/executor-abort-matrix.test.ts`.

### C2. Korelasi Causal Trace (`StepTrace` / `RunTrace`)
- **File target:** `src/telemetry/trace.ts`, `cli/setup.ts`, `cli/index.ts`
- **Rencana perbaikan:**
  1. Tambahkan field opsional backward-compatible pada `StepTrace` (`runId?: string`, `toolCallId?: string`, `childSessionId?: string`) dan `RunTrace` (`runId?: string`, `bootId?: string`).
  2. Teruskan `runId` (dari `currentRunId`), `toolCallId`, dan `forwardedChild.sessionId` di `cli/setup.ts:2681-2750` serta `buildGateToolTraceRows` (`trace.ts:171-223`); teruskan `runId`, `bootId`, dan `cost` (pada cabang error) di `cli/index.ts:779-823`.
  3. Pertahankan `sessionId` tetap milik parent agar `purgeSessionTraces` dan `test/telemetry-privacy.test.ts` tetap kompatibel.
- **Test:** `test/trace.test.ts`, `test/trace-gate-rows.test.ts`, `test/telemetry-privacy.test.ts`, `test/harness-p1.test.ts`.

### C3. Pelestarian Constraint Compaction & Sinkronisasi Supersesi `MEMORY.md`
- **File target:** `src/session/context-selector.ts`, `src/policy/compaction.ts`, `src/memory/vector.ts`
- **Rencana perbaikan:**
  1. **`context-selector.ts:396-415`:** pada `summary-plus-tail`, jika `summaryText` berstruktur XML (`<goal>...</goal>...<open>...</open>`), jangan memotong dari kepala dengan `summaryText.slice(summaryText.length - keep)` (yang membuang `<goal>`/`<steering>`). Pertahankan blok kepala wajib (`<goal>`, `<steering>`, `<decisions>`) dan pangkas dari bagian tengah/bawah (`<observations>`, `<files>`) atau jaga kepala sebelum memotong ekor dengan penanda elisi yang rapi.
  2. **`compaction.ts:269-289, 501-533, 969-999`:** pada pemotongan ringkasan XML ber-budget ketat (`boundSummary` / `fitSummaryToTokenBudget`), lindungi `<goal>`/`<steering>`/`<open>` dan pangkas dari `<observations>`/`<files>` lebih dulu (fallback ke `slice` bila bukan XML), serta tutup tag XML yang terpotong agar `validateCompactionSummary` (`STRUCTURED_XML_RE`) tetap konsisten. Di `composeBoundedSummary`, sisakan porsi minimum terproteksi untuk `<goal>`/`<steering>` dari `prior` selama anggaran cukup agar constraint awal tidak hilang total lintas siklus.
  3. **`vector.ts:823` (`addMemory`):** bila `opts?.supersedesId` diberikan dan transaksi berhasil, panggil `syncMemoryFileToSupersession` (di bawah `withMemLock`, setelah commit DB) secara konsisten seperti `supersedeMemory`, sehingga pemanggil `addMemory` di luar `write_memory` tidak meninggalkan baris usang di `.minicode/MEMORY.md` (hindari duplikasi penghapusan antara `vector.ts` dan `src/tools/memory.ts:288-293` dengan menyatukan jalur di satu helper).
- **Test:** `test/context-selector.test.ts`, `test/context-selector-resume.test.ts`, `test/compaction.test.ts`, `test/compaction-fidelity.test.ts`, `test/compaction-limits.test.ts`, `test/p20-phase8-supersession-mcp-pin-and-tasksync.test.ts`, `test/memory-consistency.test.ts`.

### C4. Penutupan Sisa Item QR (`F-3`, `F-4`, `F-5`, `F-8`, `F-9`, `F-10`)
- **Non-UI (bisa langsung dikerjakan bersama C1–C3):**
  - **F-8 (`src/app/session.ts:88-91`):** ganti dirty check panjang array dengan pengecekan revisi/identitas (mis. bandingkan set/urutan nama tool atau counter revisi dari `syncVisible` di `src/app/tool-layer.ts:183-204`). Test: `test/audit-fix-governance.test.ts` (tambah kasus ganti isi array dengan panjang sama).
  - **F-10 (`src/telemetry/trace.ts:273-278`):** pindahkan `chmodDone.add(file)` ke **setelah** `await chmod(file, 0o600)` berhasil (jangan menandai sukses jika `catch` tertangkap), dan bersihkan entri `chmodDone` saat `rotateFileUnlocked` mengganti berkas baru. Test: `test/telemetry-rotation.test.ts`, `test/trace.test.ts`.
  - **F-3 (`src/session/shadow-git.ts:71-91`):** gunakan `gitDir(cwd)` (atau baca pointer `gitdir:` bila `.git` adalah file) di `gitConfigStamp` sehingga linked worktree ikut terdeteksi `[include]`/`config.worktree`. Test: `test/shadow-git.test.ts`.
  - **F-9 (`src/daemon/discovery.ts:125-155`):** tambahkan sweep best-effort `.tmp` basi (> grace period / PID mati) di `.minicode/` saat `writeEndpoint` / `discover` / `clearDiscovery`. Test: `test/daemon-discovery.test.ts`.
- **UI (wajib konfirmasi pemilik lebih dulu sebelum coding):**
  - **F-4 (`src/ui/approval/prompt.ts:242-250, 543-563`):** bedakan cancel karena idle timer (`reason: "idle"`) dari Esc user (`reason: "user"`) agar pesan/audit tidak salah menyalahkan user. (Tetap jaga `src/ui/` tidak mengimpor `src/policy/`.)
  - **F-5 (`src/ui/approval/prompt.ts:449-462`):** tambah toggle detail penuh (mis. `d`) pada `readModalInput` ketika pratinjau terpotong oleh `maxPreviewLines`.

---

## 5. Gelombang D — Item Terpisah / Ditunda (Butuh Keputusan Terpisah)

Tidak dicampur ke PR Gelombang A–C:
1. **Dekomposisi `cli/setup.ts` (4.670 baris):** pisah bertahap hanya jika benar-benar dibutuhkan (mis. modul `cli/setup-persistence.ts`, `cli/setup-verify.ts`, `cli/setup-recovery.ts`) tanpa mengubah DI boundary (`test/ui-boundary.test.ts`).
2. **Wiring `visionCapabilityFor` + 8 MB media budget + fallback 400 non-vision (`src/providers/vision.ts`, `router.ts`):** sambungkan `visionCapabilityFor(modelId, providerKind)` ke `router.ts`, terapkan cap total media 8 MB per request (evict gambar tertua menjadi descriptor), dan pertimbangkan fallback retry tanpa gambar pada HTTP 400 vision.
3. **Early microcompact relatif & R12 non-function-calling:** tunggu benchmark offline dan keputusan roadmap pemilik.

---

## 6. Matriks Risiko & Mitigasi

| Area / PR | Risiko Regresi | Peluang | Dampak | Mitigasi Teknis | Rollback |
|---|---|---:|---:|---|---|
| **R1 + `McpHttpTransport`** | Konsumen/test lama mencocokkan string `"blocked private host"` untuk DNS gagal | Tinggi | Sedang | Pertahankan `"blocked private host"` untuk IP/host privat asli; perbarui test DNS secara eksplisit; pertahankan fail-closed pada semua gagal lookup | Revert 1 commit; tidak ada perubahan data/DB |
| **R3 + `turn_ledger` tombstone** | Sinyal dipanggil ganda dengan `close()`, atau `tombstoneDeadRuns` mengubah `ended_at` yang diuji `run-foundation.test.ts` | Sedang | Tinggi | Guard `currentRunId === null` di `finalizeRunOnSignal` & `close()`; jangan sentuh `ended_at` pada `runs`; hanya tutup `turn_ledger` `RUNNING` | Revert hook `onTeardown` + tombstone `turn_ledger` |
| **R4 + `filePlan` `"none"`** | Gap `turn_idx` memengaruhi rewind legacy, atau `filePlan` meloloskan turn bermutasi tanpa checkpoint | Sedang | Tinggi | Jangan loloskan `checkpointId === null` bila `turn.status === "COMPLETED"` tanpa penanda `"none"`; uji kedua skenario di `session-rewind.test.ts` | Revert ke counter lama (tanpa ubah skema DB) |
| **B1 (`UNKNOWN` + `resolvePending`)** | Melanggar `p2-architecture-guards` (jumlah `writeIntent`/`tool.execute`) atau `audit-fix-deep-audit-session-policy`; `sweepJournal` menghapus key | Sedang | Tinggi | Tetap pakai **1** `writeIntent` + **1** `tool.execute`; simpan `idempotencyKey` di `outcome.note` saat `resolvePending`; jalankan `p2-architecture-guards` & `journal.test.ts` | Revert perubahan `verification.ts`/`journal.ts` |
| **B4 (`responses.ts` / `anthropic.ts`)** | Memecah format `previous_response_id` / ordering item Responses API atau `cache_control` Anthropic | Sedang | Tinggi | Uji wire `context-audit.test.ts`, `providers-p11.test.ts`, `prompt-caching.test.ts`, `anthropic-image-cap.test.ts`; hanya ubah cabang `ContentPart[]` & `Retry-After` | Revert mapper `toResponsesInput` / `toContent` |
| **C1 (`exec` / `mentions` / `mcp` / `executor`)** | Melebihi budget `writer-inventory.test.ts`, memecah invariant `A6` `executor-abort-matrix`, atau menghilangkan `McpCallOutcomeUnknownError` | Sedang | Tinggi | Jangan tambah `console.*`/`std*.write`; pertahankan `drained` untuk batch berjalan (`A6`); pertahankan `McpCallOutcomeUnknownError`; notify cancel fire-and-forget | Revert per komponen independen |
| **C3 (Compaction / `MEMORY.md`)** | Pemotongan XML salah membuang info penting atau merusak test batas token ketat | Sedang | Sedang | Fallback ke slice lama untuk non-XML; pastikan panjang akhir tetap ≤ `budgetTokens` / `maxChars`; uji `compaction-limits.test.ts` | Revert helper trim XML |
| **C4 (`F-4` / `F-5` UI approval)** | Mengubah tampilan modal tanpa sign-off atau melanggar `ui-boundary.test.ts` | Rendah | Sedang | **Tahan sampai konfirmasi pemilik**; jangan impor `src/policy/` dari `src/ui/approval/prompt.ts`; jaga `canRenderModal`/`dialogBox` | Revert PR UI |

---

## 7. Keputusan Pemilik yang Dibutuhkan Sebelum Eksekusi

1. **Gelombang A (R1/R3/R4/R5):** konfirmasi teks error baru R1 (`"dns resolution failed"` vs `"blocked private host"`), `TuiHost.onTeardown` R3, **Opsi A** ledger-first R4, dan apakah R5 perlu cap waktu total rantai keyless.
2. **Gelombang B (`recoveryGeneration`):** setuju men-seed `recoveryGeneration` pasca-`--resume` dari `MAX(ordinal)` `turn_ledger` agar tidak bentrok `gen1`?
3. **Gelombang C (`F-4` / `F-5` UI approval):** setuju membedakan pesan cancel idle vs Esc user (`F-4`) dan menambah tombol toggle detail (`F-5`) di modal approval?
4. **Gelombang D:** apakah wiring `visionCapabilityFor` + 8 MB media budget masuk target rilis dekat, atau tetap ditunda?
