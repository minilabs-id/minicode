# Plan Sidebar Desktop Otomatis — 2026-12-10

Status: **sudah dieksekusi 2026-12-10** (lihat bagian 9).
Tujuan: sidebar mengecil otomatis saat jendela menyempit, dan muncul otomatis
saat jendela Minicode mendekati separuh lebar layar. Perilaku ini menjadi
**default** (mode otomatis aktif), tanpa menghilangkan kontrol manual.

---

## 1. Perilaku default yang diusulkan

### Ambang

- `screenWidth = window.screen.availWidth` (CSS px); fallback
  `window.innerWidth` bila 0/undefined.
- `expandAt = max(720, round(screenWidth * 0.48))` — sidebar muncul saat
  jendela mencapai ~48% lebar layar ("hampir separuh").
- `collapseAt = max(640, round(screenWidth * 0.42))` — sidebar mengecil saat
  jendela turun di bawah ~42%.
- Jarak `expandAt - collapseAt` adalah **hysteresis** agar tidak berkedip saat
  jendela berada tepat di ambang.

Contoh layar 1920px: muncul di ≥922px, mengecil di <806px.
Layar 1366px: muncul di ≥720px (batas minimum), mengecil di <640px.
Layar 2560px: muncul di ≥1229px, mengecil di <1075px.

### Matriks keputusan

| Kondisi | Hasil |
|---|---|
| Boot/startup, lebar ≥ `expandAt` | sidebar terbuka |
| Boot/startup, lebar < `collapseAt` | sidebar tertutup |
| Boot/startup, di antara ambang | pakai state auto terakhir (default terbuka) |
| Jendela menyempit melewati `collapseAt` | sidebar mengecil otomatis |
| Jendela melebar mencapai `expandAt` | sidebar muncul otomatis |
| Berada di zona hysteresis | tidak berubah (mencegah flicker) |
| User klik toggle / Ctrl+B | override manual untuk band saat ini |
| User drag resizer sampai menutup | dihitung sebagai override manual tertutup |
| Sedang drag resizer | auto-layout ditunda sampai drag selesai |

### Precedence manual vs otomatis

- Mode default: **auto** (`sidebarAuto = true`).
- Toggle manual selalu menang pada **band lebar saat ini**:
  - user menutup saat lebar → tetap tertutup selama masih di band lebar;
  - user membuka saat sempit → tetap terbuka selama masih di band sempit.
- Override manual di-reset saat jendela melewati batas band:
  - turun di bawah `collapseAt` → band sempit, auto tertutup;
  - naik mencapai `expandAt` → band lebar, auto terbuka.
- Dengan begitu auto tetap default, tetapi user tidak “dilawan” setiap resize.

---

## 2. Model state

Di `desktop/src/mainview/index.ts`:

- `sidebarOpen` — state tampil aktual (sudah ada, satu state, dipersistenkan).
- `sidebarAuto` — default `true`; disimpan di localStorage
  `minicode.desktop.sidebarAuto` (dan opsional `saveUiPrefs`).
- `sidebarManualBand: "wide" | "narrow" | null` — band tempat override manual
  berlaku; `null` = belum ada override.
- `lastAutoOpen: boolean` — state auto terakhir untuk zona hysteresis.

Helper murni baru di `desktop/src/mainview/format.ts` agar mudah diuji:

```ts
export const SIDEBAR_AUTO_EXPAND_RATIO = 0.48
export const SIDEBAR_AUTO_COLLAPSE_RATIO = 0.42
export const SIDEBAR_AUTO_MIN_EXPAND_PX = 720
export const SIDEBAR_AUTO_MIN_COLLAPSE_PX = 640

export function sidebarAutoThresholds(screenWidth: number): {
  expandAt: number
  collapseAt: number
}

export function resolveSidebarAutoOpen(input: {
  windowWidth: number
  screenWidth: number
  currentOpen: boolean
  manualBand: "wide" | "narrow" | null
}): { open: boolean; band: "wide" | "narrow" }
```

`resolveSidebarAutoOpen` hanya menghitung; efek samping (set state, simpan,
sync layout) tetap di controller.

---

## 3. Titik integrasi

1. **Resize** — di `applyWindowResizeLayout()` (handler rAF yang sudah ada),
   panggil `syncSidebarAutoLayout()` **sebelum** `syncSidebarLayout()`.
   Ini memakai satu layout pass per frame yang sudah dikoales.
2. **Boot** — setelah `applySidebarWidth`/`syncSidebarLayout` pertama,
   evaluasi auto memakai lebar dan `screen.availWidth` saat itu.
3. **Toggle** — `toggleSidebar()`:
   - bila `sidebarAuto` aktif: set override untuk band saat ini;
   - bila tidak: perilaku manual seperti sekarang.
4. **Drag resizer** — saat `sidebarResizeActive`, auto ditunda; setelah
   `pointerup`, evaluasi ulang (kecuali user sengaja menutup via drag).
5. **Persistensi** — `saveSidebarOpen` tetap menyimpan hasil akhir. Bila
   `sidebarAuto` ikut disimpan lewat RPC:
   - tambah `sidebarAuto?: boolean` di `DesktopUiPrefsDto`
     (`desktop/src/shared/rpc.ts`);
   - baca/tulis di `loadDesktopUiPrefs`/`saveDesktopUiPrefs`
     (`desktop/src/bun/daemon-manager.ts`);
   - tanpa perubahan ini, flag auto cukup di localStorage (Desktop-only).

---

## 4. Transisi visual

- Tidak perlu CSS baru: `.app-sidebar` sudah punya transisi
  `width/padding/opacity` 200ms `ease-out` dan `prefers-reduced-motion`
  mematikan animasi.
- Auto-collapse/expand hanya mengubah class `collapsed` lewat
  `syncSidebarLayout()`, jadi chat ikut menyempit/meluas mulus.
- Jangan memanggil `applySidebarWidth` berulang saat auto hanya mengubah
  collapsed; cukup saat resize/drag.

---

## 5. Edge case

- `screen.availWidth` 0 saat boot WebView → fallback `window.innerWidth`.
- Pindah monitor / ubah skala DPI → evaluasi ulang pada `resize` dan `focus`;
  `window.screen.availWidth` dibaca saat itu, bukan di-cache selamanya.
- Jendela maximized (lebar ≈ layar) → otomatis terbuka.
- Jendela di zona hysteresis → tidak ada perubahan state.
- Drag resizer saat sempit → auto ditunda agar tidak menutup di tengah drag.
- User menutup manual saat lebar lalu restart → startup auto membuka kembali
  bila lebar ≥ `expandAt` (konsekuensi default auto; manual override bersifat
  per-band, bukan preferensi permanen).
- Bila nanti dibutuhkan preferensi permanen, tambahkan setting
  "Sidebar otomatis" di tab Workspace; default tetap ON.

---

## 6. Test

Unit (`desktop/test/desktop-store.test.ts` atau file baru):

- `sidebarAutoThresholds(1920)` → `{ expandAt: 922, collapseAt: 806 }`.
- Matriks 1920: 1280/1000/950 → buka; 805/700/500 → tutup; 850 → ikut state
  sebelumnya (hysteresis).
- `screenWidth` 0 → fallback aman, tidak NaN.
- Override manual:
  - tutup saat 1000 → tetap tutup di 900;
  - turun ke 700 → tertutup; naik ke 930 → terbuka lagi;
  - buka saat 700 → tetap buka di 800; naik ke 930 → tetap buka.
- `sidebarAuto: false` → toggle murni manual, tidak ada auto-collapse.

Source/contract test:

- `index.ts` memanggil `syncSidebarAutoLayout` dari handler resize.
- `toggleSidebar` mencatat `sidebarManualBand`.
- Tidak ada hard-code `1920`; ambang berbasis `screen.availWidth`.

Manual QA:

- Tarik jendela dari maximized ke ~50%, ~45%, ~40% layar: sidebar
  buka → tetap → mengecil tanpa flicker.
- Balik melebar: muncul lagi di ~48%.
- Klik toggle di zona sempit dan lebar: override dihormati.

---

## 7. Urutan implementasi

1. Helper murni + test matriks (tanpa mengubah UI).
2. Integrasi resize/boot + state override.
3. Persistensi `sidebarAuto` (localStorage dulu; RPC bila perlu).
4. Test source + QA manual.
5. Update `docs/architecture.md` (perilaku auto default + ambang).

Estimasi: S–M. Tidak menyentuh kontrak terminal, tidak mengubah composer/
transcript.

---

## 8. Keputusan pemilik

1. Rasio final: **48% muncul / 42% mengecil** (usulan), atau angka lain.
2. Apakah manual override cukup per-band (usulan) atau harus permanen sampai
   diubah lagi.
3. Apakah perlu toggle setting "Sidebar otomatis" sekarang, atau default ON
   tanpa UI dulu.

---

## 9. Hasil eksekusi

- Helper ambang murni ditambahkan di `desktop/src/mainview/format.ts`:
  `sidebarAutoThresholds`, `sidebarAutoZone`, `resolveSidebarAutoOpen`, plus
  konstanta rasio/ minimum.
- `desktop/src/mainview/index.ts`:
  - state `sidebarAuto` (default ON, localStorage
    `minicode.desktop.sidebarAuto`), `sidebarManualZone`, `lastAutoOpen`;
  - `syncSidebarAutoLayout()` dipanggil dari resize (satu pass rAF), boot,
    akhir drag resizer, dan event `focus` (pindah monitor);
  - `toggleSidebar()` mencatat zona manual dan mengalahkan auto hanya di zona
    itu; drag yang membuka sidebar juga dianggap manual;
  - pref `sidebarOpen` dari bootstrap dievaluasi ulang oleh auto.
- Test baru di `desktop/test/desktop-store.test.ts`: ambang 1920/1366/2560,
  batas zona, hysteresis, dan override manual per zona.
- `docs/architecture.md` mencatat perilaku dan ambang default.

Verifikasi: `desktop bun x tsc --noEmit` exit 0; test Desktop **65 lulus**;
`bun run lint` exit 0; root `tsc` exit 0. Tampilan belum diperiksa lewat
screenshot/browser.

Belum ada commit/push/gate.

---

## 10. Verifikasi aplikasi berjalan

Desktop dev dijalankan dengan WebView2 remote debugging. Viewport diubah lewat
CDP (`Emulation.setDeviceMetricsOverride`) dan state dibaca dari DOM setelah
event resize + satu frame.

Layar terdeteksi 1920px → `expandAt=922`, `collapseAt=806`.

| Lebar viewport | Hasil | Sidebar |
|---|---|---|
| 1022 | wide | terbuka, 278px |
| 864 | mid | tetap terbuka |
| 706 | narrow | tertutup, 0px |
| 864 | mid | tetap tertutup |
| 1022 | wide | terbuka lagi |

Override manual: klik toggle saat 1022 → tertutup; tetap tertutup di 864 dan
706; kembali terbuka otomatis di 1022. `aria-expanded` mengikuti state.

Screenshot: `.audit/sidebar-auto-wide-open.png`,
`.audit/sidebar-auto-narrow-closed.png`,
`.audit/sidebar-auto-wide-auto-reopens.png`. Tampilan wide/narrow diperiksa
manual: sidebar docked tanpa backdrop, chat mengisi penuh saat tertutup, dan
tidak ada sisa panel di narrow.

Catatan: verifikasi memakai resize viewport WebView2 (bukan tarikan jendela
native), tetapi memicu jalur `resize` yang sama dengan handler aplikasi.
