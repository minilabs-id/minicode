# Evaluasi Seluruh Temuan `.audit` — 2026-12-10

Status: evaluasi + implementasi batch 2026-12-10; **belum commit, belum gate**.
Cakupan: register aktif loop audit 2026-12-09 (putaran 1–8, 13 artefak) + status
artefak historis. Artefak sebelum 2026-12-09 diperlakukan sebagai arsip/rencana
dan tidak dihitung ulang; temuan lamanya sudah ditutup, digantikan, atau
tercakup register ini.

Metode: dedupe lintas artefak, verifikasi ulang baris kode untuk temuan
high/medium dan klaim yang saling bertentangan, lalu re-rating dampak.
Verdict: **CONFIRMED / NUANCED / SUSPECTED / REFUTED / FIXED / INFO**.
Verdict yang tidak ditandai "diverifikasi ulang 2026-12-10" mewarisi verifikasi
kode putaran 2 (`2026-12-09-audit-mendalam.md`); kode tidak berubah sejak itu.

---

## 1. Ringkasan keputusan

- **165 baris temuan**: 15 **FIXED** (WorkMode/PermissionMode) + 150 di
  register. Dari 150: 1 **REFUTED** (C2), 1 duplikat eksplisit (CTX-3), 4
  **INFO/by-design** → 144 temuan unik yang perlu dipertimbangkan.
- **Konvergensi putaran 8 valid**: 0 temuan high/medium baru. Tetapi
  konvergensi sapuan ≠ track selesai: **PERM-1** dan **CONV-1** masih terbuka
  dan butuh keputusan pemilik.
- **1 refutasi**: C2 "Always ditulis lokal tetapi tak dibaca" salah untuk jalur
  produksi. Sesi menormalkan `allowLocalConfig` ke `false`, sehingga
  `saveAlways` menulis ke allowlist **global** yang selalu dibaca. C2 hanya
  relevan untuk pemanggil langsung `createPermissionHandler` yang membiarkan
  opsi `undefined`.
- **7 koreksi turun**: CORE-1, CORE-6, TOOL-1, SESS-2, PROV-4, HOOK-1, MCP-2.
- **5 keputusan pemilik** (PERM-1, CONV-1, SEC-2, SEC-3, HOOK-1) + 1
  konfirmasi UI (UCLI-4).
- **15 butuh repro** sebelum diperbaiki; jangan diklaim bug pasti.
- **10 temuan berlabel P0** (keamanan/data-loss/hang/runaway), 12 gelombang
  pertama berbiaya rendah, sisanya P2/P3.

---

## 1a. Status implementasi — batch "PERBAIKI SEMUANYA" (2026-12-10)

Sudah diperbaiki di working tree (belum commit, belum gate):

- **Security/permission:** resume hanya memulihkan `auto`/`ask`/`readonly`/`plan`;
  `.minicode` state kritis (journal/DB/checkpoint/rewind/trash) ditolak di file
  tool, redirect, bash-guard, dan safe-open; approval default **Deny**; Enter
  Desktop menghormati tombol fokus; link eksternal Desktop hanya `https` dan
  host privat ditolak; CSP menutup `frame-src`/`form-action`/`worker-src`;
  `bootstrap`/`openWorkspace` Desktop hanya menerima cwd yang terdaftar dari
  picker native (renderer tak bisa menunjuk folder sembarang).
- **Data-loss/recovery:** undo/redo skip non-protektif = failure; rewind
  mempertahankan `pending.json` + salinan conflict; checkpoint prune di-await;
  autonomous `max_steps_exceeded` tidak dikreditkan; executor drain grace 30 dtk;
  stale turn marker berbasis PID; kompaksi tidak mereset budget denial gate;
  turn settle hanya setelah `turn.started` (W1); ack approval/ask gagal tidak
  lagi senyap (toast).
- **Correctness/provider:** `reasoningEfforts` + `enablePromptCaching`
  dipertahankan; provider tanpa model ditolak; wildcard kapasitas dipertahankan;
  timeout di-clamp; MCP list/error di-cap; glob memberi marker truncation; RAG
  `access_count` opt-in; bash job punya cleanup timer.
- **TUI/Desktop UX kecil:** histori prompt persisten lintas sesi; draft riwayat
  tidak hilang saat recall; input/fokus ask dipertahankan saat re-render; caret
  diam saat `MINICODE_MOTION=0`; pesan terminal terlalu kecil; focus-visible.
- **UI interaksi (disetujui owner 2026-12-10):** Ctrl+R inkremental dengan
  query internal + sinkron `histIdx`; Tab/Shift+Tab saat busy memberi alasan
  (Ctrl+R tetap hidup); picker/form menampilkan hint Esc kedua; footer memakai
  tangga full→compact→value sebelum membuang CWD; viewport dijangkarkan ulang
  saat tinggi composer berubah; modal standalone memulihkan alt-screen pada
  SIGTERM/SIGHUP.
- **UI geometri (disetujui owner 2026-12-10):** kolom chat tidak lagi jatuh
  dari 119 ke 60 kolom; tetap 120 di 120 kolom, menyempit bertahap ke 100 (50%)
  di 200 kolom, lalu melebar mengikuti 50%. Composer (103 kolom di 120), footer,
  caret, wrap, scroll, dan
  klik memakai geometri yang sama; popup tetap full-screen. Test frame 120/240,
  CUP, mouse, composer, dan scroll ikut diperbarui.
- **Batch lanjutan (recovery/loop/provider/security):** lock rewind punya
  heartbeat + token kepemilikan (tidak menghapus lock penerus); `git_commit`
  hanya memakai index kosong bila repo benar-benar belum punya HEAD; rollback
  `lsp_rename` melaporkan file yang gagal dipulihkan; LSP membuka ulang dokumen
  setelah crash/restart; antrean prompt TUI dibatasi 32/16; MCP reconnect
  menyimpan backoff antar siklus; rate limiter punya deadline total 120 dtk;
  idle-reap Desktop berhenti setelah 6 kegagalan; lease scheduler toleran 3
  kegagalan transien; bump incarnation atomik; env hook di-scrub; cache skill
  hanya global; warning RAG saat retrieval gagal.
- **Security lanjutan:** `saveProvider` lokal menyimpan key sebagai
  `local-keystore:<token>` acak (plaintext ditolak; config repo tidak bisa
  meminjam credential global lain); direktori lampiran sesi dihapus
  saat sesi dihapus + sweep orphan 24 jam/10 menit; update Desktop menerima
  pin `MINICODE_DESKTOP_UPDATE_SHA256` dan menolak release base non-https;
  bash otonom BUILD di Windows ditolak tanpa sandbox yang tersedia.
- **Korektness lanjutan:** `fixedTokens` kini benar-benar system+tools (bukan
  total konteks); retry provider punya batas keras 32 walau policy diinjeksi;
  retrieval memori tanpa `trackAccess` membuka DB read-only; grep JS menandai
  baris >100k/direktori tak terbaca alih-alih diam; steer Desktop membawa
  alasan penolakan ke UI.
- **Docs:** `TERMINAL_CONTRACT.md`, `cli.md`, `policy-sandbox.md`, `security.md`.

### 1b. Batch UI lanjutan (disetujui owner 2026-12-10)

- **UCLI-7:** idle guard tidak lagi membuang draft form yang sudah berubah;
  form pristine masih boleh ditutup, sedangkan approval tidak auto-deny dan
  tetap menampilkan peringatan sampai user memutuskan/Esc/abort.
- **UCLI-12:** `MINICODE_A11Y=1` mengumumkan konteks awal picker, form, model
  manager, dan provider manager sebagai teks polos ke stderr; approval memakai
  helper yang sama. Tetap opt-in.
- **UCLI-13:** `MINICODE_MOTION=0` memakai DECSCUSR `6 q` (bar diam), dan test
  baru mengunci perilaku ini.
- **UCLI-14:** jalur status yang tersisa memakai label/ikon/simbol redundan
  (mode footer, marker seleksi, tier risiko, label job latar); tidak ada status
  yang hanya dibedakan warna.
- **UDSK-5:** tombol kirim disabled saat kosong atau RPC berjalan, ikon
  hourglass + `aria-busy` saat pending, dan submit kosong memberi toast.
- **UDSK-6:** hiding bertahap tetap; bila semua item sudah disembunyikan tetapi
  ruang masih kurang, footer menambahkan elipsis eksplisit (bukan clipping
  senyap).
- **UDSK-7:** daftar lampiran dibatasi 78px dengan scroll internal agar dock
  tidak menghabiskan area baca transkrip.
- **UDSK-8:** breakpoint drawer dinaikkan ke 1000px; 781–999px tidak lagi
  mempertahankan sidebar docked 312px.
- **UDSK-9:** Tab dengan draft tidak memindahkan fokus diam-diam (toast hint);
  toggle WorkMode/PermissionMode memakai guard in-flight agar spam tidak
  mengirim RPC paralel dari state basi.
- **UDSK-10:** tab Sessions dan Status diaktifkan; handler Alt+N memakai daftar
  tab dinamis (Alt+1..6), bukan hard-code 1..3.
- **UDSK-11:** focus trap modal mencakup `<select>`.
- **UDSK-15:** paste besar memberi toast berisi ukuran dan token; isi asli tetap
  disimpan untuk ekspansi penuh saat submit.

Belum dikerjakan:

- **Desktop security/update:** SEC-2 lampiran, SEC-3 updater, DSK-2 rollback,
  DSK-3 kill Windows, DSK-5 navigation guard, DSK-7 notice.
- **Sisa korektness/performance:** W2/W4/W5, MEM-1/2/5-8, MCP-4/6, SESS-4/5/6/7,
  TOOL-5/6, SURF-1/2/3/4/5/6/8, TASK-*, LOOP-2/4/5/7/10, PERF-*, CORE-1/3/5/7,
  CTX-*, RACE-2/4/5, HOOK-4/8.
- **Owner decisions:** PERM-1/CONV-1/SEC-2/SEC-3/HOOK-1 sudah diimplementasikan
  sesuai rekomendasi; keputusan produk final tetap menunggu ratifikasi owner.
- **Suspected findings** tetap belum direproduksi.

Verifikasi: `bun x tsc --noEmit` bersih (root + `desktop/`); **129 test terarah
lulus** pada batch final (provider lokal/sync, memory, grep, autonomy, retry,
LSP, rewind, git, TUI queue, ratelimit, attachment, update trust, Desktop
daemon-manager) + 56 test verifikasi lanjutan setelah perbaikan `local-keystore`
+ 115 test UI geometri (chat-column, tui-app, scroll-width) setelah interpolasi
120×20 + 197 test interaksi UI (tui-app, footer, form, tui-classic, tui-signal)
setelah batch Ctrl+R/busy/Esc/footer/viewport/sinyal + **238 test UI lanjutan**
(ui-idle-a11y, screen, form, approval-tui, tui-classic, footer-render, tui-app)
+ **42 test Desktop** (`desktop-store`, termasuk assertion source/CSS baru) +
**27 test model-manager** + **17 test i18n**. Batch sebelumnya: 122 + 109 test.
Batch Desktop non-UI (DSK-2/3/5): `tsc` Desktop bersih; **54 test**
`daemon-manager` + `desktop-store` (termasuk pemulihan sesi setelah update
gagal, graceful/force kill, filter command line, dan assertion `navigationRules`)
lulus; **4 test** `update-trust` juga lulus.
Tidak ada `gate:fast`, tidak ada commit.

---

## 2. Status artefak

| Artefak | Isi | Status evaluasi |
|---|---|---|
| `2026-11-24-audit-hardening.md` | hardening P0–P3 | arsip; temuan sudah ditutup |
| `2026-11-26-audit-stabilitas-performa-hang.md` | stabilitas/anti-hang | arsip; isu yang masih hidup tercakup register 2026-12-09 (executor, TUI, MCP) |
| `2026-12-01` s.d. `2026-12-03` | performa sesi, undo/redo, composer, rencana | rencana sudah dieksekusi/terverifikasi; residu diaudit ulang di loop 2026-12-09 |
| `2026-12-04-*` | Desktop, UI/UX, LLM compaction, keselarasan | sebagian diperbaiki; audit 2026-12-09 (UI/UX + total) menggantikan temuan yang sama |
| `2026-12-05-*` | audit putaran 2–3, regresi diff, todo/tool | arsip; temuan Desktop/CLI yang masih hidup diserap audit 2026-12-09 |
| `2026-12-06` / `2026-12-07-*` | UI/UX Desktop, keselarasan, konteks prompt | dieksekusi sebagian; audit 2026-12-09 Desktop/CLI memperbarui dan memperdalam |
| `2026-12-09-audit-work-permission-mode.md` | 15 temuan WorkMode/PermissionMode | **FIXED semua** di working tree |
| `2026-12-09-audit-total.md` | 64 temuan, 8 klaster | register utama; lihat §4 |
| `2026-12-09-audit-mendalam.md` | verifikasi + koreksi | verdict per temuan; dipakai sebagai basis |
| `2026-12-09-audit-explore-2.md` | 21 temuan baru Desktop/context/CLI/task | register; lihat §4 |
| `2026-12-09-audit-loop-per-fitur.md` | 22 kartu loop | 9 temuan loop baru; sisanya duplikat/verdict |
| `2026-12-09-audit-failure-paths.md` | F1–F7 | F1/T1, F3/W2, F4/M6 duplikat; 4 unik |
| `2026-12-09-audit-concurrency-race.md` | W1–W5 | 5 unik |
| `2026-12-09-audit-security-data-loss.md` | T1–T3 | T1 = F1/PERM-1; T2/T3 unik |
| `2026-12-09-audit-convergence-sweep.md` | C1/C2 | C1 terbuka; C2 refutasi |
| `2026-12-09-audit-convergence-sweep-2.md` | S1/S2 | 2 rendah terbuka |
| `2026-12-09-audit-{performa,ui-ux-cli,ui-ux-desktop}.md` | perf + 29 temuan UI | register; lihat §4 |

---

## 3. Temuan yang sudah ditutup / tidak valid

### 3.1 WorkMode vs PermissionMode — 15 FIXED

H1/H2 (unrestricted tidak dipersistenkan; resume CLI memulihkan permission
tersimpan), H3/H5 (`mode.set` validasi-dulu-baru-apply; override saat run
aktif), H4 (rollback + toast TUI daemon), H6/M6 (reset state saat pindah sesi;
popup membaca live), M1/M2/M3/L3 (hint BUILD, default anak DISCUSS, teks
DISCUSS), M4/M5/L1 (label Desktop, Shift+Tab AUTO↔ASK, Unrestricted tidak
memaksa BUILD), L2 (tool context mengikuti `opts.permissionMode`). Bukti:
`2026-12-09-audit-work-permission-mode.md`; test `resume-permission`,
`work-mode-runtime`, `work-mode-subagent`, `desktop-store` lulus.

### 3.2 C2 — REFUTED untuk jalur produksi

Klaim: `saveAlways` menulis `.minicode/allowlist.json` repo-lokal secara
default, sedangkan `loadAllowlist` hanya membacanya dengan
`--allow-local-config`; jadi "Always" tidak pernah dihormati.

Fakta kode:
- `src/app/session.ts:896` menormalkan `allowLocalConfig: allowLocalConfig === true`
  — selalu boolean, default `false`.
- `src/policy/permission.ts:1244-1247` menulis **global** bila
  `opts.allowLocalConfig === false`.
- `src/policy/allowlist.ts:28-52` selalu membaca global, lokal hanya bila
  `allowLocal`.

Jadi sesi default menulis ke `~/.minicode/allowlist.json` dan membacanya lagi.
C2 hanya berlaku bila pemanggil langsung `createPermissionHandler` membiarkan
opsi `undefined` (bukan komposisi CLI/daemon). Bukan temuan produksi.

### 3.3 Koreksi/downgrade dari audit awal

| ID | Koreksi |
|---|---|
| CORE-1 | High → medium. Tool step yang selesai tetap di-commit host; yang hilang hanya prosa penutup, bukan kerja tool. |
| CORE-6 | Medium → low. `noteTurnCompleted` ternyata ter-wire; hanya re-arm thrash 3-turn yang dead. |
| TOOL-1 | High → low. Bukan orphan commit: `runGit` resolve pada exit non-zero; yang bisa terjadi adalah commit dengan tree terpotong saat rev-parse timeout/gagal spawn. |
| SESS-2 | High → medium. Byte tidak musnah bila rename `.conflict-<ts>` berhasil; yang hilang adalah jalur retry operasional. |
| PROV-4 | High → medium. Butuh gateway yang URL-nya mengandung `anthropic` tetapi wire-nya OpenAI (atau sebaliknya). |
| HOOK-1 | High → kondisional. `code_run` fail-closed tanpa backend sandbox (terbantah sebagai escape); `restrictBash` true di jalur produksi utama. Escape bash Windows nyata hanya pada `--allow-all`/`--ask` eksplisit atau pemanggil API langsung. |
| MCP-2 | Medium → low-medium. Pengali ×6 tidak berlaku untuk timeout stdio murni (regex recoverable gagal); berlaku HTTP/recoverable. |
| SURF-1 | Nuansa: protocol mismatch arah klien→server sudah ditolak; yang tidak divalidasi adalah welcome server→klien. |

---

## 4. Register temuan terbuka

Severity = rating audit asli (H/M/L), bukan rating akhir. Disposisi:
**P0** segera, **P1** gelombang pertama, **P2** lanjutan, **P3** rendah/opsional,
**OWNER** keputusan pemilik, **REPRO** perlu reproduksi, **INFO** by-design.

### 4.1 Core runtime

| ID | Sev | Verdict | Temuan | Disposisi |
|---|---|---|---|---|
| CORE-1 | H→M | CONFIRMED | Step terakhir habis untuk tool; turn error tanpa prosa penutup | P1 |
| CORE-2 | H | CONFIRMED | `drained` executor menggantung permanen setelah satu tool tak settle; semua batch berikutnya antre | P0 |
| CORE-3 | M | NUANCED | Token gambar content-part flat 1.500 (bukan ledakan JSON per-byte) | P2 |
| CORE-4 | M | NUANCED | `context:compacted` membersihkan jendela denial no-progress | P2 |
| CORE-5 | M | CONFIRMED | Wire/budget kernel standalone memakai registry statis vs live | P3 |
| CORE-6 | M→L | CORRECTED | Hanya re-arm thrash 3-turn yang dead; hook `noteTurnCompleted` hidup | P3 |
| CORE-7 | M | SUSPECTED | Idle watchdog mati tanpa konfigurasi; touch list melewatkan pengumpulan `tool_call` | REPRO |
| CORE-8 | L | CONFIRMED | `fixed` diisi total token, bukan fixed context token | P2 |

### 4.2 Builtin tools

| ID | Sev | Verdict | Temuan | Disposisi |
|---|---|---|---|---|
| TOOL-1 | H→L | CORRECTED | `rev-parse HEAD` gagal ditelan; commit bisa kehilangan tree (bukan orphan) | P2 |
| TOOL-2 | M | CONFIRMED | Glob berhenti di urutan FS lalu sort subset arbitrer; tanpa marker truncation | P1 |
| TOOL-3 | M | CONFIRMED | Grep fallback JS menelan direktori/file tak terbaca & baris >100k | P1 |
| TOOL-4 | M | CONFIRMED | Rollback rename LSP gagal ditelan per file; workspace setengah-rename | P1 |
| TOOL-5 | M | SUSPECTED | Governance `{}` hanya fail-closed saat callback nullish | REPRO |
| TOOL-6 | M | SUSPECTED | `permissionMode` hilang mematikan forced-explore | REPRO |
| TOOL-7 | L | CONFIRMED | `timeoutMs` tanpa clamp atas → overflow `setTimeout` | P2 |
| TOOL-8 | L | CONFIRMED | Job background hanya di-reap saat job baru/`bash_output` | P2 |

### 4.3 Session / persistence

| ID | Sev | Verdict | Temuan | Disposisi |
|---|---|---|---|---|
| SESS-1 | H | CONFIRMED | Undo/redo non-strict menelan skip, tetap tulis marker & geser index | P0 |
| SESS-2 | H→M | NUANCED | Rewind gagal mengarantina intent; byte terselamatkan tapi tak ada retry | P0 |
| SESS-3 | M | CONFIRMED | Lock rewind basi dari mtime tanpa heartbeat; `finally` menghapus lock penerus | P1 |
| SESS-4 | M | CONFIRMED | Resume crash mid-turn tak memunculkan notice (same-session) | P1 |
| SESS-5 | M | SUSPECTED | Epoch fencing opsional; flush sub-agent tanpa epoch | REPRO |
| SESS-6 | M | SUSPECTED | `withCheckpointLock` hanya promise-chain in-process | REPRO |
| SESS-7 | H* | SUSPECTED | Tabel legacy non-P2.4 → `assertEmptyTableForRebuild` bisa membatukan DB | REPRO |
| SESS-8 | M | CONFIRMED | Prune shadow-ref fire-and-forget; crash meninggalkan `refs/minicode/*` | P2 |

### 4.4 Providers / config

| ID | Sev | Verdict | Temuan | Disposisi |
|---|---|---|---|---|
| PROV-1 | H | CONFIRMED | `mergeDiscoveredCapacity` menghapus default `*` saat metadata tiba | P1 |
| PROV-2 | M | CONFIRMED | Cabang Anthropic tak meneruskan `enablePromptCaching` | P2 |
| PROV-3 | M | CONFIRMED | `detectAndSave` membuang `reasoningEfforts` per-model | P2 |
| PROV-4 | H→M | NUANCED | Hint provider dari substring URL tanpa probe protokol | P2 |
| PROV-5 | M | CONFIRMED | Provider nol-model tersimpan sebagai "sukses" | P1 |
| PROV-6 | M | SUSPECTED | `findPrice` table-major; prefix pendek menaungi match persis | REPRO |
| PROV-7 | H | CONFIRMED | `writeConfigAtomic` menulis apiKey plaintext (kecuali referensi `keystore:`), termasuk config lokal repo | P0 |
| PROV-8 | M | CONFIRMED | `saveProvider` update entri pertama; runtime last-wins | P2 |

### 4.5 Memory / RAG / skills

| ID | Sev | Verdict | Temuan | Disposisi |
|---|---|---|---|---|
| MEM-1 | M | CONFIRMED | Kaskade gagal RAG/vector senyap; store rusak tampak "tak ada memori" | P1 |
| MEM-2 | M | CONFIRMED | Endpoint pertama degrade keyword-only menghentikan loop; label hybrid salah | P1 |
| MEM-3 | M | CONFIRMED | `trackAccess` default mutating; pemanggil lupa flag menulis di readonly | P2 |
| MEM-4 | M | CONFIRMED | Retrieval "readonly" tetap buka DB writable; fallback DB global | P2 |
| MEM-5 | M | CONFIRMED | Pruning TTL/cap hanya di jalur tulis; `VACUUM` modulo 1000 | P2 |
| MEM-6 | M | CONFIRMED | Keyword fallback recent-300 + 5 kata pertama | P2 |
| MEM-7 | M | CONFIRMED | Cache skill 5 menit tak pernah di-invalidate; `GLOBAL_SKILLS` beku | P2 |
| MEM-8 | L | SUSPECTED | Slug duplikat last-win; `findSkill` exact-match | P3 |

### 4.6 MCP / LSP

| ID | Sev | Verdict | Temuan | Disposisi |
|---|---|---|---|---|
| MCP-1 | M | CONFIRMED | `listAll` tanpa cap total item/byte; ~800MB mungkin saat connect | P1 |
| MCP-2 | M→L | NUANCED | `notifications/progress` reset timer semua request; ×6 hanya HTTP/recoverable | P2 |
| MCP-3 | M | CONFIRMED | LSP exit tak bersihkan `opened`; reopen hanya jalur supervisor | P1 |
| MCP-4 | M | CONFIRMED | Pin skema + auto-spawn MCP/LSP lokal dengan `--allow-local-config` | OWNER |
| MCP-5 | L | CONFIRMED | Teks error MCP tanpa cap 100k | P2 |
| MCP-6 | L | SUSPECTED | Rename LSP memakai snapshot prepare tanpa re-read/change-check | P3 |

### 4.7 Hooks / policy / sandbox / autonomous

| ID | Sev | Verdict | Temuan | Disposisi |
|---|---|---|---|---|
| HOOK-1 | H | NUANCED | Bash autonomous Windows = eksekusi host; `code_run` fail-closed; `restrictBash` true di jalur utama | OWNER |
| HOOK-2 | H | CONFIRMED | Epoch max-steps dikredit `progressed:true`; loop autonomous tanpa batas default | P0 |
| HOOK-3 | M-H | CONFIRMED | `idleTimeoutMs` tanpa `timeoutMs` → wall-clock Infinity | P1 |
| HOOK-4 | M-H | SUSPECTED | `execute()` tak revalidasi claim/incarnation | REPRO |
| HOOK-5 | M | CONFIRMED | Prompt user penuh via env `MINICODE_HOOK_CTX` | P1 |
| HOOK-6 | M | CONFIRMED | Env hook filter nama saja; `NODE_OPTIONS` lolos | P1 |
| HOOK-7 | M | CONFIRMED | Sandbox typo/tak dikenal jalan unsandboxed + notice saja | P1 |
| HOOK-8 | L-M | CONFIRMED | File hardlink in-workspace dianggap luar root | P3 |

### 4.8 Surfaces — CLI / daemon / Desktop RPC

| ID | Sev | Verdict | Temuan | Disposisi |
|---|---|---|---|---|
| SURF-1 | M | NUANCED | Desktop hanya cek `welcome.interactive`; protocol/coreVersion/capabilities tak divalidasi | P2 |
| SURF-2 | M | CONFIRMED | History/meta gagal dirender sebagai sesi kosong/bahasa default | P1 |
| SURF-3 | M | CONFIRMED | Boot-lock deadline 4s vs stale 15s → dua daemon boot tanpa lock | P2 |
| SURF-4 | L | CONFIRMED | `ping` sebelum ready-gate; `hello` di state mana pun | P3 |
| SURF-5 | L | CONFIRMED | `#onAck` tanpa `#ensureCapAlive` | P3 |
| SURF-6 | L | CONFIRMED | Discovery alive/pid tanpa pencocokan incarnation | P3 |
| SURF-7 | L | CONFIRMED | `steerTurn` membuang refusal; UI tak bisa bedakan tolak vs no-op | P2 |
| SURF-8 | L | CONFIRMED | Flag mentah `includes` di daemon/config | P2 |

### 4.9 Desktop (explore-2)

| ID | Sev | Verdict | Temuan | Disposisi |
|---|---|---|---|---|
| DSK-1 | M | CONFIRMED | `cwd` dari renderer tanpa tiket/validasi host | P1 |
| DSK-2 | M | FIXED 2026-12-10 | Teardown update tanpa rollback/restart daemon; turn hilang | DONE (turn berjalan tetap tak bisa dipulihkan) |
| DSK-3 | M | FIXED mekanisme 2026-12-10 | Kill Windows non-graceful; filter path terlalu lebar | DONE (dampak korupsi belum direpro) |
| DSK-4 | M | CONFIRMED | CSP tanpa `worker-src`/`form-action` | P1 |
| DSK-5 | M | FIXED 2026-12-10 | WebView `sandbox:false` tanpa navigation guard | DONE (`navigationRules` native) |
| DSK-6 | L | CONFIRMED | Link eksternal http/private tanpa konfirmasi | P2 |
| DSK-7 | L | CONFIRMED | Notice update hilang sebelum renderer ada | P3 |

### 4.10 Context / budget / telemetry

| ID | Sev | Verdict | Temuan | Disposisi |
|---|---|---|---|---|
| CTX-1 | M | CONFIRMED | Biaya kompaksi undercount (attempt gagal tak di-emit) | P2 |
| CTX-2 | M | CONFIRMED mekanisme | Proyeksi basi bisa lolos CURRENT setelah shrink seq | REPRO/P1 |
| CTX-3 | M | DUPLICATE | Sama dengan CORE-8: ladder memakai `fixed` total | P2 |
| CTX-4 | M | CONFIRMED | `isContextIdentity` menerima frontier terbalik | P2 |
| CTX-5 | L | CONFIRMED | Perf instrumentation off-by-default, latch import, exit-only | P3 |
| CTX-6 | L | CONFIRMED | Unit probe kapasitas tanpa pemanggil produksi | P3 |

### 4.11 CLI / ACP

| ID | Sev | Verdict | Temuan | Disposisi |
|---|---|---|---|---|
| CLI-1 | M | CONFIRMED | `sessions purge` fallback ke DB global tanpa peringatan; `mkdir` global | P1 |
| CLI-2 | M | CONFIRMED | ACP tanpa `workMode` mewarisi env proses (bisa BUILD) | P1 |

### 4.12 Task / scheduler

| ID | Sev | Verdict | Temuan | Disposisi |
|---|---|---|---|---|
| TASK-1 | M | CONFIRMED mekanisme | Capacity "live" + continuity HOLD bisa memblokir klaim permanen | REPRO/P1 |
| TASK-2 | M | CONFIRMED | Renewal lease: SQLITE_BUSY transien = kehilangan otoritas permanen | P1 |
| TASK-3 | L | CONFIRMED | Trigger drain cap 2 menahan badai trigger | P3 |
| TASK-4 | M | CONFIRMED | Bump incarnation non-atomik | P1 |
| TASK-5 | M | SUSPECTED | Adopsi mewarisi marker completion lintas sesi | REPRO |
| TASK-6 | L | SUSPECTED | Evidence truncation writer/reader tidak konsisten | REPRO/P3 |

### 4.13 Failure paths

| ID | Sev | Verdict | Temuan | Disposisi |
|---|---|---|---|---|
| FAIL-1 | M | CONFIRMED | `saveSessionPermissionMode` gagal ditelan; resume bisa memulihkan mode lebih lebar | P1 |
| FAIL-2 | L | CONFIRMED | `modelOverrideIgnored` tanpa konsumen UI | P3 |
| FAIL-3 | L | CONFIRMED | Nama `applyRequestedOverridesIfIdle` menyesatkan | NO-ACTION |
| FAIL-4 | L | CONFIRMED | Perilaku resume permission belum masuk docs | P1 (doc) |

### 4.14 Concurrency / race

| ID | Sev | Verdict | Temuan | Disposisi |
|---|---|---|---|---|
| RACE-1 | M | CONFIRMED | Broadcast `session_state` non-RUNNING menyelesaikan turn yang belum start | P1 |
| RACE-2 | M | CONFIRMED | Rollback `mode.set` menimpa nilai otoritatif yang lebih baru | P1 |
| RACE-3 | M-L | CONFIRMED | Ack approval/ask gagal hilang diam-diam; tool tertahan sampai TTL | P1 |
| RACE-4 | L | CONFIRMED | `steer` sukses walau teks hilang | P2 |
| RACE-5 | L | CONFIRMED | `mode.set` tanpa `withSessionLock` | P3 |

### 4.15 Permission / security / convergence / sweep

| ID | Sev | Verdict | Temuan | Disposisi |
|---|---|---|---|---|
| PERM-1 | M-H | CONFIRMED | Resume CLI/daemon memulihkan `allow-all`/`allowlist` tanpa flag; `restrictBash` tak dipulihkan | OWNER/P0 |
| SEC-2 | L-M | CONFIRMED | Lampiran dipromosikan ke `.minicode/attachments/<sid>` dan menetap | OWNER/P2 |
| SEC-3 | I | INFO | Batas kepercayaan updater Desktop (`latest`, tanpa verifikasi app-level) | OWNER/INFO |
| CONV-1 | M | CONFIRMED | Journal/DB/checkpoint di `.minicode/` dapat ditulis agen; hanya `hooks/**` dikunci | OWNER/P0 |
| CONV-2 | L | REFUTED | "Always" lokal: produksi menormalkan ke `false` → tulis/baca global | NO-ACTION |
| SWEEP-1 | L | CONFIRMED | Memo repo-map basi untuk berkas non-sampel; tanpa TTL | P2 |
| SWEEP-2 | L | CONFIRMED | `lookupDependentImporters` melewati `quickStamp` | P2 |

### 4.16 Loop per fitur (temuan baru non-duplikat)

| ID | Sev | Verdict | Temuan | Disposisi |
|---|---|---|---|---|
| LOOP-1 | M | CONFIRMED | Provider retry policy injectable; policy `retry` terus bisa unbounded | P2 |
| LOOP-2 | M | CONFIRMED | LLM compaction retry tanpa counter round; hanya budget/attempt quota | P1 |
| LOOP-3 | L-M | CONFIRMED | Antrean prompt TUI tak dibatasi | P2 |
| LOOP-4 | M | CONFIRMED | Replay daemon total halaman tak dibatasi; sinkron memblok event loop | P2 |
| LOOP-5 | L-M | CONFIRMED | Lease heartbeat gagal tulis → warn + retry selamanya | P2 |
| LOOP-6 | M | CONFIRMED | MCP reconnect tanpa memori backoff antar siklus | P1 |
| LOOP-7 | L | CONFIRMED | Supervisor restart: budget reset bila exit >60s → flapping selamanya | P3 |
| LOOP-8 | L-M | CONFIRMED | Rate limiter tanpa deadline total | P2 |
| LOOP-9 | L | CONFIRMED | Desktop idle-reap polling tanpa attempt limit | P3 |
| LOOP-10 | M | CONFIRMED | SQLite sync retry 8× (~3.8s) memblok event loop di hot read path | P1 |

### 4.17 Performance

| ID | Sev | Verdict | Temuan | Disposisi |
|---|---|---|---|---|
| PERF-1 | H | CONFIRMED | TUI paint penuh tiap 50ms saat busy | P1 |
| PERF-2 | H | CONFIRMED | Append memproyeksikan ulang semua cached width | P1 |
| PERF-3 | H | CONFIRMED | Tail streaming O(pending) per frame | P1 |
| PERF-4 | M | CONFIRMED | `displayWidth` mengukur ulang string yang sama | P2 |
| PERF-5 | M | CONFIRMED | Desktop turn aktif `innerHTML` penuh tiap delta | P1 |
| PERF-6 | M-L | CONFIRMED | Render dipicu banyak jalur tanpa koales | P2 |
| PERF-7 | M-H | CONFIRMED | Startup serial: provider → overlay → RAG → resume → tool-layer → kernel | P1 |
| PERF-8 | M | CONFIRMED | Resume memproyeksikan/memilih atas histori penuh | P2 |
| PERF-9 | M | CONFIRMED | Tiap event durable: SELECT + INSERT + parse | P2 |
| PERF-10 | M | INFO | Timeout provider 5m/90s/60s; kompaksi 180s | INFO |
| PERF-11 | M | INFO | Bash unrestricted 30 menit | INFO |
| PERF-12 | L | INFO | Sub-agent timeout 1 jam | INFO |

### 4.18 UI/UX CLI

| ID | Sev | Verdict | Temuan | Disposisi |
|---|---|---|---|---|
| UCLI-1 | H | CONFIRMED | Approval default Allow; Enter/y satu ketukan | P0 |
| UCLI-2 | H | CONFIRMED | History prompt tidak di-seed/dipersist antar restart | P1 |
| UCLI-3 | H | CONFIRMED | Terminal kecil ditolak dengan pesan `noTty` salah | P1 |
| UCLI-4 | H | FIXED 2026-12-10 | Tebing geometri 120×20 (113→54 kolom) → 120 di 120, menyempit ke 100 (50%) di 200, lalu 50% | DONE |
| UCLI-5 | M | FIXED 2026-12-10 | Ctrl+R inkremental; query/panah tidak membuang match | DONE |
| UCLI-6 | M | FIXED 2026-12-10 | Tab/Shift+Tab busy memberi alasan; Ctrl+R tetap hidup | DONE |
| UCLI-7 | M | FIXED 2026-12-10 | Form berisi draft tidak ditutup idle; approval tidak auto-deny | DONE |
| UCLI-8 | M | FIXED 2026-12-10 | Esc kedua dijelaskan di footer picker/form | DONE |
| UCLI-9 | M | FIXED 2026-12-10 | Tangga full→compact→value hidup sebelum CWD dibuang | DONE |
| UCLI-10 | M | FIXED 2026-12-10 | Viewport dijangkarkan saat tinggi composer berubah | DONE |
| UCLI-11 | M | FIXED 2026-12-10 | Guard sinyal alt-screen dipasang di screen, bukan hanya TuiApp | DONE |
| UCLI-12 | L | FIXED 2026-12-10 | A11y opt-in juga mengumumkan picker/form/model/provider | DONE |
| UCLI-13 | L | FIXED 2026-12-10 | `MINICODE_MOTION=0` memakai caret `6 q` (bar diam) | DONE |
| UCLI-14 | L | FIXED 2026-12-10 | Status memakai label/ikon/simbol redundan; warna bukan satu-satunya kanal | DONE |

### 4.19 UI/UX Desktop

| ID | Sev | Verdict | Temuan | Disposisi |
|---|---|---|---|---|
| UDSK-1 | H | CONFIRMED | Enter selalu accept walau fokus di Deny/Always | P0 |
| UDSK-2 | H | CONFIRMED | Re-render dialog mencuri fokus & menghapus jawaban ask | P0/P1 |
| UDSK-3 | H | CONFIRMED | Outline fokus dihapus; pengganti hanya warna | P1 |
| UDSK-4 | H | CONFIRMED | History recall ArrowUp kedua diam; draft hilang | P1 |
| UDSK-5 | H | FIXED 2026-12-10 | Tombol kirim disabled saat kosong/pending; submit kosong memberi toast | DONE |
| UDSK-6 | M | FIXED 2026-12-10 | Hiding bertahap tetap; sisa ruang memakai elipsis eksplisit | DONE |
| UDSK-7 | M | FIXED 2026-12-10 | Lampiran dibatasi 78px + scroll internal agar transkrip tak habis | DONE |
| UDSK-8 | M | FIXED 2026-12-10 | Breakpoint drawer 1000px; 781px tidak lagi docked | DONE |
| UDSK-9 | M | FIXED 2026-12-10 | Tab dengan draft memberi hint; toggle mode punya guard in-flight | DONE |
| UDSK-10 | M | FIXED 2026-12-10 | Sessions/Status jadi tab nyata; Alt+1..6 dinamis | DONE |
| UDSK-11 | M | FIXED 2026-12-10 | Focus trap mencakup `<select>` | DONE |
| UDSK-12 | L | CONFIRMED | Scrollbar 2px redup | P3 |
| UDSK-13 | L | CONFIRMED | Skala heading lemah | P3 |
| UDSK-14 | L | CONFIRMED | Shortcut hanya di Settings/Help | P3 |
| UDSK-15 | L | FIXED 2026-12-10 | Paste besar memberi toast token + isi tetap diekspansi | DONE |

---

## 5. Keputusan pemilik

| ID | Keputusan yang diminta | Rekomendasi evaluasi |
|---|---|---|
| PERM-1 | Apakah resume boleh memulihkan `allow-all`/`allowlist` tanpa flag? | Pulihkan hanya `auto`/`ask` (dan `readonly`/`plan` bila dianggap mempersempit); profil privileged hanya dari flag. `restrictBash` harus ikut dipersistenkan bila `allowlist` dipertahankan. |
| CONV-1 | Apakah state kritis `.minicode/` tetap writable agen? | Kunci tulis hanya untuk `journal-*.jsonl`, `sessions.db*`, checkpoint/rewind, `.trash` (pola string+realpath seperti hooks), atau HMAC per baris jurnal dengan kunci di `~/.minicode/`. |
| SEC-2 | Kebijakan lampiran Desktop | Hapus direktori lampiran saat sesi dihapus; TTL; pastikan `.minicode/` di-ignore saat staging. |
| SEC-3 | Batas kepercayaan updater | Pin kunci publik/hash rilis; minimal dokumentasikan bahwa keaslian bergantung pada Electrobun + akun rilis. |
| HOOK-1 | Apakah bash autonomous di Windows tanpa OS sandbox diterima? | Fail-closed/deny `bash` untuk worker BUILD di Windows tanpa sandbox, atau dokumentasikan sebagai accepted risk. |
| UCLI-4 | Perubahan geometri 120×20 (UI-impact) | Interpolasi lebar, bukan tebing 50%; wajib konfirmasi sebelum diubah (AGENTS). |

---

## 6. Butuh repro sebelum diperbaiki

15 temuan berikut belum punya reproduksi/trigger yang terbukti; sebagian
mekanismenya CONFIRMED tetapi dampaknya belum direproduksi.

CORE-7 (idle watchdog), TOOL-5 (governance `{}`), TOOL-6 (`permissionMode`
hilang), SESS-5 (epoch opsional), SESS-6 (checkpoint lock), SESS-7 (schema
legacy), PROV-6 (`findPrice`), HOOK-4 (claim ownership), CTX-2 (proyeksi basi),
TASK-1 (capacity HOLD), TASK-5 (adoption marker), TASK-6 (evidence
truncation), MCP-6 (lost update), MEM-8 (slug duplikat), DSK-3 (dampak kill
Windows).

Aturan: jangan menulis "confirmed" di changelog/commit sampai ada repro atau
test yang gagal. Untuk SESS-7, repro harus memakai fixture DB legacy; untuk
TASK-1/TASK-5, butuh urutan crash/adopsi konkret.

---

## 7. Prioritas eksekusi

### P0 — hentikan risiko

1. **UCLI-1 / UDSK-1** — approval tidak boleh default Allow; Enter harus
   menghormati fokus tombol. Dua perbaikan kecil, dampak keamanan langsung.
2. **SESS-1** — undo/redo non-strict tidak boleh menulis marker sukses bila
   ada skip; strict atau laporkan parsial.
3. **SESS-2** — sediakan pembaca/retry untuk `pending.json.conflict-*`, atau
   pertahankan intent sampai rollback berhasil.
4. **CORE-2** — executor harus berhenti merantai batch setelah cancel/hang,
   bukan mewariskan `drained` pending selamanya.
5. **HOOK-2** — jangan kredit `progressed` untuk `max_steps_exceeded`; tambah
   counter epoch keras.
6. **PROV-7** — jangan serialisasi apiKey mentah ke config; gunakan referensi
   keystore atau tolak tulis plaintext.
7. **PERM-1** — keputusan pemilik; bila disetujui, batasi pemulihan.
8. **CONV-1** — keputusan pemilik; bila disetujui, kunci state kritis.

### Gelombang 1 — rasio dampak/biaya terbaik (12)

PROV-1 (wildcard), FAIL-1 (warn persistensi), RACE-1 (settle by `runId`),
RACE-2 (resync, bukan rollback), SESS-4 (notice stale turn), HOOK-7 (sandbox
typo fail-closed), UDSK-3 (outline fokus), UCLI-3 (pesan terminal kecil),
MCP-1 (cap total), TOOL-2/TOOL-3 (marker truncation), UCLI-2 (seed/persist
history), DSK-4/DSK-5 (CSP + navigation guard).

### Gelombang 2 — korektness senyap

TOOL-4, SESS-3, RACE-3, MEM-1, MEM-2, SURF-2, CLI-1, CLI-2, TASK-2, TASK-4,
LOOP-2, LOOP-6, LOOP-10, CTX-2, DSK-1, DSK-2, PROV-5, PROV-3.

### Gelombang 3 — performa/UX

PERF-1/2/3/5/7, UCLI-4 (owner), UCLI-7 (FIXED), UDSK-2, UDSK-4, UCLI-2 remainder,
UDSK-1 focus follow-up, MCP-3, HOOK-3/5/6, SWEEP-1/2, CORE-1.

### Gelombang 4 — rendah/dead/dokumen

Sisa P3, FAIL-4 (docs), CORE-6, CTX-5/6, LOOP-7/9, UDSK-12–14 (UCLI-12/14 FIXED).

---

## 8. Batas evaluasi

- Tidak ada perubahan kode dan tidak ada gate yang dijalankan. Laporan ini
  adalah evaluasi register, bukan klaim release-ready.
- Verifikasi ulang 2026-12-10 menyentuh: C2 (refutasi), PERM-1, W1, W2,
  SWEEP-1/2, HOOK-2, approval default CLI/Desktop, history TUI, geometri
  120×20, apiKey plaintext, ACP env, `sessions purge`. Temuan lain memakai
  verdict putaran 2; kode tidak berubah sejak itu.
- Tidak ada repro runtime untuk 15 suspected; statusnya tetap suspected.
- Artefak sebelum 2026-12-09 tidak diaudit ulang baris per baris. Bila pemilik
  ingin klaim "seluruh `.audit` bersih", perlu sapuan historis terpisah —
  evaluasi ini hanya menyatakan register 2026-12-09 konvergen.
