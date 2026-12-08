# Audit keselarasan CLI dan Desktop — 2026-12-07

## Ringkasan

Audit baca-saja ini membandingkan kontrak CLI/daemon dan Desktop untuk mode, verifikasi, UX error, controller task, serta harness pengujian. Temuan baru dicatat bersama temuan UX/controller dari sesi audit ini. Ini bukan audit keamanan dan bukan klaim semua perilaku UI sudah diuji secara interaktif.

## Temuan

### P2 — Hint pemulihan `tool.failed` tidak terlihat pada transcript TUI

Event `tool.failed` menyertakan `hint` untuk kasus tool yang tersembunyi oleh mode (`src/presentation/adapter.ts:1099–1107`). Reducer menyimpan hint sebagai `activity.error.hint` (`src/presentation/reducer.ts:615–624`), dan kontrak UI mendefinisikan `UiPresentationError.hint` (`src/ui/contract.ts:95–99`). Namun pembentukan baris kegagalan pada transcript TUI memakai pesan/alasan dan tidak membaca `activity.error.hint` (`src/ui/tui/transcript.ts:3044–3085`). Hasilnya, instruksi pemulihan seperti mengganti WorkMode dapat tidak muncul pada TUI walau sudah tersedia di event/state.

**Dampak:** pengguna menerima alasan penolakan tanpa tindakan berikutnya yang disiapkan sistem.

**Tindak lanjut:** render hint dengan redaksi singkat pada jalur TUI, lalu tambah tes reducer → transcript untuk event `tool.failed` yang memiliki hint. Audit silang juga perlu memastikan renderer lain mempunyai kebijakan yang jelas, bukan mengasumsikan event saja sudah terlihat.

### P2 — Verify otomatis berbeda antara CLI daemon dan Desktop

CLI daemon menjalankan prompt normal melalui `session.runPromptWithVerify` (`cli/commands/daemon.ts:507–509`). Desktop mengirim `session.open` dengan sid/resume/createNew tanpa opsi verify (`desktop/src/bun/daemon-manager.ts:1153–1162`), dan pencarian pada `desktop/src` tidak menemukan pemanggilan `runPromptWithVerify`. RPC Desktop juga tidak mengekspos opsi verifikasi.

**Dampak:** perilaku prompt dapat berbeda menurut klien yang mengirim prompt ke daemon, khususnya jika pengguna mengharapkan verifikasi otomatis selalu aktif. Status ini berpotensi membingungkan jika CLI dan Desktop mengakses daemon/sesi yang sama.

**Kepastian:** perbedaan kapabilitas terkonfirmasi dari jalur kode. Dampak pada penggunaan dua klien terhadap sesi/daemon yang sama belum diuji langsung; jangan menganggap ini bug tanpa keputusan kontrak produk.

**Tindak lanjut:** tentukan apakah verify merupakan properti daemon/sesi atau hanya opsi CLI. Jika properti sesi, expose status/kapabilitas ke Desktop dan samakan jalur eksekusinya. Jika spesifik CLI, jelaskan di UI/docs bahwa prompt Desktop tidak menjalankan langkah verify tersebut. Tambahkan tes kontrak sesuai keputusan.

### P2 — Task controller mengizinkan transisi langsung ke `COMPLETED` dari status nonterminal

Tabel transisi task memberi `BLOCKED` dan `FAILED` transisi langsung ke `COMPLETED` (`src/task/model.ts:105–123`), sementara komentar model menyebut transisi nonterminal sengaja permisif. Ini belum membuktikan cacat runtime: pembatasan mungkin diterapkan oleh store, scheduler, atau pemeriksaan bukti pada caller.

**Dampak potensial:** bila suatu jalur menulis `COMPLETED` tanpa verifikasi/evidence yang diwajibkan, status sukses dapat tampil sebelum acceptance terpenuhi.

**Tindak lanjut:** telusuri semua writer `COMPLETED` dan buktikan guard/verifikasi/evidence pada tiap jalur; tambahkan tes negatif untuk penyelesaian dari `BLOCKED`/`FAILED` tanpa bukti. Perlakukan ini sebagai risiko audit, bukan bug terkonfirmasi, sampai caller diperiksa.

### P2 — UX acceptance checklist belum dipetakan ke gate

`docs/OUTPUT_UX_RULES.md:528–545` memuat checklist acceptance yang masih belum dicentang, meliputi perbedaan denied/failed/cancelled, progres dan finding, aksesibilitas terminal, lebar/resize/Windows fallback, dan machine output. Checklist ini sendiri bukan bukti fitur gagal, tetapi tidak menunjukkan tes, owner, atau gate yang memverifikasi tiap butir.

**Dampak:** perubahan UI dapat lolos tanpa bukti konsistensi terhadap kontrak UX yang terdokumentasi.

**Tindak lanjut:** petakan butir aktif ke tes otomatis/manual yang bisa diulang; tandai butir historis/deprecated dan tautkan ke kontrak pengganti. Jangan mencentang acceptance hanya berdasarkan pembacaan kode.

### P2 — Cakupan test parity CLI–Desktop belum mengunci operasi mode dari UI

Tes daemon interaktif mencakup `mode.set` dan alias mode. Desktop menampilkan dan mengirim aksi mode melalui renderer/RPC, tetapi pencarian pada `desktop/test` tidak menemukan test `setMode` atau `mode.set`. Dengan demikian integrasi UI → RPC → daemon belum terkunci oleh tes sisi Desktop.

**Dampak:** perubahan pada payload/label mode dapat merusak kontrol UI tanpa mematahkan tes daemon.

**Tindak lanjut:** tambah tes integrasi Desktop dengan daemon/RPC fixture untuk DISCUSS dan BUILD, mencakup request, state respons, serta tampilan mode setelah resume.

## Perbedaan mode yang diperiksa, bukan temuan bug

Core mendefinisikan `WorkMode` sebagai `DISCUSS | EXECUTE` (`src/policy/work-mode.ts:21–24`). UI/protokol produk menggunakan `DISCUSS | BUILD`; handler daemon memanggil `resolveRequestedWorkMode` dan menolak nilai lain dengan pesan yang menyebut DISCUSS/BUILD (`cli/commands/daemon-interactive.ts:623–632`). CLI menormalisasi alias BUILD dan pemetaan `mode.set` diuji pada tes daemon. Karena itu perbedaan label BUILD/EXECUTE adalah adaptasi yang tampaknya disengaja, bukan kegagalan terbukti. Jaga normalisasi tersebut dengan tes lintas batas Desktop.

## Konteks audit sebelumnya yang tetap relevan

Audit terkait yang sudah tersimpan:

- [Audit keselarasan seluruh fitur](2026-12-07-audit-keselarasan-semua-fitur.md): perbandingan lintas harness, tool/policy, provider, daemon, Desktop, dokumentasi, dan tes; mencatat cakupan E2E/UI yang masih terbatas.
- [Audit stabilitas dan UX Desktop](2026-12-07-audit-stabilitas-ui-ux-desktop.md): histori baseline typecheck/test, cakupan UI interaktif, aksesibilitas fokus, responsivitas dan pengukuran performa.
- [Plan eksekusi audit UI Desktop](2026-12-07-plan-eksekusi-audit-ui-desktop.md): remediasi dan verifikasi Desktop yang tercatat setelah audit awal.
- [Audit konteks prompt runtime](2026-12-07-audit-konteks-prompt-runtime.md): snapshot historis; gunakan audit keselarasan terbaru untuk interpretasi working tree karena beberapa temuannya telah diperbaiki.

Catatan lama di atas tidak disalin ulang seluruhnya. Rujuk masing-masing arsip untuk temuan, status perbaikan, dan batas verifikasinya.

## Batas verifikasi

- Pemeriksaan ini statis; tidak menjalankan test, typecheck, aplikasi Desktop, ataupun dua klien pada daemon yang sama.
- Temuan tentang hint TUI dan kontrak mode didukung langsung oleh alur kode yang dirujuk, tetapi belum diuji lewat UI live.
- Temuan transisi task masih berupa risiko sampai seluruh caller `COMPLETED` ditelusuri.
- Status checklist UX tidak cukup untuk menyimpulkan implementasi gagal; perlu pemetaan ke gate.
