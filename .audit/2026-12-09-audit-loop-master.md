# Master Register Audit Loop — 2026-12-09

Tujuan: menjawab permintaan audit **berulang dengan looping** sampai tidak ada temuan baru yang signifikan. Ini bukan klaim nol mutlak; ini status konvergensi setelah 3 putaran dengan cakupan yang tercatat.

## Kronologi putaran
- **Round 1** — 4 sub-agent read-only: CLI/ACP, updater/installer/release, test/bench/gate, pola sistemik. Hasil: 22 hipotesis → `.audit/2026-12-09-audit-loop-round1.md`.
- **Round 2** — 2 sub-agent verifikasi + adversarial **timeout** (`turn exceeded`); partial report mereka dipakai sebagai petunjuk, lalu **saya verifikasi sendiri** tiap klaim dengan `read_file`/`grep`. Hasil: 3 refutasi, 3 koreksi menjadi partial, 1 temuan baru.
- **Round 3** — scan direktori yang belum tersentuh putaran ini (`src/agents`, `src/repo`, `src/telemetry`, `src/presentation`, `docs/`) + cek ulang semua high/medium. Tidak ada temuan HIGH baru; yang muncul hanya LOW-MED (pool key). Konvergen.

Koreksi artefak sudah diterapkan di:
- `.audit/2026-12-09-audit-loop-per-fitur.md` §5 — autonomous **bukan UNBOUNDED lagi**.
- `.audit/2026-12-09-audit-loop-round1.md` #4, #9, #12, #20.

---

## Register dedup (status akhir)

| # | Temuan | Status akhir | Severity | Catatan |
|---|---|---|---|---|
| 1 | `config set-key <id> --local` menulis `keystore:` ke provider lokal → provider diskip `buildProviderListAsync` | **CONFIRMED** | HIGH | `config.ts:348,372`; `build.ts:152-158`. CLI sukses palsu. Perlu fix + test. |
| 2 | `/context` set live window sebelum `saveProvider`; bila save gagal, live tetap berubah | **CONFIRMED** | MED | `context-command-run.ts:134-151`. Pindahkan register live ke setelah save sukses. |
| 3 | `session.setModel` menelan error `saveSessionModel`, tetap balas ok | **CONFIRMED** | MED | `daemon-interactive.ts:1288-1296`. |
| 4 | ACP mewarisi `MINICODE_WORK_MODE` | **REFUTED** | — | `acp.ts:141-146` sudah hardcode `DISCUSS`. |
| 5 | `providers sync` exit 0 walau semua refresh gagal | **CONFIRMED** | MED | `providers.ts:136-148`. |
| 6 | `delete-key` bilang provider disable, tapi plaintext `apiKey` masih dipakai | **CONFIRMED** | MED | `config.ts:324-338`; `build.ts:168` mengembalikan `p` apa adanya. Pesan menyesatkan. |
| 7 | `--version` fast path melewati validasi argumen | **CONFIRMED** | LOW | `entry.ts:16-25`. |
| 8 | Deskriptor update `0.70.4` vs manifest `0.80.2`; release-sync hanya cek 3 manifest | **CONFIRMED** | MED | `stable-win-x64-update.json:1`; `release-sync.ts:48-59`; `release-workflow.test.ts:35-72`. |
| 9 | Tidak ada verifikasi checksum update | **PARTIAL** | LOW-MED | `verifyUpdateTrust` ada (`index.ts:94-99,129-137`, `update-trust.ts:24-30`), tapi pin opsional via env; checksum JSON checked-in tak dikonsumsi. |
| 10 | Windows lock cleanup TOCTOU, sisa PID dikembalikan tanpa retry | **CONFIRMED (structural)** | LOW-MED | `win-update-locks.ts:157-177`; deadline 1,5s + poll 60ms. Belum direproduksi runtime. |
| 11 | Coverage gate floor hanya 19 modul; modul loop/RAG/MCP/ratelimit/compaction/persistence tidak punya lantai | **CONFIRMED** | MED | `coverage-gate.ts:34-57`. |
| 12 | Loop berisiko tinggi tidak teruji di driver | **PARTIAL** | MED | Klaim `progressed` **REFUTED** (semua driver sudah benar). Yang benar: TUI activity clock tanpa test; test autonomous hanya controller. |
| 13 | Timeout gate 30s vs bunfig 15s | **CONFIRMED** | MED | `coverage-gate.ts:75-77`; `bunfig.toml:5`. |
| 14 | Test gate hanya cek substring YAML | **CONFIRMED** | LOW-MED | `release-workflow.test.ts:8-21`, dll. `if: false`/komentar tetap hijau. |
| 15 | CI minicore + docker-sandbox `continue-on-error: true` | **CONFIRMED** | MED | `ci.yml:20-21,208-211`, `slow.yml:32-36`. |
| 16 | VCR replay tidak memverifikasi request | **CONFIRMED** | MED | `provider-wire-vcr.test.ts:26-52`. |
| 17 | Test bergantung sleep nyata 20-60ms | **CONFIRMED** | LOW-MED | `long-running-autonomy.test.ts`, `scrub-ratelimit.test.ts`, `transient-arbitration.test.ts`. |
| 18 | Lock daemon beda path: `daemon-boot.lock` vs `daemon-start.lock` | **CONFIRMED (structural)** | MED | `host.ts:193-198` vs `launcher.ts:373` + `discovery.ts:39-40`. Tidak saling mengunci; dua spawn bisa menimpa endpoint. |
| 19 | Allowlist glob→RegExp tanpa batas, ReDoS di hot path permission | **CONFIRMED (bersyarat)** | LOW-MED | `allowlist.ts:14-25,75-76,88-96`; `permission.ts:1337-1338,1841-1842`. Butuh pola hasil edit manual; cache regex hanya mencegah kompilasi ulang, bukan backtracking. |
| 20 | Divergensi helper path-containment | **PARTIAL** | LOW | Dampaknya cleanup/pool/cache, bukan gate izin. Koreksi sudah dicatat di round1 #20. |
| 21 | Tri-state `NO_COLOR` beda antara `theme.ts` dan `ledger.ts` | **CONFIRMED** | LOW | `theme.ts:38-44`; `ledger.ts:40`; `docs/environment.md:154` mendukung `theme.ts`. |
| 22 | Clipboard base64 tanpa charset/round-trip validation | **CONFIRMED** | LOW | `daemon-manager.ts:856-869` vs `:660-670`. Ada batas ukuran + `catch` di consumer, jadi dampaknya lokal. |
| **23 (baru R2)** | `poolKeyForCwd` lowercases tanpa syarat, `sameWorkspacePath` hanya di win32 → tabrakan pool di FS case-sensitive | **CONFIRMED** | LOW-MED | `daemon-manager.ts:99-101` vs `:162-166`. |

## Koreksi terhadap audit sebelumnya (penting)
1. Temuan lama "**autonomous loop UNBOUNDED karena step-limit dikredit sebagai progres**" **salah**. Semua driver sudah `progressed:false` (`cli/index.ts:862-868`, `exec.ts:403-412`, `daemon.ts:809-814`, `tui.ts:1838-1843`); breaker default 5 epoch (`autonomous-loop.ts:12,109-114,169-175`). Status revisi: **WEAKLY BOUNDED**, bukan unbounded.
2. "ACP mewarisi env workMode" **salah** untuk kode saat ini.
3. "Update tidak punya checksum check" **terlalu kuat**; ada `verifyUpdateTrust`, tapi pin opsional.
4. "Divergensi path containment = keputusan izin beda" **terlalu kuat**; dampaknya pool/cleanup.

## Cakupan & konvergensi
- Sudah dicakup lintas putaran: `src/{policy,session,daemon,providers,app,mcp,lsp,task,tools,runtime,lib,ui,presentation,agents,repo,telemetry,hooks,sandbox,skills,memory}`, `cli/**`, `desktop/src/**`, `test/**`, `bench/**`, `scripts/**`, `.github/workflows/**`, `docs/**`, `vendor/minicore/src/core/loop.ts`.
- Round 3 tidak menghasilkan HIGH baru dari direktori yang belum tersentuh; temuan baru hanya #23 (LOW-MED).
- Putaran berikutnya hanya akan menghasilkan duplikat/refutasi kecuali ada perubahan kode. **Status: KONVERGEN** untuk snapshot kode 2026-12-09.
- Ketidakpastian yang tersisa: (a) internal Electrobun `Updater` tidak ada di repo, jadi #9 tidak bisa dibuktikan lebih jauh; (b) konkurensi #10/#18 baru dibuktikan secara struktural, belum lewat repro runtime; (c) hasil test flakiness #17 bergantung lingkungan Windows/CI.

## Rekomendasi urutan perbaikan
1. #1 (HIGH, hilangnya provider) → #2, #3 (state drift) → #11/#13/#15 (gate buta) → #8 (release descriptor) → #18, #5, #16 → sisanya.
2. Tambahkan test untuk TUI activity clock dan driver autonomous (bukan hanya controller) saat menyentuh #12.
