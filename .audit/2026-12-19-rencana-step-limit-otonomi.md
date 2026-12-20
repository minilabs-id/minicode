# Rencana: Rollover Segmen + Task Budget untuk Otonomi Penuh (v0.90.0)

Tanggal: 2026-12-19
Basis kode: branch lokal `sync-v0.90.0` (tag `v0.90.0`, commit `6ce6ecb`).
Status: rencana, belum implementasi. Riset awal:
`.audit/2026-12-19-riset-step-limit-otonomi.md`.

## 1. Ringkasan desain

Pisahkan tiga hal yang sekarang tercampur:

1. **Segmen** — unit kerja satu turn (default 200 langkah). Habis segmen =
   checkpoint/rollover, **bukan** kegagalan yang menghentikan tugas.
2. **Task** — satu prompt user + seluruh segmen lanjutan otomatis sampai goal
   selesai. Ini unit yang punya anggaran nyata: total langkah, token, biaya,
   wall-clock, dan breaker tanpa-progres.
3. **Keputusan lanjut/stop** — dipegang satu controller bersama yang dipakai
   daemon, TUI, `exec`, dan one-shot, bukan loop salinan di tiap entry point.

Prinsip: otonom penuh = model tidak berhenti hanya karena satu segmen mentok;
berhenti hanya karena goal selesai, anggaran task habis, tidak ada progres,
ceiling tercapai, error fatal, atau user membatalkan.

## 2. Fakta kode v0.90.0 yang diverifikasi

- Eskalasi langkah: `src/policy/step-escalation.ts` — tangga
  `[200, 400, 800, 1600, 3200, 6400]`, ceiling 6400, `STEP_LIMIT_CONTINUE_PROMPT`
  (baris 54). `src/app/session.ts:1521` menyimpan `effectiveMaxSteps`;
  `:2163` memanggil `escalateMaxSteps` saat `max_steps_exceeded`.
- Kernel: `vendor/minicore/src/core/loop.ts:102` melempar
  `max_steps_exceeded`; `safeTurnBoundary` (`session.ts:339`) sudah meng-commit
  langkah parsial saat gagal. Loop menkompak berdasarkan tekanan budget
  (`loop.ts:110-208`): microcompact lalu compact penuh; ambang host
  `src/app/session.ts:110` (65%/85% jendela), microcompact default aktif,
  `earlyMicrocompactTokens` opt-in (`:1527-1537`). `compactStore` ada di
  `loop.ts:611-631` (privat).
- Timeout: `cli/setup.ts:1322-1372,2629-2641` memakai watchdog inaktivitas
  default 1 jam; `--wall-timeout` opsional mengikat per run/segmen, dan
  `timeoutMs` kernel dikirim `effectiveWallTimeoutMs ?? Infinity`. Tidak ada
  cap wall-clock kumulatif lintas segmen; tiap segmen auto-continue mendapat
  deadline baru.
- Auto-continue yang ada:
  - `cli/commands/daemon.ts:910-942` (non-autonomous, dipakai Desktop) —
    naik satu tangga lalu lanjut sampai ceiling; **tanpa** cap biaya/waktu/
    no-progres.
  - `cli/commands/daemon.ts:944-986` (autonomous loop) memakai
    `createAutonomousLoopController` (epochs, budget USD, hourly cap,
    no-progress default 5).
  - `cli/tui.ts:1848-1886` (queue prompt internal), `cli/commands/exec.ts:361-430`,
    `cli/index.ts:855-908` — loop terduplikasi di daemon (2 jalur), TUI, exec,
    dan one-shot yang mudah menyimpang.
- Gap plumbing:
  - `cli/commands/daemon.ts:793-800` dan `:1093-1096` tidak meneruskan
    `daemonNums.maxSteps` / `daemonNums.budget` ke `createCliSession` (baru
    timeout/wall/maxEpochs/maxCostPerHour; `grep daemonNums.` hanya 10 pemakaian
    itu).
  - Desktop spawn daemon lewat `src/daemon/launcher.ts:411-430`
    (`resolveDaemonSpawnCommand` dari `desktop/src/bun/daemon-manager.ts:632-636`)
    hanya mengirim `--cwd` + `--idle-timeout-ms` + `extraDaemonArgs`: tanpa flag
    budget/timeout/local-config.
  - `src/config.ts:118` (`MinicodeConfig`) belum punya bagian autonomy/budget.
    `loadConfig` (`src/config.ts:371-434`) merge field satu per satu; config
    proyek `.minicode/config.json` hanya dibaca bila `--allow-local-config`
    (`cli/args.ts:159-175`), sedangkan config global selalu dibaca.
- Akuntansi usage:
  - `cli/commands/daemon.ts:1001` memanggil `session.usage.reset()` di
    `finally` seluruh loop auto-continue, bukan per segmen. Akibatnya baris
    `turns` segmen lanjutan = kumulatif segmen sebelumnya (temuan di sesi
    BugFound: 40,49M + 5,78M tampil 46,27M).
  - TUI mereset per turn (`cli/tui.ts:1969`), jadi bug spesifik loop daemon.
- Status & presentasi:
  - `turn_ledger` status: `RUNNING|COMPLETED|FAILED|INTERRUPTED`
    (`src/session/persistence.ts:1965`, `settleSessionTurn:2189`).
  - `RunStatus`: `CREATED|RUNNING|COMPLETED|INTERRUPTED|FAILED`
    (`src/session/db/runs.ts:15`, `RUN_TERMINAL:17`, `RUN_EDGES:237`).
  - Prompt internal auto-continue dicatat sebagai `user.message` biasa
    (`cli/setup.ts:3735` → `presentation/adapter.ts:1635`, field event hanya
    `text`/`promptRef` di `events.ts:195-199`) dan menjadi baris `turn_ledger`,
    sehingga ikut muncul di `listUserTurns`/rewind sebagai "turn user"
    (`rewind.ts:113-159`).
  - UI Desktop memetakan `turn.failed` → teks error
    `desktop/src/shared/errors.ts:390-396`; store menandai turn `failed`
    (`desktop/src/mainview/store.ts:1653-1668`), padahal daemon langsung lanjut.
- Validator decode event: `src/session/persistence.ts:460-464` menolak tipe
  event durable yang tidak dikenal (`default: false`), berlaku juga untuk
  replay versi lama.
- Migrasi DB sesi murni aditif lewat `SESSION_REQUIRED_COLUMNS`
  (`src/session/db/schema.ts:51-83,163-170`) + `ALTER TABLE` di init schema.
- Komponen yang bisa dipakai ulang: `autonomous-loop.ts`, `usage.ts`
  (`watchBudgetLimit:172`, `UsageInitialSnapshot`), `no-progress.ts` (LOOP_GUARD
  per aksi), `compaction.ts`/`microcompact.ts`,
  `context-adapter.ts` (jembatan durable `context.compacted`).
  `subagent-budget.ts` hanya pagu langkah per scope, bukan pool biaya/token.
- Audit ulang 2026-12-19: semua referensi di atas diverifikasi pada working
  tree `sync-v0.90.0` (0.90.0). Koreksi dari draf awal: baris
  `createAggressiveBudgetPolicy` = 110 (bukan 108); spawn Desktop ada di
  `src/daemon/launcher.ts:411-430` (bukan `daemon-manager.ts:747`); ada watchdog
  inaktivitas 1 jam per segmen; `subagent-budget.ts` bukan shared budget.

## 2a. Status masalah di v0.90.0 (audit ulang)

| Masalah | Status di 0.90.0 | Bukti |
|---|---|---|
| Step limit menghentikan tugas | **Sebagian membaik**: daemon/TUI sudah auto-continue, tetapi segmen tetap `turn.failed`, UI tetap menampilkan "Step limit reached. Send a follow-up message to continue.", dan berhenti di ceiling 6400 | `daemon.ts:910-942`, `tui.ts:1848-1886`, `errors.ts:390-396`, `adapter.ts:1877-1885` |
| Auto-continue Desktop tanpa task budget/no-progress | **Masih sama**: hanya cek step limit -> ceiling; tanpa cap biaya/token/wall/no-progress. Timeout inaktivitas 1 jam di-reset per segmen | `daemon.ts:910-942`, `setup.ts:1322-1372`, `launcher.ts:418-430` |
| Flag `--max-steps`/`--budget` daemon diabaikan; config tanpa autonomy | **Masih sama** | `daemon.ts:793-800,1093-1096`, `config.ts:118` |
| Usage segmen lanjutan kumulatif | **Masih sama**: reset hanya setelah seluruh loop selesai | `daemon.ts:1001`, `persistence.ts:1128-1140`, `setup.ts:3925-3935` |
| Prompt lanjutan internal bocor jadi turn user/rewind | **Masih sama** | `setup.ts:3735`, `adapter.ts:1635-1646`, `rewind.ts:113-159` |
| Konteks boros di turn panjang | **Masih sama**: kompaksi persen jendela (65/85%, target ringkasan 50%), early microcompact opt-in, tidak ada rollover di batas segmen | `app/session.ts:110-132,1527-1537`, `compaction.ts`, `loop.ts:110-208`, `constants.ts:98` |

Tidak ditemukan kode `turn.continued`, `CONTINUED`, `taskBudget`,
`maxTotalSteps`, atau `contextRollover` di 0.90.0 (grep seluruh repo).

## 3. Desain rinci

### 3.1 Shared continuation controller

Modul murni baru `src/policy/continuation-budget.ts` (atau perluasan
`autonomous-loop.ts`) dengan kontrak:

- Input: mode (`manual` | `step` | `budgeted`), `workMode`, limit segmen
  sekarang, task budget (`maxTotalSteps`, `maxTokens`, `maxCostUsd`,
  `maxCostPerHourUsd`, `maxWallMs`, `maxConsecutiveNoProgressSegments`),
  snapshot usage, status harga model diketahui/tidak, clock.
- `onSegmentResult({ err, stepsUsed, tokensDelta, costDelta, wallMs, progressed })`
  → `{ action: "continue", nextLimit, prompt } | { action: "stop", reason, error }`.
- Urutan keputusan: abort user → error non-step-limit (stop) → sukses
  (selesai) → `nextStepLimit` none/ceiling (stop) → task budget (stop) →
  hourly cap (stop) → breaker tanpa-progres (stop) → lanjut.
- Reuse `nextStepLimit`, `createAutonomousLoopController` (refactor internal
  agar budget tracker bisa dipakai non-autonomous), `formatEpochPrompt` untuk
  memori milestone/pendekatan gagal.
- Semua entry point (`daemon.ts` dua jalur, `tui.ts`, `exec.ts`, `index.ts`)
  memakai controller ini; hapus salinan loop.
- Sub-agent: `src/policy/subagent-budget.ts` yang ada HANYA pagu langkah per
  scope (24/40/64/100, hard-cap 600), bukan pool biaya/token. Untuk berbagi
  task budget induk perlu mekanisme baru di host (mis. budget coordinator per
  root task yang diteruskan ke `src/tools/task.ts` dan factory sesi anak di
  `cli/index.ts`), bukan sekadar memakai file itu.

### 3.2 Status turn, ledger, event, UI

- `turn_ledger` tambah kolom aditif (migrasi pola `PRAGMA table_info` +
  `ALTER TABLE` yang sudah ada): `kind TEXT NOT NULL DEFAULT 'user'`
  (`user|continuation|autonomous`), `continued_from INTEGER NULL`,
  `steps_used INTEGER NULL`, `progressed INTEGER NULL`.
- `SessionTurnRecord.status` tambah `CONTINUED`. `settleSessionTurn`:
  status `CONTINUED` diperlakukan seperti non-COMPLETED untuk pemangkasan
  `before_messages`, tetapi tidak memblokir rewind/peek.
- `RunStatus` tambah `CONTINUED` (terminal di `RUN_TERMINAL`/`RUN_EDGES`,
  dihitung di `open-work.ts`/`open-work-intent.ts`), atau alternatif minimum:
  run tetap `FAILED` internal tetapi event/ledger `CONTINUED`; pilih salah satu
  sebelum coding (lihat pertanyaan terbuka).
- Event presentasi baru `turn.continued` (durable, replayable):
  `{ turnId, reason: "step_limit", steps, fromLimit, toLimit, nextLimit? }`,
  menggantikan `turn.failed` hanya bila host sudah memutuskan akan lanjut.
  Bila berhenti (budget/ceiling/breaker), tetap `turn.failed`/`turn.cancelled`
  dengan alasan jujur.
- `UserMessageEvent` tambah field opsional `internal?: true`,
  `promptKind?: "step_limit_continue"`; `noteUserMessage` meneruskan flag;
  `listUserTurns`/rewind/peek tidak menampilkan baris continuation sebagai
  prompt user (tetap tersimpan di ledger untuk grouping dan pemulihan).
  Rewind ke prompt user root harus memotong seluruh rantai continuation-nya.
- Touchpoint event/status yang wajib diperbarui bersamaan (hasil grep 0.90.0):
  `src/presentation/events.ts` (union + `DURABILITY`), `adapter.ts`,
  `reducer.ts`, `src/ui/contract.ts`, `src/ui/tui/transcript.ts`,
  `src/session/open-work-intent.ts`, `src/session/persistence.ts` (case
  validator shape di `:390-397`; tipe tak dikenal ditolak `:460-464`),
  `src/session/rewind.ts`, `cli/bootstrap/presentation-bridge.ts`,
  `cli/commands/acp.ts`, `cli/commands/daemon-interactive.ts`,
  `cli/daemon-tui-session.ts`, `desktop/src/bun/daemon-manager.ts`,
  `desktop/src/mainview/store.ts` + `index.ts` (derivasi status turn
  `:1062-1103`), `desktop/src/shared/errors.ts`, dan fixture test exhaustive
  `test/presentation-bridge.test.ts:18` (`Record<DomainEventType, ...>`).
  Event durable baru ditolak klien lama (bukan crash); mitigasi: rilis
  Desktop+daemon bersama, tambah test decode kompatibilitas.
- `turn_ledger` kolom baru wajib ikut di query eksplisit:
  `persistence.ts:1987,2020` (SELECT), `:2170` (INSERT),
  `:4688` (`INSERT INTO turn_ledger SELECT` untuk copy branch/rewind — tanpa
  update, metadata continuation hilang di branch). Daftar kolom juga ditambah
  ke `SESSION_REQUIRED_COLUMNS` (`schema.ts:51-83`) + `ALTER TABLE` idempoten.
- Teks UI: selama auto-continue aktif jangan tampilkan
  "Step limit reached. Send a follow-up message to continue."; tampilkan
  "Segmen 200 langkah tercapai (total X/Y). Melanjutkan otomatis, batas
  berikut 400." atau alasan stop yang sebenarnya. i18n en/id diperbarui.

### 3.3 Task budget & enforcement

- Sumber konfigurasi (presedensi: flag CLI > env > config global):
  `MinicodeConfig.autonomy` ditambah ke normalizer `src/config.ts` dan merge
  eksplisit di `loadConfig`. Karena Desktop spawn tidak mengirim
  `--allow-local-config`, config proyek `.minicode/config.json` tidak terbaca
  di Desktop; taruh default di config global atau ubah spawn (perlu keputusan).
  `mode` (`manual|step|budgeted`), `maxTotalSteps`, `maxTokens`,
  `maxCostUsd`, `maxCostPerHourUsd`, `maxWallMs`,
  `maxConsecutiveNoProgressSegments`, `segmentSteps`,
  `contextRolloverTargetTokens` (opsional), `keepRecentTurns`.
- Flag baru/lamanya: `--max-total-steps`, `--max-steps` (ukuran segmen),
  `--budget`, `--max-cost-hour`, `--wall-timeout`, `--max-continuations` /
  `--max-turns`; pastikan daemon meneruskan `maxSteps`, `budget`, `maxTurns`
  ke `createCliSession` dan config dipakai saat flag absen.
- Watcher mid-segment: perluas `watchBudgetLimit` (`src/policy/usage.ts:172`)
  atau tambah watcher task yang meng-abort segmen aktif saat total
  biaya/token/wall-clock task terlampaui (`budgetExceededError`). Wall-clock
  task dihitung kumulatif sejak prompt root, bukan per segmen; watchdog
  inaktivitas 1 jam (`setup.ts:1322-1372`) tetap berjalan per segmen.
- Harga model tidak diketahui: untuk task budget default, jangan fail-closed
  seperti `--budget` eksplisit; lewati cap biaya, tampilkan diagnostik sekali,
  andalkan cap token/step/wall. `--budget` eksplisit mempertahankan perilaku
  strict (`unknown-strict`).
- Durable derivation lintas restart tanpa tabel baru: total task = rantai
  `turn_ledger` (`kind='continuation'`, `continued_from`) + `turns` usage per
  segmen + `steps_used`. Untuk kesederhanaan fase 1, state harian boleh
  in-memory; derivasi durable dipakai saat resume/crash.
- Default yang diusulkan (perlu persetujuan pemilik): mode `budgeted` untuk
  BUILD/EXECUTE di Desktop; `segmentSteps=200`, `maxTotalSteps=1600`,
  `maxWallMs=120 menit`, `maxCostPerHourUsd=5`, `maxCostUsd=10` (hanya bila
  harga diketahui), `maxConsecutiveNoProgressSegments=2`,
  target rollover konteks `min(30% jendela, 120_000 token)`.
- Reset usage per segmen di daemon (`session.usage.reset()` atau simpan
  snapshot delta) sementara total task dihitung di controller; perbaiki juga
  baris `turns` lama yang tidak konsisten hanya sebagai catatan migrasi
  (tidak menulis ulang DB lama).

### 3.4 Rollover konteks efisien

- Tambah API kernel aditif opsional `Session.compactNow?(opts)` di
  `vendor/minicore/src/core/session.ts` (opsional agar cast/`Session` palsu
  seperti `cli/daemon-tui-session.ts:1581` tidak pecah; expose lewat
  `src/app/session.ts` dan `CliSession` `cli/setup.ts:540+`): jalankan
  `microcompact` + `compactAsync`/`compact` pada store dengan target token
  eksplisit dan `keepRecentTurns`, emit `context:compacted`. Perluasan
  additive: `compactStore` saat ini privat (`loop.ts:611-631`) dan
  `CompactionStrategy.compact/compactAsync` hanya menerima `{keepRecentTurns}`;
  `createLlmCompaction` (`src/policy/compaction.ts:121-150`) menurunkan target
  dari rasio jendela 0.5 (`LIMITS.COMPACTION_SUMMARY_TARGET_RATIO`), jadi tambah
  opsi `targetTokens?` yang dihormati boundedMechanical dan LLM.
  Alternatif tanpa ubah kernel (budget policy dinamis) tidak dipilih karena
  target ringkasan kernel 50% jendela bisa memicu kompaksi berulang bila
  target lebih rendah.
- Host memanggil `compactNow` di batas segmen sebelum memulai segmen
  berikutnya, setelah `persistCurrent` segmen sebelumnya sukses sehingga
  kanonik punya checkpoint; event durable `context.compacted` lewat jembatan
  yang sudah ada.
- Aktifkan `earlyMicrocompactTokens` default untuk mode otonom (mis. 64k/128k)
  dan pertahankan urutan prefix stabil agar prompt cache tetap tinggi.
  Jangan kompak di tengah segmen kecuali tekanan kernel.
- Prompt lanjutan memuat ringkasan + goal + milestone + pendekatan gagal +
  state verifikasi; bila kompaksi gagal, lanjut dengan konteks sekarang dan
  catat diagnostik (jangan gagal total).

### 3.5 Deteksi progres segmen

- Sinyal per segmen: ada mutasi workspace sukses (`edit`, `write_file`,
  `apply_patch`, bash mutasi yang berhasil), `todo_write` berubah,
  task/task_store berubah, verifikasi lulus/berubah, atau segmen selesai
  dengan jawaban akhir. Sinyal dibaca dari event yang sudah ada
  (`execution:completed` + kontrak tool, `noteFileChanged`,
  `noteVerificationObserved`, task status) atau checkpoint diff bila murah.
- Segmen `max_steps_exceeded` dengan nol sinyal progres = tidak progres.
  Setelah `maxConsecutiveNoProgressSegments` berturut-turut → stop dengan
  diagnosis dan saran lanjut manual; jangan hapus pekerjaan.
- LOOP_GUARD per aksi tetap dipertahankan sebagai lapis pertama; breaker
  segmen menangkap loop yang tetap memutasi/revert (OSCILLATION sudah
  menangkap sebagian).

## 4. Tahapan implementasi

### Fase 0 — Keputusan pemilik & persiapan
- Konfirmasi default budget, mode default Desktop, perlu/tidaknya panel
  Settings baru (perubahan UI besar wajib konfirmasi pemilik), dan posisi
  branch (saat ini `sync-v0.90.0`; `main` GitHub tertinggal 0.60.2).
- Tambah test regresi yang mengunci bug usage kumulatif daemon dan perilaku
  auto-continue saat ini sebagai baseline.

### Fase 1 — Fondasi backend (risiko UI rendah)
1. Perbaiki reset usage per segmen di `cli/commands/daemon.ts` + test.
2. Buat `src/policy/continuation-budget.ts` + unit test penuh (keputusan,
   prioritas stop, unknown pricing, budget watcher).
3. Plumbing flag/config: `daemon.ts` meneruskan `maxSteps`/`budget`/`maxTurns`;
   `MinicodeConfig.autonomy` di `src/config.ts` + loader/normalizer; wiring ke
   `createCliSession`/`createDaemonInteractiveActions`.

### Fase 2 — Rollover segmen & kontrak
4. Kernel `compactNow` + test unit kernel; panggil di batas segmen;
   `earlyMicrocompactTokens` untuk mode otonom.
5. Migrasi `turn_ledger` (kolom aditif), status `CONTINUED`, derivasi total
   task; sesuaikan `settleSessionTurn`, `listSessionTurns`, rewind/peek.
6. Event `turn.continued` + flag `user.message` internal; perbarui adapter,
   reducer, `ui/contract.ts`, open-work, TUI, Desktop store, error mapping,
   i18n; test replay dan kompatibilitas DB/event lama.

### Fase 3 — Integrasi otonomi penuh
7. Ganti loop auto-continue di daemon/TUI/exec/one-shot dengan controller
   bersama; pasang task budget watcher + hourly cap + breaker progres +
   budget coordinator baru untuk berbagi budget ke sub-agent.
8. Default config/CLI help; bila disetujui pemilik, panel Settings Desktop
   (profil otonomi + angka budget) via `config.save` action baru dan RPC DTO
   (`desktop/src/shared/rpc.ts`).

### Fase 4 — Verifikasi & dokumentasi
9. Test integrasi: provider palsu dengan segment limit kecil (mis. 5),
   3+ segmen otomatis, budget habis di tengah segmen, breaker no-progres,
   rollover konteks menurunkan token tanpa kehilangan state, restart/resume,
   rewind lintas continuation, replay event lama.
10. Update `docs/TERMINAL_CONTRACT.md` dan `docs/architecture.md` untuk event/
    perilaku baru. Verifikasi lokal: `bun x tsc --noEmit` + test terarah;
    gate penuh hanya atas aba-aba pemilik. Test terdampak yang sudah ada:
    `test/step-escalation.test.ts`, `test/audit-fix-turn-stability.test.ts`,
    `test/audit-fix-subagent-adaptive*.test.ts`, `test/presentation-bridge.test.ts`,
    `test/presentation-events.test.ts`, `test/presentation-observability.test.ts`,
    `test/turn-ordinal.test.ts`, `test/audit-fix-live-progress.test.ts`,
    `test/writer-inventory.test.ts`, `desktop/test/daemon-manager.test.ts`,
    `desktop/test/desktop-store.test.ts`.

## 5. Risiko & mitigasi

- **Runaway biaya/waktu (provider gratis/harga tak diketahui)**: multi-cap
  (total step, token, wall-clock, hourly, cost bila diketahui), breaker
  progres, abort watcher mid-segment, stop manual selalu tersedia. Test
  provider tanpa pricing memastikan cap non-biaya tetap menahan.
- **Konteks hilang saat rollover**: kompaksi hanya di batas segmen yang sudah
  di-persist, ringkasan mekanikal sebagai fallback, state penting (goal,
  todo, file, verifikasi) disuntik ulang; jika kompaksi gagal lanjut tanpa
  kompaksi. Test khusus memverifikasi fakta kunci tetap ada.
- **Regresi kontrak event/status**: field/event aditif, decoder lama tetap
  membaca DB lama, test replay semua permukaan (reducer, TUI, Desktop,
  open-work, rewind). UI settings/transcript besar menunggu konfirmasi owner.
- **Rewind/undo rusak karena baris continuation**: `kind` + `continued_from`
  memisahkan prompt user asli; test rewind ke root, ke user turn berikutnya,
  dan peek.
- **Akuntansi ganda/kumulatif**: reset per segmen, total task dihitung dari
  delta/ledger; test jumlah `turns` vs biaya provider.
- **Breaker memutus kerja lambat**: progres dihitung dari bukti nyata, ambang
  default 2 segmen, hanya berlaku untuk segmen yang mentok step (bukan
  jawaban akhir), selalu bisa dilanjut manual.
- **Abort di tengah tool batch**: kernel sudah transaksional +
  `safeTurnBoundary`; checkpoint dan ledger tetap diselesaikan; test abort di
  tengah batch.
- **Empat loop menyimpang**: satu controller bersama; matriks test per entry
  point (daemon non-autonomous, autonomous, TUI, exec, one-shot).
- **Amplifikasi sub-agent**: semua anak memakai sisa task budget induk;
  perlu budget coordinator baru (bukan `subagent-budget.ts` yang hanya cap
  langkah per scope); ceiling sub-agent tidak menaikkan budget induk.
- **Kompatibilitas klien lama**: decoder 0.90.0 menolak tipe event durable
  tak dikenal (`persistence.ts:460-464`); rilis Desktop+daemon harus sinkron,
  dan test decode memastikan baris ditolak aman tanpa crash/replay rusak.
- **Metadata continuation hilang di branch/rewind**: semua query eksplisit
  `turn_ledger` (termasuk `INSERT ... SELECT` copy branch di
  `persistence.ts:4688`) dan `SESSION_REQUIRED_COLUMNS` wajib ikut diperbarui;
  tambah test migrasi DB lama + copy branch.
- **Writer inventory**: menambah output stderr baru di `cli/**` atau
  `src/ui/**` akan menggagalkan `test/writer-inventory.test.ts`; update
  daftar di test yang sama atau pakai event/notice yang sudah ada.
- **Kompatibilitas versi app/daemon lama**: event baru diabaikan aman oleh
  konsumen lama; Desktop mendeteksi event tak dikenal tanpa crash; migrasi
  kolom berjalan idempoten.

## 6. Kriteria selesai

- Satu prompt user dapat melewati >1 segmen otomatis tanpa pesan "send
  follow-up" selama budget masih ada.
- Berhenti dengan alasan jelas dan benar saat budget/wall/hourly/breaker/
  ceiling/error/user abort.
- Usage setiap segmen akurat; total task tampil dan dapat dihitung ulang.
- Konteks setelah rollover turun ke target tanpa kehilangan state verifikasi.
- Prompt internal tidak muncul sebagai prompt user di riwayat/rewind.
- Test terarah + `tsc --noEmit` hijau.

## 7. Pertanyaan terbuka untuk pemilik

1. Default task budget: total step, menit, USD, hourly USD, breaker progres?
2. Apakah panel Settings Desktop boleh ditambah/diubah (wajib konfirmasi
   karena berdampak UI)? Atau cukup config file + flag dulu?
3. `RunStatus` diberi status `CONTINUED`, atau run tetap `FAILED` internal?
4. Setelah crash/restart daemon, task yang terputus di tengah auto-continue
   dilanjut otomatis atau menunggu user?
5. Target rollover konteks: persentase jendela (25–35%) atau cap token tetap?
6. Provider tanpa harga: lewati cap biaya dengan peringatan (usulan) atau
   tetap fail-closed?
7. Bekerja di branch lokal `sync-v0.90.0` atau perlu diselaraskan dulu dengan
   `main` GitHub yang masih di 0.60.2?
