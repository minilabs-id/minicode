# Audit Performa & UX UI Desktop — 2026-12-19

Ruang lingkup: renderer Desktop (`desktop/src/mainview/**`), alur data/polling yang memengaruhinya (`desktop/src/mainview/store.ts`, `desktop/src/mainview/format.ts`, `desktop/src/bun/daemon-manager.ts`), serta kontrak RPC terkait. Metode: audit statis kode/CSS, verifikasi titik panas di sumber, dan benchmark mikro parser Markdown di Bun (bukan profiler WebView2). Tidak ada perubahan kode dalam audit ini.

## Ringkasan eksekutif

- Fondasi UX sudah kuat: desain flat tanpa bingkai, konfirmasi destruktif inline, modal dengan focus trap + `inert`, `prefers-reduced-motion` dengan kill-switch global, penjagaan seleksi teks saat streaming, cache markdown/ikon yang terbatas, dan gate signature sidebar.
- Risiko performa utama bukan parser Markdown itu sendiri pada ukuran normal (benchmark: jawaban 4 KB ~0,43 ms/parse; 8 KB ~0,42 ms/parse; fence belum ditutup 18 KB ~0,64 ms/parse di Bun), melainkan **churn DOM per frame** (`outerHTML` blok tail), **biaya O(n) per delta** pada `syncTurnDerived`, dan **render/polling sidebar** untuk riwayat besar.
- Risiko UX utama: baris sesi di Settings tidak bisa dibuka lewat keyboard, pola ARIA combobox composer belum lengkap, fokus keyboard pada tab aktif nyaris tak terlihat, dan Tab di composer terkunci (intensional, tetapi beban aksesibilitas).

## Temuan performa

### P1 — Pipeline streaming membangun ulang terlalu banyak per frame
Bukti:
- `desktop/src/mainview/index.ts:4315-4371` — teks streaming <1800 karakter di-`renderMarkdownHtml` penuh tiap delta; ≥1800 karakter `splitCompletedMarkdownPrefix` memecah dan memindai seluruh baris tiap delta, lalu `renderMarkdownHtml(split.tail)` dipanggil ulang tiap delta. Saat batas prefix bergeser, prefix panjang di-parse ulang penuh (satu cache global `streamMdPrefixCacheKey`).
- `desktop/src/mainview/markdown.ts:460-466` — fence yang belum ditutup melewati `highlightCodeHtmlCached` dan selalu `highlightCodeHtml` segar; `escapeHtml(rawCode)` juga dihitung ulang untuk `data-copy-text`.
- `desktop/src/mainview/index.ts:4481-4487` — `buildTurnInnerHtmlParts` membangun HTML untuk **semua** blok turn tiap delta, walau `planTurnPatch` hanya memakai sebagian.
- `desktop/src/mainview/index.ts:4553-4567` — blok yang berubah diganti lewat `el.outerHTML = ...`, memicu parse HTML ulang dan menghancurkan node di dalamnya.

Dampak: makin panjang jawaban/blok kode yang di-stream, makin besar kerja per frame; tombol copy/fokus di dalam blok tail bisa hilang saat diganti; tinggi konten berpotensi berosilasi.

Rekomendasi:
1. Untuk streaming, pertahankan node blok tail dan patch isi dalamnya (`textContent`/targeted DOM) alih-alih `outerHTML`, atau minimal pertahankan/restore `document.activeElement` dan node kontrol yang sedang fokus.
2. Tambah cache per-fence/incremental untuk fence belum ditutup; hindari highlight ulang seluruh blok tiap delta (mis. highlight hanya saat fence ditutup atau throttle 100–150 ms di tail).
3. Bangun bagian HTML secara lazy: hanya blok yang berubah yang dirender ulang; jangan render ulang klaster tool/segmen selesai tiap delta.
4. Ganti `splitCompletedMarkdownPrefix` scan seluruh baris dengan pemeliharaan offset prefix inkremental, atau naikkan ambang + throttle.

### P1 — `syncTurnDerived` O(panjang total) setiap delta
Bukti: `desktop/src/mainview/store.ts:482-497`, dipanggil dari `appendTextSegment` (`569-586`) dan `appendThinkingSegment` (`548-567`).

Dampak: setiap delta delta-character mengiterasi semua segmen dan `join` ulang `assistantText` + `thinkingText` dari awal → O(n²) untuk jawaban/thinking panjang; main thread ikut bekerja walau UI hanya butuh segmen terakhir.

Rekomendasi: jaga `assistantText`/`thinkingText` secara inkremental (append delta pada segmen terakhir), dan hitung ulang penuh hanya saat segmen dihapus/diubah non-append atau saat diminta eksplisit (copy/snapshot).

### P1 — Sidebar dan polling bekerja untuk seluruh riwayat walau tidak ada perubahan
Bukti:
- `desktop/src/mainview/index.ts:2706-2720` — polling latar selalu aktif selama `visibilityState === "visible"` (3 dtk saat aktif, 12 dtk saat idle), termasuk saat jendela tidak fokus; setiap tick memanggil `listSessions()`.
- `desktop/src/mainview/index.ts:2902-3162` — `renderSidebarSessionsList` membangun ulang map, grup, urutan, dan string signature untuk semua sesi tiap dipanggil (dipanggil puluhan kali per menit dari event/poll/timer).
- `desktop/src/mainview/index.ts:8585-8588` — `elSidebarSearch.oninput` langsung memanggil render penuh tiap ketikan tanpa debounce/rAF; pencarian mem-bypass urutan beku dan membangun ulang grup tiap karakter.

Dampak: dengan ratusan/ribuan sesi, ketikan pencarian dan tick polling dapat memicu rebuild DOM/signature besar; konsumsi IPC/CPU saat jendela terlihat tetapi tidak fokus.

Rekomendasi:
- Debounce input pencarian (~80–120 ms) atau jadwalkan via rAF; pertimbangkan memakai `isComposing` untuk IME.
- Perlambat/hentikan polling saat `!document.hasFocus()` atau jadikan adaptif berdasarkan fokus + run aktif.
- Hitung signature sidebar secara inkremental atau cache per grup; pertimbangkan batas render + "load more" untuk proyek dengan sangat banyak sesi.

### P2 — Scroll handler membaca layout berulang tanpa throttling
Bukti: `desktop/src/mainview/index.ts:9061-9075` memanggil `isNearBottom()` (`1303-1305`) lalu `updateScrollBottomBtn()` (`1307-1318`) yang membaca `scrollHeight`/`scrollTop`/`clientHeight` lagi dan mengubah kelas/atribut pada tiap event scroll.

Dampak: potensi layout read/style work ganda per frame pada transkrip panjang; risiko jank saat scroll cepat.

Rekomendasi: satu pembacaan metrik per scroll (atau rAF-throttle), teruskan `dist` ke update tombol, dan hindari query/class toggle bila state tidak berubah.

### P2 — Backdrop blur penuh jendela pada dialog runtime
Bukti: `desktop/src/mainview/styles.css:3406-3412` memakai `backdrop-filter: blur(6px)` pada `.modal-backdrop.runtime`.

Dampak: compositing blur seluruh jendela di belakang dialog bisa mahal di GPU lemah/WebView2, terutama di atas transkrip panjang/animasi. Ini juga bukan elemen dekoratif yang wajib untuk standar flat.

Rekomendasi: uji di perangkat target; jika ada frame drop, ganti dengan backdrop solid transparan tanpa blur. Perubahan visual perlu persetujuan pemilik.

## Temuan UX & aksesibilitas

### P1 — Baris sesi di Settings tidak dapat dibuka dengan keyboard
Bukti: `desktop/src/mainview/index.ts:7584` merender `<div class="list-item sess-row" data-open-row=...>`; klik ditangani via `row.onclick` (`7647-7656`), tanpa `role="button"`, `tabindex`, atau handler Enter/Space. Tombol aksi di kanan memang muncul via `:focus-within` (`styles.css:4966-4977`), tetapi aktifitas utama "buka sesi" hanya bisa lewat tombol kecil `sess-open-btn` atau mouse.

Rekomendasi: jadikan area utama baris sebagai `<button>` (paling bersih) atau tambahkan `role="button"`, `tabindex="0"`, handler Enter/Space, dan `:focus-visible`; pertahankan tombol aksi sebagai sibling yang tidak men-trigger buka.

### P1 — Pola ARIA combobox composer belum lengkap
Bukti: `desktop/src/mainview/index.html:176-182` (`textarea#composer` tanpa `role="combobox"`/`aria-haspopup`), `desktop/src/mainview/index.ts:4900-4917` (atribut `aria-expanded`/`aria-controls`/`aria-autocomplete`/`aria-activedescendant` diset dinamis), `4923` (opsi `role="option"`).

Dampak: screen reader bisa tidak mengumumkan hubungan textarea ↔ listbox sugesti `@file`, sehingga navigasi panah/Enter tidak terbaca sebagai combobox.

Rekomendasi: pakai pola ARIA combobox lengkap (mis. `role="combobox"`, `aria-haspopup="listbox"`, `aria-expanded` awal, `aria-controls` konsisten) atau pola autocomplete yang sesuai; uji dengan screen reader.

### P2 — Fokus keyboard pada tab/item aktif nyaris tak terlihat
Bukti: `desktop/src/mainview/styles.css:3669-3681` — `.side-btn:focus-visible` = `--accent`, dan `.side-btn.active:focus-visible` juga `--accent`; aktif sudah memakai `--accent` + `font-weight: 600` (`3673-3676`). Standar AGENTS meminta hover/pressed/focus menguatkan warna ke `--text-strong` tanpa ring.

Rekomendasi: beri sinyal fokus non-bingkai yang jelas pada item aktif (mis. warna teks/ikon lebih terang atau penanda tipis yang disepakati), dan samakan dengan aturan fokus AGENTS. Perubahan visual perlu konfirmasi pemilik.

### P2 — Tab di composer terkunci (intensional, tetapi beban aksesibilitas)
Bukti: `desktop/src/mainview/index.ts:9269-9285` — `Tab` memutar Work mode dan `Shift+Tab` memutar Permission mode, keduanya `preventDefault`; komentar menyebut permintaan pemilik 2026-12-14.

Dampak: pengguna keyboard tidak bisa keluar dari textarea dengan Tab/Shift+Tab; harus memakai mouse atau shortcut lain. Ini bukan regresi tak sengaja, tetapi perlu jalur keluar yang terdokumentasi/terlihat (mis. Escape atau kombinasi khusus) jika ingin memenuhi navigasi keyboard penuh.

Rekomendasi: pertahankan perilaku bila itu keputusan produk, tetapi tambahkan jalur fokus keluar yang jelas (mis. `Ctrl+Tab` atau `Escape` sesuai desain) dan pengumuman/aria yang menjelaskan shortcut; jangan ubah tanpa konfirmasi pemilik.

### P3 — Label tombol copy kode selalu bahasa Inggris
Bukti: `desktop/src/mainview/markdown.ts:474` — `title="Copy code"` dan teks `copy` hardcoded, sementara UI lain mengikuti `state.lang`.

Rekomendasi: lokalisasi label/aria tombol copy kode memakai `tr(...)`/locale aktif.

### P3 — Dua jalur notifikasi in-app dengan gaya berbeda
Bukti: kartu notifikasi baru tanpa ikon (`index.ts:1375` dkk., `styles.css:5452+`), sementara `showToast` lama masih memakai `noticeIconForTone` (`index.ts:1337, 1469`) dan banner memakai ikon yang sama (`1894`).

Dampak: pengguna melihat dua gaya notifikasi (kartu teks vs toast berikon). Bukan bug fungsional, tetapi perlu keputusan desain apakah toast lama juga mau diseragamkan.

## Hal yang sudah baik / tidak ditemukan masalah berarti

- `prefers-reduced-motion` punya kill-switch global (`animation-duration/transition-duration: 0.01ms !important`) dan fallback visual untuk kilau running (`styles.css:5433-5450`, `5569-5616`).
- Konfirmasi destruktif inline sesuai standar; modal punya `inert`/focus trap; backdrop klik menutup modal (`index.ts:9082-9086`).
- Streaming tidak melawan scroll pengguna: ada takeover saat wheel/scroll ke atas, pemulihan follow saat kembali ke bottom, dan penangguhan rebuild saat seleksi/gestur panel (`index.ts:4570-4579`, `9019-9076`).
- Cache markdown dan highlight dibatasi (`markdown.ts:407-434`), cache DOM live-row dibersihkan; map ekspansi dibersihkan saat pindah sesi (`index.ts:3908-3910`).
- Sidebar memakai gate signature dan keyed-diff untuk baris proyek/sesi; tidak rebuild penuh bila signature sama (`index.ts:3119-3162`, `3212-3328`).
- Timer berjalan mem-patch teks durasi di tempat, bukan `renderFooter()` penuh tiap detik (`index.ts:1913-1936`).
- Token kontras dan layout responsif sudah punya catatan/penyesuaian eksplisit; breakpoint utama `680px` dan container query footer sudah ada.

## Catatan verifikasi

- Temuan kode diverifikasi langsung dengan membaca sumber; benchmark parser dijalankan dengan Bun + `renderMarkdownHtml` (angka bukan pengganti profiler Chromium/WebView2).
- Tidak ada perubahan file sumber dalam audit ini; rekomendasi P1 yang mengubah UI/geometri perlu konfirmasi pemilik sebelum diterapkan.
