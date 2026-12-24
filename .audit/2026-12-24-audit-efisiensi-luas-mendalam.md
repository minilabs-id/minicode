# Audit Efisiensi Arsitektur — Putaran 3 (lebih lebar & mendalam) — 2026-12-24

Melanjutkan `2026-12-24-audit-efisiensi-arsitektur-fitur.md` dan
`2026-12-24-audit-efisiensi-mendalam.md`. Putaran ini menambah modul yang belum
disentuh: kernel `vendor/minicore/**` (loop, snapshot, session, provider),
`src/session/verification.ts`, `src/sandbox/**`, `src/mcp/server.ts` +
`transport.ts`, `src/skills/**`, `src/hooks/**`, `src/repo/dep-graph.ts`,
`src/ui/render/*`, `src/config.ts`, `cli/setup.ts`, `desktop/src/bun/*`.

Bukti terukur: `bun run bench:backend` (persistensi teks) — save 11–13 ms,
append 10.5–12.2 ms, begin 8.5–8.9 ms, settle 8.5–9.6 ms untuk 110/410/810
pesan; stabil (tidak tumbuh dengan jumlah pesan).

Status gate ulang: `bun run test` 7991 pass / 0 fail / 32 skip. `gate:coverage`
GAGAL di test `desktop-store` (3 assertion CSS) karena working copy
`desktop/src/mainview/{styles.css,index.ts,index.html}` kembali ber-CRLF.
`core.autocrlf=true` di mesin ini bertabrakan dengan `.gitattributes eol=lf`;
test membandingkan string CSS mentah dengan `\n`. Ambang coverage tetap lulus
(funcs 90.96%, lines 91.37%, 19/19 modul kritis).

## Temuan baru prioritas P0/P1

1. **Guard repo git mati karena `await` hilang — bug + biaya.**
   `src/session/verification.ts:1919` `if (!isGitRepo(root)) return ...`,
   padahal `isGitRepo` async (`src/session/shadow-git.ts:254`). Promise selalu
   truthy → cabang "bukan repo" tak pernah jalan; setiap klaim completion
   (`todo_write`) tetap menjalankan `gitFilterNeutralizersSync` (sinkron) dan
   `git status --porcelain --untracked-files=all` (`:1921-1933`).
2. **Kernel menyalin seluruh history per attempt + 5× clone tool call.**
   `vendor/minicore/src/core/loop.ts:487` `buildRequest` →
   `snapshotMessages(s.store.messages)` + `snapshotToolSchemas` tiap attempt
   retry; `loop.ts:396-440` men-`snapshotToolCall` objek yang sama 5×;
   `session.ts:305,329,341` menyalin seluruh store dua kali per run;
   `session.ts:275` `get state()` deep-copy history tiap akses. Total O(n²) per
   sesi panjang.
3. **MCP server memuat journal dua kali per `tools/call`.**
   `src/mcp/server.ts:616` → `journalEvidence` (`:475-491`) `loadJournal` +
   scan semua record, lalu `finalizeJournal` (`:688-689`) `loadJournal` +
   sweep walau tool read-only. Ditambah guard `isMutationTool` baru dicek di
   `invokeTool` (`:163`).
4. **Buffer MCP O(n²).**
   `src/mcp/transport.ts:264-283` `Buffer.concat([frame, part])` tiap chunk;
   `src/mcp/server.ts:485-520` `stdinBuf +=` + `slice` + `byteLength` per chunk.
5. **Provider tanpa timeout per-request saat idle watchdog tak diisi.**
   `vendor/minicore/src/providers/openai-compat.ts:641` `fetch` hanya memakai
   signal turn; `session.ts:398-401` membuat watchdog no-op bila
   `idleTimeoutMs` tak diisi → socket menggantung hingga `timeoutMs` 600 dtk.
   Ditambah `buffer +=` + `buffer.slice` + `utf8ByteLength(buffer)` penuh per
   chunk untuk frame besar (`:741,769,771`), dan `buildBody` di-serialize
   ulang hingga 3× per request (`:115-195`).
6. **Sandbox memindai workspace tiap eksekusi.**
   `src/sandbox/mask.ts:55-100` `discoverSandboxMaskTargets` BFS
   `readdirSync` (sampai 2000 dir, depth 8) per `code_run`; dipanggil
   `os.ts:209` dan `docker.ts:191`; tidak ada cache per cwd/mtime.
7. **Baris CRLF kembali (higiene repo/test).** Lihat status gate di atas —
   kegagalan coverage berasal dari line ending, bukan kode.

## P2 — kerja berulang/alokasi per panggilan

8. **`spawnSync` git di jalur async.** `src/session/verification.ts:1198,2075`
   (dipanggil per file di `:2133/:2157`) dan `src/session/checkpoint.ts:391`.
9. **Skills lokal tanpa cache.** `src/skills/loader.ts:356-370` cache sengaja
   dilewati untuk `allowLocal` (komentar: TTL 5 menit dianggap basi), padahal
   `loadSkills` dipanggil tiap perakitan prompt (`src/app/rag-layer.ts:151`);
   `loadDir` memakai `realpathSync` per direktori (`:245`) dan `await` serial
   per entri (`:271-279`).
10. **Config proyek dibaca sinkron tiap rebuild graf.**
    `src/repo/dep-graph.ts:416-435` `loadProjectAliases` `existsSync` +
    `readFileSync` + `JSON.parse` untuk `package.json`/`tsconfig.json` tanpa
    cache mtime.
11. **`loadConfig` tanpa cache memori.** `src/config.ts:371-405` dibaca ulang
    oleh `src/app/provider-layer.ts:33,74,142` dan `providers/provision.ts:264,329`.
12. **Hook scan sinkron 4× per tool call.** `src/hooks/run.ts:89-108,135-165`
    (`existsSync`/`readdirSync`/`sort`) + `sanitizeSpawnEnv` per call (`:400`);
    hanya saat `MINICODE_HOOKS=1`.
13. **Alokasi per frame/panggilan UI.**
    `src/ui/render/composer-wrap.ts:279` `pasteTokenRegex()` kompilasi `RegExp`
    baru tiap panggilan (per baris composer per frame);
    `src/ui/render/width.ts:78-80,194` `Array.from` + `String.fromCodePoint` +
    regex per codepoint non-ASCII;
    `src/ui/render/markdown-table.ts:242-254` parse ulang blok + `indexOf`;
    `src/ui/render/errors.ts:67,129,135` `new RegExp` per error.
14. **Metrik Desktop sinkron (opt-in).** `desktop/src/bun/desktop-metrics.ts:64-72`
    `mkdirSync`/`statSync`/`appendFileSync` per record bila
    `MINICODE_DESKTOP_METRICS=1`; timer update check 6 jam tanpa `unref`
    (`desktop/src/bun/index.ts:607`, minor karena proses hidup).
15. **`cli/setup.ts:2917-2934`** — snapshot post-edit `readFileSync` sudah
    dijaga: dilewati saat mode `preTurnMode === "git"`; hanya aktif di mode
    salin. (Tidak jadi temuan; dicatat agar tidak dilaporkan ulang.)

## Temuan dari putaran sebelumnya (masih berlaku)

- Desktop main: prompt-history sync lock (`daemon-manager.ts:537-571`),
  `syncTurnDerived` per delta (`store.ts:486-500`), poll sidebar sync 8 dtk
  (`daemon-manager.ts:2519-2556`).
- Daemon: broadcast `encodeFrame` per koneksi (`server.ts:289`), `statSync` +
  prepare per operasi DB (`daemon/store.ts:57`), heartbeat lease sinkron
  (`host.ts:236-250`), Map/Set tanpa batas (`daemon/children.ts:39`,
  `runtime/supervisor.ts:231-251`, `runtime/composition.ts:481`), listener leak
  `client.next()` (`daemon/client.ts:269-282`), query `runs` tanpa index
  (`session/db/runs.ts:148-155`).
- Tool/policy: jail `realpathSync` berulang (`policy/jail.ts:156-178`), SSE
  argumen concat kuadratik (`providers/sse-bounds.ts:197`), pricing lowercase
  per call (`policy/pricing.ts:410-413`), allowlist `JSON.stringify` eager
  (`policy/allowlist.ts:144`), executor `registry.list().find` per call
  (`policy/executor.ts:154,187-200`), scrub 25+ regex per payload
  (`policy/scrub.ts:144-147`), `cmd.split("")` (`policy/bash-guard.ts:331`),
  verifier re-arm timer per chunk (`policy/verifier.ts:173-224`), eviksi O(n)
  registry (`runtime/execution-registry.ts:190-217`), provision serial
  (`providers/provision.ts:355-365`), boundary selector O(n²)
  (`session/context-selector.ts:539-542`, `context-assembly.ts:86-92`).
- Desktop renderer: streaming markdown parse penuh per delta
  (`streaming-md.ts:52-77,140-190`), signature/`find` per frame
  (`index.ts:5567-5577,4729`), `currentRealWork` per footer (`:1420-1440`),
  typewriter `setTimeout(10)` + `shift()` (`:4897-4938`),
  `renderSidebarSessionsList` per event (`:3045-3270`).
- MCP HTTP DNS `noCache` per request (`src/mcp/http-transport.ts:161-168`).
- Heartbeat rewind tak ber-serial (`session/rewind.ts:410-438`).
- Telemetry `appendFile` per event (`src/telemetry/trace.ts:363,378`).

## Bagian yang diaudit dan sudah baik

- **Kernel:** memo token per objek (WeakMap + cap 6), backoff retry
  eksponensial + `Retry-After` cap 30s, cap frame SSE 16 MiB / total 64 MiB,
  error body 64 KB, side-map FIFO 500, `compact.ts` satu scan mundur,
  microcompact bertingkat termurah dulu, validasi argumen satu pass.
- **Persistensi & jurnal:** append inkremental, pruning field, window metadata
  pakai handle read-only, journal cache divalidasi stat/generasi, shadow-git
  cache gitDir/filter tervalidasi.
- **Presentasi:** `presentation/store.ts` ber-cap per entri (200k) dan total
  (500k) + `MAX_DEAD_REFS`; reducer/model tidak menunjukkan scan berat.
- **TUI:** cache proyeksi per lebar + prefix inkremental, diff sel, satu write
  per frame, cache layout composer, fast-path ASCII `displayWidth`.
- **MCP:** `BoundedQueue`, queue tulis 256, timeout `unref`, `listAll` ber-cap,
  cancellation body.
- **Lain-lain:** agent pool concurrency clamp + abort cleanup; scheduler lease
  `unref`/`clearInterval`; attachment tickets ber-TTL + cap; draft store ber-LRU;
  markdown cache ber-LRU; web tools punya timeout+abort; `read_file`/`bash`
  memotong output saat masuk; agent pool dan dep-graph extraction cache.

## Rekomendasi 5 perbaikan cepat bernilai tertinggi

1. `verification.ts:1919` tambah `await` (perbaikan bug + hemat spawn).
2. Kernel `buildRequest`: kirim snapshot sekali per step, jangan per attempt,
   dan share clone tool call yang sama.
3. MCP server: lewati `journalEvidence`/`finalizeJournal` untuk tool read-only,
   dan ganti buffer string/stdin dengan array potongan + join.
4. `dep-graph.ts` + `config.ts`: cache berbasis stamp mtime untuk file config.
5. Higiene EOL: set `core.autocrlf=false` untuk checkout ini atau buat test
   CSS EOL-agnostik; tambahkan `.gitattributes` yang konsisten.
