# Plan Penyempurnaan UI/UX Desktop

Tanggal: 2026-12-05
Status: rencana, belum diimplementasikan.

Dokumen audit pendamping: `.audit/2026-12-05-audit-kritik-render-chat-desktop.md`.

## Prinsip

- Pertahankan perubahan lokal dan hindari redesign luas sebelum ada baseline visual.
- Dahulukan aksesibilitas, keterlihatan status penting, dan kestabilan alur chat.
- Ukur interaksi native pada WebView2, jangan menganggap unit test parser sebagai bukti kualitas UI.
- Tiap fase menyertakan baseline sebelum/sesudah dan regresi test.

## P0: QA baseline native dan metrik

**Tujuan:** membuat penilaian visual/performa bisa direproduksi sebelum perubahan besar.

**Cakupan:** build Desktop dari source terkini ke target output yang aman; uji jendela 560, 680, 1024 px, DPI 100/125/150%, sidebar terbuka/tertutup; siapkan transcript uji pendek, panjang, error, banyak tool, kode, tabel, dan streaming.

**Acceptance criteria:**
- Tidak ada clipping/overlap di composer, footer, tabel kode, menu, atau panel aktivitas pada matriks ukuran.
- Catat frame/long task selama stream 50 KB dan sesi 100 turn; target tidak ada long task >100 ms pada perangkat referensi dan dokumentasikan p50/p95 update commit.
- Simpan screenshot per ukuran sebagai artefak QA dan tandai build/commit yang diuji.

**Dependensi:** akses runtime WebView2 dan perangkat referensi; jangan menimpa build yang sedang dipakai tanpa koordinasi.

## P1: Model aksesibel untuk transkrip streaming

**Tujuan:** mencegah riwayat seluruh percakapan diumumkan berulang dan membuat turn aktif mudah ditemukan.

**Perubahan yang direncanakan:** ganti live region seluruh `#transcript` dengan struktur semantik untuk riwayat (mis. list/article) dan region status khusus untuk fase/hasil turn aktif. Hindari memindahkan fokus saat stream.

**Acceptance criteria:**
- NVDA dan Narrator mengumumkan user message/hasil turn baru sekali secara bermakna, bukan setiap render subtree.
- Delta teks token-per-token tidak menyebabkan pembacaan ulang seluruh jawaban atau artikel lama.
- Navigasi heading/article dan keyboard tetap bekerja, tanpa regresi select/copy.
- Otomasi test DOM memeriksa hanya status/region aktif yang live; uji manual screen reader dicatat dengan versi WebView2.

**Dependensi:** P0 baseline; tinjau announcement throttling agar teks stream tidak dibacakan terlalu cepat.

## P1: Aktivitas tool dan error yang lebih mudah dipahami

**Tujuan:** menjaga ringkasan padat tetapi membuat risiko dan hasil terlihat tanpa harus menebak interaksi.

**Perubahan yang direncanakan:** pada lebar sempit izinkan ringkasan multi-baris/overflow yang dapat diakses; prioritaskan failed/denied/running dan tampilkan alasan ringkas langsung. Tambahkan affordance ekspansi yang jelas dan nama/expanded state aksesibel.

**Acceptance criteria:**
- Tidak ada label/status chip penting terpotong pada viewport 560 px; jika ringkasan dipadatkan, semua detail dapat dicapai dengan keyboard.
- Failed/denied menampilkan sebab ringkas langsung di transcript dan detail penuh tetap dapat dibuka.
- Setiap kontrol expand punya role button, label yang menyebut isi, `aria-expanded` akurat, dan fokus-visible.
- Test fixtures mencakup 1, 3, 10 tools, failed + running, subagent, dan nama panjang.

**Dependensi:** P0. Jangan menambah tinggi default secara berlebihan; bandingkan density dan scanning.

## P2: Readability Markdown dan line length

**Tujuan:** membuat jawaban panjang mudah dipindai dalam berbagai lebar jendela.

**Perubahan yang direncanakan:** evaluasi `text-align: justify` versus left alignment; ukur line length; pertimbangkan batas lebar konten assistant yang adaptif, tanpa membatasi code/table secara tidak tepat.

**Acceptance criteria:**
- Uji paragraf 1–8 baris, bahasa Indonesia/Inggris, URL panjang, list, quote, kode, dan tabel pada 560/680/1024 px.
- Tidak muncul celah kata tidak merata; tidak ada horizontal overflow pada paragraf/list.
- Tabel/kode tetap dapat digulir horizontal tanpa menggeser seluruh transcript.
- Pilihan alignment diputuskan setelah review visual side-by-side, bukan hanya assertion CSS.

**Dependensi:** P0 screenshots dan review desain.

## P2: Rendering streaming dan state DOM

**Tujuan:** mencegah update satu turn panjang membuat long task atau kehilangan state interaksi.

**Perubahan yang direncanakan:** profil `renderTranscript()` pada turn panjang dan banyak turn; jika perlu, render inkremental hanya segmen yang berubah atau batasi update DOM ke turn aktif. Pertahankan Markdown cache, seleksi teks, code-copy, panel expand, dan scroll.

**Acceptance criteria:**
- Benchmark 50 KB streaming dan 100 turn: p95 commit <50 ms pada perangkat referensi; tidak ada long task >100 ms.
- Select/copy, fokus tombol, panel expand, dan scroll tidak hilang selama pembaruan unrelated.
- Test diferensial memastikan HTML akhir sama dengan renderer penuh untuk fixture Markdown/code/table/list.
- Tidak ada perubahan arsitektur sebelum profiling membuktikan bottleneck.

**Dependensi:** P0; jalankan setelah perbaikan semantic live-region agar dua variabel UI tidak berubah sekaligus.

## P2: Scroll anchoring dan kontrol baca

**Tujuan:** mempertahankan pesan yang sedang dibaca saat ukuran konten berubah.

**Perubahan yang direncanakan:** identifikasi anchor artikel/segmen di viewport sebelum render dan pulihkan relatif terhadap anchor, kecuali pengguna berada dekat bawah; sediakan kontrol “ke pesan terbaru” yang mempertahankan posisi fokus.

**Acceptance criteria:**
- Saat tidak dekat bawah, update/expand di atas viewport menjaga artikel anchor pada posisi vertikal ±8 px.
- Saat dekat bawah, stream tetap mengikuti pesan baru; saat pengguna menggulir menjauh, auto-follow berhenti dan indikator kembali.
- Test browser menguji gambar tinggi dinamis, panel expand, serta replay/switch session.

**Dependensi:** P0 WebView2 automation; hormati scroll anchoring native dan hindari perbaikan ganda.

## P3: Perapian affordance chat dan composer

**Tujuan:** membuat fungsi utama mudah ditemukan tanpa menambah keramaian.

**Perubahan yang direncanakan:** validasi placeholder composer, affordance attach, copy code/answer, status busy, serta distribusi informasi footer pada jendela sempit. Ubah hanya elemen yang gagal uji usability.

**Acceptance criteria:**
- Pengguna baru dapat menemukan attach, kirim, stop, model/workmode, dan cara membuka detail tool tanpa bantuan lisan dalam tes tugas singkat.
- Tidak ada tooltip sebagai satu-satunya sumber instruksi penting; target klik minimum diuji di DPI tinggi.
- Footer tidak menghilangkan status kritikal dan tidak membungkus menjadi baris yang menutupi composer.

**Dependensi:** P0 dan hasil usability singkat; jangan mengubah semua affordance sekaligus.

## Urutan eksekusi yang disarankan

1. Ambil baseline screenshot/metric native (P0).
2. Perbaiki semantic live-region dan validasi screen reader (P1).
3. Perjelas ringkasan aktivitas/error pada viewport sempit (P1).
4. Jalankan eksperimen readability dan line length (P2).
5. Profil dan optimalkan render/scroll hanya jika ada regressi terukur (P2).
6. Uji affordance composer/footer dengan pengguna baru (P3).

## Gerbang rilis UI

- Typecheck, lint, seluruh unit test Desktop lulus.
- Snapshot/visual review mencakup viewport dan DPI yang disepakati.
- Screen reader test untuk transcript dan kontrol utama dicatat.
- Benchmark sesi panjang dan streaming dibandingkan dengan baseline.
- Semua perubahan hanya mengubah area dalam scope fase dan tidak menimpa perubahan lokal lain.