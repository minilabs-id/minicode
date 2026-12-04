# Evaluasi & Plan Perbaikan Terpadu (.audit 2026-12-04)

Tanggal: 2026-12-04
Status: Selesai dieksekusi & terverifikasi lokal (Batch A–D; item tunda dibiarkan sesuai skop).
Sumber evaluasi:
- `.audit/2026-12-04-audit-minicode-desktop.md`
- `.audit/2026-12-04-audit-ui-ux.md`
- `.audit/2026-12-04-audit-performa-turn.md`

---

## 1. Evaluasi Temuan Lintas Audit (Apa yang Diambil vs Ditunda)

### Diambil & Dieksekusi Sekarang
1. **Desktop + Daemon Core (`audit-minicode-desktop.md` #1–#9 & `audit-ui-ux.md` #7, #8):**
   - **Lampiran gambar `Ctrl+V` & picker (`P0`):** Staging attachment ke `<cwd>/.minicode/attachments/<sid>/` agar lolos path jail `read_image` tanpa melonggarkan `safeOpenRead`; bersihkan temp clipboard lama dan folder attachment saat hapus sesi.
   - **Race pindah sesi / `/new` / `/undo` / ganti workspace (`P0`):** Lacak target `sid` transisi (`pendingSid`) di Webview/store agar `streamReset` dan replay `domainEvent` tidak dibuang; tambahkan filter `p.sid` di `streamPhase`; perbaiki `mergeHydratedSegmentsIntoTurns` agar narasi sebelum `tools` tidak terduplikasi; bersihkan `cachedMeta`/`cachedSessions` saat pindah workspace.
   - **First-run tanpa provider & mutasi provider live (`P0`):** Izinkan `bootstrap()` mengembalikan status `daemon` + `meta` walau `NoProviderError`, tampilkan panduan/Settings -> Models, auto-buka sesi setelah provider pertama tersimpan, panggil `reloadProviders()` + `setConfigLocale()` di `config.save`, serta validasi `model.set`.
   - **Modal `Approval` / `Ask User` & misatribusi `ask_user` (`P0` / `audit-ui-ux.md` #1, #7):** Pisahkan alasan `expired` vs `cancelled` vs `declined` di `AskBroker` dan `ask_user.ts`; siarkan `approval_settled` & `ask_settled` dari host daemon ke Webview dan bersihkan modal saat TTL/abort/turn selesai.
   - **Koneksi, RPC & keandalan Bun Host (`P1`):** Set `DaemonClient.#closed = true` saat socket putus; perbaiki `sameWorkspacePath` di `#ensureClient`; serialisasi `manageSession`/`rewindTurn`/`daemonAction("restart")` dengan `#withOpLock`; dukung reconnect transparan saat capability 12 jam kedaluwarsa; tampilkan status daemon terputus & reset state `RUNNING` di Desktop; tangani `.cmd` shim di `resolveDaemonCommand()`.
   - **Markdown, paste token, error handling & UX Webview (`P1`/`P2`):** Token paste unik `#2` (selaras CLI), perbaiki autolink `&quot;`/`&gt;` & list campuran di `markdown.ts`, tambah `try/catch` RPC & clipboard, tampilkan `hint` di `toastError`, batasi `state.logs`, cegah reload `Ctrl+R` tak sengaja & drop-navigation di WebView2, tambah CSP di `index.html`, serta lengkapi paritas `id`/`en`.

2. **Perbaikan UI/UX & Performa TUI Aman (`audit-ui-ux.md` #2, #5 & `audit-performa-turn.md` #1, #2, #4):**
   - `src/ui/tui/transcript.ts` (`pushError`): pecah pesan error multi-baris (`\n  → fix`) per baris sebelum `sanitizeAnsiLine` agar hierarki saran tetap rapi (tanpa mengubah writer/I1).
   - `src/ui/tui/app.ts` (`handleKeys` paste >2 MiB): tampilkan `showToast` saat payload paste dipotong batas 2 MiB.
   - `src/providers/guards.ts`: ganti `clearTimeout`+`setTimeout` per chunk SSE dengan satu deadline check timer agar hot-path streaming bebas churn timer.
   - `src/app/session.ts`: memoize `computeLiveSystem()` per `(workMode, permissionMode, contextWindow)` karena `vendor/minicore/src/core/tokens.ts` sudah meng-cache `estimateSystem` & `estimateTools`.
   - `src/ui/tui/transcript.ts` (`thinkingRows`): cache hasil wrap baris logis `thinkingArea` yang sudah beku agar tidak me-wrap seluruh array dari indeks 0 tiap frame.

### Ditunda / Tidak Diubah pada Batch Ini (Beserta Alasan)
- **`tool.progress` di TUI (`audit-ui-ux.md` #3):** Belum ada emitter produksi untuk `tool.progress`, dan kontrak TUI (`TERMINAL_CONTRACT.md`) membatasi penambahan primitif live di transkrip tanpa persetujuan desain tampilan baru. (Desktop sudah merendernya di `act-detail`.)
- **Diff cell / writer TUI (`audit-performa-turn.md` catatan tunda):** Menyentuh kontrak FROZEN I1 (`TERMINAL_CONTRACT.md`) sehingga ditunda.
- **Salinan handler di `adapter.ts`, `dispatch.ts` double `save()`, dan `loadCompactRepoMap` (`audit-performa-turn.md` #3–#5):** `dispatch.ts` butuh baseline terukur & verifikasi transaksi state; `loadCompactRepoMap` memformat ulang tepat untuk `bodyCap` baru yang lebih kecil (tidak sekadar memotong tengah baris) sementara graf sudah ter-cache `depGraphMemo`.
- **Bundling CLI penuh ke installer `build:stable` (`audit-minicode-desktop.md` #9):** Memerlukan perubahan pipeline build Electrobun/pack-budget yang di luar skop tuning kecil; diperbaiki sementara di `resolveDaemonCommand()` untuk shim Windows.

---

## 2. Urutan Eksekusi

1. **Batch A (Backend Daemon, Ask/Approval, Performa & TUI kecil):**
   - `src/daemon/{protocol,ask,approvals,server,host,client}.ts`, `src/tools/ask_user.ts`, `src/session/persistence.ts`, `cli/commands/daemon-interactive.ts`, `src/providers/guards.ts`, `src/app/session.ts`, `src/ui/tui/{transcript,app}.ts`, `src/ui/i18n/{en,id}.ts`.
2. **Batch B (Desktop Shared & Bun Host):**
   - `desktop/src/shared/{rpc,errors}.ts`, `desktop/src/bun/{daemon-manager,index}.ts`.
3. **Batch C (Desktop Webview):**
   - `desktop/src/mainview/{store,markdown,format,index}.ts`, `desktop/src/mainview/index.html`.
4. **Batch D (Test & Verifikasi):**
   - Tambah regression test di `test/` dan `desktop/test/`, lalu verifikasi `tsc`, `biome check` pada berkas root yang diubah, dan test terarah.

---

## 3. Hasil Verifikasi Lokal (2026-12-04)

- `bun x tsc --noEmit` (root): lulus (`exit 0`).
- `bun run typecheck` (`desktop/`): lulus (`exit 0`).
- `bun x biome check` pada 18 berkas root yang diubah: lulus (`exit 0`).
- `bun test test` (`desktop/`): 27 pass, 0 fail (2 file, 429 `expect()`).
- `bun test` terarah root (`test/p13-daemon-lifecycle.test.ts`, `test/daemon-interactive.test.ts`, `test/ui-boundary.test.ts`, `test/audit-fix-deep-tool-ask-user.test.ts`, `test/presentation-events.test.ts`, `test/tui-transcript.test.ts`, `test/tui-app.test.ts`, `test/errors-usage.test.ts`, `test/composer-box-and-paste.test.ts`, `test/writer-inventory.test.ts`): 291 pass, 0 fail (10 file, 1531 `expect()`).
- Catatan: suite penuh / `bun run gate:fast` tidak dijalankan sesuai standar kerja pemilik hingga ada aba-aba gate/rilis.
