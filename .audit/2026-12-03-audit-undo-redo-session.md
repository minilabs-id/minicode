# Audit Mendalam: `/undo`, `/redo`, Rewind, Checkpoint/Shadow-Git, & Perpindahan/Resume Sesi

Tanggal: 2026-12-03  
Scope: `cli/commands.ts`, `cli/tui.ts`, `cli/setup.ts`, `src/session/rewind.ts`, `src/session/checkpoint.ts`, `src/session/shadow-git.ts`, `src/session/persistence.ts`, `src/session/authority.ts`, `src/task/session-authority.ts`, `src/session/db/{schema,runs}.ts`, `src/lib/{db-path,session-id}.ts`.  
Sifat: audit terverifikasi kode; **belum ada perubahan kode runtime**.

---

## Ringkasan Gejala ("Kadang Berhasil, Kadang Gagal")

Pola "sering gagal tapi juga sering berhasil" pada `/undo`, `/redo`, `/sessions`, dan `--resume` bukan acak — seluruhnya disebabkan kondisi lingkungan/state tertentu yang pemicunya spesifik:

1. **Pindah / masuk sesi sebelumnya (`/sessions`, `/resume`, `--resume`)** berhasil jika sesi lama ditutup bersih (`/exit` atau `Ctrl+D`), tetapi **gagal sampai 2,5 jam** jika sesi sebelumnya pernah keluar mendadak (tutup terminal, crash, `SIGTERM`), terganggu *race* SQLite WAL (`DEFERRED` upgrade → `SQLITE_BUSY`), terbentur perpindahan scope DB global↔lokal saat `.minicode/` baru dibuat, tercemari daftar sesi `sub_*` / sesi kosong, atau **dibajak `active-session.json`** pasca-`/undo`.
2. **Kembali ke beberapa prompt terakhir (`/undo`)** berhasil untuk **5 turn terakhir** di repo Git pada mode `BUILD` tanpa edit manual, tetapi **diam-diam menghapus isi percakapan jika `> 5` turn** (`before_messages` dipangkas menjadi `'[]'`), gagal total jika ada 1 turn lama yang crash (`checkpoint_id = NULL`), melampaui batas retensi **20 checkpoint**, berada di workspace **non-Git** (asimetri dotfile/BOM/batas 200 berkas/binary/symlink), atau berjalan dari **subdirektori monorepo** di Git.

---

## 1. Akar Masalah Perpindahan & Masuk Sesi Sebelumnya (`/sessions`, `/resume`, `--resume`)

### 1.1 [KRITIS] Lease Dead-Process Mengunci Sesi Selama **2,5 Jam** & `--takeover` Tidak Pernah Diteruskan
- **Lokasi:** [src/constants.ts:221](src/constants.ts#L221), [src/task/session-authority.ts:47-48](src/task/session-authority.ts#L47-L48), [src/session/authority.ts:191-205](src/session/authority.ts#L191-L205), [src/ui/tui/app.ts:691-712](src/ui/tui/app.ts#L691-L712), [cli/index.ts:79-100](cli/index.ts#L79-L100), [cli/setup.ts:1071-1087](cli/setup.ts#L1071-L1087), [cli/commands.ts:363-373,390-421](cli/commands.ts#L363-L373).
- **Mekanisme:**
  - `LEASE_BASE_MS = Math.max(LIMITS.SUB_AGENT_TIMEOUT_MS /* 3_600_000 */, SUB_AGENT_TIMEOUT_MIN_MS)` sehingga `SESSION_LEASE_MS = Math.ceil(LEASE_BASE_MS * 2.5)` = **9.000.000 ms (2,5 jam)** (berbeda dengan komentar lama `750s`).
  - Penutupan abnormal (`SIGTERM`/`SIGHUP` di `TuiApp.restoreAndExit`, `installCrashGuard` di `cli/index.ts`, tutup jendela terminal Windows, `SIGKILL`) **tidak** memanggil `close()` / `releaseSessionWriter()`, dan `cleanupWriterOnStartupFailure` langsung `return` setelah `startupSucceeded = true`.
  - `acquireSessionWriter` hanya mengambil alih lease PID mati jika `allowDeadPidTakeover === true` (`--takeover`). `buildResumeSpawnArgs` di `cli/commands.ts` **tidak pernah mengirim `--takeover`**.
- **Dampak:** Sesi yang ditinggal bersih sukses dimasuki; sesi dari proses yang sempat crash/ditutup paksa gagal `SessionBusyError` (`exit 1`) selama 2,5 jam, lalu "tiba-tiba bisa" setelah lease kedaluwarsa. Pada switch lewat `/sessions`, anak yang exit `1` membuat proses induk ikut `process.exit(1)`.

### 1.2 [KRITIS] Transaksi SQLite WAL `DEFERRED` Gagal `SQLITE_BUSY` Seketika + Handle `TaskStore` Tidak Ditutup
- **Lokasi:** [src/session/db/schema.ts:255,292,340-469](src/session/db/schema.ts#L255), [src/session/persistence.ts:1435-1459,1809-1892,2275-2331,2722-2792,2924-2955,3858-4069](src/session/persistence.ts#L2275-L2331), [src/session/db/runs.ts:130-231,356-385](src/session/db/runs.ts#L356-L385), [cli/setup.ts:4557](cli/setup.ts#L4557), [cli/commands.ts:377](cli/commands.ts#L377).
- **Mekanisme:**
  - Semua transaksi `sessions.db` memakai `db.transaction(...)()` (`DEFERRED`, tidak pernah `.immediate()` seperti `TaskStore.withTransaction` di [src/task/store.ts:1809-1818](src/task/store.ts#L1809-L1818)). Pada mode WAL, upgrade dari `SELECT` ke `INSERT/UPDATE` saat ada penulis lain **langsung mengembalikan `SQLITE_BUSY` tanpa menunggu `busy_timeout=3000`**.
  - Fungsi krusial seperti `takeoverSessionEpoch`, `ensureDefaultThread`, `backfillHistoryEventIds`, `tombstoneDeadRuns`, `loadSession`, `loadSessionMeta`, `listSessions` tidak memakai `withBusyRetry`.
  - `cli/setup.ts` memanggil `endSessionDbScope()` saat `close()`, tetapi **tidak** memanggil `TaskStore.close(cwd)`. Saat `/sessions` spawn anak baru, induk masih hidup menunggu `waitChildExit(child)` sambil memegang handle `tasks.db` (`-wal`/`-shm` di Windows).

### 1.3 [TINGGI] Flip Scope DB di Tengah Startup (`~/.minicode/sessions.db` → `<cwd>/.minicode/sessions.db`)
- **Lokasi:** [src/lib/db-path.ts:18-62](src/lib/db-path.ts#L18-L62), [cli/setup.ts:892,909,918,980,1464-1479,4557](cli/setup.ts#L892).
- **Mekanisme:**
  - Bila `<cwd>/.minicode` belum ada, `resolveSessionIdentity` dan `beginSessionDbScope` membuka DB **global** (`~/.minicode/sessions.db`) dan menemukan sesi lama di sana.
  - Baris `acquireSessionWriter` (`cli/setup.ts:918`) menginstansiasi `new TaskStore(cwd)` → `resolveLocalDbPath` yang membuat direktori `<cwd>/.minicode/`.
  - Semua panggilan `dbPath(cwd)` berikutnya (`loadSessionMeta`, `loadThreadHistoryWithSeq`, `ensureDefaultThread`, `endSessionDbScope`) melihat `<cwd>/.minicode` sudah ada dan berpindah ke DB **lokal kosong baru**, sehingga `--resume` membaca 0 pesan (`session ... has no messages yet`).

### 1.4 [TINGGI] Race Lintas-DB Lease ↔ Epoch (`UnexpectedEpochMoveError`)
- **Lokasi:** [src/session/authority.ts:130-242](src/session/authority.ts#L130-L242), [src/session/persistence.ts:2275-2331](src/session/persistence.ts#L2275-L2331), [src/session/cross-session-adoption.ts:170](src/session/cross-session-adoption.ts#L170).
- **Mekanisme:** `acquireSessionWriter` commit lease di `tasks.db`, lalu di luar transaksi membaca `readWriterEpoch` dan memanggil `takeoverSessionEpoch` di `sessions.db`. Pergeseran epoch oleh proses lain/adopsi di celah dua query memicu `"epoch-moved-unexpected"` → `UnexpectedEpochMoveError`.

### 1.5 [TINGGI] Polusi Daftar `/sessions`, Ketidakcocokan `cwd`/Nama Manusiawi, dan Timpa `workMode`
- **Lokasi:** [src/session/persistence.ts:1988-2002](src/session/persistence.ts#L1988-L2002), [cli/commands.ts:348-373,1020-1065](cli/commands.ts#L348-L373), [src/session/identity.ts:201-205](src/session/identity.ts#L201-L205).
- **Mekanisme:**
  - `listSessions` tidak memfilter `parent_session_id IS NULL` maupun sesi dengan `0` pesan. Sesi anak `sub_<32hex>` (dari `delegate_task`, yang hanya menyimpan `presentation_events` tanpa `messages`) dan sesi batal turn-0 memenuhi daftar 25 item `/sessions`. Memilihnya ditolak `resumeById` (`!sess.messages.length` → `sess.notFound`).
  - `resumeById` meneruskan `ctx.cwd` (bukan `sess.cwd`) dan meneruskan `workMode: ctx.workMode` (menimpa `work_mode` tersimpan sesi tujuan).
  - Nama utama yang dicetak `/sessions` (`minicode<DDMMYYYYHHMMSS>`) tidak dikenali oleh `resolveSessionDisplayTarget`.

### 1.6 [TINGGI] `active-session.json` Membajak `--resume` dan `/sessions` Pasca-`/undo`
- **Lokasi:** [src/session/rewind.ts:255-260,431-467,563,663](src/session/rewind.ts#L431-L467), [cli/setup.ts:890-896](cli/setup.ts#L890-L896).
- **Mekanisme:** `/undo` menulis `.minicode/rewinds/active-session.json` (`source -> target`). Berkas ini **hanya dihapus saat `/redo` sukses**. Setelah itu, mencoba masuk lagi ke `sourceSessionId` (`--resume S1` atau memilih `S1` di `/sessions`) akan diam-diam **diarahkan paksa balik ke cabang `rewind_*`**, atau gagal `"active rewind branch is missing"` jika cabangnya sudah terhapus. Pada multi-undo (`S1 → B1 → B2`), satu file global `active-session.json` saling menimpa.

### 1.7 [SEDANG] Cacat Siklus Hidup Switch di TUI (`popupBuiltin` & Sinyal Induk & Antre Saat Busy)
- **Lokasi:** [cli/tui.ts:135,1281-1284,1578-1599,2205-2206,2508](cli/tui.ts#L1578-L1599), [src/ui/tui/app.ts:711-733,1822-1839](src/ui/tui/app.ts#L1822-L1839).
- **Mekanisme:**
  - `onBeforeSpawn()` sudah menutup sesi & melepas lease sebelum `spawn`. Bila `spawn`/child gagal, `popupBuiltin` memanggil `app.reacquireTerminal()` + `app.resume()` pada sesi yang sebenarnya sudah mati tanpa lease.
  - `app.releaseTerminal()` tidak melepas listener `SIGINT`/`SIGTERM`/`SIGHUP`; setiap lompatan `/sessions` meninggalkan proses induk hidup di `waitChildExit` dengan listener sinyal aktif dan handle terbuka.
  - `/sessions` dan `/resume` tidak termasuk `BUSY_REJECTED_COMMANDS`, sehingga bila diketik saat turn berjalan ia masuk `queuedCommands` dan baru dijalankan pasca-turn.

---

## 2. Akar Masalah `/undo`, `/redo`, dan Multi-Undo

### 2.1 [KRITIS] Riwayat Percakapan Terhapus Diam-Diam saat `/undo` Melampaui 5 Turn Terakhir
- **Lokasi:** [src/session/persistence.ts:1792-1799,1854,1878-1889,3938-3960](src/session/persistence.ts#L1878-L1889), [src/session/rewind.ts:105,524-526](src/session/rewind.ts#L524-L526).
- **Mekanisme:**
  1. `settleSessionTurn` menimpa `before_messages = '[]'` untuk seluruh turn lebih lama dari **5** turn selesai terbaru.
  2. `listSessionTurns` mem-parse `'[]'` menjadi array kosong `[]` (bukan `undefined`).
  3. `rewindToTurn` meneruskan `beforeMessages: []` ke `branchSession`.
  4. `branchSession` mengecek `opts?.beforeMessages === undefined` (`[] !== undefined`), sehingga mengabaikan query SQL `messages WHERE seq < beforeSeq` dan **menulis 0 pesan** ke cabang hasil undo. Secara visual UI memutar ulang event presentasi lama, tetapi memori LLM di SQLite kosong.
  5. Di bawah 5 turn pun, `beginSessionTurn` menjalankan `scrubStoredValue` pada `beforeMessages` yang memangkas string `> 32.000` char dan mengganti payload biner.

### 2.2 [KRITIS] Workspace Non-Git Gagal `/undo` Karena Asimetri Snapshot Pre-Turn vs Post-Turn
- **Lokasi:** [src/session/checkpoint.ts:280,289-380,404-443,628-636](src/session/checkpoint.ts#L289-L443), [cli/setup.ts:2553-2651](cli/setup.ts#L2553-L2651), [src/session/rewind.ts:355-378](src/session/rewind.ts#L355-L378).
- **Mekanisme:**
  - **Pre-turn (`snapshotCompleteWorkspace`)**: berjalan hingga `5000` berkas / `32 MiB`, **menyertakan dotfile** (`.gitignore`, `.envrc`, dll.), memakai `TextDecoder("utf-8", { fatal: true })` (membuang UTF-8 BOM & langsung melempar `TypeError` bila ada **1 file biner/non-UTF-8**), dan menolak semua **symlink/hardlink**. Bila gagal, `turn_ledger.checkpoint_id = NULL`.
  - **Post-turn (`snapshotWorkspace` / `postEditSnapshots`)**: memanggil `walkFiles` yang dibatasi **200 berkas** (`LIMITS.WORKSPACE_SNAPSHOT_LIMIT`) dan **melewatkan semua dotfile** (`e.name.startsWith(".")`), lalu memakai `readFile(..., "utf8")` (mempertahankan BOM). Fallback `postEditSnapshots` hanya melacak `edit`/`write_file`/`apply_patch` (terlewat `multi_edit`/`delete_file`/`move_file`/`bash`), membuang file `> 2 MiB`, dan menganggap `EBUSY` sebagai `content: null` (dihapus saat `/redo`).
  - Akibatnya, di folder non-Git mana pun yang punya dotfile, `> 200` file, atau BOM, `filePlan` mendeteksi selisih `pre` vs `post` sebagai *"manual changes would be overwritten"* meski user tidak menyentuh apa pun.
  - Selain itu, bila `isGitRepo` sempat gagal (mis. `safe.directory`), `snapshotCompleteWorkspace` juga ikut memindai `.git/objects/` lalu gagal dekode UTF-8.

### 2.3 [KRITIS] `shadow-git` Gagal di Subdirektori Monorepo & Menyertakan `.minicode/`
- **Lokasi:** [src/session/shadow-git.ts:247,259-260,291-294,350-502](src/session/shadow-git.ts#L247-L502), [src/session/checkpoint.ts:245-247,737](src/session/checkpoint.ts#L245-L247).
- **Mekanisme:**
  - `snapshotTree` menulis tree relatif terhadap **repo root**, `diffTrees` dipanggil tanpa `--relative` (menghasilkan `packages/app/foo.ts`), lalu `restoreTree` menjalankan `checkout-index` dan `rm(resolve(root, p))` dari `cwd = packages/app` sehingga path menjadi ganda (`packages/app/packages/app/foo.ts`) → gagal checkout.
  - `.minicode/` tidak dikecualikan dari `git add -A -- .`: penulisan SQLite WAL / file `.tmp.*` bersamaan di Windows bisa menggagalkan `git add -A` (`EPERM`/`Permission denied`), dan jalur `undoFilesToTurn(..., strict: true)` menolak `.minicode/*` dengan `"unsafe restore path"`.
  - `git update-ref` tidak memeriksa exit code (ref gagal dibuat saat lock kontensi tetap dianggap sukses sampai `git gc` menghapus objeknya).
  - Pada `restoreTree` mode strict, setiap perubahan **symlink** (`120000`), **submodule** (`160000`), atau **hardlink/dangling symlink** langsung ditolak (`unsupported restore entry` / `unsafe restore path`).
  - Batas streaming `4 MB` memotong `stdout` diam-diam tanpa error, decoding per chunk tanpa `StringDecoder` merusak nama file non-ASCII multibyte, timeout `20s` & batas command-line Win32 `32.767` char pada batch `200` path panjang / temp index dekat `260` char `MAX_PATH` sering gagal di Windows, dan `discoverFilterDriversSync` tidak ditangkap sehingga membatalkan turn.

### 2.4 [KRITIS] `pending.json` + `rollbackPending` Bisa Mengunci Startup Workspace Secara Permanen
- **Lokasi:** [src/session/rewind.ts:407-467,657-679](src/session/rewind.ts#L407-L467), [cli/setup.ts:890](cli/setup.ts#L890).
- **Mekanisme:** Di `restoreRewindTarget`, `pending.json` ditulis sebelum `applyTransition`. Bila `/redo` ditolak karena ada file yang sempat diubah manual, blok `catch` memanggil `rollbackPending`, yang melempar error lagi karena file berbeda dari snapshot sebelum & sesudah tanpa menghapus `pending.json`. Di startup berikutnya, `recoverRewindWorkspace` memanggil `rollbackPending` lagi dan **menggagalkan seluruh start minicode di folder tersebut** sampai `.minicode/rewinds/pending.json` dihapus manual.

### 2.5 [TINGGI] Satu Turn Crash / Tanpa Checkpoint Memblokir Semua `/undo` Sebelumnya & Batas Retensi `20`
- **Lokasi:** [src/session/db/runs.ts:375-378](src/session/db/runs.ts#L375-L378), [src/session/rewind.ts:318-334](src/session/rewind.ts#L318-L334), [src/session/checkpoint.ts:474-489](src/session/checkpoint.ts#L474-L489).
- **Mekanisme:**
  - Turn yang crash/`RUNNING` ditombstone menjadi `'INTERRUPTED'` dengan `checkpoint_id = NULL`. `filePlan` memeriksa seluruh turn `>= target.ordinal`: jika ada satu turn ber-`checkpointId === null` sementara ada turn bermutasi di rentang itu (atau ada turn `status === "RUNNING"` walau PID sudah mati), `filePlan` memblokir `/undo` ke turn mana pun sebelumnya.
  - `manifest.json` hanya menyimpan `20` checkpoint terakhir (`CHECKPOINT_MAX_COUNT`), sementara `turn_ledger` menyimpan semua turn. `/undo` melewati 20 checkpoint mutasi terakhir selalu ditolak (`"checkpoint outside retention"`).
  - `rewindToTurn` menyalin entri manifest ke `branchId` tanpa mem-pin git ref atas nama `branchId`, sehingga `deleteSession(source)` atau checkpoint ke-21 pada `source` dapat menghapus ref/tree milik cabang.

### 2.6 [TINGGI] Ketatnya `filePlan`, Off-by-One `beforeEventSeq`, & Jebakan `/redo`
- **Lokasi:** [src/session/rewind.ts:197-198,363-378,491-493,528-530](src/session/rewind.ts#L363-L530), [cli/setup.ts:3463](cli/setup.ts#L3463), [cli/commands.ts:625-722,390-421](cli/commands.ts#L670-L722).
- **Mekanisme:**
  - **Celah edit manual:** `filePlan` menolak `/undo` jika berkas yang pernah diubah turn target disentuh lagi oleh formatter/linter/auto-save/bash/editor.
  - **`beforeEventSeq` off-by-one:** `beginSessionTurn` mencatat `beforeEventSeq = presentationHead()` (sequence event terakhir turn sebelumnya, mis. `turn.completed` turn 1), lalu `branchSession` memakai `WHERE event_seq < beforeEventSeq`, sehingga event penutup turn sebelumnya ikut terpotong.
  - **Path casing Windows:** `resolve(source.cwd) !== resolve(cwd)` bersifat *case-sensitive* di Windows (`d:\...` vs `D:\...` → `"session workspace mismatch"`).
  - **`operation.lock` korup:** lock kosong/parsial akibat crash saat `wx` melempar `"invalid rewind lock"` selamanya tanpa cek usia lock.
  - **Jebakan `workMode` & `initialDraft` & env bocor:**
    - `/undo` dan `/redo` butuh `workMode` = `BUILD`/`EXECUTE` saat ada mutasi file, sedangkan `minicode` default `DISCUSS` dan `buildResumeSpawnArgs` menjatuhkan flag seperti `--allow-all`, `--provider`, `--budget-strict`, `--max-steps`, `--timeout`, dll.
    - `resumeById` meneruskan `{ ...process.env, ...opts?.env }` tanpa membersihkan `MINICODE_REWIND_DRAFT` / `MINICODE_REWIND_NOTICE` dari proses sebelumnya jika tetap ada di env.
    - `initialDraft` mengisi composer pasca-`/undo`: jika user lupa menghapusnya (`Ctrl+U`) atau mengeksekusi sesuatu lalu mengetik `/redo`, cabang dianggap sudah punya kerja baru (`redo.stale`).
    - Penomoran index picker `turns[Number(picked) - 1]` mengasumsikan `ordinal` kontinu `1..N`, yang bisa meleset jika ada event `user.message` korup/truncated atau retry turn gagal yang menggandakan entri `turn_ledger`.
  - **Manifest & pointer checkpoint (`checkpoint.ts:26-54,197-210,851-923`):** `withCheckpointLock` hanya mem-mutex dalam 1 proses; error baca non-`ENOENT` (mis. `EBUSY` Windows) dianggap manifest kosong dan bisa menimpa seluruh manifest; `reconcileUndoRedoPointer` dapat secara keliru menerapkan marker undo lama pada checkpoint baru dengan nomor `turn` sama.

---

## 3. Arah Perbaikan yang Direkomendasikan (Siap Dijadikan Rencana Wave Setelah Persetujuan Pemilik)

1. **Perbaiki Pondasi Sesi & Switch (P0):**
   - Pindah `sessions.db` ke transaksi `IMMEDIATE` + `withBusyRetry`; tutup `TaskStore` saat `onBeforeSpawn`/`close()`; lepas signal handler `TuiApp` pada `releaseTerminal()`.
   - Hentikan penulisan `<cwd>/.minicode/` membelah DB di tengah startup (`beginSessionDbScope` konsisten sebelum `TaskStore(cwd)`), filter `parent_session_id IS NULL` & sesi bermuatan di `/sessions`, gunakan `sess.cwd` + pertahankan `work_mode` target + teruskan argumen yang jatuh.
   - Teruskan `--takeover` secara aman saat `/sessions`/`/resume` menyambung ke sesi ber-PID mati atau kelola lease bersih saat teardown sinyal; perbaiki `active-session.json` agar tidak membajak `--resume` setelah cabang berubah atau saat kembali ke `source`.
2. **Perbaiki Data & Rewind Integrity `/undo` + `/redo` (P0):**
   - Hilangkan jebakan `before_messages = '[]'` (`branchSession` wajib query SQL `messages WHERE seq < beforeSeq` bila `beforeMessages` kosong/terpangkas, dan `beforeEventSeq` inklusif sampai awal turn target).
   - Perbaiki `pending.json` & `operation.lock` agar workspace tidak ter-brick saat terjadi konflik manual atau crash penulisan lock.
   - Normalisasi path comparison case-insensitive di Windows (`cwd`) serta bersihkan env rewind lama saat `resumeById`.
3. **Perbaiki Checkpoint & Shadow-Git (P1):**
   - Samakan snapshot pre vs post pada mode non-Git (dotfile, BOM, limit, skip `.git`, abaikan file biner secara aman per file atau fallback konsisten).
   - Gunakan `--relative` pada `shadow-git` untuk subdirektori monorepo, kecualikan `.minicode/` dari `git add -A`, periksa exit code `update-ref`, tangani Windows command-line / `StringDecoder` / retry `rm` & `EBUSY`, dan pin git ref ke `branchId` saat `/undo`.
   - Tangani turn `INTERRUPTED` tanpa mutasi atau `checkpoint_id = NULL` secara lebih selektif dalam `filePlan` agar satu kegagalan lama tidak membekukan seluruh riwayat `/undo`.
