# Plan Penyempurnaan Menu Settings Desktop

Tanggal: 2026-12-24
Status: dieksekusi (Tahap A–C); controller event utama masih di index.ts dan dapat dipecah lanjut.
Orientasi: **sederhana, minimalis, flat** sesuai standar UI Desktop.
Ruang lingkup: `desktop/src/mainview/index.ts`, `desktop/src/mainview/styles.css`,
`desktop/src/bun/index.ts`, `desktop/src/bun/daemon-manager.ts`,
`desktop/src/shared/rpc.ts`, `desktop/src/shared/*` (DTO provider), test Desktop.

## 1. Prinsip desain

1. **Tidak menambah tab baru** kecuali benar-benar perlu. Empat tab sekarang
   (General, Models, Providers, Shortcuts) sudah cukup.
2. **Tanpa border, shadow, kartu berbingkai, atau modal baru.** Konfirmasi dan
   error tetap inline; tombol tetap teks/ikon.
3. **Satu layar satu tujuan**: daftar provider → form provider; General memisahkan
   konteks sesi vs aplikasi melalui label section, bukan kartu tambahan.
4. **Perubahan kecil yang terasa**: fokus utama pada kejelasan state dan
   pencegahan kehilangan input, bukan menambah kontrol.
5. **Bahasa dwibahasa** lewat `tr()` / `isEn`; label pendek.

## 2. Masalah yang disasar (prioritas)

### P0 — kehilangan data / kebingungan state
- Form provider tidak punya dirty-state; Back/close membuang input tanpa peringatan.
- API key lama tidak punya indikator “tersimpan”; placeholder ambigu.
- Tab General mencampur mode sesi (Work/Permission) dengan preferensi aplikasi.

### P1 — alur provider belum tuntas
- Belum ada validasi field spesifik dan tombol uji koneksi.
- Error provider hanya satu baris umum di bawah form.
- Daftar provider belum menampilkan status key/sync yang ringan.

### P2 — kenyamanan & arsitektur
- Modal Settings terlalu kaku (640×480); form panjang sempit.
- Tab terakhir tidak diingat.
- `renderSettingsPane` sangat besar dan penuh `innerHTML`, sulit dirawat/diuji.
- Pencarian provider belum ada saat daftar banyak.
- Beberapa teks settings belum menjelaskan efek opsi secara ringkas.

## 3. Desain UI yang diusulkan

### 3.1 Shell modal
- Tetap modal tunggal, flat, tanpa perubahan tema.
- Ukuran responsif sederhana:
  - lebar: `min(680px, 100%)`;
  - tinggi: `min(560px, calc(100% - 16px))` desktop, `calc(100% - 8px)` mobile.
- Header dan body tetap scroll terpisah; tombol aksi provider menetap di bawah
  body form (sticky di dalam pane, tanpa border).
- Ingat tab terakhir di preferensi lokal; buka Settings ke tab terakhir.

### 3.2 General (tetap satu tab)
- Bagi isi menjadi dua section berlabel kecil uppercase yang sudah ada:
  - **Sesi aktif**: Work mode, Permission mode.
  - **Aplikasi**: Bahasa, Notifikasi, Versi/Pembaruan.
- Saat tidak ada sesi aktif, baris sesi menampilkan teks redup “Buka sesi untuk
  mengubah mode” dan kontrol disabled (perilaku sekarang dipertahankan).
- Tidak menambah toggle/tema/zoom.

### 3.3 Providers — alur list → form
- **List**:
  - pencarian ringan di header hanya muncul bila provider > 4 (atau selalu
    sebagai input minimalis; rekomendasi: muncul saat > 4 agar tidak ramai);
  - baris: nama provider, base URL, jumlah model, ikon edit/hapus yang ada;
  - indikator key ringan: teks redup “Key tersimpan” / “Belum ada key”;
  - error sync terakhir (jika ada) tampil sebagai teks redup berwarna error,
    tidak menambah bingkai.
- **Form**:
  - field Base URL dan API Key dengan label yang ada;
  - status key: “API key tersimpan” + aksi teks “Ganti kunci” / “Hapus kunci”
    (tanpa modal; konfirmasi hapus inline di baris yang sama);
  - tombol **Test connection** (opsional, hanya bila backend mendukung),
    **Save**, dan **Back/Cancel**;
  - Back/Cancel/close saat dirty memakai `inlineConfirm` yang sudah ada:
    “Buang perubahan?”;
  - error validasi ditempel dekat field terkait; error jaringan/connection di
    bawah field key.
- Simpan perubahan hanya jika dirty; tombol Save disabled saat tidak ada
  perubahan atau sedang menyimpan.

### 3.4 Models (tetap sederhana)
- Pertahankan daftar dan pencarian yang ada.
- Tampilkan nama provider sebagai metadata redup pada baris model bila belum
  ada, tanpa menambah kolom baru.
- Jangan menambah modal pengaturan model; pilih model tetap satu klik.

### 3.5 Shortcuts
- Tidak berubah selain konsistensi teks dan memastikan tidak ada shortcut baru
  yang berbenturan.

## 4. Arsitektur renderer

Pecah `renderSettingsPane` menjadi modul-view kecil (tetap dalam
`desktop/src/mainview/`, tanpa framework baru):

- `settings-tabs.ts` — daftar tab, label dwibahasa, ikon, urutan.
- `settings-general-view.ts` — view + handler General.
- `settings-providers-view.ts` — list, search, form, dirty-state, inline confirm.
- `settings-models-view.ts` — daftar/pencarian model.
- `settings-shortcuts-view.ts` — tabel pintasan.
- `settings-controller.ts` — buka/tutup, tab aktif, fokus, scroll, delegasi event.

Aturan:
- Fungsi render menerima state + callback; tidak menyentuh RPC langsung.
- Event delegation per pane untuk tombol `data-*`, mengurangi assignment ulang.
- Repaint penuh hanya saat ganti tab/form; update field/error dilakukan pada node
  terkait bila memungkinkan.
- Pertahankan `restoreSettingsFocus` dan `preservePaneScroll`; tambah test unit
  untuk helper state dirty dan validasi.

## 5. Kontrak backend/control (aditif)

Perlu dicek dulu apakah DTO provider sudah membawa metadata key. Bila belum:

- Tambah field aditif pada DTO provider: `hasApiKey` (jangan pernah
  mengirim nilai key mentah ke renderer).
- Aksi provider di RPC:
  - `testProvider` (opsional): kirim baseUrl + apiKey sementara atau id provider
    yang tersimpan; host melakukan pengecekan terbatas tanpa menyimpan;
  - `clearProviderKey` bila aksi “Hapus kunci” disetujui.
- Semua validasi tetap di host (URL, key wajib saat provider baru, dsb);
  renderer hanya menampilkan error dari host.
- Tidak mengubah format config existing; key tetap disimpan di tempat yang sama.

## 6. Mitigasi risiko

| Risiko | Mitigasi |
|---|---|
| Perubahan UI dianggap besar | Hanya memperbesar modal, memecah section, dan menambah state form; tidak ada tema/tab baru |
| Kehilangan key saat edit | Metadata `hasApiKey` + placeholder “tersimpan”; tidak pernah mengirim nilai key ke renderer |
| Test connection bocor/berat | Timeout pendek, tidak menyimpan key saat tes, batasi percobaan; tombol opsional |
| Dirty confirm mengganggu | Hanya saat ada perubahan nyata; Esc/close memakai `inlineConfirm` yang sama |
| Regresi fokus/scroll | Pertahankan helper yang ada; test keyboard/tab/scroll |
| Perubahan kontrak RPC | Field/aksi aditif; klien lama tetap jalan |
| Daftar provider ramai | Pencarian hanya muncul saat jumlah provider melewati ambang |

## 7. Tahapan eksekusi

1. **Tahap A (P0, kecil):** pecah render pane per tab; tambah dirty-state dan
   konfirmasi inline Back/close; tambah `hasApiKey` metadata + label status key;
   section General “Sesi aktif/Aplikasi”; simpan tab terakhir.
2. **Tahap B (P1):** validasi field spesifik, tombol Test connection (bila
   backend disetujui), status key “Ganti/Hapus”, indikator sync ringan, pencarian
   provider saat > 4.
3. **Tahap C (P2):** ukuran modal responsif, polish shortcut/teks, test a11y &
   keyboard, benchmark ringan (tidak ada layout shift saat buka/tutup).
4. Setelah stabil: opsional evaluasi apakah General perlu tab terpisah—hanya
   jika data penggunaan menunjukkan kebingungan; default tetap 4 tab.

## 8. Verifikasi

- Unit test: dirty-state, validasi provider, `hasApiKey` tidak membocorkan key,
  pencarian provider, restore focus/scroll, pemilihan tab terakhir.
- Test DOM/view: render tiap tab, error field, confirm inline, disabled state.
- `tsc` root + Desktop, lint, test Desktop terkait.
- Smoke test WebView2 nyata: buka Settings, edit provider, Back dirty, Cancel,
  ganti key, uji koneksi (bila ada), tutup/buka ingat tab terakhir.
- Tidak menjalankan gate penuh tanpa aba-aba pemilik.

## 9. Keputusan pemilik yang diperlukan

1. Apakah tombol **Test connection** boleh melakukan request jaringan saat
   diklik (dengan timeout pendek)?
2. Apakah aksi “Hapus kunci” diperlukan, atau cukup “Ganti kunci”?
3. Ukuran modal baru (680×560) disetujui?
4. Apakah pencarian provider ditampilkan selalu atau hanya saat > 4 provider?
