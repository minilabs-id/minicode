# Audit UI/UX Desktop — 2026-12-06

## Cakupan

- Repo Desktop `0.60.2`; inspeksi source dan jendela native WebView2 yang sedang berjalan.
- Tampilan chat aktif teramati pada sekitar `960 × 1040` px. Review mencakup sidebar, transkrip, composer, dan footer.
- Tiga temuan di bawah telah diperbaiki di working tree.
- Regresi dilindungi di `desktop/test/desktop-store.test.ts`; `bun run typecheck` Desktop lulus, test belum dijalankan.
- Setelah perubahan, jendela live menampilkan perataan kiri. Turn lama masih memakai markup yang sudah dirender sebelumnya; hasil daftar bernomor pada render ulang belum diamati.

## Temuan

### P2 — Nomor daftar berurutan kembali ke 1 setelah baris kosong

- **Bukti awal source:** sebelum perbaikan, loop `parseListBlock()` berhenti saat bertemu baris kosong sehingga item berikutnya dirender sebagai blok `<ol>` baru.
- **Bukti layar:** pada jawaban panjang yang sedang terbuka, beberapa item berurutan tampil sebagai `1.` berulang, meskipun isinya satu rangkaian.
- **Dampak:** urutan langkah dan referensi ke nomor langkah menjadi rancu pada jawaban yang memisahkan item dengan baris kosong.
- **Perbaikan:** daftar bernomor sejenis kini tetap satu blok melintasi pemisah kosong; fixture daftar bernomor melindungi urutannya.

### P2 — Justify membuat jarak kata tidak rata di jawaban panjang

- **Bukti awal source:** `desktop/src/mainview/styles.css` menerapkan `text-align: justify` pada paragraf, daftar, dan kutipan Markdown.
- **Bukti layar:** jarak antar kata melebar tajam di baris-baris paragraf jawaban yang memenuhi lebar kolom chat.
- **Dampak:** pemindaian teks panjang terasa lebih lambat, terutama pada kolom sempit atau baris dengan sedikit kata.
- **Perbaikan:** paragraf, daftar, dan kutipan kini rata kiri; kode dan tabel tetap memakai pembungkus masing-masing.

### P1 — Seluruh transkrip menjadi live region

- **Bukti awal source:** `desktop/src/mainview/index.html` memberi `aria-live="polite"` pada seluruh `#transcript`; `desktop/src/mainview/index.ts` mengganti isi artikel saat revisi turn berubah.
- **Dampak potensial:** Narrator/NVDA dapat mengumumkan ulang bagian riwayat saat jawaban streaming berubah. Perilaku aktual screen reader belum diuji.
- **Perbaikan:** transkrip tidak lagi menjadi live region. Satu region tersembunyi mengumumkan awal dan hasil turn live (selesai/gagal/dihentikan) sekali; perubahan token tidak memicu pengumuman berulang.

## Hal yang sudah baik

- Tombol utama yang terlihat pada layar punya nama aksesibel; label tombol kirim berubah sesuai fungsi kirim/stop/steer.
- Ada indikator `:focus-visible`, shortcut utama ditampilkan di tooltip, dan kontrol resize sidebar punya role separator serta dukungan keyboard.
- Composer, footer, dan navigasi sesi tetap terlihat pada layar utama.

## Batas pemeriksaan

- Hanya satu sesi dan satu ukuran jendela yang ditinjau; Settings/modal dan keadaan tool/error tidak diperiksa secara visual.
- Belum dijalankan pengujian Narrator/NVDA, DPI 125–150%, atau matriks jendela sempit.
- Test baru belum dijalankan; perilaku pengumuman aktual tetap perlu dikonfirmasi dengan screen reader.
