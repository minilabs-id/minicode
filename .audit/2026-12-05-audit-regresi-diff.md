# Audit Regresi Diff Desktop/Daemon/Repomap

Tanggal: 2026-12-05
Status: Audit berulang; hanya temuan yang bisa dibuktikan dicatat. Tidak ada perubahan kode.

## Lingkup

Audit working tree saat ini terhadap HEAD `f429d6d`, mencakup `desktop/`, daemon CLI/protokol, serta `src/repo/repomap.ts`. Working tree awal sudah memuat perubahan lokal; audit tidak mengubahnya.

## Temuan terverifikasi

### A1. Gambar lampiran di luar workspace tetap dikirim sebagai path yang tak dapat dibaca jika staging gagal

- **Severity:** P2, lampiran gagal diproses tetapi prompt tetap terkirim.
- **Lokasi:** `desktop/src/bun/daemon-manager.ts:469-512` dan `1191-1205`; pembatasan pembacaan di `src/tools/read_image.ts:164-168`.
- **Akar masalah:** `stagePromptImageAttachments()` menyalin gambar eksternal ke `<cwd>/.minicode/attachments/<sid>/` agar berada di dalam path jail. Namun, bila pembuatan direktori atau `copyFileSync()` gagal, blok `catch` menambahkan `src` asli ke `out` (baris 508-510). `submitPrompt()` selalu menambahkan path keluaran itu ke prompt dengan instruksi `read_image` (1200-1203). `read_image` memakai `openSafeToolReadHandle()` pada konteks workspace; path sumber di luar workspace ditolak jail.
- **Repro dari jalur kode:** Lampirkan gambar via file picker dari luar workspace lalu buat tujuan staging tak dapat ditulis (mis. workspace read-only). Prompt dikirim dengan path eksternal, lalu pembacaan gambar ditolak jail.
- **Perbaikan yang disarankan:** Jangan fallback ke path eksternal. Kembalikan hasil staging per-item dengan error/abaikan gambar dan tampilkan kegagalan sebelum submit; atau sediakan jalur terotorisasi eksplisit yang dibatasi ke file lampiran.
- **Status verifikasi:** Alur kegagalan dan konsumsi path dibuktikan lewat inspeksi kode. Kasus permission-denied belum dieksekusi khusus.

## False positive yang diperiksa dan ditutup

- **Penghapusan workspace terakhir:** Dugaan awal menyatakan `lastCwd` yang dihapus tetap menjadi default. Pemeriksaan `removeRecentDesktopCwd()` membuktikan bila path yang dihapus sama dengan `lastCwd`, implementasi menggantinya dengan `existing[0]`; bila berbeda, `lastCwd` yang tersisa memang tidak dihapus. Bukan bug.
- **Race settling daemon:** Ada timeout settling 3 detik, tetapi audit ini belum membuktikan bahwa timeout menyebabkan korupsi atau kehilangan checkpoint; tidak dicatat sebagai bug.
- **Repomap/UI/store:** Tidak ada kandidat lain yang terbukti pada pemeriksaan terarah.

## Verifikasi yang dilakukan

- Tes `bun test desktop/test/daemon-manager.test.ts`: **7 lulus, 0 gagal**.
- Tes `bun test desktop/test/desktop-store.test.ts test/repomap.test.ts`: **31 lulus, 0 gagal**.
- Tes tersebut memverifikasi jalur normal, bukan staging gambar gagal karena permission.
- Full gate tidak dijalankan; scan ini tidak membuktikan semua perubahan working tree bebas bug.
