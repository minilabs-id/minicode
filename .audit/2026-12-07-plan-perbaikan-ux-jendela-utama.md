# Plan Perbaikan UX Jendela Utama Desktop

Tanggal: 2026-12-07  
Status: perubahan diterapkan di working tree; typecheck Desktop lulus. Test suite dan visual QA pada build terbaru belum dijalankan.

## Tujuan dan batas

Menutup temuan audit pada jendela chat tanpa memperluas redesign. Pertahankan tema hitam hangat, gaya flat tanpa frame hover, Bootstrap Icons, prompt pengguna di kanan, jawaban model di kiri, tombol aksi sesi yang muncul saat interaksi, dan rekap tool tanpa ikon centang/silang.

## Temuan yang dikonfirmasi

1. **P1 — Prompt pengguna belum konsisten tertambat di kanan.**
   `.user-row` saat ini memakai `flex-direction: row-reverse` bersama `justify-content: flex-end`, sementara teks rata kanan. Dengan susunan DOM prompt lalu aksi, kombinasi ini berpotensi menambatkan grup ke sisi kiri. Tes source justru mengharapkan `justify-content: flex-start` (`desktop/test/desktop-store.test.ts:504`), tetapi CSS aktif memakai `flex-end` di aturan dasar dan breakpoint sempit. Perbaikan harus menambatkan grup prompt ke kanan, menyimpan tombol aksinya di sisi kiri prompt, dan meratakan teks panjang ke kiri. Jangan menambah bubble atau bingkai.

2. **P1 — Timer aktif hilang terlalu cepat saat footer menyempit.**
   `FOOTER_HIDE_ORDER` menyembunyikan `f-timer` setelah proses latar dan hitungan konteks, sebelum mode akses/model/mode kerja. Tes saat ini mengharapkan timer tersembunyi pada lebar 370 px (`desktop/test/desktop-store.test.ts:588`). Pertahankan footer satu baris, tetapi jadikan timer item terakhir yang disembunyikan ketika run aktif. Perbarui urutan dan ekspektasi test berdasarkan lebar elemen yang diukur.

3. **P2 — Empty state belum mengarahkan pengguna membuka proyek.**
   Welcome menampilkan empat aksi setara dan deretan ikon teknologi, tetapi tidak punya aksi buka/tambah proyek. Di sidebar, tombol tambah proyek hanya terlihat saat hover/fokus. Tambahkan satu CTA utama yang memakai alur `pickAndOpenWorkspaceFolder()` yang sudah ada; jangan membuat alur pemilih workspace kedua. Jika belum ada provider, pertahankan penanganan yang sudah ada. Sederhanakan aksi sekunder agar langkah awal mudah dipahami.

4. **P2 — Aksi sesi tidak punya fallback yang pasti untuk input tanpa hover.**
   Pin/arsip/hapus saat ini ditampilkan melalui `:hover` dan `:focus-within`; tombolnya berukuran 24 × 24 px. Jalur keyboard sudah tersedia lewat fokus, dan ukuran tersebut mencapai minimum WCAG 2.2 AA jika area target tidak bertumpang tindih. Untuk perangkat tanpa hover, tampilkan aksi pada sesi aktif/fokus saja agar sidebar tidak penuh tombol. Pertahankan hover untuk mouse, lokasi konfirmasi hapus, serta ukuran target minimal 24 px. Tandai sesi aktif secara aksesibel di samping kelas visualnya.

5. **P2 — Rekap tool berpotensi memotong informasi penting.**
   `.turn-act-strip` tidak membungkus dan menyembunyikan overflow; `.act-chip-text` memakai ellipsis. Pada rekap panjang, kategori atau jumlah gagal/berjalan di ujung teks dapat tidak terbaca. Izinkan paling banyak dua baris atau pakai ringkasan yang lebih pendek; kunci jumlah gagal/berjalan dan durasi agar tidak ikut menyusut. Pertahankan durasi di samping rekap, detail lengkap lewat panel yang sudah ada, dan tanpa centang/silang pada baris rekap.

6. **P3 — Footer mencampur bahasa Indonesia dan Inggris.**
   `renderFooter()` menampilkan `Build`/`Discuss` dan label permission mentah (`Auto`, `Ask`, `Unrestricted`), sementara Settings sudah dilokalkan. Gunakan label ringkas sesuai bahasa aktif, dengan tooltip/nama aksesibel yang menjelaskan fungsi lengkapnya.

## Urutan pengerjaan

### Fase A — Koreksi perilaku utama

- Benahi alignment prompt dan teks; selaraskan CSS desktop/breakpoint dengan tes yang sudah ada.
- Ubah prioritas footer agar timer run bertahan sampai item berprioritas lebih rendah disembunyikan.
- Revisi tes source yang sekarang berlawanan dengan tampilan yang dituju; jangan hanya mengganti assert tanpa memeriksa geometri aktual.

### Fase B — Alur mulai dan sidebar

- Tambahkan CTA proyek pada welcome kosong dengan reuse handler tambah proyek.
- Rapikan hierarki welcome menjadi satu tindakan utama dan pilihan sekunder yang relevan; hilangkan dekorasi yang tidak membantu langkah pertama.
- Tambahkan fallback tanpa hover untuk sesi aktif/fokus; verifikasi klik pin, arsip, dan hapus serta konfirmasi hapus.
- Pastikan sesi aktif diumumkan melalui semantik aksesibel, bukan warna/tebal teks saja.

### Fase C — Keterbacaan dan lokalisasi

- Cegah clipping status kegagalan, status berjalan, dan durasi pada rekap tool.
- Lokalkan label footer, title, dan nama aksesibel untuk Bahasa Indonesia/Inggris.
- Pertahankan transisi dan animasi yang menghormati `prefers-reduced-motion`.

## Kriteria selesai

- Prompt pendek/panjang tetap menempel di kanan pada lebar 960, 680, dan 560 px; teks di dalam prompt rata kiri, tombol aksi tidak menimpa teks, dan jawaban model tetap di kiri.
- Saat run berjalan, timer tetap terlihat pada lebar footer yang masih menyediakan ruang setelah item lain diprioritaskan ulang; footer tidak membungkus.
- Welcome kosong punya tindakan jelas untuk membuka proyek; pembatalan folder picker tidak mengubah sesi aktif.
- Aksi sesi dapat digunakan dengan mouse, keyboard, dan input tanpa hover; tidak ada aksi yang tertutup atau konfirmasi hapus yang berpindah lokasi.
- Rekap panjang tetap memperlihatkan status gagal/berjalan dan durasi; detail dapat dibuka dengan keyboard dan ringkasan tidak menampilkan centang/silang.
- Label footer konsisten pada Bahasa Indonesia dan Inggris; mode internal tetap memakai enum yang sama.
- Gaya hover tetap flat; indikator fokus keyboard yang terlihat tetap dipertahankan.

## Verifikasi setelah implementasi

- Jalankan typecheck Desktop dan test terarah `desktop/test/desktop-store.test.ts`; jangan menjalankan gate rilis penuh tanpa aba-aba pemilik.
- Periksa jendela native pada 960/680/560 px serta 125–150% DPI; cek prompt panjang, welcome kosong, timer aktif, rekap multi-tool/gagal, dan sidebar sempit.
- Uji navigasi Tab/Enter/Escape serta mode `hover: none`; bila tersedia, cek pengumuman sesi aktif dengan Narrator/NVDA.
- Cocokkan hasil test dengan geometri yang terlihat. Test regex saja tidak cukup untuk membuktikan alignment atau keterbacaan.

## Rujukan aksesibilitas

- [WCAG 2.2 — Content on Hover or Focus (1.4.13)](https://www.w3.org/WAI/WCAG22/Understanding/content-on-hover-or-focus): konten hover perlu dapat dicapai dengan fokus keyboard dan interaksinya tetap dapat dipahami; panduan ini tidak otomatis menyatakan pola aksi inline saat ini gagal.
- [WCAG 2.2 — Target Size (Minimum) (2.5.8)](https://www.w3.org/TR/WCAG22/#target-size-minimum): ukuran minimum pointer 24 × 24 CSS px dengan pengecualian tertentu. Target aksi sesi saat ini tepat di batas minimum, jadi jangan diperkecil.
