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
