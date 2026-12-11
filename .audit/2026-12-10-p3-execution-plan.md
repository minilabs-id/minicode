# P3 — Evaluasi plan, mitigasi risiko, dan rencana eksekusi

Tanggal: 2026-12-10. Status: **planning**, belum ada perubahan kode.
Rujukan desain awal: `.audit/2026-12-10-p3-session-peek-design.md`.

## 1. Evaluasi plan awal

### Yang sudah benar

- Arah `peek` lokal (tanpa daemon) tepat: sidebar lintas proyek sudah memakai
  `readWorkspaceSessionsSnapshotReadOnly` dan tidak spawn.
- Pemisahan `phase: "peek" | "live"` perlu, karena state live hanya sah dari
  daemon.
- Draft sesi baru lebih bersih daripada membuat baris DB kosong.
- Watcher stamp lebih deterministik daripada `fs.watch` di Windows.

### Cacat yang harus diperbaiki sebelum implementasi

1. **Klaim read-only belum benar.**
   `loadSession` (`src/session/persistence.ts:1637`), `loadSessionUsageSummary`
   (`:2200`), `loadSessionWorkMode/Model/PermissionMode` (`:1534/:1566/:1601`),
   dan `listSessionTurnMetadata` (`:1963`) memakai `open(cwd)` →
   `openSessionHandle` (`src/session/db/schema.ts:318`) yang **membuat DB,
   menjalankan PRAGMA WAL, dan DDL/migrasi**. Pada workspace baru, peek akan
   meninggalkan `.minicode/sessions.db`; pada workspace lama, peek menulis
   WAL/DDL. Ini melanggar prinsip "tanpa side effect".
   → Butuh API read-only eksplisit, bukan memakai loader tulis.
2. **`workspace.meta` belum bisa sepenuhnya lokal.**
   `getWorkspaceMeta` (`desktop/src/bun/daemon-manager.ts:2637`) selalu
   `#ensureClient`. Meta berisi providers/lang/files/tasks/skills/live; `tasks`
   lewat `TaskStore.listTasks` yang memanggil `handle(cwd)` dan menyiapkan
   schema (menulis `tasks.db`). → Peek harus `metaPartial: true`, tasks/skills
   kosong sampai mount.
3. **Beberapa RPC masih memaksa spawn.**
   `listSessions` (`:2046`), `manageSession` cabang current (`:2116`),
   `getWorkspaceMeta` (`:2637`), `saveConfig` (`:2650`) semuanya
   `#ensureClient`. Kalau tidak diubah, boot/settings masih men-spawn daemon.
4. **`submitPrompt` belum siap untuk sesi peek.**
   Ia memeriksa `params.sid !== this.#activeSid` lalu resolve/stage lampiran
   (`:2161–2185`) **sebelum** `#ensureClient` (`:2174`). Draft belum punya sid
   nyata, jadi staging harus dipindah setelah mount.
5. **Belum ada pemilihan sesi terakhir.**
   `desktop-state.json` menyimpan uiPrefs/recent, bukan `lastSessionByCwd`.
   Tanpa itu, boot hanya bisa menebak dari sesi terbaru.
6. **DTO `phase` belum dijelaskan ke store.**
   `hydrateFromSessionState`/`applySessionSnapshot` menganggap semua snapshot
   adalah live/replay. Perlu cabang eksplisit agar peek tidak memicu replay
   reset atau menimpa state dengan transkrip kosong.
7. **Status daemon di UI.**
   `daemon.alive=false` bisa memunculkan banner "daemon mati". Peek bukan
   error; butuh copy/status "lokal" (bukan geometri, tetapi tetap perubahan UI
   copy yang perlu persetujuan pemilik).
8. **Watcher stamp kurang.**
   `#workspaceFilesStamp` hanya sessions.db/WAL + daemon-lease. Perlu
   `tasks.db`/authority dan file config agar perubahan eksternal terdeteksi.
9. **Scheduler/otonomi.**
   Tanpa daemon, scheduler dan background job tidak jalan. Ini keputusan
   produk, bukan bug; harus dinyatakan di UI/pengaturan.

## 2. Revisi arsitektur

### 2.1 Read-only persistence layer (wajib lebih dulu)

Tambahkan jalur baca murni di `src/session/persistence.ts`:

```ts
function openSessionReadOnly(cwd?: string): Database | null {
  const p = dbPath(cwd)
  if (!existsSync(p)) return null
  try {
    return new Database(p, { readonly: true })
  } catch {
    return null
  }
}
```

Tambahkan opsi `readOnly?: boolean` (default false) pada:

- `loadSession` — return `null` bila DB tidak ada; jangan panggil `open`.
- `loadSessionUsageSummary` — return nol bila DB tidak ada.
- `listSessionTurnMetadata` dan `listSessionTurns`.
- `loadLegacyUserMessageEvents`.

Perluas return `loadSession` dengan `title?`, `model?`, `permissionMode?` agar
peek tidak memanggil tiga loader terpisah (dan tidak menambah API read-only
baru).

`withReadOnlyDb` yang sudah ada (`persistence.ts:2558`) dipakai untuk query
baru; jangan memakai `withSessionDb` di jalur peek.

### 2.2 `src/session/peek.ts`

Tipe netral (tanpa impor `desktop/src/shared`):

```ts
export interface PeekedSession {
  sid: string
  cwd: string
  title?: string
  workMode: "DISCUSS" | "EXECUTE"
  permissionMode: string
  model: string
  contextWindow: number
  runState: { runId: string | null; status: "RUNNING" | null }
  messages: unknown[]
  turns: UserTurn[]
  usageSummary: SessionUsageSummary
  owner?: { source: "daemon" | "cli"; pid: number; alive: boolean; running: boolean }
}
```

Implementasi:
- `loadSession(..., { readOnly: true, hydrate: false })` → null = tidak ada.
- `listUserTurns(..., { includeMessages: false, readOnly: true })`.
- `loadSessionUsageSummary(..., { readOnly: true })`.
- Owner dari `readWorkspaceSessionsSnapshotReadOnly`/authority read-only.
- Tidak memanggil `acquireSessionWriter`, `TaskStore`, atau `open()`.

### 2.3 Meta lokal

Modul `src/session/local-meta.ts`:
- providers/models/context: `loadConfig` + `resolveContextWindow` +
  `effortOptionsForModel`.
- `lang`: `loadLang`.
- `files`: pindahkan `listWorkspaceFiles` dari
  `cli/commands/daemon-interactive.ts:283` ke `src/session/workspace-files.ts`.
- `tasks`: `[]` (peek); `skills`: `[]`; `live: null`; `metaPartial: true`.
- Jangan membuat `tasks.db` hanya untuk membaca daftar task.

### 2.4 Desktop host

- `bootstrap`: baca lokal → pilih `lastSessionByCwd` (field baru) → peek; hanya
  attach bila owner hidup/RUNNING.
- `listSessions`: selalu lokal (`readWorkspaceSessionsSnapshotReadOnly`), lalu
  opsional merge dari daemon bila sudah hidup.
- `getWorkspaceMeta`: bila `phase === "peek"` → meta lokal; bila live → daemon.
- `manageSession`: pin/archive/delete memakai jalur lokal read-only yang sudah
  ada, termasuk untuk proyek aktif.
- `saveConfig`: **spawn** (aksi kontrol eksplisit) sampai ada penulis config
  lokal; catat sebagai `spawnReason: "settings"`.
- `submitPrompt`: bila peek → ensureClient + session.open + subscribe, baru
  stage lampiran dan turn.submit.
- `#activeSid` tetap diisi saat peek; `#client` tetap null.
- `#lastSessionByCwd` disimpan di `desktop-state.json`.

### 2.5 Watcher

- Interval 3–5 dtk, hanya `phase === "peek"` dan window visible.
- Stamp: `sessions.db`, `sessions.db-wal`, `daemon-lease.json`, `tasks.db`.
- Perubahan → refresh peek; owner/RUNNING muncul → attach/watch.
- Berhenti saat live, window hidden, atau app quit.

## 3. Risk register & mitigasi

| # | Risiko | Dampak | Mitigasi | Bukti/trigger |
|---|---|---|---|---|
| R1 | Peek menulis/membuat DB | tinggi | `openSessionReadOnly` + test no-create/no-write | test cek `existsSync` & mtime DB |
| R2 | Transkrip basi saat CLI menulis | tinggi | watcher stamp + refresh; attach saat owner muncul | test stamp berubah |
| R3 | Mount gagal karena lease | sedang | kembalikan `readOnlyWatch`, prompt/draft tidak hilang | test lease |
| R4 | Draft butuh sid untuk lampiran | sedang | stage setelah mount; sebelum itu simpan pilihan lokal | test submit draft |
| R5 | Settings memicu spawn | rendah | dokumentasikan `spawnReason`; nanti penulis config lokal | test flag/metric |
| R6 | Meta lokal beda dengan daemon | sedang | `metaPartial`, test parity field tersedia | test meta |
| R7 | UI menampilkan daemon mati sebagai error | sedang | copy "mode lokal"; butuh persetujuan UI copy | review UI |
| R8 | Scheduler tidak jalan | sedang | pengaturan "autostart untuk otonomi" / dokumentasi | test/ops |
| R9 | Race latest-wins saat attach | sedang | pertahankan `#openSeq`, attach ber-seq, peek sinkron | test rapid switch |
| R10 | DB busy saat peek | rendah | fallback snapshot kosong + banner, jangan blok boot | test busy |

## 4. Rencana eksekusi

### Fase 0 — baseline & guardrail (tanpa perubahan produk)

- Ukur boot sekarang: `bootstrap` sampai render, jumlah spawn, RSS.
- Tambah test guard (boleh failing dulu) bahwa peek tidak membuat `.minicode`.
- Simpan angka di `.audit/`.

Exit: baseline tercatat; tidak ada perubahan perilaku.

### Fase 1 — read-only persistence (fondasi)

File:
- `src/session/persistence.ts`: `openSessionReadOnly`, opsi `readOnly`,
  perluasan return `loadSession`.
- `test/session-peek-readonly.test.ts` (baru).

Langkah:
1. Implement helper + opsi pada loader.
2. Test: cwd kosong → `peek` mengembalikan null dan **tidak** membuat
   `.minicode`; DB lama → mtime/WAL tidak berubah; data sama dengan loader tulis.
3. Jalankan `tsc` + test terarah.

Exit: tidak ada jalur peek yang memanggil `open()`/`withSessionDb`.

### Fase 2 — modul peek & meta lokal

File:
- `src/session/peek.ts` (baru)
- `src/session/local-meta.ts` (baru)
- `src/session/workspace-files.ts` (pindahan dari cli)
- `cli/commands/daemon-interactive.ts` (impor ulang)
- `test/session-peek.test.ts`, `test/local-workspace-meta.test.ts`

Langkah:
1. Implement peek + pilih sesi terbaru.
2. Implement meta lokal tanpa tasks/skills/live.
3. Test: field mapping, owner RUNNING, tidak menulis DB, meta parity.

Exit: peek < ~50 ms pada sesi 1.900 pesan; meta lokal lengkap untuk field
tersedia.

### Fase 3 — wiring Desktop (boot & switch, belum draft)

File:
- `desktop/src/shared/rpc.ts`: `phase`, `metaPartial` (dan `draft` disiapkan).
- `desktop/src/bun/daemon-manager.ts`: `#peekState`, bootstrap, listSessions,
  getWorkspaceMeta, manageSession, `lastSessionByCwd`.
- `desktop/src/mainview/store.ts` & `index.ts`: cabang `phase`, hindari
  `refreshWorkspaceMeta` bila meta ada, status "lokal".
- `desktop/test/daemon-manager.test.ts`.

Langkah:
1. Bootstrap lokal; tidak panggil `#ensureClient`.
2. Switch stored idle → peek; hosted/running → attach/watch.
3. `listSessions`/meta lokal.
4. Flag `MINICODE_DESKTOP_PEEK` default off.
5. Test: tidak ada spawn saat boot/switch; meta ada; kill switch.

Exit: dengan flag on, boot dan switch tidak men-spawn; flag off identik
perilaku lama.

### Fase 4 — prompt pertama & draft

File:
- `desktop/src/bun/daemon-manager.ts`: `#mountActiveSession`, reorder
  `submitPrompt`, draft lifecycle.
- `desktop/src/mainview/index.ts`/`store.ts`: draft state, optimistic turn.
- `desktop/test/daemon-manager.test.ts` (kasus baru).

Langkah:
1. `submitPrompt` peek → mount → stage → submit.
2. Draft `draft-<uuid>` → `createNew` saat mount; ganti sid di renderer.
3. Mount gagal → `readOnlyWatch`, prompt tidak hilang.
4. Test: spawn tepat sekali; draft diganti; lease failure.

Exit: first prompt jalan dari peek; tidak ada spawn ganda.

### Fase 5 — watcher & kebijakan aksi

File:
- `desktop/src/bun/daemon-manager.ts`: timer watcher, stamp tambahan.
- `desktop/src/bun/index.ts` (visibility lifecycle).
- `desktop/test/daemon-manager.test.ts`.

Langkah:
1. Poll 3–5 dtk, pause hidden, stop live.
2. Refresh peek saat stamp berubah; attach saat owner muncul.
3. Tetapkan spawn trigger eksplisit: run, rewind, settings, daemon control.
4. Test watcher + no leak.

Exit: perubahan eksternal terdeteksi; tidak ada poll saat live/hidden.

### Fase 6 — observability & keputusan rilis

- Metrik: `boot_ms`, `peek_ms`, `spawn_reason`, `first_token_ms`,
  `phase_transition`.
- Bandingkan baseline Fase 0.
- Gate/commit hanya atas aba-aba pemilik; default flag off sampai hasil UKM.

Exit: laporan angka + rekomendasi default flag.

## 5. Rollback

- Flag `MINICODE_DESKTOP_PEEK=0` mengembalikan jalur lama (bootstrap →
  `openWorkspaceAndSession`).
- Tidak ada migrasi schema; DTO hanya field opsional.
- Modul peek/read-only tidak dipakai jalur lama, jadi aman ditinggal.
- Watcher hanya aktif saat flag on.

## 6. Keputusan yang masih menunggu pemilik

1. Draft vs baris DB kosong (rekomendasi draft).
2. Sesi dipegang CLI hidup: peek basi atau langsung watch (rekomendasi watch).
3. Settings yang memicu spawn: terima dulu, atau tunda sampai penulis config
   lokal ada.
4. Autostart daemon untuk scheduler/otonomi.
5. Perlu RPC `session.peek` untuk CLI atau cukup host Desktop.

## 7. Estimasi kasar

- Fase 1: S–M (persistence read-only + test).
- Fase 2: M (peek + meta + pindah file list).
- Fase 3: M (wiring manager/store/DTO).
- Fase 4: M (submit/draft, paling rawan race).
- Fase 5: S–M (watcher + lifecycle).
- Fase 6: S (metrik + laporan).

Total M–L, tanpa perubahan geometri UI; perubahan copy status perlu persetujuan.
