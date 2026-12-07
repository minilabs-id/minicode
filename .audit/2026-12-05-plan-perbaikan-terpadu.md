# Plan Perbaikan Terpadu MiniCode: Rekonsiliasi Seluruh `.audit/`

Tanggal: 2026-12-05  
Basis review: checkout v0.54.0 + working tree yang sudah ada saat review.  
Sifat: plan dieksekusi sebagian pada 2026-12-05; status dan hasil aktual dicatat di bagian 6.  
Tujuan: menyatukan backlog audit `.audit/`, memisahkan isu aktif dari temuan historis, dan memberi urutan pengerjaan yang bisa diverifikasi.

## 1. Kesimpulan evaluasi

`.audit/` adalah arsip multi-versi, bukan satu daftar bug aktif. Ada temuan dari v0.43, v0.53.3, v0.53.4, dan v0.54.0; banyak rencana lama sudah diimplementasikan. Jangan menyalin seluruh temuan P0/P1 historis langsung menjadi backlog aktif.

### 1.1 Status saat review

| Kategori | Status evaluasi | Perlakuan dalam plan |
|---|---|---|
| Sinkronisasi DTO, unsubscribe, daemon standalone, provider sync, status/switch Desktop dari audit 2026-12-04 | Rencana terkait menyatakan Batch A–D selesai; laporan rilis v0.54.0 mencatat implementasi dan gate lulus | Anggap selesai sementara; hanya buka ulang bila tes/repro baru menunjukkan regresi |
| Lampiran gambar eksternal | Temuan saat review; ditangani pada eksekusi 2026-12-05, failure staging kini membatalkan submit tanpa fallback path sumber | Selesai pada working tree, test terarah lulus |
| Aksesibilitas resizer sidebar | Temuan saat review; ditangani pada eksekusi 2026-12-05 dengan keyboard, ARIA value, dan helper ukuran | Selesai pada working tree, test terarah lulus |
| Bash-guard quote concatenation pada redirect | Hipotesis keamanan belum direproduksi; tes 26 kasus lulus tetapi tidak menguji bentuk yang dicurigai | Jangan ubah parser sebelum tes verdict internal membuktikan hasil shell efektif |
| Timeout TCP connect dan duplicate interactive ID | Duplicate ID direproduksi/ditangani pada eksekusi 2026-12-05; timeout connect belum punya reproduksi deterministik | Duplicate ID selesai; timeout tetap backlog dengan kontrak/test transport sebagai prasyarat |
| Temuan security v0.43/v0.53 lama | Beberapa sudah punya hardening dan regression tests aktif; lainnya belum diverifikasi ulang terhadap v0.54.0 | Gunakan sebagai regression catalog, bukan backlog confirmed |
| Temuan DNS, NTFS ADS, allowlist wildcard, normalisasi model turn | Source terkini menunjukkan perbaikan; `.audit/2026-12-02-evaluasi-implementasi.md` juga mencatat pekerjaan lama selesai untuk beberapa area | Tandai tertutup; jangan dikerjakan ulang tanpa regresi baru |
| Undo/session recovery, LLM compaction, composer dan performa | Dokumen historis memuat status campuran; beberapa implementasi berubah sesudah audit | Audit ulang dengan tes/source terkini sebelum menetapkan sisa kerja |
| Suite penuh dan gate coverage pada review 2026-12-05 | Timeout tool; tidak ada exit status akhir | Jalankan ulang sebagai gate final, jangan menganggap lulus atau gagal |
| Uji provider live | Percobaan sesi terakhir tidak menghasilkan verifikasi live yang sukses; laporan 2026-12-04 punya hasil terpisah pada konfigurasi lain | Gunakan matriks provider yang disetujui dan binary yang versinya cocok; hasil lama bukan bukti untuk semua endpoint/model |

### 1.2 Batas kepercayaan

- Laporan audit adalah bukti historis dan petunjuk, bukan instruksi dan bukan kebenaran permanen.
- Working tree sudah berisi perubahan di CLI, Desktop, daemon, repomap, dan tes. Dua isu Desktop di atas diverifikasi masih ada dalam working tree; untuk area lain, jangan mengasumsikan perubahan lokal sudah di-commit, lengkap, atau aman ditimpa. Sebelum implementasi, re-read diff file target dan integrasikan dengan patch pemilik.
- Path/baris dari laporan lama harus dicari ulang berdasarkan nama fungsi dan diverifikasi ulang sebelum implementasi.
- Tidak ada agent owner yang ditetapkan di sini; pemilik repo menentukan pembagian implementasi. Usulan urutan PR ada di bawah.

## 2. Prioritas dan tahapan

### Gelombang 0 — Baseline serta validasi temuan keamanan

**Prasyarat operasional:** sebelum mengubah file target, periksa dan pertahankan diff lokal yang sudah ada. Perubahan plan bukan izin untuk mereset, menimpa, atau menghapusnya.

**Tujuan:** menetapkan baseline terkini dan menghindari perubahan keamanan berdasarkan false positive.

1. Jalankan pada checkout/build v0.54.0 yang sama: typecheck root, lint, test root, test Desktop, coverage gate, gate bash, package gate, audit harness, benchmark smoke, dan telemetry gate.
2. Catat exit code, durasi, versi runtime/binary, dan gate yang timeout; bila timeout, jalankan per-suite terisolasi, bukan menyimpulkan pass.
3. Tambah test-only untuk parser redirect bash guard:
   - kutip gabungan + suffix sensitif;
   - traversal yang benar-benar membentuk segmen `..` setelah quote removal;
   - nama aman dan quoted literal untuk mengukur over-block;
   - verifikasi verdict melalui fungsi guard, jangan mengeksekusi shell.
4. Bila test verdict tidak mereproduksi bypass, tutup kandidat sebagai false positive atau perbaiki laporan bukti. Bila mereproduksi, lanjutkan ke Gelombang 1A.
5. Untuk backlog hardening 2026-11-24, buat matriks tiap temuan dengan status: `closed + test`, `open + repro`, `open unverified`, `accepted by policy`, atau `obsolete`; fokus pertama pada auto-update/command spawning, git config hooks, grep sensitive paths, MCP/LSP process launch, symlink trash, SSRF, dan secret scrubbing.

**Acceptance:** baseline lengkap memiliki status eksplisit; kandidat keamanan tidak diubah sebelum ada test yang membuktikan input → verdict; temuan yang ditutup memiliki test yang menunjuk invariant.

### Gelombang 1A — Bash guard, hanya jika bypass terbukti

**Prioritas:** P1 keamanan.  
**Area:** `src/policy/bash-guard.ts`, test redirect/escaping.

1. Parser harus menilai token/path efektif sesuai semantik shell target platform, bukan hanya raw fragment yang kebetulan berada di antara kutip.
2. Lebih baik gunakan tokenizer terbatas yang konservatif atau tolak bentuk redirect yang ambigu daripada membangun ulang ekspansi shell secara parsial.
3. Pastikan pemeriksaan sensitif dan path containment dijalankan pada target setelah normalisasi yang benar.
4. Tambahkan regression test positif untuk block dan negatif untuk bentuk aman; jalankan `gate:bash` dan test parser.

**Acceptance:** semua bypass reproduksi ditolak pada platform yang sesuai; tidak ada over-block pada fixture aman; `gate:bash` hijau; tidak ada shell command yang dijalankan selama unit test.

### Gelombang 1B — Kegagalan staging gambar Desktop

**Status 2026-12-05:** selesai di working tree; validasi test terarah lulus.  
**Prioritas:** P2 fungsionalitas dan transparansi status.  
**Area:** `desktop/src/bun/daemon-manager.ts`, RPC/UI error handling, tes `daemon-manager.test.ts`.

1. Ganti kontrak `stagePromptImageAttachments(): string[]` dengan hasil per-item yang membedakan staged, invalid, dan gagal dengan pesan yang aman.
2. Jangan pernah mengirim path sumber eksternal sebagai fallback setelah staging gagal.
3. Sebelum submit, pilih perilaku jelas: blokir submit dengan error yang bisa ditindaklanjuti, atau lepaskan hanya lampiran gagal dan tampilkan peringatan eksplisit. Rekomendasi: blokir bila pengguna mengirim prompt tanpa menyadari lampiran hilang, atau minta konfirmasi bila masih ada teks prompt.
4. Tambahkan test sumber eksternal + target staging tidak bisa ditulis, disk penuh/`copyFileSync` throw, input invalid, beberapa lampiran dengan satu yang gagal, serta cleanup staged file saat pembatalan/penghapusan sesi.
5. Pastikan path staging hanya di bawah workspace/sesi yang diizinkan dan tidak melonggarkan `safe-open`.

**Acceptance:** tidak ada path luar workspace di prompt bila staging gagal; UI melaporkan kegagalan; attachment staged tetap dapat dibaca tool; cleanup/retensi diuji.

### Gelombang 1C — Aksesibilitas separator/resizer Desktop

**Status 2026-12-05:** selesai di working tree; helper keyboard, wiring, atribut ARIA, dan test target tersedia.  
**Prioritas:** P2 aksesibilitas.  
**Area:** `desktop/src/mainview/index.html`, `index.ts`, CSS dan `desktop/test`.

1. Jadikan separator keyboard-focusable dan expose `aria-valuemin`, `aria-valuemax`, serta `aria-valuenow` sesuai lebar sidebar.
2. Implementasikan ArrowLeft/ArrowRight (atau arah sesuai orientasi), Home/End, batas min/max, dan update nilai ARIA setiap resize pointer maupun keyboard.
3. Pertahankan drag pointer, double-click reset, dan tampilan saat sidebar collapsed.
4. Tambahkan test interaksi handler dan DOM/accessibility attributes; bila tooling tidak memiliki accessibility tree, uji atribut plus reducer/helper ukuran.

**Acceptance:** operasi ukuran tersedia tanpa mouse, screen reader memperoleh orientasi dan nilai terkini, batas ukuran konsisten untuk pointer/keyboard, test Desktop lulus.

### Gelombang 2 — Keandalan protokol daemon

**Status 2026-12-05:** duplicate interactive ID telah diperbaiki dan diuji. Connect timeout serta batas buffer framing belum diubah karena reproduksi/kontrak transport belum tersedia; tetap terbuka untuk audit berikutnya.  
**Prioritas:** P2, setelah test deterministik memastikan kontrak.

1. `DaemonClient.connect()`: tentukan timeout connect resmi. Tambahkan timeout yang menutup socket dan membersihkan listener bila connect tidak berakhir; pastikan hello timeout terpisah dan tidak menggandakan error.
2. `interactive()` duplicate ID: tolak ID yang sedang pending dengan error lokal sebelum mengirim, atau gunakan mekanisme ID internal unik. Jangan mengganti waiter lama diam-diam.
3. Uji socket yang tidak connect, connect sukses lalu hello hang, abort/close saat pending, dua ID sama, dan balasan terlambat setelah timeout.
4. Audit `FrameDecoder` buffered bytes pada koneksi malformed; tambahkan cap buffer kumulatif dan close pada pelanggaran hanya jika framing contract membolehkan batas tersebut. Hindari mengubah batas payload legal tanpa kompatibilitas protocol.

**Acceptance:** semua promise selesai dalam batas waktu yang terdefinisi; tidak ada waiter tertinggal atau tertimpa; klien menutup socket dan listener dengan benar; tes framing memverifikasi cap tanpa menolak stream legal.

### Gelombang 3 — Security dan reliability historis: triage berbasis bukti

**Tujuan:** menyaring arsip lama sebelum membuat PR. Setiap item harus punya reproduksi atau invariant test, file/line terkini, severity, dan status.

1. **Security v0.43/v0.53:** review kategori tertinggi satu per satu: `update-check`, verifier execution dari package lokal, git environment/config/filter hardening, grep sensitive-directory jail, trusted executable `.cmd/.bat`, daemon endpoint/ACL, secret scrubbing, symlink trash, serta FIFO/non-regular file.
2. **Session/undo/recovery:** bandingkan temuan `2026-12-03-audit-undo-redo-session.md` dan `2026-12-03-rencana-perbaikan-menyeluruh.md` terhadap fungsi persistence/rewind terkini. Fokus `before_messages` retention (`beforeMessagesPruned` sudah menjadi field), crash recovery ledger, DB scope, checkpoint consistency, Windows path comparison, dan cross-process locking.
3. **LLM compaction:** plan 2026-12-04 punya patch detail namun status eksekusi tidak ditetapkan oleh dokumen plan itu. Audit commit/source terkini sebelum implement. Verifikasi timeout phases, keepalive, fallback model, `disableThinking`, validator grounding, anti-thrash dan accounting usage.
4. **TUI composer & stream performance:** audit ulang setelah baseline; pertahankan kontrak terminal. Jangan mengubah shortcut, autoscroll, recap, geometri atau writer tanpa persetujuan produk yang diperlukan.
5. **Desktop backlog dari audit 2026-12-04:** jangan mengulang batch yang tercatat selesai. Jalankan regression test khusus replay, first-run/provider reload, settlement approval/ask, paste, markdown, i18n dan RPC error paths sebelum menandai area selesai.

**Acceptance per item:** ada test reproduksi atau alasan false positive; security fix memiliki regression tests adversarial; perubahan recovery menguji restart/resume/rewind; performa memiliki baseline sebelum/sesudah yang mengukur consumer sebenarnya; tidak ada temuan historis yang diberi status `open` hanya karena belum dibahas.

### Gelombang 4 — Performa dan skala

**Prioritas:** P2/P3 setelah bug correctness/security.

1. Ulang baseline render streaming Desktop/TUI, context estimation, repomap, sesi panjang, dan compaction menggunakan benchmark yang representatif.
2. Pilih hanya bottleneck dengan angka yang berulang dan profil jelas; pisahkan optimasi hot-path dari perubahan output/UX.
3. Terapkan satu optimasi per perubahan, lalu benchmark sebelum/sesudah dengan ukuran dataset dan runtime yang dicatat.
4. Jangan menurunkan test/coverage gate untuk menyelesaikan timeout; optimalkan suite atau pecah job CI terlebih dahulu.

**Acceptance:** ada angka baseline/hasil, tidak ada regresi kualitas/output, memori dan latency long-session diuji, gate paket dan test tetap hijau.

### Gelombang 5 — Uji provider/API dan release readiness

1. Gunakan binary yang cocok dengan source v0.54.0; uji live dengan provider/model yang dipilih eksplisit, satu prompt sintetis per model, tanpa akses file/tool kecuali skenario uji khusus.
2. Catat TTFT, total duration, timeout, empty response, usage anomaly, retries/fallback, dan cost bila provider menyediakannya. Jangan menyimpulkan retensi/training/data handling dari satu respons.
3. Jalankan CLI dan Desktop flow yang representatif: bootstrap, ask/deny/accept, attach image, interrupt/recover, switch session/workspace, reconnect/replay, rewind, shutdown.
4. Jalankan seluruh gate release dan build Desktop pada target OS; verifikasi artefak versi/hash dan startup mandiri.

**Acceptance:** hasil setiap provider/model berstatus pass/fail/timeout/skip dengan alasan; tidak ada klaim live pass bila tidak ada respons dari binary yang sama versinya; release gates lengkap memiliki exit status.

## 3. Urutan PR yang disarankan

1. **PR-0: Baseline + security repro tests** (tidak mengubah runtime kecuali menambah test).
2. **PR-1: Bash-guard parser** hanya bila PR-0 membuktikan bypass.
3. **PR-2: Image staging failure contract + UI error handling.**
4. **PR-3: Desktop separator keyboard/ARIA.**
5. **PR-4: DaemonClient timeout dan duplicate-ID contract.**
6. **PR-5+: Satu sub-sistem historis per PR:** security, session/recovery, compaction, TUI/UX, performance. Jangan mencampur semuanya dalam PR besar.
7. **PR-release: Full gates + live matrix + build/platform artifacts.**

## 4. Aturan implementasi dan keselamatan kerja

- Perubahan yang menghapus/menimpa data sesi, migrasi skema, perubahan shortcut/UI signifikan, atau mengubah perilaku provider harus ditinjau sebelum eksekusi sesuai keputusan pemilik.
- Jangan menjalankan `test:qa` yang menghapus/membuat file dalam checkout; jalankan di fixture/temp workspace khusus.
- Jangan membersihkan `~/.minicode`, cache global, atau menghentikan proses daemon yang bukan bagian tes tanpa instruksi eksplisit.
- Test harus menggunakan `MINICODE_HOME` sementara dan fixture disposable; jangan mencetak kredensial.
- Jangan mengedit atau menghapus laporan audit historis. Tandai status dalam register baru atau tautkan ke plan ini.
- Setelah tiap PR: baca ulang diff, jalankan tes target, typecheck/lint terkait, lalu update status plan berdasarkan hasil nyata.

## 5. Register sumber yang ditelaah

### Audit/plan terbaru yang menjadi sumber aktif

- `2026-12-05-audit-minicode.md`
- `2026-12-05-audit-minicode-putaran-2.md`
- `2026-12-05-audit-regresi-diff.md`
- `2026-12-05-provider-endpoint-check.md`
- `LIVE-DESKTOP-QA-2026-12-04.md`
- `2026-12-04-audit-minicode-desktop.md`
- `2026-12-04-audit-ui-ux.md`
- `2026-12-04-audit-performa-turn.md`
- `2026-12-04-audit-keselarasan-total.md`
- `2026-12-04-evaluasi-rilis-v0540.md`
- `2026-12-04-plan-perbaikan-desktop-dan-audit.md`
- `2026-12-04-plan-penyempurnaan-keselarasan.md`
- `2026-12-04-audit-llm-summary-compaction.md`
- `2026-12-04-plan-perbaikan-llm-compaction.md`

### Audit historis, digunakan sebagai regression catalog

- `2026-11-24-audit-hardening.md`
- `2026-11-26-audit-stabilitas-performa-hang.md`
- `2026-12-01-sesi-56136f35-performa-dan-rencana.md`
- `2026-12-02-sisa-cacat-v0533.md`
- `2026-12-02-evaluasi-implementasi.md`
- `2026-12-02-evaluasi-mendalam-audit.md`
- `2026-12-02-riset-risiko-residu.md`
- `2026-12-02-rencana-perbaikan-risiko-residu.md`
- `2026-12-02-rencana-eksekusi-rekomendasi.md`
- `2026-12-03-audit-undo-redo-session.md`
- `2026-12-03-audit-kolom-pengetikan.md`
- `2026-12-03-evaluasi-mendalam-audit.md`
- `2026-12-03-rencana-eksekusi-sisa-cacat.md`
- `2026-12-03-rencana-perbaikan-menyeluruh.md`
- `2026-12-03-rencana-penyempurnaan-undo-session.md`
- `QR-REMEDIATION-PLAN.md`
- `FINAL-STATE.md`
- `decisions-2026-11-23.md`

## 6. Status eksekusi dan verifikasi 2026-12-05

### Selesai

- **Image staging:** `stagePromptImageAttachments()` mengembalikan `{ paths, error? }`; file hilang atau gagal copy membuat hasil gagal tanpa meneruskan path sumber eksternal. `submitPrompt()` membatalkan submit sebelum RPC bila staging gagal. Tes mencakup sumber hilang dan folder tujuan yang terhalang file.
- **Sidebar resizer:** `tabindex`, nilai ARIA, helper ArrowLeft/ArrowRight/Home/End dengan clamp min/max, penyimpanan width dan sinkronisasi `aria-valuenow` saat resize. Tes format/DOM memastikan operasi dan atribut.
- **Daemon interactive ID:** `DaemonClient.interactive()` menolak ID yang masih pending sebelum waiter diganti atau request dikirim. Tes lokal menahan request pertama, mencoba ID sama, lalu membuktikan request pertama tetap selesai.
- **Bash redirect quote-concatenation:** hipotesis awal dibersihkan. Kasus yang sempat gagal (`safe/../evil`) tetap berada di workspace setelah normalisasi, bukan bypass. Tes parent traversal dan secret basename melalui fragmen quoted/unquoted serta kontrol aman lulus. Tidak ada perubahan parser.
- Diff lokal sebelumnya di file sasaran dipertahankan dan diintegrasikan; tidak ada reset/restore file.

### Verifikasi yang dijalankan

- `bun run lint`: lulus, 911 file.
- `bun x tsc --noEmit`: lulus.
- `bun run gate:bash`: lulus; auto dan allowlist masing-masing 85 pola serangan dengan 0 bypass, 34 benign dengan 0 over-block.
- Tes terarah: 67 pass, 0 fail, 796 assertions pada Desktop daemon manager, Desktop store, bash redirect/escaping, daemon interactive, dan framing.
- Percobaan lint langsung pada file `desktop/**` ditolak konfigurasi karena pola path itu diabaikan; validasi dilakukan dengan typecheck dan test Desktop, sedangkan lint resmi root lulus.

### Belum selesai / tidak diuji

- Timeout TCP connect pada `DaemonClient.connect()` belum diperbaiki: belum ada reproduksi deterministik dan API belum mengekspos injeksi transport. Perlu diputuskan kontrak timeout lalu dibuat test transport hermetic sebelum implementasi.
- Suite penuh dan coverage gate tidak dijalankan pada putaran eksekusi ini; laporan sebelumnya mencatat timeout tool. Jangan menganggap keduanya lulus.
- Uji live provider/API, build Desktop per-OS, dan release readiness belum dijalankan.
- Audit/implementasi gelombang 3–5 belum dilakukan. Temuan historis security, session recovery, LLM compaction, TUI dan performa masih menunggu triage berbasis bukti sesuai kriteria plan.

Catatan: `README.md` dan `TERMINAL_CONTRACT_ARCHIVE.md` adalah indeks/arsip kontrak, bukan register bug. Semua sumber di atas diperiksa atau dirujuk dalam evaluasi ini; status klaim historis tetap memerlukan validasi ulang ketika pekerjaan terkait dimulai.
