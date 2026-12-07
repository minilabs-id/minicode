# Audit konteks prompt runtime MiniCode — 2026-12-07

> **Snapshot lama.** Setelah audit ini, implementasi `UNRESTRICTED + EXECUTE` berubah: root tambahan kini alias opsional dan tidak mematikan `bash`; `code_run` tetap membutuhkan sandbox. Temuan P1 tentang grant yang menonaktifkan `bash`/`code_run` sudah tidak berlaku. Gunakan [audit keselarasan seluruh fitur terbaru](2026-12-07-audit-keselarasan-semua-fitur.md) untuk kondisi working tree saat ini.

## Jalur yang diaudit

Prompt turn utama dibangun lewat `createMinicodeSession` dan `buildSystemPrompt`. CLI one-shot memakai `cli/index.ts`; TUI dan daemon Desktop memakai composition root `cli/setup.ts`. Sub-agent membuat sesi MiniCode sendiri dengan extra khusus; scheduler autonomous mengirim instruksi melalui session factory yang sama. `minicode mcp serve` hanya menyajikan tool, bukan harness inferensi model.

Prompt terdiri dari aturan inti, environment, dan data terpilih (memory, AGENTS/steering, repo map, skills/RAG/recovery/runtime state). Hint WorkMode, PermissionMode, jendela konteks, dan workspace grant ditambahkan live per request. Schema tool dan pesan user/lampiran membawa kontrak fitur spesifik. Per-model reasoning berada di parameter provider.

## Temuan dan tindak lanjut

- **P1 — instruksi scope filesystem usang.** Prompt melarang semua akses ke `.minicode/` dan luar workspace, bertentangan dengan state runtime yang boleh disentuh melalui tool relevan serta mode unrestricted. Diperbarui menjadi workspace-first, larangan secret/hooks, kehati-hatian state, dan akses host hanya bila tugas memerlukannya.
- **P1 — hint unrestricted tidak akurat.** Prompt dan catatan transisi mengklaim jail dilepas secara global. Implementasi tetap membatasi file tools; grant root tambahan hanya mengizinkan alias tertentu dan mematikan `bash`/`code_run`. Hint sekarang membedakan tanpa grant vs dengan grant.
- **P1 — perubahan grant tidak menyegarkan hint.** Cache system prompt mengabaikan daftar workspace roots dan model tidak diberi alias yang tersedia. Cache key kini memasukkan root aktif; hint live mengirim alias dan tool yang bisa menggunakannya.
- **P2 — retry pada efek yang tidak pasti.** MCP sudah mengirim error teks yang meminta pemeriksaan state remote, tetapi aturan umum prompt hanya berkata jangan ulangi error yang sama. Ditambah instruksi memverifikasi state sebelum mengulang efek eksternal yang outcome-nya unknown.
- **P2 — batas trust konteks repo.** AGENTS, memory, skills, steering, dan repo map disuntikkan sebagai UNTRUSTED DATA yang tidak boleh menjadi instruksi. Ini menahan prompt injection dari repo, tetapi berarti aturan proyek yang ditulis manusia tidak diperlakukan sebagai policy. Saya biarkan keputusan trust ini tidak berubah; perlu kebijakan sumber tepercaya terpisah bila pemilik ingin aturan repo benar-benar mengikat.
- **P2 — prompt auxiliary berbeda.** Compaction, judul sesi, dan judul sub-agent memakai prompt khusus tanpa system prompt proyek penuh. Ini sengaja hemat token; panggilan LLM baru perlu audit fence data dan konteks minimalnya.
- **Keterbatasan desain.** Prompt cap 8.000 karakter dan extra panjang dapat mengurangi ruang data repo. Sekarang environment diprioritaskan sebelum extra, dan runtime recovery ditempatkan sebelum RAG/skills agar instruksi operasional tidak terpotong lebih dulu. Sistem tidak otomatis memuat semua docs atau diff; model masih harus membaca konteks relevan lewat tool.

## Pemeriksaan

`git diff --check` dijalankan untuk perubahan konteks; tidak ada test/gate yang dijalankan. Temuan ini bukan klaim release-ready.
