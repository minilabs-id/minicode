# Memilih Mode

Tiga sumbu terpisah menentukan apa yang bisa/tidak bisa dilakukan agent:

1. **WorkMode** (operating mode) — *bagaimana* agent bekerja: `DISCUSS` (investigasi & perencanaan read-only) atau `BUILD` (implementasi).
2. **PermissionMode** (persetujuan) — *apakah* butuh izin manusia: `ASK` (default, diawasi) atau `AUTO` (otonom).
3. **Tool Access Policy** — *apa* yang tersedia (scope, MCP/LSP terkonfigurasi, tool gated).

**Akses dasar ASK dan AUTO sama-sama penuh (full-unrestricted).** Di `BUILD` (`EXECUTE`), shell berjalan di host dengan kepercayaan penuh, tool file/pencarian/Git/LSP dapat memakai path absolut atau relatif `..` ke repo/folder lain tanpa grant root, kredensial git sempit (`GH_TOKEN`/`GITHUB_TOKEN`/`SSH_AUTH_SOCK`) diteruskan, dan install `agent-browser` bukan gerbang terpisah. Bedanya hanya **persetujuan untuk aksi elevated**:

- **Aksi normal** (baca/tulis/edit/bash di dalam workspace, tool gated yang authorized seperti `git_commit`, `git_push`, `delegate_task`, MCP terdaftar) langsung boleh di **ASK** maupun **AUTO**.
- **Aksi elevated** (path di luar workspace atau root tambahan, alias root tambahan, perintah yang diblok bash-guard non-hard-deny, allowlist miss, install `agent-browser`) **meminta izin di ASK** (allow sekali/always per aksi+args/path) dan **langsung boleh di AUTO**.

**Hard-deny tetap tidak bisa di-approve di ASK maupun AUTO:**

- File sensitif menurut `SENSITIVE_RE` di `src/policy/jail.ts` (`.env*`, `.ssh/`, private key, kredensial cloud/git, `.minicode/auth.json`, `daemon-endpoint.json`, `daemon-lease.json`, `mcp-schema-pins.json`, dll).
- Tulis `.minicode/hooks/**`.
- Tulis state kritis `.minicode/` (journal, DB sesi, checkpoint, rewind, `.trash/`).
- `code_run` tanpa backend sandbox (`os`/`docker`).
- Alasan bash-guard yang melindungi rahasia/akses sistem atau tidak bisa dipastikan statis: sensitive file access, link ke file sensitif/owned state, env dump, credential env reference, upload file/variabel ke jaringan, reader wildcard/command substitution/target env expansion, redirect target dengan ekspansi env/shell/command/tilde, registry hive export, shadow copy credential access, directory services tool.

**WorkMode `DISCUSS`** tetap ceiling read-only + jail workspace, apa pun PermissionMode-nya: tulis/eksekusi ditolak dan path di luar workspace tetap dijail.

Detail teknis ada di [Policy & Sandbox](policy-sandbox.md).

## Kalau tujuan Anda X → gunakan Y

| Saya ingin… | Gunakan | Karena |
|---|---|---|
| Memahami repo / merencanakan tanpa mutasi | `--work-mode DISCUSS` | Ceiling read-only + jail workspace; tulis/bash/commit/delegasi eksekusi ditolak di gerbang |
| Minta agen membuat perubahan | `--work-mode BUILD` (default `ASK`) | Aksi normal/gated langsung jalan; aksi elevated (path luar, extra root, bash-guard/allowlist, install browser) meminta izin; hard-deny tetap berlaku |
| Mengawasi aksi berisiko | `--work-mode BUILD` (default `ASK`) | Default sudah meminta izin untuk aksi elevated; jawab `always` hanya untuk aksi/path/args yang sudah dinilai |
| Otomasi/CI tanpa manusia | `--work-mode BUILD --auto` (atau default `DISCUSS` untuk baca) | Otonom tanpa prompt yang bisa menggantung; `ask_user` headless ditolak dan diarahkan ke `submit_result.blocked_on_user`; MCP tak-terkonfigurasi deny |
| Otonom penuh di mesin sendiri | `--work-mode BUILD --auto` + `--sandbox docker` (atau OS) + `--budget` | Tanpa prompt, tetapi hard-deny sensitif/hooks/state kritis tetap; sandbox memberi isolasi nyata untuk eksekusi |
| Akses penuh dengan pengawasan | `--work-mode BUILD --ask` | Akses dasar sudah penuh; setiap aksi elevated meminta persetujuan manusia |

## Rule of thumb

1. **Sesi baru mulai di `DISCUSS`+`ASK`** untuk investigasi dan perencanaan read-only tanpa menyentuh file atau git; pilih `BUILD` secara eksplisit saat ingin implementasi. `AUTO` dipilih lewat `--auto`, `/mode auto`, atau `Shift+Tab` (profil legacy `--allow-all`/`-y` dan `/unrestric on` juga memetakan ke `AUTO`). `ASK` mengatur persetujuan dan tidak mengubah ceiling WorkMode.
2. **ASK untuk wilayah asing** — repo orang, perintah di luar workspace yang belum Anda pahami. Jawab `always` hanya untuk aksi/path/args spesifik yang sudah Anda nilai. Aksi normal di dalam workspace tidak ditanya.
3. **AUTO bukan "tanpa batas"** — hard-deny tetap menolak rahasia, hook, state kritis, `code_run` tanpa sandbox, dan pola bash-guard yang melindungi rahasia/akses sistem. Kapabilitas tidak terotorisasi (MCP tak-terkonfigurasi, tool tak dikenal) di-deny dengan alasan. `ask_user` adalah kanal pertanyaan operator, tersedia di ASK/AUTO bila operator interaktif terhubung (maks 5 per turn); headless ditolak dan diarahkan ke `submit_result.blocked_on_user`.
4. **Tool gated berjalan tanpa prompt di ASK maupun AUTO** selama terotorisasi: `git_commit`, `git_push`, `git_restore`, `git_checkout`, `lsp_rename`, `lsp_code_action`, `delegate_task`, dan MCP terdaftar. Di ASK, `delegate_task` tidak dipaksa `explore`; anak mengikuti WorkMode induk.
5. **Profil legacy hanya internal/kompatibilitas**: `readonly`/`plan`/`allowlist` dinormalisasi ke `ASK`, `allow-all`/`unrestricted` ke `AUTO`. Flag `--allow-all`/`--allowlist` adalah profil akses warisan (deprecated), bukan sumbu persetujuan. Perintah TUI tersembunyi `/unrestric [on|off]` kini sekadar alias: `on` → `AUTO`, `off` → `ASK`. Tidak ada lagi mode `UNRESTRICTED` khusus di UI/CLI.

## Tradeoff yang jujur

- Semakin otonom → semakin cepat, semakin besar blast radius bila model salah paham. Di ASK/AUTO modern, model dapat menjangkau file di luar workspace dan menjalankan shell host; **tidak ada lagi pagar workspace diam-diam untuk membatasinya**. Gunakan `DISCUSS`, `ASK`, sandbox, dan WorkMode secara sadar.
- Hard-deny bukan sandbox: bash-guard adalah analisis statis atas bahasa Turing-complete. Kode arbitrer (mis. `node script.js`) bisa menulis file sensitif atau hooks lewat `fs` langsung; `MINICODE_HOOKS=1` tetap keputusan operator. Untuk isolasi nyata gunakan `--sandbox docker`/OS.
- Teks eksternal tetap tidak terpercaya; hard-deny tidak membuat model lebih bijak — ia hanya membatasi apa yang boleh terjadi.
- Ganti mode kapan pun: flag saat start, `Tab`/`Shift+Tab`, atau `/mode` saat TUI berjalan.

## Lanjut

- [Keamanan](security.md) — apa yang ditegakkan tiap lapisan.
- [Policy & Sandbox](policy-sandbox.md) — tabel semantik presisi + bukti guard.
- [Otomasi & CI](exec.md) — batasan headless.
- [CLI](cli.md) — referensi flag WorkMode/PermissionMode.
