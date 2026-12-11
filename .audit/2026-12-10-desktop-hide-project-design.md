# Desain: Sembunyikan proyek Desktop (non-destruktif)

Tanggal: 2026-12-10
Status: **terimplementasi 2026-12-10.** Perubahan menyentuh sidebar → disetujui pemilik.
Plan eksekusi: `.audit/2026-12-10-desktop-hide-project-plan.md` (rekomendasi sudah dikunci).
Outcome: `.audit/2026-12-10-desktop-hide-project-outcome.md`.

## 1. Tujuan

Proyek yang sudah pernah dibuka (dan punya sesi) bisa dihilangkan dari sidebar
tanpa menghapus sesi/berkas. Proyek bisa dimunculkan lagi dengan membuka
foldernya. Tidak ada data yang hilang.

Non-tujuan: menghapus sesi, menghapus folder, mengubah arsip, menyembunyikan
proyek aktif, atau menambah halaman pengaturan baru.

## 2. Kenapa sekarang tidak bisa

- Menu "Hapus dari daftar" hanya dirender untuk proyek **kosong** dan **bukan
  aktif** (`desktop/src/mainview/index.ts` sekitar baris 5971).
- Sidebar membangun grup dari sesi (`groupSidebarSessions`, `format.ts:304`),
  bukan dari `recentCwds`. Menghapus entri recent saja tidak menghilangkan grup
  selama sesi dengan `cwd` itu masih ada.
- Proyek aktif selalu dipaksa tampil lewat `state.live.cwd`
  (`index.ts:1969-1976`).
- `removeRecentDesktopCwd` (`daemon-manager.ts:238`) hanya membersihkan
  `lastCwd`/`recentCwds`.

## 3. Model data

Tambah satu field di `DesktopPersistedState` (`daemon-manager.ts:166`):

```ts
hiddenProjects?: string[] // path absolut ter-normalisasi, maks 50
```

Semantik:

- Hanya berisi path. Sesi, arsip, dan berkas tidak disentuh.
- Pencocokan memakai `sameWorkspacePath` (case-insensitive di Windows).
- Saat hide: path juga dikeluarkan dari `recentCwds`; bila path itu `lastCwd`,
  `lastCwd` jatuh ke entri recent berikutnya; entri `lastSessionByCwd` untuk
  path itu dihapus (kunci `poolKeyForCwd(cwd)`), supaya boot peek tidak
  me-resume proyek tersembunyi.
- Saat proyek dibuka lagi (picker, recent, sesi, deep link): `recordRecentDesktopCwd`
  menghapus path dari `hiddenProjects`, sehingga muncul normal kembali.
- Entri dibiarkan walau folder sementara tidak ada (external drive); daftar
  di-cap 50 dan di-dedupe saat dibaca.
- `readDesktopState`/`writeDesktopState` sudah mempertahankan key tak dikenal,
  jadi build lama mengabaikan field ini dengan aman.

## 4. API native

Ganti `removeRecentWorkspace` dengan satu operasi idempoten:

```ts
setProjectHidden: {
  params: { cwd: string; hidden: boolean }
  response: { recentWorkspaces: DesktopRecentWorkspaceDto[]; hiddenProjects: string[] }
}
```

- `hidden: true` → `hideDesktopProject(cwd)` (validasi `resolve`, tolak folder
  internal aplikasi).
- `hidden: false` → hapus dari daftar + `recordRecentDesktopCwd(cwd)` supaya
  kembali ke urutan teratas.
- `DesktopSessionStateDto` menambah `hiddenProjects?: string[]` agar boot/peek
  langsung tahu tanpa round-trip. `listSessions` tidak perlu berubah; renderer
  hanya menimpa cache bila field ada (pola yang sama dengan `recentWorkspaces`
  di `index.ts:2161`).
- `#buildPeekState`, state live, `#openReadOnlyWatchSession`, dan
  `#supersededState` ikut mengisi `hiddenProjects`.
- Handler RPC di `desktop/src/bun/index.ts:342` diganti ke handler baru.

## 5. Filter sidebar

`groupSidebarSessions` mendapat opsi `hiddenWorkspaces?: string[]`:

- Path tersembunyi dilewati **kecuali**:
  - grup itu proyek aktif (`current`) — proyek yang sedang dibuka tidak boleh
    hilang dari UI; atau
  - `query` tidak kosong — pencarian sengaja menembus hidden (lihat §7).
- `listArchivedSidebarSessions` juga menerima daftar hidden agar sesi arsip
  proyek tersembunyi tidak muncul di bagian "Diarsipkan" saat tanpa pencarian.
- `knownWorkspaces` di renderer melewati path hidden (kecuali current), supaya
  proyek kosong tersembunyi tidak muncul lagi sebagai grup "0 sesi".
- Bila semua proyek hidden: empty state lama "Belum ada proyek" tetap dipakai.

## 6. UI

- Menu konteks proyek (klik kanan/long-press) menampilkan
  **"Sembunyikan proyek"** untuk semua proyek **non-aktif**, bukan hanya yang
  kosong. Proyek aktif tidak menampilkan item ini (tidak ada workspace
  pengganti).
- Item dinonaktifkan bila ada sesi `running` di proyek itu (termasuk sesi
  background/CLI yang sedang berjalan), dengan alasan "Selesaikan run dulu".
  Ini mencegah run yang tak terlihat.
- Aksi hide: panggil RPC, perbarui `cachedRecentWorkspaces` +
  `cachedHiddenProjects`, reset `lastSidebarSig`, render ulang, tampilkan toast
  info: "Proyek disembunyikan. Buka folder untuk memunculkannya lagi."
  (Toast tanpa tombol undo; `showToast` belum mendukung action.)
- Tidak ada dialog konfirmasi: aksinya reversibel dan tidak menghapus data.
- Label lama "Hapus dari daftar" untuk proyek kosong dihapus; satu konsep saja.
- `collapsedSidebarProjects` (localStorage) tidak perlu diubah; hidden
  dihapus dari sana saat di-unhide agar tidak terbuka dalam keadaan terlipat.

## 7. Keputusan perilaku yang perlu disetujui

1. **Pencarian menembus hidden?** Rekomendasi: ya. Hidden adalah declutter,
   bukan access control; sesi lama tetap bisa ditemukan lewat search dan
   membukanya otomatis meng-unhide proyek. Alternatif strict: hidden tetap
   hilang saat search (risiko sesi "hilang" dari jangkauan UI).
2. **Blokir hide saat ada run?** Rekomendasi: ya, nonaktifkan item menu.
   Alternatif: izinkan, tetapi proyek dengan sesi running tetap dipaksa tampil
   sampai run selesai (aturan filter tambahan).
3. **Proyek aktif** tidak bisa disembunyikan. Rekomendasi: item tidak
   ditampilkan. Alternatif: tampil disabled dengan tooltip.
4. **Undo** tidak dibuat di v1 (butuh toast ber-action). Rekomendasi: toast
   informasi + buka folder sebagai jalur pulih. Alternatif: tambah tombol
   "Urungkan" di toast (scope UI kecil tapi baru).

## 8. Interaksi dengan P3 (peek)

- Hide menghapus `lastSessionByCwd` proyek, jadi boot `peek` tidak memilih sesi
  dari proyek tersembunyi.
- Hide menggeser `lastCwd` ke recent berikutnya; bila kosong, desktop memakai
  `resolveDefaultDesktopCwd` seperti biasa.
- `hiddenProjects` dibaca dari state lokal, tidak butuh daemon — aman di fase
  peek.

## 9. Edge case

- Windows path case/backslash: normalisasi + `sameWorkspacePath`.
- Folder dihapus/dipindah: entri hidden tetap, tidak error; proyek baru di path
  itu akan tetap tersembunyi sampai dibuka. Cap 50 mencegah membengkak.
- Proyek punya sesi arsip saja: sudah otomatis tidak tampil sekarang; hide
  tetap konsisten dan tidak mengubah arsip.
- Sesi baru muncul dari CLI di proyek hidden: tetap hidden sampai user membuka
  folder; bukan alasan untuk auto-unhide.
- Banyak instance Desktop: `desktop-state.json` tetap last-writer-wins seperti
  `recentCwds` sekarang. Tidak ada locking baru.
- Proyek yang di-hide saat sesinya sedang dipegang CLI: item hide aktif selama
  tidak `running`; menyembunyikan sesi idle milik CLI dapat diterima.

## 10. Rencana test

1. `desktop/test/daemon-manager.test.ts`
   - hide: path hilang dari `recentWorkspaces`, `lastCwd` pindah, entri
     `lastSessionByCwd` terhapus, `hiddenProjects` berisi path.
   - unhide: path kembali ke recent teratas dan hilang dari hidden.
   - persistensi antar-instance (`desktop-state.json` dibaca ulang).
   - normalisasi path Windows/case.
2. `desktop/test/desktop-store.test.ts`
   - `groupSidebarSessions` dengan `hiddenWorkspaces`: grup hilang saat query
     kosong, tetap muncul saat query, proyek aktif selalu muncul, proyek kosong
     hidden tidak muncul.
   - archived list memfilter proyek hidden.
3. Cek teks UI di test yang sudah membaca `mainview/index.ts`
   (`removeRecentWorkspace` → `setProjectHidden`, label baru).
4. `bun x tsc --noEmit` + test desktop terarah. Tanpa gate penuh (belum diminta).

## 11. Perkiraan perubahan

- `desktop/src/bun/daemon-manager.ts`: ~60-80 baris (state, hide/unhide,
  record clears hidden, DTO di beberapa return).
- `desktop/src/shared/rpc.ts`: ~6 baris.
- `desktop/src/bun/index.ts`: ~4 baris.
- `desktop/src/mainview/format.ts`: ~15 baris (opsi hidden untuk dua fungsi).
- `desktop/src/mainview/index.ts`: ~40 baris (cache, menu, knownWorkspaces,
  toast).
- Test: ~80-120 baris.

Risiko utama: filter di dua tempat (grup + arsip) bisa tidak konsisten; mitigasi dengan
satu helper `isHiddenWorkspace(path, currentPath, query)` yang dipakai keduanya.
