# Audit UI/UX Desktop — jitter panel aktivitas, footer, dan thinking

Tanggal: 2026-12-10
Cakupan: `desktop/src/mainview/index.ts`, `desktop/src/mainview/styles.css`, `desktop/test/desktop-store.test.ts`
Sifat: audit baca-kode + suite Desktop + recheck live lewat CDP. Belum ada
perubahan kode aplikasi untuk temuan di bawah.

## Ringkas

Tidak ada kegagalan suite Desktop: **65 pass, 0 fail**. Dua cacat UX
terkonfirmasi langsung di app: seluruh turn dibangun ulang saat toggle dan panel
muncul tanpa transisi. Dua dugaan lain (footer mendadak, chip wrap saat
streaming) baru terbukti di kode dan belum direproduksi live. Satu cacat
aksesibilitas (fokus hilang, tanpa `aria-controls`) terkonfirmasi.

Penyebab utama: setiap toggle panel memanggil render ulang seluruh isi turn
(`article.innerHTML = ...`). Saat streaming, jalur yang sama juga berjalan
maksimal sekali per frame selama panel terbuka.

## Temuan

### 1. Toggle panel membangun ulang seluruh turn (root cause jitter)

- `renderTranscript()` menyusun signature yang mencakup panel terbuka, detail
  aktivitas, dan filter. Jika signature berubah, seluruh `article.innerHTML`
  diganti: `desktop/src/mainview/index.ts:2829-2871`.
- Klik chip thinking/rekap, baris tool, atau filter hanya mengubah state lalu
  menaikkan `turn.revision` dan memanggil `renderTranscript(false)`:
  `index.ts:4772-4830`.
- Efek yang terlihat/terasa:
  - semua teks, chip, dan panel di turn itu dibuat ulang dalam satu frame;
  - posisi hover hilang;
  - fokus keyboard jatuh ke `body` setelah toggle, karena elemen yang sedang
    fokus ikut dihancurkan;
  - reflow teks penuh dapat memicu lompatan satu frame, terutama pada turn
    panjang atau saat streaming;
  - panel yang terbuka ikut dibuat ulang pada setiap delta live
    (`scheduleLiveRender`, `index.ts:618-634`), lalu scroll internal panel
    dipulihkan secara manual (`index.ts:2852-2871`) — pemulihan ini sendiri
    dapat terlihat sebagai sentakan.

Ini bukan animasi CSS yang berulang. Animasi turn tidak ada; masalahnya
penggantian DOM utuh.

### 2. Panel terbuka tanpa transisi

- `.turn-expand-panel` hanya punya margin, background, dan max-height; tidak ada
  transisi masuk: `styles.css:1330-1343`.
- Recheck live: `transition-duration: 0s`, `animation-name: none`. Panel muncul
  seketika, jadi terasa keras.
- `renderTranscript(false)` mempertahankan `scrollTop` lama. Pada kasus yang
  diuji (transkrip di dasar, chip terlihat), panel 127px tetap terlihat penuh,
  jadi dugaan "panel terbuka di luar layar" **tidak terbukti**. Kompensasi
  viewport tetap relevan untuk panel tinggi, tetapi belum ada reproduksi.

### 3. Footer turn muncul mendadak (belum direproduksi live)

- Footer (Salin, durasi, jumlah berkas) hanya dirender saat status bukan
  `running`: `index.ts:2688-2712`.
- Saat turn selesai, footer disisipkan tanpa ruang cadangan atau transisi,
  sehingga konten di bawahnya berpotensi bergeser satu kali secara kasar.
  Ini baru temuan kode; belum ada turn selesai yang direkam saat recheck.

### 4. Rekap chip dapat berubah lebar selama streaming (belum direproduksi)

- `.turn-act-strip` memakai `flex-wrap`; isi rekap (kategori, jumlah, status
  gagal/belum pasti) berubah selama run.
- Perubahan jumlah/kategori dapat memindahkan chip ke baris lain. Sesi yang
  diuji statis, jadi perpindahan baris saat streaming belum terlihat langsung.

### 5. Cacat aksesibilitas pada toggle panel

- `aria-expanded` diperbarui, tetapi chip tidak punya `aria-controls` dan panel
  tidak punya `id` yang ditunjuk. Pembaca layar tahu status buka/tutup, tetapi
  tidak tahu region mana yang dikendalikan.
- Fokus keyboard hilang setelah toggle karena DOM diganti (lihat temuan 1).

## Recheck live (2026-12-10)

Desktop dev dijalankan dengan `--remote-debugging-port=9222`; viewport WebView
diemulasikan ke 1100x850 (bukan tarikan jendela native). Sesi yang diperiksa:
4 turn, 20 chip rekap tool, 4 footer, tanpa chip thinking.

Terkonfirmasi:

- Klik chip `3:6` membuka panel. `scrollHeight` transkrip 5002 -> 5133 px;
  panel 127 px dan terlihat penuh.
- Fokus dipindahkan ke chip sebelum klik; sesudahnya `activeElement` = `BODY`.
  Chip lama `isConnected: false`, chip baru node berbeda.
- Satu mutasi `childList` besar pada `<article>` (penggantian `innerHTML`),
  render sinkron 6,5 ms pada turn ini.
- Computed style panel: transisi 0s, animasi none. Panel tanpa `id`, chip tanpa
  `aria-controls`.
- Saat transkrip di dasar, `scrollTop` tetap 4277; panel di 379-507 dari tinggi
  viewport 850. Tidak ada lompatan viewport yang bisa direproduksi.

Belum terkonfirmasi / belum teruji:

- Panel terbuka di luar layar: tidak terjadi pada kasus yang diuji.
- Footer muncul mendadak: baru dari kode, belum ada turn selesai saat recheck.
- Chip wrap saat streaming: sesi statis; belum diukur.
- Thinking/subagent: tidak ada chip thinking di 5 sesi pertama yang dicoba.
  Chip subagent ada, tetapi belum dibuka pada recheck ini.
- Frame drop/CLS: tidak diukur. Render 6,5 ms saja belum membuktikan dropped
  frame; sensasi jitter saat streaming masih inferensi dari render ulang per
  frame, bukan angka frame timing.

Catatan metode: percobaan pertama memakai referensi chip lama setelah render
ulang sehingga hasilnya invalid. Angka valid di atas diperoleh dengan menyimpan
`turnId` + cluster key lalu mencari ulang node setelah render.

## Yang bukan penyebab

- `prefers-reduced-motion` sudah menonaktifkan animasi/transisi
  (`styles.css:3719-3733`).
- Panel sudah memakai `overflow-anchor: none` dan scroll internal dipulihkan.
- Suite store/render Desktop lulus; tidak ada regresi fungsional yang terdeteksi
  oleh test saat ini.

## Usulan perbaikan (bertahap, dampak UI terbatas)

Urut dari manfaat terbesar dan risiko terkecil:

1. **Patch lokal, bukan render turn utuh.** Saat toggle chip/detail/filter,
   perbarui hanya chip dan panel cluster yang bersangkutan; jangan ganti
   `article.innerHTML`. Pulihkan fokus ke kontrol yang sama setelah patch.
2. **Transisi panel yang tenang.** Tambah opacity + translateY 2-3px selama
   ~160-180ms dengan `--ease-out`; hormati `prefers-reduced-motion`.
3. **Kompensasi viewport (opsional).** Simpan posisi kontrol yang diklik dan
   jaga posisi visualnya bila panel yang dibuka sangat tinggi. Jangan tambah
   auto-scroll sebelum ada reproduksi panel terpotong.
4. **Footer masuk halus.** Fade-in singkat atau reservasi tinggi minimum agar
   tidak ada lompatan saat turn selesai; validasi dulu dengan turn nyata.
5. **A11y.** Beri `id` pada panel dan `aria-controls` pada chip; pastikan fokus
   kembali ke chip setelah toggle via keyboard.

Langkah 1, 2, dan 5 adalah perbaikan yang sudah terbukti diperlukan. Langkah 3-4
baru hipotesis dan perlu reproduksi sebelum dikerjakan.

## Verifikasi yang disarankan setelah perbaikan

- `cd desktop && bun x tsc --noEmit`
- `cd desktop && bun test`
- Uji app dengan CDP pada lebar 1440 dan 1024: buka thinking, rekap tool,
  detail tool, filter gagal; cek fokus keyboard, posisi scroll, dan screenshot
  sebelum/sesudah.
