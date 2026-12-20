# Tools

Referensi lengkap tool Minicode: filesystem, search, exec, git, web, memory, plan, agents, MCP, LSP.

Pilih tool ini ketika: **file** untuk baca/tulis presisi (bukan `cat` via bash); **search** untuk menemukan kode (bukan `grep` via bash); **bash** untuk perintah yang memang butuh shell; **git tool** untuk status/diff/log/commit (bukan `git` mentah — operasi baca dinetralkan dan commit menolak custom filter repo); **web** untuk sumber publik; **memory** untuk fakta lintas sesi (bukan tempelan prompt); **delegate** untuk penelahan paralel yang hasilnya diverifikasi parent.

Daftar pasti kapan pun:

```bash
bun scripts/list-tools.ts        # tambahkan --json untuk bentuk array
```


`cwd` tool file **wajib** dari `ToolContext.cwd`, bukan `process.cwd()` (seam `cwd?: string` di kernel + `resolve(sessionRoot, raw)` + file-lock per-cwd).

## Filesystem

| Tool | Fungsi | Catatan |
|---|---|---|
| `read_file` | Baca teks + nomor baris, chunk `offset/limit` | Footer beri offset berikutnya. >2 MB wajib `offset/limit`, bukan potong diam-diam. Realpath jail + secret-scrub. Output `12: const x = 1` agar rujukan `edit` akurat |
| `write_file` | Buat/overwrite, auto-buat parent | Atomic tmp→rename + mkdir. LSP diagnostics otomatis bila server terkonfigurasi |
| `edit` | Ganti string (harus tepat 1×) | Unique+atomic, fuzzy CRLF/spasi + hashline deterministik (`src/tools/hashline.ts`) |
| `apply_patch` | Blok SEARCH/REPLACE multi-hunk ala Aider | Satu call banyak patch |
| `move_file` | Pindah/rename atomik | Dest yang ada dibackup ke trash dulu (catat path). Dijail di permission layer juga; cek pre-mutasi `[dep-graph] warning:`, `didClose` LSP, & invalidasi cache graf |
| `delete_file` | Soft-delete ke `.minicode/.trash/` | Undo via `move_file`. Cap 100 terbaru, gitignored. Shared helper `src/lib/trash.ts`; cek pre-mutasi `[dep-graph] warning:`, `didClose` LSP, & invalidasi cache graf |
| `read_image` | Gambar → konteks model | Base64 utuh + lapor `(bytes mime, tokens)` via `estimateImageTokens`. Gambar besar di-downscale otomatis (`Bun.Image`) sampai muat batas b64 kernel (`toolResultMaxTokens` 4096×4−200 ≈ 16 KB) agar tidak terpotong korup; `binary:true` mengirim byte mentah ke provider vision (maks 1 MB / sisi 8000 px / 30k patch — batas mengikuti capability model, bisa ditimpa `MINICODE_VISION_*`; byte dipersistensi sebagai sidecar lokal, panggil ulang hanya bila blob hilang/korup). Bila provider buta gambar (`MINICODE_VISION_DISABLE=1`), `binary:true` jatuh ke data URL teks. Pembukaan memeriksa target canonical, boundary ulang, identitas handle `dev+ino`, dan hardlink (`safeOpenRead`). Guard file-size 2 MB |

Contoh paging:

```
read_file({ path: "src/big.ts" })
read_file({ path: "src/big.ts", offset: 2001 })
read_file({ path: "src/big.ts", offset: 500, limit: 50 })
```

## Search

| Tool | Fungsi | Catatan |
|---|---|---|
| `glob` | Cari pola `**/*.ts` | Mendukung `{a,b}`, cwd jail |
| `grep` | Regex lintas file | `rg --vimgrep --no-follow` bila ada di PATH, fallback walker internal. Keduanya jail + secret-scrub sama, hasil identik. `MINICODE_GREP_ENGINE=js` paksa fallback. Bila `rg` gagal (flavour regex beda), otomatis fallback + warning |
| `dep_graph` | Peta dependensi modul, hub, impact BFS, siklus | Graf statis hibrid (TS/JS `Bun.Transpiler` + type/reexport pass + polyglot); parameter opsional `action` (`summary\|file\|impact\|cycles`), `path`, `depth`, `includeTests`, `cwd`; jail workspace |

## Exec

| Tool | Fungsi | Catatan |
|---|---|---|
| `bash` | Shell (timeout default 30 dtk di mode restricted; 30 mnt di ASK/AUTO full access, cap 4 jam) SIGTERM→SIGKILL | Tanpa `MINICODE_SANDBOX`: jalan di HOST (network tidak diisolasi, teraudit di step-traces). cwd jail (= cwd eksekusi, bukan process.cwd), env kredensial di-strip (`sanitizeSpawnEnv`), progres streaming, `background:true` + `bash_output`/`bash_kill`, sandbox docker/os optional. Request sandbox eksplisit tanpa backend = TOLAK (fail-closed); fallback host hanya via `MINICODE_SANDBOX_ALLOW_FALLBACK=1`. `background:true` ditolak saat `--sandbox` aktif dan di sub-agen |
| `bash_output` | Output BARU job sejak baca terakhir | + exit status |
| `bash_kill` | Stop job | SIGTERM lalu SIGKILL; tree-kill (`taskkill /T /F` di Windows, process-group di POSIX) |
| `code_run` | Snippet python/node tanpa shell | Spawn langsung argv (tanpa shell agar `$(...)` tidak dieksekusi shell dulu). Wajib sandbox `os|docker` (alias `bwrap`/`seatbelt`), network-isolated, cwd = session root. Fail-closed bila backend tak tersedia. Image default `node:22-alpine` hanya bawa node — python butuh `MINICODE_SANDBOX_IMAGE` yang menyediakannya |

Background:

```
bash({ cmd: "bun run dev", background: true })  # → bg_xxxxxxxx
bash_output({ id: "bg_xxxxxxxx" })
bash_kill({ id: "bg_xxxxxxxx" })
```

Batas `BASH_BACKGROUND_MAX_JOBS`; semua job mati saat CLI keluar.

## Git (read + write ter-gate)

| Tool | Fungsi | Catatan |
|---|---|---|
| `git_status` | `status --porcelain + diff --stat + log -10` | cwd jail |
| `git_diff` | `diff` unstaged atau `--staged` | — |
| `git_log` | `log --oneline -n` | — |
| `git_commit` | Commit saja | **Di-gate** seperti `delegate_task` (ASK/AUTO modern: capability terotorisasi langsung boleh tanpa prompt, termasuk non-TTY; profil legacy `readonly/plan/allowlist` = tolak). Menolak sebelum staging jika config Git efektif memuat custom filter; tinjau filter terpercaya lalu lakukan commit manual. Sub-agent tidak mendapatkannya. Yang sengaja tidak ada: amend/reset/rebase/branch -D/stash drop (branch-switching juga tak ada — `git_checkout` hanya path-restore). Pesan via `-m` tunggal agar `$()`/backtick tidak dieksekusi; `git add -- <paths>` agar file `-weird.txt` tidak jadi flag |
| `git_push` | Push branch lokal ke remote | **Di-gate** seperti `git_commit`; butuh branch/remote eksplisit atau `setUpstream`. Hardening `GIT_SAFE_BASE` menetralkan hook pre-push + filter repo. Di ASK/AUTO + BUILD (`EXECUTE`), kredensial git sempit (`GH_TOKEN`/`GITHUB_TOKEN`/`SSH_AUTH_SOCK`) diteruskan ke subprocess; di DISCUSS/profil legacy lain push hanya berhasil bila kredensial sudah tersedia di mesin (mis. credential helper OS). Sub-agent tidak mendapatkannya |
| `git_restore` | Restore SATU path dari index/ref (`git restore`) | GIT WRITE, **di-gate** seperti `git_commit`. Sempit: `path` tunggal, opsional `ref` (`--source`) / `staged` (unstage index ← HEAD); tanpa branch/ref deletion, tanpa `--force`. Argumen argv array + `runGit` menetralkan hook/filter repo. Fail-closed: path luar root/sensitif/owned-state ditolak sebelum git jalan |
| `git_checkout` | Restore SATU path dari index (`git checkout -- <path>`) | GIT WRITE, **di-gate** seperti `git_commit`. Hanya path-restore — sengaja TIDAK ada bentuk `git checkout <branch>` (switch branch mengubah seluruh working tree). Argumen argv array + `runGit` menetralkan hook/filter repo; path luar root/sensitif/owned-state ditolak |

## Web

| Tool | Fungsi | Catatan |
|---|---|---|
| `web_fetch` | GET URL publik, 10 dtk, max 50k char | SSRF guard + DNS pinning, redirect manual ≤5 hop, body hard-cap 2 MB |
| `web_search` | Search web atau sumber developer | Web: `TAVILY_API_KEY` → `BRAVE_API_KEY` → keyless: Mwmbl → Bing RSS (hasil tak relevan difilter) → Marginalia (retry 1× saat 429) → Wikipedia search → DDG opt-in (`MINICODE_ALLOW_DDG=1`) / Firecrawl opt-in (`MINICODE_ALLOW_FIRECRAWL_KEYLESS=1`). Coding: `source=stackoverflow|hn|github|github-issues|grep|wikipedia|arxiv|crossref|openalex|papers|dev` (tanpa key; rate limit per sumber) |

`source=dev` menggabungkan Stack Overflow + Hacker News + GitHub repos/issues + grep.app. `source=papers` menggabungkan OpenAlex + arXiv + Crossref. Kuota keyless: Stack Exchange 300 request/hari per IP, GitHub 60 request/jam unauthenticated (endpoint search lebih ketat), HN/arXiv/Crossref/OpenAlex/grep.app tanpa batas resmi (gunakan wajar). Semua hasil tetap dibungkus sebagai output tak terpercaya.

Untuk halaman yang di-render JavaScript atau butuh klik/form/verifikasi UI, ada opsi opsional `agent-browser` lewat bash (bukan tool bawaan): deteksi dengan `where.exe agent-browser`, atau `npx --yes agent-browser open <url>` bila belum terpasang. **Utamakan Chrome lokal yang sudah ada di sistem** — agent-browser memakainya otomatis, dan profil browser fresh tetap disarankan. Sejak keputusan owner 2026-11-23, subcommand `install`, `eval`, dan `mcp` **eksplisit diizinkan** (bukan lagi dilarang); `agent-browser install` mengunduh Chrome for Testing ratusan MB, jadi pakai bila memang dibutuhkan, sementara update Chrome sebaiknya lewat pembaruan sistem/OS. `--auto-connect` **dicabut** — tidak dipakai; browser selalu fresh atau profil dari setingan `.minicode`. Daftar subcommand yang lolos allowlist: `open`, `snapshot`, `click`, `fill`, `errors`, `console`, `network`, `get`, `close`, `skills get core`, `--version`, `install`, `eval`, `mcp`; semua bentuk `npx ...` (termasuk `npx agent-browser ...`) sudah tercakup pola `npx *`. Skill global `~/.minicode/skills/agent-browser.md` memuat urutan hemat token dan flag keamanan; opsi ringan `--engine obscura` tanpa Chrome bersifat experimental. Bila browser belum siap, tetap pakai `web_fetch`/`web_search` dan jangan klaim interaksi UI.

## Memory & plan

| Tool | Fungsi | Catatan |
|---|---|---|
| `read_memory` | Baca `MEMORY.md` (preview head+tail; paging `offset`/`limit`) + vector RAG hybrid; query menelusuri seluruh baris | — |
| `skill` | Muat body skill on-demand | Katalog di prompt hanya `name: description` (level 1); body dimuat saat tool dipanggil (level 2). `disable-model-invocation: true` = operator-only. Skill repo (`.minicode/skills`) hanya dengan `--allow-local-config` dan ditandai UNTRUSTED; `scripts/` tidak pernah dieksekusi otomatis. |
| `write_memory` | Tulis + vector store | `{category?, tags?}`, default `fact`. Kategori `fact|decision|preference|snippet|summary`, boost `decision` +0.1 |
| `forget_memory` | Hapus cocok query | Menghapus vector + baris file di scope lokal DAN global (keduanya di-search; `MEMORY.md` root/`CLAUDE.md` tak ikut). Hitung-dulu-sebelum-DELETE (trigger FTS mengacaukan `sqlite3_changes`) |
| `todo_write` / `todo_read` | Rencana per sesi (3+ langkah) | Pilih satu bentuk: `todos` untuk inisialisasi/penataan ulang daftar penuh sambil mempertahankan `taskId`, atau delta `updates` dan/atau `add` (boleh digabung) agar tidak mengirim ulang daftar. `TaskStore` adalah sumber kanonik; JSON todo adalah proyeksi. Status `pending|in_progress|completed|cancelled`, satu `in_progress` dipertahankan. |
| `submit_result` | Hasil akhir JSON terstruktur 1× | NO_PROMPT, `exec --json` verbatim. Di mode mesin (`exec --json`/ACP) system prompt menyuruh model memanggilnya sekali saat selesai (audit 2026-12-14: 0 pemanggilan dalam 13 sesi). `result.findings` eksplisit diproyeksikan sebagai `finding.detected`. `result.blocked_on_user: {question, options?, context?}` mengakhiri turn sebagai `needs_input` (sukses, bukan error; tampil di `exec --json`/`acp` sebagai `status`+`blockedOnUser`) — jalur eskalasi terstruktur untuk mode AUTO tanpa dialog di tengah tool. Pengganti `response_format` |
| `ask_user` | Tanya klarifikasi mid-run | Kanal pertanyaan operator terpisah dari approval eksekusi; tersedia di ASK/AUTO bila operator interaktif terhubung (maks 5 per turn); di Desktop tampil sebagai popup ringkas yang konsisten dengan dialog approval; headless ditolak dengan arahan `submit_result.blocked_on_user` |

## Agents

| Tool | Fungsi | Catatan |
|---|---|---|
| `delegate_task` | Sub-agen isolasi `explore`/`plan` | Pool 5 (dikonfigurasi `MINICODE_SUB_AGENT_POOL_SIZE`, 1..16), context/memory/signal/budget terpisah, abort-aware; maks 2–5 per turn. Parameter `scope` (`file`\|`dir`\|`subtree`\|`repo`) menurunkan budget 24/40/64/100 langkah (`plan` ×1,5, clamp [24,600]); tanpa `scope`, scope disimpulkan dari prompt (`inferScope`, budget minimum 24). Eskalasi bertahap `[24,40,64,100,150,250,400,600]` bila anak mentok — jangan set `maxSteps` sendiri (nilai eksplisit mematikan eskalasi). Opsi `timeoutMs` (default `MINICODE_SUB_AGENT_TIMEOUT_MS` = 3600000) dan `name` (label manusiawi di transkrip) juga diterima. Di ASK/AUTO modern capability ini langsung boleh tanpa prompt bila authorized (termasuk non-TTY; opsi "Always" tidak tersedia). Parent profil legacy `plan`/`readonly`/`allowlist` memaksa `explore`; WorkMode `DISCUSS` membatasi tool anak ke subset eksplorasi. Anak tidak mendapat commit, memory/todo writes, nesting, atau job background; tool MCP built-in (`mcp_call`/`mcp_read`/`mcp_prompt`) hanya ikut pada mode anak `plan` di bawah `BUILD`. Turn gagal setelah anak committed → warning `[recovery]` |

## MCP

| Tool | Spec | Catatan |
|---|---|---|
| `mcp_list` | `tools/list` + `resources/list` + `prompts/list` | Read-only, tidak di-gate. Panggil dulu |
| `mcp_call` | `tools/call` | Capability gated: di ASK/AUTO modern langsung boleh tanpa prompt selama tool tersedia. Jalan di luar policy minicode. Abort/timeout setelah request dikirim dilaporkan sebagai `outcome unknown`; periksa state server sebelum retry |
| `mcp_read` | `resources/read` | Gated **meski read-only** (konten pihak ketiga = jalur prompt-injection); di ASK/AUTO modern langsung boleh selama tool tersedia. Biner diganti penanda ukuran |
| `mcp_prompt` | `prompts/get` | Gated; di ASK/AUTO modern langsung boleh selama tool tersedia; server merender argumen |

Plus tool dinamis `serverId.toolName`. Semua bertitik wajib server terkonfigurasi/terotorisasi di ASK/AUTO (tanpa wildcard auto-allow); yang tak dikenal di-deny. Blok `image` dari server (mis. screenshot Playwright) dipertahankan sebagai content part (maks 1 MB) dan diteruskan ke provider vision sebagai image block/data-URL; blok lebih besar tetap diganti penanda ukuran. Detail transport di [MCP & LSP](mcp-lsp.md).

## LSP

Butuh `minicode config lsp add` dulu. Setelah terdaftar:

| Tool | Fungsi |
|---|---|
| `lsp_diagnostics` | Diagnostik 1 file |
| `lsp_definition` | Lokasi definisi (`path` + `symbol` atau `line/character`) |
| `lsp_references` | Semua referensi se-repo |
| `lsp_hover` | Info tipe |
| `lsp_symbols` | Outline dokumen |
| `lsp_workspace_symbols` | Cari se-workspace; query kosong = populer |
| `lsp_rename` | Rename simbol via WorkspaceEdit (satu dari tiga tool LSP yang menulis) — argumen `path` + `symbol`/`line`/`character` + `newName`; **capability gated** seperti git-write (ASK/AUTO modern langsung boleh bila server tersedia). Fail-closed: tolak bila tak ada server, WorkspaceEdit tak didukung/kosong, atau edit menyasar owned-state / di luar jail; batas nama & jumlah edit ada di `LIMITS` |
| `lsp_format` | Format 1 berkas/range via `textDocument/formatting` (atau `rangeFormatting`) — `path`, opsional `apply`/`startLine`/`endLine`/`tabSize`/`insertSpaces`. Default `apply:true`; `apply:false` = ringkasan dry-run tanpa menulis. "Tidak ada perubahan" = sukses; server tak ada = error, bukan klaim format palsu. Jalur WorkspaceEdit bersama: jail, owned-state, dan batas ukuran sama dengan rename |
| `lsp_code_action` | Daftar quickfix/refactor di satu range lalu terapkan SATU action via `title` persis — default dry-run (`apply:false`). `apply:true` **capability gated** seperti git-write (ASK/AUTO modern langsung boleh bila server tersedia) karena satu action bisa menyentuh banyak berkas. Action command-only (tanpa WorkspaceEdit) ditolak, bukan dieksekusi buta |

`didClose` cleanup otomatis (edit/move/delete), isolasi multi-root monorepo `(ext, projectRoot)`, `lsp_symbols` hierarkis (`DocumentSymbol` + fallback), serta penyembunyian wire otomatis (`hiddenWireTools`) di sesi, sub-agent, dan `mcp serve` (kecuali `--all-tools`) bila tak ada server LSP terkonfigurasi.

## Rantai pemeriksaan

`PermissionHandler → validateArgs (kernel) → executor (order/cap/abort-aware) → tool realpath+atomic(O_EXCL) → execute`. Executor order-preserving: mixed step sequential, pure-read paralel, write di-cap, antrean abort-aware.
