# Audit Total — semua fitur 2026-12-09

Status: audit, belum diperbaiki. Ini indeks total: temuan WorkMode/PermissionMode, performa arsitektur, UI/UX Desktop, dan UI/UX CLI sudah ada di file pendamping; file ini menambahkan 8 klaster fitur yang diaudit hari ini.

File pendamping:
- `2026-12-09-audit-work-permission-mode.md` (15 temuan — sudah diperbaiki)
- `2026-12-09-audit-performa-arsitektur.md` (TUI/Desktop/startup/persistensi/timeout)
- `2026-12-09-audit-ui-ux-desktop.md` (5 high, 6 medium, 4 low)
- `2026-12-09-audit-ui-ux-cli.md` (4 high, 7 medium, 3 low)

Total baru di file ini: 64 temuan (8 klaster × 8). Pola umumnya: **ketidaklengkapan senyap** (error ditelan, hasil parsial tampak lengkap, kegagalan tampak kosong) dan **default yang longgar** yang hanya aman karena pemanggil produksi mengompensasinya.

---

## 1. Core Runtime / Model Loop

| Sev | Kat | Temuan | Bukti | Dampak |
|---|---|---|---|---|
| High | bug | Step terakhir habis untuk tool, jalur teks akhir tak tercapai | `vendor/minicore/src/core/loop.ts:102,446,368` | Jawaban penutup hilang; turn lanjutan dipaksa |
| High | edge | Satu tool tak kooperatif menggantung `drained` seumur sesi | `src/policy/executor.ts:338,354` | Semua batch berikutnya antre di belakang predecessor hang |
| Medium | bug | Hasil tool berupa part gambar dihitung token sebagai JSON per-byte | `vendor/minicore/src/core/tokens.ts:128-129` | Tekanan konteks palsu → kompaksi/overflow prematur setelah baca gambar |
| Medium | bug | Tiap `context:compacted` menghapus jendela denial no-progress | `src/app/session.ts:1846`, `src/policy/no-progress.ts:1044` | Siklus deny→compact→deny menghindar dari guard tanpa batas dalam satu turn panjang |
| Medium | gap | Wire request pakai `registry.list()`/`s.system` statis, budget pakai versi live | `vendor/minicore/src/core/loop.ts:471,479,580` | Pengguna kernel standalone: budget/wire tak cocok (host menambal di `session.ts:1482`) |
| Medium | dead | `onController.noteTurnCompleted` tak pernah dipanggil | `src/policy/compaction.ts:701-702,766` | Re-enable thrash 3-turn mati; hanya fallback 10 menit yang hidup |
| Medium | gap (suspected) | Idle watchdog mati tanpa konfigurasi; daftar touch melewatkan pengumpulan `tool_call` senyap | `vendor/minicore/src/core/session.ts:422,463`, `loop.ts:292` | Stall gantung sampai timeout keras, atau respons tool-call aktif ter-abort palsu |
| Low | bug | `fixed` diisi total token, bukan fixed context token | `vendor/minicore/src/core/loop.ts:218,591` | Error fixpoint salah diagnosis → keputusan eskalasi jendela host (`session.ts:1944`) menerima biaya ekor pesan, bukan biaya instruksi/skema |

## 2. Builtin Tools

| Sev | Kat | Temuan | Bukti | Dampak |
|---|---|---|---|---|
| High | bug | Gagal `rev-parse HEAD` ditelan jadi `""`, tak terbedakan dari repo baru | `src/tools/git.ts:429` | Index kosong di-seed; bisa membuat orphan root commit, bukan berhenti |
| Medium | bug | Glob berhenti di batas filesystem-order lalu mensort subset arbitrer, tanpa penanda truncasi | `src/tools/glob.ts:97` | File cocok bisa hilang senyap |
| Medium | gap | Direktori tak terbaca ditelan sebagai kosong; baris terlalu panjang dilewati fallback JS | `src/tools/grep.ts:360,294`, `src/tools/context.ts:212` | Pencarian parsial dilaporkan sebagai "tidak ada match" biasa |
| Medium | bug | Rollback rename multi-file yang gagal sendiri ditelan | `src/tools/lsp.ts:623` | Workspace setengah-ter-rename tanpa sinyal ke pemanggil |
| Medium | gap (suspected) | Fallback governance fail-closed hanya saat callback nullish; default `{}` | `src/tools/task.ts:673,662` | Komposisi tak ter-wire: anak tanpa batasan bash |
| Medium | gap (suspected) | `permissionMode` hilang menonaktifkan guard forced-explore | `src/tools/task.ts:860` | Delegasi gaya-library tanpa konteks izin menghasilkan anak non-explore |
| Low | edge | `timeoutMs` eksplisit tanpa clamp atas | `src/tools/bash.ts:448`, `src/tools/code_run.ts:69` | Nilai >2^31 overflow `setTimeout`, langsung selesai alih-alih timeout diminta |
| Low | gap | Job background selesai hanya di-reap saat job baru/`bash_output` | `src/tools/bash.ts:307` | Daemon/sesi panjang menahan record job, buffer, handle proses tanpa batas sampai teardown |

Catatan positif sub-agent: tools sudah sangat dikeraskan (truncasi tertanda, scrub rahasia, jail path, buffer terbatas). Sisa risiko dominan = **ketidaklengkapan senyap**.

## 3. Session / Persistence / Resume

| Sev | Kat | Temuan | Bukti | Dampak |
|---|---|---|---|---|
| High | bug | Undo/redo non-strict menelan kegagalan tapi tetap menulis marker & menggeser index | `src/session/checkpoint.ts:716` | Undo parsial/no-op dilaporkan sukses |
| High | bug | Rollback rewind gagal → intent durable dikarantina, workspace setengah transisi tanpa jalur retry | `src/session/rewind.ts:544` | Intent hilang; keadaan workspace tak diketahui |
| Medium | edge | Lock rewind dinilai basi dari mtime beku, tanpa heartbeat; `finally` holder asal menghapus lock penerus | `src/session/rewind.ts:237,283` | Rewind sah >10 menit bisa dicuri; lock penerus terhapus |
| Medium | bug | Resume sesi yang crash mid-turn justru tak memunculkan notice pemulihan | `src/session/turn-marker.ts:86` | Kasus persis yang ada untuk marker tak pernah terdeteksi |
| Medium | gap (suspected) | Pagar epoch opsional; flush sub-agent live tanpa epoch menelan error | `src/session/persistence.ts:722`, `cli/index.ts:227` | Penulis anak basi/tetainted tetap bisa append event yang menabrak baris pemilik sah |
| Medium | edge (suspected) | `withCheckpointLock` hanya promise-chain in-process | `src/session/checkpoint.ts:43` | Dua proses checkpoint/undo satu sesi balapan load→save, update manifest hilang senyap |
| High* | edge (suspected) | Tabel legacy `threads`/`history_projections` dengan PK non-P2.4 + baris → `assertEmptyTableForRebuild` lempar di open | `src/session/db/schema.ts:563` | *Bila terpicu*: setiap open `sessions.db` gagal sama — DB bata, bukan migrasi |
| Medium | bug | Pruning shadow-ref fire-and-forget setelah eviction, tak ada di tempat lain | `src/session/checkpoint.ts:601` | Crash/exit antara save manifest & prune membocorkan `refs/minicode/*` + objek git tanpa batas |

## 4. Providers / Config / Models

| Sev | Kat | Temuan | Bukti | Dampak |
|---|---|---|---|---|
| High | bug | `mergeDiscoveredCapacity` menghapus default provider-wide `*` begitu endpoint melaporkan model mana pun | `src/providers/provision.ts:124` | Model terdampak jatuh ke jendela katalog/default |
| Medium | bug | Cabang Anthropic tak pernah meneruskan `enablePromptCaching` | `src/providers/build.ts:64` | Nilai `false` tersimpan diabaikan; `cache_control` tetap terkirim |
| Medium | bug | `detectAndSave` mempertahankan `reasoningEffort` provider-wide tapi membuang map per-model `reasoningEfforts` | `src/providers/provision.ts:243` | Pilihan effort per-model diam-diam reset ke default/kosong |
| High | gap (suspected) | Hint provider dari substring `anthropic` di URL mana pun, tanpa probe protokol | `src/providers/detect.ts:262` | Gateway Anthropic-compatible di URL lain tersimpan sebagai OpenAI (dan sebaliknya) → 404 wire salah saat inferensi |
| Medium | bug | Hanya hasil empty+auth-failed yang ditolak; endpoint tanpa `/models`usable tersimpan sebagai provider nol-model "sukses" | `src/providers/provision.ts:208` | Provider kosong dilaporkan berhasil di jalur `config add` CLI |
| Medium | gap (suspected) | `findPrice` iterasi table-major sebelum panjang kunci | `src/policy/pricing.ts:410` | Kunci prefix pendek di overlay models.dev menaungi match built-in persis lebih panjang → harga/varian salah, `--budget` miring |
| High | gap | `writeConfigAtomic` menulis `apiKey` provider sebagai JSON plaintext, termasuk config lokal repo | `src/config.ts:321` | Commit `.minicode/config.json` membocorkan kunci hidup; keystore murni opt-in |
| Medium | gap (suspected) | `saveProvider` hanya update entri pertama ber-id sama; load-merge & router last-wins | `src/providers/provision.ts:44` | Duplikat id pra-ada: save segar kalah senyap saat runtime |

## 5. Memory / RAG / Skills

| Sev | Kat | Temuan | Bukti | Dampak |
|---|---|---|---|---|
| Medium | bug | Kaskade gagal senyap: semua catch kosong; kegagalan embedding HTTP/JSON mengembalikan null tak tercatat; error DB → `[]` | `src/app/rag-layer.ts:89,112,114,121`, `src/memory/vector.ts:518,521-522,1352-1354,1403-1405,499` | Store rusak tak terbedakan dari "tak ada memori" (`memoryHits=0`) |
| Medium | bug | Endpoint pertama gagal internal → degradasi keyword-only tetap menghentikan loop kandidat | `src/app/rag-layer.ts:86-88,98,100-113` | Endpoint redundan tak pernah dicoba; hit salah dilabeli "hybrid vector+keyword" |
| Medium | bug | `trackAccess` default mutating (`!== false`) | `src/memory/vector.ts:1305,1478-1484` | Pemanggil yang lupa flag menulis `access_count` di konteks readonly/plan (bench melakukannya) |
| Medium | bug | Retrieval "readonly" tetap membuka DB writable (WAL/DDL/migrasi, mkdir); tanpa `.minicode` lokal, jatuh ke DB global | `src/memory/vector.ts:1381,232-233,249-265`, `src/lib/db-path.ts:25-35` | Baca read-only tetap menulis skema; lokasi penyimpanan diam-diam global |
| Medium | gap/dead | Pruning TTL/cap hanya di jalur tulis `addMemory`; `pruneTTL` tanpa pemanggil produksi; `VACUUM` di modulo persis 1000 | `src/memory/vector.ts:708-732,852,855,1526` | Store read-mostly/import tumbuh melewati TTL 180h/cap 5000 tanpa batas; ukuran file jarang menyusut |
| Medium | edge | Fallback keyword hanya recent-300 + FTS/LIKE 5 kata pertama | `src/memory/vector.ts:1328,1337,1368-1369,1412-1416` | Query parafrase/sinonim/terjemahan melewatkan baris vektor lama; embedding dilewati bila pool terpilih tak punya vektor |
| Medium | dead/gap | Cache skill single-slot 5 menit, `invalidateSkillCache` tak pernah dipanggil; `GLOBAL_SKILLS` membekukan homedir saat import | `src/skills/loader.ts:172-173,188,212-214,24` | Tambah/edit/hapus skill tak terlihat ≤5 menit; cwd bergantian thrash slot; `MINICODE_HOME` diabaikan tak seperti memory |
| Low | edge (suspected) | Slug skill duplikat last-win dalam urutan `readdir` tak terurut; `findSkill` exact-match saja | `src/skills/loader.ts:75,106-112,206-207,230` | Presedensi tergantung platform tanpa peringatan; `/Name` varian kapital meleset senyap |

## 6. MCP / LSP / Extensions

Tidak ada marketplace/extension loader — globs `**/*market*`/`**/*extension*` kosong; "extension" hanya tipe event streaming. Permukaan trust ekstensi efektif = perintah server MCP/LSP dari config.

| Sev | Kat | Temuan | Bukti | Dampak |
|---|---|---|---|---|
| Medium | exhaustion | `listAll` cap 100 halaman tapi tanpa cap total item/byte; frame 8 MiB | `src/mcp/client.ts:580,438` | Server hostil/buggy memaksa ~800MB ke `this.tools` saat connect sebelum gagal |
| Medium | timeout | `notifications/progress` me-reset timer SEMUA request pending; batas 10× | `src/mcp/transport.ts:301-304,114`, `http-transport.ts:343` | Handshake 15s bisa melar ~150s; ×6 reconnect (`client.ts:458`) → stall ~15 menit |
| Medium | recovery | Handler `exit` LSP gagalkan request tapi tak bersihkan `opened`; `reopenDocuments` hanya jalur supervisor | `src/lsp/client.ts:269,375-384` | Tool call me-respawn server sebelum restart supervisor: server baru tak tahu dokumen (skip didOpen) |
| Medium | partial | Rollback rename LSP ditelan per file (sama dengan temuan Tools #4) | `src/tools/lsp.ts:623` | Workspace setengah-rename tanpa sinyal |
| Medium | trust | Pin skema di `.minicode/mcp-schema-pins.json` bisa di-seed repo klon; dengan `--allow-local-config`, perintah MCP/LSP repo auto-spawn di start sesi | `src/mcp/client.ts:325`, `src/app/tool-layer.ts:167`, `src/config.ts:389` | Skema drift/malas terberkati repo; satu-satunya batas = env-scrubbing, tanpa tanda tangan/konfirmasi per-server |
| Low | size | Jalur konten `isError` melempar teks server tanpa cap 100k yang dipakai jalur sukses | `src/mcp/client.ts:703` | Teks error multi-MB mencapai konteks model (hanya cap frame 8MiB) |
| Low | partial (suspected) | Rename memakai snapshot prepare-time tanpa re-read/change-check saat tulis | `src/tools/lsp.ts:571,613-617` | Edit konkuren antara prepare & write tertimpa senyap (lost update) |

Ter-verifikasi sehat: config lokal opt-in gated (`config.ts:389`), output `mcp_read/prompt` ter-cap hilir (`mcp_call.ts:154,194`), server MCP selalu menjalankan permission check (`server.ts:148`).

## 7. Hooks / Policy / Sandbox / Autonomous

| Sev | Kat | Temuan | Bukti | Dampak |
|---|---|---|---|---|
| High | escape | Worker autonomous BUILD dapat host `bash`/`code_run`, `restrictBash` default false; Windows tanpa OS sandbox → jail hanya cek argumen perintah | `src/task/autonomous-build-policy.ts:91,28-31` | Script in-workspace bisa baca/tulis/network bebas; jail mudah dilewati |
| High | runaway | Epoch max-steps diberi kredit `progressed:true` oleh semua pemanggil | `src/policy/autonomous-loop.ts:206,91-96`, `cli/commands/exec.ts:405`, `cli/index.ts:863`, `cli/tui.ts:1835` | No-progress breaker ter-reset tanpa bukti progres; epoch tak terbatas + tanpa cap budget → loop selamanya |
| Medium-High | hang | `idleTimeoutMs` tanpa `timeoutMs` eksplisit → wall-clock `Infinity` | `src/task/autonomous-context.ts:376` | Turn streaming drip lambat tak pernah timeout; worker gantung tanpa batas |
| Medium-High | race (suspected) | `execute()` tak memvalidasi ulang kepemilikan claim/incarnation; `assertContextBelongsTo` tanpa pemanggil produksi | `src/task/autonomous-context.ts:447,652` | Eksekusi tersupersede mungkin tetap menulis mode EXECUTE selagi pengganti juga jalan (cancel attach sesi-terhapus hanya mitigasi sebagian) |
| Medium | leak | Seluruh prompt user diteruskan ke setiap hook via env `MINICODE_HOOK_CTX` | `src/hooks/run.ts:107`, `cli/setup.ts:3948` | Prompt mungkin-berisi-rahasia terekspos ke kode hook repo-lokal & inspeksi proses same-user |
| Medium | leak/inject (pola confirmed) | Env hook difilter hanya pola NAMA | `src/hooks/run.ts:90`, `src/policy/scrub.ts:171-193` | Variabel loader `NODE_OPTIONS` lolos ke proses hook Node; nilai kredensial nama-innocuous tak dicek nilai |
| Medium | downgrade | Mode sandbox tak dikenal/typo tidak ditolak; eksekusi jalan unsandboxed di host + notice saja | `src/policy/sandbox-policy.ts:84,88` | Dengan permission mode eksplisit, bahkan downgrade allowlist tak ada |
| Low-Medium | over-restrict | File non-direktori `nlink>1` dianggap di luar root | `src/policy/jail.ts:139` | File hardlink sah in-workspace (mis. pohon `cp -al`) ditolak palsu |

Ter-verifikasi sehat: klaim scheduler atomik (revision+kapasitas) di `scheduler.ts:728`, jail hook lokal ada, sandbox eksplisit docker/os fail-closed di startup (`sandbox-policy.ts:140`).

## 8. Surfaces — CLI Commands / Daemon / Desktop RPC

| Sev | Kat | Temuan | Bukti | Dampak |
|---|---|---|---|---|
| Medium | skew | Desktop hanya cek `welcome.interactive`; `protocol/coreVersion/capabilities` tak pernah divalidasi | `desktop/src/bun/daemon-manager.ts:1311`, `src/daemon/protocol.ts:82-85`, `src/daemon/client.ts:232-248` | Daemon lama/inkompatibel diterima, gagal belakangan dengan error per-op buram alih-alih jalur upgrade bersih |
| Medium | swallow | Gagal `session.history` dirender sebagai transkrip kosong; gagal `workspace.meta` default bahasa `"id"` senyap | `daemon-manager.ts:1946,1684,1966` | Sesi nyata tampak kosong → prompt disubmit ulang/duplikasi |
| Medium | race (suspected) | Setelah deadline boot-lock 4s, host `break` dan boot tanpa lock (ambang stale 15s) | `src/daemon/host.ts:206,197` | Dua daemon satu workspace balapan menimpa `daemon-endpoint.json`; salah satu tak terdiscover |
| Low | scope | `ping` dijawab sebelum ready-gate; `hello` diterima di state koneksi mana pun tanpa guard `state==="new"` | `src/daemon/server.ts:327,336` | Probe liveness tak terautentikasi; rebind scope/consumer mid-stream pada koneksi mapan |
| Low | expiry | `#onAck` satu-satunya handler ready-state yang tak memanggil `#ensureCapAlive` | `src/daemon/server.ts:589` | Koneksi capability kedaluwarsa/dicabut tetap bisa persist offset ack |
| Low | discovery | `#buildInfoFromDiscovery` lapor `alive: connected \|\| Boolean(ep)`, pid dari lease tanpa pencocokan incarnation | `daemon-manager.ts:1184`, kontras kontrak `discovery.ts:12-15` | Melaporkan incarnation/pid daemon asing/basi |
| Low | swallow | `steerTurn` membuang refusal, return `{steered:false}`; skema RPC tak punya field error | `daemon-manager.ts:2338`, `desktop/src/shared/rpc.ts:282-285` | UI tak bisa bedakan SCOPE_DENIED/SESSION_MISMATCH dari steer no-op jinak |
| Low | flag | Daemon pakai `sub.includes("--json"/"--help")` mentah; config pakai `args.includes("--local")` | `cli/commands/daemon.ts:81,85`, `cli/commands/config.ts:181`, parser benar `cli/args.ts:124-153` | Nilai token mirip-flag (mis. nilai `--prompt` berisi `--local`) membalik perilaku mode/help/exit |

---

## Pola lintas fitur (akar bersama)

1. **Ketidaklengkapan senyap** — error ditelan (".catch(()=>{})", `skipped`, `[]`, `""`), hasil parsial tampak lengkap, kegagalan tampak kosong. Muncul di: grep/glob, undo/redo, rewind, RAG, RPC Desktop, history RPC.
2. **Default longgar yang hanya selamat karena pemanggil produksi** — `trackAccess !== false`, governance `{}`, epoch opsional, `permissionMode` hilang, sandbox typo. Library/bench/jalur tak ter-wire menjadi tak aman.
3. **Klaim sukses tanpa bukti** — undo yang gagal dilaporkan sukses; provider nol-model "sukses"; hybrid yang sebenarnya keyword-only; "unrestricted tak pernah persist" yang ternyata persist (sudah diperbaiki di audit WorkMode).
4. **Timeout/tabrak dinding waktu** — progress/reset handshake MCP, wall-clock Infinity autonomous, boot-lock 4s vs stale 15s, provider first-byte/idle panjang (audit performa).

## Urutan penanganan yang disarankan (bila setuju)
1. Keamanan/kehilangan data: H1 approval CLI/Desktop (file pendamping), sandbox escape autonomous, hook env prompt, apiKey plaintext, rewind/checkpoint undo palsu.
2. Loop tak berujung: autonomous-loop progressed palsu, executor drained hang, core loop step terakhir.
3. Ketidaklengkapan senyap: tandai truncasi/error di grep/glob/RAG/RPC; jangan render gagal sebagai kosong.
4. Default fail-closed: trackAccess, governance, epoch wajib, permissionMode hilang.
5. Sisanya: dead code (noteTurnCompleted, pane settings mati, Tangga footer), pertumbuhan tak terbatas (checkpoint refs, vector store), lock/race kecil.
