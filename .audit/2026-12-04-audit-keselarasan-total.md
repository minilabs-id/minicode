# Audit Total Keselarasan Backend ↔ Daemon ↔ Desktop Frontend

Tanggal: 2026-12-04
Status Checkout: `v0.53.4`
Cakupan: Kernel (`vendor/minicore`), Core App/Policy/Session (`src/`), CLI & Daemon Host (`cli/`), Shared DTO/Errors (`desktop/src/shared/`), Bun Host (`desktop/src/bun/`), dan Webview (`desktop/src/mainview/`).

---

## Ringkasan Eksekutif

Jalur utama daemon (`hello → subscribe → replay → tail_marker → live`) dan kontrak dasar Webview sudah berjalan, tetapi masih ada **ketidakselarasan kontrak lintas lapisan** pada 5 area utama:

1. **Telemetri live konteks & usage/biaya** tidak tersambung penuh dari kernel ke footer Desktop.
2. **Skema DTO & payload event** berbeda nama/bentuk antara produsen backend dan konsumen Webview (`Task`, `finding.detected`, `reasoning.completed`, `usageSummary`, `image.mime`, `ProviderEntry.auth`).
3. **Isolasi multi-sesi & siklus hidup langganan** pada koneksi persisten daemon masih menyisakan celah lintas-`sid` dan akumulasi `Subscription`.
4. **Konfigurasi provider, mode izin (`readonly`/`plan`), default bahasa, dan daftar `@file`** berbeda perilaku antara CLI/TUI dan Desktop.
5. **Paritas command & pembersihan artefak** (seperti `/context`, `/provider sync`, refresh `durableTurns` untuk Undo, TTL cleanup `.minicode/attachments`, serta bundling CLI untuk `build:stable`).

---

## Temuan Rinci Lintas Lapisan

### 1. Metrik Live Konteks, Usage & Cost (`P0` / `P1`)

- **Event `context-window` per-step putus sebelum Desktop (`P0`):**
  - `vendor/minicore/src/core/loop.ts:438-439` meng-emit `provider:extension` bertipe `kind: "context-window"` (`{ usedTokens, windowTokens }`) tiap step.
  - `cli/tui.ts:730-735` mendengarkan `kind === "context-window"` sehingga meter `%` konteks footer TUI selalu akurat live.
  - Sebaliknya, `cli/setup.ts:2332,2376` hanya memanggil `presentation.noteContextWindow()` saat overflow escalation/clamping, dan `cli/commands/daemon-interactive.ts:234-245` (`buildHostedSessionFeed`) hanya meneruskan `minicode:retry`, `session-notice`, dan `usage` — **mengabaikan `kind === "context-window"`**. Akibatnya `#f-context` di footer Desktop stuck di nilai boot sampai user membuka tab Settings.
- **Usage & cost per-turn tertimpa snapshot mentah per-step (`P1`):**
  - `buildHostedSessionFeed()` (`cli/commands/daemon-interactive.ts:241`) meneruskan `ev.data` mentah (`inputTokens`/`outputTokens`/`totalTokens` per-request provider, tanpa `costUsd` dan bukan akumulasi `session.usage.getSession()`).
  - `desktop/src/mainview/store.ts:1105-1128` (`applyLiveDeltaToStore`) menimpa `state.live.usage` langsung dari nilai per-request tsb dan tidak memperbarui `cacheReadTokens`/`cacheWriteTokens`.
- **Ketidakcocokan kontrak `usageSummary` (`P2`):**
  - `src/session/persistence.ts:2028-2036` (`loadSessionUsageSummary`) mengembalikan `{ inputTokens, outputTokens, totalTokens, cacheReadTokens, cacheWriteTokens, totalCostUsd?, turnCount }`.
  - `desktop/src/shared/rpc.ts:135-140` (`DesktopSessionStateDto.usageSummary`) mendefinisikan `{ inputTokens, outputTokens, totalTokens, cost: number | null }` (field `totalCostUsd` tidak dipetakan).

---

### 2. Ketidakselarasan Skema Data Backend ↔ Shared RPC ↔ Webview Store (`P0` / `P1`)

- **`finding.detected` hilang diam-diam di Desktop (`P1`):**
  - `src/presentation/events.ts:400` mendefinisikan `FindingDetectedEvent.summary: string`.
  - `desktop/src/mainview/store.ts:1031-1035` membaca `ev.text` dan `ev.message` — keduanya selalu `undefined`, sehingga `finding.detected` tidak pernah masuk ke `state.logs`.
- **`reasoning.completed` handler dead-code (`P2`):**
  - `src/presentation/events.ts:235-239` mendefinisikan `ReasoningCompletedEvent` tanpa `.text` (hanya `truncated` + `expandRef`).
  - `desktop/src/mainview/store.ts:903-909` membaca `ev.text`, sehingga cabang ini tak pernah mengisi thinking.
- **`Task` DTO field `taskId` vs `id` (`P2`):**
  - `src/task/model.ts:219-231` mengembalikan `id` (`t1`, `t2`, ...) dan `blockedReason: string | null`.
  - `desktop/src/shared/rpc.ts:115-120` mendeklarasikan `taskId: string` dan `blockedReason?: string`, sementara `daemon-interactive.ts:632` mengembalikan objek `TaskStore` mentah.
- **Image part `mime` vs `mimeType` & konten asisten array (`P1`):**
  - `vendor/minicore/src/core/types.ts:8` dan `src/session/persistence.ts:1237` memakai properti `mime`, sedangkan `cli/commands/daemon-interactive.ts:110` (`sanitizeJsonMessages`) membaca `p.mimeType` sehingga semua gambar ter-encode sebagai `image/png`.
  - `vendor/minicore/src/core/types.ts:11,43` mengizinkan `AssistantMessage.content` berbentuk `ContentPart[]`, namun `desktop/src/mainview/store.ts:612-614` (`buildTurnsFromMessages`) hanya memproses `typeof msg.content === "string"`.
- **`ProviderEntry.auth`: `"apikey"` vs `"apiKey"` (`P2`):**
  - `src/config.ts:97` menetapkan `auth?: "apikey" | "oauth"`, sedangkan `cli/commands/daemon-interactive.ts:642` dan `desktop/` mengirim/menampilkan `"apiKey"`.
- **Event hantu `turn.interrupted` & event durable belum ditangani (`P2`):**
  - `desktop/src/mainview/index.ts:340,348` memeriksa `ev?.type === "turn.interrupted"`, padahal `events.ts` hanya memancarkan `"turn.cancelled"`.
  - Event durable `context.cutoff`, `consequence.decided`, `task.status`, `plan.updated`, `checkpoint.created`, `file.changed`, `test.completed`, `result.produced`, dan `verification.observed` belum ditangani di `store.ts`.

---

### 3. Multi-Sesi, Isolasi Stream & Approval/Ask (`P1`)

- **Akumulasi `conn.subs` saat berpindah sesi (`P1`):**
  - Protokol daemon (`src/daemon/protocol.ts`, `src/daemon/server.ts:320-341`) tidak memiliki operasi `unsubscribe`. Saat user pindah sesi berkali-kali lewat `openSession`, `DaemonManager` memanggil `client.subscribe(sid, 0)` pada socket yang sama sehingga `conn.subs` (`server.ts:461`) terus bertambah hingga koneksi diputus.
- **Filter `sid` pada dialog runtime (`P1`):**
  - `DaemonServer.#broadcastApprove` (`src/daemon/server.ts:741-759`) menyiarkan `approval`, `ask`, `approval_settled`, dan `ask_settled` ke semua klien bercakupan `"approve"`.
  - Di Webview (`desktop/src/mainview/index.ts:363-380`), `approvalRequested` dan `askRequested` tidak memvalidasi `a.sid === (state.pendingSid ?? state.live?.sid)` sehingga event dari sesi latar/lain berpotensi memblokir modal sesi aktif.
- **`closeHostedSession()` belum menutup waiter broker sesi tersebut (`P2`):**
  - `cli/commands/daemon.ts:277-308` menutup `CliSession` saat berpindah sesi tanpa membatalkan sisa approval/ask terbuka untuk sesi lama di broker host.
- **Daftar Undo/Rewind (`state.durableTurns`) basi di sesi aktif (`P2`):**
  - `openSettings("sessions")` (`desktop/src/mainview/index.ts:2268-2275`) hanya me-refresh `workspace.meta` dan `session.listAll`, tidak menyegarkan `session.history` (`turns`) setelah turn baru selesai di sesi berjalan.

---

### 4. Konfigurasi Provider, Mode, Bahasa & Indeks Berkas (`P1` / `P2`)

- **Menambah provider tanpa model / menghapus provider aktif (`P1`):**
  - `config.save` (`provider.save` di `cli/commands/daemon-interactive.ts:710-728`) mengizinkan `models: []` tanpa auto-detect `/models` (`detectModels`) seperti CLI, dan `Settings → Models` (`index.ts:2466`) tidak menampilkan opsi model apa pun jika array `models` kosong.
  - Menghapus provider aktif via `provider.remove` mengosongkan provider pool di `router`, namun `live.model` di sesi aktif tidak dikoreksi atau diberi peringatan.
  - Jika daemon memakai config lokal (`--allow-local-config`), `workspace.meta` dan `model.set` membaca merged config, tetapi `config.save` hanya menulis/menghapus scope `{ global: true }`.
- **Mode `readonly` / `plan` & persistensi `permissionMode` (`P2`):**
  - `src/policy/permission.ts:58-75` dan `cli/setup.ts:1433` menyatakan permukaan izin user hanya `auto | ask` (sumbu read-only/plan dipindah ke `WorkMode`), namun `daemon-interactive.ts:518` dan Desktop Settings → Workspace (`index.ts:2323`) masih menampilkan `readonly` dan `plan`.
  - `WorkMode` dipersist per-sesi (`saveSessionWorkMode`), sedangkan `permissionMode` selalu kembali ke `"auto"` saat `session.open` (`cli/commands/daemon.ts:596`).
- **Default bahasa & paritas `id`/`en` (`P2`):**
  - `daemon-interactive.ts:625` mengembalikan default `"id"` saat belum ada setting `lang`, berbeda dengan `src/ui/i18n/locale.ts:44-55` (`MINICODE_LANG` → OS locale → default `"en"`).
  - Saat `state.lang === "en"`, tab Settings (`workspace`, `models`, `sessions`, `status`, `help`), label turn footer (`Selesai`/`Gagal`/`Dihentikan`, `sub agent · child tool`), suffix tool (`mengalami kegagalan`, `ditolak`), modal approval/ask, serta `index.html` masih banyak hardcoded Bahasa Indonesia.
- **Autocomplete `@file` tidak melihat file baru untracked (`P2`):**
  - `listWorkspaceFiles()` (`cli/commands/daemon-interactive.ts:134`) menjalankan `git ls-files` tanpa `--others --exclude-standard`, sehingga file baru yang belum di-`git add` tidak muncul saat user mengetik `@`.

---

### 5. Paritas Fitur CLI & Kebersihan Artefak (`P2` / `P3`)

- **Command CLI belum ada padanannya di Desktop (`P3`):**
  - `/context` (status & set/reset override jendela konteks model), `/provider sync` (deteksi model + metadata kapasitas endpoint), `/init`, dan `/sessions branches`.
- **Cleanup `.minicode/attachments` saat purge TTL (`P2`):**
  - `deleteSessionPermanently()` sudah menghapus folder `.minicode/attachments/<safeSid>`, tetapi `purgeExpiredSessions()` (`src/session/persistence.ts`) yang membersihkan sesi kedaluwarsa belum menghapus folder attachment sesi-sesi yang terhapus otomatis.
- **Distribusi Desktop standalone (`P2`):**
  - `desktop/electrobun.config.ts` belum mem-bundle `cli/index.ts` atau binary `minicode`, sehingga build release `build:stable` di luar repo sumber masih mensyaratkan `minicode` terpasang di `PATH` pengguna.

---

## Rekomendasi Prioritas Lanjutan (Butuh Konfirmasi Pemilik Sebelum Eksekusi)

1. **Batch 1 (Sinkronisasi Telemetri & Kontrak Data — rendah risiko UI):**
   - Teruskan `context-window` & ringkasan `session.usage.getSession()` (beserta `cost` & cache tokens) lewat `buildHostedSessionFeed` atau `turn.completed`, lalu konsolidasikan ke `applyLiveDeltaToStore`.
   - Selaraskan `finding.detected` (`summary`), `AssistantMessage.content` array, `image.mime`, `Task.id` vs `taskId`, `usageSummary.totalCostUsd`, `ProviderEntry.auth` (`"apikey"`), `git ls-files --cached --others --exclude-standard`, dan cleanup attachment di `purgeExpiredSessions`.
2. **Batch 2 (Isolasi Sesi & Keandalan Daemon):**
   - Tambah `unsubscribe` di protokol/server IPC (atau bersihkan `conn.subs` lama per koneksi) + filter `sid` pada `approvalRequested`/`askRequested` di Webview + refresh `turns` saat membuka Settings → Sessions.
3. **Batch 3 (Provider Sync, Mode Cleanup & Paritas `en`/`id`):**
   - Tambah endpoint/aksi detect model saat `provider.save` dengan `models` kosong, selaraskan daftar mode UI dengan owner, serta lengkapi lokalisasi `en`/`id` di `desktop/src/mainview/`.
