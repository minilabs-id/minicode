# Plan Perbaikan Efisiensi — hasil evaluasi 3 putaran audit (2026-12-24)

Dasar: `.audit/2026-12-24-audit-efisiensi-arsitektur-fitur.md`,
`-efisiensi-mendalam.md`, `-efisiensi-luas-mendalam.md`.
Prinsip: perbaikan kecil terukur, tanpa refactor besar, tanpa mengubah kontrak
keamanan/terminal/presentasi. Semua item sudah dicek langsung ke kode.

## 0. Klasifikasi keputusan

| # | Temuan | Bukti | Dampak nyata | Keputusan |
|---|---|---|---|---|
| 1 | `isGitRepo` tanpa `await` | `session/verification.ts:1919` | Guard mati; spawn git + filter sinkron tiap klaim completion | **Batch 0 — perbaiki** |
| 2 | CRLF kembali, test CSS merah | `desktop/src/mainview/*`, `core.autocrlf=true` | Gate lokal/flaky lintas mesin | **Batch 0 — perbaiki** |
| 3 | `syncTurnDerived` join per delta | `mainview/store.ts:486-500` | O(n²) + invalidasi cache patch DOM tiap token | **Batch 1** |
| 4 | Prompt history sync + `sleepSync` | `bun/daemon-manager.ts:537-571` | Event loop Desktop beku saat lock padat | **Batch 1** |
| 5 | Broadcast `encodeFrame` per koneksi | `daemon/server.ts:289,880-917` | JSON.stringify × N koneksi per siaran | **Batch 1** |
| 6 | SSE argumen `current + delta` | `providers/sse-bounds.ts:197` | O(n²) salin byte hingga 12 MiB | **Batch 1** |
| 7 | `realpathSync(root)` berulang di jail | `policy/jail.ts:156-178` | 2-4 syscall sinkron per entri scan | **Batch 1** |
| 8 | `spawnSync` git di async verify/checkpoint | `verification.ts:1198,2075`, `checkpoint.ts:391` | Blokir event loop per file/klaim | **Batch 1** |
| 9 | MCP journal 2× per `tools/call` | `mcp/server.ts:616,688` | O(journal) juga untuk tool read-only | **Batch 1** |
| 10 | Mask sandbox BFS per eksekusi | `sandbox/mask.ts:55-100`, `os.ts:209`, `docker.ts:191` | readdirSync hingga 2000 dir tiap `code_run` | **Batch 1** |
| 11 | Map/Set tumbuh tanpa batas | `daemon/children.ts:39`, `runtime/supervisor.ts:231-251`, `runtime/composition.ts:481` | Memori daemon/proses panjang | **Batch 2** |
| 12 | `client.next()` bocorkan listener saat timeout | `daemon/client.ts:269-282` | Listener menumpuk di klien | **Batch 2** |
| 13 | `historyLookup` `journal.readAll()` | `runtime/composition.ts:500-505` | Scan journal per dispatch | **Batch 2** |
| 14 | Query `runs` lintas sesi tanpa index | `session/db/runs.ts:148-155`, `db/schema.ts:593` | Full scan tabel runs | **Batch 2** |
| 15 | DB daemon `statSync` + prepare per op | `daemon/store.ts:57,101-141` | Syscall + kompilasi SQL di ack/approval | **Batch 2** |
| 16 | Boundary selector O(n²) | `session/context-selector.ts:539-542`, `context-assembly.ts:86-92` | Kuadratik pada sesi panjang | **Batch 2** |
| 17 | Heartbeat rewind tak ber-serial | `session/rewind.ts:410-438` | Tulis tumpang-tindih saat IO lambat | **Batch 2** |
| 18 | Lease daemon sinkron tiap 5 dtk | `daemon/host.ts:236-250`, `discovery.ts:320-356` | Event loop tersendat periodik | **Batch 2** |
| 19 | Kernel clone history per attempt | `vendor/minicore/core/loop.ts:487,264`, `session.ts:305,329` | O(n²) per sesi + retry | **Batch 3** |
| 20 | Kernel clone tool call 5× | `loop.ts:396-440` | Alokasi berlebih per step | **Batch 3** |
| 21 | `session.state` deep-copy tiap akses | `session.ts:275`, `snapshot.ts:77` | O(history) tiap host baca | **Batch 3** |
| 22 | SSE buffer O(n²) | `openai-compat.ts:741,769,771` | Frame besar + `utf8ByteLength` penuh | **Batch 3** |
| 23 | `fetch` tanpa timeout per-request | `openai-compat.ts:641`, `session.ts:398-401` | Socket menggantung sampai 600 dtk | **Batch 3** |
| 24 | Streaming markdown parse penuh per delta | `streaming-md.ts:52-77,140-190`, `index.ts:5056-5117` | O(n²) + parse HTML per frame | **Batch 3** |
| 25 | Signature/find per frame Desktop | `index.ts:5567-5577,4729`, `1420-1440`, `3045-3270` | Alokasi + `find` per frame/event | **Batch 3** |
| 26 | Typewriter `setTimeout(10)` + `shift()` | `index.ts:4897-4938` | Antrean tumbuh, O(n) | **Batch 3** |
| 27 | Config/dep-graph baca sinkron tanpa cache | `config.ts:371-405`, `repo/dep-graph.ts:416-435` | I/O + parse berulang | **Batch 3** |
| 28 | MCP stdio buffer O(n²) | `mcp/transport.ts:264-283`, `mcp/server.ts:485-520` | Salin berulang payload besar | **Batch 3** |
| 29 | Skills lokal tanpa cache | `skills/loader.ts:356-370` | Scan+parse tiap prompt | **Batch 4** |
| 30 | Policy kecil berulang | `policy/pricing.ts:410-413`, `policy/verifier.ts:173-224`, `policy/executor.ts:154`, `runtime/execution-registry.ts:190-217`, `providers/provision.ts:355-365` | Hemat kecil per panggilan | **Batch 4** |
| 31 | UI alokasi per panggilan | `render/composer-wrap.ts:279`, `render/width.ts:78-80,194`, `render/errors.ts:67`, `render/markdown-table.ts:242` | Kompilasi regex/alokasi per frame | **Batch 4** |
| 32 | Hook scan fs 4× per tool call | `hooks/run.ts:89-108,135-165` | Hanya saat `MINICODE_HOOKS=1` | **Batch 4** |
| 33 | Telemetry `appendFile` per event | `telemetry/trace.ts:363,378` | I/O kecil per event | **Batch 4 (opsional)** |
| 34 | MCP HTTP DNS `noCache` per request | `mcp/http-transport.ts:161-168` | 1 lookup per tool call | **Tunda** (keputusan keamanan) |
| 35 | `pricing` lowercase semua kunci | `policy/pricing.ts:410-413` | Tidak signifikan setelah memo urutan | **Batch 4 ringan** |
| 36 | Allowlist `JSON.stringify` penuh | `policy/allowlist.ts:144` | Sengaja: keamanan (audit #07) | **Tolak** |
| 37 | Scrub 25+ regex | `policy/scrub.ts:144-147` | Correctness > mikro-opt | **Tolak** |
| 38 | `cmd.split("")` | `policy/bash-guard.ts:331` | Alokasi kecil; risiko regresi parser | **Tolak** |
| 39 | Monolit `mainview/index.ts` | 11.5k baris | Maintainability, bukan runtime | **Tunda** |

## Batch 0 — perbaikan segera (risiko rendah, ~15 menit)

- `session/verification.ts:1919`: tambah `await` (`if (!(await isGitRepo(root)))`).
  Test: klaim completion di folder non-repo tidak memanggil git; existing
  `todo-completion-evidence`, `verification*` harus hijau.
- EOL: tambahkan `.gitattributes` (`* text=auto eol=lf` untuk `*.ts,*.css,*.html,*.json,*.md`)
  **atau** normalisasi pembacaan CSS di test (`content.replace(/\r\n/g,"\n")`).
  Pilih salah satu; tes `desktop-store` harus lulus dengan working copy CRLF
  maupun LF.

## Batch 1 — hot path user-facing (efek terasa langsung)

1. `store.ts:486`: cache per-segmen; join ulang hanya saat segmen yang
   bersangkutan berubah. `revision` hanya naik bila teks berubah.
   Uji: `store-delta-guard`, `desktop-store`, `streaming-md`.
2. `daemon-manager.ts:537`: pindahkan tulis history ke antrean async
   berurutan (chained promise) + koalesensi; hilangkan `sleepSync` dari main
   process. Uji: `prompt-history.test.ts`.
3. `daemon/server.ts:289`: `#broadcast` men-encode sekali lalu kirim Buffer
   yang sama ke semua koneksi; `#send` tetap encode untuk pesan per-koneksi.
   Uji: `p2-daemon`, `daemon-*`.
4. `sse-bounds.ts:197`: kumpulkan potongan per tool call dalam array, join saat
   final; jaga hitungan byte yang sama. Uji: `provider-*`, `sse-*`.
5. `jail.ts`: memo `realpathSync(root)` per root (Map kecil, invalidasi
   opsional tidak diperlukan karena root jarang berubah) + satu `lstat` untuk
   hardlink/symlink. Uji: `jail*`, `safe-open`.
6. `verification.ts` + `checkpoint.ts`: ganti `spawnSync` ke helper async
   `spawnGitStdoutAsync` yang sudah ada; jangan blokir loop. Uji: verification
   tampering, checkpoint.
7. `mcp/server.ts`: `journalEvidence`/`finalizeJournal` hanya untuk tool
   mutasi (`isMutationTool`), atau cache hasil lookup per `idKey` dalam proses.
   Uji: `mcp-server`, dedup tests.
8. `sandbox/mask.ts`: cache hasil `discoverSandboxMaskTargets` per `cwd` dengan
   stamp mtime direktori akar + `.minicode`; invalidasi saat stamp berubah.
   Uji: sandbox mask tests.

## Batch 2 — memori & lifecycle (daemon/proses panjang)

1. Batasi `children` (evict selesai > N), `failures`/`seenFingerprints`
   (hapus saat terminal), `ownedExecutions` (hapus saat terminal/selesai).
2. `client.next()`: panggil `off()` di jalur timeout/abort.
3. `composition.historyLookup`: cache hasil atau index journal by intentId
   daripada `readAll()` per dispatch.
4. Tambah index `runs(status, started_at)` (migrasi aditif) atau ubah query
   untuk memakai `session_id` yang tersedia.
5. `daemon/store.ts`: cache prepared statement per handle; ganti `statSync`
   per operasi dengan stamp ringan atau per-interval.
6. `context-assembly.boundaryIsSafe`: indeks `Map<seq, row>` sekali per
   panggilan → O(1) cek; atau hentikan loop setelah kandidat valid pertama.
7. `rewind.ts`: serialkan heartbeat (flag in-flight) atau pakai `setTimeout`
   berantai.
8. `daemon/host.ts`: pindahkan heartbeat lease + sweep tmp ke async/berkala
   lebih jarang; `unref`.

## Batch 3 — kernel & renderer Desktop

1. `loop.ts:487`: pindahkan snapshot keluar dari loop attempt (per step),
   jangan per retry; share satu `snapshotToolCall` antar store/event/executor;
   jangan clone skema tool yang tidak berubah. Pertahankan kontrak
   imutabilitas — test kernel harus hijau.
2. `session.ts:305,329`: bila turn sukses, tukar referensi `store`/history
   tanpa `appendAll` + `replace` spread; pertahankan perilaku transaksional
   pada abort (test abort/timeout).
3. `session.state`: materialisasi history lazy (pola `snapshotState` sudah
   ada) untuk host yang hanya membaca field ringkas.
4. `openai-compat.ts`: buffer array + indeks offset; hitung byte inkremental;
   tambah default watchdog idle (mis. 60 dtk) saat `idleTimeoutMs` tak diisi.
5. Streaming markdown: cache hasil split per panjang teks stabil; batasi parse
   ulang ke baris berubah; hindari `template.innerHTML` per frame bila patch
   DOM bisa langsung.
6. `index.ts`: cache signature panel/detail per turn; memo `currentRealWork`
   dengan kunci state; `renderSidebarSessionsList` hanya saat daftar berubah.
7. Typewriter: indeks head (bukan `shift()`), timer adaptif, batasi antrean
   (drop/koalesens delta bila menumpuk).
8. `config.ts` + `dep-graph.ts`: cache stamp mtime file config per path.
9. MCP stdio: array Buffer + join sekali; parser stdin pakai slice terindeks.

## Batch 4 — hemat kecil (bisa dikerjakan menyebar)

- Skills lokal: cache dengan stamp mtime direktori (TTL pendek), `realpath`
  paralel/terbatas.
- `policy/pricing`: memo daftar kunci lowercase saat overlay berubah.
- `policy/verifier`: arm timer hanya saat idle mendekati batas (gaya
  `providers/guards.ts`), bukan per chunk.
- `policy/executor`: `Map` nama→tool dari registry, bukan `list().find`.
- `runtime/execution-registry`: antrean/indeks timestamp, eviksi O(log n).
- `providers/provision`: `Promise.allSettled` terbatas untuk provider.
- UI: memo `pasteTokenRegex` per Map pastes; `charWidth` tanpa
  `String.fromCodePoint` bila `inRanges` sudah menangani; hoist regex error
  ke konstanta modul; memo `parseMarkdownBlocks` per konten.
- Hooks: cache daftar file per direktori + mtime; hanya aktif bila hooks on.
- Telemetry: buffer beberapa trace lalu flush berkala/akhir turn.

## Verifikasi (tanpa gate penuh kecuali diminta pemilik)

Per batch: `bun x tsc --noEmit` + `bun run lint` + test area terkait
(`store-delta-guard`, `daemon-*`, `mcp-*`, `sse/provider-*`, `verification`,
`todo-completion-evidence`, `perf-*`, test kernel MiniCore). Untuk perubahan
kernel/Desktop: `bun run bench:backend` sebelum-sesudah dan ukur latensi
streaming jawaban panjang bila memungkinkan. Catat angka di `.audit/`.

## Non-goal

- Tidak menyentuh kontrak keamanan (allowlist key penuh, scrub, DNS check,
  path jail semantics) kecuali memo yang setara.
- Tidak memecah berkas monolit; tidak ada perubahan visual/geometri UI.
- Tidak mengubah format event durable, schema (kecuali migrasi index aditif),
  atau kontrak terminal FROZEN.

## Status eksekusi (2026-12-24, sesi ini)

Sudah dikerjakan + lulus tsc/lint/test terarah:
- Batch 0: `await isGitRepo` (verification.ts:1919); helper `desktop/test/eol.ts`
  membuat pembacaan sumber di 18 test Desktop EOL-agnostik.
- Batch 1: argumen SSE chunks (`pushToolArgumentChunk`), memo `realRoot` jail,
  `spawnSync` git → async di verification/checkpoint, MCP journal di-skip untuk
  tool read-only (scan dari record terbaru), cache mask sandbox (stamp+TTL),
  broadcast daemon encode sekali, prompt history Desktop async (dengan
  `flushSharedPromptHistory` untuk test).
- Batch 2: batas Map/Set (children, supervisor, ownedExecutions), listener
  `client.next()` dilepas saat timeout, `journal.hasIntent()` untuk
  historyLookup, index `idx_runs_status_started`, prepared statement cache +
  TTL `statSync` di `daemon/store.ts`, boundary selector berindeks O(1),
  heartbeat rewind ber-serial.
- Batch 3 (non-UI): snapshot request kernel per-step (invalidasi saat compact),
  kurang satu clone tool call, `ContextStore.appendAll/replace` tanpa spread
  argumen, parser SSE openai-compat tanpa slice per baris, buffer stdio MCP
  berbasis array, cache alias dep-graph.
- Batch 4: memo regex paste composer, hoist regex error, memo `charWidth`,
  cache nama file hooks, cache alias/proyek, cache skill lokal (stamp+TTL 10s),
  memo kunci lowercase pricing, throttle re-arm timer verifier, deteksi model
  provider paralel terbatas.

Sengaja belum / ditunda:
- Item renderer Desktop (`store.ts` `syncTurnDerived`, `streaming-md.ts`,
  signature frame, typewriter, sidebar): berkas `desktop/src/mainview/*` sedang
  diubah proses lain saat sesi ini (split `settings-*.ts`), menunggu selesai.
- Default idle timeout provider, lazy `session.state`, cache `loadConfig`,
  batch telemetry: perubahan perilaku/opt-in, butuh keputusan pemilik.
- Test Desktop `desktop-store` (5 assertion) masih merah karena refactor
  settings yang sedang berjalan memindahkan string ke `settings-*.ts`.
