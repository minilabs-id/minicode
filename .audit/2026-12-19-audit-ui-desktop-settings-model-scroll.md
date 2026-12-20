# Audit UI Desktop — Settings v0.90, List Model, Tombol Scroll (2026-12-19)

Cakupan: diff working tree pada `desktop/src/mainview/index.html`,
`desktop/src/mainview/index.ts`, `desktop/src/mainview/styles.css`,
`desktop/test/desktop-store.test.ts`. Perubahan tak terkait di `src/` dari luar
sesi ini tidak disentuh.

## Verifikasi yang dijalankan

- `cd desktop && bun x tsc --noEmit` — lolos.
- `cd desktop && bun test test` — 338 pass, 0 fail (39 file).
- Pratinjau headless (Chromium/Edge, CSS + font asli):
  - Settings: tinggi header seragam 64px di 6 tab; rail kiri sidebar/judul modal
    sama di x=164; teks konten rata di x=348; segmen kanan pas di x=1084; tanpa
    overflow horizontal.
  - List model: semua baris seragam 32px; provider → model → badge aktif; dropdown
    reasoning + konteks rata kanan x=1084; recent & all memakai bentuk sama;
    `background` semua state transparan, border 0, select transparan tanpa box,
    `color-scheme: dark`; nama panjang ter-ellipsis tanpa overflow.
  - Tombol scroll: center = center composer (selisih 0px), jarak 8px di atas dock;
    saat banner tampil tombol ikut naik di atas banner; background transparan;
    ikon `sheen-sweep` dengan `background-clip: text`.

## Temuan audit & perbaikan

1. [Sedang — diperbaiki] Gradien kilau chevron memakai warna putih tetap sehingga
   warna state `.running` / `:hover` pada tombol scroll tidak lagi terlihat.
   Diperbaiki: gradien memakai `currentColor 18%, #fff 50%, currentColor 82%`,
   sehingga kilau tetap ada sambil mempertahankan warna state tombol.
2. [Rendah — diperbaiki] Tombol scroll sempat dipindah ke akhir `.dock` (setelah
   composer), mengubah urutan fokus keyboard dibanding sebelumnya. Diperbaiki:
   tombol diletakkan sebagai anak pertama `.dock` (sebelum dropdown/composer);
   posisi visual absolut tidak berubah.
3. [Rendah — diperbaiki] Komentar test scroll menyebut "tidak menimpa tepi
   transkrip" (tidak akurat; tombol mengambang sehingga bisa tumpang tindih area
   bawah transkrip) dan belum mengikat tombol di dalam `.dock` maupun fallback
   reduced-motion. Diperbaiki: komentar jujur, assertion batas `.dock` +
   urutan sebelum composer, dan assertion `.scroll-bottom-btn .bi-icon::before`
   di blok `prefers-reduced-motion`.
4. [Rendah — diperbaiki] Kontrak list model baru belum terkunci test. Ditambah
   assertion di `desktop-store.test.ts`: `model-active-flag`,
   `model-reasoning-select`, `data-model-row`, recent memakai renderer baris yang
   sama, dropdown `background: transparent`, tidak ada latar `.model-entry.is-active`,
   dan aturan hover teks `.model-entry:hover .model-option-text strong`.

## Kepatuhan aturan

- Larangan `box-shadow` & scan border flat (`desktop-store.test.ts`): lolos.
- Kontrak motion: `sheen-sweep infinite` punya pasangan reduced-motion yang
  sesuai selector; durasi lewat token `--dur-sheen`; tidak ada animation di
  subtree transkrip; `body.doc-hidden` tetap menjeda animasi.
- Flat UI: hover/fokus list model hanya mencerahkan teks (tanpa latar/frame);
  dropdown reasoning tanpa border/box/outline (outline global sudah `none`).
- Aksesibilitas: ikon dekoratif `aria-hidden="true"`; tombol model tetap
  `aria-pressed`; select memiliki `aria-label`; area row yang bisa diklik tidak
  mencakup select (select dikecualikan).

## Catatan tersisa (bukan blocker)

- Animasi kilau chevron memakai sapuan `background-position` (paint) selama
  tombol tampil; tombol tersembunyi saat tidak dipakai, dijeda saat dokumen
  tersembunyi, dan dimatikan pada reduced-motion — pola sama dengan kilau
  penanda selesai yang sudah ada.
- Navigasi panah ↑/↓ pada daftar model tetap terikat ke input pencarian (perilaku
  lama); tombol model tetap bisa difokus dengan Tab dan diaktifkan Enter/Spasi.
- Tombol scroll mengambang bisa menutupi baris paling bawah transkrip saat
  pengguna sedang scroll ke atas (sesuai permintaan posisi di atas composer);
  tambah padding bawah transkrip bila nanti terasa mengganggu.
