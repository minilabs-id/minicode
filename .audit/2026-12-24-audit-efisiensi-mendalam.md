# Audit Efisiensi Arsitektur Mendalam (termasuk modul belum tersentuh) — 2026-12-24

Status: read-only. Melanjutkan `.audit/2026-12-24-audit-efisiensi-arsitektur-fitur.md`.
Cakupan baru: `src/policy/*`, `src/providers/*`, `src/runtime/*`, `src/daemon/*`,
`src/mcp/*`, `src/session/*`, `src/tools/*`, `src/ui/*`, `src/task/*`,
`src/agents/*`, `src/hooks/*`, `src/telemetry/*`, `desktop/src/bun/*`,
`desktop/src/mainview/*`, `cli/*`, `vendor/minicore/*`.

Pengamatan gate: gate:fast ulang — 7991 pass / 0 fail / 32 skip (8023 test),
`gate:coverage` masih berjalan saat laporan ini ditulis.

## P1 — memblokir event loop / jalur panas

1. **Tulis prompt-history sinkron di main process Desktop.**
   `desktop/src/bun/daemon-manager.ts:537-571` — `appendSharedPromptHistory`
   melakukan read + parse 1000 entri + tulis ulang + `renameSync` di dalam lock
   (`:475-535`) yang menunggu dengan `Bun.sleepSync`. Dipanggil tiap submit
   (`:3349`). Saat lock padat (CLI+Desktop), seluruh event loop beku.
2. **Jumlah ulang seluruh segmen per delta token Desktop.**
   `desktop/src/mainview/store.ts:486-500` — `syncTurnDerived` join semua
   `segments` (`assistantText`/`thinkingText`) dan menaikkan `revision` pada
   setiap delta → O(n²) per jawaban dan membatalkan cache patch DOM.
3. **Serialisasi frame diulang per koneksi saat broadcast.**
   `src/daemon/server.ts:289` — `encodeFrame(msg)` memanggil
   `JSON.stringify` per penerima; `broadcastState`/`broadcastApproval`
   (`:880-917`) mengirim payload identik ke N koneksi; `#fanoutLiveDelta`
   (`:789-822`) O(koneksi) per delta streaming.
4. **`spawnSync` git di jalur async verifikasi/checkpoint.**
   `src/session/verification.ts:1198` (`observeGitCommit`),
   `:2075` (`gitBaselineContent`, dipanggil per file `:2133/:2157`),
   `src/session/checkpoint.ts:391` (`snapshotWorkspace`). Di Windows tiap
   panggilan memblokir ratusan ms; verifikasi jadi serial.
5. **I/O sinkron berulang di poll sidebar Desktop.**
   `desktop/src/bun/daemon-manager.ts:2519-2556` — `#mergeCrossProjectSessions`
   tiap poll 8 dtk memanggil `#workspaceFilesStamp` (5 `statSync` per workspace)
   + `loadRecentDesktopWorkspaces()` (`readFileSync` + `JSON.parse`), plus query
   `session.listAll` (`:3094-3108`).
6. **`realpathSync` berulang di path jail.**
   `src/policy/jail.ts:156-178` — `isHardlink` + `isSymlink` dua `lstat` untuk
   path yang sama, lalu `realpathSync(resolve(root))` dihitung ulang, dan
   diulang di dalam loop ancestor (`:178`); `isCwdOutsideRoot` (`:194-195`)
   sama. Dipanggil per entri direktori (repomap, skills, memory, checkpoint);
   tidak ada memo `realRoot`.
7. **Konkatenasi string kuadratik untuk argumen tool streaming.**
   `src/providers/sse-bounds.ts:197` — `current + delta` per
   `input_json_delta` dengan batas 12 MiB (`src/constants.ts:270`); ribuan
   delta kecil = O(n²) salin byte.

## P2 — beban struktural, bocor, atau kerja berulang

8. **Boundary selector O(n²).** `src/session/context-selector.ts:539-542`
   (`safeBase++` + `boundaryIsSafe`) dan `src/session/context-assembly.ts:86-92`
   (`rows.find` dua kali per cek) pada sesi dengan ribuan baris.
9. **I/O sinkron + prepare SQLite per operasi daemon.**
   `src/daemon/store.ts:57` `statSync(key)` setiap `withDaemonDb`; query
   `prepare` baru setiap panggilan (mis. `:101,:130,:137,:141`).
10. **Kernel menyalin seluruh history per step.** `vendor/minicore/src/core/loop.ts:487`
    `buildRequest` → `structuredClone` `store.messages` + semua skema tool
    (`snapshot.ts:26-48,84-100`) tiap request; payload di-`JSON.stringify` lagi.
    Gambar base64 di-encode ulang tiap request (`providers/openai-compat.ts:459-486,592`).
11. **Streaming markdown Desktop mem-parse teks penuh per delta.**
    `desktop/src/mainview/streaming-md.ts:52-77,140-190` — `split("\n")` +
    regex per baris atas seluruh teks tiap delta; `index.ts:5056-5117`
    mem-parse `tailHtml` via `<template>.innerHTML` dan kadang membaca balik
    `oldTail.innerHTML` per frame.
12. **Pekerjaan per frame di renderer Desktop.**
    `desktop/src/mainview/index.ts:5567-5577` membangun `openPanelsSig` dkk
    dengan `[...map.entries()].filter(...)` per turn tiap frame; `:4729`
    `durableTurns.find` per turn (O(turn²)); `:1420-1440` `currentRealWork`
    (Set + filter seluruh sesi + `$()`) dipanggil tiap `renderFooter`;
    `renderSidebarSessionsList` (`:3045-3270`) dihitung tiap event turn/delta
    judul.
13. **Typewriter `setTimeout(10)` + `queue.shift()`.** `index.ts:4897-4938`
    — antrean bisa tumbuh saat delta lebih cepat dari laju ketik; `shift()`
    O(n).
14. **`checkHost()` DNS per request MCP HTTP.**
    `src/mcp/http-transport.ts:108-125,150-165,276` — `noCache:true`,
    dipanggil tiap request tool dan `notify()`.
15. **Map/Set tumbuh tanpa batas di proses panjang.**
    `src/daemon/children.ts:39` (`#children` tanpa prune),
    `src/runtime/supervisor.ts:231-251,383-393` (`failures`,
    `seenFingerprints`, `stamps`),
    `src/runtime/composition.ts:481` (`ownedExecutions` append-only, dipindai
    `outstanding()` `:511-518`).
16. **Heartbeat lease sinkron tiap 5 dtk.** `src/daemon/host.ts:236-250` →
    `src/daemon/discovery.ts:320-356,407-413` menjalankan `readdirSync` +
    `writeFileSync` + `renameSync` di event loop.
17. **Listener leak `daemon/client.ts:269-282`.** `next()` hanya memanggil
    `off()` saat predikat cocok; timeout tidak melepas listener (`ping()` `:393`
    juga memakai pola ini).
18. **MCP server memuat seluruh journal per request.**
    `src/mcp/server.ts:399-406,610` — `loadJournal` + scan semua record untuk
    mencari `note` tiap tool call.
19. **Heartbeat rewind tidak ber-serial.** `src/session/rewind.ts:410-438` —
    `setInterval` menjalankan IIFE async `readFile`/`writeFile` tanpa menunggu
    tick sebelumnya; penulisan bisa tumpang-tindih.
20. **Query `runs` lintas sesi tanpa index.** `src/session/db/runs.ts:148-155`
    `WHERE status='RUNNING' ORDER BY started_at` — partial index yang ada
    berprefiks `session_id` (`src/session/db/schema.ts:593`) → full scan.
21. **Biaya kecil berulang.**
    - `src/policy/pricing.ts:410-413` lowercase semua kunci model per panggilan
      (`costFor` per event usage, `policy/usage.ts:517`).
    - `src/policy/allowlist.ts:144` `JSON.stringify(call.args)` eager per cek izin.
    - `src/policy/executor.ts:154,187-200` `registry.list().find(...)` per
      resolusi tool + `.every(contractForTool)` per call.
    - `src/policy/scrub.ts:144-147` 25+ lintasan regex penuh per payload output.
    - `src/policy/bash-guard.ts:331` `cmd.split("")` alokasi array karakter per
      inspeksi.
    - `src/policy/verifier.ts:173-224` `clearTimeout`/`setTimeout` per chunk
      output (pola yang sengaja dihindari `providers/guards.ts:139-142`).
    - `src/runtime/execution-registry.ts:190-217` eviksi O(n) per observe.
    - `src/providers/provision.ts:355-365` await serial per provider.
    - `src/providers/anthropic.ts:670-675`, `responses.ts:395-399` slice buffer
      per baris SSE dari satu chunk besar.
    - `cli/setup.ts:2917-2934` `readFileSync` berkas (sampai 2 MB) per
      edit/write_file untuk snapshot post-edit.
    - `src/telemetry/trace.ts:363,378` `appendFile` per event tanpa batching.

## Catatan modul yang sudah rapi

- `daemon/subscription.ts` BoundedQueue ring-buffer + overflow eksplisit;
  `daemon/framing.ts` ChunkBuffer satu `Buffer.concat` per frame + cap 8 MiB.
- `daemon/control.ts` IdempotencyStore ber-cap+TTL; `daemon/telemetry.ts`
  counter tetap; `daemon/resource.ts` edge-triggered + `unref()`.
- `mcp/client.ts` `listAll` cap item/byte/halaman; transport queue 256 + timeout.
- `providers/sse-bounds.ts` `boundedSseBody` indexOf + hitung byte per frame;
  `providers/guards.ts` timer idle tidak di-arm per token.
- `policy/ratelimit.ts`, `policy/context-window.ts` memo, `policy/permission.ts`
  batas 500 entri, `policy/autonomous-loop.ts` bounded samples.
- `runtime/execution-journal.ts` cache prepared statement + WAL;
  `runtime/process-supervision.ts` max 64 anak.
- `ui/tui/transcript.ts` cache proyeksi per baris logis (P2.2);
  `ui/render/cells.ts` diff sel; `ui/input/prompt-engine.ts` cache segmentasi
  grapheme per string.
- `repo/dep-graph.ts` cache ekstraksi per-file `(path, mtime, size)`;
  `repo/repomap.ts` cache disk + prune.
- `tools/bash.ts` `CappedBuffer` memotong saat data masuk (bukan di akhir);
  `tools/lsp.ts` semua I/O async + `raceAbort`.
- `desktop` cache ber-LRU+TTL: markdown/highlight (`markdown.ts:415-460`),
  session-history-cache, draft-store, workspace/meta cache.
- `vendor/minicore` parser SSE inkremental dari `prevLen`, memo token WeakMap.

## Rekomendasi urutan kerja (sempit, tanpa refactor besar)

1. `store.ts` `syncTurnDerived`: hanya join ulang saat ada delta/segmen baru
   pada segmen itu (cache per segmen).
2. `daemon-manager.ts` prompt history: antre async/koales, tanpa `sleepSync` di
   main process.
3. `server.ts` broadcast: encode frame sekali, tulis ke semua koneksi.
4. `verification.ts`/`checkpoint.ts`: ganti `spawnSync` git ke `spawn` async
   yang sudah ada.
5. `sse-bounds.ts`: kumpulkan potongan argumen dalam array lalu join sekali.
6. `jail.ts`: memo `realpathSync(root)` per root; satu `lstat` per path.
7. `daemon/store.ts`: simpan prepared statement per handle; hindari `statSync`
   bila mtime/ino tak berubah (atau cache state).
8. Bersihkan Map/Set tak terbatas (`children`, `supervisor`, `ownership`) dan
   lepas listener pada timeout `client.next()`.
