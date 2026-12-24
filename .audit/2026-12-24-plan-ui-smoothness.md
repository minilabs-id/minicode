# Plan Perbaikan Kehalusan & Stabilitas UI Desktop

Tanggal: 2026-12-24  
Sumber: `.audit/2026-12-24-audit-ui-smoothness.md` + permintaan pemilik untuk menghaluskan pelebaran multi-baris pada kolom chat/prompt.

## Daftar Perbaikan

1. **Composer & Ask multi-baris halus (`autoResizeComposer`, `growAskInput`)**
   - Tambah helper `setTextareaHeightSmooth(el, minH, maxH, isEmpty)`:
     1. Baca tinggi visual aktual (`getBoundingClientRect().height`).
     2. Batalkan WAAPI aktif agar pengukuran `scrollHeight` tidak tertimpa animasi lama.
     3. Hitung `nextH` (`minH..maxH`), pasang `el.style.height = "${nextH}px"`.
     4. Animasikan `fromH → nextH` dengan `playLayoutAnimation` (`--dur-fast`, `--ease-out`), dan pasang `.is-resizing` (`overflow-y: hidden`) sementara bila tinggi di bawah maksimum agar scrollbar tidak berkedip.
   - Tambah guard `(value, clientWidth)` pada `growAskInput()` agar tidak memaksa reflow saat isi dan lebar sama.

2. **Hapus height-morph berulang saat streaming (`renderTranscript`)**
   - Hentikan pemanggilan otomatis `animatePanelHeightMorph` di dalam `renderTranscript()` saat `thinkingStreaming` atau animasi panel masih berjalan; animasi tinggi hanya dipicu oleh interaksi eksplisit pengguna (buka/tutup/tab/filter/detail).

3. **Hapus double height animation pada detail baris tool**
   - Saat membuka `.tool-recap-detail`, hanya `nextPanel` yang menganimasikan `height`; `newDetail` memakai `animatePanelContentSwap` (`opacity` + `translate3d`, compositor-only) agar tidak ada kedip 1 frame.

4. **Perbaiki cancel & cleanup `animateContextMenuMorph()`**
   - Pakai `playLayoutAnimation` agar animasi tinggi sebelumnya otomatis dibatalkan saat user cepat Batal/Esc.
   - Bersihkan `elContextMenu.style.width = ""` saat `closeContextMenu()` selesai.

5. **Transisi keluar halus untuk `#toast-layer` dan `#notice-cards`**
   - `syncToastLayer()` memakai `setSmoothVisible(layer, show, exitMs, cleanup)` + `.toast-layer.closing`.
   - `dismissNoticeCard()` memasang `.notice-card.closing` lalu menunggu `transitionend` (dengan fallback timer) sebelum `el.remove()`.

6. **Catatan P2 yang sengaja ditahan**
   - Reflow `.app-main` saat animasi `width` sidebar (`Ctrl+B`) adalah konsekuensi layout docked yang sudah dimitigasi `--sb-content-w`; tidak mengubah arsitektur layout tanpa permintaan pemilik.
   - Tiga forced reflow `void el.offsetWidth` hanya dipicu event langka.
