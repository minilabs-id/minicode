# .audit

Direktori ini menyimpan arsip audit dan keputusan historis yang masih dirujuk oleh [CHANGELOG.md](../CHANGELOG.md), [docs/security.md](../docs/security.md), atau [docs/TERMINAL_CONTRACT.md](../docs/TERMINAL_CONTRACT.md), sengaja dipisahkan dari `docs/` agar tidak ikut masuk ke paket npm.

Berkas yang dipertahankan:

- `decisions-2026-11-23.md` — keputusan operator/pemilik terkait trust model `.minicode/` vs `.minicode/hooks/**` dan kebijakan browser.
- `2026-11-24-audit-hardening.md` — catatan audit hardening P0–P3.
- `2026-11-26-audit-stabilitas-performa-hang.md` — catatan audit stabilitas, anti-hang, deadlock, dan anti-ReDoS.
- `QR-REMEDIATION-PLAN.md` — arsip rencana remediasi kualitas.
- `FINAL-STATE.md` — catatan kondisi dan hasil gate historis kandidat sebelumnya (bukan hasil checkout berikutnya).
- `TERMINAL_CONTRACT_ARCHIVE.md` — arsip entri kontrak terminal v0.42–v0.34 dan v7.x.
- `2026-12-01-sesi-56136f35-performa-dan-rencana.md` — review performa sesi nyata `56136f35` (D:\Kantor\DokumenLembur) + rencana remediasi P0–P3.
- `2026-12-02-evaluasi-implementasi.md` — evaluasi pasca-implementasi R1–R10 + R2b: test, replay, risiko residual.
- `2026-12-02-rencana-eksekusi-rekomendasi.md` — rencana eksekusi R8/R9/R1/R7/R10 (blob store) berikutnya.
- `2026-12-02-riset-agent-provider-agnostic.md` — riset OpenCode/Cline/Continue/OpenHands/Aider: kontrak tool, coercion, capability, image encoding, loop guard.
- `2026-12-02-sisa-cacat-v0533.md` — register sisa cacat v0.53.3 (R1–R5): bukti sesi `56136f35`, akar, jangkauan, usulan perbaikan, dan test; plus daftar temuan yang sudah ditutup 0.53.3.
- `2026-12-03-rencana-eksekusi-sisa-cacat.md` — evaluasi kelayakan + rencana eksekusi PR-1..PR-5 untuk R1–R5 (urutan, file, test, risiko, acceptance, keputusan pemilik).
- `2026-12-03-evaluasi-mendalam-audit.md` — evaluasi menyeluruh `catatan audit sekilas.txt` + seluruh `.audit/` terhadap kode sumber v0.53.3 (`19ac77b`).
- `2026-12-03-rencana-perbaikan-menyeluruh.md` — rencana perbaikan Gelombang A–D + matriks mitigasi risiko + pagar test/arsitektur.
- `2026-12-03-audit-undo-redo-session.md` — audit mendalam `/undo`, `/redo`, rewind, checkpoint/shadow-git, dan perpindahan/`--resume` sesi (akar masalah sukses-lalu-gagal).
- `2026-12-03-rencana-penyempurnaan-undo-session.md` — rencana perbaikan Gelombang S1–S3 (`/undo`, `/redo`, rewind, checkpoint/shadow-git, & sesi) + pagar test + keputusan pemilik.
- `2026-12-03-audit-kolom-pengetikan.md` — audit ergonomi & stabilitas kolom pengetikan/composer.
- `2026-12-04-audit-llm-summary-compaction.md` — audit akar masalah kegagalan & timeout LLM summary / LLM compaction.
- `2026-12-04-plan-perbaikan-llm-compaction.md` — rencana perbaikan 4-batch ketahanan LLM summary / LLM compaction + verifikasi uji regresi.
- `2026-12-04-audit-minicode-desktop.md`, `2026-12-04-audit-ui-ux.md`, `2026-12-04-audit-performa-turn.md`, `2026-12-04-plan-perbaikan-desktop-dan-audit.md` — audit & remediasi MiniCode Desktop (daemon interaktif, UX markdown/tool-recap, optimasi performa render/IPC).
- `2026-12-04-audit-keselarasan-total.md`, `2026-12-04-plan-penyempurnaan-keselarasan.md` — audit total & eksekusi penyelarasan backend-to-frontend Fase 1–4.
- `2026-12-04-evaluasi-rilis-v0540.md` — laporan evaluasi akhir, verifikasi gate penuh, dan rincian artefak rilis `v0.54.0`.
