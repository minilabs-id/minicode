# Audit keselarasan seluruh fitur — 2026-12-07

## Ringkasan

Audit statis mencocokkan perubahan working tree lintas CLI, harness sesi, MiniCore, tool/policy, provider, daemon, Desktop WebView/RPC, dokumentasi, dan tes kontrak. Ada beberapa selisih prompt, status tool, provider default, lampiran, dan deskripsi `todo_write`; selisih yang sempit sudah dirapikan dalam audit ini.

Temuan batas kepercayaan dan kuota lampiran sudah diperbaiki dalam working tree pada 2026-12-07: host menyimpan path, renderer hanya menerima tiket terikat sesi, dan picker/paste/drop memakai batas yang sama. Drag-and-drop memakai DOM `drop` dan `DataTransfer.files`, karena dokumentasi Electrobun BrowserView tidak mendokumentasikan API native file-drop; berkas dibaca ketika handler drop berjalan lalu dikirim sebagai byte terbatas. Sisa yang belum selesai ada pada cakupan tes lintas batas, kemampuan membaca format biner, agregasi histori lintas workspace, dan QA UI. Gate akhir tetap belum dijalankan pada kandidat ini.

Audit ini memperbarui interpretasi konteks di [audit prompt runtime sebelumnya](2026-12-07-audit-konteks-prompt-runtime.md). Catatan sebelumnya yang menyebut grant workspace mematikan `bash`/`code_run` sudah usang.

## Area yang dicocokkan

- **Konteks model dan harness.** Turn utama bertemu di `createMinicodeSession` → `buildSystemPrompt`; CLI one-shot, TUI, daemon/Desktop, sub-agent, dan autonomous session memakai jalur sesi itu. `minicode mcp serve` adalah server tool, bukan harness inferensi. Hint mode, konteks model, dan root aktif masuk ke system prompt live; cache key sudah memasukkan root. Prompt menegaskan workspace-first, perlindungan secret/hook, dan pemeriksaan state sebelum retry efek unknown. Extra prompt ditempatkan setelah aturan inti dan Environment. Panggilan auxiliary seperti compaction/judul tetap memakai prompt sempit. Repo `AGENTS.md`, memory, steering, skills, dan repo map dikirim sebagai data tak tepercaya, bukan policy yang mengikat.
- **Permission dan akses lintas repo.** `UNRESTRICTED + EXECUTE` memberi shell host-trusted serta path luar workspace pada tool file/search/Git; root tambahan hanya alias opsional. File sensitif dan hook tetap dilindungi; `code_run` tetap memerlukan sandbox. Resolver LSP menerima path luar, tetapi koneksinya tetap memakai root workspace utama; prompt dan dokumentasi kini menyebut konfigurasi proyek luar mungkin tidak terbaca.
- **Reasoning dan konteks provider.** Override `reasoningEfforts[model]` menang atas fallback provider lama; `default` menghapus override dan mewarisi fallback bila tersedia. CLI dan Desktop memakai nilai yang sama; metadata konteks menampilkan sumber resolusi. Ditemukan dan diperbaiki kasus OpenAI-compatible ketika `request.model` kosong: effort dan model kini memakai default provider/model yang sama.
- **ToolOutcome dan MCP.** Outcome bertipe bergerak dari executor MiniCore ke presentasi, event machine, trace/stats, Desktop, dan MCP `_meta`. Penolakan JSON-RPC yang diketahui dipisahkan dari kegagalan transport yang outcome-nya unknown. Jurnal/verifikasi kini mempertahankan unknown MCP sebagai efek ambigu dan mengutamakan marker bertipe daripada frasa pesan error.
- **Todo delta.** Schema mengajarkan `todo_read`, `updates`/`add`, identitas task kanonik, serta kapan memakai daftar penuh. Delta membaca TaskStore dahulu dan JSON menjadi proyeksi. Test untuk `updates` sudah ada; tidak ditemukan test runtime spesifik untuk `add` atau kombinasi `updates + add`. Assertion onboarding yang masih melarang delta telah disesuaikan dengan kontrak baru.
- **Desktop sesi, settings, stream, dan aksesibilitas.** Sidebar mengelompokkan sesi per proyek, menyediakan pin/archive/delete, pencarian dan folder proyek; Settings mengelola provider/model/reasoning; timestamp stream dipakai store; live region mengumumkan awal/akhir turn. Pemeriksaan ini statis. Catatan QA UI sebelumnya belum memiliki harness WebView untuk alur penuh dan screenshot/resize visual.
- **Tool file dan output.** Jalur safe-open tetap memakai `ToolContext.cwd`, memeriksa realpath dan file sensitif. Delete/move di luar root memakai trash repo terdekat. Output/tool failure memakai outcome terstruktur sambil mempertahankan teks lama untuk kompatibilitas. Dokumen event/protocol diperbarui; Bootstrap Icons dan lisensinya dimasukkan dalam mapping build Desktop.

## Temuan yang masih terbuka

### Ditutup — Path lampiran sekarang berupa tiket host terikat sesi

Picker native menyimpan path hanya di host dan mengembalikan selection ID acak, nama, ukuran, serta `sid`. Submit hanya menerima selection ID; host menolak tiket salah sesi, kedaluwarsa, duplikat dalam satu request, atau tak dikenal. Tiket tidak dikonsumsi saat validasi agar submit ditolak/ambigu dan pemulihan turn dapat memakai pilihan yang sama; tiket tetap menunjuk ke path host yang sama, dibatasi satu sesi, dan dibersihkan saat dihapus atau melewati TTL. Paste dan drop juga membuat tiket host. Renderer tidak mengirim path lokal ke submit atau discard.

Tiket dibatasi 10 berkas, 15 MiB per berkas, 30 MiB total, maksimum 128 tiket pending dan TTL satu jam. Batas ukuran diverifikasi lagi sebelum staging dan host memvalidasi ukuran byte drop yang didekode, bukan mempercayai angka dari renderer. Saat submit ditolak atau RPC tidak pasti, staging host dipertahankan agar retry/recovery memakai berkas yang sama; tiket diteruskan ke artefak workspace sesudah turn diterima.

### Ditutup — Kuota picker, paste, drop, dan submit diselaraskan

Kuota bersama memblokir batch berlebih sebelum host menyalin berkas atau renderer membaca byte besar. Pesan penolakan memberi batas yang spesifik. Penyalinan host masih sinkron, tetapi total input dibatasi 30 MiB per pesan.

### P2 — Format biner belum tentu dapat dibaca model

Lampiran umum kini dapat dipilih, ditempel, atau dijatuhkan. Namun jalur tool yang tersedia menjamin pembacaan teks (`read_file`) dan gambar (`read_image`); tidak ada ekstraksi PDF/arsip atau parsing semua format biner. Model bisa menerima path lampiran tanpa bisa mengurai isinya. Ini batas kemampuan, bukan kegagalan drop; sebelum rilis perlu diputuskan apakah format tersebut dibatasi atau diberi extractor.

### P2 — Daftar sesi per proyek tidak mengagregasi histori semua proyek

UI mengelompokkan sesi menurut `cwd`, tetapi endpoint `session.listAll` membaca sesi tersimpan dari database `dctx.cwd` saat ini dan menambah sesi hosted ([daemon handler](../cli/commands/daemon-interactive.ts#L489), [grouping](../desktop/src/mainview/index.ts#L1050)). Jadi sesi dorman dari proyek lain tidak muncul dalam satu daftar lintas proyek sampai workspace itu dibuka. Pastikan ini memang kontrak UI; jika sidebar dimaksudkan sebagai histori semua proyek, sumber daftar perlu mengagregasi workspace yang diketahui.

### P2 — Kontrak baru belum dikunci oleh cukup banyak tes lintas batas

- Tidak ditemukan tes end-to-end yang mengunci MCP transport unknown → `ToolOutcome.timeout_unknown` → journal unknown → larangan retry otomatis. Ada tes error MCP dan tes marker jurnal lama secara terpisah.
- `todo_write updates` sudah punya test terarah, tetapi `add` dan kombinasi delta `updates + add` belum punya test implementasi yang ditemukan.
- Tiket lampiran dan kuota memiliki tes unit baru; jalur staging `deferTempCleanup`, rollback antarberkas, dan pemulihan turn accepted masih belum dikunci end-to-end.
- Audit UI sebelumnya mencatat belum ada harness interaksi WebView RPC palsu; alur chooser/submit/cancel/stop, approval/ask, provider form, pin/archive/delete, dan resize visual belum mendapat verifikasi UI penuh pada kandidat ini.
- Daftar sidebar dikelompokkan menurut proyek, tetapi daemon saat ini hanya mengagregasi sesi tersimpan untuk workspace aktif ditambah sesi hosted. Histori dorman dari proyek lain belum muncul sampai workspace itu dibuka. Tanpa roadmap/kontrak pemilik, belum dapat diputuskan apakah ini celah atau perilaku yang disengaja.

## Perapian yang dibuat selama audit

- Memperbarui hint system prompt, catatan transisi, teks konfirmasi Desktop, dokumentasi mode, dan komentar permission supaya root tambahan tidak lagi diklaim mematikan `bash`/`code_run`; menambahkan caveat root LSP eksternal.
- Membuat staging lampiran melakukan preflight sebelum side effect, rollback salinan parsial, serta mempertahankan path stabil untuk pemulihan prompt setelah submit diterima.
- Menutup otoritas path lampiran renderer dengan tiket host bersid; menyamakan kuota 10 file / 15 MiB per file / 30 MiB total untuk chooser, clipboard, drop, dan submit.
- Menambahkan drag-and-drop ke area composer. Handler drop membaca `DataTransfer.files` saat event masih aktif, membaca `File.arrayBuffer()`, lalu memakai staging dan chip lampiran yang sama. Penelitian rujukan: [Electrobun BrowserView](https://docs.electrobun.dev/electrobun/apis/browser-view/), [MDN DataTransfer.files](https://developer.mozilla.org/en-US/docs/Web/API/DataTransfer/files), [MDN File API](https://developer.mozilla.org/en-US/docs/Web/API/File_API).
- Memakai default model secara konsisten untuk effort OpenAI-compatible ketika request tidak membawa `model`.
- Membuat marker ToolOutcome bertipe menjadi otoritas jurnal; menjaga MCP transport unknown tetap berstatus ambiguous-effect.
- Mengajar `todo_write` membaca `todo_read` sebelum perubahan dan memperbarui assertion test onboarding yang menyatakan kontrak delta lama.

## Verifikasi

- `git diff --check`: lulus; hanya ada peringatan normalisasi CRLF/LF pada working tree.
- `desktop`: `bun x tsc --noEmit` lulus.
- Tes terarah `bun test test/attachment-selections.test.ts test/daemon-manager.test.ts test/desktop-store.test.ts`: 37 pass, 0 fail, 633 assertion.
- Belum menjalankan `gate:fast`, smoke package, CI, maupun QA manual WebView. Hasil di atas hanya mencakup tiga file test Desktop dan typecheck Desktop, bukan seluruh working tree/kandidat rilis.
- Tidak ada commit.
