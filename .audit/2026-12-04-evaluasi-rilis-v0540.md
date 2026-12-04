# Evaluasi Final & Catatan Rilis — MiniCode v0.54.0

Tanggal: 2026-12-04

## 1. Ringkasan Implementasi Penyelarasan (Fase 1–4)

Seluruh temuan pada [audit keselarasan total](2026-12-04-audit-keselarasan-total.md) dan [rencana penyempurnaan](2026-12-04-plan-penyempurnaan-keselarasan.md) telah dieksekusi:

- **Fase 1 (Skema Event, Metrik, Pesan, Attachment, & `@file`):**
  - `buildHostedSessionFeed` (`cli/commands/daemon-interactive.ts`) meneruskan event `context-window` + akumulasi `session.usage.getSession()` (`inputTokens`, `outputTokens`, `totalTokens`, `cacheReadTokens`, `cacheWriteTokens`, `costUsd`) pada setiap delta metrik dan akhir turn (`turn.completed` / `turn.failed` / `turn.cancelled` / `context.compacted`).
  - `sessionHistory` menormalkan `usageSummary.cost` dari `totalCostUsd`; `store.ts` memakai fallback `usageSummary` saat hidrasi awal sesi lama, membaca array `AssistantMessage.content` (`ContentPart[]`), membaca `finding.detected.summary`, dan mencatat event `context.cutoff`.
  - `sanitizeJsonMessages()` membaca field kanonik `ContentPart.mime` maupun `mimeType`.
  - `workspaceMeta` memetakan `TaskDto` (`taskId`, `title`, `status`, `blockedReason`), memakai fallback `currentLocale()` untuk bahasa default, menormalkan `auth: "apikey" | "oauth"`, serta mendaftarkan file baru yang belum di-stage pada `@file` (`git ls-files --cached --others --exclude-standard`).
  - `purgeExpired()` (`src/session/persistence.ts`) kini memanggil `removeSessionAttachmentsSync()` untuk menghapus `.minicode/attachments/<sid>` saat TTL kedaluwarsa.

- **Fase 2 (Isolasi Multi-Sesi & Pembersihan Broker):**
  - Tambah frame `{ t: "unsubscribe", sid }` di `DaemonServer` (`src/daemon/server.ts`) dan `DaemonClient` (`src/daemon/client.ts`); `DaemonManager` berhenti berlangganan sesi sebelumnya saat pindah sesi.
  - Tambah `cancelSession(sid)` di `ApprovalBroker` (`src/daemon/approvals.ts`) & `AskBroker` (`src/daemon/ask.ts`), dipanggil saat `closeHostedSession()` (`cli/commands/daemon.ts`).
  - `desktop/src/mainview/index.ts` menyaring `liveDelta`, `approvalRequested`, `approvalSettled`, `askRequested`, dan `askSettled` terhadap `sid` aktif; menyegarkan `durableTurns` dari `getWorkspaceMeta()`; dan memberi peringatan toast saat provider milik model aktif dihapus.

- **Fase 3 (Paritas UI/CLI & `en`/`id`):**
  - Penambahan `action: "provider.sync"` + deteksi otomatis `/models` saat `models` kosong pada `provider.save`, lengkap dengan tombol **Sync Models** di Settings → Model & Provider.
  - Penyederhanaan pilihan `PermissionMode` di UI Settings & `/mode` dropdown menjadi `auto | ask`.
  - Paritas terjemahan penuh `en`/`id` di DOM statis, toolbar, slash commands, Settings, dialog approval/`ask_user`, dan styling `.tool-recap-part` / `.md-code-lang`.

- **Fase 4 & Infrastruktur Rilis CLI + Desktop (`0.54.0`):**
  - Bundling mandiri `minicode-core/` (`cli/`, `src/`, `#minicore`, `package.json`) via `desktop/electrobun.config.ts` dan dukungan `resolveDaemonCommand()` + `isInternalAppDir()` di `desktop/src/bun/daemon-manager.ts` tanpa bergantung `minicode`/`bun` global.
  - Tambah `scripts/release-sync.ts` (`release:sync` / `release:check`) untuk menjaga sinkronisasi versi di `package.json`, `desktop/package.json`, dan `desktop/electrobun.config.ts`.
  - Pembaruan `.github/workflows/ci.yml` (uji `desktop` + `release:check` di Ubuntu & Windows) dan penambahan `.github/workflows/desktop-release.yml` (rilis tag multi-OS Windows/macOS/Linux + tarball CLI `.tgz`).
  - Isolasi env hermetis pada `desktop/test/daemon-manager.test.ts` dan `test/permission-adversarial.test.ts` agar uji `noProvider` tetap deterministik pasca-suite penuh.

## 2. Verifikasi Gate & Build Final (`0.54.0`)

- `bun x tsc --noEmit`: lulus (exit 0)
- `bun run lint` (`biome check src cli test bench scripts`): lulus (911 berkas, 0 error)
- `bun run release:check`: `[release-sync] OK (0.54.0)`
- `bun run gate:pack`: 356 berkas, unpacked `5662 KB`, `23 pass · 0 fail`
- `bun run gate:bash` (`auto` & `allowlist`): `0` bypass, `0` over-block
- `bun run bench:smoke`: `13/13`
- `bun run audit:harness`: `73 pass, 0 fail, 2 advisories`
- `bun run gate:telemetry`: `runs=15 resolved=12/15 rate=0.80` (target `0.3`)
- `bun run gate:coverage`: **0 test failing** (`funcs 91.00%` >= `87`, `lines 91.22%` >= `86`, `19/19 modul kritis hijau`)
- `desktop`: `bun run typecheck` (exit 0), `bun test test` (`28 pass, 0 fail, 442 expect()`), dan `bun run build:stable` (`MiniCode-Setup.exe` + `win-x64-MiniCode-Setup.zip`) lulus.

## 3. Artefak Rilis `v0.54.0`

- `minicode-ai-0.54.0.tgz` (`1,786,757` bytes) — SHA256 `565ACD89D10FA180587D59AD0FF35A6069FA07AD937700D629878EE3B5086F59`
- `win-x64-MiniCode-Setup.zip` (`50,280,426` bytes) — SHA256 `A1878A370E6B25401D525918CF9BFA6407119FBDECD575DD5980FE648E3C52D1`
- `stable-win-x64-MiniCode.tar.zst` (`49,478,296` bytes) — SHA256 `76EBEED8B6FE588D2A28D5751722DFCE0C6634530539E4357C241C21088F6269`
- Catatan npm publish: token npm lokal tidak login (`npm whoami` → `E401`); publikasi paket npm dijalankan otomatis oleh `.github/workflows/publish.yml` via `NPM_TOKEN` di GitHub Actions saat tag `v0.54.0` di-push.
