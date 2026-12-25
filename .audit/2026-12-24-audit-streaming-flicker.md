# Audit Render Streaming Jawaban Panjang (Desktop) — Penyebab Kelap-Kelip

Tanggal: 2026-12-24  
Lingkup: `desktop/src/mainview/index.ts`, `desktop/src/mainview/streaming-md.ts`, `desktop/src/mainview/styles.css`, `desktop/src/mainview/motion.ts`.

## Kesimpulan

Masalah "kelap-kelip" saat model menulis jawaban panjang **bukan** berasal dari GPU atau `rAF`, melainkan dari kombinasi **6 bug sinkronisasi DOM & typewriter** di jalur patch streaming markdown:

## Temuan (Urutan Dampak Terbesar)

### 1. [P0] Wipe + re-parse seluruh `oldTail` & kill typewriter tiap delta tak-appendable (`index.ts:5338-5348`)
- Saat delta markdown mengubah bentuk elemen sebelumnya sedikit saja (penutup `**bold**`, `` `code` ``, perubahan baris menjadi `<ul>`/`<table>`, atau saat `splitCompletedMarkdownPrefix` memajukan split), kondisi `nextLast.inner.startsWith(prevLast.inner)` dan `prevShapes.every(...)` bernilai `false`.
- Jalur fallback menjalankan:
  - `stopStreamTypewriter(el)` (mengosongkan antrean ketik yang belum tampil)
  - `oldTail.innerHTML = streaming.tailHtml` (menghancurkan & melukis ulang seluruh ekor hingga ~1.800+ char)
  - `animateStreamTailBlock(nextLast)` (jika elemen terakhir berganti, seluruh blok baru langsung disembunyikan ulang via `.type-glyph` / `clip-path: inset(0 100% 0 0)` lalu dibuka lagi).
- Efek visual: paragraf muncul → menghilang/terpotong → muncul lagi berulang-ulang.

### 2. [P0] Geser `prefixHtml` tiap ~512 char selalu memicu full tail reset (`streaming-md.ts:242-256`, `index.ts:5257-5348`)
- Setiap kali `tailLen > 512`, `splitCompletedMarkdownPrefix()` memindahkan blok yang sudah selesai dari `tail` ke `prefixHtml`.
- Di `patchStreamingMarkdownEl()`, node `prefixHtml` baru disisipkan ke depan `oldTail`, tetapi `prevShapes` masih menyimpan blok-blok yang baru dipindahkan.
- Akibatnya `nextShapes.length < prevShapes.length` → kedua jalur append gagal → selalu jatuh ke `stopStreamTypewriter(el); oldTail.innerHTML = streaming.tailHtml`.
- Efek visual: setiap ~512 karakter jawaban panjang, ekor jawaban berkedip satu kali penuh.

### 3. [P0] `rememberStreamMdPrefix()` tidak mengisi `streamTailShapes` (`index.ts:5353-5360`)
- Pada panggilan patch pertama setelah `rebuild` atau transisi fence→teks, `streamTailShapes.get(oldTail)` kosong sehingga kode mem-parse ulang `oldTail.innerHTML` (`index.ts:5302`).
- Jika `oldTail` sudah mengandung span `.stream-flow` / `.type-glyph`, perbandingan `nextLast.inner.startsWith(prevLast.inner)` terhadap HTML bersih **pasti gagal** dan memicu reset penuh `oldTail.innerHTML`.

### 4. [P1] `tryFinalizeStreamingAssistant()` selalu gagal untuk jawaban panjang (`index.ts:5363-5368`)
- Loop penjaga menolak **semua** child node selain `oldTail` (kecuali whitespace).
- Padahal setiap jawaban `> 1.800 char` atau yang punya code fence pasti memiliki node `prefixHtml` di depan `oldTail`.
- Akibatnya saat turn selesai (atau sebelum tool call), fungsi mengembalikan `false` → `el.outerHTML = parts[i]!` membongkar dan membuat ulang seluruh DOM jawaban multi-KB dalam satu frame.

### 5. [P1] Strategi typewriter `visibility: hidden` + flush > 240 unit + `groupSize` besar (`index.ts:5058-5160`)
- `STREAM_TYPE_MAX_UNITS = 36` membagi paragraf 360 char menjadi potongan 10 char per `.type-glyph`, jadi teks loncat per blok, bukan per huruf/kata.
- Saat blok baru masuk di jalur `nextShapes.length > prevShapes.length` (`index.ts:5325-5333`), elemen baru ditempel sudah terlihat 1 frame lalu langsung disembunyikan ulang oleh `animateStreamTailBlock()`.
- Bila antrean > 240 unit, seluruh sisa teks dipaksa tampil sekaligus (`is-visible`), lalu `finishStreamTypewriter()` membongkar ulang semua span `.type-glyph`/`.stream-flow` jadi text node.
- Catatan tambahan: `.md-p, .md-list, .md-quote` memakai `text-wrap: pretty; hyphens: auto;` (`styles.css:2396-2403`) — setiap perubahan node/teks selama streaming bisa menggeser pemecahan baris (*word-jump*).

### 6. [P2] Penutupan code fence memicu re-parse & re-highlight penuh (`index.ts:5263-5299`)
- Saat ```` ``` ```` penutup tiba, `streaming.fence` berubah ke `undefined`, sehingga node `[data-md-stream-fence]` lama langsung dibuang dan diganti `oldTail.innerHTML = streaming.tailHtml`.

## Temuan Tambahan Saat Eksekusi

7. **[P0] `nextLast.inner.startsWith(prevLast.inner)` selalu gagal untuk list/tabel/blockquote/bold/italic/code:**
   - Karena HTML elemen tersebut selalu berakhir dengan tag penutup (`</li>`, `</strong>`, `</code>`, `</td></tr></tbody>`), setiap delta baru gagal di jalur append dan me-wipe seluruh elemen.
   - **Solusi:** `tryPatchStreamingNodeInPlace()` di `desktop/src/mainview/index.ts` melakukan patch rekursif in-place pada anak terakhir (mempertahankan semua saudara sebelumnya dan hanya meng-append/mengganti leaf yang benar-benar berubah).
8. **[P0] `stopStreamTypewriter()` tidak menampilkan ulang unit `.type-glyph` yang masih antre:**
   - Saat berpindah ke fallback/fence, unit yang belum sempat diberi `.is-visible` tertahan di `opacity: 0`.
   - **Solusi:** parameter `revealPending = true` default di `stopStreamTypewriter()`.
9. **[P1] `splitCompletedMarkdownPrefix()` dipindai ulang tiap token saat ekor > 512 char (list/tabel panjang):**
   - **Solusi:** tambah `lastCheckedLen` pada `streamSplitCache` di `desktop/src/mainview/streaming-md.ts` dengan jeda minimal 160 char antar pemindaian ulang.

10. **[P2] Penutupan fence kini menambal blok kode di tempat** (`index.ts`, cabang `else if (wasFence)`):
    - Saat fence ditutup, node `[data-md-stream-fence]` yang sudah ada dipertahankan lalu diubah di tempat (hapus atribut streaming, salin ulang `pre code` ter-highlight final, dan isi `data-copy-text` pada tombol salin) alih-alih `oldTail.innerHTML = streaming.tailHtml`.
    - Blok teks yang muncul setelah fence dialirkan lewat antrean typewriter yang sama, dan antrean ketik prefix tidak lagi dihentikan paksa.

## Status Eksekusi

- **Selesai:** #1–#6 + #7–#9 sudah diterapkan di `desktop/src/mainview/index.ts`, `desktop/src/mainview/streaming-md.ts`, dan `desktop/src/mainview/styles.css`.
- **Teruji (2026-12-25):** `bun x tsc --noEmit` (root + `desktop/`) lolos; `cd desktop && bun test test` → 400 pass, 0 fail (50 file).
