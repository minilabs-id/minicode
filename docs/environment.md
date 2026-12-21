# Environment Variables

Variabel yang paling menentukan perilaku (sisanya referensi di bawah):

- **Batas otonomi di mesin sendiri:** `MINICODE_SANDBOX` + `MINICODE_SANDBOX_STRICT=1` (tolak bash bila isolasi tak ada) + `MINICODE_BUDGET_STRICT=1` (cost tak dikenal = over budget).
- **Privasi/minim jejak:** `MINICODE_TELEMETRY=0` (tanpa traces), `MINICODE_AUTO_MEMORY=0` (tanpa auto-simpan memori).
- **CI/otomasi:** `CI=1` → auto-update fail-closed (tanpa pemasangan, tanpa spawn updater); lihat v0.41.
- **Repo asing:** JANGAN set `MINICODE_ALLOW_LOCAL_CONFIG=1` kecuali workspace milik Anda.
- **Konsol lawas/aksesibilitas:** `MINICODE_ASCII=1`, `MINICODE_A11Y=1`, `MINICODE_BELL=0`, `NO_COLOR`, `MINICODE_COLOR=0`.

## Runtime & limits

| Variabel | Fungsi |
|---|---|
| `MINICODE_TIMEOUT_MS` | Default timeout (ms) bila `--timeout` tidak diset; `0` = Infinity. Ini batas **total** satu prompt (default 1 jam untuk sesi interaktif) |
| `MINICODE_WALL_TIMEOUT_MS` | Batas keras waktu kalender opsional (`--wall-timeout`, ms) di luar watchdog inaktivitas |
| `MINICODE_DEBUG` | `1` → tampilkan stack trace lengkap saat proses gagal fatal (default: hanya satu baris sebabnya) |
| `NO_UPDATE_CHECK` | `1` → lewati pemeriksaan pembaruan saat startup (dihormati sejak v0.41) |
| `MINICODE_AUTO_UPDATE` | `0`/`false`/`off` → nonaktifkan pemeriksaan dan pemasangan pembaruan otomatis; nilai lain = aktif |
| `CI` | `1` → perlakukan sebagai CI: auto-update fail-closed (tanpa pemasangan, tanpa spawn updater) — lihat v0.41 |
| `MINICODE_AUTO_UPDATE_DONE` | Guard internal: `1` ditetapkan pada proses restart hasil `/update` agar tidak memicu pemeriksaan/install berulang (loop). Jangan diset manual |
| `MINICODE_PERMISSION` | `allowlist` → aktifkan kebijakan bash allowlist warisan (`restrictBash`); bukan mode persetujuan (PermissionMode tetap ASK/AUTO) |
| `MINICODE_TOOL_SCOPE` | `explore` → subset read-only 17 tool (sama `--tool-scope explore`) |
| `MINICODE_WORK_MODE` | `DISCUSS` \| `BUILD` → operating mode (sama `--work-mode`; default `DISCUSS`; `BUILD` dipetakan ke `EXECUTE` internal; flag menang atas env; nilai tak dikenal gagal ke `DISCUSS` dengan peringatan) |
| `MINICODE_HOOKS` | `1` → jalankan hook `pre/post-run` dari `~/.minicode/hooks/*.js` & `.minicode/hooks/*.js` (konteks di env `MINICODE_HOOK_CTX`; env hook disanitasi tanpa secret; dilewati bila sesi dibatalkan). Sejak I6 juga menjalankan hook **per-tool** `tool-pre-<tool>.js`/`tool-post-<tool>.js` atau `-all` (payload JSON di stdin: `tool_name`/`tool_input`/`result`; exit 2 = blokir untuk pre, tambah alasan untuk post; timeout 10 dtk; hanya WorkMode `EXECUTE`) |
| `MINICODE_HOOKS_FAIL_CLOSED` | `1`/`true`/`yes` → timeout atau gagal-start hook `tool-pre` memblokir **tool call itu saja** (alasan sampai ke model; turn tetap lanjut, model bisa memakai cara lain). Default: fail-open + notice `[hooks] ... timeout (fail-open, non-blocking)` |
| `MINICODE_SESSION_TTL_DAYS` | TTL sesi (default 30; `0` = selamanya) |
| `MINICODE_REWIND_DRAFT` | Internal handoff `/undo`: `1` → TUI memuat prompt target dari record rewind ke composer cabang |
| `MINICODE_REWIND_NOTICE` | Internal handoff `/undo`/`/redo`: notice base64 yang ditampilkan sekali di transkrip sesi anak |
| `MINICODE_SKIP_ACTIVE_REWIND` | Internal: `1` → lewati pengalihan otomatis ke cabang rewind aktif saat startup sesi (dibersihkan setelah dibaca) |
| `MINICODE_SUB_AGENT_TIMEOUT_MS` | Timeout default per turn sub-agent (ms, finite >0; default 3600000 / 1 jam). Bisa ditimpa per delegasi lewat argumen `timeoutMs` pada `delegate_task` |
| `MINICODE_SUB_AGENT_POOL_SIZE` | Jumlah slot eksekusi sub-agent paralel (1..16, default 5). Naikkan bila sering menjalankan fan-out lebih banyak sekaligus |
| `MINICODE_SUBAGENT_LLM_TITLE` | `1` → aktifkan panggilan LLM paralel singkat untuk membuat judul sub-agent `delegate_task` yang tidak diberi `name`; default mati (memakai ringkasan deterministik dari `prompt`) |
| `MINICODE_REWIND_LOCK_MAX_AGE_MS` | Batas usia lock `operation.lock` rewind sebelum dianggap stale (default 600000 ms / 10 menit). Operator bisa memperpanjang bila rewind sering terputus di mesin lambat |
| `MINICODE_BOOT_ID` | Penanda boot mesin untuk validasi lock rewind lintas restart. Bila tidak diset, diturunkan dari `hostname` + `Date.now() - os.uptime()`; set eksplisit untuk determinisme saat clock NTP bergeser |
| `MINICODE_HOME` | Override home untuk DB lokal/global (sessions + vector); default `~` |
| `MINICODE_TOKENIZERS` | `0`/`off` → nonaktifkan unduh tokenizer presisi on-demand dari HuggingFace (fallback estimator densitas). Default: aktif untuk model open (deepseek/qwen/mistral/gemma/phi); vocab di-cache di `~/.minicode/tokenizers/`, tak diunduh ulang |
| `MINICODE_TELEMETRY` | `0`/`false`/`off` → matikan penulisan traces.jsonl |
| `MINICODE_VERIFY_CMD` | Custom verify command (ganti `detectVerifyCommand`) |
| `MINICODE_ACE_ENABLED` | `0`/`false`/`off`/`no` → nonaktifkan ACE-Lite consequence engine (rollback instan ke baseline murni, tanpa self-heal loop). Default `true`. Hard-safety/tamper-guard & permission policy TETAP aktif — sakelar ini hanya mematikan evaluasi consequence, bukan batas keamanan |
| `MINICODE_BASH_ALLOWLIST` | Kustom allowlist bash (koma-pisah). Mengganti **seluruh** daftar narrow bawaan — penambahan bawaan (mis. `tree`/`du`/`df`/`date`/`uname`) tak ikut dipakai bila env ini aktif; sertakan sendiri polanya. Menang atas `bashAllowlist` di config |
| `MINICODE_IMAGE_AUTORESIZE` | `0` → nonaktifkan downscale otomatis `read_image` (gambar kebesaran langsung ditolak; default aktif memakai `Bun.Image`) |
| `MINICODE_GATE_DENIAL_WINDOW` | Ukuran jendela hasil-tool untuk deteksi gate denial berulang (default 20; `0` → deteksi dimatikan) |
| `MINICODE_VISION_DISABLE` | `1` → model dianggap buta gambar: `read_image({binary:true})` jatuh ke data URL teks dan MCP image tetap dikirim sebagai teks |
| `MINICODE_VISION_MAX_BYTES` | Batas byte gambar binary yang dikirim ke provider (default 1048576). Lebih besar → tolak/auto-resize |
| `MINICODE_VISION_MAX_SIDE` | Batas sisi gambar (px) untuk guard patch (default 8000) |
| `MINICODE_VISION_MAX_PATCHES` | Batas patch 32px (OpenAI; default 30000, Anthropic tak terbatas). Berguna untuk gateway yang menolak lebih awal |
| `MINICODE_BLOB_MAX_BYTES_PER_SESSION` | Kuota byte sidecar gambar per sesi (default 33554432 / 32 MB; `0` = nonaktif). Gambar baru yang melebihi kuota menjadi descriptor; gambar lama tidak dihapus/ditulis ulang |
| `MINICODE_EARLY_MICROCOMPACT` | Ambang token (>= 64000) untuk memangkas hasil tool lama **sebelum** tekanan jendela. Default nonaktif; hanya memangkas isi tool, bukan kompaksi penuh, dan tanpa notice transkrip |
| `MINICODE_LOOP_GUARD_OFF` | `1` → lewati pra-cek LOOP_GUARD untuk polling sah yang memang berulang. Guard lain (permission, verifikasi) tetap aktif |
| `MINICODE_DAEMON_TUI` | `0` → paksa CLI TUI berjalan standalone tanpa terhubung ke daemon ter-host (opt-out sementara arsitektur single-engine) |
| `MINICODE_DAEMON_IDLE_MS` | Override timeout idle (ms) proses `minicode daemon start` sebelum auto-reap saat 0 klien & 0 turn; `0` menonaktifkan auto-reap (default spawn otomatis: 20000 / 20 detik; manual: 1800000 / 30 menit) |
| `MINICODE_DAEMON_WORK_IDLE_MS` | Rilis language server berbasis kerja (ms) di daemon yang tetap hidup: setelah tidak ada turn/background job/scheduler/approval selama nilai ini, proses LSP dilepas (spawn ulang otomatis saat berkas berikutnya disentuh). Default 120000 (2 menit); `0` menonaktifkan. Flag setara: `--work-idle-ms` |
| `MINICODE_CLI_ENTRY` | Path eksplisit entrypoint CLI (`cli/index.ts`) untuk spawn proses `minicode daemon start` oleh launcher CLI maupun Desktop (diutamakan di atas resolusi repositori/bundle/`PATH`) |

## Auto-update (v0.41)

Kegagalan install auto-update kini menyebut **langkah & alasan** yang sudah
diredaksi, bukan pesan generik. Redaksi membuang sekuens ANSI, token/kredensial,
dan URL yang memuat kredensial, lalu memotong hasil menjadi **satu baris ≤300
char**. **Batas redaksi hanya tiga kategori itu plus panjang/baris** — bukan
pembersih rahasia umum; teks diagnostik ini untuk manusia, bukan untuk dimasukkan
kembali ke prompt/model.

Opt-out yang dihormati: `NO_UPDATE_CHECK=1`, `MINICODE_AUTO_UPDATE=0|false|off`,
dan `CI=1`. Guard internal `MINICODE_AUTO_UPDATE_DONE=1` menandai proses restart
hasil update agar tidak memicu pemeriksaan/install berulang (loop).

Instruksi manual: lihat [instalasi manual](getting-started.md).

Runner menjalankan `bun` langsung tanpa shell dengan timeout 60 dtk (`bun update -g minicode-ai --latest --ignore-scripts`, fallback ke `bun add -g minicode-ai@latest --ignore-scripts` bila belum ada di `bun.lock` global); `npm` tidak pernah dijalankan. Slash command `/update` hanya ada di TUI interaktif; non-TTY/one-shot/ACP menjawab "not available" tanpa spawn updater.

## Bahasa, diagnosis & kunci

| Variabel | Fungsi |
|---|---|
| `MINICODE_LANG` | `en`/`id` → bahasa UI (prioritas lengkap di kontrak terminal §i18n: `/lang` > env ini > state.json > locale OS > en) |
| `MINICODE_DEBUG_BUS` | `1` → cetak satu baris diagnosis event bus per turn ke stderr (`src/ui/runtime/bus-debug.ts`; diagnostik saja, bukan perilaku) |
| `MINICODE_DEBUG_STARTUP` | `1` → cetak durasi tiap tahap setup sesi ke stderr (diagnosis startup lambat; diagnostik saja, bukan perilaku) |
| `MINICODE_DEBUG_PERF` | `1` → aktifkan timer ringan di jalur komputasi/persistensi (`src/lib/perf-debug.ts`): agregat count/p50/p95 lewat `perfReport()`, diagnostik saja, tanpa mengubah kompaksi/durabilitas |
| `MINICODE_DESKTOP_METRICS` | `1`/`true` → catat metrik Desktop (`boot_ms`, `peek_ms` + pecahan, `spawn_reason`, `phase_transition`) sebagai JSONL di `<MINICODE_HOME|~>/.minicode/desktop-metrics.jsonl`; default mati, diagnostik saja, tidak mengubah jalur boot |
| `MINICODE_MINIMIZE_ANSWER` | `1` → minimize section jawaban model (default: tidak minimize). Hanya berefek di TTY dan bila bukan `--verbose` |
| `MINICODE_KEYSTORE_DISABLE` | `1` → matikan keystore OS seluruhnya (jatuh ke penyimpanan file; untuk CI/headless yang tak punya keychain/DPAPI) |
| `MINICODE_KEYSTORE_FORCE_DPAPI` | `1`/`true` → paksa jalur DPAPI/Windows walau di non-Windows (khusus test portabilitas; bukan konfigurasi produksi) |
| `MINICODE_MINIMIZE_TOOL` | Di TUI section tool minimize default (setara `1`); set ke nilai selain `1` (mis. `0`) → tampilkan penuh |

> **Catatan v0.35 — label aktivitas tool:** `MINICODE_LANG`/`/lang` mengatur
> bahasa UI dan narasi/jawaban model, tetapi **bukan** label aktivitas `› …`.
> Khusus label itu, **locale OS** (`Intl`, id/en) yang menang di semua
> permukaan — TUI, one-shot/`exec`, dan ACP via `src/ui/assistant/simple.ts` —
> demi kosakata tool yang konsisten lintas permukaan. Tidak ada variabel env
> untuk mengganti perilaku ini; lihat `TERMINAL_CONTRACT.md` entri v0.35.

## Sandbox

| Variabel | Fungsi |
|---|---|
| `MINICODE_SANDBOX` | `docker` \| `os` (alias `bwrap`/`seatbelt`) \| `none` |
| `MINICODE_SANDBOX_STRICT` | `1` → tak pernah fallback host (redundan dengan default fail-closed untuk request eksplisit, tetap dihormati) |
| `MINICODE_SANDBOX_ALLOW_FALLBACK` | `1` → satu-satunya jalan fallback host yang sadar bila backend tak tersedia |
| `MINICODE_SANDBOX_IMAGE` | Image Docker (default `node:22-alpine` — hanya bawa node; python butuh image sendiri) |
| `MINICODE_SANDBOX_MEMORY` | Memory cap (default `512m`) |
| `MINICODE_GREP_ENGINE` | `js` → paksa walker internal, jangan pakai ripgrep |

## Provider & memory

| Variabel | Fungsi |
|---|---|
| `MINICODE_PROVIDER_ORDER` | Urutkan provider agnostik tanpa edit config: `openai,anthropic,deepseek` |
| `MINICODE_EMBED_MODEL` | Model embedding untuk memory/vector (default `text-embedding-3-small`) |
| `MINICODE_COMPACT_KEEP_TURNS` | Override keepRecentTurns kompaksi (bilangan ≥1; invalid → default kernel + warn) |
| `MINICODE_MICROCOMPACT` | `0` → matikan pemangkasan isi hasil tool lama (lapisan termurah sebelum kompaksi penuh). Default aktif; matikan bila sesi butuh seluruh output tool verbatim |
| `MINICODE_PROMPT_CACHE` | `0` → matikan prompt caching (`cache_control: ephemeral` Anthropic). Default aktif; kill-switch runtime bila gateway menolak header cache atau untuk diagnostik hit-rate (berpasangan dengan metrik cache di ringkasan sesi/`/status`) |
| `MINICODE_CONTEXT_PROBE` | `0` → matikan eskalasi adaptif jendela konteks (probe reaktif setelah overflow terverifikasi). Default aktif; probe juga dibatasi anggaran per-model/per-proses terlepas dari nilai ini |
| `MINICODE_MEMORY_SCOPE` | Scope baca memory: `cwd` (default) \| `global` \| `all` (gabung, tanpa silent shadowing) |
| `MINICODE_AUTO_MEMORY` | `0` → matikan auto-simpan summary/snippet ke memory (opt-out) |
| `MINICODE_READ_VOLUME_GUARD` | `1` → aktifkan peringatan sekali per turn saat volume baca (char hasil tool) melewati ambang — penanda "banyak dibaca tanpa kompaksi" (risiko degradasi working-memory, bukan jendela token); default nonaktif |
| `MINICODE_REPOMAP` | `regex` → paksa repo-map regex (skip LSP) |
| `TAVILY_API_KEY` | API key untuk Tavily web_search (fallback keyless Firecrawl/Mwmbl/Marginalia bila kosong) |
| `BRAVE_API_KEY` | API key Brave Search (fallback kedua setelah Tavily) |
| `MINICODE_ALLOW_DDG` | `1` → aktifkan fallback DDG HTML. Default mati karena DuckDuckGo diblokir di Indonesia |
| `MINICODE_ALLOW_FIRECRAWL_KEYLESS` | `1` → aktifkan fallback Firecrawl keyless (opt-in; default mati karena sering 403/429 untuk IP datacenter/VPN) |

## Budget & config

| Variabel | Fungsi |
|---|---|
| `MINICODE_BUDGET_STRICT` | `1` → penegasan eksplisit fail-closed (cost tak dikenal + pemakaian = over; kini juga default `--budget`) |
| `MINICODE_MAX_TURNS` | Batas keras maksimum jumlah turn per sesi (termasuk carry-forward lintas `--resume`; bilangan ≥1) |
| `MINICODE_AUTO_CONTINUE` | `1` → pada `exec`, saat turn berakhir `max_steps_exceeded`, lanjutkan turn pada sesi yang sama (progres parsial sudah durable) alih-alih gagal; dibatasi `--max-turns` (default 3) |
| `MINICODE_ALLOW_LOCAL_CONFIG` | `1` → percayai config lokal workspace (default: diabaikan) |
| `MINICODE_SKILLS_AUTOFETCH` | `0` \| `off` → matikan auto-install on-demand skill eksternal ber-pin saat dipanggil lewat tool `skill`/delegasi (default: aktif) |

## Guardrail konteks & performa

Ringkasan kemampuan yang SUDAH ada untuk menjaga biaya turn dan latensi tetap terkontrol (audit performa 2026-12-10):

- **Soft warning 85% konteks** — sekali per turn, saat utilisasi jendela melewati 85% (event `context-window` kernel). Dorongan untuk `/compact`, memangkas hasil tool, atau pindah model berjendela lebih besar SEBELUM turn berikutnya mahal.
- **Eskalasi jendela reaktif** — probe `max_tokens:1` hanya setelah overflow terverifikasi; tangga 128K→2M satu langkah per kejadian, beranggaran per-model/per-proses. Matikan: `MINICODE_CONTEXT_PROBE=0`.
- **Microcompact** — memangkas hasil tool lama (terukur -80%…-95% token pada sesi panjang) sebelum kompaksi penuh; `MINICODE_MICROCOMPACT=0` untuk mematikan.
- **Ekonomi terukur** — pemakaian per turn (token + biaya) persist di tabel `turns` sesi; tren bench terarsip append-only di `bench/history.jsonl`; instrumentasi `MINICODE_DEBUG_PERF=1` mencetak p50/p95 jalur komputasi/persistensi saat CLI selesai.
- **Daemon idle** — daemon auto-spawn (CLI/Desktop) di-reap setelah 20 dtk idle (hemat memori ±90 MB; harga: cold restart berikutnya). Daemon manual `minicode daemon` 30 menit. Atur: `MINICODE_DAEMON_IDLE_MS` atau `--idle-timeout-ms` (`0` = nonaktif).
- **Repo-map** — cache disk `~/.minicode/repomap-compact-*.json` (signature konten, TTL 30 menit) + memo in-process + **cache ekstraksi per-file** (`repomap-extract-*.json`, key mtime+size): rebuild delta hanya memproses berkas yang berubah — terukur 7,7× lebih cepat di repo 1000+ file (158 ms vs 1218 ms); hot path <180 ms.
- **Guard biaya per-turn (opt-in)** — `MINICODE_TURN_COST_WARN_USD=<usd>` → sekali per turn, warning saat delta biaya turn melewati ambang (model tanpa pricing = diam). Default OFF.
- **Knob skala test** — `MINICODE_RECOVERY_BUDGET_MS` / `MINICODE_RECOVERY_MAX_DELAY_MS` overrides budget/max-delay profil pemulihan untuk test (default = profil jaringan; produksi tidak menyetel). Tanpa ini, test retry-429 nyata menunggu ~23 dtk.
- **Lantai memori** — ekspektasi RSS ±80–110 MB per proses sesi (runtime Bun ±45 MB + module graph ±28 MB + sesi ±8 MB — terprofil 2026-12-10). GC mengembalikan memori saat idle (terukur −7 MB/3 dtk); daemon reaper membebaskan memori per project setelah idle.

## Terminal & aksesibilitas

| Variabel | Fungsi |
|---|---|
| `MINICODE_ASCII` | `1` → paksa glyph ASCII (`[OK]`, `>`, `.`) untuk konsol tanpa UTF-8 |
| `MINICODE_BOX` | gaya sudut kotak popup: default **melengkung** (`╭╮╰╯`); `square` → lancip (`┌┐└┘`); `ascii` → `+-|` (sama dengan `MINICODE_ASCII=1`). Untuk terminal yang merender glyph melengkung jelek |
| `MINICODE_SCRIM` | `none` → matikan peredupan teks backdrop (`faint`) di sekitar pop-up (tidak memakai latar abu-abu) |
| `MINICODE_COMPACT` | `1` → tool call ringkas, `0` → expanded. Default: compact di TUI, expanded di one-shot/exec. Toggle `/view compact` sudah dihapus; `Ctrl+O` juga dihapus sejak v0.34 (v0.33 pernah membuka modal detail Live di sidebar) |
| `MINICODE_JUSTIFY` | `1` → aktifkan rata kanan-kiri (justify) keluaran teks model. Default: mati (opt-in) — justify menyuntik spasi yang mengubah teks asli saat di-copy/–pipe |
| `MINICODE_DROPDOWN` | `0` → matikan dropdown, pakai hint inline (konsol legacy). Bila aktif, dropdown digambar sebagai **overlay di dalam frame `paint()` yang sama**, bukan `paintRegion()` terpisah, dan tidak mengurangi `viewH` — lebar isi chat & composer memakai margin simetris frame (`chatCols - 6`) dengan cap progresif `composerWidth()` |
| `MINICODE_MOUSE_SELECTION` | `0`/`false`/`off`/`no` → matikan mouse tracking TUI; default `1` untuk drag selection + wheel |
| `MINICODE_MOTION` | `0` → matikan animasi status (pulse spark saat turn berjalan jadi glyph statis) — aksesibilitas/rekaman layar/SSH lambat |
| `MINICODE_BELL` | `0` → matikan bell `\x07` saat approval (aksesibilitas) |
| `MINICODE_STATUSLINE` | `rich` → statusline turn menampilkan token kumulatif + biaya sesi (default hemat) |
| `MINICODE_A11Y` | `1` → live-region approval + konteks picker/form/model/provider untuk screen reader (baris polos tanpa ANSI) |
| `MINICODE_SHOW_THINKING` | reasoning model tersembunyi SECARA DEFAULT (`false`); `1` → tampilkan marker `+ thinking` di chat (atau `/view thinking` / `--verbose`), `0` → paksa tersembunyi. `Ctrl+T` tidak punya binding; detail lengkap tetap di jurnal |
| `MINICODE_MINIMIZE_ACTIVITY` | ON secara default di TUI; `0` → transparan (baris per-tool). Lipat aktivitas tool per turn jadi satu ringkasan di chat — toggle fold ini TETAP berlaku sejak v0.34; baris tool/`✦`/finding sendiri kembali ke chat (v0.33 pernah memindahkannya ke panel Live + `Ctrl+O`, sekarang dicabut), bukan `/view expand` |
| `MINICODE_ACTIVITY_PANEL` | Panel/fold aktivitas: default ON di TUI, `0` mematikannya. Sidebar kanan sudah dihapus total sejak v0.34; variabel ini kini hanya menggerbang fold aktivitas, bukan sidebar |
| `MINICODE_AUTORESUME_BG` | `0` → nonaktifkan auto-resume turn TUI saat job background selesai (default aktif; sekali per job, hanya bila tidak ada turn berjalan) |
| `MINICODE_TURN_AUTO_RESUME` | `0` → nonaktifkan resume otomatis turn setelah kegagalan provider **transien** (`server`/`network`; default aktif). Retry provider dan resume turn berbagi **satu anggaran pemulihan** (`src/policy/recovery-budget.ts`) sesuai profil jaringan (`standard`: 45 dtk / 6 percobaan; `resilient`: 90 dtk / 8 percobaan). Kegagalan terminal tidak dipulihkan: kuota permanen/spend-cap 429/402, `auth`, `invalid_request`, `context_length_exceeded`, `budget_exceeded`, `max_steps_exceeded`, dan abort user |
| `MINICODE_NETWORK_PROFILE` | `standard` \| `resilient` \| `patient` → profil ketahanan jaringan & provider (menang atas `networkProfile` di `config.json`; default `resilient`). Menentukan kuota retry, jendela stall, batas `429` sementara, dan jendela cooldown outage interaktif (`resilient`: hingga 30 mnt di REPL; `patient`: hingga 4 jam; `standard`: gagal cepat tanpa cooldown Tier-2) |
| `MINICORE_THINKING` | `off` → kirim `enable_thinking:false` ke OpenAI-compat (DeepSeek). Alias lama `MINICODE_THINKING` masih dihormati |
| `MINICORE_REASONING_HISTORY` | `current-turn` (default) \| `all` \| `none` → seberapa jauh `reasoning_content` assistant dipantulkan ke history OpenAI-compat. Default hanya tool-loop turn aktif; `all` untuk provider yang mewajibkan echo penuh; `none` tidak pernah. Alias `MINICODE_REASONING_HISTORY` ikut dihormati |
| `MINICODE_SHADOW_GIT_TIMEOUT_MS` | Batas waktu (ms) operasi shadow-git checkpoint (default 60000; rentang aman 5000–300000; nilai tidak valid kembali ke default). Naikkan untuk repo besar di Windows yang `git add -A`-nya lambat |
| `MINICODE_STARTUP_PROGRESS` | `0` → matikan baris progres startup (default AKTIF). Tanpa logo: satu baris `start 57%` yang ditimpa dengan `\r`, angka nyata dari 9 fase `createCliSession`; `update 57%` untuk auto-update. Tutup `start 100%` sekali saat sesi siap |
| `MINICODE_SESSION_SUMMARY` | `0` → matikan blok penutup sesi (default AKTIF). Ditulis ke scrollback SETELAH alt-screen ditutup: logo asli + `Session : minicode<DDMMYYYYHHMMSS>` + Model + Mode + hitungan turn/tool/file/other dengan rincian tool per kategori + jumlah agent + token in/out + biaya/durasi + versi. Data tak tersedia jujur (`0` / `$—`), transkrip tetap utuh |
| `MINICODE_COLOR` | `0` → paksa monokrom (identik `NO_COLOR`); selain itu/absen → warna nyala by default di TTY (v7.29+). `TERM=dumb` / non-TTY tetap monokrom untuk determinisme |
| `NO_COLOR` | Set apa pun selain `0` → matikan seluruh warna |

## API key fallback

| Variabel | Fungsi |
|---|---|
| `AGENT_API_KEY`, `AGENT_BASE_URL`, `AGENT_MODEL` | Fallback generik OpenAI-compat (dipakai provider-layer, memory, task) |
| `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `DEEPSEEK_API_KEY` | Fallback API key (tidak lagi membajak compaction sesi tanpa `MINICODE_COMPACTION_USE_DEEPSEEK=1`) |
| `DEEPSEEK_BASE_URL` | Base URL DeepSeek (default `https://api.deepseek.com/v1`, untuk opt-in compaction / vector) |
| `MINICODE_COMPACTION_API_KEY`, `MINICODE_COMPACTION_BASE_URL`, `MINICODE_COMPACTION_MODEL`, `MINICODE_COMPACTION_USE_DEEPSEEK` | Override opt-in model/endpoint khusus LLM compaction (`=1` mengaktifkan `DEEPSEEK_API_KEY` untuk compaction) |
| `ANTHROPIC_MODEL` | Model Anthropic bila tidak diset eksplisit |

## Lanjut

- [CLI](cli.md) — padanannya dalam bentuk flag `--`.
- [Config](config.md) — config file + lokasi data.
- [Keamanan](security.md) — env scrub subprocess.
