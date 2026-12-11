# Outcome: Sembunyikan proyek Desktop

Tanggal: 2026-12-10
Status: **terimplementasi**, verifikasi lokal lulus. Belum di-commit/di-push.

## Perubahan

- `desktop/src/bun/daemon-manager.ts`
  - `DesktopPersistedState.hiddenProjects` + `loadHiddenDesktopProjects()`.
  - `recordRecentDesktopCwd` meng-unhide path yang dibuka lagi.
  - `setDesktopProjectHidden(cwd, hidden)` menggantikan
    `removeRecentDesktopCwd`: hide mencabut dari recent/lastCwd dan menghapus
    `lastSessionByCwd`, tanpa menyentuh sesi/berkas.
  - `hiddenProjects` ikut di state peek, watch, no-provider, dan open normal.
- `desktop/src/shared/rpc.ts`
  - `setProjectHidden({ cwd, hidden })`; `hiddenProjects` di session state.
- `desktop/src/bun/index.ts`
  - handler RPC baru.
- `desktop/src/mainview/format.ts`
  - `hiddenWorkspaces` pada `groupSidebarSessions` dan
    `listArchivedSidebarSessions`; query pencarian menembus hidden, proyek
    aktif selalu tampil.
- `desktop/src/mainview/index.ts`
  - cache `hiddenProjects`, filter recent/known workspace, badge arsip dihitung
    dari daftar terfilter.
  - menu proyek non-aktif: "Sembunyikan proyek"; disabled saat ada run aktif;
    toast info tanpa undo. Proyek aktif tidak menampilkan item.
- Test:
  - state hide/unhide/lastSessionByCwd di `desktop/test/daemon-manager.test.ts`.
  - filter hidden, search, proyek aktif, arsip di
    `desktop/test/desktop-store.test.ts`.
  - assertion UI memastikan `setProjectHidden` dipakai dan
    `removeRecentWorkspace` sudah hilang.

## Verifikasi yang benar-benar dijalankan

```bash
bun x tsc --noEmit
# exit 0

bun test desktop/test/desktop-store.test.ts desktop/test/daemon-manager.test.ts
# 58 pass, 0 fail, 1007 expect(), ~16 dtk
```

## Tidak dijalankan

- Gate penuh / `gate:fast` (belum diminta).
- Lint penuh (desktop di luar cakupan `biome` repo).
- QA visual Electrobun: aplikasi belum dijalankan, jadi tampilan menu/toast
  belum dilihat langsung.

## Perilaku pemulihan

Proyek tersembunyi tetap punya semua sesi. Pulihkan dengan membuka folder yang
sama lewat picker; `recordRecentDesktopCwd` menghapusnya dari hidden dan
menaruhnya di recent teratas. Pencarian sidebar juga menembus hidden, dan
membuka hasilnya memulihkan proyek.
