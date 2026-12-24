# Plan Perbaikan Ikon Brand Model Footer (Monokrom)

Tanggal: 2026-12-24  
Tujuan: menindaklanjuti seluruh kritik implementasi `model-icons` dan menyeragamkan ikon brand model di footer kolom chat menjadi **monokrom (hitam-putih)** agar selaras dengan desain flat minimalis MiniCode.

## Daftar Perbaikan
1. **Seragamkan semua aset ke monokrom (`66` SVG, ~`103 KB`):**
   - Hapus seluruh varian `-color.svg` dan file yatim `dalle-color.svg` dari `desktop/src/mainview/icons/model/`.
   - Salin varian monokrom `currentColor` murni dari `@lobehub/icons-static-svg@1.107.0`, termasuk brand tambahan `opencode`, `kwaipilot`, dan `kwaikat`.
2. **Reaktif hover/fokus + tetap aman dengan fallback:**
   - Tetap memakai `<img>` (bukan CSS `mask-image`) agar kegagalan muat gambar tetap bisa ditangkap event `error` dan tidak menjadi kotak solid.
   - Atur `.f-model .model-brand-icon` dengan `filter: brightness(0) invert(0.68)` (selaras `--muted`) dan menguat ke `invert(0.95)` (selaras `--text-strong`) saat `:hover`/`:focus-visible`.
3. **Fallback runtime bila SVG gagal dimuat:**
   - Pasang listener `error` (capture phase) pada `#f-model` di `desktop/src/mainview/index.ts` untuk mengganti `img.model-brand-icon` yang gagal menjadi ikon robot (`biIcon("robot")`).
4. **Perketat regex `MODEL_RULES` untuk cegah false positive:**
   - `o1`/`o3`/`o4` dan `step-\d` dijangkar ke awal segmen nama model (`foo/bar-o1-baz` dan `my-step-1` → fallback robot).
   - `seed` dibatasi ke `seed-(?:coder|thinking|oss|1|2)` / `doubao` (`my-seed-project` → fallback robot).
   - Tambah cakupan `opencode`, `kwaipilot`, `kwaikat` / `kat-coder`.
5. **Rapikan `desktop/package.json`:**
   - Pindahkan `@lobehub/icons-static-svg` dari `dependencies` ke `devDependencies` (runtime WebView murni memakai SVG lokal hasil salinan).
6. **Perketat unit test (`desktop/test/model-icons.test.ts`):**
   - Uji 1-to-1 antara aset di disk dan kunci di `model-icons.ts` (0 hilang, 0 yatim).
   - Uji seluruh SVG murni monokrom (`currentColor`).
   - Uji edge case false positive, router `opencode`/`kwaipilot`, `providerId` langsung, serta kontrak fallback `error` di `index.ts`.

## Catatan Diterima
- `nousresearch.svg` berukuran ~19,8 KB mentah (tetap kecil setelah kompresi; dipertahankan verbatim dari upstream agar tidak ada modifikasi manual pada aset berlisensi MIT).
- Daftar model di Settings → Models sengaja belum disentuh (di luar permintaan footer kolom chat).
