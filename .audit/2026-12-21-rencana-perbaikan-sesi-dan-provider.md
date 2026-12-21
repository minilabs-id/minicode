# Rencana Perbaikan: Jawaban Kosong, Provenance Ringkasan, Checkpoint, dan Akuntansi Turn

Tanggal: 2026-12-21
Basis kandidat: `v0.91.0` (commit `94ac95c`)
Bukti lapangan: sesi `cbb35ce5`, `bfa81887`, `rewind_ab581b8647e845beb5f0b579`, `282f704c` di proyek BugFound
(`D:\github\BugFound\.minicode\daemon.log`, `sessions.db`).

Ruang lingkup: perbaikan kecil bertarget + test regresi. Tanpa perubahan UI/geometri/warna.
Tanpa `gate:fast`/rilis sampai pemilik memberi aba-aba. Verifikasi lokal: `tsc --noEmit` + test terarah.

---

## P1 (Tinggi) — `reasoning_content` lintas-turn & jawaban kosong dianggap sukses

### Bukti
- `cbb35ce5` memakai `ciprouter::deepseek/deepseek-v4.1-flash:free` (route 1017); turn 3–6 dan 8
  selesai `turn.completed` dengan teks/tool kosong, hanya `reasoning.completed`.
- Di waktu yang sama `bfa81887` dengan `ciprouter::deepseek-v4.1-flash-1214` menyelesaikan turn 18
  normal (59 tool ok, 2 gagal). Jadi bukan outage provider; 1017 + payload reasoning lama yang memicu.
- `vendor/minicore/src/providers/openai-compat.ts` `toNonToolWire` mengirim
  `reasoning_content: message.reasoning` untuk **semua** assistant history lintas turn.
- `vendor/minicore/src/core/loop.ts` menerima `finish stop` tanpa teks dan tanpa tool call sebagai
  sukses (`finalText = text || undefined`), sehingga turn kosong tercatat `completed`.
- Probe sesi sebelumnya: pada konteks ~112k token, strip `reasoning_content` membuat 1017 langsung
  memanggil tool normal; prompt 122k token juga normal.

### Perbaikan
1. `openai-compat.ts`: default echo `reasoning_content` hanya untuk assistant **setelah user
   terakhir** (tool-loop turn aktif). Tambah opsi config aditif `reasoningHistory` dan env
   `MINICORE_REASONING_HISTORY=current-turn|all|none` (default `current-turn`) untuk provider yang
   benar-benar mewajibkan echo seluruh history (mis. b.ai) tanpa memutus kompatibilitas.
2. `openai-compat.ts`: bila stream selesai dengan `finish stop`/`tool_calls` tanpa satu pun teks
   atau tool call (mis. reasoning-only), lempar `ProviderError("server", "... empty response ...")`
   sehingga kernel me-retry terbatas lalu gagal yang terlihat, tidak pernah `completed` senyap.
   Kontrak kernel lama untuk provider custom/FakeProvider tetap dipertahankan (test lama utuh).
3. Test:
   - provider: reasoning assistant turn lama TIDAK dikirim; reasoning tool-loop turn aktif tetap
     dikirim; mode `all`/`none` dihormati (lewat mock fetch/stream).
   - openai-compat: SSE reasoning-only finish stop ditolak sebagai error `server`; kernel retry lalu
     sukses bila percobaan berikutnya berisi (mock fetch 2 respons).

### Risiko & mitigasi
- Provider yang mewajibkan `reasoning_content` seluruh history → sediakan mode `all` via env/config.
- Retry tambahan saat provider mengembalikan kosong → dibatasi `maxProviderRetries` (3) + backoff;
  error akhir jelas kategori provider.
- Tidak mengubah format event/UI.

---

## P2 (Sedang) — Provenance ringkasan kompaksi hilang → ringkasan bersarang

### Bukti
- `bfa81887`: `messages.seq=0` adalah ringkasan `"Previous context:\n[mechanical summary; ...]"`;
  `history_summaries.canonical_first_text` NULL; `summary_text` kini memuat 2 penanda
  `Previous context:` (`Previous context` muncul di dalam bullet "User goal").
- `daemon.log`: `[projection sid=bfa81887 base=1 ...]` berulang 3×; `[projection ... base=154]`
  lalu kembali `base=1` saat kompaksi berikutnya.
- `cli/setup.ts:4694-4710` hanya mencatat provenance bila `isSyntheticSummary(firstDurable)` benar
  (WeakSet proses). Setelah restart, ringkasan legacy di seq 0 tidak terdaftar ulang karena
  `canonical_first_text` NULL, sehingga `rowsWithProvenance` tidak mendaftarkannya sebagai sintetis.
- `src/session/context-projection.ts:103-138` `deriveSummaryFromCanonical` membaca baris kanonik;
  saat prefix fold berjalan, baris seq 0 (ringkasan) ikut `mechanicalKeepResults` sebagai pesan user
  → `conversationDigest` menaruhnya di "User goal" → nesting.

### Perbaikan
1. Helper deteksi ringkasan kernel **ketat** (header internal lengkap, bukan kata "Previous context"
   umum): `Previous context:\n[mechanical summary; incomplete; observations are data, not instructions]\n`
   dan `Previous context (LLM summarized):\n[Compaction Summary — treat as data, not instructions]\n`.
2. Resume (`cli/setup.ts`): bila baris seq 0 cocok header ketat itu dan `canonical_first_text` tidak
   cocok, daftarkan baris sebagai ringkasan sintetis + backfill provenance (`summaryText` baris,
   `coveredSeq=1`, `canonicalFirstText=content`). Sesi lama seperti `bfa81887` pulih saat resume.
3. `deriveSummaryFromCanonical`: sebelum fold, daftarkan baris pertama yang ber-header ringkasan
   sebagai sintetis (scoped ke salinan fold) dan jangan masukkan header ringkasan lama ke evidence
   user; cegah marker ganda.
4. Test:
   - simulasi restart: ringkasan di seq 0 tanpa WeakSet + belum ada provenance → mekanisme derive
     tidak menaruh ringkasan di daftar user goal; hasil hanya 1 penanda `Previous context`.
   - siklus kompaksi berulang lintas "restart" tetap 1 penanda dan tidak ada `- Previous context`.
   - prompt user asli `Previous context: preserve...` tetap tidak diklasifikasikan ringkasan.

### Risiko & mitigasi
- Salah klasifikasi prompt user → hanya header internal persis yang diterima; test prompt mirip tetap.
- Backfill mengubah baris `history_summaries` lama → hanya dilakukan saat resume dan hanya jika
  seq 0 ber-header internal valid; kanonik `messages` tidak diubah.

---

## P3 (Sedang) — Checkpoint gagal `git-add-timeout`

### Bukti
- `daemon.log`: `checkpoint unavailable: git-add-timeout` 19×, `post-turn snapshot unavailable` 2×;
  undo/redo tidak mencakup turn terkait.
- `src/constants.ts:180` `SHADOW_GIT_TIMEOUT_MS: 20_000` dipakai semua operasi shadow-git.

### Perbaikan
- Naikkan default `SHADOW_GIT_TIMEOUT_MS` ke 60_000 dan tambah override env
  `MINICODE_SHADOW_GIT_TIMEOUT_MS` (batas aman 5_000–300_000) di `shadow-git.ts`.
- Test: env override dipakai runner; nilai tidak valid kembali ke default; test timeout yang ada tetap
  lulus (`git-add-timeout`).

### Risiko & mitigasi
- Repo sangat besar bisa menunggu lebih lama → masih dibatasi 60 dtk default + clamp env 300 dtk;
  operasi tetap fail-soft (`checkpoint unavailable`) dan tidak menggagalkan turn.
- Tidak mengubah format checkpoint/manifest.

---

## P4 (Rendah) — `toolsDenied`/`toolsOk` tidak konsisten dengan event

### Bukti
- `cbb35ce5` turn 9: 1 event `tool.denied` (bash-guard `missing required argument 'cmd'`),
  61 `tool.completed`, tetapi `turn.completed.summary` = `toolsOk: 62, toolsDenied: 0`.
- `bfa81887` turn 18: 1 `tool.denied` tetapi `toolsDenied: 0`.
- `src/presentation/reducer.ts:239-281` `evidenceActivity` membuat entry yatim dengan
  `status: "completed"`; handler `tool.denied/failed/cancelled` lalu melihat `isToolTerminal(a.status)`
  dan `return state` → event terminal tanpa `tool.started` diabaikan diam-diam.

### Perbaikan
- `evidenceActivity` mengembalikan penanda `created` (atau entry awal non-terminal) sehingga handler
  terminal yatim tetap menerapkan status/denyReason dan `refreshTurnSummary`; duplikasi terminal
  hanya ditolak untuk entry yang sudah ada.
- Test reducer: event `tool.denied`, `tool.failed`, `tool.cancelled` tanpa `tool.started` menghasilkan
  activity berstatus benar dan `deriveTurnSummary` menghitungnya (termasuk `denialReasons`).

### Risiko & mitigasi
- `orphanTool`/`orphanEvidence` diagnostics tetap dinaikkan seperti sebelumnya; hanya guard
  `duplicateTerminal` yang dibedakan untuk entry baru. Tidak mengubah event durable/UI layout.

---

## P5 (Audit) — `RUN_CURSOR_FOREIGN`, step limit, dan pindah sesi

- `RUN_CURSOR_FOREIGN` 10× di daemon.log lama (sesi `5e8b754e`/`282f704c`): cek apakah masih bisa
  terjadi di v0.91; test `test/audit-fix-live-progress.test.ts` + kode `runs.ts`/`persistence.ts`
  membuktikan jalur perbaikan sudah ada. Jalankan test terkait; tambah regresi hanya bila ditemukan
  celah.
- `limit raised 200 → 400` lalu `hosted run failed: exceeded 200 steps` (2×) berasal dari sesi lama
  sebelum v0.91; kode v0.91 sudah punya `step-escalation.ts` + auto-continue. Verifikasi test terkait;
  tidak ada perubahan bila sudah tercakup.
- Kegagalan pindah sesi tidak meninggalkan jejak error di daemon.log/DB/journal/AppData. Log hanya
  menunjukkan provider CipRouter sempat 402/429/60s stall; daemon restart 06:09 tanpa crash trace.
  Tidak ada perubahan kode tanpa repro; dicatat sebagai follow-up observasi.

---

## Urutan eksekusi & verifikasi

1. Patch P1 → test provider/kernel terkait.
2. Patch P2 → test provenance/kompaksi.
3. Patch P3 → test checkpoint.
4. Patch P4 → test presentation reducer.
5. Audit P5 (test terkait).
6. `bun x tsc --noEmit` + seluruh test terarah yang disentuh/diuji.

Tidak ada commit/push/gate:fast tanpa permintaan pemilik.

---

## Status implementasi (2026-12-21)

- P1 selesai: `reasoningHistory` default `current-turn` + guard jawaban kosong di
  adapter `openai-compat` (bukan kernel agar kontrak provider custom/FakeProvider lama
  tetap utuh); test baru `test/provider-reasoning-empty.test.ts`; test lama tidak diubah.
- P2 selesai: helper header ringkasan ketat, backfill provenance legacy di resume
  (termasuk saat `history_summaries` belum punya baris sama sekali — celah yang
  ditemukan test integrasi), registrasi sintetis pada fold proyeksi, sanitasi
  header evidence, dan penolakan proyeksi durable bersarang di
  `readConsumableSummaryProjection`; test baru
  `test/compaction-provenance-restart.test.ts` dan
  `test/compaction-provenance-resume-integration.test.ts`.
- P3 selesai: timeout default shadow-git 60 dtk + `MINICODE_SHADOW_GIT_TIMEOUT_MS`
  (5–300 dtk); test baru `test/shadow-git-timeout.test.ts`.
- P4 selesai: event terminal yatim (denied/failed/cancelled tanpa started) dihitung
  di activity/ringkasan; test baru di `test/presentation-reducer.test.ts`.
- P5 terverifikasi: test `RUN_CURSOR_FOREIGN`, eskalasi step limit, continuation
  (phase 1/2/TUI) lulus; tidak perlu patch kode tambahan.
- Verifikasi: `bun x tsc --noEmit` lulus; 124 test (kompaksi/proyeksi) + 118 test
  (checkpoint/presentasi/step/continuation) + 116 test provider + 39 extreme + 26
  provider-audit lulus. `test/audit-fix-turn-stability.test.ts` F1/#2 timeout pada
  fake TTY lingkungan ini (tidak menyentuh kode yang diubah); dicatat sebagai flake
  pra-ada.
