# Audit Keseluruhan & Temuan Bug

Tanggal: 2026-12-24  
Cakupan: working tree saat ini (`116` file berubah), mencakup `desktop/`, `cli/`, dan `src/`.  
Perintah yang dijalankan:
- `bun x tsc --noEmit` — **0 error**
- `bun x tsc --noEmit -p desktop/tsconfig.json` — gagal (1 error di `src/daemon/server.ts`, 2 unused di `desktop/src/bun/daemon-manager.ts`, serta error `node:fs`/TS6133 di file test; **0 error di `desktop/src/mainview/**`**)
- `bun run lint` — gagal (**2 error format**, 1 info)
- `bun test desktop/test` — **393 pass, 1 fail** (`desktop/test/session-rename.test.ts`)
- Suite 12 test core yang berubah — **184 pass, 1 fail** (`test/perf-history-window.test.ts`)

---

## Temuan Bug

### Tinggi (P0/P1 — Perilaku / Data / Race)

1. **`storedListCache` mengembalikan status pemilik/running sesi yang basi**
   - Lokasi: `cli/commands/daemon-interactive.ts:572-588, 676-729`
   - Penyebab: `sessionsListStamp()` hanya memeriksa `mtimeMs:size` dari `sessions.db`, `sessions.db-wal`, `tasks.db`, dan `tasks.db-wal`. Ia tidak memperhitungkan perubahan `dctx.hosted` (`runStatus`), file authority CLI (`readActiveSessionAuthoritiesReadOnly`), atau proses aktif.
   - Dampak: jika CLI mengambil alih/melepas sesi atau `runStatus` hosted berubah tanpa memodifikasi ukuran/mtime DB, daftar sesi di Desktop dapat menampilkan `activeOwner` atau status `running` yang usang.

2. **Upload folder drag-and-drop: pembatalan & tumpang tindih tidak aman**
   - Lokasi: `desktop/src/mainview/index.ts:10200-10287`
   - Penyebab:
     - Loop `if (file.size === 0)` tidak mengecek `active.cancelled` sebelum memanggil `appendDroppedFolderChunk`.
     - Memulai upload folder ke-2 saat upload ke-1 masih berjalan menimpa `activeFolderUpload = active` tanpa membatalkan upload sebelumnya → entri `#folderUploads` di main process menggantung sampai TTL.
     - Saat `sid` berpindah di tengah upload, chunk ditolak sebagai error alih-alih dibatalkan diam-diam.

3. **Pool DB daemon menyimpan cache stat tanpa cleanup & menahan handle terhapus**
   - Lokasi: `src/daemon/store.ts:23-30, 62-92`
   - Penyebab: `closeDaemonDbHandle(key)` tidak menghapus `daemonDbCheckedAt.delete(key)`. Selain itu, ketika `statSync` gagal (mis. berkas dihapus), error ditelan dan handle lama tetap dipakai sampai TTL berikutnya.

### Sedang (P1/P2 — Kontrak, Type Safety & Regresi Test)

4. **`#broadcastApprove` gagal penyempitan tipe di `desktop/tsconfig.json`**
   - Lokasi: `src/daemon/server.ts:897-909`
   - Penyebab: cabang `settledFrame ? ... : ...` tidak memberi tahu TypeScript bahwa `msg.t` hanya `"approval" | "ask"`, memicu `TS2339: Property 'ask' does not exist`.
   - Saran: pisahkan cabang langsung berdasarkan `msg.t === "approval_settled" || msg.t === "ask_settled"`.

5. **Regresi test rename sesi setelah pembersihan tab Settings `sessions`**
   - Lokasi: `desktop/test/session-rename.test.ts:40`
   - Penyebab: test masih meng-assert `data-rename-row` (dan kemungkinan `class="sess-rename-input"`) yang berada di tab Settings `sessions` yang sudah dihapus.

6. **Test `perf-history-window.test.ts` gagal `SQLITE_CANTOPEN` di sandbox**
   - Lokasi: `test/perf-history-window.test.ts:36`
   - Penyebab: direktori temp tidak membuat folder `.minicode/`, sehingga `dbPath()` jatuh ke global `~/.minicode/sessions.db` di luar batas tulis sandbox.

### Rendah (P2 — Lint & Dead Code)

7. **2 error format CRLF + 1 info lint**
   - `cli/commands/daemon-interactive.ts` (format CRLF)
   - `src/providers/detect.ts` (format CRLF)
   - `test/token-dual.test.ts:9` (info `lint/style/useTemplate`)

8. **Dead code / unused di `desktop/src/bun/daemon-manager.ts`**
   - Baris 20: impor `renameSync` tidak terpakai (`TS6133`).
   - Baris 482: fungsi `withSharedHistoryLockSync` tidak terpakai (`TS6133`).

9. **Optimasi minor redundan di `cli/commands/daemon-interactive.ts:1109-1114`**
   - Kondisi `(limitNum !== undefined && turns.length === 0 && totalTurns === 0)` tetap memanggil `listUserTurns()` fallback pada sesi baru yang memang kosong.

10. **Catatan test Desktop TS (`desktop/test/*.test.ts`)**
    - Banyak file test memakai argumen ke-2 `"utf8"` pada helper `readText()` yang hanya menerima 1 parameter (`TS2554`) serta menyisakan impor `readFileSync` tak terpakai (`TS6133`).

---

## Yang Sudah Terkonfirmasi Bersih

- `desktop/src/mainview/**` (termasuk seluruh menu Settings, search Models/Providers, animasi GPU, focus trap, guard `saving`/`deleting`/`testing`, dan cleanup dead tab): **0 error TS**.
- `desktop/test` lain selain `session-rename.test.ts`: **393/394 pass**.
- `src/` + `cli/` root `tsc --noEmit`: **0 error**.
