# Audit stabilitas, UX, responsivitas, dan performa Desktop

Tanggal: 2026-12-07  
Lingkup: `desktop/` — renderer WebView dan fitur jendela utama. Audit ini tidak menjalankan release gate.

## Ringkasan

- Pada run awal audit, verifikasi Desktop belum hijau: `bun run typecheck` gagal pada satu import yang tidak dipakai.
- Pada run awal `bun run test`, 25 lulus dan 8 gagal dari 33 test (378 assertion). Mayoritas kegagalan merupakan pemeriksaan source/CSS yang tertinggal dari desain saat itu; satu assertion lampiran masih mengharapkan pesan khusus gambar setelah fitur diperluas ke semua berkas.
- Smoke test live hanya mengonfirmasi pembukaan/penutupan Settings dan toggle pencarian sidebar. Pengujian viewport dan interaksi sisanya tidak konklusif karena ukuran/posisi jendela berubah dan Computer Use melaporkan input langsung serta koordinat di luar batas. Saya berhenti mengirim input supaya tidak mengubah sesi yang sedang terbuka.
- Tidak ada test interaksi WebView end-to-end atau budget performa UI dalam suite Desktop yang dijalankan.

## Temuan

### P1 — Typecheck Desktop gagal

`bun run typecheck` melaporkan `TS6133`: `compactDesktopCategory` diimpor namun tidak digunakan di `desktop/src/mainview/index.ts:53`. Ini memblokir validasi tipe renderer pada checkout saat ini. Belum ada perubahan kode dibuat dalam audit ini.

### P1 — Suite Desktop gagal dan kontrak test tertinggal

`bun run test` menjalankan 33 test: 25 lulus dan 8 gagal.

- Test `stagePromptImageAttachments...` mengharapkan teks “Gagal menyiapkan lampiran gambar”, sedangkan implementasi sekarang mengembalikan pesan “lampiran berkas” karena dukungan lampiran sudah digeneralisasi. Assertion perlu diselaraskan dengan kontrak fitur baru.
- Test `UI desktop tetap flat...` mengharapkan outline keyboard `:focus-visible`; stylesheet saat ini menghapus outline dan hanya mengubah warna teks/ikon. Ini konflik kontrak test sekaligus perlu ditinjau sebagai aksesibilitas keyboard. Gaya fokus boleh tetap flat, tetapi indikator fokus harus jelas tanpa mengembalikan bingkai hover.
- Test footer, top bar/sidebar, tema, ikon/rekap tool, dan pengelompokan sesi masih memeriksa nilai atau struktur lama. Contohnya test masih mengharapkan grup pinned/per hari dan elemen menu repository lama, sedangkan desain aktif mengelompokkan sesi per proyek.
- Satu test gabungan markdown/store/bahasa Inggris juga gagal pada ekspektasi grup sesi lama; bagian markdown dan store race tidak boleh dianggap gagal tanpa memisahkan assertion-nya.

Daftar test yang gagal pada run ini:

1. `stagePromptImageAttachments menyalin lampiran ...`
2. `UI desktop tetap flat untuk pointer, tetapi fokus keyboard dan tombol ikon dapat diakses`
3. `formatProviderDisplayName ... footer bersembunyi bertahap tanpa wrap`
4. `custom top bar, window controls, dan sidebar resizable ...`
5. `Inter Variable lokal, palet anti-halation, micro-physics, dan container elasticity ...`
6. `ikon tool polos tanpa lingkaran serta summarizeToolGroup ...`
7. `penamaan sesi ideal ..., grup pin/arsip, menu titik tiga, switcher repo ...`
8. `markdown autolink & list campuran + store race/settled + format bahasa Inggris`

Kegagalan ini belum membuktikan delapan bug runtime. Sebagian besar berasal dari test source/CSS yang rapuh terhadap perubahan markup; test perlu dipecah menjadi kontrak perilaku yang memang diinginkan dan pemeriksaan runtime.

### P2 — Interaksi renderer belum dilindungi test UI nyata

Folder `desktop/test/` hanya berisi `desktop-store.test.ts`, `daemon-manager.test.ts`, dan `workspace-grants.test.ts`. Test store mencakup markdown, reducer, format, serta beberapa pemeriksaan source/CSS, tetapi tidak mengklik UI WebView. Belum ada test otomatis untuk:

- hover action proyek/sesi, collapse/expand, pin/arsip/hapus dan konfirmasi hapus;
- alur pencarian sidebar, navigasi tab Settings, pencarian model, serta layout modal pada viewport sempit;
- composer, lampiran berkas, copy/undo prompt, shortcut keyboard, approval/ask dialog, dan state tombol kirim/stop;
- resize sidebar dan jendela pada ambang breakpoint.

Untuk tes tindakan yang mengubah sesi atau memanggil provider, gunakan fixture/sandbox lokal—jangan memakai sesi pengguna yang sedang aktif.

### P2 — Risiko biaya render saat streaming belum diukur

Renderer sudah menggabungkan delta menjadi satu flush per `requestAnimationFrame` (`index.ts:333–350`) dan mempertahankan elemen turn yang tidak berubah (`index.ts:1635–1705`). Namun setiap flush tetap memindai daftar semua turn, lalu membangun ulang HTML turn yang berubah. Saat streaming, teks narasi dirender ulang; untuk teks panjang `splitCompletedMarkdownPrefix()` juga memindai baris teks aktif sebelum cache prefix dipakai (`index.ts:1440–1490`). Ini berpotensi menaikkan biaya seiring panjang history dan jawaban. Belum ada benchmark untuk history panjang, delta cepat, atau batas waktu frame.

Timer turn diperbarui tiap detik dan hanya menyentuh elemen timer aktif (`index.ts:579–596`); polling sesi latar berjalan tiap tiga detik selama ada sesi lain yang aktif (`index.ts:962–968`). Perilaku ini tampak dibatasi, tetapi belum ada test yang memastikan interval berhenti setelah status berubah atau saat renderer ditutup.

### P2 — Uji responsif live belum lengkap

Implementasi memindahkan sidebar ke mode sempit di bawah 780 px (`index.ts:162`, `774–816`), menata navigasi Settings horizontal di bawah 680 px (`styles.css:2737–2765`), dan memiliki aturan container 560/420 px (`styles.css:2689–2735`). CSS/handler sudah menyediakan jalur responsif, tetapi breakpoint tersebut belum diuji melalui test viewport otomatis.

Smoke test live tidak menyelesaikan resize boundary: selama pengamatan ukuran dan posisi window berubah, lalu aksi aksesibilitas menghasilkan koordinat di luar batas. Karena itu tidak ada klaim bahwa perilaku di bawah 780/680/560/420 px telah lulus.

## Smoke test live yang teramati

- `Ctrl+,` membuka Settings; tab yang tersedia: General, Models, Providers, dan Shortcuts. Escape menutup Settings.
- Toggle pencarian sidebar dapat berpindah antara mode terbuka dan tertutup.
- Tidak mengirim prompt, membuat/menghapus sesi, memilih berkas, atau mengubah pin/arsip karena aksi tersebut dapat mengubah data sesi atau memanggil provider.
- Smoke test terhenti ketika window berubah di tengah pengujian; kontrol sesi lain dan breakpoint responsif belum tervalidasi.

## Rencana tindak lanjut yang disarankan

1. Hapus import yang tak terpakai lalu jalankan ulang `bun run typecheck`.
2. Pecah dan perbarui delapan test gagal: ubah assertion lampiran ke kontrak umum, set ulang ekspektasi UI ke desain per proyek/flat saat ini, dan pisahkan test markdown dari pengelompokan sesi.
3. Tentukan indikator fokus keyboard yang memenuhi desain flat, lalu tulis test perilaku/aksesibilitas untuknya.
4. Tambahkan harness WebView berbasis fixture untuk alur sidebar, Settings, composer, attachment, undo, approval, serta shortcut tanpa menyentuh sesi/provider nyata.
5. Tambahkan matriks viewport 960, 780, 680, 560, dan 420 px beserta uji resize berulang; catat screenshot/regresi untuk setiap batas.
6. Ukur render streaming pada history pendek/panjang dan delta cepat. Jika biaya tumbuh melampaui target frame, buat jalur markdown incremental atau virtualisasi turn lama.

Audit awal tidak mengubah implementasi. Tindak lanjut eksekusi plan dan hasil verifikasi terbaru tercatat di [plan eksekusi](2026-12-07-plan-eksekusi-audit-ui-desktop.md).

## Hasil benchmark CPU setelah eksekusi

Perintah: `cd desktop; bun bench/ui-stream-smoke.ts` (run terakhir; fixture warmed).

- Store reducer, 120 delta setelah warmup: p95 0.009 ms (50 turn), 0.003 ms (250), dan 0.003 ms (1.000).
- Markdown renderer: p95 0.268 ms (1 KB), 1.735 ms (10 KB), dan 4.726 ms (50 KB).
- Angka ini mengukur reducer/markdown saja. Ia tidak mencakup full transcript scan, DOM replacement, style/layout, paint, atau IPC WebView, sehingga belum cukup untuk menutup audit performa visual.

## Eksekusi plan dan verifikasi terkini

- `bun run typecheck` pada `desktop/`: lulus.
- `bun test test` pada `desktop/`: 36 pass, 0 fail, 620 assertion (36 test di 3 file).
- Test tambahan memeriksa tab Settings/model/provider serta kontrak lampiran, copy/undo, pemulihan prompt, dan batas breakpoint sidebar.
- Harness klik WebView, screenshot matriks viewport, serta benchmark full render belum tersedia/lulus. Hasil ini memperbaiki dan memverifikasi baseline, tetapi bukan klaim semua interaksi visual sudah diuji otomatis.
