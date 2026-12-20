# Konsep & Desain

Minicode itu apa, kenapa dibangun begitu, dan kenapa beberapa hal sengaja tidak ada. Halaman ini latar belakangnya; langkah praktis ada di [Instalasi](getting-started.md).

## Dua benda, dua peran

| Nama | Apa |
|---|---|
| **MiniCore** | Kernel runtime `STATE / MODEL / ACTION / LOOP`. Zero-dependency, di-vendor ke `vendor/minicore`; dapat diedit di host sejak v0.16.0 (angka provenance historis dicatat di `vendor/minicore/VENDOR.md`). Bukan dependency — di-resolve lewat subpath imports `#minicore` |
| **Minicode** | Layer agencode di atasnya: tools, sub-agents, skills, hooks, policy/sandbox, providers, MCP/LSP, memory, sessions, repo-map, verifier, dan CLI dengan TUI interaktif serta jalur non-interaktif shell-first |


## Loop ReAct

Setiap prompt berjalan sebagai loop `Thought → Action → Observation` sampai jawaban final, batas `--max-steps` (default 200; angka 600 adalah hard-cap sub-agent, bukan default sesi), atau `--timeout` (default 1 jam). Model menerima system prompt berisi `# Environment` (cwd + platform), repo-map ringkas, dan memory yang relevan — lalu memilih tool, melihat hasilnya, dan memilih langkah berikutnya. Tidak ada grafik alur tersembunyi: di jalur non-interaktif jejak aksi tampil sebagai ledger di stderr; di TUI interaktif chat memuat narasi, rekap kategori (mis. `3 command · 2 read · 5 subagent`), baris tool ringkas, dan jawaban akhir tanpa panel samping (rincian kotak composer dinamis 1–2 baris, dropdown overlay, paste, rekap akhir turn, dan label OS ada di [TUI](repl.md) dan [Kontrak Terminal](TERMINAL_CONTRACT.md)).

## Shell-first: non-interaktif polos, interaktif fullscreen

Minicode sengaja **tanpa library TUI pihak ketiga** (tanpa Ink/React; TUI-nya
ditulis sendiri) dan membagi dua jalur secara tegas:

- **Non-interaktif** (one-shot prompt, `exec`, pipe/redirect/CI, `TERM=dumb`):
  output mengalir **append-only ke scrollback** — hasil agen adalah artefak
  terminal biasa yang bisa di-pipe, di-grep, dan tersimpan di scrollback Anda
  sendiri.
- **Interaktif** (TTY mampu): satu tampilan **TUI fullscreen** alternate-screen
  — transkrip ala shell + status bar satu baris + popup komposit. Sejak v0.34 chat
  berupa kolom tengah: mulai `cols ≥ 120` dan `rows ≥ 20`, lebarnya 120
  kolom saat ambang, menyempit bertahap ke 50% di 200 kolom; di bawah ambang
  chat memakai lebar penuh. Keluar = buffer utama
  kembali persis (transkrip tidak di-dump ke scrollback).
- Warna hanya saat TTY; `NO_COLOR` selalu menang; output program tetap bersih dari cursor-control saat di-pipe.

Detail lengkap + kontrak FROZEN-nya di [Kontrak Terminal](TERMINAL_CONTRACT.md).

## Kejujuran sebagai fitur

Beberapa keputusan desain lahir dari tidak mau berpura-pura:

- **Angka tidak ditulis permanen** di dokumentasi — jalankan `bun test` / `bun run gate:coverage` / lihat CI. Halaman yang mengklaim jumlah test akan usang begitu dipush.
- **Kegagalan dilaporkan apa adanya**: `minicode sync`/`/provider sync` jujur `{updated, failed}`; sandbox yang tidak tersedia **tidak** dilabeli aman — bash lalu berjalan di host dengan guard allowlist `restrictBash` (ASK bertanya saat miss, AUTO meloloskan) dan hard-deny tetap berlaku.
- **Ukur, bukan klaim**: bash-guard divalidasi korpus serangan + perintah sah (jalankan `bun run gate:bash`). Lihat [Keamanan](security.md).
- **Skor benchmark dilaporkan apa adanya** beserta batas validitasnya (lingkungan, ukuran sampel). Lihat [Verify & Benchmark](verify-benchmark.md).

## Runtime tanpa dependency pihak ketiga

Runtime produksi tanpa dependency pihak ketiga pada `dependencies` (`package.json` hanya memuat perkakas uji/lint di `devDependencies`); satu-satunya kebutuhan runtime adalah **Bun** `>= 1.1.13` (`bun:sqlite` dipakai langsung — tidak jalan di Node.js). Parser markdown, renderer tabel/diff, dan highlight juga dibangun internal tanpa library UI eksternal, sehingga jejak audit dan rantai pasoknya tetap ringkas.

## Bahasa

Dokumentasi dan komentar kode berbahasa **Indonesia** dengan istilah teknis tetap English (`provider`, `checkpoint`, `sandbox`, `jail`). Tabel di bawah mengunci makna istilah yang paling sering dipakai.

## Glosarium

Istilah MiniCode yang punya makna spesifik. Dokumentasi berbahasa Indonesia dengan
istilah teknis English — tabel ini mengunci maknanya.

| Istilah | Makna |
|---|---|
| **MiniCore** | Kernel runtime `STATE / MODEL / ACTION / LOOP` di-vendor ke `vendor/minicore` (host-editable sejak v0.16.0); zero-dep, di-resolve via `#minicore` |
| **Minicode** | Layer agencode di atas MiniCore: tools, agents, policy, providers, memory, sessions, CLI |
| **Tool** | Kemampuan yang dipilih model dalam loop ReAct; tool MCP dapat ditambahkan dinamis sebagai `serverId.toolName` |
| **Tool scope** | `full` atau subset read-only `explore` — flag `--tool-scope` |
| **WorkMode** | Cara agent bekerja: `DISCUSS` atau `BUILD` (alias produk untuk identitas internal `EXECUTE`). Nilai `PLAN` adalah legacy dan dinormalkan ke `DISCUSS` |
| **PermissionMode** | Pilihan pengawasan di atas akses dasar penuh (full-unrestricted): `ASK` (default) hanya meminta izin untuk aksi elevated (path luar/extra root, bash-guard non-hard-deny, allowlist miss, install browser); `AUTO` menjalankan aksi normal/elevated/gated tanpa prompt. Hard-deny berlaku di keduanya |
| **Tool Access Policy** | Batas capability yang tersedia (scope, MCP/LSP terkonfigurasi, tool gated). Profil internal `readonly`/`plan`/`allowlist`/`allow-all`/`unrestricted` adalah warisan/kompatibilitas, bukan pilihan pengawasan user-facing |
| **Gate** | Capability/tool yang butuh otorisasi (mis. `git_commit`, `delegate_task`, MCP terkonfigurasi). Di ASK/AUTO modern yang terotorisasi langsung boleh tanpa prompt; `ask_user` adalah kanal pertanyaan terpisah, bukan approval eksekusi |
| **Path jail** | Pembatasan akses file ke workspace (realpath + symlink; `O_NOFOLLOW` pada POSIX dan pencocokan identitas handle `dev+ino` pada semua platform). Di ASK/AUTO + BUILD, path luar adalah elevated (ASK minta izin, AUTO allow); jail keras berlaku di WorkMode `DISCUSS` dan profil legacy. File sensitif/hooks/state kritis tetap hard-deny di semua mode |
| **Bash-guard** | Tokenizer shell sadar-platform + denylist kata kerja mutasi: normalisasi + blokir pola bash berbahaya sebelum eksekusi (quote-split, indirection, wrapper). Di ASK/AUTO hasil non-hard-deny menjadi elevated; hard-deny tetap ditolak |
| **Sandbox OS** | bubblewrap (Linux) / seatbelt (macOS) — otomatis bila tersedia |
| **Sandbox Docker** | Container ephemeral `--network none`, 512m, 1 CPU, `node:22-alpine` |
| **Checkpoint** | Snapshot per turn via shadow-git: SHA tree di `refs/minicode/…` (O(delta), HEAD/index tak tersentuh) |
| **Recovery journal** | `journal-<sesi>.jsonl`: `pending` → `committed`/`failed`/`unknown`; finalisasi menandai cakupan turn yang sudah durable |
| **Session** | Riwayat tersimpan di `.minicode/sessions.db` (SQLite WAL); kompaksi dapat mengganti bagian lama dengan ringkasan + tail |
| **Memory dua lapis** | `MEMORY.md` hierarki (selalu ke system prompt) + vector RAG hybrid (injeksi bila skor ≥ ambang) |
| **RAG hybrid** | Pencarian memory cosine 0.7 + keyword 0.3, ranking MMR (λ 0.7), dedup >0.92 |
| **Repo-map** | Simbol per file (regex 9 bahasa, fallback LSP) disuntik ke system prompt |
| **Skill** | Prompt terpaket `.minicode/skills/*.md` dengan frontmatter `name`/`description` |
| **Hook** | Skrip `pre/post-run` dan `tool-pre/tool-post-<tool>` dari `~/.minicode/hooks` + `.minicode/hooks`; mati default, `MINICODE_HOOKS=1`. Hook tool-pre exit 2 memblokir tool (alasan = stderr), tool-post hanya menambah alasan |
| **Env scrub** | `sanitizeSpawnEnv` menghapus kata-kunci kredensial dari env subprocess |
| **Secret scrubber** | Redaksi `sk-`/`ghp_`/`AKIA`/PEM/JWT/Bearer sebelum teks ke LLM |
| **Ledger** | Jejak aksi agent: di jalur non-interaktif berupa baris `  › name target` / `  › name: …` di stderr; di TUI interaktif baris ringkas dan rekap kategori keduanya ada di chat |
| **Scrollback** | Riwayat layar terminal; jalur non-interaktif minicode append-only di sana (interaktif pakai alternate screen) |
| **Transient** | UI muncul-sekali yang menghapus dirinya (spinner, garis status turn, micro-toast retry `retry n/total · Ns` dengan TTL 4 dtk) — vs transkrip yang menetap |
| **Kolom chat tengah** | Sejak v0.34 chat di-padding ke tengah bila `cols ≥ 120` dan `rows ≥ 20`; lebarnya 120 kolom di ambang, menyempit bertahap ke 50% di 200 kolom, lalu mengikuti 50%; di bawah ambang chat penuh. Footer/composer mengikuti kolom ini, dalam satu frame `paint()`. Sejak v0.36 lebar prompt/kursor dihitung terpisah via `composerWidth()` (bukan `chatWidth()` penuh) |
| **Rekap kategori** | Sejak v0.35: baris committed statis di footer tiap narasi (`tool → narasi → rekap(tool sebelum narasi)`, mis. `2 command · 118 read · 1 other` sejak v0.41 tanpa prefix simbol); rekap akhir turn kumulatif seluruh tool. Menggantikan rekap live dua baris/`flushActivityFold` net-nol/`liveSummaryRows` arsip v0.33/v7.x, ledger per-tool, baris `Tool:`, `/expand`, dan buffer terlipat |
| **Label aktivitas tool** | Prefix `› …` (nama/status tool) yang memakai **locale OS** via `Intl` (id/en) di semua permukaan (TUI, one-shot/`exec`, ACP via `simple.ts`) — dibedakan dari narasi/jawaban model yang tetap memakai `/lang`. Sumber tunggal: `src/ui/render/tool-label.ts` |
| **Composer (v0.36–v0.37)** | Area ketik TUI, tinggi **maksimal 2 baris**; draft panjang memakai jendela geser tanpa menambah baris / menggeser transkrip. `composerWidth()`/`chatWidth()` satu sumber di `chat-column.ts`; cap v0.37 = `min(chatCols, 100 + floor(max(0, chatCols-100)/4))` (100→100, 200→125, 300→150, 500→200); prefix `minicode › ` bila `w−14 ≥ 24` / else `› `, lanjutan `· ` |
| **Bracketed paste & select-all (v0.37)** | `?2004h`/`?2004l` di TUI/`askLine`/`askSecret`/output-window, ditulis di luar frame (I1 utuh); CR paste bukan submit. `Ctrl+A` = `selectAll` bila composer kosong & dropdown tertutup (else Home); `Ctrl+C` menyalin juga saat drag aktif; resize merebase anchor walau seleksi aktif |
| **Dropdown overlay (v0.36)** | Menu `/` digambar di dalam frame `paint()` yang sama (satu `stdout.write`, I1), menimpa baris transkrip bawah tanpa mengurangi `viewH` — bukan `paintRegion()` terpisah; klik di area dropdown memilih item menu |
| **Micro-toast retry** | Satu notifikasi footer `retry n/total · Ns` (TTL 4 dtk, counter langsung) untuk retry — menggantikan toast panjang |
| **Delegation scope** | `file`/`dir`/`subtree`/`repo` → budget 24/40/64/100 langkah; `plan` ×1,5 di-clamp ke [24,600] (repo+plan = 150); eskalasi `[24,40,64,100,150,250,400,600]` bila mentok — `maxSteps` eksplisit mematikan eskalasi; tanpa `scope`, scope disimpulkan dari prompt (`inferScope`) dengan anggaran minimum 24 |
| **Composition root** | `cli/index.ts` + `cli/setup.ts`: satu tempat wiring DI (provider, RAG, session, tools) |
| **Seam aditif** | Satu-satunya patch yang dibolehkan ke kernel beku: `compactAsync`, `initialMessages`, `cwd` |
| **Self-contained** | Tanpa clone repo lain — kernel di-vendor, runtime zero-dep, butuh Bun ≥ 1.1.13 |

## Lanjut

- [Arsitektur](architecture.md) — tiga lapisan, boundary, alur satu prompt.
- [Instalasi & Quickstart](getting-started.md) — dari nol ke prompt pertama yang ter-verify.
