# Rencana Penyempurnaan: `/undo`, `/redo`, Rewind, Checkpoint/Shadow-Git, & Sesi

Tanggal: 2026-12-03  
Rujukan audit: [2026-12-03-audit-undo-redo-session.md](2026-12-03-audit-undo-redo-session.md)  
Status: **Gelombang S1, S2, dan S3 telah dieksekusi & terverifikasi lokal** (`tsc --noEmit`, `bun run lint` 902 berkas, dan 528 uji lulus / 3 skip ConPTY Windows / 0 fail di 34 berkas uji terkait); `bun run gate:fast` menunggu aba-aba pemilik.

---

## 0. Pagar Test & Invarian Wajib Dijaga

Perubahan pada area ini bersentuhan langsung dengan kontrak dan guard test berikut (wajib tetap hijau pada setiap gelombang):
- `test/long-running-autonomy.test.ts:636-680` (`acquireSessionWriter` default tetap fail-closed pada PID mati tanpa `--takeover`) & `:682-717` (`listSessionTurns` mengembalikan `beforeMessages: []` setelah pruning >5 turn).
- `test/phase6y-lease-core.test.ts:674-712, 758-776` (`owner_pid` tidak pernah dipakai di SQL `WHERE` `src/task/store.ts`; kontrak 6AD S7 crash pasca-startup).
- `test/phase4a2-taskstore-transaction.test.ts:250-311` (nested transaksi SQLite = SAVEPOINT, `.immediate()` hanya di depth 0; `TaskStore.close` menolak saat transaksi aktif).
- `test/p2-architecture-guards.test.ts:629-688` & `test/sub-agent-forensic.test.ts:703-778` (DB lokal sub-agent tidak terbelah dengan parent saat `.minicode/` belum ada).
- `test/cli-subcommands.test.ts:211-249` (`resolveDbPath` fallback ke DB global bila tanpa `.minicode/`).
- `test/pty.test.ts:241-250` (`listSessions(cwd)` tetap mengembalikan cabang `rewind_*` 0 pesan).
- `test/p1-hygiene.test.ts:31-81` & `test/audit-remediation-waves.test.ts:449-471` (presisi output default `buildResumeSpawnArgs`).
- `test/tui-signal.test.ts` & `test/tui-app.test.ts:1625` (listener sinyal & pasangan `releaseTerminal`/`reacquireTerminal`).
- `test/session-rewind.test.ts:337-355` (`branchSession` mempertahankan semantik ketat `event_seq < beforeEventSeq`).
- `test/checkpoint.test.ts:94-102, 154-160` & `test/session-audit.test.ts:252-267` (`LIMITS.CHECKPOINT_MAX_COUNT = 20` di `manifest.json`; `.minicode/` selalu dilewati).
- `test/shadow-git-batch.test.ts:40-89` (urutan call `diff` -> `ls-tree` & chunking batch `200`).
- `test/audit-fix-kernel-rewind-lock.test.ts:61-113` (format & stale lock `operation.lock`).

---

## 1. Peta Gelombang Eksekusi

```
Gelombang S1 (Fondasi Sesi, DB WAL, Scope, & Switch Aman) ── P0: hilangkan gagal pindah/resume sesi
   │
   ▼
Gelombang S2 (Keutuhan Data Rewind, Recovery, & FilePlan)  ── P0: pulihkan histori >5 turn, stop workspace brick
   │
   ▼
Gelombang S3 (Shadow-Git Monorepo/Windows & Non-Git Sync) ── P1: hilangkan false-conflict non-Git & error Git/Windows
```

---

## 2. Gelombang S1 — Fondasi Sesi, DB Scope, & Perpindahan Sesi Aman (P0)

**Target utama:** menghentikan kegagalan pindah/masuk sesi akibat `SQLITE_BUSY`, flip DB global↔lokal, daftar `/sessions` tercemar, lease lock 2,5 jam pasca-sinyal/mati mendadak, dan bocor sinyal/env proses induk.

### S1.1 Transaksi `IMMEDIATE`, `withBusyRetrySync`, & Penutupan `TaskStore`
- **`src/session/db/schema.ts`:**
  - Tambah helper `withSessionTxn<T>(db, fn, immediate = true)` dengan pelacakan `txDepth` per `Database` (pola identik `TaskStore.withTransaction` agar nested transaction tetap aman memakai SAVEPOINT dan `depth === 0` memakai `db.transaction(fn).immediate()`).
  - Perbaiki `openSessionHandle` agar memeriksa return `null` dari `withBusyRetrySync` dan membungkus `db.exec` migrasi di dalam retry.
- **`src/session/persistence.ts` & `src/session/db/runs.ts`:**
  - Migrasikan seluruh 23 pemanggil `db.transaction(...)()` ke `withSessionTxn(..., true)`.
  - Bungkus fungsi transaksi sinkron yang belum ber-retry (`takeoverSessionEpoch`, `ensureDefaultThread`, `tombstoneDeadRuns`, `createRun`, `transitionRun`, `beginSessionTurn`, `settleSessionTurn`, `saveSessionWorkMode`, `createThread`, `archiveThread`, `backfillHistoryEventIds`, `appendHistoryEvent`, `shrinkThreadHistory`) dengan `withBusyRetrySync`, dan tangani/lempar error eksplisit jika retry habis (jangan menelan `null`).
- **`cli/setup.ts:4557` (`close()`):**
  - Tambahkan penutupan best-effort `TaskStore.close(cwd)` setelah `releaseDbScope()` (ditangkap aman jika dipanggil dalam kondisi non-normal/tengah transaksi), sehingga proses induk yang menunggu `waitChildExit(child)` di Windows tidak lagi menahan handle `tasks.db` (`-wal`/`-shm`).

### S1.2 Pinning Scope DB Awal di `cli/setup.ts` & `src/session/db/schema.ts`
- **Akar masalah:** `resolveSessionIdentity` dan `beginSessionDbScope` membaca `~/.minicode/sessions.db` saat `<cwd>/.minicode` belum ada, lalu `new TaskStore(cwd)` membuat `<cwd>/.minicode/` dan membelokkan pembacaan `loadSessionMeta` / `loadThreadHistoryWithSeq` / `endSessionDbScope` ke DB lokal baru yang kosong.
- **Rancangan:**
  - Tambah mekanisme pin path eksplisit per `cwd` di `beginSessionDbScope(cwd, pinnedDbPath?)` (`src/session/db/schema.ts`) agar `dbPath(cwd)` mengembalikan path yang dipin selama scope aktif.
  - Di `cli/setup.ts`:
    - Bila `!identity.hasStoredSession && !resumeId` (sesi **baru**), siapkan direktori `.minicode` lokal (`resolveLocalDbPath`) *sebelum* `beginSessionDbScope` agar sesi baru, `TaskStore`, dan sub-agent memakai satu DB lokal `<cwd>/.minicode/sessions.db` (menjaga `test/p2-architecture-guards.test.ts:629-688` & `test/sub-agent-forensic.test.ts:703-778`).
    - Bila sesi **resume** (`identity.hasStoredSession`) berasal dari DB global (`~/.minicode/sessions.db`), pin scope `cwd` ke DB global tersebut agar `resolveWorkModeForIdentity`, `loadSessionMeta`, `loadThreadHistoryWithSeq`, dan `endSessionDbScope` tetap membaca satu DB yang sama.

### S1.3 Siklus Hidup Switch TUI, `listSessions`, & `resumeById`
- **`src/ui/tui/app.ts`:** `releaseTerminal()` melepas sementara `onSignalInt`, `onSignalTerm`, `onSignalHup` (dan `reacquireTerminal()` memasang ulang bila `!quitRequested && !cleanupDone`), sehingga proses induk yang menunggu `waitChildExit` tidak lagi mencegat sinyal milik child. (Tetap lulus `test/tui-signal.test.ts` & `test/tui-app.test.ts:1625`.)
- **`cli/tui.ts`:**
  - Tambahkan `"sessions"` dan `"resume"` ke `BUSY_REJECTED_COMMANDS` (`cli/tui.ts:135`) agar tidak ikut mengantre saat turn sibuk.
  - Di `popupBuiltin` + `onBeforeSpawn`: bila `resumeById` memicu `onBeforeSpawn()` (menutup sesi) lalu `spawn` gagal atau `waitChildExit` mengembalikan error non-0 akibat startup gagal sebelum child mengambil terminal, jangan membangkitkan ulang `app.resume()` pada sesi yang sudah `writerClosed = true` — keluar bersih dengan pesan diagnostik.
- **`src/session/persistence.ts` & `src/session/identity.ts`:**
  - `listSessions(cwd, opts?)`: secara default saring `parent_session_id IS NULL` (membuang child `sub_*`), dan tambah opsi `excludeEmpty?: boolean` untuk picker `/sessions` & `minicode sessions list` (sembunyikan sesi 0-turn yang batal di turn-0, sambil tetap menyertakan cabang `rewind_*` / menjaga kompatibilitas `test/pty.test.ts:241-250` dan `/sessions branches`).
  - `resolveSessionDisplayTarget`: dukung resolusi stempel waktu manusiawi `minicode<DDMMYYYYHHMMSS>` bila cocok unik dengan `created_at` pada `listSessions(cwd)`.
- **`cli/commands.ts` (`resumeById` & `buildResumeSpawnArgs`):**
  - Gunakan `sess.cwd` bila ada dan `existsSync(sess.cwd)` valid (aman dari kontrol ANSI); jangan timpa `work_mode` milik sesi tujuan dengan `ctx.workMode` ketika switch lewat `/sessions`/`/resume`.
  - Bersihkan `MINICODE_REWIND_DRAFT` dan `MINICODE_REWIND_NOTICE` dari `env` child bila tidak dikirim secara eksplisit di `opts?.env`.
  - Tambah field opsional baru di `opts` `buildResumeSpawnArgs` (`allowAll`, `provider`, `takeover`, `maxSteps`, dll.) hanya saat di-set eksplisit agar `test/p1-hygiene.test.ts` dan `test/audit-remediation-waves.test.ts` tetap identik byte-for-byte.

### S1.4 Kebijakan Dead-PID Takeover & Signal Teardown *(Butuh Konfirmasi Pemilik)*
- **`S1-Takeover`:** `acquireSessionWriter` tetap fail-closed secara default (menjaga `test/long-running-autonomy.test.ts:661`), sedangkan jalur eksplisit user `/sessions` & `/resume` (`resumeById`):
  - **Opsi A (Rekomendasi):** Sebelum `spawn`, jika `describeSessionHolder(canonical, targetCwd)` melaporkan lease masih aktif milik PID yang **terbukti mati** (`pid !== null && !isProcessAlive(pid)`), teruskan `--takeover` otomatis ke child (di `/undo`/`/redo` tetap tidak perlu tunggu 2,5 jam bila sebelumnya pernah mati mendadak).
  - **Opsi B:** Minta konfirmasi interaktif `[Y/n]` dulu di terminal sebelum meneruskan `--takeover`.
- **`S1-SignalLease`:** Pada penutupan sinyal `SIGTERM`/`SIGHUP` (`TuiApp.restoreAndExit` -> `onTeardown`), saat ini `finalizeActiveRunSync` hanya menutup status `runs`/`turn_ledger` tanpa melepas lease (membiarkan sesi terkunci 2,5 jam). Opsi: tambah helper pelepasan lease sinkron terbaik saat graceful signal exit (`SIGTERM`/`SIGHUP`), sambil tetap membiarkan hard-crash (`SIGKILL` / `process.exit(9)`) memegang lease (menjaga kontrak test 6AD S7).

---

## 3. Gelombang S2 — Keutuhan Rewind `/undo` + `/redo`, Recovery, & `filePlan` (P0)

**Target utama:** menghentikan kehilangan pesan pasca-5 turn, mencegah workspace ter-brick oleh `pending.json` / `active-session.json` / `operation.lock`, dan mencegah turn crash tanpa mutasi memblokir semua `/undo` sebelumnya.

### S2.1 Perbaikan `before_messages` (> 5 Turn) & `beforeEventSeq`
- **`src/session/persistence.ts` & `src/session/rewind.ts`:**
  - Pertahankan `listSessionTurns().beforeMessages` mengembalikan `[]` untuk kompatibilitas `test/long-running-autonomy.test.ts:712-713`, tetapi tambah flag `beforeMessagesPruned?: boolean` pada `SessionTurnRecord` (terdeteksi saat `before_messages` dipangkas oleh `settleSessionTurn`, misalnya lewat sentinel atau kondisi `row.before_seq > 0 && parsed.length === 0`).
  - Di `rewindToTurn` (`rewind.ts:524-526`): jika `target.beforeMessagesPruned` (atau `target.beforeSeq > 0 && target.beforeMessages?.length === 0`), **jangan** kirim `beforeMessages` (`undefined`) ke `branchSession` agar `branchSession` selalu memakai query SQL lengkap `SELECT ... FROM messages WHERE session_id = ? AND seq < ?` tanpa kehilangan histori dan tanpa pemotongan 32 KB `scrubStoredValue`.
- **`cli/setup.ts:3463`:**
  - Ubah `beforeEventSeq: presentationHead(sessionId, cwd)` menjadi `beforeEventSeq: presentationHead(sessionId, cwd) + 1`, dan pertahankan `WHERE event_seq < ?` di `branchSession` (menjaga `test/session-rewind.test.ts:337-355` sekaligus menjaga event terakhir turn sebelumnya seperti `turn.completed`).

### S2.2 Anti-Brick `pending.json`, `operation.lock`, & `active-session.json`
- **`src/session/rewind.ts`:**
  - **`pending.json` & `rollbackPending`:** Dalam `restoreRewindTarget` dan `rewindToTurn`, cek konflik/kelayakan snapshot *sebelum* menulis `pending.json`, atau jika `applyTransition` gagal di fase prasyarat sebelum menyentuh file apa pun, hapus `pending.json` dengan aman. Di `recoverRewindWorkspace`, jika parse `pending.json` rusak atau `rollbackPending` menemukan konflik eksternal (`differsFrom && differsTo`), pindahkan ke `pending.conflict.<ts>.json` dan laporkan peringatan `[warn]` agar **startup tidak ter-brick permanen**.
  - **`operation.lock` (`reclaimRewindLock`):** Bila `!lock` (file kosong 0 byte/JSON terpotong akibat crash saat `open("wx")`), reklamasi bila umur `now - stat.mtimeMs > REWIND_LOCK_EMPTY_GRACE_MS` (mis. `5_000` ms) alih-alih melempar `"invalid rewind lock"` selamanya.
  - **`active-session.json`:**
    - Bila `active.target` tidak lagi ada di DB (`!loadSession`), atau `active.target` sudah mengalami kerja baru sehingga `/redo` menjadi stale, hapus `active-session.json` dan kembalikan `undefined` (jangan gagal `"active rewind branch is missing"`).
    - Saat user eksplisit masuk kembali ke `sourceSessionId` lewat `/sessions` atau `/resume` (bukan lewat resume otomatis pasca-`/undo`), lewati/bersihkan pengalihan `active-session.json` agar sesi sumber tetap bisa dibuka.
    - Saat multi-undo (`S1 -> B1 -> B2`), bersihkan pengalihan berantai dengan rapi.
  - **Casing `cwd` Windows:** Pada `process.platform === "win32"`, bandingkan `resolve(source.cwd).toLowerCase() === resolve(cwd).toLowerCase()` di `rewindToTurn`.

### S2.3 Selektivitas `filePlan` & Konteks Picker / Draft *(Butuh Konfirmasi Pemilik)*
- **`src/session/rewind.ts` (`filePlan`):**
  - Cek `turn.status === "RUNNING"` disertai verifikasi `getActiveRun` (konsisten dengan `turnIsRunning`) supaya entri `RUNNING` yatim sebelum tombstone tidak memblokir.
  - Untuk turn dengan `checkpointId === null` (mis. `INTERRUPTED` saat crash/batal sebelum mutasi), periksa **apakah turn itu sendiri** melakukan mutasi (cek event `file.changed` di rentang `beforeEventSeq` turn tersebut, pesan di rentang `beforeSeq`, serta jurnal/pending tool turn tersebut) sebelum menolak `/undo` untuk turn sebelumnya.
- **`cli/commands.ts` (`handleUndoCommand` picker & notice):**
  - Pencocokan pilihan picker `/undo` berdasarkan `turn.ordinal` (bukan asumsi `turns[Number(picked) - 1]` kontinu).
  - **`S2-DraftRedo` (UX kecil):** Pada pesan notice pasca-`/undo` (`MINICODE_REWIND_NOTICE`), ingatkan singkat bahwa prompt diletakkan di composer dan mengedit/mengirim prompt baru akan membatalkan `/redo` (tanpa mengubah layout composer/TUI).
  - **`S2-Retention` (Keputusan Pemilik):** Menjaga batas `LIMITS.CHECKPOINT_MAX_COUNT = 20` (sesuai kontrak `checkpoint.test.ts` & `session-audit.test.ts`), atau menaikkan batas retensi khusus mode `shadow-git` (mis. `50`, dengan pembaruan 2 test retensi tersebut)? *(Rekomendasi: pertahankan `20` dulu di S2, atau pisahkan jika Anda sering `/undo` > 20 turn bermutasi sekaligus.)*

---

## 4. Gelombang S3 — Keandalan Checkpoint Non-Git & Shadow-Git (P1)

**Target utama:** menyamakan snapshot non-Git pre vs post agar tidak muncul false conflict, dan menambal seluruh cacat `shadow-git` di subdirektori monorepo maupun Windows.

### S3.1 Perbaikan `shadow-git.ts` & Pinning Ref Cabang
- **Subdirektori Monorepo (`--relative`):** Tambah `--relative` pada `diffTrees` (`src/session/shadow-git.ts:292`) agar path hasil diff selalu relatif terhadap `cwd` dan cocok saat diteruskan ke `ls-tree`, `checkout-index`, serta `rm(resolve(root, p))` (menjaga pola mock `test/shadow-git-batch.test.ts`).
- **Eksklusi `.minicode/`:** Di `snapshotTree` dan `ephemeralTree`, kecualikan `.minicode` (`":(exclude).minicode"` / `":(exclude,glob)**/.minicode"`) dari `git add -A` agar file WAL SQLite/journal `.tmp` tidak pernah memicu `EPERM` Windows maupun false error `"unsafe restore path"`.
- **Integritas `update-ref` & Pinning Branch:**
  - Cek exit code `git update-ref` di `snapshotTree`; retry singkat jika kontensi `.lock` dan gagal eksplisit jika tetap gagal.
  - Saat `rewindToTurn` menyalin checkpoint ke cabang baru (`branchId`), pin ref `refs/minicode/<branchId>/...` agar `deleteSession(source)` atau eviksi checkpoint ke-21 di `source` tidak menghapus objek tree milik cabang.
- **Ketahanan Windows & Output Besar:**
  - Pakai `StringDecoder("utf8")` di `runGit` agar nama file UTF-8 multi-byte tidak pecah antar chunk.
  - Tandai flag `stdoutTruncated` jika output melebihi `4_000_000` byte dan gagalkan eksplisit (bukan memotong diam-diam dengan `code: 0`).
  - Pecah batch path `restoreTree` berdasar `LIMITS.SHADOW_GIT_PATH_BATCH` (`200`) **DAN** batas total panjang argumen (`~18_000` karakter) agar aman dari batas `32.767` char `CreateProcess` Windows sambil menjaga hasil batch test `[200, 200, 50]` untuk path pendek.
  - Tambah retry backoff singkat (`EBUSY`/`EPERM`) pada `rm`, fallback per-file saat batch `checkout-index` terganjal 1 file terkunci di Windows, cek worktree commondir untuk cache `gitConfigStamp`, dan tangkap error `discoverFilterDriversSync` di `beginTurnSnapshot` (`{ mode: "unavailable" }`) supaya turn tidak langsung abort.

### S3.2 Simetri Snapshot Non-Git & Manifest Resilience (`checkpoint.ts`)
- **Pre vs Post Snapshot:**
  - Samakan filter path `walkFiles` dan `snapshotCompleteWorkspace`: lewati `.git`, `node_modules`, `isOwnedState`, `isSensitive`, sertakan **dotfile biasa** secara konsisten di kedua sisi (mempertahankan `.minicode` tetap dilewati untuk `test/checkpoint.test.ts:94-102`).
  - Pakai dekode UTF-8 konsisten ber-`ignoreBOM: true` agar UTF-8 BOM tidak berubah antara `pre` dan `post`, gunakan batas yang seragam di `finalizeTurnCheckpoint` (bukan `200` vs `5000`), dan tangani file biner non-UTF-8 secara deterministik tanpa menggagalkan satu workspace hanya karena 1 gambar/biner.
  - Perbaiki `snapshotWorkspace` agar memakai `git status --porcelain -z` (hindari bug quoted/rename parsing).
  - Pada fallback `postEditSnapshots` (`cli/setup.ts`), hanya set `content: null` bila `ENOENT` (bukan error `EBUSY`/`EACCES`), dan cakup tool mutasi berkas lain bila tersedia.
- **Manifest & Pointer:**
  - `loadCheckpointManifest`: bedakan `ENOENT` (manifest baru) vs error baca transient (`EBUSY`/`EACCES`) agar error baca sementara tidak menimpa/menghapus `manifest.json` lama.
  - `reconcileUndoRedoPointer`: cocokkan ID checkpoint target selain sekadar nomor `turn` agar marker undo lama tidak membajak checkpoint baru bernomor turn sama.

---

## 5. Matriks Risiko & Mitigasi

| Komponen | Risiko Regresi | Dampak | Mitigasi |
|---|---|---:|---|
| **`S1.1` WAL `IMMEDIATE`** | Nested transaksi melempar `within a transaction` | Tinggi | Wajib pakai `txDepth` per handle di `withSessionTxn`; uji `session-epoch` + `persistence-rewrite` + `concurrency-cross-process` |
| **`S1.2` Pin DB Scope** | Child `delegate_task` terpisah DB dari parent | Tinggi | Sesi baru inisialisasi `.minicode` sebelum scope DB; uji `p2-architecture-guards` + `sub-agent-forensic` + `cli-subcommands` |
| **`S1.3` `listSessions` & `buildResumeSpawnArgs`** | Memecah `test/pty.test.ts` (cabang 0-pesan) atau `test/p1-hygiene.test.ts` | Tinggi | `listSessions(cwd)` default hanya filter `sub_*`; filter kosong opt-in; field baru `buildResumeSpawnArgs` opsional |
| **`S1.4` Takeover & Signal** | Mengubah kontrak fail-closed `test/long-running-autonomy.test.ts` atau 6AD S7 | Tinggi | Default `acquireSessionWriter` tak diubah; `--takeover` dipicu khusus di `resumeById` saat PID mati & disetujui pemilik |
| **`S2.1` `beforeMessages` & `beforeEventSeq`** | Memecah `test/long-running-autonomy.test.ts` atau `test/session-rewind.test.ts` | Tinggi | Pertahankan `beforeMessages: []` pada `listSessionTurns`, pakai flag terpisah; ubah producer `+1` tanpa mengubah SQL `<` |
| **`S2.2` `pending.json` & `active.json`** | Recovery gagal mengembalikan kerja saat memang ada edit manual | Sedang | Karantina `pending.json` ke `.conflict.<ts>.json` + warning eksplisit alih-alih menghapus diam-diam |
| **`S3.1` `shadow-git` `--relative` & eksklusi** | Ketidaksesuaian mock di `test/shadow-git-batch.test.ts` | Sedang | Uji langsung git nyata di subdirektori monorepo + Windows path panjang + mock batch `200` |

---

## 6. Keputusan Pemilik Sebelum Eksekusi

Mohon konfirmasi Anda untuk butir keputusan berikut agar Gelombang S1–S3 bisa dieksekusi:
1. **`S1-Takeover`:** Saat pindah/resume sesi lewat `/sessions` atau `/resume` dan lease sesi tujuan masih aktif milik **PID yang sudah mati**, setuju **`--takeover` dikirim otomatis** (Opsi A — rekomendasi) atau konfirmasi `[Y/n]` dulu (Opsi B)?
2. **`S1-SignalLease`:** Setuju menambah pelepasan lease sinkron terbaik pada `SIGTERM`/`SIGHUP` (`TuiApp.restoreAndExit`) agar tutup jendela/sinyal tidak mengunci sesi 2,5 jam (sementara crash `SIGKILL` tetap tunduk ke `S1-Takeover`)?
3. **`S2-Retention`:** Untuk `CHECKPOINT_MAX_COUNT` (`20`), apakah tetap dipertahankan `20` dulu di S2 (menjaga stabilitas test `manifest.json`) atau ingin dinaikkan (mis. `50`) untuk mode `shadow-git`?
4. **`S2-DraftRedo`:** Setuju menambah catatan 1 baris pada notice `/undo` bahwa mengirim/mengedit prompt di cabang akan membatalkan `/redo` (tanpa mengubah layout TUI)?
