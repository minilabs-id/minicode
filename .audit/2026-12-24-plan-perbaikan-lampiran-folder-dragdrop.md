# Plan Perbaikan Lampiran Folder & Drag/Drop Desktop

Tanggal: 2026-12-24
Status: rencana, belum ada perubahan kode lanjutan.
Ruang lingkup: `desktop/src/bun/daemon-manager.ts`, `desktop/src/mainview/index.ts`,
`desktop/src/mainview/index.html`, `desktop/src/mainview/styles.css`,
`desktop/src/shared/attachments.ts`, `desktop/src/shared/rpc.ts`.

## 1. Ringkasan hasil riset

- `webkitGetAsEntry()` didukung Edge/WebView2 (Chromium), tetapi non-standar,
  hanya bisa dibaca di handler `drop`, dan `readEntries()` di Chromium mengembalikan
  batch maksimal 100 entry sehingga harus dipanggil berulang sampai kosong.
  Implementasi saat ini sudah memanggil berulang, tetapi belum ada fallback
  `getAsFileSystemHandle()` dan belum ada bukti smoke test WebView2 nyata.
  Referensi: MDN `DataTransferItem.webkitGetAsEntry`, web.dev
  "How to drag and drop directories", caniuse `webkitGetAsEntry`.
- Browser tidak memberi path absolut folder yang di-drop. Karena itu host tidak bisa
  langsung melakukan `pickAttachmentFiles(path)` seperti native dialog. Dua opsi
  yang realistis: (a) kirim isi file dari renderer (kondisi sekarang), atau
  (b) minta renderer mengirim handle hanya untuk metadata lalu tetap butuh
  pembacaan byte dari renderer. Jalur native dialog tetap satu-satunya jalur
  efisien untuk folder besar.
- Batas RPC saat ini menerima seluruh file folder sebagai base64 dalam satu
  payload. Ini membuat memory spike dan memindahkan biaya traversal ke renderer.
- `pruneStaleTempAttachments()` hanya menghapus file biasa
  (`st.isFile()` + `unlinkSync`); folder sementara hasil drop tidak pernah
  disapu TTL.
- `stageDroppedFolder()` mendekode semua file ke `Buffer` sebelum cek quota
  total. Renderer yang rusak/terkompromi bisa mengirim hingga 200 berkas
  mendekati 15 MiB dan memaksa alokasi memori besar sebelum ditolak.
- `collectFolderFiles()` berjalan sinkron di main process dan dipanggil beberapa
  kali (ukur, salin, ukur ulang saat staging). Folder besar bisa memblokir IPC.
- Kebijakan skip `.git`, `.minicode`, `node_modules` ada di `collectFolderFiles`
  tetapi tidak konsisten dengan jalur drop yang sudah terlanjur mengirim file
  tersebut dan menghitung ukurannya.
- `stageDroppedFolder()` memakai UUID sebagai nama folder sementara sehingga
  salinan di `.minicode/attachments/<sid>/` dan marker prompt memakai UUID,
  bukan nama folder asli.

## 2. Prinsip perbaikan

1. **Satu sumber kebijakan**: aturan ukuran, jumlah, skip, dan symlink ditentukan
   host, renderer hanya melakukan pre-check UX.
2. **Fail-closed pada batas aman**: validasi kumulatif sebelum decode/alloc,
   tolak path traversal, symlink, dan nama perangkat Windows.
3. **Jangan blokir UI/main process**: traversal besar dan copy folder memakai
   operasi async bertahap.
4. **Kontrak RPC tetap aditif**: channel lama tetap jalan; channel baru
   capability-gated.
5. **Perubahan UI besar (chip preview/drop overlay) butuh konfirmasi pemilik**
   sesuai standar kerja repo.

## 3. Fase 0 — perbaikan bug dan hardening (wajib dulu)

### 0.1 Bersihkan temp folder secara rekursif

- Ubah `pruneStaleTempAttachments()` agar:
  - memakai `lstatSync` dan menghapus direktori dengan
    `rmSync(..., { recursive: true, force: true })`;
  - menyapu minimal dua level: root temp untuk file clipboard dan parent
    folder drop;
  - tidak mengikuti symlink;
  - tetap memakai TTL 1 jam.
- Panggil sweep saat start host dan sebelum staging, bukan hanya saat paste.
- Test: buat file dan folder tua/baru di temp, jalankan prune, pastikan hanya
  yang tua hilang dan symlink/outside-root tidak tersentuh.

### 0.2 Pertahankan nama folder asli

- Layout temp drop: `<TEMP>/<uuid>/<safe-folder-name>/...`.
- `AttachmentSelection` menyimpan `displayName`/`name` asli (sudah ada `name`).
- Ubah `stagePromptAttachments` agar menerima metadata nama (atau map
  `selection.name`), lalu memakai nama itu untuk destination workspace:
  `.minicode/attachments/<sid>/<safe-folder-name>-<timestamp>/`.
- Cleanup menghapus parent `<uuid>` agar tidak menyisakan direktori kosong.
- Marker prompt memakai path hasil staging yang sudah bernama folder asli.

### 0.3 Validasi kumulatif sebelum decode

- Sebelum loop decode di `stageDroppedFolder()`:
  - hitung total `sizeBytes` dan tolak jika > batas folder/pesan;
  - tolak jika jumlah file > 200;
  - validasi `base64.length` terhadap `sizeBytes` tanpa decode;
  - decode dan tulis satu file pada satu waktu (tidak menumpuk semua Buffer);
  - bersihkan seluruh folderRoot jika satu file gagal.
- Pertimbangkan helper baru `validateAttachmentEntries(entries)` yang menerima
  `{sizeBytes, kind}` agar folder dihitung satu lampiran dan pesan error konsisten.
- Hardening path: selain `..`, absolut, null byte, dan `:`, tolak nama reserved
  Windows (`CON`, `PRN`, `AUX`, `NUL`, `COM1`–`COM9`, `LPT1`–`LPT9`) dan segmen
  yang tidak valid untuk filesystem.

### 0.4 Samakan quota folder

- Usulan aturan:
  - maksimal 10 lampiran per pesan (folder = 1);
  - maksimal 200 file dan 12 level per folder;
  - maksimal 15 MiB per file di dalam folder;
  - maksimal 30 MiB total per folder dan per pesan.
- Perbarui `validateAttachmentSizes` atau tambahkan varian berbasis objek
  sehingga folder tidak lagi terkena batas 15 MiB sebagai “satu file”.
- Samakan semua teks error: “lampiran”, bukan “berkas”, di jalur folder.

### 0.5 Kebijakan skip yang konsisten dan eksplisit

- Rekomendasi: hapus skip diam-diam di `collectFolderFiles`; biarkan batas
  ukuran/jumlah yang menolak folder besar dengan pesan jelas, atau
- jika tetap ingin skip `.git/.minicode/node_modules`, lakukan skip di satu
  fungsi yang dipakai renderer (sebelum kirim) dan host, lalu kembalikan jumlah
  file/ukuran yang diabaikan untuk ditampilkan di chip. Jangan hitung file yang
  tidak disalin.

### 0.6 Drop zone seluruh area chat

- Pasang satu drop zone di container chat `#app-main`/`.app-main` (mencakup
  transcript, header, banner, dock, composer), bukan dua listener terpisah.
- Overlay drop ditempatkan di dalam container chat dan terlihat di area mana pun
  kursor berada. Hilangkan ketergantungan overlay pada `.composer-box.drag-over`.
- Perbaiki transisi `dragleave` antar-child (gunakan counter atau cek
  `relatedTarget` pada container induk) agar overlay tidak berkedip/stuck.
- Pastikan file yang di-drop di luar chat tetap tidak membuat WebView navigasi.
- Tambahkan teks dwibahasa “Lepaskan file atau folder untuk melampirkan”.

## 4. Fase 1 — UX, robustness, dan keamanan

### 4.1 Progress dan batas dini di renderer

- Saat traversal, hentikan lebih awal jika jumlah file > 200 atau total ukuran
  melewati batas; jangan baca seluruh file dulu.
- Tampilkan status staging di chip/toast: jumlah file, ukuran, dan progress
  singkat; sediakan pembatalan.
- Batasi konkurensi pembacaan file agar tidak membanjiri memori.

### 4.2 Traversal folder async di host

- Ganti `collectFolderFiles` sinkron dengan versi async (`fs.promises.opendir`
  atau `readdir` async) yang memakai yield berkala.
- Pisahkan fungsi `measureFolder` dan `copyFolderSecure` agar tidak mengukur
  ulang berkali-kali; teruskan hasil ukur ke stage copy.
- Batasi waktu/ukuran dan laporkan error spesifik per file.

### 4.3 Symlink dan TOCTOU

- Rekomendasi aman: tolak symlink dengan pesan yang menyebut nama file, atau
  lewati symlink secara eksplisit dengan peringatan.
- Saat copy, buka file dan verifikasi tipe setelah open (sebisa platform);
  jangan mengikuti symlink yang muncul setelah pengukuran.
- Untuk folder dalam workspace, tetap referensikan path asli tanpa copy;
  dokumentasikan bahwa perubahan isi setelah attach akan dibaca saat submit.

### 4.4 Preview folder dan aksesibilitas (perlu konfirmasi UI)

- Chip folder menampilkan ikon folder, nama, jumlah file, dan total ukuran.
- Tooltip/expander menampilkan daftar isi (dibatasi N file) tanpa membuka modal.
- Pastikan tombol folder dan status staging punya `aria-label`/pengumuman
  `aria-live`. Perubahan tampilan chip perlu persetujuan pemilik.

### 4.5 Error yang dapat ditindaklanjuti

- Bedakan pesan: folder kosong (diizinkan), folder terlalu besar, terlalu
  banyak file, symlink ditolak, akses ditolak, dan nama path tidak valid.
- Semua pesan tersedia dalam bahasa Indonesia dan Inggris melalui `tr()`.

## 5. Fase 2 — arsitektur upload folder (opsional, capability-gated)

Jika folder besar atau drag/drop berat menjadi kebutuhan nyata:

1. **Staging session bertahap**
   - Channel baru: `beginDroppedFolder({sid, name, fileCount, totalBytes})`,
     `appendDroppedFolderChunk(...)`, `finishDroppedFolder(...)`.
   - Renderer mengirim file per batch kecil (mis. 1–4 MiB atau per file),
     host menulis langsung ke temp folder dan memvalidasi kumulatif di setiap
     batch.
   - Keuntungan: memory rendah, progres nyata, bisa dibatalkan.
   - Fallback ke `stageDroppedFolder` lama bila capability tidak ada.
2. **Feature flag**
   - Aktifkan lewat capability/env seperti `subscribe.event_batch`, default
     perilaku lama sampai lolos smoke test WebView2.
3. **Alternatif native**
   - Jika WebView2 di lingkungan target terbukti tidak memberi directory entry,
     arahkan drop folder ke dialog native folder (`pickAttachmentFolder`)
     sebagai fallback yang dapat diandalkan; jangan mengandalkan
     `webkitGetAsEntry` sebagai satu-satunya jalan.

## 6. Rencana verifikasi

### Unit test host
- prune menghapus folder lama dan tidak menyentuh yang baru/symlink;
- `stageDroppedFolder` menolak total > batas sebelum alokasi besar;
- path traversal, `..`, `C:`, reserved Windows ditolak;
- nama folder asli dipertahankan di workspace dan prompt;
- quota folder = 1 lampiran, 200 file, batas total;
- skip policy konsisten;
- cleanup folderRoot setelah gagal/issue ditolak.

### Test renderer
- fake `DataTransferItem`/`webkitGetAsEntry` untuk file + folder bersarang,
  termasuk batch `readEntries` > 100 dan folder kosong;
- fallback tanpa `webkitGetAsEntry` tetap melampirkan file;
- pre-check quota menghitung folder sebagai satu lampiran;
- drop di transcript, header, dan composer memicu handler yang sama;
- `dragleave` tidak meninggalkan overlay stuck.

### Smoke test WebView2 nyata
- drop satu file, banyak file, folder bersarang, folder kosong, folder berisi
  >10 file, dan folder > batas;
- drop di area transcript dan composer;
- pastikan path prompt memakai nama folder asli dan tool bisa membaca isinya;
- ukur waktu respons UI dan pastikan tidak ada freeze saat folder besar.

### Kriteria selesai
- `tsc` root + Desktop, lint file terkait, test host/renderer relevan lulus;
- tidak ada unhandled rejection atau temp directory tertinggal setelah TTL;
- smoke test WebView2 nyata lulus sebelum dianggap selesai.

## 7. Keputusan yang perlu pemilik

1. Batas total folder: 30 MiB (rekomendasi) atau tetap 15 MiB?
2. Kebijakan `.git/.minicode/node_modules`: tolak karena batas, atau skip
   eksplisit dengan informasi di UI?
3. Apakah chip folder boleh menampilkan jumlah file/ukuran dan preview isi
   (perubahan UI)?
4. Apakah upload folder bertahap (Fase 2) dikerjakan sekarang atau ditunda
   sampai folder besar benar-benar dibutuhkan?
