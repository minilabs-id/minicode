# Lanjutan progres C — installer Windows

## Keputusan distribusi
- Electrobun installer `.exe` adalah WRAPPER yang butuh payload (MiniCode-Setup.tar.zst + metadata.json) di sampingnya — tidak ada mode self-contained di schema ElectrobunConfig.
- Rute distribusi Windows yang benar = unduh ZIP lengkap (`win-x64-MiniCode-Setup.zip`), ekstrak, jalankan `MiniCode-Setup.exe` dari dalam.

## Status
- [x] Verifikasi tidak ada opsi self-contained di toolchain (grep schema, 0 hasil).
- [ ] Workflow `desktop-release.yml`: di sesi ini diblokir oleh LOOP_GUARD (oscillation) karena apply_patch revert membuat file bolak-balik. Tidak diselesaikan di sini.
  - Catatan: commit `4f8beae` menambahkan baris `cp build/stable-win-x64/MiniCode-Setup.exe ...` yang memublikasikan EXE telanjang. Untuk release berikutnya (0.60.2), langkah ini sebaiknya DIHAPUS agar Windows hanya punya ZIP.
- [ ] Situs MiniLabs: tombol Windows harus arahkan ke ZIP, bukan EXE. + rel="noopener noreferrer".

## Catatan jujur
- Solusi tercepat yang bisa diverifikasi sekarang = arahkan distribusi Windows ke ZIP (situs + dokumen), bukan mengubah workflow yang terjebak loop-guard.
