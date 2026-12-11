# Audit Mendalam 2026-12-09 — verifikasi kode per temuan

Status: audit mendalam, belum diperbaiki.
Metode: baca ulang kode aktual per klaim dari audit sebelumnya (4 file pendamping + `2026-12-09-audit-total.md`). Verdict per temuan: **CONFIRMED** / **NUANCED** (mekanisme benar, dampak berbeda dari dugaan awal) / **REFUTED**.

Temuan baru/berubah terpenting dibanding daftar awal ditandai ★.

---

## 1. Core Runtime / Model Loop

### C1 ★ Step terakhir hilang — CONFIRMED dengan nuansa persistensi
- `vendor/minicore/src/core/loop.ts:102` cek `stepIndex >= maxSteps` sebelum provider call; `stepIndex++` hanya setelah tool step (`446`) dan steering continuation (`379`); respons teks saja tidak menambah step (`368-383`).
- Trigger: `maxSteps=1`, call pertama mengembalikan tool calls → eksekusi tool → `stepIndex=1` → iterasi berikutnya throw sebelum teks penutup bisa dihasilkan.
- Nuansa: tool step yang selesai tidak hilang — `session.ts:339-344` commit sampai batas step aman, host eskalasi limit di `src/app/session.ts:1953-1955`. User tetap butuh continuation untuk prosa akhir.
- Dampak riil: turn berakhir error alih-alih jawaban penutup; bukan kehilangan kerja tool.

### C2 Executor `drained` meracuni sesi — CONFIRMED
- `src/policy/executor.ts:335-347`: `running = drained.then(runBatch)`; `drained = running.then(noop, noop)`; pemanggil hanya race `running` vs cancelled (`355`).
- Executor dibuat sekali per sesi (`session.ts:1675`). Satu tool yang mengabaikan signal & tak pernah settle → `drained` pending selamanya → semua batch berikutnya tak pernah memanggil tool-nya (turn teks provider masih bisa jalan).
- Dampak: satu tool hang = sesi lumpuh untuk tool sampai executor dibuat ulang. Ini kandidat kuat "hang" yang dirasakan user.

### C3 ★ Token gambar salah harga — NUANCED (bukan ledakan JSON, melainkan flat 1.500)
- Untuk content-part array: `types.ts:6-8` gambar bertipe `{type:"image", data:Uint8Array, mime}` tanpa dimensi. `tokens.ts:82-89` memanggil `estimateVisionTokens(byteLength)` → cabang tanpa dimensi selalu **1.500 token flat** (`69-80`); cabang sadar-dimensi tak tercapai lewat estimasi pesan normal.
- Jalur berbeda: string data-URL harga ~`byteLength/3` (`57-59`); `src/tools/read_image.ts:252-256` memakai estimator itu dan mengembalikan base64 string.
- Dampak riil: gambar content-part besar/resolusi tinggi **underpriced** di 1.500 → tekanan budget/kompaksi tertunda; gambar kecil overpriced di angka sama. Klaim awal "meledak jadi JSON index-map" keliru arah untuk jalur array.

### C4 Kompaksi menghapus jendela denial no-progress — NUANCED
- `session.ts:1846-1848` mendaftarkan `context:compacted` → `detector.noteAssistantResponse()` (termasuk microcompaction), yang tanpa syarat membersihkan gate-denial window (`no-progress.ts:1044`).
- Siklus deny→compact→deny dalam satu turn panjang memang bisa menghindar dari guard; tetapi efeknya terbatas pada jendela denial, bukan seluruh detektor.

### C5 `onController.noteTurnCompleted` — KOREKSI: hook hidup, hanya re-arm 3-turn yang dead
- `compaction.ts:701-712` mengekspos re-enable thrash 3-turn; `onController` ternyata di-wire di `cli/setup.ts:2155-2157` dan `noteTurnCompleted()` dipanggil di `cli/setup.ts:3071`.
- Jadi yang benar-benar dead hanya jalur `resetThrash`/re-arm 3-turn; hook `noteTurnCompleted` hidup. Hanya fallback waktu 10 menit (`766`) yang menghidupkan kembali kompaksi LLM.

### C6 Idle watchdog & touch list (suspected) — tetap suspected
- `vendor session.ts:422` watchdog idle mati kecuali `idleTimeoutMs` dikonfigurasi; host tak menyetel default (hanya sanitasi `session.ts:858`). Daftar touch (`463`) melewatkan pengumpulan `tool_call` senyap (`loop.ts:292`). Bergantung konfigurasi pemanggil: stall sampai timeout keras, atau abort palsu pada respons tool-call yang aktif streaming.

### C7 `fixed` salah isi — CONFIRMED (low)
- `loop.ts:218` `const fixed = contextTokens(s)` (total) padahal dimaksudkan `fixedContextTokens` (`591`). Error fixpoint salah lapor penyebab → keputusan eskalasi jendela host (`session.ts:1944`) menerima biaya ekor pesan, bukan biaya instruksi/skema tetap.

---

## 2. Builtin Tools

### T1 ★ Git HEAD swallow → BUKAN orphan commit, melainkan commit terpotong diam-diam — NUANCED
- Swallow nyata di `git.ts:425-429` (`.catch(() => "")`).
- Nuansa menentukan: `runGit` **resolve** (bukan reject) pada exit non-zero (`git.ts:127` resolve `exit ${code}\n…`). Jadi repo HEAD-unborn normal: `rev-parse` resolve "exit 128…" truthy → `read-tree HEAD` dipilih, gagal (resolve, diabaikan), `git add` membangun temp index dari nol → root commit benar secara kebetulan.
- Jalur `""` butuh **reject**: gagal spawn (`106-109`) atau timeout 20s `AbortSignal.timeout(GIT_TIMEOUT_MS)` (`46`, `constants.ts:183`). Abort parent aman (read-tree berikutnya reject tak tertangkap, tak ada commit).
- Trigger riil: rev-parse timeout 20s/gagal spawn sementara operasi berikutnya (jendela 20s baru) sukses. Dampak: **bukan orphan** — `git commit` tetap berinduk HEAD — melainkan commit yang tree-nya terpotong (index privat ter-seed kosong → tree hanya berisi `files` scoped, tampil sebagai mass-deletion commit yang dilaporkan sukses; perbandingan HEAD pasca-commit `564-569` bahkan jalan karena `headRef===""`).

### T2 Glob berhenti lalu sort subset — CONFIRMED
- `glob.ts:97` `shouldStop: () => out.length >= lim`; walk berhenti di urutan DFS/readdir mentah (`context.ts:211-214`); lalu `out.sort()` (`110`) dan `slice(0,lim)` no-op (`111`).
- Komentar `107-109` mengklaim determinisme "sebelum memotong" — salah: yang terpotong adalah subset filesystem-order, bukan lim leksikografis pertama.
- Tak ada penanda truncasi (kontras cap-mark grep `grep.ts:1243`). Trigger: match > lim (default 100, maks 500). Dampak: model membaca hasil sebagai exhaustive dan melewatkan file yang tak pernah terlihat.

### T3 Grep senyap — CONFIRMED untuk fallback JS, NUANCED untuk ripgrep
- Direktori tak terbaca = kosong: `readdir(...).catch(() => [])` (`grep.ts:360`, walker bersama `context.ts:212`). Tanpa counter/marker/stderr.
- File tak terbaca/oversize → `null` (`430-434, 465-469`) lalu `continue` (`439`).
- Baris >100k char dilewati tanpa marker: `GREP_JS_LINE_MAX_CHARS` (`38`), `continue` di `294` (selalu untuk target single-file), `445, 479`.
- Stat direktori gagal → hasil kosong (`947-948`) tampil sebagai "no match" biasa.
- Nuansa: jalur ripgrep tidak menderita kesenyapan yang sama; klaim berlaku penuh pada fallback JS.

### T4 Rollback rename LSP ditelan — CONFIRMED
- `lsp.ts:623` restore per-file `.catch(()=>{})`, hanya error tulis asal yang di-rethrow. Rollback gagal → workspace setengah-rename tanpa sinyal.

### T5 Governance default `{}` vs fail-closed — SUSPECTED (tak berubah)
- `task.ts:662` callback default `{}`; fallback restrictBash:true (`673`) hanya saat nullish. Komposisi tak ter-wire bisa mewariskan tanpa batasan bash.

### T6 `permissionMode` hilang menonaktifkan forced-explore — SUSPECTED (tak berubah)
- `task.ts:860`. Diperlukan pemanggil library tanpa konteks izin.

### T7 `timeoutMs` overflow — CONFIRMED (low)
- `bash.ts:448` (+ `code_run.ts:69`) tanpa clamp atas; >~2^31ms overflow `setTimeout` → nyala hampir seketika.

### T8 Job background tak di-reap — CONFIRMED (low)
- `bash.ts:307`: job selesai hanya dibersihkan saat job baru mulai atau `bash_output` dipanggil. Sesi/daemon panjang yang berhenti memulai job menahan record+buffer+handle tanpa batas.

---

## 3. Session / Persistence / Resume

### P1 Undo/redo non-strict tetap maju — CONFIRMED
- `applyCheckpoint` tanpa opsi kecuali strict (`checkpoint.ts:716-717`). Undo/redo klasik tanpa strict (`894, 942`), berbeda dengan rewind-to-turn yang strict (`859`).
- Non-strict mencatat kegagalan ke `skipped` (`shadow-git.ts:501-503, 582-584, 590-591, 598-608, 621-632`) lalu return normal (`635`). Strict mengubah skip jadi error (`617, 633`).
- Undo tetap append marker jurnal & geser `currentIndex` (`900-908`), redo sama (`944-952`); hitungan file marker bahkan termasuk yang skipped (memakai `restoredFiles.length`).
- Trigger: file terkunci, checkout/delete gagal, tree tak terbaca, state non-Git. Dampak: restorasi parsial/nol tercatat durabel sebagai sukses; rekonsiliasi pointer berikutnya mengasumsikan file sudah benar (`965-970, 1040-1041`).

### P2 Rewind recovery mengkarantina intent — NUANCED (fungsional confirmed)
- `recoverRewindWorkspace` menangkap semua kegagalan `rollbackPending`, mengkarantina `pending.json` (`rewind.ts:541-548`), lalu lanjut (`551-592`); pemanggil startup juga lanjut (`cli/setup.ts:938-941`).
- Kontras: kegagalan inline rewind/redo secara eksplisit mempertahankan intent untuk pemulihan (`698-706, 806-813`).
- Nuansa: byte tidak literal musnah bila rename sukses — dipindah ke `pending.json.conflict-<ts>` (`477-484`). Tetapi tak ada kode yang membaca/mencoba-ulang artefak itu; bila rename gagal, fallback menghapusnya (`482-484`).
- Trigger: rewind terputus crash + edit manual konflik di kedua endpoint rollback (`498-502`). Dampak: retry ditinggalkan secara operasional; workspace setengah-transisi tak diketahui.

### P3 Lock rewind basi oleh waktu, tanpa heartbeat — CONFIRMED
- Lock ditulis sekali (PID+boot+creation `273-278`), dihapus di `finally` (`281-284`). Tak ada refresh mtime/`createdAt`.
- Setelah batas default 10 menit (atau limit operator `158-161`), `reclaimRewindLock` menganggap basi dan menghapus tanpa cek PID hidup (`234-248`).
- Trigger: rewind/recovery sah >10 menit. Dampak: proses kedua mencuri lock & jalan konkuren; `finally` holder asal lalu menghapus lock penerus tanpa syarat.

### P4 Stale-turn same-session tak pernah terdeteksi — CONFIRMED
- `turn-marker.ts:86`: `checkStaleTurn` return null bila `sessionId` marker == sesi yang resume; `clearStaleTurn` sama-sama menolak membersihkan.
- Dampak: kasus persis yang menjadi alasan marker ada — resume sesi yang crash mid-turn — notice pemulihan tak pernah muncul.

### P5 Epoch fencing opsional (suspected, tak berubah)
- `persistence.ts:722` fence hanya bila `!== undefined`; flush sub-agent live di `cli/index.ts:227` tanpa epoch & menelan error. Anak basi/tetainted masih bisa append event menabrak baris pemilik sah.

### P6 Checkpoint lock in-process only (suspected)
- `checkpoint.ts:43` promise-chain satu proses. Dua proses satu sesi balapan load→save; rename menang utuh, update manifest hilang.

### P7 ★ Skema legacy membatukan DB — SUSPECTED, mekanisme belum terbukti penuh
- `schema.ts:563` `assertEmptyTableForRebuild` melempar di dalam `openSessionHandle` untuk tabel legacy non-P2.4 PK berisi baris. Verifikasi mendalam tidak membuktikan jalur migrasi alternatif membatalkan ini; pertahankan sebagai suspected dengan dampak bila terpicu: setiap open gagal sama → DB bata.

### P8 Prune shadow-ref fire-and-forget — CONFIRMED
- `checkpoint.ts:601` `void import(...).catch(()=>{})`, tak ada di tempat lain. Crash/exit antara save manifest & prune membocorkan `refs/minicode/*` permanen; objek git (termasuk konten file terhapus) menumpuk tanpa batas.

---

## 4. Providers / Config

### V1 `*` terhapus saat metadata tiba — CONFIRMED (dengan nuansa kosong)
- `provision.ts:122-129`: entri previous dipertahankan hanya bila key ∈ live models. `"*"` bukan model id → selalu terlewat begitu metadata tiba (gate `98-99`) & map hasil non-kosong. `detectAndSave` mengganti utuh (`231, 242`), sync sama (`367`).
- Dampak: default operator hilang diam-diam (`context-window.ts:303-312` tak menemukan default) → model tak terdaftar jatuh ke katalog/tebakan konservatif. Melanggar aturan fungsi sendiri "user values never overwritten" (`82-85`).
- Nuansa: bila metadata hanya berisi cache flag & tak ada exact window selamat, merge menghilangkan `contextWindows` sama sekali → `*` selamat.

### V2 Anthropic prompt-caching hilang — CONFIRMED
- `build.ts:64-73` tak meneruskan `p.enablePromptCaching`; adapter mendukungnya (`anthropic.ts:26`) & `undefined`=aktif (`88-89`).
- Dampak: `false` eksplisit (config/discovery `provision.ts:148,370`) tersimpan tapi diabaikan di jalur utama; hanya bisa dimatikan global via `MINICODE_PROMPT_CACHE=0`.

### V3 `reasoningEfforts` per-model hilang saat re-detect — CONFIRMED
- `provision.ts:219-220` hanya menangkap skalar `reasoningEffort`; entri dibangun ulang (`224-244`, spread `243`) tak pernah menyalin map per-model (`config.ts:94`). `saveProvider` mengganti seluruh entri (`45`).
- Dampak: re-add/re-detect provider eksisting diam-diam kehilangan override per-model (dikonsumsi `build.ts:55,72,103`) → reset ke default provider/tak ada. Provider baru & jalur sync (`...p` `318`) tak terdampak.

### V4 Hint provider dari substring URL — NUANCED (mekanisme confirmed, dampak perlu gateway spesifik)
- `detect.ts:259-264`: lowercase seluruh URL; `/responses`→responses, lalu `anthropic`→anthropic, else openai. Tanpa probe payload/model.
- Dampak riil butuh gateway yang URL-nya mengandung `anthropic` tapi wire-nya OpenAI (atau sebaliknya) — lebih sempit dari klaim awal, tetapi probe tak ada sama sekali.

### V5 Provider nol-model "sukses" — CONFIRMED
- `provision.ts:208`: hanya empty+auth-failed yang ditolak. Endpoint terjangkau tanpa `/models` usable (dan tanpa fallback models di jalur `config add`) tersimpan nol-model sebagai sukses.

### V6 `findPrice` table-major — SUSPECTED (tak berubah)
- `pricing.ts:410`. Kunci prefix pendek overlay bisa menaungi kunci built-in persis lebih panjang.

### V7 apiKey plaintext — CONFIRMED
- `config.ts:320-322` `writeConfigAtomic` serialisasi verbatim; `updateConfigAtomic` bisa menarget `.minicode/config.json` repo-lokal. Tanpa substitusi keystore oleh pemanggil, kunci hidup tertulis plaintext; commit file = bocor kunci.

### V8 Save first-match vs resolve last-wins — CONFIRMED
- `provision.ts:44-45` update entri pertama ber-id sama; load-merge (`config.ts:394-408`) & router `byId` Map (`router.ts:159`) last-wins. Duplikat id pra-ada → save segar tertutup bayangan basi saat runtime.

---

## 5. Memory / RAG / Skills

### R1 Kaskade gagal senyap — CONFIRMED (dengan nuansa embedding)
- `rag-layer.ts:89,112,114,121` semua catch kosong tanpa log. Gagal `getSecret` (`74`), throw `searchHybrid`, gagal `buildEmbeddingCandidates` → `memoryHits=0`, `systemExtra=undefined` — tak terbedakan dari store kosong.
- `vector.ts:1403-1405` error `fetchRows` apa pun → `[]` senyap; `openGlobalDb` gagal → null→`[]` (`220-226, 1382`); DB global sekunder di `scope="all"` dibuang `catch{}` (`1401`).
- Nuansa: gagal OPEN DB (DDL post-check `396`, IOERR konstruktor) sebenarnya propagate (open di `1381` di luar try dalam) — tetapi catch rag-layer menyerapnya, hasil observabel identik.
- Nuansa embedding: endpoint rusak TIDAK collapse ke `[]` di layer vektor — `embedTexts` (`530-604`) return null di semua jalur gagal, scoring fallback keyword (`1444`). Tetap tampak "tak ada memori" bila match semu-semantik: skor keyword 0 < `MEMORY_MIN_SCORE_KEYWORD` 0.25 (`constants.ts:161`, difilter `1456-1457`).

### R2 `completedSearch` + label hybrid salah — CONFIRMED
- `rag-layer.ts:86-88` break setelah searchHybrid resolve apa pun, termasuk degradasi keyword-only internal (queryVec null). Kandidat beda-baseUrl (`21-24`) tak pernah dicoba.
- `98` label "(hybrid vector+keyword)" tanpa syarat, padahal skor adalah skor keyword, bukan blend 0.7/0.3.
- Nuansa: kandidat yang throw tidak menyetel completedSearch (loop lanjut benar); break tak berbahaya saat DB kosong (`rows.length===0` return sebelum embedding `1406`). Fallback berlabel benar "(keyword)" (`100-112`) hanya tercapai bila tak ada kandidat complete.

### R3 `trackAccess` default mutating — CONFIRMED
- Guard `vector.ts:1478` (`!== false`), terdokumentasi default-true (`1303-1304`); undefined → `UPDATE access_count` (`1481-1483`, baris lokal saja `1477`). Test adversarial menegaskan default ini (`permission-adversarial.test.ts:372`).
- Pemanggil produksi: rag-layer meneruskan opsional (`84,106`), tools/memory selalu eksplisit (`54,67,72`), CLI selalu `effectiveWorkMode==="EXECUTE"` (`setup.ts:1497`). Penghilang: `bench/runner.ts:183-187` → mutasi di home tmp hermetik (dampak kecil, pola berbahaya).

### R4 "Readonly" tetap buka DB writable — CONFIRMED (lanjutan terpotong di sub-agent, mekanisme dari kode awal tetap)
- `trackAccess:false` hanya melewati UPDATE; open tetap setup WAL & kemungkinan DDL/`user_version`, `resolveDbPath` mkdir (`db-path.ts:25-35`). Scope cwd tanpa `.minicode` → diam-diam DB global `~/.minicode/vector.db`.

### R5 Pruning hanya di jalur tulis — CONFIRMED (dari klaster awal, tak disangkal)
- `vector.ts:708-732,852,855,1526`; `pruneTTL` tanpa pemanggil produksi; `VACUUM` modulo persis 1000.

### R6 Keyword fallback dead-end — CONFIRMED (awal, tak disangkal)
- `vector.ts:1328,1337,1368-1369,1412-1416`: hanya recent-300 + FTS/LIKE 5 kata pertama; embedding dilewati bila pool tak punya vektor.

### R7 Cache skill & homedir beku — CONFIRMED (awal)
- `loader.ts:172-173,188,212-214,24`: cache 5 menit single-slot, `invalidateSkillCache` tak pernah dipanggil di `src/`/`cli/`; `GLOBAL_SKILLS` beku saat import abaikan `MINICODE_HOME`.

### R8 Slug duplikat last-win — SUSPECTED (awal)
- `loader.ts:75,106-112,206-207,230`.

---

## 6. MCP / LSP / Extensions

### X1 `listAll` tanpa cap total — CONFIRMED (aritmetika benar, ter-batas)
- `client.ts:577-593` loop `page<100`, akumulasi tanpa cap item/byte total (`587`). Cap per-frame ada: stdio produksi 8 MiB (`438`, `constants.ts:54`), HTTP sama per respons (`http-transport.ts:345,440`).
- Terburuk: 100×8MiB ≈ 800MiB JSON mentah per list; overhead objek ter-parse biasanya melebihi byte mentah. Nuansa: tools/resources/prompts ditahan bersamaan (`413-415`) → terburuk gabungan >800MiB.
- Trigger: server hostil/kompromi saat connect/reconnect discover. Dampak: OOM client di startup sesi, sebelum tool call apa pun.

### X2 Progress me-reset semua timer — NUANCED (pengali ×6 sebagian terbantahkan)
- Confirmed: frame `notifications/progress` me-reset timer SETIAP request stdio pending, abaikan progressToken/identitas (`transport.ts:301-304`). Batas keras 10× monoton (`114, 122-133`) → tools/call 30s bisa ditahan 300s. HTTP sama 10× (`http-transport.ts:158`, chunk SSE apa pun re-arm).
- Terbantahkan sebagian: ×6 tak berlaku untuk timeout murni stdio — pesan timeout `"timed out"` (`130`) gagal regex recoverable `/timeout/` (`client.ts:125`) → reconnect (`458,478`) abort di attempt 1. Stall ×6 (~900s handshake + ~10s backoff) tercapai untuk HTTP (error mengandung "timeout") atau kegagalan kelas-recoverable setelah drip dekat cap.
- Catatan: `connect()` tak meneruskan abort signal ke initialize/list (`511-523, 581-585`); abort parent hanya dihormati antar attempt/backoff.

### X3 LSP exit tak bersihkan `opened` — CONFIRMED
- Handler exit (`lsp/client.ts:269-286`) & error (`257-262`) reset started/proc + gagalkan pending, tak pernah bersihkan `opened`/`diagnostics` — beda dengan `stop()` (`546-547`).
- `reopenDocuments()` (`492-498`) satu pemanggil: supervisor restart (`375-383`), hanya bila supervisor terpasang (`294-298`).
- Jalur legacy tanpa supervisor: call berikut respawn malas via `getConnection→start` (`758-767, 236-241`) tanpa reopen; `openDocument` no-op untuk teks sama (`447-450`) atau kirim `didChange` tanpa `didOpen` untuk teks berubah (`455-458`).
- Dampak: server baru tak pernah terima didOpen → hover/definition/references senyap kosong + diagnostik cache pra-crash basi sampai dokumen ditutup/evict.

### X4 Pin skema & auto-spawn lokal — CONFIRMED path, eksploitasi suspected
- Pin di `.minicode/mcp-schema-pins.json` workspace-lokal bisa di-seed repo klon (`client.ts:325`).
- Dengan `--allow-local-config`, perintah MCP/LSP repo-defined auto-spawn di start sesi (`tool-layer.ts:167`, `config.ts:389`); env-scrubbing satu-satunya batas; tanpa tanda tangan/konfirmasi per-server.

### X5 Cap teks error MCP hilang — CONFIRMED (low)
- `client.ts:703` jalur konten `isError` throw teks server tanpa `capMcpText` 100k yang dipakai jalur sukses; hanya cap frame 8MiB. Teks error multi-MB mencapai konteks model.

### X6 Rename snapshot lost-update — SUSPECTED (low)
- `lsp.ts:571` offset dari snapshot prepare, tulis dari snapshot (`613-617`) tanpa re-read/change-check; edit konkuren tertimpa senyap.

---

## 7. Hooks / Policy / Sandbox / Autonomous

### A1 ★ Sandbox escape worker BUILD — NUANCED (bash confirmed, code_run terbantah, restrictBash default terbantah di jalur utama)
- Tool set EXECUTE memuat `bash/bash_kill/bash_output/code_run` (`autonomous-build-policy.ts:28-31`). Handler membungkus base `auto`, `allowNonTtyAsk:false`, `restrictBash: opts.restrictBash===true` (`83-93`); WorkMode EXECUTE pass-through (`work-mode.ts:170`).
- Default false hanya di level API handler. Wiring produksi menyetelnya: `setup.ts:1338` `restrictBash=allowlist` → adapter `4466`; allowlist dari fallback sandbox `index.ts:463,585`. Di Windows tanpa flag permission eksplisit, resolusi sandbox return `mode:"none"` + `fallbackPermission:"allowlist"` (`sandbox-policy.ts:105-113`) → restrictBash true. False hanya bila operator memilih eksplisit `--allow-all`/`--ask`, atau konsumen API langsung yang menghilangkannya.
- Bahkan restrictBash true: allowlist dev mengizinkan `node *`, `python *` (`permission.ts:274, 331-332`) → menjalankan script workspace = kode host by design.
- Jail sebagai cek argumen: esensialnya confirmed untuk bash. Penegakan inspeksi pre-exec (bash-guard fail-closed `1178-1197`, allowlist opsional `1389-1398`, cwd/path), lalu spawn host langsung `shell:true` bila `MINICODE_SANDBOX` unset (`bash.ts:489,516` dilewati, `562-567` spawn). Windows tanpa OS sandbox (`sandbox-policy.ts:9-11`). Lolos sekali = hak host penuh sebagai user; guard adalah blocklist.
- **code_run terbantah sebagai escape:** permission menolak tanpa `MINICODE_SANDBOX=os|docker|bzip|seatbelt` (`permission.ts:1199-1201, 1385-1387`) dan tool fail-closed tanpa backend hidup (`code_run.ts:60-64, 80-91`). Di Windows tanpa Docker ia menolak — tak pernah eksekusi di host.

### A2 Loop autonomous jalan selamanya — CONFIRMED
- Reset breaker di `autonomous-loop.ts:206`.
- Keempat pemanggil produksi mengkredit max-steps sebagai progres: `index.ts:863`, `exec.ts:405`, `daemon.ts:810` (`err===null||isStepLimit`), `tui.ts:1834-1835` (tanpa syarat `progressed:true` di dalam branch max-steps `1808`).
- Tak terbatas default: `maxEpochs` fallback Infinity (`91-96`), kedua cost cap `undefined` kecuali dikonfigurasi (`97-108`); pemanggil teruskan flag hanya bila disetel (`index.ts:829-833`, `exec.ts:361-369`, `daemon.ts:781-783`).
- Nuansa: cap ditegakkan bila dipasok (`162-190, 221-242`); cacatnya opt-in tanpa default aman. Epoch max-steps — pola stagnasi persis — tak pernah mem-trip breaker, satu-satunya rem default.

### A3 Wall-clock Infinity — CONFIRMED (Medium-High)
- `autonomous-context.ts:376`: idleTimeout tanpa timeoutMs eksplisit → dinding Infinity; turn drip lambat tak pernah timeout.

### A4 Claim ownership tak divalidasi ulang — SUSPECTED (Medium-High)
- `autonomous-context.ts:447` execute() tak revalidasi; guard `assertContextBelongsTo` (`652`) tanpa pemanggil produksi. Eksekusi tersupersede mungkin tetap menulis EXECUTE selagi pengganti jalan; cancel-attach sesi-terhapus mitigasi sebagian.

### A5 Prompt ke env hook — CONFIRMED
- `hooks/run.ts:107` seluruh prompt via `MINICODE_HOOK_CTX` (pemanggil `setup.ts:3948`). Terekspos ke kode hook repo-lokal & inspeksi proses same-user.

### A6 Env hook filter nama saja — CONFIRMED pola / SUSPECTED dampak
- `hooks/run.ts:90`; scrub hanya pola nama (`scrub.ts:171-193`). `NODE_OPTIONS` lolos ke proses hook Node; nilai kredensial nama-innocuous tak dicek.

### A7 Sandbox typo jalan unsandboxed — CONFIRMED
- `sandbox-policy.ts:84` mode tak dikenal tak ditolak; lanjut host + notice. Dengan permission mode eksplisit, bahkan downgrade allowlist tak ada (`88`).

### A8 Hardlink palsu di luar root — CONFIRMED pola (Low-Medium)
- `jail.ts:139` file non-direktori `nlink>1` dianggap luar root; pohon `cp -al` sah in-workspace ditolak.

---

## 8. Surfaces — CLI / Daemon / Desktop RPC

### S1 Desktop tak validasi welcome — CONFIRMED dengan nuansa
- `daemon-manager.ts:1311, 1334` satu-satunya cek welcome: `interactive !== true`. `protocol/coreVersion/capabilities` tak pernah dibaca, padahal server mengirim (`server.ts:405-416`, tipe drift `protocol.ts:80-85`) dan `DaemonClient.hello` menyimpan verbatim tanpa validasi field (`client.ts:232-234, 247`).
- Nuansa: protocol sebagian ditegakkan arah sebaliknya — hello klien membawa `DAEMON_PROTOCOL` (`client.ts:246`), server menolak mismatch (`server.ts:369`, `framing.ts:140-151`). Jadi bump keras gagal di connect. Yang lolos: daemon welcome ber-protocol beda/coreVersion lama/capabilities hilang sambil `interactive:true` → gagal belakangan sebagai refusal interaktif buram.

### S2 History/meta gagal → default senyap — CONFIRMED
- Jalur open utama (`daemon-manager.ts:1938-1966`): history non-ok diganti `messages:[], turns:[], usageSummary=nol` (`1953-1957`) tak terbedakan dari sesi kosong sah, sementara header live render — gagal muat tampak sah.
- Meta gagal tanpa cache valid → `lang` jatuh `"id"` (`1966`), membalik workspace Inggris ke UI Indonesia senyap.
- Pola sama di watch read-only (`1679-1697`) & NO_PROVIDER (`1863-1868`). Mitigasi sebagian: `subscribe(sid,0)` (`1973`) bisa backfill via replay, tetapi DTO messages/turns/usage/lang tetap default.
- Kontras: `getWorkspaceMeta` standalone (`2551-2555`) throw dengan benar — perilaku senyap spesifik jalur open-session.

### S3 Boot-lock tanpa lock — CONFIRMED, jendela menyempit
- `host.ts:193` deadline 4000ms; `:206` break loop akuisisi saat deadline walau `bootLock` masih null, boot lanjut; `bootLock?.release()` (`236`) no-op dalam kasus itu.
- Lock diminta `staleMs:15000` (`195-198`); `tryAcquireDaemonStartLock` hanya mencuri lockfile holder hidup setelah 15s (`discovery.ts:178, 188-190`). Kontensi pita 4–15s terselesaikan dengan KEDUA proses boot tanpa lock.
- Race: A hidup tapi lambat ke `writeEndpoint` (`218, 233`); B timeout 4s, re-probe (`211-212`) — endpoint belum ada, tak ada throw "already running" — bind port ephemeral sendiri, tulis endpoint; A kemudian menimpa. Split-brain: dua daemon hidup, endpoint/lease last-writer-wins, sesi terhosting divergen.

### S4–S8 (dari audit awal, tak disangkal verifikasi)
- `ping` sebelum ready-gate & `hello` state bebas (`server.ts:327,336`).
- `#onAck` tanpa `#ensureCapAlive` (`server.ts:589`) → capability kedaluwarsa tetap persist ack.
- Discovery lapor alive dari `Boolean(ep)` tanpa incarnation (`daemon-manager.ts:1184`).
- `steerTurn` buang refusal (`2338`) tak bisa bedakan tolak vs no-op.
- Flag mentah `includes` daemon/config (`daemon.ts:81,85`, `config.ts:181`) vs parser batas `args.ts:124-153`.

---

## Perubahan kesimpulan dari audit awal

1. **Git (T1)**: bukan orphan root commit. Dampak benar: commit tree-terpotong yang tampil sebagai mass-deletion sukses bila rev-parse timeout/spawn-gagal.
2. **Token gambar (C3)**: bukan ledakan JSON per-byte untuk array; melainkan flat 1.500 token (underpriced besar, overpriced kecil). Jalur data-URL terpisah ~byte/3.
3. **Sandbox autonomous (A1)**: bash tetap escape host di Windows; code_run BUKAN escape (fail-closed tanpa backend); `restrictBash` defaultnya di jalur produksi utama benar true — false hanya pada pilihan eksplisit allow-all/ask atau pemanggil API langsung.
4. **MCP reconnect (X2)**: pengali ×6 tak berlaku timeout stdio murni (regex gagal → abort attempt 1); tetap berlaku HTTP/recoverable.
5. **Rewind quarantine (P2)**: byte tak musnah bila rename sukses (`.conflict-<ts>`), tetapi tak ada pembaca/retry — fungsional tetap intent hilang.
6. **Executor drained (C2) & autonomous loop (A2)** terkonfirmasi sebagai dua penyebab hang/runaway paling nyata di luar timeout provider yang panjang.

## Prioritas penanganan (revisi)
1. Keamanan/kehilangan data: approval default (file pendamping CLI/Desktop), bash autonomous Windows, env hook prompt, apiKey plaintext, undo/redo palsu, rewind quarantine.
2. Hang/runaway: executor drained, autonomous progressed palsu, wall-clock Infinity, MCP progress-reset.
3. Ketidaklengkapan senyap: glob/grep/RAG/RPC history — tandai truncasi & jangan render gagal sebagai kosong.
4. Default fail-closed: trackAccess governance/epoch/permissionMode hilang, sandbox typo.
5. Dead code & pertumbuhan: noteTurnCompleted, pane settings, footer ladder, checkpoint refs, vector TTL.
