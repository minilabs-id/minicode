# Plan eksekusi: stabilitas, UX, responsivitas, dan performa Desktop

Tanggal: 2026-12-07  
Dasar: [audit stabilitas UI Desktop](2026-12-07-audit-stabilitas-ui-ux-desktop.md)  
Status: dieksekusi sebagian pada 2026-12-07; hasil dan sisa validasi dicatat di bagian bawah.

## Batas kerja

- Lingkup hanya Desktop WebView. Pertahankan perubahan lokal yang sudah ada; jangan reset atau menimpa working tree.
- Tes alur memakai data sintetis dan RPC palsu. Jangan mengirim prompt ke provider, atau mengubah sesi nyata.
- Pertahankan arahan visual pemilik: flat, hangat, tanpa frame hover; fokus keyboard tetap harus terlihat dengan sinyal non-frame.
- Perubahan besar pada geometri/layout visual mengikuti gate konfirmasi di `AGENTS.md`. Gate rilis tidak dijalankan tanpa aba-aba pemilik.

## Tahap 1 — Pulihkan baseline verifikasi

1. Hapus import `compactDesktopCategory` yang tidak dipakai dari `desktop/src/mainview/index.ts`.
2. Jalankan `cd desktop; bun run typecheck` dan pastikan bersih.
3. Tinjau satu per satu delapan test gagal. Perbarui assertion hanya setelah disamakan dengan perilaku yang diminta:
   - pesan kegagalan lampiran berlaku untuk semua berkas;
   - sidebar mengelompokkan sesi per proyek;
   - menu repository/top bar lama tidak lagi menjadi kontrak;
   - urutan penyembunyian footer mengikuti prioritas UI sekarang;
   - gaya ikon, rekap tool, tema, dan responsif memeriksa perilaku, bukan potongan CSS rapuh.
4. Pisahkan test gabungan markdown/store dari test grup sesi. Pertahankan assertion markdown dan race-store yang masih valid.
5. Untuk fokus keyboard, putuskan dan uji indikator non-frame yang kontras; jangan menghapus aksesibilitas hanya agar test lama cocok.

**Selesai bila:** typecheck lulus dan seluruh test yang ada lulus dengan kontrak baru yang terdokumentasi, tanpa menonaktifkan assertion yang menguji perilaku.

## Tahap 2 — Tambahkan harness interaksi WebView terisolasi

Pilih mekanisme paling kecil yang cocok dengan dependensi repo (DOM test environment atau WebView automation lokal). Jangan menambah dependency runtime produk hanya untuk test. Mock seluruh RPC dan sediakan fixture proyek/sesi sintetis.

Uji kelompok fitur berikut:

- **Sidebar:** pencarian buka/tutup dan reset query; proyek collapse/expand; tombol tambah hanya muncul saat hover/focus; pin/arsip/hapus memanggil action yang benar; konfirmasi hapus muncul di slot tombol hapus; klik disclosure tidak mengaktifkan tombol tambah atau menggeser judul.
- **Settings:** empat tab berpindah dan menutup; pencarian model membuka/menutup tanpa menggeser list; model terpilih berada paling atas; konteks dan pilihan reasoning tampil bila metadata tersedia; provider form validasi, simpan, edit, batal, dan hapus memakai RPC palsu.
- **Composer dan turn:** input/resize prompt, lampiran teks/PDF/kode/gambar, remove attachment, copy dan undo prompt; submit success/reject/cancel/stop menguji pemulihan draft tanpa membuat turn yatim; tombol send/stop berganti state sesuai event.
- **Transkrip:** urutan narasi → rekap tool → narasi, timer durasi, expand/collapse rekap, scroll saat token masuk, retry/approval/ask state, serta tidak ada perubahan status silang saat sesi berganti.
- **Keyboard dan aksesibilitas:** Tab/fokus, Escape, Ctrl+, dan Ctrl+B; label tombol; reduced-motion; fokus terbaca tanpa frame hover.

**Selesai bila:** alur dapat diulang deterministik dengan RPC palsu dan tidak menyentuh provider, clipboard permanen, atau sesi pengguna.

## Tahap 3 — Matriks viewport dan kestabilan layout

Jalankan screenshot/interaction test pada lebar `960`, `781`, `780`, `779`, `680`, `560`, `420`, dan `360` px. Uji tinggi pendek serta tinggi normal pada lebar `420` dan `960`.

- Verifikasi sidebar desktop vs drawer tepat di batas 780 px.
- Verifikasi tab Settings horizontal di batas 680 px.
- Verifikasi footer, model/context, composer, lampiran panjang, dan tombol send tidak saling menimpa di container 560/420 px.
- Ulangi resize naik-turun beberapa kali; pastikan lebar sidebar tersimpan/ter-clamp, tidak jitter, tidak menghasilkan horizontal scroll, dan disclosure/plus tidak berkedip.
- Uji keyboard resize sidebar dan reset lebar default.

**Selesai bila:** semua elemen utama terlihat dan dapat dijangkau di tiap viewport; tidak ada overlap, layout shift berulang, atau overflow horizontal yang tidak disengaja.

## Tahap 4 — Benchmark performa streaming

Gunakan fixture sintetis dengan 50, 250, dan 1.000 turn; panjang narasi aktif 1 KB, 10 KB, dan 50 KB; kirim delta 30/60/120 kali per detik. Rekam durasi flush render p50/p95/p99, long task, jumlah rebuild DOM, dan memori sebelum/sesudah run lalu idle.

Target awal pada mesin referensi Windows yang sama:

- p95 flush tetap ≤16,7 ms untuk fixture normal 250 turn, 10 KB narasi, 60 delta/detik;
- tidak ada long task >50 ms yang berulang pada fixture normal;
- interval timer/poll berhenti ketika status idle dan tidak menumpuk setelah sesi berganti.

Jika target gagal, optimalkan berurutan: jangan scan ulang turn yang tidak berubah; lanjutkan markdown incremental/cache tail; baru pertimbangkan virtualisasi turn lama bila profil menunjukkan history DOM sebagai biaya dominan. Jalankan ulang benchmark yang sama setelah setiap perubahan.

**Selesai bila:** baseline dan hasil sesudah perbaikan tercatat dengan fixture, mesin, dan angka yang sama; tidak ada optimasi spekulatif tanpa bukti profil.

## Tahap 5 — Verifikasi dan laporan

1. Jalankan `cd desktop; bun run typecheck` dan `bun run test` pada kandidat hasil.
2. Jalankan test interaksi, viewport, dan benchmark yang dibuat di tahap sebelumnya.
3. Catat pass/fail, temuan yang tersisa, serta screenshot viewport di `.audit/`.
4. Jangan menjalankan `gate:fast`/gate rilis sampai pemilik meminta.

## Urutan dan dependensi

`Tahap 1 → Tahap 2 → Tahap 3 → Tahap 4 → Tahap 5`.

Tahap 1 memulihkan kemampuan memvalidasi perubahan. Tahap 2 menyediakan harness aman untuk UI; tahap 3 dan 4 memakai harness serta fixture yang sama. Bila tahap 2 menemukan perubahan geometri atau perilaku visual berdampak besar, hentikan implementasi visual pada temuan tersebut dan minta persetujuan sesuai `AGENTS.md`; pekerjaan test dan analisis lain tetap dapat dilanjutkan.

## Catatan eksekusi 2026-12-07

- **Tahap 1 selesai:** import tak terpakai dihapus; kontrak test Desktop diselaraskan dengan perilaku lampiran umum, sidebar per proyek, aksi sesi hover, ikon Bootstrap, shimmer, dan pemisah settings. Test markdown dipisah dari race-store. Fokus tetap flat tanpa outline; test memeriksa warna fokus/label kontrol dan pembatas garis pemisah.
- **Tahap 3 sebagian:** breakpoint sidebar diekstrak menjadi `isSidebarNarrowViewport()` dan diuji pada 960, 781, 780, 779, 680, 560, 420, dan 360 px; breakpoint CSS Settings/container ikut diperiksa. Belum ada screenshot atau pengukuran viewport WebView otomatis.
- **Tahap 4 sebagian:** tersedia benchmark CPU reducer dan markdown di [`desktop/bench/ui-stream-smoke.ts`](../desktop/bench/ui-stream-smoke.ts). Ini mengukur model/store dan parsing markdown, bukan DOM/layout/paint.
- **Verifikasi lokal dasar Tahap 5 lulus:** `bun run typecheck` lulus; `bun test test` menghasilkan 36 pass, 0 fail, 620 assertion. Verifikasi screenshot/interaksi dan benchmark DOM/paint belum dijalankan.
- **Tahap 2 sebagian:** test kontrak sekarang meliputi Settings, pencarian/urutan model, konteks/reasoning, form provider, lampiran, copy/undo, pemulihan prompt, hover, dan tombol sesi. Belum ada harness yang menjalankan klik/event UI WebView dengan RPC palsu. Smoke test live sebelumnya membuka/menutup Settings dan pencarian sidebar. Upaya disclosure proyek berhenti karena helper melaporkan `coordinate input geometry is unavailable`; aktivasi ulang gagal dengan `foreground window did not report a process id`. Input live dihentikan agar sesi aktif aman.
- Karena Tahap 2 belum menyediakan harness, pengujian alur attachment chooser, submit/cancel/stop, approval/ask, provider/model form, pin/archive/delete, dan resize visual tetap harus dilakukan di harness WebView sebelum menyatakan seluruh UI tervalidasi.
