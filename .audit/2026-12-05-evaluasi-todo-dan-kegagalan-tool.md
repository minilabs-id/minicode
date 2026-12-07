# Evaluasi Kegagalan `todo_write` dan Tool/Command

Tanggal: 2026-12-05
Status: audit source + jejak percakapan; bukan perbaikan implementasi.

## Ringkasan eksekutif

Keluhan “sering gagal” tidak punya satu akar tunggal. Bukti menunjukkan tiga lapisan yang saling memperkuat:

1. **`todo_write`: protokol canonical ketat dan deklarasi assistant tidak lengkap.** Tool menolak daftar penuh bila task canonical lama tidak diidentifikasi. Payload awal di sesi ini menghilangkan ID task lama, dan error tool secara tepat menyebut `Nothing was written`. Setelah `todo_read` lalu deklarasi penuh dengan ID canonical dan task baru tanpa ID, daftar berubah dan mencapai `todos 28/28`.
2. **Hasil gagal tidak selalu dimodelkan sebagai gagal.** Tool tertentu menyelesaikan promise dengan string seperti `exit 1`, `cwd not found`, atau `file not found` alih-alih melempar error terstruktur (`isError`). Agent lalu harus menafsirkan teks dan dapat memperlakukan hasil sebagai sukses atau mengulang dengan strategi yang sama.
3. **Masalah path/command yang memang nyata.** `not found` dapat berarti file/path salah, cwd salah, executable tidak ada/PATH berbeda, atau hasil kosong yang normal. Tanpa metadata cwd, path resolved, command, exit code, dan stderr yang konsisten, diagnosisnya mahal.

Tidak ada bukti cukup untuk menyimpulkan semua kegagalan berasal dari bug resolver atau dari user environment. Penyebab internal persis dari penolakan deklarasi todo di lapisan todo eksternal/canonical harness juga belum diverifikasi dari implementasi runtime harness.

## 1. Bukti `todo_write`

### Kejadian teramati pada sesi ini

- Percobaan pertama mengirim deklarasi penuh tanpa membawa task canonical lama beserta `taskId`.
- Tool menolak dengan: `this full declaration must identify them`; daftar memberi instruksi untuk `todo_read`, lalu kirim ID lama persis dan hanya item baru yang tanpa ID.
- Respons memastikan: `Nothing was written: the todo list and canonical tasks are unchanged.`
- Setelah `todo_read` dan payload yang menyertakan semua ID canonical lama, `todo_write` berhasil menambah task baru (`todos 23/28`); pembaruan status berikutnya berhasil hingga `todos 32/32`. Pada tindak lanjut ini empat task implementasi ditambahkan dengan mempertahankan ID lama, sehingga sesi menunjukkan `todos 36`.

### Bukti source dan test repo

- `.audit/TERMINAL_CONTRACT_ARCHIVE.md` sekitar baris 628–631 mendokumentasikan onboarding `todo_write`: panggil `todo_read`, echo `taskId`, deklarasi tanpa ID ditolak.
- `src/tools/todo.ts` memiliki jalur `TASK_IDENTITY_REQUIRED` dan `repairIdlessFullDeclaration`; repair hanya aman bila jumlah dan isi item cocok tepat dengan task canonical yang ada. Ini sengaja fail-closed untuk mencegah salah kait ID/status.
- `test/audit-fix-todo-onboarding.test.ts`, `test/audit-fix-todo-repair.test.ts`, `test/audit-fix-todo-recovery.test.ts` menguji panduan/protokol dan pemulihan.
- `src/task/assignment.ts` serta `src/presentation/adapter.ts` membawa identitas canonical sebagai metadata deklarasi/assignment. Implementasi validasi penuh tersebar antara tool, store, adapter, dan orchestrator, sehingga perubahan protokol harus diuji lintas lapisan.

### Kesimpulan terkonfirmasi

Untuk kegagalan yang terlihat pada sesi ini, sebab langsung adalah payload penuh tidak mencantumkan ID task canonical yang sudah ada. Itu adalah kesalahan penyusunan payload, bukan kehilangan data. Ada juga mismatch antarmuka: error meminta caller memanggil `todo_read`, tetapi write berikutnya adalah deklarasi penuh yang harus mempertahankan setiap task dan statusnya, bukan sekadar perubahan delta.

### Belum terkonfirmasi

- Apakah ada bug pada canonical-task declaration metadata di setiap jalur UI/agent/harness yang menyebabkan daftar kadang tidak lengkap.
- Apakah resolusi idless-exact-match gagal di kondisi duplicate title, perubahan konten/status, atau ketidakcocokan ukuran, selain yang sudah diuji unit.
- Apakah ada race antara `todo_read` dengan `todo_write` pada sesi multi-agent.

## 2. Bukti command/tool gagal

### Exit code `bash`

- `src/tools/bash.ts` sekitar baris 595–630: timeout ditolak sebagai error dengan outcome UNKNOWN dan instruksi jangan mengulang perintah yang punya side effect sebelum memeriksa state. Namun jalur nonzero biasa menjalankan `resolveOut("exit ${code}\n${text}")`, bukan reject.
- `src/presentation/adapter.ts` mendeteksi marker `exit N` dan menerbitkan `tool.failed`; regression tests menguji bridge status `failed`. Jadi status UI/transkrip bukan gap yang terbukti.
- Gap tersisa: runner tidak mengisi `ToolResult.isError`/outcome bertipe. Mengubah resolve menjadi reject merusak lifecycle background job dan consumer domain, jadi perlu migrasi result envelope bertahap.
- Kesimpulan sebelumnya tentang UI yang bisa menampilkan command gagal sebagai sukses terlalu luas dan dikoreksi di sini.

### Tool pencarian/path

- `src/tools/glob.ts` kini melempar error saat CWD tidak ada/bukan direktori, dengan input dan resolved path; hasil pencarian kosong tetap pesan normal. Test membedakan kedua kasus.
- `src/tools/context.ts` sebelumnya menelan semua error `stat`/`safeReadFile` sebagai `file not found`. Sekarang hanya ENOENT/ENOTDIR disebut hilang; EACCES/EPERM disebut permission denied, dan errno lain mempertahankan kode serta sebab. Test baru mengunci perilaku ini.
- `src/tools/git.ts` sekitar baris 124–131 selalu menandai nonzero sebagai teks `exit N`; komentar menyebutnya sinyal kegagalan untuk model/jurnal. Karena ia resolve string, klaim `isError` perlu dipastikan pada consumer, bukan diasumsikan.
- `test/errors-usage.test.ts` menguji kategori string ENOENT/file not found, tetapi klasifikasi display bukan bukti hasil tool ditandai `isError` sejak kontrak tool.

### Bukti historis dalam `.audit`

- `.audit/2026-11-26-audit-stabilitas-performa-hang.md` pernah mencatat spawn `ENOENT` pada LSP/grep, cwd/path, dan banyak crash/hang. Itu temuan historis, bukan status terkini.
- `.audit/2026-12-05-audit-minicode-putaran-2.md` memuat isu nonzero/timeout dan pemulihan; sebagian punya test/perbaikan terkini. Status tiap isu tidak boleh disimpulkan dari laporan lama saja.
- `.audit/TERMINAL_CONTRACT_ARCHIVE.md` menyimpan perbaikan interaksi shell quoting dan todo onboarding; arsip menyebutnya historis. Gunakan source/test terkini untuk menyatakan status.

### Makna “not found” yang harus dibedakan

1. Nama tool tidak terdaftar/tersembunyi oleh WorkMode.
2. File path tidak ada, atau `oldString` tidak cocok pada file yang ada.
3. CWD tidak ada/tidak dapat diakses.
4. Executable tidak ada di PATH atau spawn menolak ENOENT.
5. Pencarian berjalan benar tetapi hasilnya kosong.
6. Tool/tool-result sudah terpotong atau tidak tersedia karena timeout/abort.

Mencampur semuanya ke satu pesan “not found” dapat mendorong retry buta.

## 2.1 Hasil tindak lanjut 2026-12-05

- Perbaikan `context.ts`: error filesystem saat membuka, men-stat, dan membaca file kini dibedakan. `ENOENT`/`ENOTDIR` → file tidak ditemukan; `EACCES`/`EPERM` → permission denied; errno lain mempertahankan kode dan pesan sebab. Regression test baru `test/read-path-error-diagnostics.test.ts` lulus 2/2; gabungan dengan wire-contract/tool-error lulus 26/26.
- Verifikasi lain dengan ringkasan final: permission matrix/adversarial 35/35; runtime contract/admission 80/80; canonical todo 120/120; presentation 142/142; daemon runtime/supervision 128/128; typecheck lokal dan Biome lulus.
- Full suite `bun test --timeout 120000`: lulus dengan exit 0 pada 2026-12-05. Coverage gate `bun run gate:coverage`: lulus, functions 91.03% (minimum 87%), lines 91.22% (minimum 86%), lantai modul kritis 19/19.
- Selama audit awal, lima file test berawalan `audit-fix-*` mengalami perubahan komentar, nama test, atau format tanpa perubahan assertion. Karena termasuk permukaan evaluator, kelima file dikembalikan ke `HEAD` sebelum final verification. Tidak ada assertion evaluator yang dipertahankan sebagai perubahan produk.

## 3. Diagnosis akar masalah

### A. Terbukti

- **Stateful todo memakai full declaration**, sedangkan operasi yang biasanya dimaksud pengguna adalah perubahan kecil. Mengirim ulang seluruh daftar rawan menghilangkan ID/urutan/status.
- **Protokol todo tersebar lintas prompt/tool/harness metadata.** Repo memperbaiki deskripsi dan menyediakan canonical assignment, tetapi payload masih bisa ditolak bila daftar tidak cocok. Ketergantungan pada ketelitian caller tetap tinggi.
- **Kontrak hasil proses belum universal.** UI adapter mengklasifikasikan `exit N` menjadi `tool.failed`, tetapi kernel `ToolResult.isError` masih false/absen karena runner mengembalikan teks. Migrasi perlu menjaga lifecycle background dan domain.
- **Path baca kini lebih dapat ditindaklanjuti:** CWD glob invalid mencantumkan resolved path; read helper membedakan hilang, permission, dan error OS lain.

### B. Hipotesis yang belum dibuktikan

- Sebagian “file not found” dapat berasal dari resolusi relatif berbeda antara user mental model, workspace, dan CWD proses.
- Sebagian `exit 1` mungkin merupakan hasil normal pada tool CLI tertentu (misalnya pencarian tanpa match), bukan kegagalan operasi. Perlu tool-specific semantics, tidak boleh menyamakan semua exit nonzero.
- Task canonical metadata bisa hilang atau basi pada jalur tertentu; butuh log input/metadata dari sesi yang gagal untuk mengonfirmasi.

## 4. Dampak

- Pemborosan turn/tool calls dan pengulangan yang tidak mengubah input.
- Pengguna tidak tahu apakah mutasi sebagian terjadi; bahaya khusus command yang sempat berjalan sebelum timeout.
- Agent bisa menganggap operasi gagal sebagai sukses, atau menganggap output kosong sebagai kerusakan.
- Perbaikan yang terlalu agresif, seperti auto-mengisi task ID berdasarkan urutan/judul, berisiko mengubah status task yang salah.

## 5. Hasil implementasi 2026-12-05

Perubahan source yang dilakukan pada sesi tindak lanjut:

- `src/tools/glob.ts`: CWD yang tidak ada atau bukan direktori kini melempar error, dengan nilai input dan path resolved. No-match tetap hasil normal dan dibedakan oleh regression test.
- `src/tools/bash.ts` dan `src/tools/git.ts`: runner tetap mempertahankan hasil `exit N` sebagai string. Ini disengaja setelah penelusuran menemukan lifecycle job/controller serta `presentation/adapter.ts` memakai marker tersebut. Adapter sudah mengubah marker `exit N` menjadi `tool.failed`, dan regression test langsung mengunci perilaku itu. Reject di runner awalnya dicoba tetapi dibatalkan karena merusak kontrak job dan pemanggil domain `git_commit`.
- `git_commit` mempertahankan pemetaan khusus “nothing to commit”; test repo baru dan commit kosong lulus.
- `todo_write` tidak diubah karena `updates` delta, exact-match repair, dan reject atomik sudah tersedia; test canonical todo lulus. Kesalahan payload pada sesi ini berasal dari deklarasi penuh yang kehilangan ID lama.

Verifikasi: 72 test terarah lulus, 0 gagal; Biome lint pada file yang diubah lulus. Typecheck menghasilkan exit 1 tanpa diagnostik yang terlihat. Full suite melewati timeout 120 detik dengan keluaran terpotong, sehingga status keseluruhan tidak diketahui. `bun run check` bukan script yang tersedia; script repo bernama `typecheck`.

## 6. Rekomendasi lanjutan yang belum diimplementasikan

Lihat plan detail di `.audit/2026-12-05-plan-perbaikan-todo-dan-kegagalan-tool.md`. Refactor envelope hasil universal, preflight todo di setiap orchestration client, error path yang diseragamkan pada semua tool, dan telemetry memerlukan cakupan kernel/CLI/Desktop/MCP serta pengujian lintas platform. Itu bukan perubahan aman untuk diselesaikan hanya dengan mengubah beberapa string, jadi belum diklaim selesai.
