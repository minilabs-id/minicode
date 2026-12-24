# Evaluasi Mendalam & Plan Perbaikan — Audit Bug UI & Session

Tanggal: 2026-12-23
Basis: checkout `main` v0.91.2 (`5fcf8bf1`) + working tree yang memuat perbaikan
audit MCP/daemon sebelumnya (belum di-commit). Jangan menimpa diff lokal itu.
Sifat: evaluasi + plan; belum ada perubahan source untuk 3 temuan di bawah.

Cakupan evaluasi:
- `src/session/rewind.ts` (lock operasi rewind)
- `src/session/runtime-header.ts` + pemanggil di `cli/setup.ts`
- `desktop/src/mainview/store.ts` (event terminal tool yatim)

---

## 1. Lock rewind masih TOCTOU — `reclaimRewindLock`

**Status:** terkonfirmasi dari source; belum ada regression test konkurensi.

**Bukti source**
- `src/session/rewind.ts:242-284`: `reclaimRewindLock()` membaca lock, menilai
  stale, lalu `await rm(path)` dan `open(path, "wx", 0o600)`.
- `src/session/rewind.ts:287-353`: `withOperation()` memanggil
  `reclaimRewindLock()` saat `open("wx")` gagal `EEXIST`.
- Pemanggil: `recoverRewindWorkspace` (`:610`), `rewindToTurn` (`:688`), dan
  operasi undo/redo rewind (`:868`).

**Akar masalah**
Read→unlink→create tidak atomik dan tidak diserialisasi. Skenario:
1. Lock `L` ditinggalkan proses mati (stale). Proses A dan B sama-sama
   membaca `L` dan menyimpulkan stale.
2. A `rm(L)`, lalu `open("wx")` membuat lock baru `L_A`.
3. B (masih memakai keputusan stale lamanya) `rm(L)` — menghapus `L_A` — lalu
   `open("wx")` membuat `L_B`.
4. A dan B sama-sama memegang handle valid dan menjalankan rewind bersamaan.

Token guard di `finally` dan heartbeat hanya mencegah pemilik lama menghapus /
menimpa lock penerus; keduanya tidak mencegah dua operasi rewind berjalan
paralel sejak awal. Dampak: dua branch/restore workspace bersamaan, saling
menimpa `pending.json`/`active-session.json`, atau hasil rewind campuran.

**Mengapa test yang ada tidak menangkap**
`test/audit-fix-kernel-rewind-lock.test.ts` menguji staleness format lama/baru
dan lock segar yang memblokir, semuanya sekuensial — tidak ada dua reclaimer
paralel atau marker reclaim yang sedang dipegang.

**Severity:** Medium (kemungkinan rendah: butuh lock stale + dua penantang
rewind; dampak tinggi: mutasi file/state rewind ganda).

**Keputusan:** perbaiki dengan pola reclaim guard yang sama seperti perbaikan
lock daemon start (`src/daemon/discovery.ts`) — tanpa refactor lintas modul.

### Langkah perbaikan
1. Tambah guard file `operation.lock.reclaim` (mode 0600, `wx`) di
   `withOperation`/`reclaimRewindLock`:
   - Isi: `{ pid, bootId, createdAt, token }` (format sama dengan lock utama).
   - Hanya pemegang guard yang boleh menilai ulang stale → menghapus lock lama
     → membuat lock baru.
   - Jika guard sudah ada:
     - segar (boot sama, umur < `REWIND_LOCK_MAX_AGE_MS`, PID hidup) → lempar
       `another rewind operation is active`;
     - basi (boot beda / terlalu tua / PID mati / isi rusak melewati grace) →
       hapus guard basi sekali lalu coba lagi (batasi retry, jangan loop).
2. Di dalam guard:
   - baca ulang lock utama; bila ternyata sudah segar/hilang, lepas guard dan
     tangani (fresh → error aktif; hilang → langsung `open("wx")`);
   - `rm(lock)` (toleransi `ENOENT`) lalu `open(lock, "wx", 0o600)`;
   - tulis isi lock utama selagi guard masih dipegang, baru lepas guard di
     `finally`.
3. Pertahankan heartbeat + token-check cleanup yang sudah ada; jangan ubah
   format lock utama atau `REWIND_LOCK_MAX_AGE_MS`.
4. Pastikan guard tidak tertinggal saat sukses/gagal; guard basi bisa
   direklamasi pada percobaan berikutnya.

### Rencana test
Di `test/audit-fix-kernel-rewind-lock.test.ts` (tambah, jangan ganti yang ada):
- Stale lock utama + guard reclaim segar (PID hidup) → `rewindToTurn` menolak
  `/another rewind operation is active/`, lock utama & guard tidak dihapus.
- Stale lock utama + guard reclaim basi (dead PID / boot lama) → rewind sukses,
  guard dibersihkan.
- Dua `rewindToTurn` paralel (`Promise.allSettled`) di atas lock stale yang
  ditanam → tepat satu sukses, satu ditolak; tidak ada guard/lock tersisa.
- Verifikasi normal: lock segar tetap memblokir (test lama) dan sukses rewind
  tidak meninggalkan file guard.

**Verifikasi:** `bun test test/audit-fix-kernel-rewind-lock.test.ts test/session-rewind.test.ts`,
`bun x tsc --noEmit`, `bun run lint`.

---

## 2. `budgetRemainingUsd` runtime header = `1 - cost`

**Status:** terkonfirmasi; perilaku salah terukur langsung (cost 2.5 → 0).

**Bukti source**
- `src/session/runtime-header.ts:163-212`:
  `budgetRemainingUsd: typeof maxTurns === "number" || typeof c !== "number" ? undefined : Math.max(0, 1 - c)`.
- Pemanggil produksi satu-satunya: `cli/setup.ts:1717-1723` pada blok resume,
  dengan `maxTurns = null`; `budget` tersedia di scope `createCliSession`
  (destructuring `CliSessionOptions`).
- Header masuk system prompt sesi resume lewat `runtimeStateHeader` →
  `composeSessionSystemExtra` (`cli/setup.ts:2507-2512`).

**Evaluasi dampak**
- Saat resume tanpa `--budget`: header mengklaim sisa budget `$1 - cost`
  (mis. `$0.980000`), padahal tidak ada budget.
- Saat `--budget 5` dan cost ≥ $1: header mengklaim `$0.000000` (salah).
- Model menerima metadata "authoritative operational state" yang keliru; bisa
  memengaruhi keputusan berhenti/melanjutkan. Tidak mengubah file/DB.
- Test lama (`test/p15-phase4-context-fence-and-e2e.test.ts`) tidak memeriksa
  field ini pada `collectOperationalState`; test render manual memakai nilai
  eksplisit `null`/`0.5` sehingga bug lolos.

**Severity:** Low (hanya header sesi resume; dampak kualitas keputusan model).

**Keputusan:** perbaiki perhitungan dan API-nya; jangan mengarang nilai bila
budget atau cost tidak diketahui.

### Langkah perbaikan
1. Ubah `collectOperationalState` menerima budget USD aktual (mis. parameter
   opsional `budgetUsd?: number | null` setelah `aceDecision`, atau options
   object kecil) — hapus ketergantungan pada `maxTurns` untuk field ini.
2. Hitung:
   - hanya bila `budgetUsd` angka finite ≥ 0 **dan** `cost` angka finite:
     `Math.max(0, budgetUsd - cost)`;
   - selain itu `undefined` (header mencetak `?`).
3. Di `cli/setup.ts:1717` teruskan budget efektif dari `createCliSession`
   (destructured `budget`), mis. `budget ?? null`/`undefined`.
4. Perbarui/ tambah test:
   - `test/p15-phase4-context-fence-and-e2e.test.ts`:
     - tanpa budget → `budgetRemainingUsd` undefined (walau cost 0.1);
     - budget 5 + cost 0.1 → 4.9;
     - cost > budget → 0 (clamp);
     - cost undefined → undefined;
     - header merender `budget_remaining_usd: $4.900000` bila ada budget, tetap
       `?` bila tidak.
   - Pastikan test lama `budgetRemainingUsd: 0.5/0.75/null` di render header
     tetap lulus (tidak diubah).

**Verifikasi:** `bun test test/p15-phase4-context-fence-and-e2e.test.ts`,
`bun x tsc --noEmit`, `bun run lint`.

---

## 3. Desktop store mengabaikan event terminal tool yatim

**Status:** terkonfirmasi; scope diperluas hasil pendalaman.

**Bukti source**
- `desktop/src/mainview/store.ts:1612-1675`: `tool.completed`, `tool.failed`,
  `tool.denied`, `tool.cancelled` semuanya hanya mengubah `item` hasil
  `findActivity(turn, toolCallId)`. Bila `tool.started` tidak pernah ada,
  `item` undefined dan event dibuang (turn dibuat via `ensureTurn` saja).
- Kontras dengan reducer presentasi yang sudah memperbaiki kelas bug yang sama
  (`src/presentation/reducer.ts:252-288,602-642`; test
  `test/presentation-reducer.test.ts:990-1035`): event terminal yatim membentuk
  activity dengan status sebenarnya dan ikut dihitung di ringkasan turn.
- `appendToolToTurn` (`desktop/src/mainview/store.ts:596-626`) already
  mengembalikan lebih awal bila `toolCallId` sudah ada; jadi membuat
  placeholder sebelum update status aman dan konsisten dengan indeks
  `activities`/segmen.
- Event terminal tidak membawa `identity`; reducer memakai fallback nama =
  `toolCallId` (`identity: { origin: "builtin", name: toolCallId, qualified: toolCallId }`).

**Evaluasi dampak**
- Di Desktop (live/replay/hydrate), tool yang ditolak sebelum eksekusi atau
  gagal tanpa `tool.started` hilang dari transcript dan tidak masuk recap
  (`summarizeToolGroup` tidak menghitung `failedCount`/`deniedCount`).
- Tidak sama dengan TUI/proyeksi reducer untuk sesi yang sama → fitur audit
  history Desktop tidak konsisten; tidak ada crash/data loss.
- Scope diperluas: `tool.completed` yatim juga perlu ditangani, bukan hanya
  failed/denied/cancelled.

**Severity:** Medium (paritas UI/replay; memengaruhi kejelasan kegagalan).

**Keputusan:** samakan perilaku dengan reducer: buat placeholder bila belum ada,
lalu terapkan status/field terminal; cegah duplikat terminal.

### Langkah perbaikan
1. Tambah helper lokal di `desktop/src/mainview/store.ts` (mis.
   `ensureToolActivity(turn, ev, ts, state)`):
   - jika `findActivity` ada → kembalikan item + tandai created=false;
   - bila tidak ada → `appendToolToTurn(turn, placeholder)` dengan:
     - `toolCallId`, `name`/`qualified` dari `ev.identity`/`ev.toolName` bila
       ada, fallback `toolCallId` (paritas reducer),
     - `target`/`intent` dari `ev.argsSummary` bila ada,
     - `status: "running"` sementara (akan segera ditimpa terminal pada helper
       pemanggil; atau langsung status final), `tsStart: ts`,
     - `parentToolCallId` dari `ev.parentLink` bila ada, `receiptPaths: []`,
       `childCount: 0`;
   - panggil `syncTurnDerived`/revisi seperlunya (appendToolToTurn sudah
     mengurus indeks + revisi).
2. Refaktor 4 case terminal (`tool.completed/failed/denied/cancelled`) untuk
   memakai helper itu lalu menerapkan field seperti logika sekarang:
   - completed: status completed, durationMs, outcome/outcomeCode, summary,
     receiptPaths;
   - failed: status failed, durationMs, outcome fallback failure, outcomeCode,
     errorMessage = `formatCompactErrorDetail(ev.message, state.lang)`;
   - denied: status denied, denyReason, errorMessage dari `ev.message`;
   - cancelled: status cancelled, outcome cancelled.
3. Guard duplikat ala reducer: bila activity sudah ada dan sudah terminal
   (bukan placeholder yang baru dibuat), abaikan event terminal kedua untuk
   `toolCallId` yang sama (opsional tapi disarankan untuk paritas; pastikan test
   replay normal tetap lolos).
4. Pertimbangkan (kecil): jika `tool.started` datang terlambat setelah
   placeholder terminal, jangan buat duplikat; opsional perkaya
   `name`/`qualified`/`target`/`intent` dan `tsStart` pada item yang ada.
5. Jangan ubah format event/wire/daemon; murni perbaikan store renderer.

### Rencana test
Di `desktop/test/desktop-store.test.ts` (atau file baru
`desktop/test/orphan-tool-terminal.test.ts`):
- Feed turn.started + `tool.denied` yatim (tanpa tool.started) → satu activity
  berstatus `denied`, `denyReason` terisi, muncul di segmen tools, recap
  `summarizeToolGroup` menghitung `deniedCount: 1`.
- `tool.failed` yatim → status failed + errorMessage terformat.
- `tool.cancelled` yatim → status cancelled + outcome cancelled.
- `tool.completed` yatim → status completed + summary/receipt tersimpan.
- Dua terminal berurutan untuk id sama → yang kedua tidak menimpa/menggandakan.
- Event normal `tool.started` → terminal tetap berperilaku seperti sekarang
  (regression test lama).

**Verifikasi:** `bun test desktop/test/desktop-store.test.ts` (atau file test
baru + test lama terkait), `cd desktop && bun run typecheck`, `bun run lint`,
`bun x tsc --noEmit`.

---

## Urutan eksekusi & batasan

1. **Temuan 2** (paling kecil & terisolasi; API + test) — quick win.
2. **Temuan 3** (helper store Desktop + test; medium).
3. **Temuan 1** (lock rewind + test konkurensi; risiko paling tinggi).

Batasan:
- Jangan `git reset`/menimpa diff lokal yang sudah ada; edit per file target.
- Jangan menurunkan ambang coverage atau menaikkan budget paket.
- Verifikasi lokal cukup `tsc` + lint + test terarah; jangan jalankan gate
  penuh/`gate:fast` tanpa aba-aba pemilik.
- Tidak perlu mengubah kontrak wire/terminal; tidak ada perubahan schema DB.
