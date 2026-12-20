# CLI — Mode & Flags

Semua cara menjalankan Minicode: interaktif, sekali jalan, pipe, dan otomasi CI — plus flags dan environment.

## Mode

| Perintah | Fungsi |
|---|---|
| `minicode` | Mode interaktif (TUI fullscreen) + wizard bila belum ada provider |
| `minicode "prompt"` | Sekali jalan (headless) |
| `echo "prompt" \| minicode` | Via pipe |
| `minicode exec [--json] [--auto-continue] [--max-turns <n>] "prompt"` | Headless CI — event JSONL + baris `{"type":"summary"}` di stdout |
| `minicode acp` | Server JSON-RPC stdio untuk IDE (subset minimal: initialize/run/cancel/shutdown) |
| `minicode daemon <start\|status\|stop\|issue\|sessions>` | Daemon lokal: host proses, status, hentikan, terbitkan perintah, daftar sesi anak |
| `minicode --interactive` | Paksa TUI interaktif |
| `minicode --provider <id> "prompt"` | Paksa provider agnostik tanpa ubah config (atau `provider::model`) |
| `minicode config add --baseUrl <url> --apiKey <key>` | Tambah provider LLM |
| `minicode config mcp add <id> --command <cmd> --args "<a1,a2>"` | Daftarkan MCP server stdio |
| `minicode config mcp add <id> --url <https://…>` | Daftarkan MCP server HTTP |
| `minicode config lsp add <ext> --command <cmd> --args "<a1,a2>"` | Daftarkan LSP server |
| `minicode pricing status\|sync\|show <model>\|clear` | Tabel harga estimasi biaya |
| `minicode skills list` | Daftar skill terpasang |
| `minicode sessions list` | Riwayat sesi |
| `minicode sessions rename <id> <nama>` | Ganti nama sesi (nama yang tampil di daftar/pemilih sesi dan dikirim ke model) |
| `minicode memory status [--json]` | Statistik vector RAG (rows, size, hit-rate) |
| `minicode memory reconcile [--json] [--cwd PATH]` | Samakan `vector.db` ↔ `.minicode/MEMORY.md` (adopsi entri vector-only, tambah baris file-only, bersihkan baris superseded; hierarki `MEMORY.md` root/`CLAUDE.md` tak disentuh) |
| `minicode doctor [--json]` | Diagnosis lokal |
| `minicode mcp serve` | Ekspos minicode sebagai MCP server |
| `minicode openwork [inventory\|context\|export\|merge]` | Baca, susun konteks, ekspor, atau deduplikasi pekerjaan lintas sesi; aksi tidak menjalankan task |

Subcommand di-route di `cli/router.ts` (`stats`, `sessions`, `mcp`, `config`, `skills`, `providers`/`models`/`sync`, `pricing`, `exec`, `daemon`, `memory`, `doctor`, `acp`, `openwork`).

## Flags

| Flag | Deskripsi |
|---|---|
| `--verbose` | Tampilkan reasoning & usage |
| `--verify` | Auto-verify + self-heal (detect: typecheck → lint → test; tsconfig hanya bila tak ada script) |
| `--sandbox docker` | Bash di container ephemeral (`--network none`) |
| `--sandbox none` | Matikan sandbox otomatis (opt-out sadar) |
| `--sandbox os` | Paksa OS-native (bwrap/seatbelt). Sudah otomatis bila tersedia |
| `--ratelimit <rpm>` | Batas request LLM per menit |
| `--budget <usd>` | Batas biaya sesi; warn 80%, exit/break bila lewat; cost tak dikenal + pemakaian = over (fail-closed default) |
| `--budget-strict` | Penegasan eksplisit fail-closed di atas (back-compat) |
| `--tool-scope <s>` | `full` (default) \| `explore` = subset read-only 17 tool |
| `--allowlist` | Profil akses warisan/deprecated: mengaktifkan `restrictBash`; di ASK miss allowlist menjadi elevated (prompt), di AUTO shell tidak dibatasi allowlist |
| `--ask` | **ASK (default)**: akses dasar penuh. Aksi normal/gated langsung boleh; hanya aksi elevated (path luar/extra root, bash-guard non-hard-deny, allowlist miss, install `agent-browser`) yang meminta izin |
| `--auto` | **AUTO**: akses penuh otonom; aksi normal/gated/elevated langsung jalan, hard-deny tetap menolak. Saling eksklusif dengan `--ask` |
| `-y, --allow-all` | Profil akses warisan/deprecated; tidak menambah mode pengawasan — ASK/AUTO sudah berjalan di atas akses dasar penuh. Hard-deny tetap berlaku |
| `--model <name>` | Override model (`providerId::model` paksa provider) |
| `--provider <id>` | Paksa provider id agnostik |
| `--resume <id>` | Lanjutkan history yang tersimpan; setelah kompaksi, bagian lama dapat berupa ringkasan + tail. Permission tersimpan dinormalisasi ke ASK/AUTO saat dipulihkan (profil legacy `readonly`/`plan`/`allowlist` → `ASK`, `allow-all`/`unrestricted` → `AUTO`) |
| `--timeout <ms>` | Watchdog inaktivitas per prompt (default 3600000 = 1 jam; `0` = Infinity; jalur `exec` tetap 15 menit). Batas waktu kalender keras tersedia lewat `--wall-timeout`. Sesi yang idle tidak menghabiskan deadline prompt berikutnya. |
| `--cwd <path>` | Workspace root untuk tool file & jail |
| `--allow-local-config` | Percayai `.minicode/config.json` + allowlist lokal (default: diabaikan) |
| `--max-steps <n>` | Batas langkah tool (default 200; angka 600 adalah hard-cap langkah sub-agent, bukan default global) |
| `--context-window <n>` | Ukuran jendela konteks (token) |
| `--session <id>` | ID sesi (default random, disanitasi) |
| `--work-mode <m>` | `DISCUSS` \| `BUILD` (default: `DISCUSS`). **Work Mode**: `DISCUSS` = investigasi & perencanaan read-only + jail, `BUILD` = implementasi. Persetujuan hanya `AUTO`/`ASK` (default `ASK`): keduanya berakses dasar penuh; `ASK` minta izin hanya untuk aksi elevated, `AUTO` otonom lewat `--auto`; hard-deny (sensitif/hooks/state kritis/`code_run` tanpa sandbox) tetap. Lihat [TUI](repl.md) untuk `/mode` |
| `--enable-scheduler` | Opt-in scheduler otonom (default **off**). Tanpa flag ini, scheduler tidak dibangun sama sekali dan `/scheduler` menjawab "not enabled". Eksekusi manual saja lewat `/scheduler run` — tidak ada timer; turn otonom bersifat read-only. Lihat `/scheduler status` dan `/scheduler stop` |
| `--runtime <mode>` | `off` (default) \| `constructed` \| `owned`. Arsitektur eksekusi: `off` = perilaku sekarang, tak berubah; `constructed` = runtime + jurnal durable dibangun, turn masih jalan jalur lama; `owned` = setiap turn di-admit lewat runtime (kernel + jurnal durable) dan admission yang ditolak menjalankan tak apa pun. Nilai tak dikenal = `off` |

Tanpa flag, MiniCode memakai `providers[].contextWindows` dari konfigurasi.
Jika model/gateway tidak punya metadata itu, MiniCode memakai fallback
131.072 token (128K), sama untuk model tak dikenal maupun alias router
(`auto`/`best`/...), lalu memberi peringatan saat sesi mulai. Gunakan
batas model yang tepat pada config atau flag; batas yang terlalu kecil memicu
kompaksi dini, sedangkan batas yang terlalu besar berisiko ditolak provider.
Batas berubah otomatis saat `/model` mengganti model. MiniCode juga membatasi
keluaran stream berdasarkan ruang tersisa setelah system prompt, tools, dan
riwayat dihitung.

Di TUI, **Tab** meng-toggle Work Mode (`Discuss` ↔ `Build`) dan **Shift+Tab** meng-toggle Permission Mode (`Auto` ↔ `Ask`), sedangkan `/mode` mengubah keduanya secara eksplisit. Footer menampilkan Work Mode di kiri dan Permission Mode berwarna cyan di kanan dekat indikator konteks. Chat terpusat pada kolom tengah tanpa sidebar kanan (rincian tata letak, composer, dropdown overlay, paste, dan pintasan keyboard lihat [TUI](repl.md) dan [Kontrak Terminal](TERMINAL_CONTRACT.md)); `/update` hanya tersedia di TUI interaktif (non-TTY fail-closed).

## Kapan memakai apa

| Tujuan | Pakai |
|---|---|
| Memahami repo / menyusun rencana tanpa perubahan | Default (`DISCUSS` + `ASK`) — investigasi & perencanaan read-only |
| Meminta perubahan | `--work-mode BUILD` (default `ASK`) — aksi normal/gated langsung boleh; aksi elevated meminta izin; tambahkan `--auto` untuk otonom penuh; hard-deny tetap berlaku |
| Repo asing / perintah belum dipahami | `--work-mode BUILD` (default `ASK`) atau `--ask`: aksi normal/gated langsung boleh; hanya aksi elevated (path luar, extra root, bash-guard/allowlist, install browser) yang meminta izin; jawab `always` hanya untuk aksi/path/args yang sudah dinilai |
| CI tanpa manusia | `exec --json` + `--budget`/`--max-steps`; dengan `--auto` tidak ada prompt yang menggantung (default `ASK` menolak elevasi headless), `ask_user` headless ditolak, MCP tak-terkonfigurasi deny |
| Otonom penuh di mesin sendiri | `--work-mode BUILD --auto`; isolasi tambahan `--sandbox docker` (atau OS) + `--budget`; hard-deny sensitif/hooks/state kritis tetap |
| Model mahal tak terkendali | `--budget 0.50` + `--budget-strict` + `pricing sync` |

Detail alasan tiap mode di [Memilih Mode](choosing-mode.md).

## Environment variables (ringkas)

Kepala tabel penuh ada di [Environment Variables](environment.md); yang paling sering dipakai:

| Variabel | Fungsi |
|---|---|
| `MINICODE_VERIFY_CMD` | Custom verify command |
| `MINICODE_SANDBOX` | `docker` \| `os` \| `none` |
| `MINICODE_SANDBOX_STRICT=1` | Tak pernah fallback host (default request eksplisit sudah fail-closed) |
| `MINICODE_SANDBOX_ALLOW_FALLBACK=1` | Izinkan fallback host secara eksplisit bila backend tak tersedia |
| `MINICODE_BUDGET_STRICT=1` | Sama dengan `--budget-strict` |
| `MINICODE_ALLOW_LOCAL_CONFIG=1` | Sama dengan `--allow-local-config` |
| `MINICODE_WORK_MODE` | `DISCUSS` / `BUILD` — WorkMode default (`PLAN` legacy → `DISCUSS`); precedence ada di [Environment Variables](environment.md) |
| `MINICODE_TOOL_SCOPE=explore` | Subset read-only |
| `MINICODE_GREP_ENGINE=js` | Paksa walker internal |
| `MINICODE_MEMORY_SCOPE` | `cwd` \| `global` \| `all` |
| `MINICODE_AUTO_MEMORY=0` | Matikan auto-simpan summary/snippet |
| `MINICODE_TELEMETRY=0` | Matikan `traces.jsonl` |
| `MINICODE_HOME` | Override home untuk DB lokal/global |
| `TAVILY_API_KEY` | Tavily web_search (bila kosong: rantai keyless Mwmbl → Bing RSS → Marginalia → Wikipedia; Firecrawl keyless hanya opt-in `MINICODE_ALLOW_FIRECRAWL_KEYLESS=1`) |
| `MINICODE_ALLOW_DDG=1` | Aktifkan fallback DDG HTML (default mati; DDG diblokir di Indonesia) |
| `NO_COLOR` | Matikan warna (menang atas TTY) |
| `MINICODE_COLOR=0` | Paksa monokrom (identik `NO_COLOR`) |
| `MINICODE_ASCII=1` | Glyph ASCII untuk konsol tanpa UTF-8 |
| `MINICODE_STATUSLINE=rich` | Spinner tampilkan token + biaya sesi |
| `MINICODE_MINIMIZE_ACTIVITY=0` | Tampilkan detail aktivitas per-tool (bukan ringkasan lipat); toggle fold tetap berlaku di chat |
| `MINICODE_SHOW_THINKING=1` | Tampilkan marker `+ thinking` di chat (default tersembunyi) |
| `MINICODE_ACTIVITY_PANEL` | Panel/fold aktivitas: default ON di TUI, `=0` mematikannya. Sidebar kanan memang sudah dihapus di v0.34, tetapi variabel ini masih menggerbang fold aktivitas |
| `MINICODE_SESSION_SUMMARY=0` | Matikan blok penutup sesi (model/mode/rincian tool/agent/token) |
| `MINICODE_STARTUP_PROGRESS=0` | Matikan baris progres startup |
| `MINICODE_SUB_AGENT_POOL_SIZE` | Slot sub-agent paralel (1..16, default 5) |
| `MINICODE_SUB_AGENT_TIMEOUT_MS` | Timeout per turn sub-agent (ms, default 3600000); ditimpa `timeoutMs` di `delegate_task` |
| `NO_UPDATE_CHECK=1` | Lewati pengecekan pembaruan saat startup |
| `MINICODE_AUTO_UPDATE=0\|false\|off` | Nonaktifkan pengecekan & pemasangan pembaruan otomatis |
| `CI=1` | Auto-update fail-closed: tanpa pemasangan, tanpa spawn updater |
| `MINICODE_AUTO_UPDATE_DONE=1` | Guard internal pada proses restart hasil `/update` (jangan diset manual) |

## Auto-update (v0.41)

Auto-update berlaku hanya untuk salinan ter-install (checkout source / `bun link`
tidak disentuh) dan memperbarui paket lewat **`bun update -g minicode-ai --latest --ignore-scripts`**
(fallback ke `bun add -g minicode-ai@latest --ignore-scripts` bila belum tercatat
di `bun.lock` global), tanpa menyentuh `npm`. Versi terpasang diverifikasi ulang
lewat `bun pm ls -g` sebelum restart; kegagalan mencoba rollback ke versi lama.
Sejak v0.41 kegagalan install menyebut **langkah & alasan** yang sudah diredaksi
(ANSI, token/kredensial, URL berkredensial dibuang; satu baris ≤300 char), bukan
pesan generik — batas redaksi hanya tiga kategori itu plus panjang/baris, bukan
pembersih rahasia umum. Runner mengeksekusi biner `bun` langsung tanpa shell
dengan timeout 60 dtk.

Slash command `/update` hanya tersedia di TUI interaktif: release alt-screen →
install via `bun` → spawn restart dengan `MINICODE_AUTO_UPDATE_DONE=1` → exit;
bila sudah latest/opt-out/gagal, terminal di-reacquire dan hasil ditampilkan. Jalur
non-TTY/one-shot/`exec`/pipe/ACP **fail-closed** — injeksi `withUpdate` absen,
perintah menjawab "not available", tak pernah spawn updater dari pipe/CI. Instruksi
manual: lihat [instalasi manual](getting-started.md). Lihat
[Environment](environment.md#auto-update-v041) untuk daftar opt-out.

## Config

Skema, contoh, scope global/lokal, dan lokasi seluruh data ada di [Config — File & Lokasi Data](config.md). Config lokal tetap diabaikan kecuali operator memilih `--allow-local-config` atau `MINICODE_ALLOW_LOCAL_CONFIG=1`.

## Anti-injeksi flag

`cli/args.ts` (`hasFlag`/`getArg`) berhenti di prompt word pertama: prompt `"review --allow-all"` tidak mengaktifkan flag. `--cwd`/value-flag setelah nama subcommand diparse per-subcommand agar tidak menembus boundary prompt. Flag tak dikenal atau flag ber-nilai yang kehilangan argumennya sebelum prompt (atau tanpa `--`) ditolak fail-closed dengan exit `2` (gunakan `--` bila prompt diawali `--`).

## Exit codes

| Kode | Arti |
|---|---|
| `0` | Sukses, atau help yang memang diminta |
| `1` | Gagal runtime: provider error, budget lewat, turn gagal, setup gagal |
| `2` | Salah pakai: argumen/nilai flag hilang atau malformed, flag tak dikenal sebelum prompt, subcommand bersarang asing |

Lookup yang gagal (provider/skill/sesi tak dikenal) = `1`: itu kegagalan operasi, bukan pemakaian. Skrip cukup cek `!= 0` untuk gagal; cek `== 2` untuk spesifik salah pakai.
