# Audit: sesi kosong bocor ke sidebar Desktop (2026-12-10)

## Gejala

Sesi tanpa histori/prompt muncul di sidebar dengan label `Sesi <hex>`
(mis. `Sesi 1a2b3c4d`). Label itu bukan judul sesi, melainkan fallback dari
`sid`; user membacanya sebagai "nama sesi kode".

## Akar masalah (5 jalur)

1. **Loop `hosted` di renderer** (`desktop/src/mainview/index.ts`).
   `session.listAll` mengirim semua sesi yang di-mount daemon, termasuk sesi
   `createNew` yang belum pernah menerima prompt. Renderer hanya menyaring
   hosted yang kebetulan sedang aktif; setelah user pindah sesi, mount kosong
   lama tetap `hosted` dan dirender sebagai baris tanpa judul/preview.

2. **Daftar `stored` tidak membedakan kosong vs berisi.**
   Daemon memakai `listSessionSummaries(..., { excludeEmpty: false })` dan
   snapshot peek memakai `listSessionSummariesReadOnly(..., { excludeEmpty:
   false })`. Filter di renderer hanya melihat `turnCount`/`preview`, sehingga
   sesi legacy berhistori (pesan ada, `turn_ledger` kosong) bisa salah
   diklasifikasi, dan sesi kosong tetap lolos ke permukaan lain.

3. **Fallback judul memakai sid.**
   `resolveSidebarSessionTitle()` mengembalikan `${"Sesi"} ${sid}` bila judul
   dan preview kosong — sumber langsung label hex.

4. **Pane Settings → Sesi** membaca `cachedSessions.stored` yang sama, jadi
   sesi kosong ikut terhitung/terdaftar di luar sidebar.

5. **Pemilihan pengganti setelah hapus/arsip** memilih `stored` pertama tanpa
   cek isi, sehingga bisa membuka sesi kosong.

## Perbaikan

- `src/session/persistence.ts`: `SessionSummaryRecord.hasContent` baru,
  dihitung SQL sebagai `EXISTS(messages) OR EXISTS(turn_ledger)` (fallback
  `messages` saja bila tabel ledger belum ada). Ini menutup sesi legacy dan
  tetap menghitung turn yang sedang berjalan.
- `cli/commands/daemon-interactive.ts`: `listStoredWithOwners()` memfilter
  `hasContent`; DTO `session.listAll` membawa `hasContent`.
- `desktop/src/bun/daemon-manager.ts`: snapshot peek memfilter `hasContent`
  dan menandai stored yang lolos; pemilihan sesi saat boot dan pengganti
  setelah hapus/arsip juga menghormati `hasContent`. Pemetaan WorkMode peek
  diperbaiki (`EXECUTE` → `BUILD`) agar DTO Desktop valid.
- `desktop/src/shared/rpc.ts`: `stored[].hasContent?: boolean`.
- `desktop/src/mainview/format.ts`:
  - `hasSidebarSessionContent()`: sinyal utama `hasContent`, fallback
    title/preview/turnCount/running.
  - `groupSidebarSessions()` dan `listArchivedSidebarSessions()` memfilter
    sesi kosong (pertahanan berlapis, termasuk pencarian sid).
  - `shouldShowHostedSidebarSession()`: hosted hanya tampil bila RUNNING atau
    sesi aktif sudah punya prompt.
  - `resolveSidebarSessionTitle()` tidak lagi memakai sid; fallback netral
    `Sesi baru` / `New session`.
- `desktop/src/mainview/index.ts`: loop `stored` memakai
  `hasSidebarSessionContent`, loop `hosted` memakai
  `shouldShowHostedSidebarSession`, dan `hasContent` diteruskan ke model
  sidebar agar filter format tidak membuang sesi legacy/running.

## Bukti

- `bun x tsc --noEmit` → exit 0.
- `bun x tsc --noEmit -p desktop/tsconfig.json` → exit 0 (sebelumnya gagal
  pada `workMode` peek dan sink test yang belum lengkap; diperbaiki dalam
  perubahan ini).
- `bun test desktop/test/desktop-store.test.ts desktop/test/daemon-manager.test.ts`
  → **58 pass, 0 fail, 1024 expect()** (~18 dtk).
- `bun test test/daemon-interactive.test.ts` → **12 pass, 0 fail, 134 expect()**
  (filter daemon tidak memutus `session.listAll`, pin/arsip/hapus, atau
  dead-PID takeover).
- Test baru mencakup: fallback judul tanpa sid, filter sesi kosong di grup
  dan arsip, proyek kosong tetap tampil sebagai grup, guard hosted, dan
  `session.listAll` peek tidak memuat sesi DB tanpa pesan/turn.

## Catatan

- Hide project tidak berubah: sesi kosong disembunyikan dari daftar, bukan
  dihapus; sesi tetap bisa dibuka lewat CLI/`--resume`.
- QA visual Electrobun belum dijalankan pada perubahan ini.
