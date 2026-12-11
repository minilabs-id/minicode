# Audit UI/UX Desktop 2026-12-09 — mendalam (terverifikasi kode)

Status: audit mendalam, belum diperbaiki. Ini versi lengkap dari audit singkat sebelumnya.
Metode: 4 klaster penelusuran paralel (approval/fokus, composer, layout/a11y, settings) + verifikasi manual klaim berisiko tinggi. Semua temuan di bawah **confirmed** di kode kecuali yang ditandai *nuansa*.

Ringkasan jalur: store (`store.ts:143-144` pendingApprovals/pendingAsks) → event `approvalRequested/askRequested` (`index.ts:778-779, 792-793`) → `renderRuntimeDialogs()` (`3432`, hanya head `[0]`, approval > ask) → keputusan via tombol/`sendApprovalDecision` (`4618`, dipotong optimistik SEBELUM RPC `4622`) / `sendAskAnswer` (`4634/4638`) → penyelesaian via store (`1621-1629`).

---

## HIGH

### H1 — Enter selalu accept, bahkan saat fokus di Deny/Always — CONFIRMED
- Handler global `index.ts:5413-5426`: `Enter` → `sendApprovalDecision(a, "accept")` tanpa cek `document.activeElement`. `preventDefault()` menekan aktivasi native tombol terfokus, jadi Enter tidak bisa mengaktifkan Deny sama sekali.
- Padahal Tab trap (`5374-5400`) sengaja memungkinkan user Tab ke Deny (`3451`) / Allow Always (`3452`). Fokus awal selalu Allow (`3460`).
- Bentuk yang sama untuk `Escape`→deny (`5418-5420`) dan `a`→always (`5421-5423`).
- Kontras: quick-pick digit ask (`5437`) justru mengecek fokus/nilai input. Handler approval tidak.
- Dampak: salah-klik persetujuan tool. Risiko keamanan langsung.

### H2 — Re-render dialog mencuri fokus & menghapus jawaban ask — CONFIRMED
- `renderRuntimeDialogs()` membangun ulang `elRuntimeBackdrop.innerHTML` sepenuhnya tiap panggilan (approval `3444`, ask `3484`).
- `#ask-input` dibuat ulang tanpa `value` (`3492`) dan tidak pernah membaca nilai lama sebelum dimusnahkan. Satu-satunya referensi lain adalah elemen baru (`3495`) dan guard quick-pick (`5436`).
- `.focus()` dipanggil tanpa syarat: `$("apr-allow").focus()` (`3460`), `askInput.focus()` (`3496`).
- Dampak: re-render di tengah interaksi (dipicu banyak titik event) menghancurkan teks yang sedang diketik dan mencuri fokus.

### H3 — Outline fokus dihapus; pengganti hanya warna teks — CONFIRMED
- `styles.css:86-96` menghapus outline untuk button/input/select/[tabindex]; pengganti di `103-111, 3330-3375` hanya perubahan warna teks.
- `.btn` tidak punya aturan `:focus-visible` sama sekali.
- Resizer sidebar: strip 6px, garis 1px opacity 0 (0.16 hover) `styles.css:485-514`, tetapi outline global menimpanya → fokus keyboard pada resizer tak terlihat.
- Dampak: fokus keyboard di tombol dialog/settings nyaris tak terbaca.

### H4 — History recall: ArrowUp kedua diam, draft hilang — CONFIRMED
- `index.ts:5309`: ArrowUp hanya bila `selectionStart === 0`. Recall mengisi `elComposer.value` (`5313`) tanpa `setSelectionRange` (bandingkan `2932, 2976` di tempat lain). Di WebView2 caret mendarat di akhir → ArrowUp berikutnya gagal guard, jatuh ke navigasi caret native.
- Draft pra-riwayat tidak pernah disimpan (tidak ada variabel saved-draft). ArrowDown melewati entri terbaru: `historyCursor = -1`, `elComposer.value = ""` (`5322-5324`). History nav juga tidak mendorong `draftUndoStack` (hanya listener `input` `5176` dan paste `5226`), jadi draft tak bisa dipulihkan via UI.
- Dampak: browsing riwayat multi-langkah terasa rusak; menekan ↓ bisa menghilangkan teks belum terkirim.

### H5 — Tombol kirim tanpa disabled/pending; submit kosong diam — CONFIRMED (dengan nuansa)
- `renderSendStopBtn` (`1333-1356`): hanya tukar ikon/title/aria/`stop` class. Tak pernah `disabled` (satu-satunya penugasan disabled ada di watch mode `1128-1138`).
- Klik kosong kembali tanpa feedback.
- Nuansa: `submitInFlightSid` (`171, 3188, 3195, 3225`) hanya dipakai `requestStopActiveRun` (`1035`) untuk menunda stop — **bukan** guard re-entry submit. Double-submit hanya terhindar insidental karena composer dibersihkan sinkron di `3167` sebelum await `3190`.
- Dampak: klik kosong tak terbedakan dari submit macet; tak ada indikator in-flight.

---

## MEDIUM

### M1 — Footer satu baris; hiding bertahap, clipping sebagai fallback — CONFIRMED dengan nuansa
- `.footer` (`styles.css:2432-2444`): `flex-wrap:nowrap; white-space:nowrap; overflow:hidden`, komentar "Footer selalu satu baris".
- Kedua grup + `.f-btn` `flex-shrink:0` (`2446-2453, 2495-2497`) → overflow sisa pasti terpotong.
- **Nuansa (audit singkat terlalu menyederhanakan):** perilaku utama bukan clipping senyap, melainkan hiding bertahap via JS: `FOOTER_HIDE_ORDER` f-bg → f-context → f-permmode → f-model → f-workmode → f-timer (`format.ts:190-197`), `selectHiddenFooterIds` (`203-223`), CSS `.f-hidden-item{display:none!important}` (`styles.css:2516-2518`), shrink model kompakt (`2510-2514`). Penerapan DOM di `index.ts:2223-2236`.
- Risiko riil: bila JS hiding tak jalan/gagal/gagal muat, fallback-nya clipping senyap. Juga: urutan sembunyi berarti mode/model bisa hilang duluan tanpa affordance "lagi".

### M2 — Dock flex-shrink:0 menekan transkrip secara permanen — CONFIRMED
- `.dock{flex-shrink:0}` (`styles.css:1821-1825`), induk `.shell` flex kolom (`1039-1045`). Urutan DOM: banner (`index.html:155-158`) → composer-box (`160-186`) → footer (`188-199`).
- `.transcript{flex:1 1 auto; overflow-y:auto}` (`1047-1053`) satu-satunya region menyusut. Cap ada di textarea `max-height:min(140px,28vh)` (`2356`), bukan di `.composer-box`.
- Dampak: banner+lampiran berbarengan memperkecil area baca permanen, terutama jendela pendek.

### M3 — Drawer sempit <780px; 781px masih docked 312px — CONFIRMED
- `SIDEBAR_NARROW_BREAKPOINT = 780` (`format.ts:405`), `narrow = viewportWidth < 780` (`407-409`) → tepat 780 sudah docked. Drawer fixed `width:min(var(--sidebar-width, 312px), …)` (nuansa: 312px adalah default/var fallback).
- Dampak: pita 780–1000px sidebar 31–40% lebar; chat ~469px pada jendela 781px kecuali ditutup manual.

### M4 — Tab/Shift+Tab inkonsisten, tanpa guard, balapan RPC — CONFIRMED
- Tab: `index.ts:5304-5308` hanya bila composer kosong; ada draft → fokus meninggalkan textarea tanpa penjelasan (hijack navigasi fokus selesai).
- Shift+Tab: selalu permission (`5299-5302`), membajak reverse-focus.
- Kedua toggle diam bila tak ada sesi; tak ada in-flight guard: tekan cepat menghitung "next" dari state basi yang sama → `setMode` RPC paralel + toast ganda. (Desktop `togglePermissionMode` kini hanya kirim permission — tapi tanpa serialisasi.)
- Dampak: Tab terasa rusak saat ada draft; spam Shift+Tab racing.

### M5 — Pane sessions/status tak terjangkau; Alt+4 diiklankan tapi tak ditangani — CONFIRMED
- `SettingsTab` memuat `sessions`/`status` (`3385`, mirror tipe modal `110`) dan renderer-nya ada (`4275`, `4359`) — kode mati.
- `getSettingsTabs()` (`3387-3400`) hanya workspace(1)/models(2)/providers(3)/help(4). Sidebar dibangun semata dari daftar itu (`4560-4564`; klik `4586`, panah/Home/End `4599`).
- Grep menyeluruh: setiap `openSettings(...)` literal adalah workspace/models/providers (`1645, 2205, 3093, 4017, 4133, 4187, 4262, 4669-4670, 4867, 4889, 6127`); panggilan dinamis hanya dari `dataset.stab` (`4586, 4599`) atau urutan `getSettingsTabs()` (`5476`). Tak ada `openSettings("sessions"/"status")`. Satu-satunya `renderSettingsPane("status", true)` (`4413`) adalah self-refresh di dalam branch mati itu sendiri.
- Efek samping: memaksa tab itu juga menggantung `aria-labelledby="settings-tab-sessions/status"` (`3595`) karena tombol `id`-nya tak pernah dirender.
- Alt+4: tab help terdaftar key `"4"` (`3398`); setiap tombol sidebar me-render `aria-keyshortcuts="Alt+${key}"` + title (`4562`). Handler global settings (`5470-5481`) hanya menerima `1..3`.
- Handler `act === "sessions"` (`4671`) memanggil `focusSidebarSessions()`, bukan settings.

### M6 — Focus trap melewatkan `<select>` — CONFIRMED
- Selector trap (`index.ts:5385-5390`) hanya `button/input/textarea/[tabindex]`.
- Ada elemen `<select>` reasoning di tab Models (`3966`).
- Dampak: Tab/Shift+Tab melompati select; fokus kabur dari modal.

---

## LOW

### L1 — Scrollbar 2px redup di semua region — CONFIRMED
- `styles.css:199-224` global 2px, thumb 24% opacity sampai hover. Region terdampak: transkrip (`1050`), daftar sesi sidebar (`653`), composer (`2357`).

### L2 — Skala heading lemah — CONFIRMED
- `styles.css:311, 1167-1170, 1531-1534`: body 14px, teks user 14px, h3/h4 14px, h2 15.5px, h1 17px. Pemisahan mengandalkan weight/warna/margin; h3/h4 tak terbedakan dari body.

### L3 — Shortcut hanya di Settings/Help & tooltip — CONFIRMED
- `index.html:168`, `index.ts:4424-4433`: tidak ada petunjuk di dekat composer. Tab, Shift+Tab, Ctrl+R sulit ditemukan.

### L4 — Paste besar diganti diam-diam — CONFIRMED
- `index.ts:5214-5231`, `3081`: paste >160 char/multiline diganti token. Tak ada ringkasan/undo-jelas untuk teks yang memang ingin ditempel utuh.

---

## Yang sudah baik (jangan dirusak)
- Signature cache per-turn di `renderTranscript` (`2801`) — turn selesai tak dirender ulang.
- Windowing berbasis turn (`2735`) + CSS `content-visibility` pada `.turn`.
- Roving tabindex settings dengan navigasi panah/Home/End.
- Prioritas Esc terpusat: confirm → approval/ask → modal.
- Focus restore pada confirm modal (`index.ts:308`, `291-294`) — pola yang seharusnya dipakai juga oleh dialog runtime.

## Prioritas perbaikan (bila setuju)
1. H1 — Enter approval menghormati tombol terfokus (risiko keamanan).
2. H4 — history recall + simpan draft sebelum browsing.
3. H2 + H3 — jangan hancurkan input/fokus saat re-render; outline fokus terlihat.
4. M4 + M5 — guard toggle + shortcut/aba yang jujur.
5. H5 + M1/M2/M3 — state tombol, footer overflow, dock, breakpoint drawer.
