# Audit Efisiensi Arsitektur per Fitur — 2026-12-24

Status: read-only review atas working tree (0.91.2 + perubahan belum-commit).
Sumber bukti: kode `src/`, `desktop/src/`, `vendor/minicore/`, dokumen audit
2026-12-23, plus test/benchmark yang ada (`perf-*`, `bench:backend`).

Peringkat: **OK** = mekanisme efisiensi ada dan terjaga test; **CATATAN** =
berfungsi tapi ada biaya/risiko sisa; **RISIKO** = kandidat perbaikan berikutnya.

## Ringkasan per fitur

| Fitur | Jalur utama | Efisiensi yang sudah ada | Sisa risiko |
|---|---|---|---|
| Sesi & persistensi pesan | `session/persistence.ts` | append inkremental prefix-compare (10 ms vs 115 ms blob), pruning field, `withReadOnlyDb` untuk window histori | **CATATAN**: `saveSession` masih menulis seluruh history ke `messages` bila prefix berubah (shrink/kompaksi) — O(history) jarang. |
| Jurnal mutasi | `session/journal.ts` | fd writer di-cache + fsync intent, rewrite/quarantine menutup handle, read-only dihormati | **OK** (regresi fd ditutup di audit ini). Timer idle 750 ms per jurnal; banyak sesi paralel = banyak fd sebentar. |
| Checkpoint / undo | `session/shadow-git.ts` | shadow-git (bukan salin penuh), timeout 60 dtk | **RISIKO**: `git add -A` tetap O(ukuran workspace); persistent index belum ada — bottleneck I/O terbesar di repo besar. |
| Kompaksi & konteks | `policy/compaction.ts`, `policy/context.ts` | fold mekanis sinkron, tail single-pass, microcompact, estimator punya `cacheKey` per factor, kalibrasi usage | **CATATAN**: belum ada test parity eksplisit dual-estimator (CJK/kode/JSON, factor >1). |
| Repo map | `repo/repomap.ts` | `git ls-files`, disk cache + sig isi, compact cache terpisah, prune cache, reader realpath cache | **OK** |
| Dep graph | `repo/dep-graph.ts`, `tools/dep_graph.ts` | `Bun.Transpiler.scan` (tanpa spawn), Tarjan SCC, BFS impact | **OK** |
| Grep / scan | `tools/grep.ts`, `lib/safe-open.ts` | batch paralel `CONCURRENCY`, safe scan reader, ripgrep dipakai bila ada | **OK** (fallback JS tetap lebih lambat dari rg). |
| LSP | `lsp/client.ts` | isolasi proses per `(ext, projectRoot)`, cache dokumen terbuka | **CATATAN**: belum ada idle reaper proses LSP; server hidup sampai dispose. |
| MCP | `mcp/client.ts`, `http-transport.ts` | pin config, circuit/retry, SSE timeout guard | **CATATAN**: discovery serial dengan handshake 3 dtk/server → startup banyak server lambat. |
| Memory / RAG | `memory/vector.ts` | FTS5 pre-filter, index ekspresi, circuit-breaker embedding per endpoint | **OK**; cosine scan masih linear untuk kandidat FTS (terbatas). |
| Task store | `task/store.ts`, `task/sync.ts` | SQLite kanonik, pool handle dalam scope daemon | **CATATAN**: pool handle hanya aktif di `DaemonHost`; di luar itu buka-tutup per operasi. |
| Daemon IPC | `daemon/{server,framing,feed}.ts` | framing berbatas 8 MiB, replay paged, `event_batch` ber-cap 256 KiB | **CATATAN**: `event_batch` hanya untuk replay; fan-out live tetap per-frame (latensi terminal/approval belum diukur). |
| Provider / streaming | `providers/*`, `vendor/minicore` | SSE cap/frame cap, timeout guard, retry kelas error | **OK** |
| Tools file & shell | `tools/*`, `policy/executor.ts` | atomic write, path jail, order/cap/abort-aware, outcome terketik | **OK** |
| TUI render | `ui/tui/app.ts`, `ui/render/cells.ts` | satu write per frame (I1), diff sel, rAF/16 ms coalescing, cache width/sanitize | **OK** |
| Desktop renderer | `mainview/index.ts` (11.5k baris), `streaming-md.ts`, `store.ts` | rAF coalescing, `planTurnPatch`, streaming markdown prefix/fence cache (WeakMap), sidebar keyed-diff, history window | **CATATAN**: `index.ts` monolit besar (maintainability); hydrate penuh tetap O(turn di window). |
| Lampiran Desktop | `mainview`, `bun/daemon-manager.ts`, `shared/attachments.ts` | validasi ukuran sebelum decode base64, `collectFolderFilesAsync`, prune folder temp, cap 15/30 MiB | **CATATAN**: transfer isi folder lewat RPC base64 satu payload (memory spike untuk folder besar; jalur native dialog tetap yang efisien). |
| Skills | `skills/loader.ts` | cache modul ber-TTL + key dir | **OK** |
| Context prompt | `policy/context.ts` | cache build cepat vs penuh (dipisah per `includeRepoMap`), TTL file mtime | **OK** |
| Update & settings | `desktop/src/bun/*` | cache workspace/sesi ber-cap, snapshot sebelum update | **OK** |

## Temuan prioritas

1. **Checkpoint repo besar (P1).** `shadow-git` menjalankan `git add -A` tiap
   checkpoint. Belum ada persistent index/reuse tree. Ini biaya tetap per turn
   yang tumbuh dengan ukuran workspace.
2. **Fan-out live daemon (P2).** Batching hanya di replay; event terminal dan
   approval live dikirim per frame. Perlu ukur latensi sebelum mengubah.
3. **LSP tanpa idle reaper (P2).** Proses per root tetap hidup; pada monorepo
   banyak ekstensi, jumlah proses dan memori bisa menumpuk.
4. **MCP discovery serial (P2).** Handshake berurutan (3 dtk/server) membuat
   startup klien dengan banyak server lambat; paralelisasi terbatas aman.
5. **Pool handle SQLite belum global (P3).** Di luar `DaemonHost` operasi
   singkat buka-tutup DB; dampak kecil kecuali daemon/CLI baru.
6. **Paritas estimator token (P3).** Tambahkan test parity dual vs kalibrasi
   agar optimasi Fase 1 tidak regresi diam-diam.
7. **Prompt `index.ts` Desktop monolit (P3).** Bukan isu runtime, tapi biaya
   review/perubahan UI berikutnya.

## Kesimpulan

Arsitektur inti (sesi, jurnal, kompaksi, cache konteks, tools, TUI, memory)
sudah efisien dan terukur; tidak ada regresi O(n²) baru di area yang diaudit.
Sisa biaya terbesar ada di I/O checkpoint dan fan-out live daemon, keduanya
bukan blocker rilis tetapi kandidat tuning berikutnya.
