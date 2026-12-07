# Dokumentasi MiniCode

MiniCode menyediakan CLI/TUI dan aplikasi Desktop Electrobun di atas kernel MiniCore serta daemon sesi. TUI interaktif memakai layar penuh dengan kolom chat tengah; Desktop memakai WebView dan typed RPC ke proses host/daemon. One-shot dan otomasi menulis ke scrollback atau stream mesin. Kontrak TUI ada di [Kontrak Terminal](TERMINAL_CONTRACT.md), sedangkan peta hubungan CLI, kernel, daemon, Desktop, serta MCP ada di [Arsitektur](architecture.md).

## Mulai

1. Ikuti [instalasi](getting-started.md). Metadata paket dan batas runtime Bun tersedia di `package.json` pada root repository.
2. Gunakan [quickstart](getting-started.md) untuk menyiapkan provider dan menjalankan prompt pertama.
3. Baca [memilih mode](choosing-mode.md) sebelum memberi agent akses tulis atau eksekusi.

## Batas yang perlu diketahui

- Prompt dan konteks dikirim ke provider yang Anda pilih. Server MCP dan LSP yang dikonfigurasi juga dapat menerima data atau melakukan efek eksternal.
- Path jail, bash guard (tokenizer shell sadar-platform + denylist kata kerja mutasi), WorkMode, PermissionMode, dan tool access policy membatasi eksekusi; tidak menjamin bahwa keluaran model benar.
- `fetchPinnedUrl` mem-pin alamat untuk mencegah SSRF pada pricing, DNS strict/noCache dipakai saat kompaksi, verifier membatasi output tangkapan hingga 256 KiB (`VERIFY_MAX_CAPTURE_BYTES`) dan mengklasifikasikan kegagalan infrastruktur, serta undo/restore bersifat fail-closed (`rm` yang gagal tercatat sebagai `skipped`).
- Batasan dan kontrak operasional dijelaskan dalam panduan aktif di direktori ini. Laporan audit bertanggal telah dipangkas dari baseline dokumentasi.

## Peta dokumentasi

`SUMMARY.md` adalah daftar navigasi; dibaca build minilabs untuk membangun indeks halaman. Jumlah halaman dijaga kecil dan bebas duplikasi — satu topik, satu halaman. Versi terbit tersedia di [minilabs.id/projects/minicode/docs](https://minilabs.id/projects/minicode/docs/). [Arsitektur](architecture.md) memuat peta struktur dan alur runtime.

## Pengembangan

Panduan contributor, gate, dan batas lapisan: [contributing.md](contributing.md). Aturan agent ada di `AGENTS.md` pada root repository. Master roadmap tetap milik pemilik repo dan tidak tersedia di checkout ini.
