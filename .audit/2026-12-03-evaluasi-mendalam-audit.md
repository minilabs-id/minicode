# Evaluasi Mendalam: `catatan audit sekilas.txt` & Seluruh `.audit/` (Basis `v0.53.3` / `19ac77b`)

Tanggal: 2026-12-03  
Sifat: audit baca-saja terhadap kode sumber aktif (`src/`, `cli/`, `vendor/minicore/`), **tanpa perubahan kode runtime** dan **tanpa menjalankan `gate:fast`**.  
Rujukan: `d:\Download\catatan audit sekilas.txt`, seluruh 16 berkas di `.audit/`, serta verifikasi langsung kode `19ac77b`.

---

## 0. Ringkasan Eksekutif

1. **`catatan audit sekilas.txt` akurat pada gejala makro, tetapi belum membaca subsistem yang sudah ada.** Sebagian besar fondasi yang dikira hilang (*authoritative ledger*, *execution identity*, `TriggerCoordinator`, *memory provenance*, *compaction validation*) sebenarnya sudah dibangun. Namun, audit mendalam justru membuktikan **celah nyata yang lebih spesifik** pada rekonsiliasi status `UNKNOWN`, *resume* `idempotencyKey`, propagasi pembatalan, korelasi *trace*, pemotongan konteks saat kompaksi/*resume*, dan kontrak provider `responses`.
2. **Item `.audit/` terbagi tegas:**
   - **Sudah masuk rilis `v0.50.0`–`v0.53.3`:** temuan hardening `2026-11-24`, P0/P1/Wave-3 stabilitas `2026-11-26`, sebagian besar R1–R10 sesi `56136f35`, dan PR-0..PR-5 blob/image.
   - **Terbukti masih terbuka di `19ac77b`:** **R1–R5** (`2026-12-02-sisa-cacat-v0533.md`), **F-4/F-5/F-8** + sisa **F-3/F-9/F-10** (`QR-REMEDIATION-PLAN.md`), item gambar/konteks yang ditunda (`2026-12-02-rencana-perbaikan-risiko-residu.md`), serta **temuan baru hasil audit kode langsung** pada Bagian 1–7 di bawah.

---

## 1. Evaluasi 7 Area `catatan audit sekilas.txt` Terhadap Kode Nyata

### Area 1 — State Consistency
- **Yang sudah ada & kuat:**
  - Pemisahan otoritas sudah eksplisit: `TaskStore` (`src/task/store.ts:19-26`, `tasks.db`) untuk tugas; `sessions.db` (`messages`/`threads`, `runs` dengan index unik parsial `udx_runs_single_running` di `src/session/db/schema.ts:454`, `turn_ledger`, `turns`) untuk sesi; `SESSION_JOURNAL_AUTHORITY = "canonical_recovery_ledger"` (`src/session/journal.ts:25`, JSONL per sesi) untuk komitmen mutasi; `EXECUTION_JOURNAL_AUTHORITY = "diagnostic_audit_projection"` (`src/runtime/execution-journal.ts:54-81`) hanya sebagai proyeksi forensik; `history_projections` sebagai cache derived (`src/session/context-projection.ts:13-28`).
- **Temuan nyata yang masih terbuka:**
  1. **R4 (`turns.turn_idx` vs `turn_ledger.ordinal`):** `turns.turn_idx` 0-based naik hanya saat `saveSession` mendeteksi `usage && changed` (`src/session/persistence.ts:1010-1026`), sedangkan `turn_ledger.ordinal` 1-based naik di awal setiap turn (`cli/setup.ts:3438`). Turn gagal sebelum mengubah histori menggeser kedua sumbu; turn gagal/interrupted dengan pesan parsial menaikkan `turns.turn_idx` tetapi tidak menaikkan `session.state.turnCount` (`src/session/checkpoint.ts:687`). Ini merusak `loadSessionUsageSummary().turnCount` (`persistence.ts:1942`), pengecekan `persistedTurns.includes(turn)` di `decideRecovery` (`journal.ts:1628-1632`), dan filter rewind legacy (`persistence.ts:3989`).
  2. **R3 + `turn_ledger` menggantung:** Sinyal `SIGTERM`/`SIGHUP` di TUI (`src/ui/tui/app.ts:686-702`) meninggalkan `runs` berstatus `RUNNING` dan `turn_ledger` berstatus `RUNNING` (`checkpoint_id = NULL`). Saat startup berikutnya, `tombstoneDeadRuns` (`cli/setup.ts:992`, `src/session/db/runs.ts:356-376`) menutup `runs`, **tetapi `turn_ledger` yang `RUNNING` tidak pernah di-tombstone**, sehingga `filePlan()` (`src/session/rewind.ts:320`) menolak `/undo` lintas turn yang pernah crash (`"turn checkpoint unavailable; refusing partial rewind"`).
  3. **Transisi lintas-penyimpan tidak atomik:**
     - `finalizeTurnCheckpoint()` dan `settleSessionTurn()` (`cli/setup.ts:3494-3540`) berjalan di `finally` `runPromptWithVerifyImpl` **sebelum** `persistCurrent()` (`saveSession` + `finalizeJournal`) di `cli/tui.ts:1763` / `cli/index.ts:752`. Crash di antara keduanya menyisakan `turn_ledger = COMPLETED`, `runs = RUNNING`, dan `messages` belum tersimpan.
     - `checkpoint.ts:751-836` memisahkan restore file, `appendUndoMarker`, dan `saveCheckpointManifest`.
     - `rewind.ts:499-540` menulis `branchSession` dan manifest sebelum `pending.json`, sehingga crash sebelum baris 540 meninggalkan sesi/manifest `rewind_*` yatim yang tak dibersihkan `recoverRewindWorkspace` (`:426-462`).
     - `deleteSessionCompletely` (`persistence.ts:3679-3823`) menjembatani `tasks.db`, `sessions.db`, dan penghapusan file tanpa transaksi lintas-DB.

### Area 2 — Crash Recovery & Execution Reliability
- **Yang sudah ada & kuat:**
  - Identitas sudah kaya: `session_id`, `sessionIncarnation`, `task_id` (`revision`, `exec_generation`, `attempt_generation`), `runId`, `turn_ledger.ordinal`, `writer_epoch`, `invocationId` (`inv:<sid>:<tid>:t<turn>:s<seq>:<locatorHash>:<nonce>` di `src/session/verification.ts:125-162`), dan `idempotencyKey` (`productionIdempotencyKey` di `cli/setup.ts:738-749`).
  - `findIdempotentInvocation` (`verification.ts:675-757`), `classifyContinuity` (`src/task/continuity.ts:98-156`), `isRedispatchAllowed` (`src/runtime/recovery-safety.ts:35-58`), dan `planRecoveryForSession`/`decideRecovery` (`journal.ts:1483-1674, 2056-2160`) sudah menerapkan prinsip fail-closed untuk state ambigu.
- **Temuan nyata yang masih terbuka:**
  1. **`[TOOL_OUTCOME state=UNKNOWN ...]` turun kasta diam-diam menjadi `"failed"` di produksi:** `bash.ts:603` dan `code_run.ts:35` menandai timeout sebagai `state=UNKNOWN`. Namun di produksi (`cli/setup.ts:2084, 2465`, `src/app/tool-layer.ts:175, 207`) mode bukti adalah `"canonical"`, sehingga `attachMutationJournal` (`journal.ts:1798-1802, 1849-1850`, satu-satunya pemanggil `parseToolOutcomeTag`) melewatkan tool tersebut. `executeCanonicalInvocation` (`verification.ts:894-914`) lalu memanggil `persistEffectReceipt` (`:529-531`) yang hanya menerima `"committed" | "failed"`. Begitu `finalizeJournal` berjalan, `decideRecovery` (`journal.ts:1589-1592`) menekan status `failed` dan **menyembunyikan timeout ambigu saat `--resume`**.
  2. **`preTargetHash`/`postTargetHash`, `reconcileWorkspaceMutationIntent`, dan `VerificationMethod` terputus dari produksi:** `targetHashesFor` hanya dipanggil di `attachMutationJournal` (no-op di mode `"canonical"`); `persistEffectIntent` (`verification.ts:218-264`) tidak pernah mengisinya. `verifyFilesystemEffect`, `verifyGitCommit`, `recordVerifierOutcome`, `recordExternalVerification` (`verification.ts:1051-1271`), `appendVerificationRecord` (`journal.ts:928`), dan `reconcileWorkspaceMutationIntent` (`journal.ts:386-503`) tidak memiliki pemanggil produksi di `src/`/`cli/`, dan `decideRecovery` (`journal.ts:1494`) melewatkan record `kind === "verification"`.
  3. **`recoveryGeneration` & `workspaceMutationEpoch` hanya hidup di RAM (`cli/setup.ts:2063, 2070, 2077, 3193`):** Keduanya mulai dari `0` setiap start/`--resume`. Prompt pertama setelah `--resume` memakai `gen1`, yang dapat bertabrakan dengan record terminal `dedup === true` dari proses sebelumnya (`sweepJournal` di `journal.ts:1107-1108`) dan memicu `IdempotentDuplicateError`.
  4. **R2 (`verification.ts:734-746`) & `resolvePending` (`journal.ts:1163-1188`):** Pesan dedup masih menyuruh `"retry with a new key"` yang tak bisa dilakukan model; sementara `resolvePending` menimpa `outcome.note` menjadi `"human-verified:..."` sehingga menghilangkan `idempotencyKey` asli saat lookup maupun sesudah `sweepJournal` (`journal.ts:1103`).
  5. **`CanonicalScope` tanpa `getTurnIndex` & `pending_tool_ids` tanpa `invocationId`:** `executeCanonicalInvocation` (`verification.ts:859-860`) jatuh ke `state.turnCount` (turn gagal/retry memakai nomor turn yang sama); `runs.pending_tool_ids` (`src/session/pending-tools.ts:73-85`) menyimpan provider `call.id`, bukan `invocationId`.

### Area 3 — Agent Orchestration & Cancellation Propagation
- **Yang sudah ada & kuat:**
  - `TriggerCoordinator` (`src/task/trigger.ts:151-226`) sudah memiliki semantik coalescing (`COALESCED` saat `inFlight`/`active`), batas drain loop (`maxDrainCycles`), dan penolakan saat berhenti (`REFUSED_NOT_RUNNING`). `Scheduler` (`src/task/scheduler.ts:332-1132`) memeriksa `sessionIncarnation`, `authority`, dan menolak `start()` setelah `"STOPPED"`.
  - Jalur abort interaktif (`Esc`/`Ctrl+C`/`SIGINT`) sudah terpropagasi baik dari `TuiApp` → `CliSession` → kernel `withAbort` → `parallelExecutor` → `bash` (`killProcessTree`), `grep` (`SIGTERM`/`SIGKILL`), `git` (`killProcessTree`), `web_fetch`, dan `delegate_task` (`Pool` + child run settle).
- **Temuan nyata yang masih terbuka:**
  1. **R3 & ketiadaan signal handler di `exec`/one-shot:** `TuiApp` `SIGTERM`/`SIGHUP` (`src/ui/tui/app.ts:686-702`) langsung `process.exit()` tanpa `host.abort()` dan tanpa `ctx.close()` (`cli/tui.ts:2837`). Di mode `exec`/one-shot (`cli/index.ts`, `cli/commands/exec.ts`), handler `SIGINT`/`SIGTERM`/`SIGHUP` tidak dipasang sama sekali.
  2. **Celah pembatalan saat turn aktif:**
     - `expandMentions` (`cli/tui.ts:1630-1638, 2504-2559`) berjalan tanpa `AbortSignal` sebelum `abort = ctrl` di-assign.
     - MCP stdio (`src/mcp/client.ts:361-362, 666-688`) menolak waiter saat abort tetapi tidak mengirim `notifications/cancelled` ke server.
     - LSP (`src/tools/lsp.ts:36-51`, `src/lsp/client.ts:411-440`) hanya membungkus promise dengan `raceAbort`, membiarkan request JSON-RPC berjalan sampai timeout.
     - `read_file` non-paged (`src/tools/read_file.ts:206`), `grepSingleFile` (`src/tools/grep.ts:274-314`), dan tahap pasca-verify (`cli/setup.ts:2975-3081`) tidak mengecek `signal`.
     - `parallelExecutor` (`src/policy/executor.ts:325, 336-352`) membuka turn lewat `Promise.race`, tetapi antrean `drained` tetap menunggu `Promise.allSettled(workers)` jika ada tool yang mengabaikan `signal`.

### Area 4 — Observability & Traceability
- **Yang sudah ada & kuat:**
  - `step-traces.jsonl` (`src/telemetry/trace.ts`, `cli/setup.ts:2690-2749`) sudah mencatat gate denial (`buildGateToolTraceRows`), `denyReasonOf`, dan `requestInputTokens`; `PresentationEvent` + `reducer.ts` merekonstruksi `tool.denied`, `tool.failed`, `approval.*`, `verification.observed`, `consequence.decided`, dan `denialReasons` per turn.
- **Temuan nyata yang masih terbuka:**
  1. **Korelasi ID terputus lintas subsistem:** `sessionId` adalah satu-satunya ID bersama yang konsisten. `RunTrace` dan `StepTrace` (`src/telemetry/trace.ts:34-83`) tidak memiliki `runId`, `turnId`, `taskId`, `invocationId`, `toolCallId`, maupun `executionId` (dan `RunTrace` tidak ditulis per turn REPL). `ExecutionJournal` (`src/runtime/execution-journal.ts:418-441`) tidak memiliki kolom kelas satu untuk `sessionId`/`runId`/`turnId`/`taskId`. `PresentationAdapter` (`src/presentation/adapter.ts:565-589`) membuat `executionId` acak per event, sementara field M1 `executionId` di `session/journal.ts:151-164` sudah deprecated dan tak diisi. `SchedulerObservability` (`src/task/scheduler-observability.ts:68-105`) hanya di memori dan tanpa `sessionId`/`runId`/`turnId`.
  2. **R1 & R5 merusak klasifikasi kegagalan:** R1 (`src/lib/public-http.ts:47-49`) melabeli gagal DNS sebagai `"blocked private host"`; R5 (`src/tools/web_search.ts:892-895`) menyarankan API key berbayar saat jaringan mati.
  3. **Taksonomi kegagalan terfragmentasi & retry turn tak ter-trace:** Retry turn/provider hanya dicatat ke `stderr` (`cli/setup.ts:3269-3277`), bukan `StepTrace`/`DomainEvent`; `StepTrace` tidak punya kategori kegagalan seragam (context/persistence/model/provider).

### Area 5 — Context Management, Compaction & Memory
- **Yang sudah ada & kuat:**
  - Kontrak XML 8-bagian terurut (`<goal>`, `<steering>`, `<decisions>`, ... `<open>`) di `src/policy/compaction.ts:1151-1175`, pelestarian `FACT_TOOLS` 800-char di `mechanicalKeepResults`, validasi path anti-halusinasi & scrub di `compaction-validate.ts:71-138`, dual-buffer `[RUNTIME_STATE_HEADER]` (`src/session/runtime-header.ts:52-124`), serta provenance + `validation_status` + `supersedeMemory` + `reconcileMemoryStores` di `src/memory/vector.ts`.
- **Temuan nyata yang masih terbuka:**
  1. **Hilangnya constraint di compaction & resume:**
     - `validateCompactionSummary` (`compaction-validate.ts:135-136`) sengaja **tidak** memvalidasi struktur tag XML (`<steering>`/`<decisions>` bisa hilang tanpa ditolak).
     - `boundSummary`/`fitSummaryToTokenBudget` (`compaction.ts:269-289, 501-533`) memotong dari **ekor** (berisiko membuang `<open>`/`<tasks>`), sedangkan `selectContext` (`src/session/context-selector.ts:399-415`) memotong ringkasan proyeksi panjang dari **kepala** (`slice(length - keep)` — berisiko membuang `<goal>`/`<steering>`).
     - `composeBoundedSummary` (`compaction.ts:969-999`) memotong/menggugurkan `prior` saat `priorBudget <= 0` lintas siklus kompaksi berulang; `collectOperationalState` (`runtime-header.ts:198-217`) tidak mengisi `goalSummary`/`completedMilestones`/`failedApproaches`.
  2. **Asimetri supersesi file memori:** `supersedeMemory` memanggil `syncMemoryFileToSupersession` (`src/memory/vector.ts:1083-1101`) untuk menghapus baris lama di `.minicode/MEMORY.md`, **tetapi `addMemory(..., { supersedesId })` (`write_memory`) tidak memanggilnya** sehingga baris lama tetap tertinggal di `MEMORY.md` sampai `reconcileMemoryStores` berjalan.

### Area 6 — External Integration & Dependency Reliability
- **Yang sudah ada & kuat:** Nol dependensi npm runtime (`package.json:82`), `TOOL_CONTRACTS` terpusat (`src/policy/tool-contract.ts`), `router.ts` fallback antar-provider dengan guard `!hasYieldedContent` dan penyesuaian `effective-model`, MCP stdio + Streamable HTTP dengan schema pinning, serta LSP multi-root + rollback transaksional `lsp_rename`.
- **Temuan nyata yang masih terbuka:**
  1. **Efek domino R1 pada MCP HTTP:** `McpHttpTransport.request` (`src/mcp/http-transport.ts:186-188`) menandai `this.blockedPrivate = true` permanen bila error diawali `"blocked private host:"` — sehingga gagal DNS sementara dari `public-http.ts:47-49` mengunci server MCP HTTP untuk sisa sesi.
  2. **Responses API memecah pesan multimodal `user`/`assistant` (`src/providers/responses.ts:110, 136`):** `toResponsesInput` mendukung gambar di hasil `tool`, tetapi menjalankan `JSON.stringify(m.content ?? null)` untuk pesan `user`/`assistant`, sehingga `ContentPart[]` multimodal berubah menjadi string JSON.
  3. **Inkonsistensi antar-provider:** `anthropic.ts:574` tidak punya fallback `sniffImageMime` pada part `user`; `responses.ts:277` hanya mem-parse `Retry-After` angka (bukan HTTP-date); deteksi context-overflow berbeda syarat status/pola antara `openai-compat.ts:682-691`, `anthropic.ts:607-620`, dan `responses.ts:297-298`; `openai-compat.ts:655-657` menelan error parse JSON SSE.
  4. **Celah kontrak & urutan gate tool:** `runCall` (`vendor/minicore/src/core/executor.ts:68-88`) memeriksa permission sebelum `validateArgs`; `coerceToolArgs` hanya berjalan di `dynamicProvider.stream` (`src/app/session.ts:1351`), sehingga MCP server/daemon tidak mendapat koersi; `serializeContent` (`executor.ts:179`) memotong part teks multimodal dengan `.slice(0, remain)` mentah (berisiko memotong surrogate).
  5. **Seam `visionCapabilityFor` (`src/providers/vision.ts:40-68`) belum tersambung:** hanya `defaultVisionCapability()` yang dipanggil oleh `read_image.ts:190`; `router.ts` dan seluruh adapter provider belum mengonsumsinya (dan belum ada 8 MB request media budget maupun retry tanpa gambar saat model text-only menolak 400).

### Area 7 — Maintainability & Architectural Coupling
- **Yang sudah ada & kuat:** Batas lapisan UI vs non-UI terjaga oleh `test/ui-boundary.test.ts:48-113`.
- **Temuan nyata yang masih terbuka:**
  1. **God-orchestrator di `cli/setup.ts` (4.670 baris):** Selain merangkai 7 subsistem, ia mengimplementasikan inline lease SQLite, kontekstualisasi resume, pipeline presentasi, checkpoint shadow-git, step-trace, verifikasi + ACE + hooks, retry/cooldown, persistensi, dan shutdown.
  2. **Konsentrasi state mutable global:** ~15 modul/fungsi register global lintas `cli/setup.ts`, `src/tools/task.ts`, `src/tools/ask_user.ts`, `src/tools/bash.ts`, `src/lsp/client.ts`, `src/mcp/client.ts`, `src/task/session-ownership.ts`, `src/runtime/runtime-status-provider.ts`, dan `cli/tui.ts`.

---

## 2. Status Audit Item `.audit/` Lainnya (Per `19ac77b`)

### A. Sisa Cacat v0.53.3 (`2026-12-02-sisa-cacat-v0533.md`)
- **R1–R5:** Seluruhnya **TERBUKA** (`src/lib/public-http.ts:47-49`, `src/session/verification.ts:734-746`, `src/ui/tui/app.ts:686-702`, `src/session/persistence.ts:1010-1026, 1942`, `src/tools/web_search.ts:892-895`). R1 lebih mendesak daripada perkiraan awal karena `McpHttpTransport` ikut terkunci permanen oleh bug string R1.

### B. Item Ditunda dari `2026-12-02-rencana-perbaikan-risiko-residu.md`
- **8 MB total media budget per request:** belum ada.
- **Capability vision per model/provider:** definisi ada di `src/providers/vision.ts:40-68`, belum terhubung ke `router.ts`/adapter.
- **Relative early microcompact threshold:** masih absolut `>= 64_000` (`src/app/session.ts:1152-1162`, `vendor/minicore/src/core/loop.ts:122-135`), default off.
- **R12 non-function-calling fallback:** belum ada (`toolUse: true` hard-coded).

### C. Status QR Remediation (`QR-REMEDIATION-PLAN.md`)
- **F-2 (`src/sandbox/mask.ts:95-107`):** **FIXED** (fallback `lstatSync` saat bukan dir/file/symlink).
- **F-3 (`src/session/shadow-git.ts:71-91`):** **PARTIAL** (cache bust saat ada `[include]`, tetapi worktree `.git`-sebagai-file belum tertangani).
- **F-4 (`src/ui/approval/prompt.ts:242-250, 544-562`):** **OPEN** (`onCancel` idle masih memanggil `finish(null)` seperti user Esc).
- **F-5 (`src/ui/approval/prompt.ts:450-462`):** **OPEN** (pratinjau tetap dipotong tanpa tombol toggle detail).
- **F-8 (`src/app/session.ts:88-91`):** **OPEN** (dirty check masih membandingkan `tools.length !== authorized.size`).
- **F-9 (`src/daemon/discovery.ts:129-141`):** **PARTIAL** (`hardenAcl` sudah dipanggil sebelum `renameSync`, tetapi belum ada sweep `.tmp` basi saat start).
- **F-10 (`src/telemetry/trace.ts:273-278, 338-409`):** **PARTIAL** (rotasi sudah diserialisasi `withTraceLock`, tetapi `chmodDone.add(file)` masih dilakukan sebelum `await chmod(...)`).

---

## 3. Prioritas Tindak Lanjut yang Direkomendasikan

1. **Gelombang A — Paket R1–R5 (`2026-12-03-rencana-eksekusi-sisa-cacat.md`, setelah konfirmasi pemilik pada R1/R3/R4):**
   - R1 sekaligus menutup bug penguncian `this.blockedPrivate` di `McpHttpTransport`.
2. **Gelombang B — Perbaikan State/Recovery & Provider Nyata (temuan baru audit ini):**
   - Peta `[TOOL_OUTCOME state=UNKNOWN ...]` agar tidak turun menjadi `"failed"` di jalur kanonik `verification.ts`; jaga `idempotencyKey` saat `resolvePending`; evaluasi ketahanan `recoveryGeneration` lintas `--resume`; dan tombstone `turn_ledger` yang `RUNNING` agar `/undo` tidak terkunci.
   - Perbaiki `ContentPart[]` di `responses.ts:110, 136` agar pesan `user`/`assistant` multimodal tidak di-`JSON.stringify`.
3. **Gelombang C — Observability, Compaction & QR Residu:**
   - Tambahkan `runId`/`turnId`/`invocationId` pada `StepTrace`, selaraskan arah pemotongan `selectContext` (jangan potong kepala `<goal>/<steering>`), sinkronkan `addMemory(..., { supersedesId })` dengan `MEMORY.md`, dan tutup F-8 / F-10 (`chmodDone`) / F-4 / F-5 (dengan konfirmasi UI untuk F-4/F-5).
4. **Gelombang D — Dekomposisi bertahap `cli/setup.ts`:** hanya setelah R1–R5 & Gelombang B stabil, tanpa mengubah kontrak eksternal atau mencampurnya ke rilis perbaikan kecil.
