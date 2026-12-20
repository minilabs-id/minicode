# Keamanan

## Prinsip

Minicode mengontrol **kemampuan bertingkat** (layered capability control), bukan niat model.
Model boleh salah paham; yang menentukan apa yang benar-benar terjadi adalah gerbang
deterministik di bawahnya: izin → jail → guard → validasi → eksekusi → bukti.

1. **Fail-closed di jalur tak pasti**: tool tanpa backend tersedia menolak (`code_run`), sandbox yang diminta tapi tidak tersedia ditolak (fail-closed; fallback host hanya via `MINICODE_SANDBOX_ALLOW_FALLBACK=1`), provider tanpa kunci tidak dibangun.
2. **Ukur, bukan klaim**: bash-guard divalidasi korpus manual pola serangan + perintah sah — jalankan `bun run gate:bash` untuk angka terkini (exit 0 = 0 bypass / 0 over-block).
3. **Teks eksternal = tidak terpercaya**: output tool, MCP, web, bahkan output verify dibungkus fence; `sanitizeAnsi` menyaring escape ANSI dari teks model/tool sebelum render — termasuk label picker & daftar manager, nama child agent, dan gema dialog approval. Sanitasi adalah satu-satunya gerbangnya (modul geometri sengaja mempertahankan sekuens utuh untuk CHA non-SGR di footer).
4. **Permission mengontrol pemanggilan, bukan capability**: di ASK, approval elevated terikat pada tool+args/path target yang konkret (allow sekali/always); capability di balik server MCP tak bisa diketahui statis.

## Execution Chain

Setiap pemanggilan tool melewati rantai ini, berurutan:

```
Permission → Jail → Bash Guard → Argument Validation → Executor → Journal / Recovery
```

| Tahap | Fungsi |
|---|---|
| **Permission** | Mode izin (`src/policy/permission.ts`) memutuskan allow/deny/ask per pasangan tool+args. Berlaku SEBELUM efek apa pun. |
| **Jail** | Pada ASK/AUTO modern, path di luar workspace/root tambahan adalah elevated (ASK minta izin, AUTO allow; tool file/search/Git/LSP dapat menjangkau repo lain), sedangkan WorkMode `DISCUSS` dan profil legacy tetap menjail keras. File sensitif (`.env`, `.git/config`), `.minicode/hooks/**`, dan state kritis `.minicode/` (journal/DB/checkpoint/rewind/trash) hard-deny di semua mode. Sejak 2026-11-23, `.minicode/` umum boleh ditulis; state kritisnya dikunci sejak 2026-12-10. |
| **Bash Guard** | Shell dinormalisasi dulu (buang quote/wrapper/variabel sederhana), lalu diperiksa dengan tokenizer sadar-platform (`src/policy/shell-tokenize.ts`: quote `'`/backslash POSIX, caret `^` Windows, single-quote literal) dan **denylist verba mutasi** sebelum allowlist. Di ASK/AUTO modern, hasil non-hard-deny (mis. `destructive rm`, `inline interpreter code`, `outside workspace`, `redirect outside workspace`) adalah elevated: ASK minta izin, AUTO allow. Hard-deny (sensitif/hook/state kritis, env dump, credential env reference, upload, link sensitif/owned, reader wildcard/substitusi/ekspansi, redirect dengan ekspansi, hive/shadow/ntds, error internal) tetap ditolak. `code_run` tetap memerlukan sandbox. |
| **Argument Validation** | Skema argumen divalidasi kernel sebelum eksekusi; argumen invalid ditolak tanpa efek. |
| **Executor** | Menjalankan yang lolos: read paralel, write dibatasi konkurensinya, abort-aware, output dipotong dengan penanda (tak pernah diam-diam). Tool WorkspaceEdit multi-berkas (`lsp_rename`, `lsp_code_action`) diklasifikasikan **eksklusif** — bukan path-locked — karena kunci `args.path` tidak melindungi berkas target lain. |
| **Journal / Recovery** | Tiap mutasi dicatat sebagai `pending` lalu `committed`/`failed`/`unknown`; finalisasi menandai cakupan turn durable. Resume tak pernah mengulang buta (lihat [Checkpoint & recovery](#checkpoint--recovery)). |

## Mode dan akses

Kontrol mode punya tiga sumbu: **WorkMode** (`DISCUSS`/`BUILD`, dengan `PLAN` sebagai nilai legacy yang dinormalkan ke `DISCUSS`) membatasi cara kerja agent; **PermissionMode** (`ASK` default / `AUTO`) menentukan kapan dibutuhkan persetujuan manusia; **Tool Access Policy** menentukan capability yang tersedia. Kedua mode modern berjalan di atas **akses dasar penuh (full-unrestricted)**: di `EXECUTE`, shell host penuh, path luar workspace/root tambahan, kredensial git sempit, dan install `agent-browser` bukan pagar diam-diam. **ASK** hanya meminta izin untuk aksi **elevated** (path luar/extra root, bash-guard non-hard-deny, allowlist miss, install browser); **AUTO** meloloskan elevated otomatis. **Hard-deny** yang tidak bisa di-approve: file sensitif, `.minicode/hooks/**`, state kritis `.minicode/` (journal/DB sesi/checkpoint/rewind/trash), `code_run` tanpa sandbox, dan pola bash-guard yang melindungi rahasia/akses sistem atau tidak bisa dipastikan statis. Tool gated yang authorized (`git_commit`, `git_push`, `delegate_task`, MCP terdaftar, dll) langsung boleh di ASK maupun AUTO. WorkMode `DISCUSS` tetap ceiling read-only + jail. Profil internal `readonly`/`plan`/`allowlist` dinormalkan ke `ASK`, `allow-all`/`unrestricted` ke `AUTO`. Rincian ada di [Memilih Mode](choosing-mode.md) dan [Policy & Sandbox](policy-sandbox.md#akses-penuh-askauto-dan-workspace-roots-tambahan).

**Binding approval.** Saat memverifikasi target yang disetujui, guard membedakan target yang tak terbaca (`UNREADABLE_TARGET`) dari target yang memang tak ada (`MISSING_TARGET`) atau bukan berkas (`NOT_A_FILE`) — approval tidak boleh diam-diam dianggap cocok untuk target yang gagal dibaca.

## Lapisan perlindungan bash

1. **Bash-guard ternormalisasi** (`src/policy/bash-guard.ts`) menormalisasi command sebelum aturan diterapkan: tokenizer sadar-platform (`src/policy/shell-tokenize.ts` — quote `'`/backslash pada POSIX, caret `^` pada Windows, single-quote dianggap literal) memisahkan argumen, lalu **denylist verba mutasi** (`del`/`mv`/`Remove-Item`/`rm` …) dijalankan **sebelum** allowlist, sehingga perintah berbahaya tak bisa disamarkan lewat bentuk yang tampak jinak. Tabel bypass termasuk redirect, ekspansi env Windows, hardlink, escape caret, dan pembaca `for /f` ada di [Policy & Sandbox](policy-sandbox.md), satu sumber contoh. `bun run gate:bash` mengukur regresi. Di ASK/AUTO modern, deteksi non-hard-deny menjadi elevated (ASK prompt/AUTO allow); hard-deny tetap menolak.

2. **Allowlist** — diperiksa SETELAH tokenizer platform-aware dan **denylist verba mutasi** (`del`/`mv`/`Remove-Item`/`rm`/`cp`). Daftar lengkap pola perintah untuk mode **Narrow** (`--allowlist`, termasuk subcommand `agent-browser` dan catatan override config/env `MINICODE_BASH_ALLOWLIST`) serta mode **Developer** (`restrictBash`) dirinci pada satu sumber di [Policy & Sandbox](policy-sandbox.md#bash-guard-ternormalisasi). Aturan kunci yang berlaku lintas keduanya: perintah majemuk diperiksa per segmen; `npm exec`/`npx`/`bun run`/`bun x` tidak boleh ekspansi shell atau redirection; eval inline (`-e`/`--eval`/`-c`/`-r`/`--require`) dan verba rilis-registry (`npm publish`, `cargo publish`, `docker push`, …) dikenali guard (elevated di ASK/AUTO; deny di legacy); package manager mengeksekusi lifecycle script registry sehingga isolasi nyata tetap membutuhkan `--sandbox docker`; serta `git --no-index/--exec-path/--upload-pack/--receive-pack`, `ext::`, dan `GIT_EXTERNAL_DIFF`/`GIT_CONFIG_*` inline ditolak guard. Di ASK/AUTO modern, miss allowlist elevated (ASK prompt/AUTO allow); legacy/allowlist tetap deny.
3. **Path jail** realpath-based + symlink check; pembaca membuka target canonical, memakai `O_NOFOLLOW` pada POSIX, lalu mencocokkan `dev+ino` antara stat sebelum open dan handle setelah open (termasuk Windows). `.env`/`.git/config`/`node_modules`/hive Windows (`system32\config\sam|system|security|software`, `ntds.dit`), `.minicode/hooks/**`, dan state kritis `.minicode/` hard-deny di ASK/AUTO maupun legacy. Di ASK/AUTO + `EXECUTE`, path di luar workspace elevated (ASK prompt/AUTO allow); WorkMode `DISCUSS` dan legacy read-only tetap menjail keras.
4. **Env scrub** `sanitizeSpawnEnv`: strip kata-kunci kredensial dari merge final. `GITHUB_WORKSPACE`/`GITHUB_REF`/`GOOGLE_CHROME_PATH`/`REDIS_HOST`/`AWS_REGION` **tetap ada** (pernah terhapus dan memecahkan build CI), sementara `GITHUB_TOKEN`/`AWS_SECRET_ACCESS_KEY`/`DATABASE_URL` di-strip. Di `EXECUTE` dengan akses penuh (`ASK`/`AUTO`/`unrestricted`), kredensial git sempit (`GH_TOKEN`/`GITHUB_TOKEN`/`SSH_AUTH_SOCK`) diteruskan ke child shell/git; kredensial non-git tetap di-strip. Bila non-rahasia ikut hilang, itu bug — laporkan nama variabelnya.
5. **web_fetch/web_search**: redirect manual ≤5 hop + resolve DNS tanpa cache per hop (anti-rebinding) + body cap 2 MB. Host privat ditolak (sama untuk MCP HTTP). Sinkronisasi harga memakai `fetchPinnedUrl`: IP hasil resolve di-pin ke socket (resolve-once), DNS strict/noCache, host privat dan redirect ditolak, cap 12 MiB. **Residual:** summarizer kompat-OpenAI masih memakai `fetch` global, belum lewat pinning ini.

`grep` memakai ripgrep bila tersedia. Biner di-resolve dari PATH absolut yang
tepercaya, environment child disanitasi, dan config eksternal dinonaktifkan
(`--no-config`, tanpa `RIPGREP_CONFIG_PATH`). Config ripgrep mendukung
preprocessor yang mengeksekusi program per berkas; karena itu tool pencarian
tidak mewarisi konfigurasi tersebut.

## Prompt injection

- Output verify dibungkus fence agar instruksi di error build tidak diikuti model. Verifier membatasi output tangkapan hingga 256 KiB (`VERIFY_MAX_CAPTURE_BYTES`); ENOENT/over-buffer diklasifikasikan `infraFailure`, timeout sebagai `timedOut` — keduanya transien, bukan kegagalan assertion.
- `mcp_read`/`mcp_prompt` tetap tool gated/berisiko meski read-only — konten pihak ketiga langsung ke konteks = jalur injection; "read-only ≠ aman" (butuh MCP terkonfigurasi/terotorisasi).
- `lsp_hover`, `lsp_diagnostics`, dan daftar `lsp_code_action` kini dipagari juga: server LSP adalah proses eksternal (binary bisa berasal dari config repo saat `--allow-local-config`), dan markdown/pesan/action-title dari server bisa memuat instruksi. Pagar tidak mengubah isi, hanya menandainya DATA tak-terpercaya (nonce per proses; tag penutup palsu di dalam konten di-escape).
- Hook per-tool menerima payload lewat stdin sebagai JSON **yang dijamin valid**: field di-cap per string/array/key/depth (`capHookValue`) dan bila masih >16 KB turun ke bentuk minimal — bukan `JSON.stringify` yang dipotong mentah (dulu bisa menghasilkan JSON rusak).
- Secret scrubber meredaksi `sk-`, `ghp_`, `AKIA`, PEM, JWT, Bearer, `api_key=...` sebelum teks ke LLM (read_file/bash/grep), tanpa whitelist kata.
- Bypass korpus: `bun run gate:bash`. Batas jujur: analisis statis atas bahasa Turing-complete; `$(curl …)` dinamis perlu sandbox OS/docker.

## Batas kepercayaan file lokal (trust model)

Agen berjalan SEBAGAI user — tidak ada batas privilege antara agen dan pemilik
mesin. Yang dilindungi guard adalah **niat operator**, bukan capability:
konten yang dibaca agen bisa memengaruhi keputusan dan ikut terkirim ke
provider model pihak ketiga.

- `MEMORY.md` (.minicode/, root, home), `AGENTS.md`, `rules/`, skills: **input
  tepercaya yang boleh diedit manusia** — termasuk edit langsung via file.
  Tulis out-of-band (di luar `write_memory`) ikut termuat apa adanya pada
  retrieval berikutnya. Jangan taruh instruksi dari repo tak dikenal tanpa
  dibaca; `forget_memory` menjangkau vector store + `.minicode/MEMORY.md` di
  scope lokal DAN global (keduanya ikut di-search) — hierarki baca
  `MEMORY.md` root/`CLAUDE.md` tidak ikut terhapus.
- `sessions.db` + jurnal: transkrip sesi tersimpan plaintext di workspace
  (terbaca agen mana pun di workspace itu). Jurnal 0-byte = sesi terpasang
  yang belum bermutasi (by-design, bukan korupsi).
- State milik runtime (`.minicode/` — DB, todos, plans, checkpoints, jurnal,
  traces, allowlist, config): sejak 2026-12-10 **state kritis** (journal, DB
  sesi, checkpoint, rewind, trash) **ditolak** untuk ditulis agen lewat file
  tool maupun redirection shell; state umum (notes, skills, config biasa) tetap
  boleh. Jail workspace & rahasia tetap. Baca tetap boleh (observability).
  `isOwnedCriticalState()`/`isOwnedCriticalStateReal()` adalah gerbangnya.
- Skrip hooks `.minicode/hooks/` **tetap terkunci** untuk penulisan, bersama
  state kritis `.minicode/` (journal/DB/checkpoint/rewind/trash) sejak
  2026-12-10 (audit 2026-11-12, ditegaskan 2026-11-23). Hook adalah kode arbitrer di luar permission system yang
  dieksekusi OTOMATIS lewat scan direktori saat opt-in `MINICODE_HOOKS=1`
  (hanya WorkMode `EXECUTE`, timeout 5 dtk untuk hook turn dan 10 dtk untuk hook
  per-tool, env disanitasi). Urutan tool: permission → `tool-pre` → execute →
  `tool-post`; `tool-pre` exit 2 membatalkan eksekusi, `tool-post` exit 2 hanya
  melampirkan alasan. Kalau file tool
  boleh menulis ke sana, model/prompt-injection bisa menanam hook lalu
  menjalankannya di sesi yang sama — jadi skrip hook dibuat operator di luar
  sesi. Repo clone-an yang sudah memuat `.minicode/hooks/*.js` tetap harus
  diperlakukan sebagai config lokal tak tepercaya: periksa isinya sebelum
  menyalakan `MINICODE_HOOKS=1`.
- **Catatan jujur guard hook:** kunci tulis di permission layer untuk
  `.minicode/hooks/**` **bukan boundary keamanan** terhadap kode yang dieksekusi
  agen. Misalnya `node script.js` bisa menulis ke `.minicode/hooks/` lewat `fs`
  langsung dan melewati file-tool guard sepenuhnya — jangan mengira hook tidak bisa ditulis
  ditanam hanya karena file tool diblokir. `MINICODE_HOOKS=1` tetap keputusan
  operator sadar yang menyetujui risiko ini (ditegaskan owner 2026-11-23;
  rincian di `.audit/decisions-2026-11-23.md`). Ini risiko yang sudah diterima
  owner, bukan jaminan isolasi.

## Config lokal & supply chain

- Config lokal `.minicode/config.json` + allowlist **diabaikan secara default** — repo clone-an tidak bisa men-spawn MCP, menyedot prompt, atau memasang hook. Percayai dengan `--allow-local-config`.
- Server MCP terdaftar tidak mendapat wildcard auto-allow. Capability harus tetap diotorisasi; di ASK/AUTO pemanggilan MCP terdaftar yang authorized boleh langsung jalan (gated capability), MCP tak-terkonfigurasi/tak dikenal deny. `[a] Always` menyimpan cakupan yang disetujui ke allowlist untuk aksi elevated.
- Config/allowlist ditulis atomik + chmod 600; secret tersimpan di keystore OS atau config global, tidak pernah di config lokal.
- `saveProvider` ke config **lokal** tidak pernah menulis API key mentah: key disimpan ke keystore dan config hanya memuat `local-keystore:<token>` dengan token acak. Prefix ini tidak bisa menunjuk credential global lain, jadi config repo tidak bisa meminjam secret lewat tebakan nama. Config global tetap mendukung key langsung untuk kompatibilitas.
- Daemon menaruh `bootstrap` secret di `<cwd>/.minicode/daemon-endpoint.json` (`0600`). Di Windows mode POSIX diabaikan, jadi ACL berkas itu dicabut dari warisan dan dibatasi ke user pemilik via `icacls` (best-effort). Residual: pada mesin multi-user Windows di mana `icacls` gagal, user lain yang bisa membaca folder repo masih bisa membaca secret dan menerbitkan capability daemon (loopback, bukan remote). Endpoint/secret tetap mendapat ACL penuh ini; **`writeEndpoint` tidak boleh kehilangan hardening**.
- File lease `<cwd>/.minicode/daemon-lease.json` **sengaja tidak dipanggil `hardenAcl`**: isinya bukan secret, dan penulisan atomik (`tmp` + `renameSync`) menciptakan inode baru sehingga ACL yang dipasang pada inode lama tidak otomatis melekat. Perlindungannya = mode `0600` + direktori `.minicode` `0700` + validasi bentuk di `readLease` (`version`, `incarnation`, `updatedAt`); jangan pernah menyimpan bootstrap/capability di sini. Dua aturan penemuan tetap berlaku: **PID bukan otoritas** (dapat didaur ulang OS, hanya untuk diagnostik), dan **recency bukan liveness** (lease segar hanya "suspect"; status hidup harus dibuktikan probe koneksi oleh pemanggil).
- `mcp serve` stdio-only (tanpa mode HTTP → tanpa permukaan jaringan), curated tools, permission aktif; `--all-tools` opt-in operator.
- Update Desktop: base URL rilis wajib `https`, dan operator dapat mem-pin paket dengan `MINICODE_DESKTOP_UPDATE_SHA256`. Tanpa pin, keaslian bergantung pada Electrobun + akun rilis — batas kepercayaan ini eksplisit, bukan klaim signature app-level.
- Lampiran Desktop disalin ke `.minicode/attachments/<sid>/`; tiket pending kedaluwarsa 1 jam, dan direktori sesi ikut dihapus saat sesi dihapus permanen. Workspace tetap harus meng-ignore `.minicode/`.
- Bash otonom BUILD di Windows **fail-closed** tanpa sandbox yang tersedia (`MINICODE_SANDBOX=docker` dan backend hidup). Ini mencegah worker tanpa pengawasan mengeksekusi shell host; `code_run` tetap mensyaratkan sandbox.

## Checkpoint & recovery

Setiap turn checkpoint shadow-git + recovery journal `.minicode/journal-<sesi>.jsonl` (`pending` → `committed`/`failed`/`unknown`; finalisasi menandai cakupan turn durable). Saat resume: `committed` yang turn-nya hilang tidak diulang; `pending`/`failed`/`unknown` → direktif verifikasi, dilarang redo buta; `committed` MCP = external-acknowledged wajib baca-balik. Restore fail-closed: baca diff yang gagal melempar error (bukan menganggap "identical"), dan `rm` yang gagal menghasilkan `skipped: remove failed: <code>` (bukan `(removed)`). Detail di [Memory & Sessions](memory-sessions.md).

## Dangerous Capabilities

Minicode **tidak menyediakan tool** untuk (terverifikasi di `src/tools/`):

- `git fetch`, `pull`, `clone` — tak ada tool git jaringan pembaca
- `git reset`, `amend`, `rebase`, `branch -D`, `stash drop`
- Eksekusi remote / deploy bawaan

Satu-satunya operasi jaringan git adalah `git_push` (gated capability: di ASK/AUTO modern langsung boleh tanpa prompt bila authorized; profil legacy `readonly`/`plan`/`allowlist` menolak; sub-agent tidak mendapatkannya). Tool ini memakai hardening `GIT_SAFE_BASE`; di `EXECUTE` dengan akses penuh (`ASK`/`AUTO`/`unrestricted`) ia menerima kredensial git sempit (lihat §Mode dan akses).

Tool git-write lain yang **gated capability** seperti `git_commit`: `git_restore` dan `git_checkout` (v7.38). Keduanya sengaja SEMPIT — satu `path`, tanpa branch switching / `--force` / hapus ref; argumen dibangun sebagai argv array dan lewat `runGit` yang menetralkan hook/filter repo, dengan fail-closed untuk path sensitif/owned-state. `git_checkout` hanya path-restore (`git checkout -- <path>`), bukan switch branch.

Catatan jujur: operasi lain tetap BISA diketik lewat `bash` (di ASK/AUTO modern shell host penuh dengan hard-deny bash-guard; non-hard-deny elevated di ASK dan diloloskan di AUTO; WorkMode `DISCUSS` tetap read-only + jail). `git` via bash menjalankan konfigurasi repo apa adanya (hook/filter/driver milik repo). Tool baca `git_*` dinetralkan; `git_push` menetralkan hook/filter via `GIT_SAFE_BASE`; `git_commit` menolak sebelum staging bila filter Git terkonfigurasi. Di repo tak-terpercaya, utamakan tool baca dan tinjau konfigurasi sebelum memakai Git manual.

## Limitations

- **Repo hooks/filter/driver:** `git` via bash mengeksekusinya (semantik stock-git); tool baca `git_*` menetralkan filter, sedangkan `git_commit` menolak bila menemukan filter terkonfigurasi.
- **Bash arbitrer:** guard adalah analisis statis; substitusi dinamis (`$(curl …)`) butuh sandbox OS/docker untuk isolasi nyata.
- **Efek eksternal MCP:** setelah terjadi, tak bisa dibatalkan dari sini.
- **Provider/network:** data melewati provider pilihan Anda; Minicode tak menambahkan transmisi sendiri.
- **Perilaku model:** pemilihan tool, klaim sukses, dan kepatuhan intent adalah sifat model — orkestrasi menjamin bukti dan batas, bukan kebijaksanaan.
- **Server LSP:** di-spawn dari perintah di config Anda; hanya daftarkan server yang Anda percaya.
- **Repo tak-terpercaya:** perlakukan seperti menjalankan `git`/`bash` manual di sana — karena memang itu yang terjadi di balik tool.

## Security Contact

Belum ada kontak keamanan privat. Laporkan masalah via [GitHub Issues](https://github.com/minilabs-id/minicode/issues) **tanpa menyertakan kredensial, token, atau data sensitif** — cukup langkah reproduksi minimal + output `minicode doctor`.

## Lanjut

- [Keamanan](security.md) — rantai eksekusi, trust boundary, dan limitasi dalam satu halaman.
- [Policy & Sandbox](policy-sandbox.md) — mode, tool access policy, dan detail guard.
- [Kontrak Terminal](TERMINAL_CONTRACT.md) — kenapa warna di-gate TTY.
- [Otomasi & CI](exec.md) — batasan agent di CI (fail-closed non-TTY).
