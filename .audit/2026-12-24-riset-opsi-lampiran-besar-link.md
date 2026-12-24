# Riset: Lampiran Besar — Copy vs Link vs Hybrid

Tanggal: 2026-12-24
Status: riset dan rekomendasi, belum ada perubahan kode.

## 1. Masalah inti

Batasan 30 MiB berasal dari dua hal yang berbeda:

1. **Batas transfer/renderer** — drag & drop WebView mengirim isi file sebagai
   base64 lewat RPC; seluruh folder dibaca dan dikirim dari renderer.
2. **Batas salinan workspace** — lampiran di luar workspace disalin ke
   `.minicode/attachments/<sid>/` agar bisa dibaca tool dan ikut terhapus saat
   sesi dihapus.

Untuk file/folder yang dipilih lewat dialog native, host sebenarnya sudah
memegang path absolut. Menyalin isi file besar atau seluruh folder besar tidak
selalu perlu karena tool file/search di Desktop sudah dapat membaca path absolut
(dengan batas kebijakan tool yang sudah ada).

## 2. Opsi yang tersedia

### Opsi A — Copy penuh (kondisi sekarang)

- Renderer mengirim byte/base64, host menyimpan salinan di workspace.
- Kelebihan: sesi mandiri, file tetap ada walau sumber dipindah/dihapus,
  konsisten untuk drop maupun picker.
- Kekurangan: batas 30 MiB, memory spike base64, traversal/copy folder besar
  lambat, dan folder drop sulit dibatalkan.

### Opsi B — Link saja (native path reference)

- Host hanya menyimpan path absolut dan metadata (nama, ukuran, jenis),
  tanpa menyalin isi.
- Kelebihan:
  - file/folder besar tidak dibatasi 30 MiB;
  - nol copy, nol memory spike, instant;
  - folder dibaca langsung oleh model via `read_file`/`glob`/`grep`;
  - tidak menambah ukuran `.minicode/attachments`.
- Kekurangan:
  - hanya bisa untuk path yang diketahui host (dialog native, bukan drop
    WebView);
  - path bisa hilang/berubah setelah attach → perlu validasi ulang saat submit;
  - sesi tidak portabel jika dibuka di mesin lain;
  - path di prompt terekspos ke model/transcript (wajar karena user memilih).

### Opsi C — Hybrid (rekomendasi)

- **Dialog native** (file/folder): default **linked**, tanpa batas 30 MiB.
  Untuk file kecil, boleh tetap inline/copy bila diperlukan.
- **Drag & drop**: tetap **inline upload** karena WebView tidak memberi path
  absolut; gunakan upload bertahap (chunk) dan batas wajar, misalnya tetap
  30 MiB atau dinaikkan terbatas.
- **Drop > batas**: beri pesan yang dapat ditindaklanjuti: gunakan tombol
  “Lampirkan file/folder” agar bisa linked, atau pilih subfolder yang lebih
  kecil.
- **Mode eksplisit** di UI: ikon link pada chip linked; tooltip menampilkan
  path dan status; tombol aksi untuk “Salin ke sesi” bila user butuh copy.
- **Tidak mencampur kuota**: lampiran linked tidak dihitung dalam kuota 30 MiB
  inline; jumlah lampiran tetap dibatasi 10.

## 3. Desain teknis yang disarankan

### DTO dan selection

Tambahkan field aditif pada `DesktopAttachmentSelectionDto`:

```ts
kind?: "file" | "folder"
mode?: "inline" | "linked"   // default "inline" untuk kompatibilitas
sourcePath?: string          // hanya host-owned, jangan kirim ke renderer bila tak perlu
```

Host menyimpan `mode`, `path`, `sizeBytes` untuk linked; `path` tetap
host-owned. Renderer hanya menampilkan nama/ukuran/mode.

### Validasi linked

- Path hanya boleh berasal dari native picker host, bukan parameter renderer.
- Saat picker:
  - `lstat` tolak symlink (atau kebijakan eksplisit);
  - pastikan file/folder ada dan dapat dibaca;
  - jangan traversal folder untuk linked (ukur metadata saja);
  - simpan `mtimeMs`/ukuran bila perlu.
- Saat submit:
  - cek ulang path ada dan jenisnya sama;
  - jika hilang/berubah drastis, tolak dengan pesan jelas;
  - marker prompt: `[Attached file (linked): <path> — read directly with tools]`
    atau `[Attached folder (linked): <path> — inspect with glob/read_file]`.
- Tidak ada cleanup salinan karena tidak ada salinan; ticket linked cukup
  dihapus saat discard/expiry.

### Keamanan dan batas

- Linked hanya jalur native picker → menghindari renderer menyuntik path
  sembarang lewat RPC.
- Tetap dilarang untuk file sensitif yang sudah diblokir tool file.
- `code_run` tetap butuh sandbox; linked path bukan izin eksekusi.
- Batas jumlah lampiran tetap 10; batas inline tetap berlaku; linked tidak
  menambah kuota ukuran.

### Drop dan upload bertahap

- Channel staging per batch:
  `beginDroppedFolder` → `appendDroppedFolderChunk` → `finishDroppedFolder`.
- Host menulis langsung ke temp workspace per batch, validasi kumulatif di
  setiap batch, progres dan cancel nyata.
- Fallback ke channel `stageDroppedFolder` lama untuk klien lama.

## 4. Keputusan yang perlu pemilik

1. Apakah dialog native file/folder **selalu linked** (tanpa batas ukuran),
   atau hanya linked di atas 30 MiB?
2. Apakah perlu tombol “Salin ke sesi” untuk file linked?
3. Apakah batas inline drag & drop tetap 30 MiB atau dinaikkan setelah upload
   bertahap?
4. Apakah folder linked boleh dipakai tanpa ukuran awal (lazy metadata),
   atau tetap harus diukur untuk ditampilkan di chip?

## 5. Tahapan implementasi yang disarankan

1. **Tahap A** — tambah `mode` + linked native picker (file & folder), DTO
   aditif, marker prompt, validasi submit, quota terpisah, test unit.
2. **Tahap B** — chip UI untuk mode linked + tooltip path (perlu konfirmasi
   perubahan UI); tombol salin ke sesi bila disetujui.
3. **Tahap C** — upload drop bertahap dengan chunk + progress/cancel, capability
   flag dan fallback channel lama.
4. **Tahap D** — smoke test WebView2 nyata: linked file/folder besar, drop
   inline, batas, cancel, path hilang saat submit.
