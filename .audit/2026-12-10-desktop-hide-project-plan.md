# Plan eksekusi: Sembunyikan proyek Desktop

Tanggal: 2026-12-10
Status: **selesai diimplementasikan 2026-12-10.** Hasil verifikasi:
`.audit/2026-12-10-desktop-hide-project-outcome.md`.
Acuan desain: `.audit/2026-12-10-desktop-hide-project-design.md`.

## Keputusan yang dikunci

1. Pencarian **menembus** proyek tersembunyi; membuka hasilnya meng-unhide.
2. Item hide **dinonaktifkan** bila proyek punya sesi `running`.
3. **Tanpa undo button**; toast informasi + buka folder sebagai jalur pulih.
4. Proyek aktif tidak pernah disembunyikan.
5. Satu konsep UI: "Sembunyikan proyek" (label lama "Hapus dari daftar" hilang).

## Fase 0 — baseline

Jalankan sebelum menyentuh kode:

```bash
bun x tsc --noEmit
bun test desktop/test/daemon-manager.test.ts desktop/test/desktop-store.test.ts
```

Catat hasil. Jika sudah merah, hentikan dan laporkan; jangan menumpuk perubahan
di atas baseline merah. (Bukan gate penuh; tidak menjalankan `gate:fast`.)

## Fase 1 — state native + API hide/unhide

File: `desktop/src/bun/daemon-manager.ts`

1. `DesktopPersistedState` (sekitar baris 166) tambah:
   ```ts
   /** Proyek yang disembunyikan dari sidebar; sesi & berkas tetap utuh. */
   hiddenProjects?: string[]
   ```
2. Tambah konstanta `MAX_HIDDEN_PROJECTS = 50` dan fungsi:
   - `loadHiddenDesktopProjects(): string[]` — baca state, buang non-string/empty,
     `resolve`, dedupe dengan `sameWorkspacePath`, tolak `isInternalAppDir`,
     cap 50. Tidak memfilter `existsSync` (folder eksternal bisa sementara hilang).
   - `#normalizeHiddenList(list)` internal untuk dedupe/cap saat menulis.
3. Ubah `recordRecentDesktopCwd(cwd)`:
   - tetap menambah ke `recentCwds`/`lastCwd`;
   - sekaligus menghapus `cwd` dari `hiddenProjects` dan menulisnya dalam patch
     yang sama. Ini titik "buka proyek = muncul lagi".
4. Ganti `removeRecentDesktopCwd` dengan:
   ```ts
   export function setDesktopProjectHidden(
     cwd: string,
     hidden: boolean,
   ): { recentWorkspaces: DesktopRecentWorkspaceDto[]; hiddenProjects: string[] }
   ```
   - `hidden: true`:
     - `resolve(cwd)`, tolak internal dir;
     - tambahkan ke hidden (depan, dedupe, cap);
     - keluarkan dari `recentCwds`;
     - jika `lastCwd` sama, fallback ke recent pertama;
     - hapus `lastSessionByCwd[poolKeyForCwd(cwd)]` (pakai salinan object,
       jangan mutasi state langsung);
     - satu `writeDesktopState` untuk semua field.
   - `hidden: false`: hapus dari hidden lalu panggil `recordRecentDesktopCwd(cwd)`
     (menambah ke recent teratas).
   - Return memakai `loadRecentDesktopWorkspaces()` + `loadHiddenDesktopProjects()`.
5. Update import di `desktop/src/bun/index.ts` dan test yang memakai
   `removeRecentDesktopCwd`.

Test Fase 1 (tambah di `desktop/test/daemon-manager.test.ts`, dekat test
`recentWorkspaces`):

- hide menghapus dari recent, memindah `lastCwd`, mengosongkan
  `lastSessionByCwd[poolKeyForCwd]`, mengisi `hiddenProjects`.
- unhide mengembalikan ke recent teratas dan mengosongkan hidden.
- hide/unhide dua proyek dengan casing/backslash berbeda tetap cocok.
- state bertahan setelah `DaemonManager` baru dibuat (baca `desktop-state.json`).
- `recordRecentDesktopCwd` setelah hide otomatis meng-unhide.

Exit criteria: test baru lulus, test lama recent workspaces tetap lulus.

## Fase 2 — DTO + RPC

File: `desktop/src/shared/rpc.ts`

1. `DesktopSessionStateDto` tambah:
   ```ts
   /** Path proyek yang disembunyikan; sesi tetap ada. */
   hiddenProjects?: string[]
   ```
2. Ganti request:
   ```ts
   setProjectHidden: {
     params: { cwd: string; hidden: boolean }
     response: { recentWorkspaces: DesktopRecentWorkspaceDto[]; hiddenProjects: string[] }
   }
   ```
   Hapus `removeRecentWorkspace`.

File: `desktop/src/bun/index.ts`

3. Handler `setProjectHidden` memanggil `setDesktopProjectHidden(cwd, hidden)`.

File: `desktop/src/bun/daemon-manager.ts`

4. Tambahkan `hiddenProjects: loadHiddenDesktopProjects()` pada semua state yang
   dikembalikan ke renderer. Audit dengan `grep -n "recentWorkspaces,"`:
   - `#buildPeekState` (sekitar 1715)
   - `#openReadOnlyWatchSession` (sekitar 1871)
   - cabang tanpa provider (sekitar 2096)
   - state normal setelah open (sekitar 2197)
   - `#supersededState` (opsional, konsisten)
5. `listSessions` tidak berubah; `hiddenProjects` hanya ikut di session state
   dan response hide/unhide.

Exit criteria: `bun x tsc --noEmit` bersih.

## Fase 3 — filter sidebar murni (format.ts)

File: `desktop/src/mainview/format.ts`

1. Helper:
   ```ts
   function isHiddenWorkspace(
     path: string,
     hidden: ReadonlySet<string>,
     currentPath: string,
     hasQuery: boolean,
   ): boolean
   ```
   Aturan: `hasQuery` → false (search menembus); path sama dengan current → false;
   selain itu cek set.
2. `groupSidebarSessions` opts tambah `hiddenWorkspaces?: ReadonlyArray<string>`.
   - Bangun set key lowercase (normalize `\` → `/`, buang trailing slash).
   - Saat menambahkan sesi ke grup, lewati grup hidden (kecuali current/query).
   - Loop `knownWorkspaces` juga melewati hidden (kecuali current).
3. `listArchivedSidebarSessions` opts tambah
   `hiddenWorkspaces?: ReadonlyArray<string>` dan `currentCwd?: string`.
   - Bagian arsip hanya dirender saat tanpa search, jadi cukup filter hidden
     kecuali current.
   - Alternatif lebih sederhana: renderer mengirim hidden tanpa current.

Test Fase 3 (`desktop/test/desktop-store.test.ts`, perluas test grouping):

- query kosong: grup hidden hilang, termasuk proyek kosong dari
  `knownWorkspaces`.
- query terisi: grup hidden muncul lagi.
- proyek current yang ada di hidden tetap tampil.
- daftar arsip memfilter proyek hidden.
- proyek tanpa sesi dan tidak hidden tetap tampil seperti sekarang.

Exit criteria: test grouping + arsip lulus.

## Fase 4 — renderer (menu & cache)

File: `desktop/src/mainview/index.ts`

1. `let cachedHiddenProjects: string[] = []` dekat `cachedRecentWorkspaces`.
2. `applySessionSnapshot` (sekitar 2161):
   ```ts
   if (Array.isArray(dto.hiddenProjects)) cachedHiddenProjects = dto.hiddenProjects
   ```
3. `renderSidebarSessionsList` (sekitar 1969):
   - `knownWorkspaces` melewati path hidden kecuali `state.live.cwd`.
   - kirim `hiddenWorkspaces: cachedHiddenProjects` ke `groupSidebarSessions`.
   - kirim juga ke `listArchivedSidebarSessions` (plus `currentCwd`).
   - masukkan hidden ke `fullSig` agar render tidak basi saat hide/unhide.
4. Blok menu konteks proyek (sekitar 5940):
   - ganti kondisi `isEmpty && !isCurrent` menjadi `!isCurrent`;
   - label `tr("Sembunyikan proyek", "Hide project")`, icon `x-lg`,
     `separatorBefore: true`;
   - `disabled` bila `sidebarProject.querySelector(".sb-sess-item.running")`
     ada; label saat disabled: `tr("Sembunyikan proyek (run aktif)", "Hide project (run active)")`;
   - action:
     ```ts
     const res = await rpc.request.setProjectHidden({ cwd: path, hidden: true })
     cachedRecentWorkspaces = res.recentWorkspaces
     cachedHiddenProjects = res.hiddenProjects
     lastSidebarSig = ""
     renderSidebarSessionsList()
     showToast(tr("Proyek disembunyikan. Buka folder untuk memunculkannya lagi.",
                  "Project hidden. Open the folder to bring it back."), 4_500)
     ```
   - hapus variabel `isEmpty` yang tidak terpakai.
5. Tidak ada dialog konfirmasi. Tidak ada perubahan CSS.
6. Jangan menyentuh copy "mode lokal"/status UI lain.

Exit criteria: `bun x tsc --noEmit` bersih.

## Fase 5 — verifikasi & QA manual

Otomatis (cukup ini; bukan gate):

```bash
bun x tsc --noEmit
bun test desktop/test/daemon-manager.test.ts desktop/test/desktop-store.test.ts
```

QA manual di Desktop dev (setelah build/run yang biasa dipakai repo):

1. Hide proyek non-aktif yang punya sesi → hilang dari sidebar; sesi masih ada
   di DB dan muncul lewat search.
2. Restart app → proyek tetap tersembunyi; app tidak auto-membuka proyek itu.
3. Buka folder yang sama lewat picker → proyek muncul lagi di posisi teratas.
4. Proyek aktif tidak menampilkan item hide.
5. Proyek dengan run aktif menampilkan item disabled.
6. Hide proyek kosong juga bekerja (menggantikan "Hapus dari daftar").
7. Unhide lalu cek tidak ada duplikat grup/sesi.

## Risiko & mitigasi

- **Filter bocor di arsip/search** → satu helper `isHiddenWorkspace`, test dua
  jalur.
- **Hide dianggap hapus data** → label "Sembunyikan", toast menyebut sesi tetap
  ada, tidak ada dialog destruktif.
- **Proyek tersembunyi tidak bisa dipulihkan** → `recordRecentDesktopCwd`
  meng-unhide; QA nomor 3.
- **State rusak/versi lama** → `readDesktopState` mempertahankan key tak dikenal;
  field opsional; dedupe/cap saat baca.
- **Run background tak terlihat** → item disabled saat ada `.running`.
- **P3 peek** → hide membersihkan `lastSessionByCwd`, boot tidak me-resume
  proyek tersembunyi.

## Rollback

Hapus `hiddenProjects` dari state dan filter renderer; sesi/berkas tidak pernah
disentuh sehingga rollback tidak butuh migrasi data. `desktop-state.json` lama
tetap valid.

## Perkiraan

Satu sesi kerja, 4 file sumber + 2 file test, ~120 baris kode dan ~100 baris
test. Tidak menyentuh `src/` CLI, `vendor/`, atau kontrak terminal.
