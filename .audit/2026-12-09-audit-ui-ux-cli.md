# Audit UI/UX CLI/TUI 2026-12-09 — mendalam (terverifikasi kode)

Status: audit mendalam, belum diperbaiki. Pasangan dari audit Desktop — ini sisi terminalnya.
Metode: 3 klaster penelusuran paralel (layout TUI, keyboard/composer, modal/approval/a11y) + verifikasi manual dua klaim terburuk (approval default Allow; history tak pernah ter-seed).

Ringkasan: yang paling berbahaya di CLI adalah **approval default Allow satu ketukan**, **riwayat yang hilang tiap restart**, dan **layout yang berubah brutal di ambang lebar 120 kolom**. Sisanya adalah modal yang menghukum user lambat dan shortcut yang tak terlihat.

---

## HIGH

### H1 — Approval default Allow; satu ketukan langsung setuju — CONFIRMED
- `src/ui/approval/prompt.ts:156` `let sel = 0`.
- Urutan pilihan (`518-524`): Allow Once pertama, Always kedua, Deny terakhir. Default sorot = Allow.
- Enter langsung submit pilihan (`193-195`); huruf cepat `y/a/n` langsung selesai dalam satu ketukan (`226-232`), tanpa langkah konfirmasi.
- Risk tier + diff preview memang ditampilkan (`502-506`), tetapi default berbahaya + tombol instan berarti satu Enter/y liar menyetujui aksi mutatif/ireversibel yang tidak pernah dipilih sadar.
- Label "[a] Always" (`src/ui/i18n/en.ts:91`) tidak pernah menyatakan ruang lingkup persistensi (perintah persis? tool+args?). "Always" adalah tebakan.
- Dampak: persetujuan tak sengaja pada aksi berisiko; ruang lingkup grant tak jelas.

### H2 — Riwayat prompt tidak pernah melewati restart sesi — CONFIRMED
- `src/ui/tui/app.ts:470`: history in-memory mulai kosong.
- `cli/tui.ts:53` mengimpor `loadHistory`, tetapi hanya dipakai untuk readout `/sessions history` (`2322`). `new TuiApp(...)` hanya menerima `initialDraft` (`2753-2761`); history disk tidak pernah di-seed ke app dan tidak pernah ditulis balik.
- Komentar header `cli/tui.ts:11` mengklaim prompt tersimpan ke `~/.minicode/history` — klaim basi: jalur `/sessions history` membaca disk, tetapi recall ↑/↓ hanya hidup dalam satu proses.
- Dampak: setelah restart, ↑/↓ dan Ctrl+R tidak mengingat sesi sebelumnya. Fitur yang terlihat ada, tapi amnesia tiap sesi.

### H3 — Terminal kecil ditolak dengan diagnosis yang salah — CONFIRMED
- `src/ui/tui/app.ts:654,656` menolak terminal di bawah 10 baris/20 kolom (`219-220`) sebelum/segera setelah alt-screen dibuka.
- `cli/tui.ts:3057-3066` menyamakan semua penolakan (non-TTY, terlalu kecil, gagal buka layar) menjadi `tui.noTty`, yang hanya menyebut "≥10 baris" (`src/ui/i18n/en.ts:503`) — padahal string benar dua dimensi ada tak terpakai di `en.ts:504`.
- Dampak: meluncurkan di split-pane pendek langsung exit 1 dengan pesan "butuh TTY" yang menyesatkan, bukan ajakan resize.

### H4 — Geometri kolom terpusat punya tebing keras di 120×20 — CONFIRMED
- `src/ui/render/chat-column.ts:3-5, 21-22`: beralih dari full-width ke 50% begitu kedua ambang terpenuhi. Melewati 119→120 kolom menjatuhkan lebar isi 113→54 kolom (setelah margin frame 3+3 di `app.ts:3555`); turun 20→19 baris membatalkan pemusatan di terminal lebar.
- Dampak: sekadar membesarkan/mengecilkan jendela membelah dua (atau melipatgandakan) panjang semua baris dan me-rewrap seluruh transkrip. Terasa seperti layout "melompat".

---

## MEDIUM

### M1 — Ctrl+R bukan pencarian inkremental; match hilang saat ketik/panah — CONFIRMED
- Query adalah baris saat tekan pertama (`app.ts:2334`); Ctrl+R berulang hanya cycle match modulo (`2358`); ketik karakter apa pun (termasuk menyempurnakan query) membatalkan pencarian (`1277-1285`).
- Pencarian tidak pernah menyetel `histIdx`, jadi ↑ sesudahnya melompat ke entri terbaru (`2311-2318`), membuang match Ctrl+R.
- Dampak: user yang mengharapkan incremental search ala readline kehilangan match begitu mengetik atau menekan panah.

### M2 — Tab tiga tugas, keadaan mati senyap, tak discoverable — CONFIRMED
- Tab: melengkapi menu bila terbuka; return senyap bila draft tak kosong (`app.ts:1522-1523`); selain itu cycle WorkMode. Shift+Tab: cycle permission.
- Selama turn sibuk, Tab/Shift+Tab/Ctrl+R senyap tak berfungsi. Tidak ada petunjuk di composer; satu-satunya dokumentasi di `/help` dan footer title-case.
- Nuansa tambahan (dikonfirmasi): Enter engine mengirim `pickSelected` bila `sel>=0`, selain itu baris mentah (`prompt-engine.ts:352`), digabung default `sel=-1` di `computeMenuState` — jadi perilaku Enter bergantung apakah ↑/↓ pernah ditekan; Tab justru memilih `hints[0]` untuk `sel=-1` (`348`).
- Dampak: tombol yang sama terasa "rusak" tergantung konteks yang tak dijelaskan.

### M3 — Idle 90 detik menghancurkan pekerjaan yang sedang diketik — CONFIRMED
- Timer dua fase 80s warn + 10s grace (`src/ui/screens/form.ts:180-181`) memanggil `finish(true)` membuang seluruh draft (`197-205`), membatalkan picker (`picker.ts:231-243`), dan auto-deny approval tertunda (`prompt.ts:268-279` → deny `596`).
- Peringatan menggantikan seluruh footer (`window.ts:55-61`), menyembunyikan hint yang dibutuhkan pembaca lambat.
- Dampak: user yang jeda membaca diff panjang atau mencari API key kembali ke form hilang (termasuk field rahasia) atau approval yang ter-deny senyap.

### M4 — Esc pertama tidak membatalkan, dan tak ada yang menjelaskannya — CONFIRMED
- Picker filterable: Esc #1 hanya mengosongkan filter (`picker.ts:422-434`).
- Form: Esc #1 mengembalikan field saat ini (`form.ts:508-515`).
- Satu-satunya affordance adalah "Esc" redup polos di pojok judul (`dialog.ts:150`); footer sengaja menghilangkannya (`window.ts:63-67`).
- Dampak: user menekan Esc untuk mundur justru kehilangan teks filter/edit field, tanpa umpan balik "tekan Esc lagi untuk batal".

### M5 — Tangga kompaksi footer adalah dead code — CONFIRMED
- `paintWorkMode`/`paintPermissionMode` mengabaikan argumen `style` (`src/ui/footer.ts:93, 104`), jadi tangga lima-grup di `footer.ts:292-326` tidak pernah benar-benar menyingkat label.
- Kompaksi nyata pertama adalah menghapus CWD, lalu model+CWD+timer (`328-369`, truncasi elipsis akhir `369`), sementara timer idle `00.00.00` memakan ~10 kolom permanen (`app.ts:3773`).
- Dampak: di terminal sempit, footer kehilangan konteks model/CWD sekaligus, bukan menyusut bertahap.

### M6 — Composer 1↔2 baris dinamis melawan kontrak tinggi tetap — CONFIRMED (dari klaster layout)
- Komentar `app.ts:147-153` mewajibkan blok 2 baris tetap agar transkrip tak bergeser, tetapi `composerHeight` menghitung ulang secara dinamis dan penyesuaian `viewH` mengikuti (`3572-3581`).
- Dampak: saat teks composer wrap dari 1 ke 2 baris, viewport transkrip menyusut — konten di bawah bergeser, bertentangan dengan kontraknya sendiri.

### M7 — Restore alt-screen pada sinyal fatal hanya ada di TuiApp — CONFIRMED parsial
- Di luar TuiApp (modal/alt-screen lain), jalur restore sinyal fatal tidak terpusat; modal yang terbuka saat proses dibunuh berisiko meninggalkan terminal dalam keadaan rusak. (Klaster modal melaporkan ini; TuiApp sendiri menangani miliknya.)

## LOW

### L1 — Dukungan screen-reader opt-in, minimal, approval saja — CONFIRMED + suspected
- Satu-satunya live-region adalah satu baris stderr di belakang `MINICODE_A11Y=1` yang hanya menyebut nama tool (`prompt.ts:439-440`, teks `en.ts:100`) — tanpa risk tier, perintah, atau opsi.
- Picker/form/manager/watchdog: diam total.
- Suspected: model repaint layar-penuh + parkir kursor (alt-screen `paintRegion`) kemungkinan inkohheren untuk SR terminal, membuat modal nyaris bisu secara default.

### L2 — Caret berkedip mengabaikan reduced-motion — CONFIRMED
- Semua modal memarkir caret bar berkedip (`DECSCUSR 5 q`, `screen.ts:42`; diterapkan `261, 273, 283`).
- `motionReduced()` (`motion.ts:13-16`) dikonsultasikan spinner/loading/status, tetapi tidak pernah oleh `screen.ts`.
- Dampak: user dengan `MINICODE_MOTION=0` (vestibular/fotosensitivitas) tetap dapat caret berkedip abadi di semua modal.

### L3 — Warna sebagai satu-satunya pembeda status di beberapa tempat
- Mode/footer dan status modal banyak mengandalkan warna (hijau=Build, biru=Discuss, merah=unrestricted) tanpa label teks redundan di semua jalur. Di terminal mono/warna-aman parsial, makna hilang. (Sebagian sudah ditutup title-case footer; sisa jalurnya tetap warna-sentris.)

---

## Yang sudah baik (jangan dirusak)
- Kontrak terminal tertulis (`docs/TERMINAL_CONTRACT.md`) dan invariant satu-repaint sinkron per event di TUI.
- Ratchet sticky-tail + live-tail cap agar narasi committed tak terdorong keluar viewport.
- History search ada (meski bukan inkremental) dan draft undo stack ada.
- Watchdog timeout untuk modal (`withTimeout`) mencegah popup menggantung selamanya.
- Footer dua sumbu (WorkMode + PermissionMode) selalu terbaca live dari satu sumber (`cli/tui.ts:1278-1283`), bukan snapshot boot.

## Prioritas perbaikan (bila setuju)
1. H1 — approval default Deny (atau konfirmasi dua langkah untuk Allow/Always).
2. H2 — seed & persist prompt history sesi-ke-sesi (atau hapus klaim header bila memang tak mau).
3. H4 — haluskan transisi 120×20 (interpolasi lebar, bukan tebing 50%).
4. M3/M4 — jangan buang draft saat idle; jelaskan Esc dua-tahap.
5. M1/M2 — Ctrl+R inkremental yang sinkron dengan ↑/↓; satu tombol satu tugas yang terlihat.
6. H3/M5 — pesan terminal kecil yang benar; hidupkan tangga kompaksi footer (atau hapus dead code-nya).
