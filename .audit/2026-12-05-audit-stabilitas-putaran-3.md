# Audit Stabilitas Minicode: Putaran 3

Tanggal: 2026-12-05

## Cakupan

Audit working tree saat ini, dengan fokus pada kestabilan daemon, handshake TCP, cache repomap, perubahan lokal yang sedang aktif, serta gate typecheck/lint/bash. Perubahan lokal yang sudah ada dipertahankan. Tidak ada restart daemon, pemanggilan provider live, atau perubahan sinkronisasi vendor.

## Temuan terkonfirmasi dan perbaikan

### P1: Socket daemon tertinggal setelah timeout handshake hello

- **Lokasi:** `src/daemon/client.ts`, `DaemonClient.connect()` dan `hello()`.
- **Reproduksi:** server TCP loopback menerima koneksi dan frame hello sintetis, lalu sengaja tidak mengirim welcome. `connect()` menolak setelah `helloTimeoutMs`, tetapi server tidak menerima penutupan socket dalam satu detik.
- **Akar masalah:** timeout wrapper hello tidak mengelola lifecycle socket; jalur abort lama dapat melewatkan `destroy()` saat state client sudah tertutup.
- **Perbaikan:** `connect()` kini menerima `helloTimeoutMs` opsional (default 2 detik), timeout hello melepas listener/timer, dan jalur abort selalu menghancurkan socket bila belum dihancurkan.
- **Regresi test:** `test/daemon-interactive.test.ts`, memastikan server menerima koneksi dan data hello, timeout ditolak, serta server mengamati close/FIN.
- **Status:** selesai dan terverifikasi pada working tree.

### Duplicate interactive ID

- **Lokasi:** `src/daemon/client.ts`.
- ID yang masih pending kini ditolak sebelum mengganti waiter; test yang sudah ada memastikan request pertama tetap selesai.
- **Status:** terverifikasi ulang dalam suite daemon.

## Kandidat yang diperiksa, tidak terbukti

- **Repomap/cache:** `test/repomap.test.ts` lulus, termasuk invalidasi/cache, symlink eksternal, prioritas hub, dan pruning cache. Tidak ada perubahan baru dibuat di modul ini pada putaran ini.
- **Bash guard:** gate `gate:bash` lulus pada auto dan allowlist, masing-masing 85 pola serangan dengan 0 bypass dan 34 perintah sah dengan 0 over-block.
- **Vendor pin:** `vendor:check` melaporkan hash vendor lokal `4d72e8409e8528b4` berbeda dari pin `4cee16b60d65d18f`. Tidak dijalankan sinkronisasi karena berpotensi menulis banyak file dan perubahan versi/vendor belum diminta secara eksplisit.

## Verifikasi aktual

- `bun x tsc --noEmit`: lulus.
- `bun run lint`: lulus, 911 file diperiksa.
- Tes daemon, framing, discovery, stream phase, dan repomap: 31 pass, 0 fail, 145 assertions.
- `bun run gate:bash`: lulus, 0 bypass/85 attack dan 0 over-block/34 benign untuk auto serta allowlist.
- Full `bun test --timeout 60000` dan coverage gate tidak selesai dalam batas tool 120 detik. Proses yang masih hidup diidentifikasi sebagai `bun run dev`, Desktop dev, dan daemon workspace aktif, bukan test process; tidak dihentikan.

## Batas dan tindak lanjut

- Belum ada hasil full suite atau coverage; jalankan pada CI atau jendela lokal yang tidak dibatasi 120 detik.
- Vendor pin mismatch masih perlu keputusan apakah sinkronisasi disengaja atau drift; jangan ubah pin/vendor tanpa otorisasi scope.
- Tidak ada pengujian provider live, build Desktop per-OS, atau pengujian beban pada putaran ini.
