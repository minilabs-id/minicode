# Evaluasi Mendalam & Plan Penyempurnaan Keselarasan Total (2026-12-04)

Tanggal: 2026-12-04
Status: Menunggu konfirmasi pemilik atas beberapa keputusan UI/perilaku sebelum eksekusi.
Rujukan temuan: `.audit/2026-12-04-audit-keselarasan-total.md`

---

## 1. Evaluasi Teknis & Dampak Tiap Temuan

### A. Telemetri Live Konteks, Usage & Cost (`P0` / `P1`)
- **Evaluasi:**
  - `vendor/minicore/src/core/loop.ts:438-439` meng-emit `provider:extension` (`kind: "context-window"`, `{ usedTokens, windowTokens }`) per step, dan `cli/tui.ts:730-735` mengandalkannya untuk meter footer.
  - `cli/setup.ts` memanggil `createUsage` (yang sudah men-seed `resumeUsageSnapshot` di `cli/setup.ts:1506` dan menghitung akumulasi + `cost` saat event `usage` masuk) *sebelum* `mountSession` mendaftarkan `buildHostedSessionFeed()` di `cli/commands/daemon-interactive.ts:207-250`. Karena listener bus berjalan berurutan, pembacaan `session.usage.getSession(session.modelRef.current)` di dalam `buildHostedSessionFeed` aman memproduksi angka kumulatif sesi + `costUsd` aktual.
  - Sementara itu `loadSessionUsageSummary()` di `src/session/persistence.ts:2028-2036` mengembalikan `totalCostUsd`, `cacheReadTokens`, `cacheWriteTokens`, dan `turnCount`, sedangkan `DesktopSessionStateDto.usageSummary` (`desktop/src/shared/rpc.ts:135-140`) mengharapkan `cost` tanpa field cache.
- **Kesimpulan risiko:** Perbaikan aman (backend/store murni, tanpa ubah layout footer).

### B. Skema DTO, Event Domain, Multimodal & Auth (`P0`–`P2`)
- **Evaluasi satu per satu:**
  1. `finding.detected`: `src/presentation/events.ts:400` membawa `summary` (ditambah `category`, `severity`), bukan `text`/`message` seperti yang dibaca `store.ts:1033`.
  2. `reasoning.completed`: `events.ts:235-239` memang sengaja hanya membawa `truncated` + `expandRef` (bukan `text`); di sisi lain narasi thinking sudah dipulihkan via `model`/`reasoning.delta` saat live dan `msg.reasoning` saat `session.history`. Cabang `ev.text` di `store.ts:903-909` bisa dihapus atau diganti catatan terpotong bila `truncated === true` tanpa mengarang teks.
  3. `AssistantMessage.content` & `image.mime`: `vendor/minicore/src/core/types.ts:6-49` dan `persistence.ts:1237` menggunakan `mime` (bukan `mimeType`) dan mengizinkan array `ContentPart[]` pada asisten maupun user. `sanitizeJsonMessages` dan `buildTurnsFromMessages` perlu menyokong array bagian secara simetris.
  4. `Task`: `src/task/model.ts:221` memakai `id`, sehingga `daemon-interactive.ts:632` sebaiknya memetakan eksplisit ke bentuk `DesktopWorkspaceMetaDto['tasks']` (atau menyamakan tipe DTO memakai `id` / `taskId` konsisten). Memetakan eksplisit ke `taskId: t.id` di `workspaceMeta` menjaga kontrak DTO tanpa mengubah `TaskStore`.
  5. `ProviderEntry.auth`: `src/providers/build.ts:130`, `src/providers/provision.ts:39`, dan `daemon-interactive.ts:707` sama-sama memeriksa `!== "oauth"`, sehingga normalisasi nilai non-OAuth menjadi `"apikey"` saat menyimpan (`src/config.ts:97`) langsung menyelaraskan `config.json` dengan skema TypeScript tanpa regresi runtime.
  6. Event `context.cutoff`, `diagnostic.raised`, `checkpoint.created`, `activity.label` (sudah ditangani), serta pembersihan attachment di `purgeExpiredSessions()` (`src/session/persistence.ts:1146-1156` sudah memiliki daftar `[cwd, ids]`): semuanya bersifat lokal dan aman.

### C. Isolasi Multi-Sesi, Protokol `unsubscribe`, Approval/Ask & Undo History (`P1` / `P2`)
- **Evaluasi:**
  - `src/daemon/protocol.ts` membekukan `CONTROL_OPS` (8 op P2.12) dan kode penolakan, namun pesan stream di `server.ts:320-341` mudah menerima `{ t: "unsubscribe", sid }` secara aditif tanpa mengganggu klien yang sengaja multi-subscribe.
  - `closeHostedSession()` di `cli/commands/daemon.ts:277-308` menutup sesi aktif saat ganti sesi; menambah `cancelSession(sid)` di `ApprovalBroker` dan `AskBroker` memastikan waiter milik sesi tersebut settled dengan `"cancelled"` (bukan memanggil `shutdownAll()` global yang akan menutup sesi lain jika suatu saat multi-hosted diaktifkan).
  - Di Webview (`desktop/src/mainview/index.ts`), filter `a.sid === (state.pendingSid ?? state.live?.sid)` pada `approvalRequested`/`askRequested` (dan `p.sid` pada `approvalSettled`/`askSettled` / `liveDelta`) mencegah event sesi lain merusak antrean modal aktif.
  - Untuk daftar Rewind/Undo (`state.durableTurns`): memanggil ulang `session.history` secara ringan saat `openSettings("sessions")` (atau mengirim ringkasan turn dari `openSettings`) menjaga daftar `#ordinal` tetap segar setelah user menyelesaikan turn baru.

### D. Konfigurasi Provider, Mode, Bahasa & Daftar Berkas Workspace (`P1`–`P3`)
- **Evaluasi:**
  - **File `@file` untracked:** Menjalankan `git ls-files --cached --others --exclude-standard` di `listWorkspaceFiles()` (`cli/commands/daemon-interactive.ts:134`) membuat file baru buatan user/agen langsung muncul di autocomplete `@file` sambil tetap menghormati `.gitignore` (tanpa memasukkan `node_modules`/`.minicode`).
  - **Config lokal vs global:** Jika daemon memakai `--allow-local-config`, `config.save` perlu menolak mutasi entri yang berasal eksklusif dari config lokal (dengan pesan jelas) atau secara konsisten menargetkan penyimpanan global hanya untuk provider global, serta memperingatkan / mengosongkan fallback model sesi bila provider aktif dihapus.
  - **Auto-detect model (`detectModels` / `refreshProviderModels`), penghapusan tombol `readonly`/`plan`, paritas `en`/`id` penuh, dan bundling CLI `build:stable`:** Menyentuh perilaku yang tampak langsung ke user/UI atau pipeline build, sehingga dipisahkan sebagai keputusan konfirmasi pemilik di Bagian 3.

---

## 2. Rencana Eksekusi Bertahap

### Fase 1 — Sinkronisasi Data & Telemetri (Backend ↔ Shared ↔ Store; Tanpa Ubah Tampilan UI)
1. **Live Metrics (`cli/commands/daemon-interactive.ts`, `desktop/src/mainview/store.ts`, `desktop/src/shared/rpc.ts`):**
   - Di `buildHostedSessionFeed`, tambahkan handler `ev?.kind === "context-window"` → emit `kind: "metrics"` (`contextTokens`, `contextWindow`).
   - Pada `ev?.kind === "usage"`, baca `session.usage.getSession(session.modelRef.current)` agar `inputTokens`, `outputTokens`, `totalTokens`, `cacheReadTokens`, `cacheWriteTokens`, dan `costUsd` bersifat kumulatif sesi.
   - Di `applyLiveDeltaToStore`, dukung `costUsd ?? cost` dan update `cacheReadTokens`/`cacheWriteTokens`.
   - Di `daemon-interactive.ts` (`sessionHistory`), petakan `usageSummary` konsisten (`cost: usageSummary.totalCostUsd ?? null`, plus field cache/turnCount bila dibutuhkan), dan di `workspaceMeta` petakan `tasks` eksplisit (`taskId: t.id`, `title: t.title`, `status: t.status`, `blockedReason: t.blockedReason ?? undefined`).
2. **Skema Event, Pesan, Attachment & File Indeks (`src/session/persistence.ts`, `cli/commands/daemon-interactive.ts`, `desktop/src/mainview/store.ts`):**
   - Ekstrak helper bersama `removeSessionAttachmentsSync(sid, cwd)` dan panggil baik di `deleteSessionPermanently()` maupun `purgeExpiredSessions()`.
   - Perbaiki `sanitizeJsonMessages()` membaca `p.mime ?? p.mimeType ?? "image/png"`.
   - Perbaiki `buildTurnsFromMessages()` di `store.ts` agar mengekstrak teks & marker gambar dari `AssistantMessage.content` bila berupa array `ContentPart[]`.
   - Perbaiki `store.ts` menangani `finding.detected` via `ev.summary ?? ev.text ?? ev.message`, `context.cutoff` ke `state.logs`, hapus dead-code `ev.text` di `reasoning.completed`, dan ganti cek hantu `"turn.interrupted"` di `index.ts` menjadi `"turn.cancelled"`.
   - Normalisasi `auth` non-OAuth ke `"apikey"` saat `provider.save` (dan toleran membaca `"apiKey"`/`"apikey"` dari config lama).
   - Perbarui `listWorkspaceFiles()` memakai `git ls-files --cached --others --exclude-standard`.

### Fase 2 — Isolasi Multi-Sesi, Siklus Hidup & Kontrak Keamanan IPC
1. **Daemon `unsubscribe` & Cleanup Broker per-Sesi (`src/daemon/{server,client,approvals,ask}.ts`, `cli/commands/daemon.ts`, `desktop/src/bun/daemon-manager.ts`):**
   - Tambah `ClientMessage` `{ t: "unsubscribe", sid }` di `DaemonServer` & `DaemonClient.unsubscribe(sid)`; panggil dari `DaemonManager.#openWorkspaceAndSessionImpl` ketika `prevActiveSid !== live.sid`.
   - Tambah `cancelSession(sid)` pada `ApprovalBroker` dan `AskBroker`, lalu panggil di `closeHostedSession()` sebelum sesi ditutup.
2. **Filter `sid` & Refresh Undo Turns di Webview (`desktop/src/mainview/{index,store}.ts`, `desktop/src/bun/{daemon-manager,index}.ts`):**
   - Filter `a.sid === (state.pendingSid ?? state.live?.sid)` pada `approvalRequested`/`askRequested`, dan `p.sid` pada `approvalSettled`/`askSettled` / `liveDelta`.
   - Tambah refresh `turns` saat `openSettings("sessions")` dibuka (lewat RPC ringan atau opsional field di `workspace.meta`/`listSessions` atau panggil ulang `sessionHistory` lewat helper khusus `refreshSessionTurns`) agar daftar Rewind selalu mutakhir.
   - Beri proteksi/validasi pada `provider.save` & `provider.remove` saat daemon berjalan dengan `--allow-local-config` serta tangani model aktif bila provider-nya baru dihapus.

### Fase 3 — Penyempurnaan UI/Paritas CLI (Sesuai Keputusan Konfirmasi Pemilik)
1. **Konfigurasi Provider & Model Sync:** Auto-detect `/models` saat `models` kosong di `provider.save` dan/atau tombol **Sync Models** di Settings → Models, serta opsional padanan `/context`.
2. **Keselarasan Mode & Bahasa:** Penanganan tombol `readonly`/`plan` di Settings → Workspace, strategi default bahasa (`"id"` vs `currentLocale()`), dan lokalisasi `en`/`id` penuh pada teks tersisa di `desktop/src/mainview/`.
3. **Packaging (jika disetujui terpisah):** Bundling entrypoint CLI untuk `build:stable` dengan audit pack-budget.

### Fase 4 — Pengujian & Verifikasi Lokal
- Tambah regression test untuk: `context-window` + akumulasi `usage`/`cost` di `buildHostedSessionFeed`, `finding.detected.summary`, `AssistantMessage.content` array, `image.mime`, `TaskDto.taskId`, `unsubscribe` di `DaemonServer`/`DaemonClient`, `cancelSession` pada broker, `purgeExpiredSessions` cleanup attachment, `git ls-files --others` file baru, dan filter `sid` pada store/modal Webview.
- Verifikasi dengan `bun x tsc --noEmit` (root + `desktop/`), `bun x biome check` pada file root tersentuh, `bun test test` di `desktop/`, serta test terarah root (atau `gate:fast` hanya jika diminta pemilik).

---

## 3. Poin Konfirmasi Sebelum Eksekusi UI / Perilaku

Karena standar kerja mensyaratkan konfirmasi pemilik untuk perubahan yang berdampak ke UI / perilaku produk / build:
1. **PermissionMode di Settings → Workspace (`index.ts`):** Apakah tombol `readonly` & `plan` mau **dihapus** agar sejalan dengan TUI (`auto | ask` untuk izin, `Discuss | Build` untuk ceiling mutasi), atau **tetap dipertahankan**?
2. **Tab Models & Provider Sync:** Setuju menambahkan auto-detect `/models` saat field `models` dikosongkan + tombol **Sync Models** di tab Models?
3. **Default bahasa saat `state.json` kosong + paritas terjemahan `en`:** Apakah default tetap `"id"` atau disamakan dengan CLI (`currentLocale()`: `MINICODE_LANG` → locale OS → `"en"`), dan boleh lanjut melengkapi terjemahan `en`/`id` pada Settings/dialog/turn labels?
4. **Eksekusi sekarang:** Apakah Anda ingin langsung mengeksekusi **Fase 1 & Fase 2** lebih dulu, atau sekalian dengan **Fase 3** setelah menjawab poin 1–3? (Packaging `build:stable` disarankan tetap terpisah karena menyentuh pack-budget.)
