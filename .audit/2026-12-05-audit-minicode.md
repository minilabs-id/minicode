# Audit Minicode: Temuan dan Batas Verifikasi

Tanggal: 2026-12-05  
Versi checkout: v0.54.0  
Binary global yang diuji: v0.53.4  
Status: audit read-only; tidak ada perubahan kode dibuat dalam audit ini.

## Ringkasan

Audit ini menemukan kekurangan yang terkonfirmasi dan risiko yang belum selesai dibuktikan. Ini bukan klaim bahwa semua kekurangan Minicode telah ditemukan. Beberapa perubahan working tree sudah ada sebelum audit dan dibiarkan tanpa perubahan.

## Temuan terkonfirmasi

### A1. Lampiran gambar eksternal dapat gagal dibaca tanpa kegagalan staging yang jelas

- Prioritas: P2.
- Lokasi: `desktop/src/bun/daemon-manager.ts:469-512` dan `1191-1205`; batas pembacaan `src/tools/read_image.ts:164-168`.
- Bukti: `stagePromptImageAttachments()` mencoba menyalin gambar eksternal ke direktori attachment dalam workspace. Bila pembuatan direktori atau penyalinan gagal, blok `catch` tetap memasukkan path sumber (`out.push(src)`). `submitPrompt()` memasukkan path tersebut ke prompt. Tool `read_image` membuka file melalui `openSafeToolReadHandle`, yang membatasi baca pada workspace.
- Dampak: prompt terkirim meski lampiran mungkin tak dapat dibaca; pengguna tidak mendapat indikasi staging gagal sebelum submit.
- Status bukti: alur kode diverifikasi. Kasus permission-denied belum dieksekusi.
- Perbaikan yang disarankan: staging harus mengembalikan hasil per-item dan gagal/menandai lampiran yang tak dapat disalin, atau memakai izin baca lampiran terbatas yang eksplisit. Jangan diam-diam meneruskan path luar workspace.

### A2. Resizer sidebar tidak memiliki interaksi keyboard/ARIA untuk mengubah ukuran

- Prioritas: P2, aksesibilitas.
- Lokasi: `desktop/src/mainview/index.html:140-147`; handler di `desktop/src/mainview/index.ts:3600-3627`.
- Bukti: elemen memakai `role="separator"` dan `aria-orientation`, tetapi tidak memiliki `tabindex` maupun `aria-valuenow/min/max`. Implementasi ukuran hanya menangani pointer dan double-click.
- Dampak: pengguna keyboard tidak dapat fokus dan mengubah ukuran sidebar; teknologi bantu tidak dapat mengumumkan nilai lebarnya.
- Status bukti: inspeksi source dan cakupan test mengonfirmasi tidak ada interaksi keyboard. Tes UI yang ada menguji ukuran/styling, bukan operasi aksesibel.
- Perbaikan yang disarankan: buat separator dapat difokuskan, tambahkan handler panah/Home/End, dan sinkronkan nilai ARIA dengan lebar aktual.

## Risiko penting, belum dikonfirmasi sebagai bug

### R1. Kandidat celah parser redirect bash-guard pada kata shell yang disusun dari fragmen kutip

- Prioritas investigasi: tinggi karena menyentuh batas keamanan.
- Lokasi: `src/policy/bash-guard.ts:572-591` dan `:882-933`.
- Dasar: ekstraksi target redirect membaca kutip awal dan mengambil raw substring; hasilnya kemudian dibersihkan oleh `stripQuotes()` sebelum pemeriksaan path. Verifier menemukan kandidat ketidakcocokan antara pembacaan fragmen dan token efektif shell. Contoh yang diajukan mencakup fragmen quoted yang disambung dengan suffix; bentuk traversal yang disampaikan verifier belum dibuktikan menghasilkan path di luar workspace.
- Tes terkait: `test/bash-guard-redirect-escape.test.ts:127-133` menguji `>".."/evil.txt` dan `>out"".txt`, tetapi tidak menguji rangkaian quoted-fragment plus suffix yang dilaporkan.
- Status bukti: belum direproduksi. Tes parser terkait lulus 26/26, tetapi itu tidak mencakup bentuk kandidat. Percobaan menjalankan fungsi verdict inline ditolak oleh bash guard dan tidak diakali. Jangan menyebutnya bypass terkonfirmasi sebelum tes verdict internal yang aman membuktikannya.
- Tindak lanjut: tambahkan uji unit `inspectBashCommand()` untuk variasi quoted fragment + suffix, pada platform POSIX dan Windows yang relevan; pastikan guard menolak target efektif sensitif/di luar workspace tanpa mengeksekusi shell.

### R2. Tidak ada timeout eksplisit untuk fase TCP connect DaemonClient

- Prioritas: P2, ketahanan.
- Lokasi: `src/daemon/client.ts:148-159`; timeout handshake berada di `:182-203`.
- Bukti: `DaemonClient.connect()` menunggu event `connect` atau `error` tanpa timer. Timeout 2 detik membatasi `hello()` setelah TCP connect sukses.
- Dampak potensial: bila koneksi tertahan tanpa event connect/error, caller dapat menunggu sebelum timeout hello mulai.
- Status bukti: jalur source diverifikasi; reproduksi pada koneksi tertahan belum dilakukan. Belum diketahui apakah seluruh pemanggil memasang timeout eksternal.
- Tindak lanjut: dokumentasikan/buktikan batas waktu caller; bila tidak ada, tambahkan timeout connect yang membersihkan socket dan waiter, lalu tes deterministik.

### R3. Pemakaian ID interaktif duplikat dapat mengganti waiter sebelumnya

- Prioritas: P2, kontrak klien/protokol.
- Lokasi: `src/daemon/client.ts:286-312`.
- Bukti: `#pendingInteractive` adalah map per ID dan `interactive()` langsung melakukan `.set(id, waiter)` tanpa menolak ID yang masih dipakai.
- Dampak potensial: pemanggilan kedua dengan ID yang sama mengganti waiter pertama; penyelesaian atau cleanup dapat membuat hasil request pertama hilang.
- Status bukti: source menunjukkan kondisi ini jika ID memang dipakai ulang secara konkuren; belum ada reproduksi dan caller normal menggunakan ID acak bawaan.
- Tindak lanjut: tolak ID duplikat atau buat ID selalu unik; tes dua request tertahan dengan ID sama dan urutan hasil terkontrol.

## Hasil pemeriksaan operasional dan tes

- `bun x tsc --noEmit`: lulus.
- `bun run lint`: lulus, 911 file diperiksa.
- Tes terarah daemon interaktif, framing/subscription, Desktop dan repomap: hasil akhir 44 pass, 0 fail pada kombinasi tes yang dijalankan.
- Tes bash guard redirect dan escaping: 26 pass, 0 fail.
- `bun run audit:harness`: 73 pass, 0 fail, 2 advisories.
- Benchmark smoke sintetis: 13/13.
- Gate paket: 23 pass, 0 fail.
- Gate telemetry: lulus.
- Suite penuh (`bun test`) timeout pada batas tool; output parsial menunjukkan tes berjalan dan pass, tetapi tidak ada hasil akhir sehingga status keseluruhan tidak diketahui.
- Gate coverage timeout pada batas tool; status tidak diketahui.
- Tes `test:live` lokal: 6 pass, tetapi hook menyatakan tidak ada provider live yang tersedia pada temporary home. Ini tidak menguji LLM.
- Uji API binary global: `minicode exec` menghasilkan delta `READY`, tetapi run berakhir gagal karena pricing model tidak diketahui dan budget ketat. Percobaan berikutnya dengan temporary config tidak memuat provider untuk binary global. Tidak ada uji API live yang dapat dinyatakan sukses.
- Binary global yang ditemukan adalah v0.53.4, berbeda dari checkout v0.54.0. Temuan interaksi antara keduanya tidak boleh dianggap sebagai cacat source v0.54.0 tanpa pengujian build/binary yang sama versinya.

## Batas dan tindak lanjut

1. Reproduksi aman parser bash-guard dengan test unit yang menilai verdict saja.
2. Tambahkan test staging gambar eksternal saat tujuan workspace tidak dapat ditulis.
3. Tambahkan keyboard/ARIA behavior test untuk separator sidebar.
4. Tambahkan test timeout TCP connect dan duplicate interactive ID.
5. Jalankan suite penuh dan coverage gate pada lingkungan dengan waktu yang cukup, lalu catat hasil akhir.
6. Untuk audit API end-to-end, pasang/pilih binary v0.54.0 dan gunakan provider/model yang terkonfigurasi serta budget yang sesuai; jangan menyalin atau menampilkan kredensial dalam laporan.
