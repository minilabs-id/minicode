# Plan Final (Revisi): Step Limit Auto-Continue Tanpa Turn Gagal (v0.90.0)

Tanggal revisi: 2026-12-19
Basis: working tree `sync-v0.90.0` (tag `v0.90.0`, commit `6ce6ecb`).
Status: **plan final revisi; scope dikembalikan ke keluhan awal pemilik. Implementasi belum dimulai.**
Riwayat/riset: `.audit/2026-12-19-rencana-step-limit-otonomi.md`.

---

## 1. Fokus v1: hanya keluhan awal

Yang dikerjakan di v1 hanya yang langsung menjawab keluhan:

1. **Step limit tidak boleh mematikan turn.** Saat segmen mentok limit langkah
   (default 200, tangga s.d. 6400), host otomatis lanjut. Turn ditutup dengan
   status `continued` dan event `turn.continued`, **bukan** `turn.failed`.
   Transcript/UI menampilkan penanda non-error (mis. "langkah 200 tercapai →
   lanjut segmen 2 (limit 400)"), bukan "Step limit reached. Send a follow-up
   message to continue.".
2. **Prompt internal auto-continue tidak boleh muncul sebagai turn user.**
   Prompt lanjutan tidak di-emit sebagai `user.message`, tidak tampil sebagai
   pesan user, dan tidak masuk daftar turn user/rewind. `turn_ledger` mencatat
   `kind = continuation` dan `continued_from`, sehingga audit trail tetap jelas.
3. **Akuntansi usage di loop auto-continue yang sama.** Baris `turns` dibuat
   delta per segmen (bukan kumulatif seluruh loop) agar pemakaian tiap segmen
   benar dan total task bisa dijumlahkan — perbaikan kecil di loop yang sama,
   bukan fitur budget baru.
4. **Verifikasi keluhan "prompt dikirim tanpa jawaban".** Setelah perubahan
   di atas, keluhan direproduksi ulang. Bila penyebabnya turn gagal beruntun
   akibat step limit, jalur baru ini menutupnya; bila ada penyebab lain
   (provider error, sesi/rewind, dsb.), dicatat sebagai temuan terpisah dan
   tidak dicampur dengan perubahan v1.

Yang **tidak** masuk v1 (dikeluarkan dari scope, lihat bagian 7): task budget
multi-axis dan watcher, breaker no-progress baru, rollover konteks/`compactNow`,
config lokal `autonomy`, penyatuan controller/runner lintas entry point, budget
bersama sub-agent, settings UI Desktop. Semua itu ditunda.

---

## 2. Perilaku yang diinginkan

### 2.1 Alur segmen → lanjut

- Limit langkah dan tangga tetap seperti 0.90.0:
  `[200, 400, 800, 1600, 3200, 6400]`, ceiling 6400.
- Ketika kernel melempar `max_steps_exceeded` dan masih ada langkah tangga
  berikutnya (≤ ceiling):
  - host memutuskan lanjut (perilaku auto-continue yang sudah ada di daemon/TUI
    dipertahankan);
  - turn segmen ditutup dengan `turn.continued` durable (bukan `turn.failed`);
  - `turn_ledger` segmen di-settle berstatus `CONTINUED`;
  - host memulai segmen berikutnya dengan prompt internal
    `STEP_LIMIT_CONTINUE_PROMPT` dan limit berikutnya;
  - UI/transcript menampilkan penanda rollover non-error; tidak ada error text
    "Send a follow-up message".
- Ketika ceiling 6400 tercapai: berhenti sebagai kegagalan yang jujur
  (`max_steps_exceeded` dengan pesan bahwa batas maksimum 6400 langkah tercapai;
  follow-up manual tetap boleh).
- Error selain `max_steps_exceeded` dan abort user: berperilaku seperti 0.90.0
  (`turn.failed`/`INTERRUPTED`), tidak auto-continue.
- Mode `--autonomous` yang sudah ada tidak dirombak; alur epoch/budget/hourly
  yang ada tetap seperti sebelumnya.

### 2.2 Prompt internal dan ledger

- Prompt lanjutan internal tidak memanggil `presentation.noteUserMessage` (tidak
  ada event `user.message` untuk prompt internal).
- Baris `turn_ledger` untuk segmen lanjutan: `status = CONTINUED`,
  `kind = continuation`, `continued_from = ordinal segmen sebelumnya`.
  Baris user biasa default `kind = user`.
- `listUserTurns` default hanya mengembalikan `kind = user` (turn user);
  `listSessionTurns` internal tetap mengembalikan semua baris.
- Rewind menampilkan prompt root user saja; memilih root turn me-rewind sebelum
  root tersebut, termasuk seluruh segmen lanjutan setelahnya.
- Copy branch (`INSERT INTO turn_ledger SELECT ...`) harus ikut menyalin kolom
  baru agar `kind`/`continued_from` tidak hilang.

### 2.3 Usage per segmen

- Pertahankan total sesi/collector untuk kebutuhan UI, `--budget`, dan
  `--max-cost-hour` yang sudah ada — **jangan reset collector secara destruktif**
  bila itu merusak total sesi.
- Hitung delta segmen dari baseline snapshot sebelum segmen dan tulis delta itu
  ke baris `turns` segmen; kumulatif task dihitung host bila diperlukan.
- Hasil: segmen 2 tidak lagi mencatat total segmen 1 + segmen 2.

### 2.4 RunStatus

- `runs` tetap memakai status lama (`COMPLETED|FAILED|INTERRUPTED|...`); tidak
  ada `RunStatus.CONTINUED` di v1. Semantik user diatur event/ledger.

---

## 3. Perubahan teknis minimal

### Phase 1 — Semantik durable `turn.continued`

- `src/session/db/schema.ts`: tambah kolom
  `turn_ledger.kind TEXT NOT NULL DEFAULT 'user'`,
  `turn_ledger.continued_from INTEGER NULL`; update DDL create + `ALTER TABLE`
  idempoten + `SESSION_REQUIRED_COLUMNS` (`:51-83`).
- `src/presentation/events.ts`: `TurnContinuedEvent` (payload cukup
  `stepLimit`, `stepsUsed`, `segmentIndex`, `nextStepLimit`, `continuedFromTurnId?`)
  + union `DomainEvent` + `DURABILITY` durable/replayable.
- `src/presentation/model.ts`: `TurnStatus` tambah `"continued"`.
- `src/presentation/adapter.ts`: tambah `noteTurnContinued(...)` yang
  mem-publish `turn.continued`; sediakan jalur supaya `noteUserMessage` tidak
  dipanggil untuk prompt internal.
- `src/presentation/reducer.ts`: handle `turn.continued` (set status
  `continued`, `tsEnd`, `forceCloseTurn`, ringkasan; `isTurnTerminal` menganggap
  `continued` terminal per-segmen; tidak mengisi `error`).
- `src/ui/contract.ts`, `src/ui/tui/transcript.ts`: event/status `continued`
  ditampilkan sebagai penanda rollover non-error (bukan error).
- `src/session/persistence.ts`: status ledger `CONTINUED`; kolom baru pada
  SELECT/INSERT eksplisit (`:1987,2020,2170`) dan copy branch (`:4688`);
  validator `turn.continued` di `isValidEventShape`; `beginSessionTurn` menerima
  `kind`/`continuedFrom`; `settleSessionTurn` menerima `CONTINUED`.
- `cli/setup.ts`: `runPromptWithVerify` menerima opsi internal
  `{ kind?, continuedFrom?, onStepLimit? }`; saat `max_steps_exceeded` panggil
  host decision. Jika lanjut: skip `turn.failed`, settle ledger `CONTINUED`,
  emit `turn.continued`, kembalikan outcome `continued`; jika berhenti: lempar
  error stop yang akurat. Prompt internal tidak memanggil `noteUserMessage`.
- `src/session/rewind.ts`: `listUserTurns` default filter `kind = 'user'`
  (opsi `includeInternal` untuk test/internal).
- Konsumer event/status yang wajib ikut diperbarui:
  `cli/bootstrap/presentation-bridge.ts`, `cli/commands/acp.ts`,
  `cli/commands/daemon-interactive.ts`, `cli/daemon-tui-session.ts`,
  `desktop/src/bun/daemon-manager.ts`, `desktop/src/mainview/store.ts`,
  `desktop/src/mainview/index.ts` (derivasi status turn), `desktop/src/shared/attention.ts`,
  `desktop/src/shared/errors.ts` (hapus teks "Send a follow-up message" untuk
  segmen yang dilanjutkan).
- UI Desktop: hanya perubahan minimal status `continued`/penanda non-error,
  disetujui pemilik; tidak mengubah layout/geometri/warna/pola interaksi.

### Phase 2 — Auto-continue memakai semantik `continued`

- `cli/commands/daemon.ts`: jalur auto-continue non-autonomous (`:910-942`)
  memutuskan lanjut lewat callback `onStepLimit`; tidak ada `turn.failed` untuk
  segmen yang lanjut; prompt internal membawa metadata continuation; ceiling
  6400 berhenti sebagai gagal yang akurat. Jalur autonomous yang ada tidak
  dirombak.
- `cli/tui.ts`: jalur auto-continue (`:1848-1886`) memakai alur yang sama;
  prompt internal tidak masuk tampilan sebagai pesan user.
- Logika keputusan langkah kecil boleh diekstrak sebagai helper murni (reuse
  `step-escalation.ts`) agar daemon/TUI konsisten; **tidak** membuat
  runner/controller besar lintas entry point di v1.
- Perbaiki akuntansi usage di loop daemon/TUI: baseline snapshot per segmen → delta
  ditulis ke `turns`; jangan merusak total sesi/`--budget`.
- Tidak ada flag baru, tidak ada config baru, tidak ada perubahan limit/ceiling
  default.

### Phase 3 — Test, migrasi, dan verifikasi keluhan

- Test unit/integrasi: simulasi 2–3 segmen melewati step limit:
  - nol `turn.failed` untuk segmen yang lanjut;
  - `turn.continued` durable ter-emit per batas;
  - ledger `CONTINUED` + `kind=continuation` + `continued_from` benar;
  - prompt internal tidak menghasilkan `user.message`/turn user;
  - `listUserTurns`/rewind hanya menampilkan root user; rewind root memotong
    segmen lanjutan;
  - copy branch mempertahankan kolom baru;
  - baris `turns` tiap segmen = delta segmen (bukan kumulatif);
  - ceiling 6400 menghasilkan error yang akurat;
  - decoder lama menolak `turn.continued` dengan aman (tidak crash).
- Test migrasi DB lama (kolom baru ditambahkan idempoten) dan pruning
  `before_messages` + rewind setelah >5 segmen.
- Update fixture exhaustive `test/presentation-bridge.test.ts:18`
  (`Record<DomainEventType, DomainEvent>`), test durability presentasi, test
  desktop store/daemon-manager, test terminal contract, dan
  `test/writer-inventory.test.ts` bila ada output baru di `cli/**`/`src/ui/**`.
- Verifikasi ulang keluhan "prompt tanpa jawaban" di sesi BugFound/repro:
  catat apakah hilang setelah perbaikan ini; bila tidak, dokumentasikan temuan
  terpisah tanpa menambah perubahan spekulatif ke v1.

---

## 4. Kriteria terima v1

1. Dua segmen berturut-turut yang mentok step limit menghasilkan
   `turn.continued` (bukan `turn.failed`), lanjut otomatis, dan transcript/UI
   tidak menampilkan "Send a follow-up message".
2. Ceiling 6400 berhenti dengan pesan akurat; error non-step-limit tetap gagal
   seperti sebelumnya.
3. Prompt internal tidak muncul sebagai `user.message`/turn user; ledger
   mencatat `kind=continuation` + `continued_from`; rewind/`listUserTurns`
   hanya root user dan rewind root memotong seluruh segmen lanjutan.
4. Baris `turns` per segmen = delta segmen; total sesi/`--budget` tidak rusak.
5. Migrasi DB lama aditif, copy branch mempertahankan kolom baru, decoder versi
   lama menolak event baru dengan aman.
6. `bun x tsc --noEmit` + test terarah lulus; gate penuh hanya atas aba-aba
   pemilik.

---

## 5. Risiko & mitigasi (scope revisi)

- **Klien lama menolak event baru** (`persistence.ts:460-464`): rilis Desktop +
  daemon sinkron; test decode aman; catat di rilis.
- **Metadata continuation hilang di branch/rewind**: semua SELECT/INSERT
  eksplisit `turn_ledger` termasuk `:4688` + `SESSION_REQUIRED_COLUMNS`
  diperbarui dan diuji.
- **Snapshot root tergusur pruning**: aturan retensi `before_messages` harus
  memperhitungkan baris continuation; uji rewind setelah >5 segmen.
- **Status baru `continued` di consumer UI/analytics**: audit semua union/switch
  status turn (`presentation`, `ui`, desktop store/index/attention); test
  exhaustive.
- **Reset usage merusak total sesi/`--budget`**: pakai delta snapshot
  non-destruktif, jangan reset collector.
- **Writer inventory/kontrak terminal**: output baru di `cli/**`/`src/ui/**`
  lewat event/notice terdaftar atau update test + `docs/TERMINAL_CONTRACT.md`.
- **UI Desktop**: hanya penanda/status non-error tanpa perubahan layout/geometri;
  di luar itu tetap butuh konfirmasi pemilik (`AGENTS.md`).

---

## 6. Non-goals revisi

- Tidak ada task budget multi-axis/watcher baru; limit langkah + ceiling yang
  ada tetap menjadi pengaman utama (LOOP_GUARD yang ada tetap berlaku).
- Tidak ada rollover konteks/`compactNow`; kompaksi tetap memakai ambang 0.90.0.
- Tidak ada config lokal `autonomy`/flag baru.
- Tidak ada penyatuan runner/controller lintas entry point.
- Tidak ada budget bersama sub-agent (tetap ditunda).
- Tidak ada settings UI Desktop, `RunStatus.CONTINUED`, atau auto-resume
  pasca-crash.

---

## 7. Catatan pekerjaan lanjutan (ditunda)

Ide yang dikeluarkan dari v1 tetap tersimpan sebagai referensi di
`.audit/2026-12-19-rencana-step-limit-otonomi.md`: task budget, watcher biaya/
wall, breaker no-progress segmen, rollover konteks, config autonomy lokal,
controller bersama, dan budget sub-agent. Semua hanya dilanjutkan setelah v1
stabil dan pemilik memintanya.
