# Audit Motion & Render Desktop — Plan dan Ide

Status: **audit read-only** (belum ada perubahan source). Tanggal: 2026-12-23.
Lingkup: motion/render WebView Desktop (`desktop/src/mainview/styles.css`,
`desktop/src/mainview/index.ts`, `desktop/src/mainview/streaming-md.ts`).
Verifikasi kontrak saat ini: 39 test motion/scroll/CSS lulus
(`motion-contract`, `sidebar-motion-contract`, `boot-motion-contract`,
`css-cascade`, `live-scroll`).

## Ringkasan audit

### 1. Ambalasi gerak terlalu ramai dan paint-heavy

- `running-shimmer-sweep` 2.8s linear infinite dipakai di dua tempat sekaligus:
  judul sesi running di sidebar (`styles.css` `.sb-sess-item.running:not(.active) .sb-sess-title`)
  dan `running-banner-text` di atas composer.
- `footer-timer-shimmer` 2.8s infinite di timer footer, `sheen-sweep` 2.2s infinite
  di chevron scroll-bottom, ditambah `sheen-sweep` 2 putaran di ikon selesai.
- Semuanya memakai `background-position` + `background-clip: text` → paint teks
  tiap frame; saat turn berjalan dan user scroll ke atas bisa ada 4 animasi
  paint bersamaan.
- `.modal-backdrop.runtime` memakai `backdrop-filter: blur(6px)`; saat dialog
  approval/ask terbuka, konten streaming di belakang tetap aktif → beban GPU
  tambahan dan gerak terasa berat.

Dampak: visual kurang tenang, CPU/GPU naik saat streaming, risiko frame drop di
WebView2/GPU lemah.

### 2. Enter/exit animation saling bertabrakan dan timer bisa memotong fade

- `setSmoothVisible` hanya menambah `.closing` lalu menyembunyikan dengan
  `setTimeout(closeMs)`. Elemen dengan `animation` dasar (`soft-modal-pop` 200ms,
  `backdrop-fade-in` 140ms, `soft-pop` 140ms, `scroll-bottom-pop` 140ms) tetap
  memakai animation saat `.closing`; CSS animation mengalahkan transition.
  Contoh: modal dibuka lalu ditutup <200ms → modal tidak ikut fade keluar,
  lalu hilang mendadak saat timer.
- Timer sering sama persis dengan durasi CSS: banner/scroll button 140ms vs
  transition 140ms, `.dropdown` 100ms vs 90ms, modal backdrop 160ms vs 160ms.
  Timer bisa fires sebelum frame terakhir transition selesai → potong halus.
- `closeMs` hardcoded tersebar (`140`, `160`, `110`, `100`), tidak diturunkan
  dari token CSS.

### 3. CSS token dan WAAPI JS tidak satu sumber

- CSS punya `--dur-instant:90ms`, `--dur-fast:140ms`, `--dur-smooth:200ms`,
  `--dur-exit:160ms`, `--ease-out`, `--ease-morph`.
- JS punya `MOTION_DURATION_MORPH = 200` dan
  `MOTION_EASE_MORPH = "cubic-bezier(0.4, 0, 0.2, 1)"` (index.ts:390-392), dipakai
  FLIP sidebar, FLIP Live, session switch, dan morph context menu.
- Kalau token CSS dilunakkan/diubah, animasi WAAPI tetap kaku; kontrak test juga
  mengunci string `MOTION_EASE_MORPH`/`MOTION_DURATION_MORPH`.
- `prefersReducedMotion()` memanggil `matchMedia` baru setiap pemanggilan.

### 4. Forced reflow & lifecycle animation kecil di jalur render

- `animateGroupSettle` memakai `el.classList.remove` → `void el.offsetWidth` →
  add class (forced layout) dan menunggu `animationend` tanpa fallback.
- `sb-live-item.is-new` juga hanya cleanup lewat `animationend`; pada
  `prefers-reduced-motion` animasi `none`, class dan listener bisa tertinggal.
- `setSidebarLoadingTarget` menghapus `.loading` dari semua baris lalu menambah
  ulang target; dipanggil di akhir `renderLiveSidebarSection`, sehingga saat
  sesi loading + live sidebar update, kelas loading churn tiap render.
- Indikator loading sidebar: interval JS 90ms mengubah `--sess-load-progress`
  sementara CSS transition `transform` 140ms → target transition terus
  tertimpa sebelum selesai (terasa agak karet).
- FLIP WAAPI (`elSidebarSessions.animate`, `row.animate`) tidak membatalkan
  animasi sebelumnya; update cepat bisa menumpuk.
- `applyLiveVisibility` membaca `getBoundingClientRect()` sebelum dan sesudah
  toggle `hidden` (dua forced layout) untuk FLIP.
- `renderTranscript` → `snapTranscriptToBottomNow` → `updateScrollBottomBtn`
  melakukan tulis `scrollTop` lalu baca layout lagi; `beginTranscriptBottomPin`
  melakukan snap langsung + rAF + nested rAF + timeout 90ms (hingga 4 snap).
- `animateTranscriptSessionSwitch` mentransform seluruh scroll container
  transkrip (area teks besar) 200ms; bisa membuat layer besar dan teks blur
  sementara di riwayat panjang.
- `animateContextMenuMorph` menganimasikan `height` (layout) walau menu kecil.

### 5. Pacing render streaming belum adaptif

- `scheduleLiveRender` sudah rAF-coalesced (baik), tetapi setiap flush selalu
  memanggil `renderTranscript` + `renderFooter` + `renderOutageBanner`.
- Tidak ada budget frame/adaptive throttle; saat delta sangat rapat dan patch
  transkrip + markdown tail berat, tetap dicoba tiap frame.
- Belum ada metrik biaya frame streaming (p50/p95, dropped frame) yang bisa
  diukur tanpa membuka profiler.

### 6. Gerak yang bisa dibuat lebih lembut (softness inventory)

- `soft-pop`: `translateY(4px)` + opacity 0→1, 140–200ms; bisa diturunkan ke
  2–3px.
- `soft-modal-pop`: `scale(.985) translateY(4px)`; untuk permukaan besar lebih
  baik `scale(.992) translateY(2px)`.
- `ctx-confirm-soft`: `translateY(-4px) scale(.985)`; bisa 2px / .994.
- `provider-drill-enter/leave`: geser 16px tanpa opacity → terasa keras; bisa
  ±8–10px + opacity 0.96→1, 160–180ms.
- `settings-pane-rise`: semua child `.settings-page-body > *` naik bersamaan;
  bisa satu animasi kontainer atau stagger halus dibatasi 2–3 item.
- Scroll keyboard `Home/End/PageUp/Down` memakai native smooth untuk jarak
  sangat jauh; bisa dibatasi jaraknya atau pakai durasi/ease lembut sendiri.
- `.app-sidebar`: transisi `width` 200ms membuat layout main column dihitung
  ulang tiap frame; isi sidebar sudah dipatok `--sb-content-w` (bagus), tapi
  reflow area utama tetap terjadi (terutama saat streaming).

## Ide perbaikan

### Ide inti: "Calm Motion"

1. **Satu sistem tempo**:
   - `--dur-tap`: 90ms (feedback tekan)
   - `--dur-quick`: 140ms (hover/exit kecil)
   - `--dur-enter`: 180–200ms (masuk lembut)
   - `--dur-exit`: 140ms (keluar)
   - `--ease-out`: cubic-bezier(0.22, 1, 0.36, 1) untuk masuk
   - `--ease-morph`: cubic-bezier(0.4, 0, 0.2, 1) untuk geser/FLIP/exit
   - JS membaca token CSS sekali di boot (fallback ke angka yang sama) supaya
     CSS dan WAAPI tidak pernah berbeda.
2. **Amplitude kecil**: transisi masuk maksimal 2–3px; scale permukaan besar
   maksimal 0.992; tidak ada bounce/overshoot.
3. **Motion budget**: maksimal satu ambient loop utama terlihat sekaligus
   (mis. banner running), sisanya statis/aksen warna; hilangkan animasi
   ambient saat `prefers-reduced-motion`, `doc-hidden`, dan idealnya saat tab
   tidak fokus.
4. **Satu mekanisme per elemen**: entrance pakai animation/transition saja,
   exit memakai transition yang sama atau `setSmoothVisible` yang menunggu
   `transitionend` + fallback timeout; saat `.closing`, animation entrance
   dibatalkan (`animation: none`) agar tidak menahan elemen.
5. **Compositor-first**: prioritaskan `transform`/`opacity`; hindari
   `background-position`, `width/height/max-width`, `backdrop-filter` di jalur
   panas. Untuk sheen teks, opsi paling aman: ganti dengan opacity/color halus
   atau satu sapuan transform dengan layer duplikat `aria-hidden`; opsi paling
   murah: kurangi jadi satu shimmer + warna aksen statis di elemen lain.
6. **Render pump adaptif**:
   - pisahkan dirty flag: `transcriptDirty`, `footerDirty`, `bannerDirty`;
   - coalesce per rAF; ukur `performance.now()` tiap flush;
   - jika biaya frame > ~8–10ms, naikkan interval minimum streaming (mis. 30ms)
     sampai frame kembali ringan; selalu flush final saat turn selesai;
   - flush footer/banner lebih jarang dari transkrip atau sebaliknya.
7. **Scroll stabil**:
   - satu pipeline `pinTranscriptToBottom` (tulis sekali, verifikasi 1 rAF,
     fallback 80ms hanya bila masih pinned & tinggi berubah);
   - `updateScrollBottomBtn` dijadwalkan/throttle, jangan baca layout berkali-kali
     dalam frame yang sama;
   - batasi smooth scroll untuk lompatan besar (Home/End) atau pakai animasi
     rAF pendek yang deterministik.
8. **FLIP & class lifecycle**:
   - simpan `Animation` per node di WeakMap, `cancel()` sebelum animasi FLIP baru;
   - skip `is-new`/settle saat reduced motion dan selalu sediakan fallback
     timer/`cancel` pembersih kelas;
   - `setSidebarLoadingTarget` idempotent (hanya ubah baris yang berubah);
   - loading ramp pakai rAF/ease kontinu atau samakan durasi transition dengan
     interval.
9. **Backdrop approval**: pertimbangkan menghapus `backdrop-filter: blur(6px)`
   dan cukup memakai dim gelap tipis (lebih flat, lebih ringan saat streaming
   di belakang dialog).
10. **Opsional (butuh keputusan desain)**: transisi `width` sidebar diganti
    snap lebar + fade/clip konten (`transform`/`opacity`) agar reflow main
    column hilang; kontrak sidebar saat ini mengunci `width var(--dur-smooth)`
    sehingga butuh persetujuan pemilik dan update test.

## Rencana eksekusi bertahap

### Fase 0 — Kontrak & guardrail (kecil, wajib dulu)

- Tambah helper JS `MOTION_DURATION` / `MOTION_EASE` yang membaca token CSS
  (fallback konstanta), ganti konstanta WAAPI; cache `matchMedia` + listener
  `prefers-reduced-motion`.
- Tambah test kontrak baru: token CSS = nilai JS, exit timer ≥ durasi CSS,
  `prefersReducedMotion` tidak membuat class animasi tertinggal.
- Daftar test yang sengaja perlu diupdate bila shimmer/gerak diubah:
  `desktop/test/css-cascade.test.ts` (2.8s infinite, sheen 2 putaran),
  `desktop/test/desktop-store.test.ts` (`MOTION_EASE_MORPH`,
  `MOTION_DURATION_MORPH`, settings enter, provider drill, scroll button sheen),
  `desktop/test/sidebar-motion-contract.test.ts` (lebar sidebar, bila opsi 10).

### Fase 1 — Softness & stabilitas buka/tutup (risiko rendah)

- Turunkan amplitude keyframe: soft-pop/scroll-bottom/toast 2–3px; modal
  scale .992 + 2px; ctx-confirm .994 + 2px; settings-pane-rise 2px; provider
  drill 8–10px + opacity.
- Perbaiki `setSmoothVisible`: durasi dibaca dari token, `transitionend` +
  fallback (+40ms), batalkan animation entrance saat `.closing`.
- Bersihkan residue animasi: `is-new` & `sb-group-settle` skip reduced-motion,
  fallback timeout cleanup, cancel animasi sebelumnya.
- `setSidebarLoadingTarget` idempotent; ramp loading lebih halus.
- `animateTranscriptSessionSwitch` lebih pendek/lembut (mis. 140ms, 2px) atau
  pindah ke fade ringan; kurangi snap berulang di `beginTranscriptBottomPin`.

### Fase 2 — Alur render streaming

- Render pump adaptif dengan dirty flags + pengukuran biaya frame + flush final.
- Kurangi layout read di jalur panas: pisahkan update tombol scroll, batch
  baca/tulis, throttle `updateScrollBottomBtn`.
- Instrumentasi opt-in metrik frame streaming (p50/p95, frame > 16ms) untuk
  memverifikasi sebelum/sesudah; jalankan smoke streaming panjang + sidebar
  toggle + modal approval.

### Fase 3 — Ambient motion & GPU (perlu persetujuan visual)

- Pilih arah shimmer: (A) satu ambient loop saja (banner running), sidebar/timer/
  chevron statis beraksen; atau (B) pertahankan shimmer lebih pelan/lembut
  (mis. 3.6s ease-in-out, kontras gradient diturunkan) dan pause saat tidak
  fokus. Update kontrak test yang mengunci 2.8s infinite.
- Hapus/lembutkan `backdrop-filter` pada backdrop runtime; ukur GPU/frame.
- Evaluasi opsi sidebar snap+fade (butuh approval pemilik + update test).
- Batasi smooth scroll jarak jauh; pertimbangkan animasi rAF pendek untuk
  PageUp/PageDown/Home/End.

### Fase 4 — Verifikasi

- `bun x tsc --noEmit` root + Desktop, `bun run lint`, seluruh test Desktop,
  test motion/scroll/CSS yang diperbarui.
- Smoke WebView dengan fake provider: streaming panjang, buka/tutup modal cepat,
  approval di tengah streaming, toggle sidebar saat turn, scroll user takeover,
  reduced-motion, jendela hidden/minimize.
- Bandingkan metrik frame/biaya render sebelum vs sesudah (jika Fase 2).

## Keputusan yang perlu dari pemilik

1. Shimmer: tetap ada tapi lebih lembut, atau kurangi jadi satu indikator?
2. Backdrop blur approval: dihapus (lebih flat/ringan) atau dipertahankan?
3. Sidebar collapse: tetap animasi lebar (kontrak sekarang), atau ubah ke
   snap + fade konten (perlu update kontrak UI)?
4. Eksekusi bertahap: Fase 0–1 dulu (aman), atau langsung 0–3?


## Status implementasi (2026-12-23)

Dieksekusi bertahap pada Desktop renderer:

- **Fase 0**: `desktop/src/mainview/motion.ts` menjadi sumber token CSS<->JS
  (`parseCssTimeMs`, `resolveMotionTokens`, `nextLiveRenderMinGapMs`,
  `FALLBACK_MOTION_TOKENS`), `prefersReducedMotion()` cache `MediaQueryList`,
  test `desktop/test/motion-tokens.test.ts`.
- **Fase 1**: amplitude keyframe diturunkan (2px/.992/.994), `setSmoothVisible`
  menunggu `transitionend` + fallback `+48ms`, `.closing` mematikan animation
  entrance, `is-new`/settle punya cleanup fallback & hormati reduced-motion,
  FLIP dibatalkan sebelum animasi baru (`playLayoutAnimation`), loading target
  idempotent, ramp loading 90ms linear, pin-bottom satu rAF + `updateScrollBottomBtn(0)`.
- **Fase 2**: render pump streaming adaptif (`nextLiveRenderMinGapMs`), flush
  langsung untuk event terminal turn, snapshot sesi lebih pendek (140ms, 2px).
- **Fase 3**: shimmer live diperlambat ke `--dur-ambient: 3.6s`; shimmer timer
  footer dan chevron scroll dijadikan statis; `backdrop-filter` approval dihapus;
  ambient dijeda saat `body.doc-inactive` (window tidak fokus); lompatan
  Home/End >2.5 layar memakai scroll `auto`.
- Keputusan yang dipilih: shimmer sidebar+banner dipertahankan (diperlambat),
  blur approval dihapus, transisi lebar sidebar dipertahankan sesuai kontrak.


## Lanjutan render kalimat, footer, dan morph angka (2026-12-23)

- **Render kalimat lebih mengalir**: `streaming-md.ts` selalu memakai wrapper
  `data-md-tail`; `patchStreamingMarkdownEl` melakukan append delta di tempat
  (multi-blok), membungkus delta teks dengan `.stream-flow` + WAAPI 140ms, dan
  `patchTurnArticle` mengoptimalkan append blok ekor (footer/klaster) agar node
  `.assistant-md` tidak di-rebuild; finalisasi turn memakai ulang node streaming
  yang isinya sudah sama.
- **Footer narasi geser**: `.turn-footer` baru/berubah dianimasikan slide
  `translateX(-5px) -> 0` + fade 140ms; label `#running-banner` yang berubah
  dianimasikan geser vertikal 4px.
- **Morph angka 0–9**: modul `desktop/src/mainview/number-morph.ts` +
  `.num-morph` CSS; digit lama/baru slide vertikal (`up`/`down`) 140ms; glyph
  lama dibersihkan setelah `animationend`. Dipakai pada hitungan rekap tool
  (`tool-recap-num`) dengan memori nilai terakhir per kategori.
- **Smoke WebView langsung** (aplikasi build terisolasi + fake provider lokal,
  3× `read_file` lalu streaming kalimat): `mdStable=true`, hitungan terlihat
  `1 read → 2 read → 3 read`, morph `1→2` dan `2→3` tercatat, 32 event
  `stream-flow`, 1 animasi `.turn-footer`, 7 animasi label banner, 0 error;
  glyph lama/stream-flow tertinggal = 0. Sumber/temp smoke sudah dibersihkan.
