# Audit Kehalusan & Stabilitas UI Desktop (Per Permukaan)

Tanggal: 2026-12-24  
Cakupan: `desktop/src/mainview/{styles.css,index.ts,index.html,motion.ts}`  
Metode: audit statis CSS (transisi, animasi, filter, `will-change`, `prefers-reduced-motion`) dan jalur render JS (`rAF`, WAAPI, forced reflow, exit transition).

---

## Ringkasan per Permukaan

| Permukaan / Jendela | Status | Catatan Utama |
|---|---|---|
| **Boot splash** | Baik | Reveal ditunda (anti kilatan boot cepat), `.is-booting` menahan entrance konten, ada `prefers-reduced-motion`. |
| **Titlebar & window controls** | Baik | Hanya transisi warna/opacity/transform ringan. |
| **Sidebar** | Baik (catatan minor) | `--sb-content-w` mengunci lebar isi sehingga teks tidak jitter; FLIP pada live/proyek rapi; animasi `width` tetap memicu reflow `.app-main` pada transkrip panjang. |
| **Transkrip & composer** | Baik | `autoResizeComposer` punya guard `(val, clientWidth)`; resize window di-throttle 1×/frame via `rAF`; `planTurnPatch` mencegah rebuild blok lama; scrollbar stabil. |
| **Panel tool / rekap tool** | **Perlu tuning (P1)** | Lihat temuan #1 dan #2 (restart height-morph saat streaming & double height animation saat buka detail tool). |
| **Overlay modal & Settings** | Baik | Search Models/Providers sudah GPU `clip-path` + `translate3d`; `setSmoothVisible` + `.closing` mencegah potongan frame keluar; focus trap aktif. |
| **Dialog runtime (Approval/Ask)** | Baik (minor) | TTL bar compositor-safe; `growAskInput` belum punya guard `(val, clientWidth)` seperti composer. |
| **Context menu** | **Perlu tuning (P1)** | Lihat temuan #3 (`animateContextMenuMorph` belum membatalkan animasi lama saat konfirmasi batal cepat). |
| **Toast & notice cards** | **Perlu tuning (P1)** | Lihat temuan #5 dan #6 (muncul halus, tetapi hilang instan tanpa exit transition). |
| **Footer & ikon brand model** | Baik | Ukuran `<img>` terkunci `14×14`, filter monokrom reaktif hover tanpa reflow, fallback error ke ikon robot. |

---

## Temuan Konkret (Jitter / Kedip / Ketidakstabilan)

### P1 — Dampak Visual Terasa

1. **Height-morph panel expand dipicu ulang saat streaming (`renderTranscript`)**
   - Lokasi: `desktop/src/mainview/index.ts:5794-5835`
   - Penyebab: setiap update DOM turn yang mengubah tinggi panel ≥ `4px` langsung memanggil `animatePanelHeightMorph(box, prev.height, nextHeight)`, membatalkan animasi yang sedang berjalan dan memulai ulang dari `prev.height` (bukan tinggi visual aktual). Saat thinking/tool masuk cepat, panel tampak "memompa"/getar.
   - Saran: hanya jalankan `animatePanelHeightMorph` untuk interaksi pengguna (buka/tutup/tab/filter/detail), atau lewati jika `activeExpandAnims.has(box)` / sedang streaming thinking.

2. **Double height animation saat membuka detail baris tool**
   - Lokasi: `desktop/src/mainview/index.ts:9015-9024`
   - Penyebab: `animateExpandOpen(newDetail)` dan `animatePanelHeightMorph(nextPanel, prevPanelH, nextPanelH)` sama-sama menganimasikan `height` di frame yang sama. `nextPanelH` diukur saat `newDetail` masih tinggi penuh, lalu `newDetail` di-reset ke `0px` oleh `animateExpandOpen` sehingga bisa berkedip 1 frame.
   - Saran: biarkan `nextPanel` menganimasikan tinggi, sedangkan `newDetail` cukup transisi `opacity` + `translate3d(0, -2px, 0)` (compositor-only).

3. **`animateContextMenuMorph()` tidak membatalkan animasi sebelumnya**
   - Lokasi: `desktop/src/mainview/index.ts:11123-11149, 11179-11205`
   - Penyebab: klik konfirmasi lalu cepat batal/Esc memicu dua animasi `height` bersamaan pada `#app-context-menu`.
   - Saran: gunakan `playLayoutAnimation` (atau simpan & `cancel()` handle animasi sebelumnya) dan reset `style.width = ""` di jalur `closeContextMenu()`.

4. **Toast `#toast-layer` menghilang instan (pop-out)**
   - Lokasi: `desktop/src/mainview/index.ts:1765-1780`, `desktop/src/mainview/styles.css:5427-5452`
   - Penyebab: `syncToastLayer()` langsung `classList.toggle("hidden", !show)` dan mengosongkan `innerHTML`, berbeda dari modal/dropdown/context menu yang memakai `setSmoothVisible`.
   - Saran: gunakan `setSmoothVisible(layer, show, ...)` dengan class `.closing` (opacity + translateY).

5. **Notice cards `#notice-cards` menghilang instan**
   - Lokasi: `desktop/src/mainview/index.ts:1661-1667`, `desktop/src/mainview/styles.css:5390-5410`
   - Penyebab: `dismissNoticeCard()` langsung `entry.el.remove()`, padahal entrance memakai `soft-pop`.
   - Saran: tambahkan class `.closing` (opacity + translateY) dengan fallback timer sebelum `remove()`.

### P2 — Tuning Ringan

6. **`growAskInput()` tanpa guard `(value, clientWidth)`**
   - Lokasi: `desktop/src/mainview/index.ts:6811-6815`
   - Saran: tiru pola `autoResizeComposer()` agar tidak memaksa `height: auto` + baca `scrollHeight` saat isi & lebar sama.

7. **Reflow `.app-main` saat animasi `width` sidebar (`Ctrl+B`)**
   - Lokasi: `desktop/src/mainview/styles.css:445-470`
   - Catatan: sudah dimitigasi dengan `--sb-content-w` untuk isi sidebar, namun transkrip yang sangat panjang tetap di-reflow selama 200ms. Ini konsekuensi layout docked; mitigasi aman tanpa mengubah desain adalah `contain: layout style` pada `.turn` (opsional, perlu uji agar tidak memotong efek overflow).

8. **Forced reflow `void el.offsetWidth` di `index.ts`**
   - Lokasi: `desktop/src/mainview/index.ts:1038, 3859, 9553`
   - Catatan: hanya dipicu event langka (update label / settle drag); pastikan jalur baris 1038 tidak terpanggil berulang pada tick progress yang sama.

---

## Yang Sudah Terbukti Solid

- Seluruh token motion CSS ↔ JS sinkron (`--dur-instant/fast/smooth/exit/splash`, `--ease-out`, `--ease-morph`).
- Tidak ada `backdrop-filter` berat atau `filter: blur(...)` runtime.
- Semua animasi `infinite` sudah memiliki pasangan `prefers-reduced-motion` **setelah** aturan dasar.
- Search Models & Providers memakai GPU `clip-path` + `translate3d` tanpa reflow flex.
- Modal Settings, runtime backdrop, dropdown, context menu, dan scroll-to-bottom sudah memakai `setSmoothVisible` + `.closing`.
