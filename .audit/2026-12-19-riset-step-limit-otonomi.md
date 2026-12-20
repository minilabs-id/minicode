# Riset: Step Limit, Auto-Continue, dan Otonomi Penuh yang Efisien

Tanggal: 2026-12-19
Status: riset, belum ada perubahan kode.
Konteks: sesi `rewind_ab581b8647e845beb5f0b579` di `D:\github\BugFound\.minicode\sessions.db`
(dijalankan Minicode Desktop stable 0.90.0; checkout `D:\github\minicode` = 0.60.2).

## 1. Fakta dari sesi nyata

- Urutan `ordinal=9` (setelah rewind) memakai batas default 200 langkah.
  - 200 step, 212 tool call, 34 model call, durasi 56,8 menit.
  - Usage tercatat: input 40.489.489 token (cache read 39.562.752 ≈ 97,7%),
    output 79.639 token, biaya $3,1072.
  - Berakhir `turn.failed: exceeded 200 steps` pada 02:40:56.
- Satu detik kemudian daemon (0.90.0) otomatis menaikkan limit ke 400 dan
  memulai turn lanjutan dengan prompt internal `STEP_LIMIT_CONTINUE_PROMPT`.
  - 23 step, 32 tool call, durasi 23,1 menit.
  - Usage baris `turns` tercatat input 46.272.598 / output 90.854 / $3,5298 —
    ini kumulatif segmen 1 + 2 (selisihnya: ~5,78 juta input, ~11 ribu output,
    ~$0,42 ≈ 251 ribu input token per step). Jadi segmen 2 sebenarnya jauh
    lebih murah dari tampilan barisnya.
- Konteks: 796 pesan ≈ 777 ribu karakter (~194 ribu token @4 char/token,
  estimasi bawah karena kode/Indonesia bisa ~2–3 char/token). Rata-rata
  konsumsi input segmen 1 ≈ 202 ribu token per step.
- UI tetap menampilkan pesan error dari turn yang gagal
  ("Step limit reached. Send a follow-up message to continue.") walaupun
  auto-continue sudah berjalan. Pesan berasal dari
  `desktop/src/shared/errors.ts` (mapping `/max_steps|exceeded N steps/i`).

## 2. Mekanisme yang sudah ada

Di repo 0.60.2 (checkout ini):
- `src/policy/step-escalation.ts`: tangga `[200, 400, 800, 1600, 3200, 6400]`,
  ceiling 6400; default sesi 200, sub-agent 50; naik satu tangga per
  `max_steps_exceeded`; `escalateMaxSteps` dipanggil di `src/app/session.ts`.
  Checkout ini belum punya `STEP_LIMIT_CONTINUE_PROMPT`.
- `src/policy/autonomous-loop.ts`: `maxEpochs`, `maxCostUsd`,
  `maxCostPerHourUsd`, circuit-breaker `maxConsecutiveNoProgress` (default 5),
  `formatEpochPrompt` menyuntik milestone selesai + pendekatan gagal.
- `src/policy/usage.ts`: `watchBudgetLimit` mid-turn (budget USD, maxTurns,
  unknown-strict), `UsageInitialSnapshot` untuk seed lintas resume.
  Fail-closed bila harga model tidak dikenal dan sudah ada pemakaian.
- `src/policy/no-progress.ts`: LOOP_GUARD (`READ_ONLY_THRASHING`,
  `REPEATED_ACTION_ERROR`, `OSCILLATION`); reset streak oleh mutasi workspace,
  todo_write, delegate, ask_user, submit_result.
- `src/policy/compaction.ts` + `microcompact.ts`: kompaksi agresif mulai 65%
  jendela (high 85%), microcompact default aktif (potong output tool lama,
  keep 5); early microcompact opt-in lewat env `MINICODE_EARLY_MICROCOMPACT`.
  Ringkasan dapat mekanikal atau LLM (fallback mekanikal, anti-thrash).
- `src/policy/subagent-budget.ts` / `subagent-timeout.ts`: pagu sub-agent.

Di app terpasang 0.90.0:
- `cli/commands/daemon.ts` punya loop auto-continue non-autonomous:
  saat `max_steps_exceeded`, naikkan limit satu tangga lalu lanjut dengan
  `STEP_LIMIT_CONTINUE_PROMPT` sampai ceiling 6400 atau tidak ada kenaikan.
- `cli/tui.ts` juga auto-continue (menampilkan info kuning + queue prompt).
- Desktop spawn daemon hanya `daemon start --cwd <cwd>` tanpa flag budget/
  timeout/max-cost-hour/max-turns; `--autonomous` tidak dipakai. Artinya loop
  auto-continue desktop dibatasi hanya oleh ceiling step; tidak ada cap biaya,
  wall-clock, atau no-progress breaker di jalur ini.
- Loop auto-continue tidak me-reset `session.usage` antar segmen, sehingga
  usage turn lanjutan tercatat kumulatif (temuan akuntansi di §1).

## 3. Kenapa boros

1. Konteks besar dikirim ulang tiap step. Rata-rata ~202 ribu token input/step
   pada segmen 1; cache hit tinggi (~98%) menekan harga, tapi 40 juta token
   input tetap ~$3/jam untuk satu prompt. Tool output (grep/read/bash) adalah
   penyumbang terbesar (±777 ribu karakter riwayat).
2. Ambang kompaksi adalah persentase jendela model. Untuk model berjendela
   besar, 200–400 ribu token belum memicu kompaksi/microcompact sehingga
   konteks membengkak sampai ratusan ribu token sebelum dipangkas.
3. Auto-continue 0.90.0 hanya membatasi step; tanpa cap biaya/waktu/no-progress,
   sesi bisa lanjut sampai 6400 step. Dengan rata-rata ratusan ribu token/step,
   worst-case-nya sangat besar (waktu berjam-jam, biaya puluhan dolar) bila
   model terus menghasilkan sesuatu yang lolos LOOP_GUARD.
4. Batas per-turn dan batas tugas dicampur: satu turn yang mentok dianggap
   `turn.failed`, memunculkan error UI yang menyesatkan, padahal yang
   sebenarnya dibutuhkan adalah rollover segmen.
5. Usage turn lanjutan kumulatif sehingga metrik efisiensi terbaca 8× lebih
   besar dari kenyataan dan menyulitkan tuning.

## 4. Opsi desain

### Opsi A — Status quo diperbaiki tampilannya
Tetap 200 step/turn, auto-continue sampai 6400, tapi jangan tampilkan error
"send follow-up" saat lanjut; tampilkan status segmen. Murah diubah, tapi
tidak menyelesaikan inefisiensi konteks dan tidak punya cap biaya.

### Opsi B — Task budget + segment rollover (rekomendasi)
Pisahkan tiga konsep:
1. **Segment size** (200; tetap ada) = titik checkpoint/rollover, bukan gagal.
2. **Task budget** (pengganti ceiling langkah sebagai pemutus utama):
   total langkah lintas segmen, total token, biaya USD, wall-clock, dan
   hourly cost cap. Dapat dikonfigurasi per sesi/workspace; default desktop
   cukup longgar tapi final (mis. total 800–1600 step, max 60–120 menit,
   cap biaya; untuk provider gratis pakai token/waktu/step karena cost = 0).
3. **No-progress breaker** per segmen: ukur progres nyata (file berubah,
   todo/task selesai, test/verify lulus, evidence baru). N segmen tanpa
   progres → pause dengan diagnosis, bukan lanjut buta.

Alur segmen:
- Selesai 200 step → commit boundary, emit event `segment.completed` /
  `turn.continued` (bukan `turn.failed`), naikkan segment size satu tangga,
  kompak konteks (microcompact + ringkasan; target 25–35% jendela), lalu
  lanjut otomatis dengan prompt `STEP_LIMIT_CONTINUE_PROMPT`.
- Stop hanya bila: goal selesai, task budget habis, no-progress breaker,
  ceiling tercapai, provider error fatal, atau user menekan Stop.

Efisiensi tambahan:
- Aktifkan early microcompact default untuk sesi otonom panjang; rollover
  konteks di batas segmen (momen termurah, cache toh akan berubah).
- Pertahankan urutan prefix stabil agar prompt cache tetap ~98%; jangan
  kompak tiap turn.
- Sertakan state durable di ringkasan rollover: goal, todo/task, file
  tersentuh, evidence, pendekatan gagal (pola `formatEpochPrompt`).
- Budget watcher mid-turn (`watchBudgetLimit`) dipasang juga di sesi desktop.
- Reset akuntansi usage per segmen; total sesi disimpan di ledger terpisah.
- Sub-agent mewarisi sisa task budget dan segment/rollover yang sama.

### Opsi C — Otonom penuh tanpa batas (tidak disarankan)
Hanya mengandalkan LOOP_GUARD. Tidak ada cap biaya/waktu; risiko runaway
tinggi dan tidak bisa diprediksi.

## 5. Rekomendasi

Implementasikan Opsi B di jalur desktop/daemon (dan samakan dulu dengan
0.90.0 karena checkout 0.60.2 belum punya loop auto-continue-nya):

1. Ubah `max_steps_exceeded` di jalur auto-continue menjadi rollover segmen:
   event `segment.completed`, ledger `CONTINUED` (bukan `FAILED`), UI tidak
   menampilkan "send follow-up" selama budget masih ada.
2. Pasang task budget + no-progress breaker memakai komponen yang sudah ada
   (`autonomous-loop.ts`, `usage.ts`, `no-progress.ts`, `subagent-budget.ts`),
   expose pengaturannya di Settings desktop dan sebagai flag daemon.
3. Tambahkan kompaksi/ringkasan di batas segmen dengan target konteks tetap
   (bukan hanya persentase jendela model) dan early microcompact default
   untuk mode otonom.
4. Perbaiki akuntansi usage segmen (reset per segmen; total terpisah) dan
   tampilkan biaya/waktu/step per segmen di UI.
5. Uji: sesi panjang (>600 step) dengan provider murah/gratis; pastikan tidak
   ada kehilangan konteks verifikasi, biaya per segmen terukur, dan breaker
   tidak memutus kerja produktif yang lambat progresnya.

## 6. Pertanyaan terbuka untuk diputuskan

- Default task budget untuk desktop: berapa total step / jam / USD?
- Apakah pekerjaan di repo 0.60.2 atau harus sync ke 0.90.0 dulu?
- No-progress breaker: hitung per segmen atau per jendela waktu?
- Perlu mode "manual" yang tetap memakai perilaku lama (stop tiap turn)?
