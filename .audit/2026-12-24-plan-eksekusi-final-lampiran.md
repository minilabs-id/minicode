# Plan Eksekusi Final — Lampiran Folder, Link, dan Upload Bertahap

Tanggal: 2026-12-24
Status: dieksekusi bertahap; dokumen ini menjadi acuan final.

## 1. Keputusan desain

1. **Dialog native (file & folder): mode linked** — host hanya menyimpan path
   absolut + metadata. Tidak ada salinan ke workspace dan tidak terkena batas
   30 MiB. Ini memanfaatkan akses baca path absolut yang sudah dimiliki tool
   file/search; tetap tunduk pada kebijakan tool dan sandbox.
2. **Drag & drop: mode inline** — WebView tidak memberi path absolut, jadi isi
   file/folder diunggah ke host. Folder memakai upload bertahap per chunk agar
   memory rendah, progres terlihat, dan bisa dibatalkan.
3. **Kuota** — jumlah lampiran tetap 10. Linked tidak dihitung ke total 30 MiB;
   inline file <= 15 MiB, folder <= 30 MiB, total inline <= 30 MiB, 200 file,
   kedalaman 12.
4. **Keamanan** — linked hanya bisa dibuat dari native picker host (bukan input
   path dari renderer). Path linked divalidasi ulang saat submit; symlink, path
   hilang, atau perubahan jenis ditolak.
5. **UI** — chip linked memakai badge link kecil dan tooltip “ditautkan”; tidak
   mengubah geometri composer/caret. Marker prompt memakai `(linked)` agar model
   tahu path dapat dibaca langsung.

## 2. Kontrak data dan RPC

- `DesktopAttachmentSelectionDto`: tambah aditif `mode?: "inline" | "linked"`.
- Channel baru:
  - `beginDroppedFolder({ sid, name, fileCount, totalBytes }) -> uploadId`
  - `appendDroppedFolderChunk({ sid, uploadId, relativePath, offset, base64 })`
  - `finishDroppedFolder({ sid, uploadId }) -> selections`
  - `cancelDroppedFolder({ sid, uploadId })`
- Channel lama `stageDroppedFolder` dipertahankan untuk kompatibilitas.
- `pickFiles`/`pickAttachmentFolder` memanggil picker dengan `mode: "linked"`.

## 3. Mitigasi risiko

| Risiko | Mitigasi |
|---|---|
| Path linked hilang/berubah | Validasi `lstat` ulang saat submit; tolak dengan pesan jelas |
| Renderer menyuntik path | Linked path hanya berasal dari dialog native di host |
| Memory spike upload | Chunk 1 MiB; validasi kumulatif sebelum decode; tulis per chunk |
| Path traversal | Validasi segmen relatif, `..`, absolut, `:`, reserved Windows, cek `relative()` |
| Temp menumpuk | Cleanup saat gagal/cancel/finish; prune TTL rekursif |
| Duplikat/path race | Gunakan `wx`/ekstensi cek offset, tolak duplikat case-insensitive |
| Kehilangan fitur lama | Fallback RPC lama + tipe aditif + default mode inline |

## 4. Tahapan eksekusi

1. Shared DTO + validasi kuota linked.
2. Host linked picker + submit prompt + marker prompt.
3. Host upload folder bertahap + cleanup/cancel.
4. Renderer chunk upload + progress + Esc cancel.
5. UI chip linked + parser marker linked.
6. Unit test, tsc/lint, harness upload folder, evaluasi.

## 5. Kriteria selesai

- Linked file/folder dari dialog native masuk prompt dengan marker `(linked)` dan
  tidak disalin ke workspace.
- Drop folder berhasil lewat chunk, progres tampil, Esc membatalkan dan
  membersihkan temp.
- Batas inline tetap berlaku; linked tidak terkena batas ukuran.
- `tsc` root + Desktop, lint file terkait, dan test lampiran relevan lolos.
- Smoke test WebView2 nyata tetap dicatat sebagai verifikasi lanjutan.
