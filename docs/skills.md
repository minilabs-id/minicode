# Skills & Hooks

## Skills

Skill = file markdown dengan frontmatter `name` + `description`. Skill global di `~/.minicode/skills/*.md`; skill repo-lokal di `.minicode/skills/*.md` (recursive, `**/*.md` juga didukung) dan hanya dimuat bila `--allow-local-config` aktif:

```markdown
---
name: review
description: Review code changes
---
Review this diff: {{args}}
```

- Placeholder di body: `{{args}}` atau `$ARGUMENTS` — menerima argumen setelah nama skill.
- Nama auto-slug: `My Skill` → `my-skill`.
- Panggil dari TUI atau prompt one-shot: `/review src/a.ts` atau `minicode "/review src/a.ts"`.
- Skill tampil di dropdown `/` (grouped bersama slash command) dan `minicode skills list` melihat yang terpasang.
- **`disable-model-invocation: true`** di frontmatter = skill HANYA via `/nama` eksplisit, tak masuk katalog auto-pick system prompt. Untuk workflow yang tak boleh dipicu model sendiri (deploy/rilis).
- **Aset sibling** (opsional, gaya Zed): folder `.minicode/skills/<nama>/` berisi `scripts/` dan `references/` — didaftar sebagai petunjuk baca setelah body dimuat lewat tool `skill` (`scripts: check.sh; references: guide.md`), bukan di katalog system prompt; dibaca model lewat `skill(name, file="references/…")`, TIDAK dieksekusi otomatis.
- **Paket direktori** (gaya Agent Skills): `.minicode/skills/<id>/SKILL.md` + `references/` + `scripts/` juga didukung, termasuk subfolder `references/shared/`.
- **Baca bertahap**: body > 8.000 char tidak dipotong buta — tool `skill` menyertakan penanda `continue with offset=N`; lanjutkan dengan `skill(name, offset=N)`.
- **Frontmatter** mendukung block scalar YAML (`description: |` atau `description: >-`) dan dinormalisasi menjadi satu baris ≤ 240 char untuk katalog.

## Skill eksternal ber-pin

Skill dari repo pihak ketiga (mis. `blader/humanizer`, `dietrichgebert/ponytail`, subset `addyosmani/agent-skills`) tersedia lewat registry ber-pin: commit SHA + sha256 per file. Tidak ada clone repo, tidak ada hooks/script yang diimpor atau dieksekusi.

- `minicode skills available` — daftar skill eksternal + status terpasang.
- `minicode skills add <id>` — unduh file terdaftar, verifikasi sha256 + ukuran, normalisasi (`$SKILL_DIR`, buang hooks), tulis paket atomik ke `~/.minicode/skills/<id>/` + `skill.json` provenance.
- `minicode skills verify [<id>]` — cocokkan paket terpasang dengan pin registry.
- `minicode skills remove <id>`, `minicode skills update <id>`.
- **Auto-install on-demand**: saat sesi memanggil `/nama` (TUI/one-shot) atau model memanggil tool `skill` untuk skill eksternal yang belum terpasang, skill dipasang otomatis (tanpa wajib CLI). Matikan dengan `MINICODE_SKILLS_AUTOFETCH=0`. Kegagalan jaringan tidak menghentikan sesi.
- Skill eksternal berlabel UNTRUSTED; body-nya instruksi yang tetap dibatasi permission mode.

## Role sub-agent (Agent Profile)

`delegate_task(role="…")` memakai manifest peran (builtin: `reviewer`, `security-auditor`, `writer`; tambahan di `~/.minicode/agents/*.md`, lokal `.minicode/agents/*.md` hanya dengan `--allow-local-config`). Role hanya mempersempit: mode, subset tool, ceiling langkah/timeout, plus prompt peran, kontrak output, katalog skill per peran (≤ 5), dan preload skill terpilih (≤ 3.000 char). Katalog role ditampilkan ke model di prompt utama.

Perilaku penting:

- Skill **bukan tool** — ia memanjangkan prompt pertama, jadi tetap tunduk pada permission mode yang sama.
- Dropdown `/` menawarkan perintah builtin, driver command (`/view`/`/mode`/`/undo`/…), dan skill terpasang. `Tab` BUKAN autocomplete — ia memutar WorkMode (`Shift+Tab` memutar PermissionMode).

## AGENTS.md: instruksi proyek

`/init` membuat `AGENTS.md` untuk proyek yang sedang Anda kerjakan. File ini (bersama `MEMORY.md` hierarki) ikut ke system prompt setiap run — tempat yang tepat untuk konvensi build, aturan lint, dan "jangan sentuh X". Urutan & detail memory di [Memory](memory-sessions.md).

## Hooks

Hooks mati secara default; nyalakan dengan `MINICODE_HOOKS=1`.

| Hal | Detail |
|---|---|
| Lokasi | Global `~/.minicode/hooks/*.js` + lokal `.minicode/hooks/*.js` (lokal hanya dengan `--allow-local-config`) |
| Titik jalan | `pre-run` dan `post-run`; per-tool `tool-pre-<tool>.js` / `tool-post-<tool>.js` (atau `-all`) |
| Konteks | Env `MINICODE_HOOK_CTX` (JSON run) |
| Sanitasi | Env hook disanitasi tanpa secret; hook dilewati bila sesi dibatalkan |

Hooks global + lokal di-merge (bukan lewat allowlist). Karena hook adalah kode arbitrer di luar permission system, ia hanya jalan bila `MINICODE_HOOKS=1` dan WorkMode `EXECUTE` (tidak di `DISCUSS`/`PLAN`); setiap hook dikenai timeout 5 dtk untuk hook turn dan 10 dtk untuk hook per-tool, dan env-nya disanitasi. Hook yang gagal/non-zero/timeout memancarkan notice `[hooks] ...` eksplisit; hook fail-open (non-blocking) secara default, kecuali `tool-pre` exit 2 yang memblokir tool dengan stderr sebagai alasan. Hook lokal diabaikan tanpa `--allow-local-config`. Dengan `MINICODE_HOOKS_FAIL_CLOSED=1`, timeout/gagal-start hook `tool-pre` memblokir tool call itu saja (alasan sampai ke model; turn tetap lanjut dan model bisa memakai cara lain) — tidak pernah menghentikan pekerjaan. File tool **tidak** boleh menulis ke `.minicode/hooks/` (audit 2026-11-12) — skrip hook dibuat operator di luar sesi, sehingga model tidak bisa menanam hook yang langsung dieksekusi. Repo clone-an yang sudah memuat `.minicode/hooks/*.js` tetap tak tepercaya: periksa isinya sebelum menyalakan `MINICODE_HOOKS=1` (lihat [Keamanan](security.md)).

## Lanjut

- [TUI](repl.md) - dropdown + slash command.
- [Config](config.md) — lokasi file & skema config.
- [Tools](tools.md) — capability yang tersedia untuk skill.
