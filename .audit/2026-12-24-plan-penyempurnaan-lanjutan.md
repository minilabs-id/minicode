# Plan Penyempurnaan & Eksekusi Sisa Temuan

Tanggal: 2026-12-24  
Sumber: pendalaman pasca-audit `.audit/2026-12-24-audit-keseluruhan-bug.md` dan verifikasi ulang kode hidup.

---

## Ringkasan Sisa Masalah

| Prioritas | Area | Masalah Nyata | Dampak |
|---|---|---|---|
| **P1** | `cli/commands/daemon-interactive.ts` | `readActiveSessionAuthoritiesReadOnly()` dan `listRunningSessionsReadOnly()` dipanggil **2×** pada setiap cache miss `listStoredWithOwners()` (sekali di `sessionsListStamp()`, sekali di badan fungsi). `tasks.db` dibuka readonly berulang. | Beban I/O ekstra saat refresh daftar sesi. |
| **P1** | `desktop/test/eol.ts` + `desktop/test/*.test.ts` | **103 error TS** di `bun x tsc --noEmit -p desktop/tsconfig.json`: **85× `TS2554`** (`readText(path, "utf8")` vs signature 1 argumen) + **18× `TS6133`** (impor `readFileSync` tak terpakai, plus `readText`/`resolve` di `live-scroll.test.ts`). | `desktop/tsconfig.json` tidak pernah hijau. |
| **P2** | `desktop/src/bun/daemon-manager.ts` + `desktop/src/mainview/index.ts` | Upload folder parsial (`#folderUploads`) belum otomatis dibersihkan saat ganti sesi / workspace di main process (hanya menunggu TTL), dan `pendingStopRetryTimer.unref?.()` adalah sisa API Node di kode WebView. | File temp folder tertahan sampai TTL saat pindah sesi/workspace. |
| **P2** | `desktop/src/mainview/styles.css` | CSS yatim bekas tab Settings `sessions`/`status` yang sudah dihapus (`.status-task-*`, `.log-view`, `.log-line`, `.sess-list`, `.sess-row*`, `.sess-rename-input`, `.sess-open-btn`, `.sess-del-btn`). Catatan: `.ctx-bar*` masih di-assert oleh `desktop/test/desktop-store.test.ts`. | Menambah ukuran CSS & kebingungan pemeliharaan. |
| **P3** | `desktop/src/mainview/status-health.ts` + `desktop/src/mainview/format.ts` | `resolveStatusUsage` dan `status-health.ts` tidak lagi dipakai renderer hidup (hanya dipakai unit test `desktop-store.test.ts`). | Permukaan pemeliharaan kecil; aman dibiarkan selama test masih aktif. |

---

## Tahap Eksekusi (Urutan Aman)

### Batch 1 — Hapus Double-Query `listStoredWithOwners()` (P1, risiko rendah)
- Ubah `listStoredWithOwners()` di `cli/commands/daemon-interactive.ts`:
  - Ambil `authorities`, `runningBySid`, dan `hostedPart` **sekali** di awal fungsi.
  - Hitung `stamp` dari hasil tersebut + `statFileStamp` DB.
  - Pada cache hit langsung `return storedListCache.rows`.
  - Pada cache miss pakai ulang `authorities` & `runningBySid` yang sudah dibaca (tanpa membuka `tasks.db`/`sessions.db` dua kali).
- Mitigasi: tidak mengubah format output maupun semantik invalidasi.
- Verifikasi: `bun test test/daemon-tui-session.test.ts test/p2-daemon.test.ts`.

### Batch 2 — Hijaukan `tsc --noEmit -p desktop/tsconfig.json` (P1, risiko sangat rendah)
- **Opsi paling bersih:**
  1. Perbaiki `readText(path: string, _encoding?: BufferEncoding): string` di `desktop/test/eol.ts`? *Lebih bersih lagi:* hapus argumen `"utf8"` yang tidak dipakai di pemanggil **atau** terima `_encoding` agar diff minimal (rekomendasi: terima `_encoding` opsional? *Wait*: 1 baris di `eol.ts` langsung menutup 85 error tanpa menyentuh 15+ file test, atau bersihkan 18 impor `TS6133` secara terarah).
  2. Hapus 18 impor tak terpakai (`TS6133`) di `desktop/test/*.test.ts`.
- Mitigasi: tidak mengubah logika/assertion test mana pun.
- Verifikasi: `bun x tsc --noEmit -p desktop/tsconfig.json` → **0 error**, plus `bun test desktop/test` → **394/394 pass**.

### Batch 3 — Cleanup Lifecycle Upload Folder & Node Remnant di WebView (P2, risiko rendah)
- Di `desktop/src/bun/daemon-manager.ts`:
  - Tambah helper `#abortFolderUploadsForSession(sid?: string)` dan panggil saat `#openWorkspaceAndSessionImpl` mengganti `cwd` atau saat upload selesai gagal (tapi **jangan** batalkan upload milik sesi aktif lain bila hanya refresh).
- Di `desktop/src/mainview/index.ts`:
  - Hapus `.unref?.()` pada `pendingStopRetryTimer` (no-op di WebView).
  - Throttle toast progress `uploadDroppedFolder` (mis. hanya update bila persen berubah atau tiap ≥ 150ms) supaya tidak me-reset timer toast ratusan kali pada folder besar.
- Verifikasi: `bun test desktop/test/attachment-selections.test.ts desktop/test/attachment-cleanup.test.ts desktop/test/daemon-manager.test.ts`.

### Batch 4 — Bersihkan CSS Yatim Tab Settings Lama (P2, risiko sedang → konfirmasi)
- Hapus selector yang terbukti tidak lagi direferensikan di TS/HTML:
  - `.status-task-*`, `.log-view`, `.log-line`, `.sess-list`, `.sess-row*`, `.sess-rename-input`, `.sess-open-btn`, `.sess-del-btn` (juga dari grup selector `:active` dan `@media`).
- **Tetap pertahankan** `.ctx-bar` / `.ctx-bar-fill` (selama masih dijaga `desktop-store.test.ts`), atau hapus bersamaan dengan update test jika pemilik setuju.
- Verifikasi: `bun test desktop/test/css-cascade.test.ts desktop/test/motion-contract.test.ts desktop/test/desktop-store.test.ts`.

### Tidak Diubah (Sengaja Ditahan)
- `desktop/src/mainview/status-health.ts` & `resolveStatusUsage` di `format.ts`: modul murni teruji, tidak membebani bundle renderer (tree-shaken saat build karena tidak diimpor `index.ts`).
- `gate:fast` / rilis: menunggu aba-aba pemilik sesuai `AGENTS.md`.
