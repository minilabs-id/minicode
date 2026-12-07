# Audit UI/UX Desktop: Putaran 2

Tanggal: 2026-12-05

## Ringkasan

Audit source dan test Desktop saat ini menemukan dua masalah aksesibilitas UI yang diperbaiki, serta satu error compile yang ditemukan lewat typecheck. Perubahan lokal Desktop yang sudah ada dipertahankan.

## Temuan dan perbaikan

### P1: Fokus keyboard tidak terlihat

- **Bukti:** `desktop/src/mainview/styles.css` mengatur `outline: none` secara global; selector `:focus-visible` sebelumnya hanya mengubah warna/teks tanpa menggambar indikator fokus.
- **Dampak:** pengguna keyboard tidak mudah mengetahui kontrol aktif, khususnya pada tombol ikon dan kontrol yang berdampingan.
- **Perbaikan:** tambahkan ring fokus `2px solid var(--accent)` dengan offset pada `:focus-visible`. Tampilan default/pointer tetap flat.
- **Tes:** assertion pada `desktop/test/desktop-store.test.ts` memastikan default flat dipertahankan dan aturan focus-visible ada.
- **Status:** lulus verifikasi source/test; belum diverifikasi visual di WebView2 berjalan.

### P2: Tombol ikon lampiran/kirim tidak punya nama aksesibel

- **Bukti:** tombol `btn-attach` dan `btn-send-stop` berisi ikon saja. Tooltip `title` bukan pengganti yang andal bagi nama kontrol screen reader. Tombol send juga berubah fungsi menjadi stop atau steer.
- **Perbaikan:** set `aria-label` terlokalisasi untuk lampirkan gambar serta label dinamis tombol kirim, stop, dan steer.
- **Tes:** assertion regresi memeriksa label dinamis pada source controller.
- **Status:** lulus test Desktop.

### P1: Typecheck Desktop gagal karena konstanta sidebar tidak diimpor

- **Bukti:** `desktop/src/mainview/index.ts:794` memakai `SIDEBAR_MAX_WIDTH`, sementara import dari `format.ts` hanya memasukkan `SIDEBAR_DEFAULT_WIDTH`. `bun run typecheck` gagal dengan TS2552.
- **Perbaikan:** tambahkan impor `SIDEBAR_MAX_WIDTH` dari `format.ts`.
- **Status:** `bun run typecheck` Desktop kini lulus.

## Pemeriksaan yang lulus

- Laporan QA sebelumnya menyebut performance module-level baik, namun tidak mencakup pengukuran GPU/frame UI native.
- Modal sudah mengelola fokus awal, perangkap Tab, dan fokus kembali ke composer; Escape/keyboard action tersedia.
- Ada breakpoint responsif dan dukungan `prefers-reduced-motion`.
- `bun run typecheck` dari `desktop/`: lulus.
- `bun test test` dari `desktop/`: 29 pass, 0 fail, 523 assertions.
- `bun run lint` root: lulus, 911 file diperiksa.

## Batas QA

- Tidak menjalankan build installer, sesi UI native Electrobun/WebView2, atau pemeriksaan visual nyata pada ukuran jendela/resolusi/DPI yang berbeda.
- Tidak menjalankan screen reader automation; verifikasi label dilakukan melalui test/source.
- Laporan QA API 2026-12-04 mencatat Desktop belum dibuild ulang ke output stable setelah perubahan lokal saat itu. Audit ini tidak menjalankan build agar tidak menimpa output lokal yang mungkin sedang dipakai.

## Follow-up manual yang disarankan

1. Jalankan Desktop di jendela native dan tab melalui kontrol header/sidebar/composer untuk memeriksa ring fokus, contrast, dan clipping.
2. Uji lebar jendela 560 px dan 680 px, serta DPI scaling 125%/150%, khususnya Settings, sidebar drawer, dan footer.
3. Verifikasi nama kontrol dengan Narrator atau NVDA pada tombol lampiran, send, stop, dan steer.
