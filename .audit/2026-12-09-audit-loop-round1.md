# Audit Loop — Round 1 (2026-12-09) — HIPOTESIS, belum diverifikasi

Status: hasil 4 sub-agent read-only. Semua item di bawah **wajib diverifikasi** di Round 2 sebelum dipakai. Daftar ini sengaja tidak mengulang temuan di `2026-12-09-audit-total.md`, `-mendalam.md`, `-failure-paths.md`, `-explore-2.md`, `-loop-per-fitur.md`.

## A. CLI / ACP
1. **HIGH** `cli/commands/config.ts:348,372` + `src/providers/build.ts:152-158` — `config set-key <id> --local` menulis `keystore:provider:<id>` ke config lokal; `buildProviderListAsync` melewati provider lokal dengan ref keystore global. CLI mengklaim sukses, provider hilang. Tidak ada test.
2. **MEDIUM** `cli/context-command-run.ts:134-151` — `/context 400k` memanggil `setLiveContextWindow` lebih dulu; bila `saveProvider` throw, window live dipakai walau tidak persist.
3. **MEDIUM** `cli/commands/daemon-interactive.ts:1288-1296` — `session.setModel` menelan error `saveSessionModel` tetapi tetap balas ok + model baru; sesi persist drift.
4. ~~**MEDIUM** ACP mewarisi `MINICODE_WORK_MODE`~~ — **REFUTED (Round 2)**: `cli/commands/acp.ts:141-146` sudah hardcode `"DISCUSS"` bila `workMode` tak dikirim klien, dengan komentar eksplisit fail-closed. Tidak ada temuan di sini.
5. **MEDIUM** `cli/commands/providers.ts:136-148` — `providers sync` exit 0 walau semua refresh gagal.
6. **MEDIUM** `cli/commands/config.ts:324-338` — `delete-key` mengklaim provider tetap disable, tetapi `apiKey` plaintext di config masih dipakai.
7. **LOW** `cli/entry.ts:22-25` — fast path `--version` mengalahkan validasi argumen unknown/missing-value di `index.ts`.

## B. Updater / Installer / Release
8. **MEDIUM** `desktop/artifacts/stable-win-x64-update.json:1`, `checksum.json:1`, `.github/workflows/desktop-release.yml:99-106,164-175`, `scripts/release-sync.ts:51` — deskriptor update masih `0.70.4` sedangkan manifest `0.80.2`; release tidak memeriksa parity versi/tag atau `tarSha256`. `test/release-workflow.test.ts:35-72` hanya cek manifest + string workflow.
9. **PARTIAL (Round 2)** — klaim "tidak ada checksum check" terlalu kuat: `desktop/src/bun/index.ts:94-99,129-137` memanggil `verifyUpdateTrust(update)` sebelum download/apply. `desktop/src/bun/update-trust.ts:24-30` memverifikasi hash bila `MINICODE_DESKTOP_UPDATE_SHA256` dipin; **tanpa pin ia return ok** dengan trust Electrobun. Yang benar: `desktop/artifacts/stable-win-x64-checksum.json` tidak dikonsumsi source mana pun, dan default tanpa pin tetap ada.
10. **MEDIUM** `desktop/src/bun/win-update-locks.ts:159-177`, `daemon-manager.ts:2771`, `index.ts:129-131` — cleanup lock TOCTOU: poll terakhir 60ms lalu process restart; lock tersisa tidak ditangani.

## C. Test / Bench / Gate
11. **MEDIUM** `scripts/coverage-gate.ts:34-57` — floor per-file hanya 19 modul tetap; tidak termasuk `autonomous-loop.ts`, `rag-layer.ts`, `mcp/client.ts`, `ratelimit.ts`, `compaction.ts`, `daemon/host.ts`, `session/persistence.ts`. Agregat 86/87 bisa lolos saat modul risiko tinggi 0%. `bunfig.toml:12` mengecualikan `**/pty-harness.ts`.
12. **PARTIAL / sebagian REFUTED (Round 2)** — klaim "driver memberi kredit pada step-limit" **salah**: `cli/index.ts:862-868`, `exec.ts:403-412`, `daemon.ts:809-814`, `tui.ts:1838-1843` semuanya `progressed:false`; breaker default 5 epoch efektif. Yang **masih berdiri**: activity clock TUI (`src/ui/tui/app.ts:2515-2529`) tidak punya test, dan test autonomous hanya menyentuh controller (`test/long-running-autonomy.test.ts:552-600`) bukan driver CLI/TUI/daemon. RAG/MCP/compaction perlu dicek terpisah.
13. **MEDIUM** `scripts/coverage-gate.ts:75-77` vs `bunfig.toml:1-12` + `package.json:57` — gate override timeout 15000→30000; test bisa lolos CI tapi gagal `bun test`.
14. **MEDIUM** `test/release-workflow.test.ts:8-21`, `test/p21-...:302-315`, `test/p23-...:280-283` — gate test hanya cek YAML mengandung string perintah; step commented/`if: false` tetap hijau.
15. **MEDIUM** `.github/workflows/ci.yml:20-25,208-211`, `slow.yml:32-36` — minicore checkout/test dan nightly docker-sandbox `continue-on-error: true`, regresi kernel/sandbox tidak menggagalkan PR.
16. **MEDIUM** `test/provider-wire-vcr.test.ts:26-52` + `test/vcr/*.json` — replay stub hanya mengembalikan `cap.body`, tidak memverifikasi URL/header/body request; fixture tanpa metadata tanggal/URL.
17. **MEDIUM** `test/long-running-autonomy.test.ts:66-95`, `scrub-ratelimit.test.ts:50-58`, `transient-arbitration.test.ts:46-70` — sleep nyata 20–60ms / delta `Date.now()`; sensitif terhadap grid timer Windows & CI.

## D. Pola sistemik lintas modul
18. **MEDIUM** `src/daemon/host.ts:193-198` vs `src/daemon/launcher.ts:373` + `discovery.ts:39-40` — host lock `daemon-boot.lock` stale 15s/deadline 4s; launcher lock `daemon-start.lock` stale 20s. Dua path tidak saling mengunci → dua spawn untuk satu cwd bisa menimpa `daemon-endpoint.json`. **Berbeda** dengan race deadline-vs-stale yang sudah diketahui.
19. **MEDIUM** `src/lib/ignore.ts:11-13,24-32,43` sudah anti-ReDoS (batas byte/pattern/wildcard, collapse star); `src/policy/allowlist.ts:14-25,75-76,88-90` menerima string apa pun, `*`→`.*` tanpa batas, diuji terhadap `JSON.stringify(call.args)` di hot path permission.
20. **PARTIAL (Round 2)** — divergensi helper nyata, tapi **bukan gate otoritas bersama**. `capability.ts:112-156` mem-pop `..` bila memungkinkan dan mengizinkan `child === parent`; `shadow-git.ts:461-465` mengizinkan `rel === ""`. Di Desktop, helper yang dipakai bukan `:657` melainkan `sameWorkspacePath` (`daemon-manager.ts:162-166`, lowercase hanya di win32) dan `poolKeyForCwd` (`:99-101`, lowercase tanpa syarat). Dampaknya terbatas pada cleanup/pool/cache, bukan keputusan izin — lihat temuan baru #23 di master register.
21. **LOW** `src/ui/render/theme.ts:39-44,117-120` (`NO_COLOR="0"`→color ON, `""`→OFF; `MINICODE_COLOR=false/off/no`→OFF) vs `src/ui/render/ledger.ts:40` (truthy apa pun termasuk `"0"`→mono; hanya `"0"` untuk `MINICODE_COLOR`).
22. **LOW** `desktop/src/bun/daemon-manager.ts:644-654` memvalidasi base64 charset/panjang/round-trip sebelum `Buffer.from`; `:831-841` hanya buang prefix data-URL lalu `Buffer.from` data clipboard renderer tanpa validasi, ditulis ke temp attachment berekstensi gambar.

## Verified clean oleh sub-agent (tidak dijadikan temuan)
interval/timeout di router/spinner/turn-status/resource/trigger sudah di-dispose; daemon discovery endpoint/lease & framing JSON guarded; minicore SSE/tool-arg parse guarded; pola redaksi error TUI/Desktop setara; Desktop permission busy flags pakai `finally`.
