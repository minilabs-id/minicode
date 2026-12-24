# Audit Mendalam Render Narasi / Typewriter Streaming

Tanggal: 2026-12-23. Status: read-only atas implementasi typewriter Desktop
terbaru (`desktop/src/mainview/index.ts`).

## 1. Temuan risiko

### F1 — Backlog cap masih menghasilkan "kejar-kejaran" (sedang)
`appendStreamFlowDelta` memakai `streamTypeClock` per `.assistant-md`; jika
antrean > 380 ms, `typewriterStartDelay` langsung meng-unwrap semua
`.type-glyph` lalu reset clock. Saat model mengirim delta lebih cepat dari
tempo animasi, teks akan muncul sebagai ledakan berkala (ketik pelan → burst),
bukan aliran konsisten. Ini sumber utama rasa tidak mengalir.

### F2 — Belum benar-benar "sebaris sebaris" (sedang)
Unit animasi adalah kelompok karakter per delta (`STREAM_TYPE_MAX_UNITS = 36`),
bukan baris logis. Dalam satu paragraf panjang, unit-unit tetap bercampur
dalam satu blok; pergantian baris tidak menjadi batas antrean. Jika pengguna
ingin tiap baris muncul berurutan, granularitasnya harus per blok/baris
Markdown, bukan per chunk delta.

### F3 — Pergantian bentuk tail merusak antrean (sedang)
Saat `streamTailShapes` berubah (paragraf/heading/list baru),
`patchStreamingMarkdownEl` melakukan `oldTail.innerHTML = streaming.tailHtml`
dan `animateStreamTailBlock` hanya menganimasikan blok terakhir. Unit lama
yang masih antre hilang bersama innerHTML lama, clock di-reset, sehingga
urutan visual bisa melompat atau blok baru mulai sebelum blok sebelumnya
selesai.

### F4 — Spasi sudah dilindungi, tetapi ada risiko timing (rendah–sedang)
`wrapTypewriterTextNodes` sekarang membiarkan whitespace sebagai text node
langsung, jadi spasi tidak ikut `visibility:hidden`. Namun spasi baru muncul
segera saat delta tiba sementara kata sebelumnya masih antre, dan Markdown
tetap bisa menormalkan whitespace di batas blok. Perlu test DOM nyata untuk
memastikan tidak ada spasi hilang pada kombinasi `**bold**`, list, dan
newline.

### F5 — Timer cleanup lebih cepat dari animasi CSS (rendah)
`wrapTypewriterTextNodes` mengembalikan `durationMs` tanpa durasi
`--dur-instant` animasi `type-glyph-reveal`. Timer `durationMs + 80` bisa
meng-unwrap unit terakhir sebelum animasi CSS selesai. Efeknya kecil, tetapi
membuat timing tidak deterministik.

### F6 — Biaya grouping pada token panjang (rendah)
`Array.from(buffer).length >= groupSize` dipanggil tiap karakter dalam buffer.
Untuk delta sangat besar tanpa spasi (base64/minified JSON/kode), ini menjadi
O(n × groupSize) alokasi array. Perlu hitung panjang code point inkremental
atau pakai buffer char counter.

### F7 — Test belum membuktikan perilaku DOM nyata (tinggi untuk kepercayaan)
Test yang ada hanya source-string/unit store. Belum ada test/browser smoke
yang memeriksa:
- spasi `textContent` setelah animasi selesai;
- urutan visual unit saat delta datang sangat cepat;
- panjang antrean saat streaming 100 KB;
- perilaku saat tail innerHTML diganti.

## 2. Root cause utama

1. **Animasi per delta + delay absolut** membuat laju ditentukan oleh ukuran
   chunk, bukan oleh satu antrean aliran yang stabil.
2. **Backlog cap berbasis reset** mengubah antrean menjadi burst; solusi
   seharusnya mempercepat reveal secara adaptif, bukan membuang antrean.
3. **Tail diganti seluruhnya** saat struktur Markdown berubah, sehingga unit
   animasi yang tertunda ikut terhapus.

## 3. Rekomendasi desain yang lebih stabil

- Gunakan **satu antrean per `.assistant-md`** berisi unit logis (baris/blok
  Markdown atau potongan kalimat), dengan scheduler `requestAnimationFrame`:
  - teks target tetap dirender oleh Markdown streaming yang ada;
  - reveal dilakukan bertahap berdasarkan budget karakter/ms;
  - jika model lebih cepat, laju diadaptasi (bukan reset/burst);
  - jangan memakai `animation-delay` per delta sebagai sumber urutan.
- Jadikan pergantian blok Markdown **append-only**: blok selesai tidak
  diganti; hanya blok terakhir yang dipatch. Saat blok baru dibuat, masukkan
  ke antrean setelah blok sebelumnya selesai.
- Pertahankan whitespace sebagai text node; tambahkan test DOM untuk spasi di
  batas inline Markdown.
- Hitung panjang unit dengan counter (bukan `Array.from` berulang).
- Tambahkan metrik WebView opt-in (`longtask`, jumlah `.type-glyph`, umur
  antrean) dan smoke test fake provider untuk kalimat panjang.

## 4. Prioritas

1. Perbaiki antrean global + hapus reset burst (F1/F2).
2. Buat patch tail append-only untuk blok baru (F3).
3. Tambah smoke test DOM/WebView + test spasi (F4/F7).
4. Rapikan timer duration dan optimasi counter (F5/F6).
