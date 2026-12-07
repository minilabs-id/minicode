# Plan Perbaikan `todo_write` dan Kegagalan Tool/Command

Tanggal: 2026-12-05
Status: rencana dengan tindak lanjut parsial pada 2026-12-05. Implementasi dan batas verifikasi dicatat pada `.audit/2026-12-05-evaluasi-todo-dan-kegagalan-tool.md`.

Audit bukti: `.audit/2026-12-05-evaluasi-todo-dan-kegagalan-tool.md`.

## Status eksekusi 2026-12-05

- **Selesai secara terarah:** `glob` membedakan hasil kosong dari CWD invalid; `context.ts` membedakan ENOENT/ENOTDIR, EACCES/EPERM, dan error OS lain untuk pembacaan.
- **Tes terarah lulus:** 26/26 error-path/wire contract; 35/35 permission matrix/adversarial; 80/80 runtime contract/admission; 120/120 canonical todo; 142/142 presentation; 128/128 daemon runtime/supervision. Kelompok lainnya yang punya ringkasan final juga lulus. Hasil dengan output terpotong atau timeout tidak dihitung sebagai lulus.
- **Gate lulus:** typecheck lokal `bun node_modules/typescript/bin/tsc --noEmit --pretty false`, Biome pada file berubah.
- **Belum selesai:** full test suite tidak memperoleh status akhir; batch alfabetik besar timeout/terpotong. Result envelope universal dan preflight todo di orchestration masih butuh rancangan serta migrasi lintas consumer.

## Sasaran

Kurangi penolakan todo yang dapat dicegah, hilangkan ambiguitas antara sukses/gagal/hasil kosong, dan buat error path/command memberi langkah koreksi yang spesifik tanpa retry buta atau menyembunyikan side effect.

## P0: Kanonisasi hasil eksekusi tool

**Masalah bukti:** `bash.ts` dan `git.ts` merepresentasikan nonzero sebagai string `exit N`; sebagian tool lain mengembalikan string “not found”. UI punya classifier string, tetapi mesin membutuhkan hasil bertipe.

**Perubahan:** tetapkan envelope hasil internal, misalnya `success`, `failure`, `empty`, `cancelled`, `timeout_unknown`, beserta `exitCode`, `signal`, `duration`, `stdout`, `stderr`, `partialOutput`, `retryable`, dan `sideEffectState`. Adapter menjaga output teks untuk model/UI tetapi mengisi `isError` secara konsisten. Semantik exit code dibuat per tool: `rg`/grep no-match code 1 adalah `empty`, bukan kegagalan generik; command arbitrer nonzero adalah failure.

**Acceptance criteria:**
- Test kontrak memastikan bash exit 0 → success, bash exit 1 → failure, timeout → timeout_unknown, abort user → cancelled.
- Git nonzero selalu berstatus failure walau stdout berisi output.
- Glob/grep tanpa hasil terbedakan dari cwd/path invalid.
- Satu hasil yang sama ditampilkan konsisten di CLI, Desktop, transcript, log, dan retry policy.
- Tidak ada pemetaan timeout/abort command mutasi ke “aman untuk diulang”.

**Dependensi:** mapping seluruh tool consumer dan kernel result API.

## P0: Diagnosis cwd/path/executable yang actionable

**Masalah bukti:** banyak tool mengambil path relatif dan default cwd, tetapi ringkasan error tidak selalu menyebut resolved path/cwd atau membedakan file, direktori, akses, dan executable.

**Perubahan:** saat error, berikan tool + argumen path/cwd yang disanitasi + resolved path (relatif terhadap workspace, absolut hanya bila kebijakan mengizinkan) + tipe target yang diharapkan + penyebab OS (`ENOENT`, `ENOTDIR`, `EACCES`, spawn ENOENT) + tindakan berikutnya. Jangan menampilkan secrets, env, atau path di luar workspace secara berlebihan.

**Acceptance criteria:**
- Fixture membedakan file tidak ada, direktori tidak ada, path berupa file saat butuh direktori, permission denied, executable hilang, path di luar workspace, dan hasil pencarian kosong.
- Error selalu menyebut apakah path relatif terhadap workspace root atau argumen `cwd`.
- Pesan menganjurkan satu perubahan konkret, bukan retry call identik.
- Pengujian redaksi memastikan token/env/private path tidak bocor.

**Dependensi:** P0 envelope dan kebijakan sanitasi.

## P1: `todo_write` sebagai operasi delta yang aman

**Masalah bukti:** full declaration memaksa semua identitas dan status dipertahankan. Penolakan memang aman, namun beban caller tinggi dan error datang setelah tool dipanggil.

**Perubahan:** sediakan operasi eksplisit `updates`/patch berbasis `taskId` untuk status/content/order yang dimaksud; full replacement tetap tersedia hanya untuk inisialisasi atau deklarasi yang benar-benar lengkap. Tambahkan preflight canonical yang mengembalikan ringkasan ID/title/status sebelum mutasi. Pertahankan reject-all bila ada ID tak dikenal, duplikat, task terlewat yang diwajibkan, atau transisi ilegal.

**Acceptance criteria:**
- Mengubah satu status tidak memerlukan penulisan ulang semua task.
- Patch dengan taskId stale/unknown, duplicate, session salah, atau transisi ilegal ditolak atomik tanpa perubahan.
- Full declaration kehilangan task lama ditolak dengan daftar ID/title/status yang harus dipertahankan.
- Idless repair hanya terjadi bila aturan exact-match saat ini terpenuhi, tak ambigu, dan ada test duplicate title/size/order/status.
- Retry setelah rejection tidak mengubah state dan memberi instruksi koreksi yang bisa dilakukan dalam satu panggilan.

**Dependensi:** audit semua client todo: harness planner, CLI, Desktop, API/MCP, sub-agent.

## P1: Preflight deklarasi canonical di orchestration

**Masalah bukti:** kegagalan sesi terjadi sebelum mutasi, sementara source repo sudah memiliki canonical assignment dan panduan onboarding; masih ada jalur deklarasi yang tidak lengkap.

**Perubahan:** sebelum `todo_write`, orchestration memvalidasi payload terhadap `todo_read`/assignment yang dimiliki session. Jika daftar tidak mencakup task existing, auto-repair hanya pada aturan deterministik yang disetujui; selain itu tunjukkan mismatch lokal ke model dan cegah pengiriman tool call. Jangan infer ID dari posisi saja.

**Acceptance criteria:**
- Golden test mereproduksi kasus percakapan: task existing + task baru, lalu deklarasi idless yang exact, partial, reordered, duplicate title, status changed.
- Kasus valid berjalan tanpa penolakan; kasus ambigu dihentikan dengan instruksi spesifik sebelum write.
- Tidak ada identity cross-session atau inferensi berdasarkan urutan ketika metadata canonical hilang.
- Log diagnostik mencatat reason code, jumlah item, dan session correlation ID, tanpa konten sensitif.

**Dependensi:** P1 delta todo; integrasi adapter/session owner.

## P1: Pesan error dan retry policy satu sumber

**Masalah bukti:** `friendlyToolError` memetakan teks ke pesan singkat; sebagian detail hanya tersedia di verbose dan pola yang sama dapat punya semantik berbeda.

**Perubahan:** klasifikasikan berdasarkan `errorCode`/`outcome`, bukan regex atas teks mentah. Pesan ringkas memuat penyebab, konteks penting, serta next action. Retry otomatis hanya untuk kegagalan transient yang idempotent dan memiliki bukti tidak ada side effect.

**Acceptance criteria:**
- Setiap error code memiliki ringkasan Indonesia/Inggris dan recovery action.
- Error unknown menyimpan detail teknis di expandable/verbose, bukan menghilangkannya.
- Tidak ada retry otomatis untuk mutasi yang outcome-nya unknown, command nonzero arbitrary, permission denied, path invalid, atau argumen invalid.
- Test renderer memverifikasi pesan CLI/Desktop konsisten dan tidak membocorkan output sensitif.

**Dependensi:** P0 envelope.

## P2: Diagnosis command yang gagal secara empiris

**Perubahan:** tambah mode diagnosa yang aman untuk failure command: simpan command ter-redaksi, cwd, executable ter-resolve, exit code, elapsed, stdout/stderr terpisah dan batas output; tawarkan pemeriksaan read-only terhadap state sesudah timeout sebelum rerun.

**Acceptance criteria:**
- Simulasi command tidak ada, command exit 1/2, shell quoting bermasalah, timeout dengan partial output, abort, cwd hilang, dan executable PATH berbeda.
- Timeout command mutasi melaporkan outcome UNKNOWN dan langkah inspeksi; tidak menjalankan ulang otomatis.
- Hasil no-match pada grep tidak disamakan dengan command salah.
- Tidak ada logging environment secrets atau seluruh command jika mengandung data sensitif.

**Dependensi:** P0 result envelope; persetujuan kebijakan logging.

## P2: Observability aman dan dashboard regresi

**Perubahan:** kumpulkan event reason-code anonim/opt-in: tool name, kategori outcome, kode OS, jumlah retry, berhasil pada percobaan berikutnya atau tidak. Tidak menyimpan isi command, path absolut, stdout, prompt, atau secret.

**Acceptance criteria:**
- Sampel agregat membedakan todo identity rejection, path/cwd mismatch, executable missing, nonzero, timeout, empty result.
- Redaksi diverifikasi dengan secret canary tests.
- Metrik punya denominator (jumlah tool calls) supaya “sering” dapat diukur.
- Telemetry nonaktif bila konfigurasi/consent tak mengizinkan.

**Dependensi:** kebijakan privasi dan telemetry produk.

## Status pelaksanaan

- **Selesai:** regression test bash/git exit marker, git commit kosong, todo canonical/delta, glob no-match vs CWD invalid, serta read helper ENOENT vs EACCES. Batch terarah yang telah dijalankan lulus: 54 + 36 + 69 test (grup test sebagian tumpang tindih).
- **Selesai:** adapter presentasi sudah mengubah marker `exit N` menjadi `tool.failed`; mempertahankan kontrak runner mencegah gangguan job lifecycle.
- **Selesai:** `glob` menolak CWD invalid dengan path yang resolved; no-match tetap bukan error. `context.ts` membedakan ENOENT/ENOTDIR, EACCES/EPERM, dan errno lain untuk read helpers.
- **Belum:** result envelope universal dan standardisasi semua tool lintas kernel/CLI/Desktop/MCP. UI adapter sudah mengubah marker `exit N` menjadi `tool.failed`; gap ada pada outcome mesin bertipe.
- **Belum:** preflight canonical di semua client orchestration dan observability frequency.
- **Terverifikasi:** `bun node_modules/typescript/bin/tsc --noEmit --pretty false` lulus tanpa diagnostik; lint Biome pada file yang diubah lulus.
- **Belum terverifikasi:** full suite; satu pemanggilan global timeout 120 detik. Test berjalan per kelompok lulus, tetapi belum mencakup semua file.

## Urutan pelaksanaan berikutnya

1. Pecah dan jalankan seluruh test suite berdasarkan grup yang tersisa; catat file, pass/fail, dan timeout per batch.
2. Desain envelope hasil universal di kernel sebelum migrasi per tool; pertahankan compatibility layer untuk runner bash/job dan operasi domain git.
3. Lengkapi matriks diagnostik executable hilang, path luar workspace, permission, dan platform selain Windows.
4. Tambahkan preflight canonical todo di seluruh client setelah memetakan metadata session/assignment.
5. Jalankan test matrix Windows/POSIX/CLI/Desktop/MCP dan uji hasil kosong vs error serta path/cwd.
6. Evaluasi telemetry opt-in setelah kebijakan privasi disetujui.

## Gerbang rilis

- Typecheck, lint, test suite penuh, dan test lintas platform yang relevan lulus.
- Semua kegagalan menghasilkan outcome terstruktur; test membuktikan distinction success/failure/empty/cancelled/timeout_unknown.
- Test todo membuktikan reject atomik, update delta, full declaration, duplicate/stale IDs, session isolation, dan recovery.
- Tidak ada retry side-effecting dengan outcome UNKNOWN.
- Pesan error bisa ditindaklanjuti, konsisten lintas CLI/Desktop, serta tidak membocorkan secrets.
- Perubahan source ditinjau per fase, mempertahankan perubahan lokal lain, dan update audit hanya menyatakan hasil yang benar-benar dijalankan.