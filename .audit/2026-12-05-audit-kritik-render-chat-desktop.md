# Audit dan Kritik Render Chat Desktop

Tanggal: 2026-12-05

## Cakupan dan batas

Audit source mencakup pipeline store → render turn → Markdown HTML, streaming delta, aktivitas tool, scroll, aksesibilitas, CSS, dan test Desktop. Laporan QA langsung 2026-12-04 mengukur modul nyata, bukan GPU/frame pada jendela WebView2 interaktif. Karena itu temuan visual di bawah merupakan kritik berbukti dari implementasi, bukan klaim hasil observasi layar.

## Ringkasan penilaian

Render chat punya fondasi teknis yang baik: segmen kronologis thinking/narasi/tool dipertahankan, render live dibatch melalui `requestAnimationFrame`, Markdown dan highlight code punya cache terbatas, data Markdown di-escape, dan transcript berusaha mempertahankan scroll, panel-scroll, serta seleksi teks. QA sebelumnya melaporkan Markdown 6 KB sekitar p50 0,42 ms dan cache hangat nyaris 0 ms.

Kompromi utamanya adalah memprioritaskan kekompakan dan kepadatan. Itu membuat aktivitas agen ringkas, tetapi transcript berpotensi kurang jelas untuk pengguna yang perlu melihat detail, memahami status gagal, membaca jawaban panjang, atau memakai pembaca layar.

## Kritik dan temuan

### P1: Seluruh transcript menjadi `aria-live="polite"`

- **Bukti:** `desktop/src/mainview/index.html` menerapkan `aria-live="polite"` pada `<main id="transcript">`; seluruh artikel turn lama dan terbaru berada di region yang sama. Delta live meningkatkan revision turn dan render memperbarui `article.innerHTML`.
- **Risiko UX:** pembaca layar dapat mengumumkan potongan baru atau perubahan subtree secara berulang tanpa batas pesan yang stabil. Bila perilaku WebView2 membacakan ulang container besar, hasilnya sangat mengganggu; belum diuji dengan NVDA/Narrator.
- **Kritik:** live region pada seluruh arsip chat terlalu luas. Target yang lebih baik adalah status turn/stream khusus dengan `role="status"` atau `aria-live` pada pesan aktif, sementara riwayat statis tetap navigable sebagai artikel/log.
- **Status:** risiko aksesibilitas kuat dari markup, dampak runtime belum diukur.

### P1: Ringkasan aktivitas satu baris dapat menyembunyikan detail

- **Bukti:** `.turn-act-strip` memakai `flex-wrap: nowrap` dan `overflow: hidden`; `.act-chip-text` juga ellipsis. Hasilnya merupakan satu baris thinking/tool/subagent yang dapat dipadatkan.
- **Risiko UX:** pada lebar main pane sempit, nama tool, jumlah, durasi, atau status dapat terpotong. Gagal/denied lebih penting daripada sukses, namun ringkasan masih perlu membiarkan pengguna melihat penyebab tanpa menebak bahwa chip dapat dibuka.
- **Kritik:** kepadatan mengurangi beban vertikal, tetapi affordance untuk membuka detail tidak selalu jelas. Kesalahan seharusnya selalu tampil sebagai ringkasan yang terbaca, bukan tersembunyi di belakang chip yang terpotong.
- **Status:** implementasi membuktikan clipping dapat terjadi; tingkat keterlihatan aktual perlu diuji pada lebar jendela kecil.

### P2: Paragraf dan list memakai `text-align: justify`

- **Bukti:** `.md-p`, `.md-list`, dan `.md-quote` memakai `text-align: justify`, `text-justify: inter-word`, lalu `text-align-last: left`.
- **Kritik:** perataan penuh umumnya kurang cocok untuk kolom chat yang berubah lebar; dapat membentuk celah kata tidak merata pada baris pendek dan memperlambat pemindaian teks. `text-wrap: pretty` membantu line breaks tetapi tidak menghapus efek justify.
- **Status:** pilihan desain yang dapat diperdebatkan, bukan bug fungsional. Perlu uji baca A/B pada resolusi dan panjang pesan berbeda.

### P2: Perubahan satu turn mengganti subtree `innerHTML`

- **Bukti:** `renderTranscript()` mempertahankan elemen article berdasarkan turn ID, tetapi ketika revision berubah ia membangun ulang seluruh isi article. Ada mitigasi khusus untuk seleksi teks, scroll panel, cache Markdown, serta prefix streaming.
- **Kritik:** strategi ini cukup baik pada jawaban biasa, namun pada jawaban panjang yang terus streaming bisa mengulang kerja DOM dan mengganggu fokus kontrol di dalam turn. Seleksi teks ditunda sampai selesai, sehingga pengguna yang sedang memilih teks dapat melihat pembaruan tertahan.
- **Status:** risiko arsitektur, bukan bug terukur. QA menyatakan fungsi parser cepat pada contoh kecil, tetapi tidak mengukur DOM commit/frame pada jawaban panjang dan banyak turn.

### P2: Scroll mempertahankan posisi numerik, bukan anchor konten

- **Bukti:** jika tak scroll ke bawah, `renderTranscript()` menyimpan `scrollTop` lama lalu mengembalikannya setelah perubahan tinggi konten. Perubahan konten sebelum viewport dapat menggeser pesan yang sedang dibaca meskipun angka scroll sama.
- **Kritik:** ini memberi perlindungan dasar dari auto-scroll paksa, namun bukan scroll anchoring semantik. Pada streaming di turn lama/replay, titik baca pengguna dapat bergeser.
- **Status:** risiko tepi yang perlu reproduksi browser dengan konten tinggi dinamis.

### P3: Teks Markdown rata penuh dan lebar jawaban

- **Bukti:** user bubble dibatasi `min(82%, 72ch)`, sedangkan assistant markdown tidak memiliki batas karakter umum yang setara; code/table punya pembungkus tersendiri.
- **Kritik:** asimetri user/assistant dapat membuat jawaban terasa memenuhi layar lebar dan meningkatkan panjang baris. Sebagian jawaban memang perlu ruang kode/tabel, jadi batas harus adaptif dan tidak memaksa semua elemen sama.
- **Status:** rekomendasi estetika/readability untuk diuji pada layar lebar.

## Yang sudah bekerja baik

- Urutan kronologis teks dan aktivitas dijaga saat event tool menyelingi narasi.
- Live rendering dibatch ke frame; prefix Markdown streaming dapat dicache.
- Cache Markdown/highlight dibatasi kapasitas; input besar melewati cache.
- Renderer meng-escape HTML dan menolak protokol URL berbahaya; tabel, list, nested list, fence panjang, URL seimbang, dan inline markup punya test.
- Panel detail menjaga posisi scroll internal saat update.
- Seleksi teks di turn yang sedang diperbarui ditunda, bukan langsung dihancurkan.
- Scroll-bottom control tersedia saat pengguna berada jauh dari akhir; laporan QA mengukur fungsi store/renderer dan alur replay.

## Validasi yang belum dilakukan

- NVDA/Narrator saat assistant mengirim delta token cepat dan history panjang.
- Frame time/long task pada jawaban 50–100 KB, banyak blok kode/tabel, dan sesi dengan ratusan turn.
- Scroll anchoring saat turn di atas viewport berubah atau data replay masuk.
- Clipping chip aktivitas pada lebar window 560 px dan sidebar terbuka.
- Kontras nyata, line length, dan keterbacaan pada WebView2 dengan skala DPI 125%/150%.

## Kesimpulan kritik

Render chat stabil dan dioptimalkan untuk kerapian, tetapi arah desain terlalu padat pada aktivitas serta terlalu luas pada live-region. Prioritas penyempurnaan sebaiknya: batasi pengumuman aksesibel ke turn aktif, pastikan status gagal/denied selalu terlihat, lalu uji pembacaan panjang dan scroll anchoring sebelum mengubah struktur DOM besar.