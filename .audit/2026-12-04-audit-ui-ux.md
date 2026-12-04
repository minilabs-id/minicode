# Audit UI/UX MiniCode (2026-12-04)

## Ruang lingkup
Lanjutan audit performa. Sumber dibaca dalam mode read-only; temuan diverifikasi
terhadap kode dan `docs/TERMINAL_CONTRACT.md` aktif. Tidak ada pengukuran UI
langsung yang dijalankan. Perubahan UI besar (geometri, composer, caret, rekap,
writer, I1) tetap memerlukan konfirmasi pemilik sesuai AGENTS.md.

## Temuan terverifikasi

1. TINGGI — `ask_user` salah atribusi. `src/daemon/ask.ts:124-133` mengembalikan
   `null` saat TTL habis, lalu `src/tools/ask_user.ts:127-134` mengirim
   `deny by:"user", reason:"declined"` dan melempar
   `"ask_user cancelled (empty answer)"`. Kedaluwarsa sistem terasa seperti
   pembatalan pengguna. Perbaikan yang benar memerlukan pemisahan alasan di
   `AskTextFn`/`AskBroker`, bukan sekadar ganti string.

2. SEDANG — saran perbaikan error hilang. `src/ui/render/errors.ts:687-688`
   menghasilkan `"\n  → fix"`, tetapi `src/ui/tui/transcript.ts:1234-1235` lewat
   `sanitizeAnsiLine()` (`src/ui/render/sanitize.ts:129-130`) mengubah newline jadi
   spasi. `→ fix` melekat jadi satu paragraf tanpa hierarki visual.

3. SEDANG — progres tool tidak sampai ke layar. `src/presentation/reducer.ts:578-586`
   menyimpan `a.progress`, tetapi `src/presentation/projection.ts` tidak
   meneruskannya dan `src/ui/tui/transcript.ts` tidak mengonsumsinya; emitter
   `tool.progress` juga tidak ditemukan di `src/`.
4. SEDANG — bantuan basi. `cli/help.ts:77` menjanjikan `Tab work-mode` tanpa
   syarat. Amandemen aktif 2026-12-03 (`docs/TERMINAL_CONTRACT.md:26`) membatasi
   Tab hanya saat composer kosong, sesuai `src/ui/tui/app.ts:1517-1519`.
5. SEDANG — paste >2 MiB dipotong diam-diam di `src/ui/tui/app.ts:1124-1129`
   (`slice(0, room)`) tanpa notifikasi pada jalur itu.
6. SEDANG — `@mentions` gagal dibungkam di mode non-interaktif.
   `src/app/mentions.ts:77-101` mengembalikan `notes`, tetapi `cli/index.ts:702`
   dan `cli/commands/exec.ts:342` hanya memakai `.prompt`. TUI sudah menampilkan
   `notes` di `cli/tui.ts:1678-1680`.
7. SEDANG — di `src/daemon/approvals.ts:311-325`, expiry/cancel hanya menyelesaikan
   waiter; broadcast status terminal ke konsumen UI tidak terlihat pada jalur ini.

8. RENDAH — desktop (belum diverifikasi langsung melalui UI berjalan): pengamat
   melaporkan status daemon tidak dipakai `renderFooter()` dan `hint` error dibuang.
   Perlu dicek sebelum dijadikan nasabah perbaikan.

## Temuan yang digugurkan
- `Ctrl+A` sesuai kontrak aktif `docs/TERMINAL_CONTRACT.md:357` (draft berisi →
  seleksi composer; draft kosong → seleksi transkrip). Yang basi hanya ringkasan
  historis v0.37 di `:132`.
- Format ringkas `✦ N sub agent · T tool · F failed` memang disengaja menurut
  kontrak `docs/TERMINAL_CONTRACT.md:30`, bukan bug.
- `Tab` diam saat draft berisi juga disengaja menurut amandemen 2026-12-03; yang
  salah adalah teks help, bukan implementasi.

## Rencana
- Kecil: sinkronkan teks help, tampilkan `notes` di one-shot/`exec`, toast saat
  paste dipotong, pecah hint error jadi dua baris (cek writer/I1).
- Sedang: pisahkan alasan `ask_user` di `AskTextFn`/`AskBroker`; siarkan status
  terminal approval.
- Besar / perlu konfirmasi pemilik: perilaku token paste, visibilitas reasoning,
  rekap agen, panel desktop.
- Peta test: `test/composer-ergonomics.test.ts`,
  `test/composer-box-and-paste.test.ts`, `test/tui-app.test.ts`,
  `test/writer-inventory.test.ts`, `test/errors-usage.test.ts`.

## Pembaruan sesi build (2026-12-04)
- Selesai: `cli/help.ts:77` kini menyebut `Tab work-mode (empty prompt)` sesuai
  amandemen kontrak 2026-12-03.
- Selesai: `cli/index.ts` dan `cli/commands/exec.ts` kini menampilkan `notes`
  `expandMentions()` ke stderr via sink yang sudah ada; stdout JSONL tetap bersih.
- Ditunda: atribusi `ask_user` (butuh pemisahan alasan di `AskTextFn`/`AskBroker`),
  hint error dua baris, toast paste, status daemon desktop, dan semua perubahan UI besar.
- Verifikasi: `bun x tsc --noEmit`, `bun test test/file-mention.test.ts
  test/writer-inventory.test.ts test/new-tools-p1.test.ts
  test/audit-fix-deep-tool-ask-user.test.ts` (17 pass), dan Biome pada 3 berkas.
  Gate penuh tidak dijalankan sesuai AGENTS.md.
