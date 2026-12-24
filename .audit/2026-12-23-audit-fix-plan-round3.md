# Plan perbaikan audit lanjutan — 2026-12-23

Lingkup: semua temuan putaran audit UI/session, provider, keamanan launcher/desktop,
approval binding, dan tambahan logika. Tidak ada perubahan UI/geometri. Perubahan
tidak di-commit.

| # | Temuan | Keputusan | File utama |
|---|---|---|---|
| 1 | Tamper guard melewatkan test terhapus; `delete_file`/`move_file` menghapus path dari daftar modified | Fail-closed: file test hilang = offending; pertahankan source path delete/move di daftar modified | `src/session/verification.ts` |
| 2 | `parseDirtyPorcelain` tidak meng-unquote path git octal/escaped | Implement unquote C-style git lalu normalize `/` | `src/session/verification.ts` |
| 3 | Decode UTF-8 per-chunk merusak multibyte | Streaming decode (`StringDecoder`/`TextDecoder`) + flush sebelum finalisasi di 6 kolektor | `bash.ts`, `git.ts`, `grep.ts`, `verifier.ts`, `mask.ts`, `repomap.ts` |
| 4 | `mergeDiscoveredCapacity` menimpa `maxOutputTokens`/`enablePromptCaching` user | Pertahankan nilai yang sudah ada di config; endpoint hanya mengisi yang belum ada | `src/providers/provision.ts` |
| 5 | Selector full-coverage men-double baris terakhir & `coveredSeq` salah | Izinkan frontier `baseSeq == head+1` untuk ringkasan cakupan penuh, tanpa tail; boundary penuh dianggap aman | `context-selector.ts`, `context-identity.ts`, `context-assembly.ts` |
| 6 | `listWorkspaceFiles` spawn `git` telanjang; trim path & quote non-ASCII; cache abaikan limit | Resolve executable tepercaya + `GIT_SAFE_BASE` + env tersanitasi + `-z`; cache key `root+limit` | `src/session/workspace-files.ts` |
| 7 | Histori prompt bersama non-atomik/racy (CLI & Desktop) | Lock file lintas proses + tulis tmp/rename atomik; Desktop pakai lock sync + atomic write; test concurrent | `src/ui/input/input.ts`, `desktop/src/bun/daemon-manager.ts` |
| 8 | Launcher daemon bisa memilih `<workspace>/cli/index.ts` | Hapus `process.cwd()`/`cwd` dari kandidat pencarian; hanya modul/exec dir tepercaya + fallback global | `src/daemon/launcher.ts` |
| 9 | `isAllowedExternalUrl` melewatkan `.localhost`/trailing-dot/IPv6 mapped/ULA | Pakai `isPrivateHost` bersama dari `src/lib/net.ts` | `desktop/src/bun/daemon-manager.ts` |
| 10 | Approval binding tidak memeriksa target tool gated baru; digest git tanpa untracked | Tambah target file untuk git_restore/git_checkout/lsp_rename/lsp_code_action; git digest pakai `--untracked-files=all` | `src/policy/approval-binding.ts` |
| 11 | `apply_patch` kosong sukses no-op; delta cost usage bisa negatif | Tolak `patches: []`; clamp delta cost `>= 0` | `src/tools/patch.ts`, `src/policy/usage.ts` |
| 12 | Regresi | Tambah test terarah untuk tiap perbaikan; jalankan tsc root+desktop, lint, test file terkait | `test/`, `desktop/test/` |

Catatan evaluasi: temuan #8 hanya eksploitabel bila layout rilis tidak menemukan CLI
tepercaya di `modDir`/`execDir`; tetap diperbaiki karena resolusi tidak boleh menyentuh
workspace. Temuan #10 dibatasi ke fingerprint path target + status git (WorkspaceEdit
multi-file LSP tetap butuh tinjauan user; tidak menambah kompleksitas snapshot penuh).

## Status

Semua item selesai (2026-12-23). Verifikasi: tsc root + desktop bersih, biome 987 file bersih, test terarah (selector/context, verification, runtime, provider, approval, patch, usage, UI history, desktop store/prompt-history, bash/git/grep/verifier/sandbox/repomap, p15-phase3) lulus. Tidak di-commit.
