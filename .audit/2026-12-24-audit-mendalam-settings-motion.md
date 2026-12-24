# Audit Mendalam Settings + Motion/Efek

Tanggal: 2026-12-24
Status: audit/rencana, belum ada perubahan kode lanjutan.

## 1. General

**Temuan**
- Section Sesi aktif vs Aplikasi sudah memisahkan konteks, tetapi belum ada
  kalimat penjelas singkat saat sesi belum ada; kontrol hanya disabled.
- Work mode/Permission mode punya dua pintu (footer composer dan Settings) —
  keduanya membaca state yang sama, tetapi belum ada umpan balik visual yang
  sinkron saat Settings terbuka (footer tertutup modal).
- Toggle Notifikasi lokal tidak memeriksa izin OS/notifikasi browser; user bisa
  merasa “On” tetapi notifikasi tidak muncul.
- Versi/pembaruan memakai beberapa aksi inline; status update yang sedang
  berjalan dapat mengubah tinggi baris saat tombol berganti (meski ruang sudah
  dipesan sebagian).

**Penyempurnaan ideal**
- Tambahkan teks redup satu baris di bawah label section Sesi aktif saat
  `!hasSession`: “Buka sesi untuk mengubah mode ini.”
- Notifikasi: tampilkan status izin OS hanya bila API tersedia; jangan tambah
  modal/toggle baru.
- Semua baris General memakai pola label kiri + kontrol kanan konsisten; tidak
  ada kartu/border.

## 2. Models

**Temuan**
- `paintModels()` rebuild seluruh `innerHTML` setiap input pencarian dan setiap
  pemilihan model. Dengan ratusan model, ini memicu layout ulang, kehilangan
  posisi scroll/fokus pada kasus tepi, dan memicu animasi berulang.
- Recent models disimpan di localStorage; tidak ada penanda apakah model masih
  tersedia di provider (yang sudah dihapus otomatis disaring).
- `Context unknown` tampil di setiap baris tanpa metadata → noise visual.
- Reasoning select native berada di sisi kanan; label hanya tooltip/aria.
- Pencarian tidak mendukung filter provider terpisah; pencarian teks sudah
  mencakup provider + model.
- Tidak ada indikator loading saat provider/model dimuat ulang; hanya caret
  fokus dan toast saat error.

**Penyempurnaan ideal**
- Incremental render: update hanya daftar hasil saat query berubah, pertahankan
  scroll dan fokus; jangan rebuild node yang sama berulang.
- Sembunyikan `Context unknown` atau jadikan teks paling redup hanya saat hover.
- Tambahkan satu baris kecil status “Memuat model…” saat refresh; error inline
  di bawah heading, bukan hanya toast.
- Reasoning tetap native select; jangan menambah dropdown custom (minimalis).

## 3. Providers

**Temuan**
- Test connection sudah ada, tetapi state sibuk belum terlihat jelas (tombol
  hanya disabled); belum ada teks “Menguji…”/spinner.
- Hapus kunci menghapus referensi di config, tetapi tidak menghapus secret
  keystore lama; berpotensi meninggalkan secret yatim.
- `provider.test` memakai cache `detectModels` 30 menit; hasil tes bisa stale.
- Error backend masih satu baris `providerFormError`; tidak dipetakan ke field.
- Query pencarian provider hilang setelah repaint/back/edit/sync.
- Hapus provider sudah inline-confirm, tetapi belum ada konfirmasi bila
  menghapus provider yang menjadi model aktif di luar toast (sudah ada warning
  toast, cukup).
- Form masih dikendalikan handler besar di index.ts; view helper sudah dipisah.

**Penyempurnaan ideal**
- Label tombol berubah “Menguji…” + ikon spin saat request, tanpa modal/toast
  berlebih.
- Clear key juga menghapus secret keystore yang terkait (atau tandai orphanned
  untuk sweep) dan verifikasi tidak ada key yang bisa dipakai ulang.
- Test connection memanggil endpoint dengan bypass cache atau cache bust.
- Error validasi ditempel dekat field; error koneksi di bawah field key.
- Simpan query pencarian provider dalam state sementara; pulihkan setelah
  kembali dari form.
- Pertahankan flat: tidak ada kartu/status badge baru yang ramai; status key
  cukup satu frasa redup.

## 4. Shortcuts

**Temuan**
- Daftar statis di render `else` shortcut; rawan drift dari handler sebenarnya.
- Tidak ada pengelompokan (Chat, Navigasi, Approval, Settings, Dialog).
- Tidak ada penanda konteks aktif (Esc punya banyak arti).
- Tidak ada pencarian; masih wajar untuk jumlah sekarang.
- Label `Alt+1..4` benar, tetapi belum menyebut `Alt+1..4` hanya saat Settings
  terbuka.

**Penyempurnaan ideal**
- Definisikan satu tabel shortcut terstruktur (`group`, `keys`, `desc`,
  `context`) yang juga dipakai untuk menampilkan halaman.
- Tampilkan grup sebagai label section uppercase yang sudah ada, tanpa kartu.
- Deskripsi lebih spesifik per konteks; jangan menambah modal.

## 5. Shell, aksesibilitas, dan state

**Temuan**
- View helper sudah dipisah (`settings-parts.ts`, `settings-tabs.ts`), tetapi
  event handler semua tab masih satu fungsi `renderSettingsPane` raksasa.
- Modul baru disukai, namun masih ada state global (`providerDraft`,
  `pendingDeleteProviderId`, `providerSaving`, `modelFilterQuery`, dll.) yang
  tersebut di index.ts.
- Fokus & scroll sudah dipulihkan, tetapi test interaksi nyata belum lengkap.
- Modal 680×560 sudah diterapkan, responsif mobile ada, tetapi tab nav mobile
  horizontal belum punya fade/scroll affordance.

**Penyempurnaan ideal**
- Lanjutkan ekstraksi per tab menjadi controller kecil dengan state lokal per
  halaman, tanpa mengubah struktur DOM/ID agar test lama tetap valid.
- Gabungkan helper menjadi `settings/` folder (opsional, tanpa breaking import).
- Tambahkan test DOM/interaksi untuk provider dirty, test connection, clear
  key, search, dan tab preference.

## 6. Audit motion/efek Settings

**Temuan motion saat ini**
- `soft-modal-pop`: fade + scale 0.992 + translateY 2px. Backdrop memakai
  `backdrop-fade-in`. Halus, tetapi belum ada `prefers-reduced-motion` khusus
  untuk modal/pane.
- `settings-pane-rise`: semua child `.settings-page-body > *` dianimasikan
  bersamaan (opacity + translateY 2px), bukan stagger; saat ganti tab seluruh
  isi berkedip halus. Belum ada override reduced-motion.
- `model-search-slot`: animasi width + opacity/transform toggle; bagus secara
  visual tetapi transisi width memicu layout/paint di setiap frame; pada daftar
  panjang dapat tersendat. Reduced-motion belum menonaktifkan width transition.
- `provider-drill-enter/leave`: translateX + opacity. Nama “leave” sebenarnya
  menganimasikan form/daftar baru masuk dari kiri (bukan exit nyata); bisa
  membingungkan saat back. Reduced-motion sudah mematikan animasi ini.
- `provider-state`: transisi transform-only untuk konfirmasi hapus — sudah sesuai
  prinsip tanpa fade/scale dan sudah reduced-motion.
- `model-entry`/provider row: hover/focus hanya transisi warna; baik, flat.
- Tombol aktif/segmented: warna + weight; tidak ada efek berlebihan.
- Belum ada animasi seleksi model/penanda check yang eksplisit; perubahan
  `active` hanya mengganti warna/centang instan.

**Rekomendasi motion (tetap Calm Motion)**
1. Tambahkan blok global `@media (prefers-reduced-motion: reduce)` untuk semua
   animasi Settings: modal, backdrop, `settings-pane-rise`, search slot,
   provider drill/state, tombol busy.
2. Ganti animasi width search slot dengan transform/scale atau minimal
   nonaktifkan di reduced-motion; pertahankan tinggi tetap.
3. Stagger ringan hanya untuk section General (mis. 20ms antar section) atau
   hilangkan opacity pada pane rise; jangan menambah stagger pada daftar model
   (jank).
4. Selaraskan durasi dengan token `--dur-fast/smooth/exit/ease-morph`; tidak ada
   durasi hardcoded baru.
5. Saat model dipilih, gunakan perubahan state instan + centang; tidak perlu
   morph angka/teks tambahan karena daftar bisa panjang.
6. Tambahkan animasi tombol busy Test connection (spin ikon) dengan menghormati
   reduced-motion; jangan fade teks.
7. Pastikan tidak ada animasi yang memicu layout berulang pada daftar panjang:
   hanya `transform`/`opacity` untuk entry/hover; transisi width search dibatasi
   atau diganti clip/scale.

## 7. Prioritas eksekusi

1. **P0:** busy state Test connection, clear key membersihkan keystore,
   reduced-motion Settings lengkap, field-level error.
2. **P1:** incremental render Models, search provider persist, shortcut table
   terstruktur, status loading model.
3. **P2:** ekstraksi controller per tab + test interaksi DOM/WebView2.

## 8. Verifikasi yang disarankan

- Unit test helper + test DOM untuk setiap tab.
- Test reduced-motion dengan `matchMedia` stub dan cek computed animation.
- Benchmark Models 500+ item: waktu render search dan jumlah layout.
- Smoke WebView2 nyata: buka/tutup Settings, ganti tab, test provider, search
  model, reduced-motion.
