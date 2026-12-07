# Audit Bug Minicode — Putaran 2

Tanggal: 2026-12-05
Lingkup: working tree aktif, terutama Desktop/store, daemon interaktif/protokol, dan cache repomap.

## Temuan aktif

### B1. Gambar eksternal gagal dibaca jika penyalinan ke workspace gagal

- Severity: P2.
- Lokasi: `desktop/src/bun/daemon-manager.ts:469-512` dan `1191-1205`; jail pembacaan `src/tools/read_image.ts:164-168`.
- Saat staging gambar eksternal gagal, catch mengembalikan path sumber eksternal sebagai fallback. Prompt tetap dikirim dengan path itu, tetapi tool `read_image` membatasi pembacaan melalui safe workspace reader dan menolak path di luar workspace.
- Dampak: lampiran gambar tidak dapat diproses ketika workspace tidak dapat ditulisi, sementara submit tampak diterima.
- Saran: gagal/abaikan staging secara eksplisit sebelum submit, atau berikan grant baca lampiran yang terbatas.
- Status: temuan dari audit terdahulu, masih belum diperbaiki. Jalur kode sudah ditelusuri; kasus permission-denied belum dieksekusi di runtime.

## Area yang dipindai tanpa temuan tambahan terverifikasi

- Store/replay Desktop: urutan event dan merge hydrate diperiksa; tes reducer mencakup switch, replay, dan settled.
- Daemon interaktif: mode, open/manage session, settling dan alur submit diperiksa; tidak ditemukan bug baru yang dapat dibuktikan.
- Repomap: invalidasi cache dan quick stamp diperiksa; hipotesis file baru tidak terbukti pada jalur normal karena timestamp root/index dan sampel file menjadi bagian stamp.
- Dugaan perubahan mode parsial pada RPC `mode.set` tidak dicatat: UI mengirim workMode dan permissionMode dalam permintaan terpisah.

## Verifikasi

- `bun test test/daemon-interactive.test.ts`: 6 lulus, 0 gagal.
- `bun test test/repomap.test.ts`: 9 lulus, 0 gagal.
- `bun test desktop/test/desktop-store.test.ts`: 22 lulus, 0 gagal.
- Total tes terarah: 37 lulus, 0 gagal.
- Full gate tidak dijalankan. Scan ini bukan bukti semua jalur Minicode bebas bug.

## Tindak lanjut

B1 perlu diperbaiki atau diuji khusus dengan kondisi staging gagal; tidak ada perubahan kode pada audit ini.
