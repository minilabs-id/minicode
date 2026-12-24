# Arsitektur

Dokumen ini adalah peta struktur dan alur runtime yang aktif untuk kontributor.

Roadmap fase pemilik tidak tersedia di checkout ini; jangan simpulkan status fase atau next action dari changelog maupun kode. `TERMINAL_CONTRACT.md` adalah kontrak terminal FROZEN — baca sebelum mengubah output; perubahan perilaku memerlukan pembaruan kontrak dan peta test. Kontrak output aktif ada di [event model](OUTPUT_EVENT_MODEL.md), [protocol](OUTPUT_PROTOCOL_SPEC.md), [rendering](OUTPUT_RENDERING_SPEC.md), dan [UX rules](OUTPUT_UX_RULES.md). Peta alur rendering ada di [UI Render Pipeline](UI_RENDER_PIPELINE.md).

## Tiga lapisan

```
L1 cli/ + src/ui/   → controller tipis + presentation mandiri
L2 src/ non-ui      → agen: tools, agents, hooks, policy, providers, mcp, lsp, session, skills
L3 vendor/minicore  → kernel STATE/MODEL/ACTION/LOOP (vendored, host-editable, zero-dep, via #minicore)
```

## Runtime model context

Semua harness yang menghasilkan turn model bertemu di `createMinicodeSession` → `buildSystemPrompt`. `src/policy/context.ts` menyusun aturan dasar, working directory, memory, `AGENTS.md`/steering, repo map, dan extra; `src/app/session.ts` menambahkan WorkMode, PermissionMode, batas konteks model, serta grant workspace yang aktif. `cli/index.ts` one-shot, `cli/setup.ts` TUI/daemon, Desktop melalui daemon, sub-agent, dan factory autonomous memakai jalur sesi yang sama. `minicode mcp serve` adalah server tool dan tidak membangun prompt model. Anggaran system prompt mengikuti jendela model (`systemPromptCharsFor`): 8.000 char (kontrak lama) untuk jendela kecil, naik sampai 16.000 pada jendela besar — tanpa itu AGENTS.md/MEMORY.md terpotong jadi ratusan karakter pada model 200k/1M. Reserve hint live dihitung dari teks hint aktual (~1.3k char), bukan konstanta 1.600, dan `fitSystemWithHints` menjamin total tetap di bawah cap; tag provenance `[tags: …]` dibuang hanya saat merender MEMORY (file `MEMORY.md` tetap utuh), sehingga anggaran yang sama memuat lebih banyak entri.

Instruksi spesifik tindakan juga datang dari schema tool (misalnya delta `todo_write`) dan pesan user/lampiran. Reasoning effort dipilih di lapisan provider, bukan ditulis ulang ke system prompt. Hasil `ToolOutcome` terutama metadata execution/presentation; pesan MCP transport unknown juga menyertakan teks yang meminta verifikasi state sebelum retry.

Prompt dasar dibatasi mengikuti jendela model (8.000–16.000 karakter, lihat di atas); reserve hint live dihitung dari teks hint aktual (~1,3k karakter), bukan konstanta 1.600. Kompaksi percakapan tidak dapat mengurangi instruksi tetap atau schema tool. Memory, AGENTS, steering, repo map, dan skills diberi label UNTRUSTED DATA serta tidak berwenang menimpa policy sistem; karena itu konteks ini tidak otomatis menjadi policy repo yang wajib diikuti.

Panggilan auxiliary untuk compaction, judul sesi, dan judul sub-agent memakai prompt khusus yang sempit; panggilan itu tidak mewarisi system prompt proyek penuh. Ini sengaja menjaga token dan membatasi tugas model kecil. Saat menambah panggilan LLM baru, audit instruksi serta fence data pada prompt khususnya.

## Desktop client

Desktop Electrobun adalah klien terpisah di `desktop/`, di luar batas lapisan CLI/TUI di atas.

- `desktop/src/bun/` memiliki jendela/native picker, daemon process dan koneksi, serta staging lampiran. `desktop/src/shared/rpc.ts` adalah kontrak typed RPC antara host dan WebView. `desktop/src/mainview/` hanya merender dan mengelola state UI melalui `store.ts`, `format.ts`, dan `markdown.ts`; jangan memberi renderer otoritas filesystem atau daemon.
- Folder proyek dipilih lewat native picker dan sesi dikelompokkan berdasarkan workspace. Model/settings dimuat dari daemon, termasuk context window dan reasoning per model. Undo mengembalikan prompt target ke composer; turn gagal/batal tanpa keluaran memulihkan prompt dan lampiran.
- Lampiran berkas dapat dipilih lewat native picker, ditempel sebagai gambar, atau dijatuhkan ke area composer. Ketiganya memakai tiket acak host-owned yang terikat `sid`; WebView hanya menerima ID/nama/ukuran dan tidak mengirim path lokal sebagai bukti grant. Host menerapkan batas 10 berkas, 15 MiB per berkas, 30 MiB total, lalu menyiapkan berkas di `.minicode/attachments/<sid>/` sebelum path internalnya ditambahkan ke prompt. Tiket pending kedaluwarsa 1 jam; direktori lampiran sesi dihapus saat sesi dihapus permanen. Gambar ditandai untuk `read_image`; pembacaan PDF, arsip, dan format biner lain belum dijamin oleh tool saat ini.
- Transkrip tetap statis untuk pembaca layar; region aksesibel terpisah mengumumkan awal dan hasil terminal turn, bukan setiap delta live. Responsif sidebar dan Settings mengikuti batas viewport yang dijaga di `desktop/src/mainview/styles.css`.
- Composer mengunci tombol kirim saat RPC berjalan dan menonaktifkannya saat kosong; paste besar diberi tahu sebagai token yang tetap diekspansi penuh. Footer memakai hiding bertahap dan elipsis eksplisit bila ruang benar-benar habis. Sidebar selalu docked satu layer dengan jendela utama: default terbuka, bisa diminimalkan ke lebar 0, dan state buka dipertahankan saat jendela melebar/menyempit. Sidebar otomatis (default ON) muncul saat lebar jendela mencapai `max(720px, 0.48 × screen.availWidth)` dan mengecil di bawah `max(640px, 0.42 × screen.availWidth)`; jarak dua ambang adalah hysteresis anti-flicker, dan toggle manual hanya mengalahkan auto pada zona lebar saat itu. Lebar sidebar/padding konten memakai `clamp()` dan handler resize dikoales satu layout pass per frame agar elastis dan mulus. Tab dengan draft tidak memindahkan fokus diam-diam (memberi hint), Shift+Tab tetap mengganti akses alat dengan guard in-flight. Settings memiliki empat tab nyata (Umum, Model, Provider, Pintasan) dan focus trap mencakup `<select>`.
- WebView utama memakai `navigationRules` native: blokir semua lalu izinkan hanya `views://mainview/*`, sehingga `location.href`, drop URL, atau tautan liar tidak bisa mengganti app surface. RPC tetap aktif karena renderer tepercaya; guard ini lapisan kedua, bukan pengganti validasi host.
- Update Desktop menyimpan snapshot workspace/sesi sebelum mematikan daemon. Bila `Updater.applyUpdate()` gagal, host menghidupkan kembali daemon workspace aktif dan workspace lain yang tadi hidup, lalu subscribe ulang sesi aktif; turn yang sudah berjalan tetap tidak dapat dipulihkan. Di Windows, proses pengunci disaring dari command line daemon MiniCode dan dicoba `taskkill` tanpa `/F` sebelum force kill.
- CSS/font/icon yang dipakai build harus ikut dipetakan di `desktop/electrobun.config.ts`; Bootstrap Icons menyertakan file lisensi di paket.

Peta source dan test: `desktop/src/bun/daemon-manager.ts`, `desktop/src/bun/attachment-selections.ts`, `desktop/src/shared/{rpc,attachments}.ts`, `desktop/src/mainview/{index,store,format,markdown}.ts`, `desktop/test/attachment-selections.test.ts`, `desktop/test/daemon-manager.test.ts`, dan `desktop/test/desktop-store.test.ts`. Test store juga memuat assertion source/CSS; itu tidak membuktikan interaksi WebView atau visual QA.

Kernel di-vendor dan **dapat diedit di host** sejak v0.16.0 (lihat
[catatan vendor MiniCore](https://github.com/minilabs-id/minicode/blob/main/vendor/minicore/VENDOR.md));
commit sumber `0d33571` hanya referensi historis provenance, bukan invarian
keras. Impor kernel aplikasi hanya melalui `#minicore`.

Patch host yang diperlukan runtime tersimpan di `scripts/vendor-overlays/` dan
diterapkan saat sinkronisasi vendor. `bun run vendor:check` masih bisa dipakai
sebagai alat diagnosa provenance, tetapi bukan gate: hash yang tercatat di
`VENDOR.md` adalah checkpoint historis dan tidak ikut berubah saat kernel
diedit di host.

- `cli/` boleh impor `src/ui/` + `src/`; `src/` non-ui dilarang impor `src/ui/`; `src/ui/` dilarang impor `cli/`, `src/` non-ui, `#minicore`. Dijaga `test/ui-boundary.test.ts`.
- Satu-satunya jendela UI↔luar: `src/ui/contract.ts` (`UiEvent/UiBus/UiStep/UiExecution`).
- DI dari composition root (`cli/index.ts`, `cli/setup.ts`): `createProviderLayer → loadLastModel → createRagLayer → resume presentation-events + planRecovery + reconcileUndoRedo → setupToolLayer + setAskTextFn → createMinicodeSession → journal + checkpoint + semantic event sink + step-trace + runPromptWithVerify (baseline-first + self-heal 3 siklus + hooks) → logger + turn-status + usage/pricing → persist/finalize → close (kill jobs, mcp/lsp close)`. `setSubAgentSessionFactory` sebelum dispatch agar TUI/one-shot/`mcp serve` tercakup. Tidak ada DI `SidebarModel` lagi: sejak v0.34 sidebar dihapus total, geometri kolom chat dihitung murni dari lebar terminal di `src/ui/render/chat-column.ts` dan dipakai painter TUI di dalam satu frame yang sama.
- `providers → config` satu arah (`src/providers/provision.ts` provisioning, `src/config.ts` murni IO).

## Alur satu prompt

Steering: `Session.steer(text)` (dipanggil host saat user menekan Enter selagi
turn berjalan) menaruh teks di antrean kernel, dan loop menyuntiknya sebagai
pesan `user` di **batas step** — sebelum request provider berikutnya — bukan di
tengah stream. Tanpa turn aktif `steer()` mengembalikan `false` (tidak menampung
diam-diam); host lalu menjalankannya sebagai turn berikutnya.

`prompt → permission check → validateArgs (kernel) → executor (order/cap/abort-aware) → P2.10 canonical tool wrapper (await EffectIntent → execute → await EffectReceipt) → tool realpath+atomic → checkpoint shadow-git + journal + step-trace → compaction (mekanikal sinkron; LLM async via seam `compactAsync`) → usage/pricing per-segmen longest-key → trace`.

## Rekap footer & label aktivitas tool (v0.35)

Sejak v0.35 rekap tool **bukan state live**: ia ditulis sebagai **baris
committed statis** di transkrip, bukan baris transient yang berubah-ubah saat
tool masuk. Urutan footer tiap narasi adalah
`tool → narasi → rekap(tool sebelum narasi)` — baris rekap mendarat tepat
setelah narasi dan menghitung tool yang terjadi **sebelum** narasi itu. Rekap
**AKHIR turn** bersifat kumulatif untuk **semua** tool selama turn (bukan
potongan per segmen yang di-reset), dengan format satu baris
`2 command · 118 read · 1 other · 1m 05s` (sejak v0.41 tanpa prefix simbol,
disertai durasi turn `formatElapsed` berspasi bahkan untuk turn tanpa tool). Klausa lama
— rekap dua baris saat live,
`flushActivityFold` net-nol, `liveSummaryRows()` mengikuti ekor, dan jeda
antar narasi sebagai baris melayang — adalah **arsip v0.33/v7.x yang ditimpa
v0.35**; rincian presedensi ada di [Kontrak Terminal](TERMINAL_CONTRACT.md).

Alur ringkas:

```text
tool selesai ─► narasi model ─► rekap(tool sebelum narasi)     [committed, statis]
                                      │
                                      └─ akhir turn: kumulatif seluruh tool turn
```

Label aktivitas tool `› …` memakai **bahasa sistem/OS** — resolusi locale
lewat `Intl`, dipetakan ke `id`/`en` — di **semua permukaan**: painter TUI,
printer linear `src/ui/assistant/simple.ts` untuk one-shot/`exec`, dan ACP.
Narasi/progres/jawaban model TETAP memakai bahasa pengguna (`/lang`, fallback
`MINICODE_LANG`). Ini pengecualian sempit dari prioritas i18n lama
(`/lang` > `MINICODE_LANG` > state.json > OS > en): khusus label `› …`,
**locale OS yang menang** demi kosakata tool yang konsisten lintas permukaan.
Resolusi ada di modul `src/ui/render/tool-label.ts`, dipakai bersama TUI dan
`simple.ts` (bukan dua implementasi yang bisa divergen).

## Konteks & state durable

Konteks model adalah **working memory**, bukan state. Tiga lapis yang berbeda
dutinya:

| Lapis | Isi | Authoritatif untuk |
|---|---|---|
| Kernel `ContextStore` | history yang dikirim ke model, bisa lossy saat kompaksi | window berjalan |
| Tabel `messages` (durable) | `role, content, toolCalls, toolCallId, name, reasoning, is_error`; dapat diganti saat shrink kompaksi | continuity/resume dari bentuk tersimpan saat ini |
| Vektor memory + `presentation_events` | ringkasan memory best-effort dan event semantik terpilih | RAG & audit UI; bukan salinan lengkap percakapan |

Kompaksi bersifat lossy, termasuk setelah restart. `persistCurrent` mengirim
history yang sudah dipadatkan ke `shrinkThreadHistory`, yang menghapus lalu
menulis ulang baris `messages`; fold mekanis meringkas pesan lama sambil
**mempertahankan** hasil tool (head-terpotong per peran) — bukan membuangnya.
Ringkasan ke vector memory hanya dibuat di jalur LLM, dibatasi, opt-out, dan
best-effort. Karena itu jangan menganggap
semua fakta lama tetap dapat dipulihkan dari sesi atau vector store; state
penting harus dicatat di task, file, atau artefak verifikasi yang otoritatif.

Fidelity resume: `reasoning` (thinking) dan `is_error` (tool gagal) adalah
field kernel `Message` yang ikut dibawa ke history. Semula keduanya tidak punya
kolom, sehingga resume menghasilkan konteks buta. Keduanya kini jadi kolom
`messages` dan **wajib ikut prefix comparison** di `saveSession` — kalau tidak,
perubahan hanya pada `reasoning`/`is_error` dianggap "tak berubah" dan
incremental append melewatkannya (kelas bug F-05). Kolom ditambahkan additive,
jadi DB lama tetap terbaca dan turn lama resume dengan field absen.

Penulisan tetap incremental: `saveSession` hanya insert baris baru saat prefix
sama, bukan menulis ulang seluruh history. Ini alasannya sidecar JSON per-turn
pernah ditolak — history 400 pesan terukur 62 ms encode + 53 ms blob write tiap
turn (O(history)), jadi ~115 ms per turn, sementara jalur `messages` bersama
prefix-compare 10 ms.

## Task system (state kerja durable)

Bentuk delta `updates` + `add` diterapkan di atas state TaskStore kanonik bila tersedia; `todo_read` membaca sumber yang sama. Jika TaskStore sudah commit tetapi penulisan JSON proyeksi gagal, baca ulang `todo_read` sebelum mengulang `add` agar tidak membuat duplikat.

Task state **bukan** chat history dan **bukan** tool trace. Sumber kebenaran durable adalah `TaskStore` di SQLite lokal workspace (`.minicode/tasks.db`, `src/task/store.ts` + `src/task/db/{types,schema}.ts`), sedangkan `src/tools/todo.ts` menjadi adapter model/tool (memperbarui `.minicode/todos/<id>.json` + menyinkronkan ke `TaskStore` via `synchronizeCanonicalTasks` di `src/task/sync.ts`), dan `plan.updated` (event durable untuk ACP/`exec --json`) adalah proyeksi downstream (`syncTodoViewsFromTaskStore`).

```text
todo_write (todos penuh ATAU updates/add delta)
        │ preflight terhadap TaskStore bila ada
        ▼
normalized list ─► .minicode/todos/<id>.json (view kompatibilitas)
        │
        ▼
synchronizeCanonicalTasks ─► .minicode/tasks.db (TaskStore: authority)
        │                              │
        │                              └─► id/status kanonik ─► refresh JSON view
        ▼
plan.updated (proyeksi downstream setelah sync sukses; completion memakai bukti)
```

Tiga aturan yang menjaga domain ini:

1. **Identitas sesi kanonik (P2.1) & ID kanonik TaskStore (P4A).** Todo terikat ke `sid` kanonik dari
    `resolveSessionIdentity` (`src/session/identity.ts`), bukan id volatil
    proses (`bootId`). `--resume` tanpa `--session` tidak lagi menempa id
    acak; `--resume` tak dikenal gagal eksplisit (`SESSION_NOT_FOUND`). Alokasi `taskId` kanonik sepenuhnya milik `TaskStore`.
2. **Completion butuh bukti.** `setCompletionEvidence()` menyuntikkan verdict (`unverified` | `passed` | `failed` | `stale`) dari composition root. `failed` menolak
   `completed` → task jadi `blocked` + alasannya, dan hasilnya dilaporkan ke
   model; `requireVerified && unverified` menahan klaim di `VERIFYING` / menurunkannya sesuai gerbang verifikasi. Default `unverified` menjaga pemakaian tanpa `--verify` tetap berjalan; yang dilarang adalah completion diam-diam tanpa jejak.
3. **Satu otoritas status, satu jalur proyeksi.** `TaskStore` adalah satu-satunya otoritas mutasi/reconcile/claim (`TaskAuthority`: `LEGACY` vs `SCHEDULER`), sementara `TaskGraph` dan `ProductionScheduler` di `src/task/` beroperasi di atas `.minicode/tasks.db`; `todo_write` dan `/openwork` membaca serta menyinkronkan melalui adapter `src/task/sync.ts` dan `syncTodoViewsFromTaskStore` — dan `plan.updated` hanya terbit di `execution:completed`, bukan dari argumen sebelum tool jalan. (`/undo` memulihkan berkas + percakapan dengan membuat sesi cabang, tetapi tidak membalik status task durable).

## Bukti verifikasi (P2.10)

`src/session/verification.ts` + `src/tools/evidence.ts` menulis identitas
invokasi, intent pra-efek, receipt pasca-eksekusi, dan observasi eksplisit ke
jurnal mutasi yang sama (`src/session/journal.ts`). `committed` berarti return
tool terobservasi, bukan efek eksternal terbukti; `pending` tetap UNKNOWN.
Verifikasi tak menulis `messages`, proyeksi, presentasi, Run, atau kursor.

## UI/UX terminal (kontrak FROZEN)

Sesi interaktif (`minicode` di TTY mampu) SELALU membuka TUI **fullscreen alternate screen**: transkrip ala shell + status bar satu baris + popup komposit di atas transkrip yang tetap terlihat (redup). Sejak v0.34 **sidebar kanan dihapus total**: chat menjadi kolom tengah — `cols ≥ 120 && rows ≥ 20` → `chatCols` tetap 120 di 120 kolom, menyempit bertahap ke 100 (50%) di 200 kolom, lalu `floor(cols/2)`; padding kiri/kanan, footer/composer ikut ter-centre; di bawah ambang itu chat memakai lebar penuh. Popup/modal tetap full-screen ter-centre pada `cols` (I20 tidak berubah), satu frame / satu `stdout.write` (I1) tidak berubah. Composer memakai margin frame simetris 3+3 (`contentCols = chatCols - 6`) dengan kotak tipis 1–2 baris dinamis (`composerWidth(contentCols)`), dropdown `/` sebagai overlay dalam frame yang sama tanpa mengurangi `viewH`, dan bracketed paste di luar frame. Jalur non-interaktif (one-shot prompt, `exec`, pipe/redirect/CI, `TERM=dumb`, layar < 10 baris) tetap shell-first: cetak polos append-only ke scrollback tanpa cursor control.

| Stream | Isi |
|---|---|
| stdout | Output program: teks model, receipt perubahan (`› write_file …`), daftar/artefak perintah. Bersih dari cursor-control saat non-TTY |
| stderr | Progress/diagnostik: ledger tool (`› …` hijau/merah), reasoning (verbose), warning, error. Boleh transient bila TTY |
| Keduanya | Warna hanya bila TTY (`stdout.isTTY`); `NO_COLOR` menang; `TERM`/`COLORTERM` tidak menyalakan warna di pipe |

Satu-satunya arbitrator transient: `src/ui/runtime/statusline.ts` (`acquireTransientPaint` + `paintWrite`). Painter aktif (garis status turn vs spinner wizard vs bar loading) mutually exclusive; overlap = signal `[transient-paint]`, bukan crash. Foreign stderr writer (non-UI) boleh mentah — arbitrator mengkomitnya sebagai baris permanen bersih. `beginInteractiveScreen` menahan semua painter itu selama layar interaktif memegang terminal; tulis asing saat alt-screen hidup juga menandai terminal "kotor" (`consumeScreenDrift`) agar layar memaksa repaint penuh pada paint berikutnya. Bar loading startup (`src/ui/runtime/loading-bar.ts`) adalah painter transient jenis kedua: single-line blok `▓░` + persen + label, digambar ulang hanya saat `update(label, percent)` dipanggil, TTY-only (non-TTY = no-op nol byte), label disanitasi. Diagnostik fase startup (identity/writer/resume/recovery/context) didefer saat REPL ke `ctx.startupNotices` dan di-flush ke transcript TUI; non-interaktif tetap mencetak langsung. 37 invariant (I1–I37; bukan invariant sidebar) + peta test (`tui-app`, `screen-buffer`, `tui-popup`, `transient-arbitration`, `loading-bar`, `input-resize`, `exit-codes`, `acp`, `ui-boundary`, `chat-column` untuk geometri kolom tengah v0.34, serta `retry-visibility`, `perf-no-quadratic`, `shell-tokenize`, `subagent-budget`) ada di `TERMINAL_CONTRACT.md`. Test lama `sidebar-invariants`, `sidebar-model`, `sidebar-width`, `thinking-truncation` sudah dicabut dari klaim aktif bersama sidebar. Kontrak itu juga memuat **peta gap proteksi** — klaim yang belum punya assertion penjaga (bukan klaim hijau).

Tujuh primitif tampilan (semuanya di dalam TUI fullscreen saat interaktif): transkrip chat `minicode ›` tampil saat boot/idle dan kembali otomatis setelah turn selesai — isinya narasi, rekap kategori (mis. `3 command · 2 read · 5 subagent`), baris tool/`✦`, marker `+ thinking` (kembali sejak v0.34), dan jawaban akhir; ledger per-tool dan agregat `✦` KEMBALI ke chat (v0.33 memindahkannya ke sidebar — sekarang dicabut), sementara temuan mentah `finding.detected` (`[EVALUATE]`) dan notice diagnostik internal masuk `/logs` (tetap durable di SQLite & ACP); baris `Tool:` dan `/expand` tetap dihapus; status bar satu baris (`✦ 00.00.00 Discuss  model  cwd … context  Auto ●` — nilai mode saja, label produk `Work Mode:`/`Permission Mode:` dihapus v0.24; titik `●` kuning=allow-list aktif, abu=nonaktif, `○` merah=unrestricted, badge `◷ N` bila job background hidup) dengan sesi baru `DISCUSS`+`AUTO`, pilihan Work Mode hanya Discuss/Build dan Permission Mode hanya Auto/Ask; Work Mode di kiri dan Permission Mode cyan rata kanan dekat konteks (timer redup idle, saat aktif hanya detik putih, menit ikut terang setelah 60 dtk, jam setelah 1 jam; sparkle proses; tanpa bullet separator; `src/ui/tui/app.ts` merender composer dots dan satu spacer di atas footer per frame); popup komposit satu kotak (`/model`, `/provider`, `/sessions`, form, approval) via `openAltScreen`/`paintRegion`; thinking memakai marker `+ thinking` di chat, dikontrol `MINICODE_SHOW_THINKING` (composer dots; detail lengkap di jurnal); `MINICODE_ACTIVITY_PANEL` (default ON di TUI) menggerbang panel/fold aktivitas dan bisa dimatikan dengan `=0`, `MINICODE_MINIMIZE_ACTIVITY` tetap fold; error `pesan actionable` berwarna merah sekali per kegagalan (`takePendingError`); chat kolom tengah (v0.34, diamandemen 2026-12-10): `cols ≥ 120 && rows ≥ 20` → `chatCols` tetap 120 di 120 kolom, menyempit ke 100 (50%) di 200 kolom, lalu `floor(cols/2)`, footer/composer ikut ter-centre, di bawah ambang chat penuh lebar; dihitung di `src/ui/render/chat-column.ts` dan merupakan bagian dari frame `paint()` yang sama (bukan scrollback, I1 tidak berubah). Shortcut pane (`Alt/Ctrl+PgUp/PgDn`, wheel per-pane, `Ctrl+O` detail Live) dihapus. Status/konfirmasi perintah (sync, auth, config, spinner) memakai warna saja tanpa icon; retry tampil sebagai satu micro-toast footer `retry n/total · Ns` dengan TTL 4 dtk dan counter langsung.

Sejak v0.36–v0.43: `composerWidth()` dan `chatWidth()` berasal dari satu sumber di `src/ui/render/chat-column.ts`. Chat + composer mendapat margin simetris frame 3+3 (`contentCols = chatCols - 6`) dengan cap progresif `min(w, 100 + floor(max(0, w - 100) / 4))`. Detail perilaku kotak tipis 1–2 baris, dropdown `/` overlay dalam frame `paint()` (I1), paste, dan baris live ratchet `scrollBack` merujuk langsung ke [Kontrak Terminal](TERMINAL_CONTRACT.md) (entri teratas menang).

## Alur paste & seleksi (v0.37)

Tiga alur input baru yang menyentuh boundary controller/painter:
`src/ui/input/{ask-line,prompt-engine}.ts` mengaktifkan **bracketed paste**
(`?2004h` masuk / `?2004l` keluar) di TUI, `askLine`/`askSecret`, dan
`src/ui/screens/output-window.ts`. Sequence itu ditulis **di luar frame
`paint()`** — bukan sel grid dan bukan diff per-repaint — sehingga I1 (satu
`write` per frame) tetap utuh; CR dalam paste menjadi newline draft, bukan submit
bertingkat (alasan: paste multi-baris merusak draft). `src/ui/tui/app.ts` memetakan
`Ctrl+A` ke `selectAll` bila composer kosong & dropdown tertutup (pilih seluruh
baris logis transkrip via `src/ui/tui/transcript.ts`), dan tetap `Home` bila ada
draft/menu; `Ctrl+C` meng-finalisasi drag yang masih aktif menjadi seleksi lalu
menyalin via OSC 52. Resize menstabilkan state: auto-scroll dihentikan, drag
dibatalkan, kolom preferensi kursor di-reset, dan anchor gulir di-rebase walau
seleksi aktif; klik pasca-resize memakai geometri baru dari `chat-column.ts`.
Gema prompt user disimpan satu baris logis dan di-wrap sekali selebar kolom chat
di proyektor (bukan lebar terminal penuh — padding centre bisa membuat
double-wrap).

## Modul kunci

- `ToolOutcome` membedakan `success`, `empty`, `failure`, `cancelled`, dan `timeout_unknown`; kategori terakhir menyatakan penyelesaian serta efek samping tidak dapat dipastikan. Nilainya bergerak dari MiniCore/executor melalui adapter presentasi ke machine event, trace lokal, Desktop, dan MCP `_meta`. Penolakan JSON-RPC yang sudah diterima adalah failure; gangguan transport MCP setelah request dikirim tetap unknown. Field outcome opsional agar event lama dan executor pihak ketiga tetap kompatibel. Detail wire ada di [event model](OUTPUT_EVENT_MODEL.md) dan [protocol](OUTPUT_PROTOCOL_SPEC.md).
- Override reasoning disimpan di `reasoningEfforts[modelId]` dan mengalahkan fallback provider-wide `reasoningEffort`. Memilih `default` menghapus override agar mewarisi fallback provider bila ada; tanpa fallback, parameter dihilangkan. Hanya keluarga model yang mendukung menerima knob. CLI dan Desktop memakai provider config yang sama.

- `src/session/verification.ts` + `src/tools/evidence.ts`: identitas invokasi milik aplikasi, intent/receipt yang di-await, observasi eksplisit, idempotency, dan korelasi efek anak — semuanya di jurnal mutasi yang sama.

- `src/ui/render/`: `theme.ts` (getter `c`/`glyphs`, palet level-aware 16/256/truecolor), `width.ts` (kolom), `sanitize.ts` (hanya SGR lewat), `ledger.ts` (status word/glyph/paint + run-marker bersama untuk TUI & linear), `hint.ts` (grammar hint `kunci label` spasi-only), `list.ts` (`listRow` marker `›` + kolom tetap), `notice.ts` (notice sukses/error/info), `markdown.ts`, `markdown-layout.ts` (layout markdown untuk kolom chat terpusat), `markdown-table.ts` (parser pipe-table streaming), `table-grid.ts` (grid budget terminal), `cells.ts` (framebuffer sel grapheme+SGR + diff "tulis-ulang ekor" untuk penulisan inkremental), `composer-wrap.ts` (wrap composer inkremental), `chat-column.ts` (geometri kolom tengah v0.34: `chatCols` tetap 120 di 120 kolom, menyempit ke 100 (50%) di 200, lalu `floor(cols/2)`; padding kiri/kanan, di bawah ambang chat penuh; footer/composer mengikuti; sejak v0.36 satu-satunya sumber `composerWidth()`/`chatWidth()` untuk lebar prompt, kursor, dan prefix adaptif — cap v0.37 = `min(chatCols, 100 + floor(max(0, chatCols-100)/4))`, prefix `minicode › ` bila `w−14 ≥ 24`), `agent-progress.ts` (format agregat `✦` progres sub-agent di chat), `tool-label.ts` (resolusi locale OS via `Intl` + `formatActivityLabel` / `cleanAutoTarget` yang memprioritaskan `intent` dari `args.label` tool terbuka / `delegate_task.name` serta menyediakan auto-label manusiawi 0-token untuk tool sederhana → label aktivitas tool `› …`, sumber tunggal untuk TUI dan `src/ui/assistant/simple.ts`; narasi/model tetap memakai `/lang`), `highlight.ts diff.ts table.ts wrap.ts money.ts errors.ts` (`errors.ts` menyertakan `formatLabeledToolFailure` & `friendlyToolFailureTag` agar seluruh kegagalan tool ringkas seragam tanpa duplikasi command mentah). Modul sidebar lama (`sidebar-layout.ts`, `sidebar.ts`, `sidebar-model.ts`, `activity-format.ts`) dan view `window.ts` tidak lagi dipakai untuk panel samping sejak v0.34; parsing reasoning inkremental tetap dijaga `test/perf-no-quadratic.test.ts`.
- `src/presentation/`: `events.ts` mendefinisikan event presentasi dan registry durability; `adapter.ts` memetakan runtime ke `DomainEvent`; `reducer.ts`/`model.ts` membangun state replayable dan ringkasan turunan; `store.ts` menyimpan referensi konten; `projection.ts` membentuk envelope `minicode.output.v1` dan kategori error machine. `src/session/persistence.ts` dibantu `src/session/db/{schema,runs}.ts` menyimpan log `presentation_events`, `runs`, dan `messages` dengan fidelity `reasoning`/`is_error`; `src/session/rewind.ts` merangkai restore checkpoint + `branchSession` + record rewind agar `/undo` memindahkan percakapan dan workspace bersama. `src/task/store.ts` dibantu `src/task/db/{types,schema}.ts` mengelola `.minicode/tasks.db`. `cli/setup.ts` (delegating bridge presentasi via `cli/bootstrap/presentation-bridge.ts`) memiliki bridge exhaustive `toPresentationEvent()`; renderer TUI/linear/machine memakai keputusan policy via injeksi `PresentationPolicy`.
- `src/policy/`: `context.ts` (estimator sadar-densitas kode/JSON + kalibrasi usage), `context-window.ts` + `context-window-catalog.ts` (resolve window: config → katalog → models.dev → fallback 131.072/128K), `bpe.ts` + `tokenizer-registry.ts` (tokenizer BPE presisi on-demand dari HuggingFace, cache lokal, fallback densitas), `compaction.ts` (kompaksi LLM + mekanikal, anti-drift/anti-thrash cooldown re-arm, prefer provider sesi), `autonomous-loop.ts` (orkestrator multi-epoch otonom, rolling hourly spend cap, stagnation circuit breaker), `recovery-budget.ts` (pemulihan transient + outage cooldown otonom Tier-2), `usage.ts`/`pricing.ts` (estimas biaya + models.dev).
- `src/lib/`: utilitas inti bebas-lapisan UI termasuk `liveness-clock.ts` (timer >24,85 hari aman via `setSafeTimeout`, `createActivityDeadline` monotonik & deteksi lompatan jam sleep/wake OS) dan `safe-open.ts` (`createSafeScanReader` dengan cache `realpath` parent + verifikasi `lstat`/`O_NOFOLLOW`/`fstat` untuk scan paralel berkapasitas aman).
- `src/repo/`: `repomap.ts` (penemuan berkas terpagari `git ls-files`, quick-stamp cache terstratifikasi, rank repo-map `< 20 ms` + enrichment simbol LSP aditif) dan `dep-graph.ts` (engine graf dependensi statis hibrid: `Bun.Transpiler.scan` `"ts"`/`"tsx"` + pass bertopeng untuk `import type`/`export ... from` + parser polyglot, resolver alias `tsconfig`/`package.json#imports`, Tarjan SCC untuk siklus runtime, sentralitas non-test, dan query `impact` BFS — bebas lapisan UI tanpa `spawn` tambahan).
- `vendor/minicore/src/core/types.ts` menetapkan `ToolOutcome`; setiap hasil yang dipasangkan kernel membawa outcome dan `isError` yang konsisten, termasuk executor custom. `src/tools/outcome.ts` menormalkan exit code, timeout/unknown, permission, dan hasil kosong di execution boundary. Runner masih mempertahankan teks `exit N` untuk kompatibilitas model, tetapi adapter presentasi memakai outcome bertipe; pembacaan marker hanya fallback untuk extension/riwayat lama. Desktop menyimpan kategori itu dan MCP meneruskannya lewat `_meta`. `todo_write` menerima patch `updates` + `add` atomik, mem-preflight task canonical, dan `todo_read` membaca TaskStore sebagai sumber utama agar retry tidak memakai proyeksi JSON usang.
- `src/tools/`: selain tool file/shell/memory/task, mencakup `dep_graph.ts` (tool read-only #42 `summary`/`file`/`impact`/`cycles` berjail `cwd`), `lsp.ts` (9 tool LSP: 6 baca + 3 penulis — `rename`, `format`, `code_action` — dengan error fail-closed simetris lewat `src/lsp/client.ts` berisolasi monorepo `(ext, projectRoot)`; jalur WorkspaceEdit bersama di `lsp-edit.ts`), `move_file.ts`/`delete_file.ts` (peringatan importer graf + `didClose` + invalidasi cache), dan `grep.ts` (fallback JS paralel `createSafeScanReader` berprioritas source non-test).
- `src/task/`: selain `store.ts`/`scheduler.ts`/`trigger.ts`, mencakup `autonomous-policy.ts` (default read-only 6S untuk `DISCUSS`), `autonomous-build-policy.ts` (eksekusi otonom terjail di workspace saat `WorkMode = EXECUTE`/`BUILD`), `autonomous-context.ts`, `autonomous-adapter.ts`, dan `production-scheduler.ts` (termasuk hook `verifier` pasca-attempt).
- `src/ui/input/`: `askLine`, `prompt-engine` (grapheme `Intl.Segmenter`, streaming decoder, bracket-paste, mouse X10/SGR press/drag/release + wheel dinormalisasi; selection app-level di TUI). Sejak v0.37 bracketed paste aktif (`?2004h`/`?2004l`, di luar frame I1) di TUI, `askLine`/`askSecret`, dan output-window; `Ctrl+A` = `selectAll` bila composer kosong & dropdown tertutup (else Home); `Ctrl+C` menyalin juga saat drag aktif. Sejak v0.34 tidak ada pane: wheel selalu meng-scroll chat; `PgUp/PgDn` scroll chat, `Shift+PgUp/PgDn` setengah halaman, `Home/End` (prompt kosong) ke top/ekor chat. Shortcut pane lama (`Alt+PgUp/PgDn`, `Ctrl+PgUp/PgDn`, `Ctrl+O` detail Live, wheel per-pane) dihapus bersama sidebar — alasannya: tidak ada lagi target visual untuk di-scroll atau dibuka.
- `src/ui/screens/`: view murni `picker/wizard/model-manager/provider-manager/form/dialog/output-window`; `output-window.ts` = jendela readout command ber-scroll di atas chat (v7.18).
- `src/ui/assistant/simple.ts`: printer linier + clipboard OSC52. `turn-status.ts`: garis transient. `approval/prompt.ts`: `promptAsk/promptAskText`.
- `src/daemon/`: hosted-session runtime, discovery (+ cross-process `daemon-start.lock`/`daemon-boot.lock` & peluncur bersama `src/daemon/launcher.ts` dengan idle auto-reap), framed IPC/capabilities (termasuk `unsubscribe`, `cancelSession`, `state_changed` broadcast, `session.context`, `scheduler.action`, dan `multi_session` pool hingga 6 sesi konkuren per workspace dengan isolasi singleton per-sesi), replay, approval/ask brokerage, child supervision, dan ordered shutdown; komposisi melalui `cli/commands/daemon.ts`, `cli/commands/daemon-interactive.ts`, dan adaptor thin-client TUI `cli/daemon-tui-session.ts` untuk konsumen CLI (dengan katup `--standalone` / `MINICODE_DAEMON_TUI=0`) serta `desktop/` (Electrobun standalone dengan bundled `minicode-core`).
- `src/runtime/`: admission dan execution kernel aplikasi (`dispatch.ts`, `execution-kernel.ts`, `production-execution.ts`) serta recovery (`recovery.ts`).
- Kualitas: `bench/`, `scripts/` (coverage/pack/telemetry/vendor), `experiments/` (adversarial).
