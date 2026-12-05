# Unrestricted workspace roots: status implementasi

Tanggal: 2026-12-05

## Keputusan

Mode UNRESTRICTED boleh menggunakan root tambahan hanya bila host memberikannya secara eksplisit pada sesi. Tidak ada root tambahan default. Mode lain tidak menerima alias root tambahan. `bash`/shell lintas-root tidak dibuka.

## Yang berubah

- Kontrak ToolContext/Session Minicore kini dapat membawa `workspaceRoots` per-turn.
- `createMinicodeSession` menerima maksimal empat roots tambahan, menolak root saat permission mode bukan `unrestricted` atau WorkMode bukan `EXECUTE`, canonicalizes via `realpath`, mengharuskan directory existing, menolak sensitive locations, ID/path duplikat, nested/overlapping roots, root primary, dan injected permission handler.
- `resolveToolPath` mendukung alias eksplisit `@id/path`, memilih root tambahan hanya saat unrestricted, menolak alias tidak dikenal dan traversal `..`; absolute path luar tanpa grant ditolak.
- File tool `read_file`, `read_image`, `write_file`, `edit`, dan `apply_patch` menggunakan root terpilih dan tetap melewati safe-open/sensitive checks.
- Permission handler menerapkan grant pada jail file tools dan mempertahankan blokir secret serta hook.
- `delete_file` dan `move_file` pada root tambahan fail-closed sementara trash/indexing per-root belum didukung.
- Tes lama unrestricted diperbarui: unrestricted bukan akses seluruh disk; path tambahan butuh grant.

## Verifikasi kandidat lokal 0.60.0

- `bun run lint`: lulus, 912 file.
- `bun x tsc --noEmit`: lulus.
- Tes subset keamanan: 67 lulus, 0 gagal, 272 assertions.
- Tes integrasi file tambahan membuktikan read/write alias, deny tanpa grant, secret denial, dan symlink escape denial.
- Tes target multi-root/daemon/permission terakhir: 76 pass, 0 fail; daemon concurrency/lifecycle 18 pass, 0 fail; Desktop grants/session tickets 31 pass, 0 fail.
- Final `gate:fast` untuk kandidat v0.60.0: 7.309 pass, 33 skip, 0 fail; coverage funcs 91.03% (min 87), lines 91.19% (min 86), 19/19 critical floors hijau.
- `audit:harness`: 73 pass, 0 fail, 2 advisories. `gate:pack`: 23 pass, 0 fail. `gate:bash`: bypass 0/85, over-block 0/34 pada AUTO dan allowlist. Benchmark smoke 13/13. Telemetry gate resolve rate 12/15 (0.80, target 0.3).
- Desktop typecheck, unit tests 31/31, release parity 0.60.0, dan stable Windows build pass.

## Batas yang masih disengaja / risiko rilis lintas-platform

- CLI/TUI sekarang meminta path tambahan saat `/unrestric` diaktifkan; path canonicalized dan divalidasi sebagai direktori existing. Membatalkan pemilihan berarti unrestricted hanya pada root utama. Keluar dari unrestricted membersihkan grants.
- Desktop RPC/Main/WebView sekarang punya alur native folder picker -> selection token acak, sid-bound, TTL 60 dtk, one-use -> konfirmasi user -> daemon grant. Path filesystem tidak dikirim balik dari renderer sebagai authority; Main memakai ticket yang diterbitkan native chooser.
- Daemon `workspace.roots.set` dibatasi control scope, sid, unrestricted + BUILD/EXECUTE; permission change keluar dari unrestricted membersihkan grant.
- Status UI menampilkan root tambahan aktif; mode unrestricted punya ikon tersendiri. Revoke saat memilih mode lain melalui daemon handler.
- `glob`, `grep`, dan `dep_graph` memakai alias root. Git/LSP, repo-map, context loader, dan operasi gabungan lintas repo tetap primary-only dan ditolak/terbatas.
- Selama grant root tambahan aktif pada UNRESTRICTED, permission handler menolak `bash` dan `code_run`; grant tidak menjadi shell authority. Saat daftar extra roots kosong, mode UNRESTRICTED mempertahankan perilaku legacy full-trust. UI memperingatkan perbedaan ini.
- `delete_file` dan `move_file` dalam root tambahan sengaja ditolak karena trash/index/cache ownership masih primary-root oriented.
- Root path canonicalized via realpath, directory/sensitive/overlap checks are enforced at grant creation; residual edge coverage for junction/hardlink/TOCTOU and non-Windows platforms remains.
- Tes dan stable bundle lokal terverifikasi di Windows saja; build/test macOS dan Linux memerlukan release CI.
- Delete/move pada root tambahan tetap ditolak; unrestricted tanpa extra root tetap memberi shell full-trust sesuai perilaku legacy.
- Belum ada audit event durable khusus untuk pemilihan/pencabutan root. Ticket selection unit tests cover sid binding, expiration, reuse, and bounded storage; full GUI interaction remains verified by Desktop typecheck/build plus daemon integration.

## Batas fungsional dan langkah release terakhir

1. Git/LSP/repo-map/context tambahan tetap primary-only. Gunakan file/search tools yang mendukung alias untuk operasi lintas-repo, jangan menyiratkan semua tool mendukungnya.
2. `delete_file` dan `move_file` pada root tambahan tetap ditolak sampai trash/index/cache diarahkan ke root dan diuji.
3. Grant bersifat per-sesi dan belum punya audit event durable khusus.
4. Tester lokal hanya Windows; tes junction/hardlink/TOCTOU/UNC dan build Desktop macOS/Linux menunggu CI release.
5. Versi root, Desktop, dan Electrobun sudah 0.60.0. Push `main`, tunggu CI lulus, lalu dorong tag `v0.60.0` untuk memicu workflow Desktop/npm.
