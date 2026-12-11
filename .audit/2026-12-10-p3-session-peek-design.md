# P3 — `session.peek`: boot & baca sesi tanpa daemon sampai ada run

Status: **desain**, belum ada perubahan kode. Tanggal: 2026-12-10.

> **Revisi 2026-12-10:** klaim "loader baca tidak menulis DB" di dokumen ini
> **salah**. `loadSession`, usage summary, dan turn ledger memakai
> `openSessionHandle` yang membuat DB + DDL. Lihat evaluasi, risk register, dan
> rencana eksekusi di `.audit/2026-12-10-p3-execution-plan.md`; Fase 1 di sana
> wajib mendahului wiring Desktop.

## 1. Tujuan

- Desktop bisa boot, menampilkan sidebar, membuka transkrip, dan berpindah sesi
  **tanpa men-spawn daemon**.
- Daemon hanya hidup saat ada kerja: turn pertama, approval/ask yang perlu
  dijembatani, rewind, atau aksi kernel lain.
- Membaca sesi tidak boleh mengambil lease, membangun kernel, atau menulis DB.

Non-goals: tidak mengubah geometri/UI, tidak mengubah protokol run, tidak
mengganti `session.history`/windowing, tidak mengubah scheduler.

## 2. Kondisi sekarang (bukti)

- `boot()` di `desktop/src/mainview/index.ts` langsung memanggil
  `rpc.request.bootstrap` → `DaemonManager.openWorkspaceAndSession` →
  `#ensureClient` → `#spawnDetachedDaemon`. Jadi daemon hidup saat aplikasi
  dibuka, bukan saat run.
- `session.open` membangun kernel (`createMinicodeSession`) dan mengambil lease.
  Setelah P1, repo map tidak lagi menahan mount, tetapi kernel + resume tetap
  ~0,6–0,9 dtk pada sesi besar.
- Sidebar lintas proyek sudah bisa dibaca lokal:
  `readWorkspaceSessionsSnapshotReadOnly` (13–16 ms) memakai SQLite read-only,
  authority, dan discovery tanpa spawn.
- Histori stored juga lokal: `loadSession` ~25 ms, `listUserTurns` ~9 ms,
  `loadSessionUsageSummary` ~2 ms.
- `workspace.meta` masih datang dari daemon (providers, lang, files, tasks,
  skills, live). Providers/lang/files/tasks bisa dibaca lokal; `skills` dan
  `live` hanya ada setelah kernel mount.
- RSS terukur: daemon kosong 51,7 MB; setelah satu sesi 153–216 MB; setelah
  `session.release` tetap ~172 MB. Jadi mematikan proses adalah satu-satunya
  cara mengembalikan RAM.

## 3. Prinsip desain

1. **Peek = proyeksi read-only.** Tanpa lease, tanpa kernel, tanpa tulis DB,
   tanpa side effect `.minicode/`.
2. **Daemon adalah resource run, bukan syarat baca.** Semua yang bisa dijawab
   dari SQLite/config/authority dijawab lokal.
3. **Live truth hanya dari daemon.** Peek harus terlihat sebagai peek
   (`phase: "peek"`), dan saat mount transkrip diganti snapshot otoritatif.
4. **Fail-closed untuk aksi.** Aksi yang butuh kernel memicu mount lebih dulu;
   tidak ada mode/model yang dikirim ke kernel yang belum ada.
5. **Satu jalur baca.** `peek` adalah fungsi host Desktop (dan modul `src/`
   bersama), **bukan RPC daemon**. RPC `session.peek` opsional hanya untuk
   parity CLI, bukan kebutuhan boot.

## 4. State machine Desktop host

```
                 boot / pilih sesi stored
        ┌───────────────────────────────────┐
        ▼                                   │
   ┌─────────┐   klik sesi lain (stored)     │
   │  PEEK   │──────────────────────────────┘
   └────┬────┘
        │ submit prompt / rewind / mode butuh kernel
        ▼
   ┌─────────┐   gagal lease / owner hidup
   │ ATTACH  │──────────────────────────────► WATCH (read-only, existing)
   └────┬────┘
        │ session.open ok + subscribe
        ▼
   ┌─────────┐   daemon putus
   │  LIVE   │──────────────► PEEK (refresh lokal) / reconnect existing
   └─────────┘
```

- `PEEK`: `#client = null`, `#activeSid = sid`, tidak ada subscription.
- `ATTACH`: `#ensureClient` + `session.open` (dengan override tertunda), lalu
  `subscribe`.
- `WATCH`: jalur lama `#openReadOnlyWatchSession` untuk sesi yang dipegang CLI
  hidup atau daemon sibuk.
- `LIVE`: jalur lama, tidak berubah.

## 5. Kontrak data

### 5.1 `DesktopSessionStateDto`

Tambahan minimal (backward compatible):

```ts
phase?: "peek" | "live"     // default "live" untuk klien lama
draft?: boolean             // true hanya untuk sesi baru yang belum punya baris DB
metaPartial?: boolean       // true bila meta tidak memuat skills/live kernel
```

`daemon` saat peek: `{ alive: false, connected: false, port: null, pid: null }`.
Jangan memalsukan `alive: true` hanya karena ada lease; UI butuh tahu bahwa
tidak ada koneksi.

### 5.2 `live` saat peek

| Field | Sumber peek |
|---|---|
| `sid` | sid target |
| `cwd` | `loadSession().cwd` / cwd workspace |
| `title` | ringkasan stored |
| `workMode` | `loadSessionWorkMode` (fallback config/default) |
| `permissionMode` | `loadSessionPermissionMode` (fallback `auto`) |
| `model` | `loadSessionModel` (fallback model config) |
| `contextTokens` | `0` (belum ada kernel; UI tampilkan netral) |
| `contextWindow` | `resolveContextWindow(config, model)` |
| `usage` | `loadSessionUsageSummary` |
| `runState` | `listRunningSessionsReadOnly`/authority: RUNNING + runId, else null |
| `toolsCount` | `0` |
| `openApprovals/openAsks` | `[]` (broker hanya hidup di daemon) |
| `startupNotices` | `[]` |

### 5.3 Pesan & turn

- `messages`: `loadSession(sid, cwd, { hydrate: false })` — hindari blob gambar.
- `turns`: `listUserTurns(sid, cwd, { includeMessages: false })`.
- `usageSummary`: `loadSessionUsageSummary`.
- Ini jalur yang sudah dipakai `session.history`; tidak ada format baru.

### 5.4 Meta lokal

Pindahkan pembentuk meta ke modul bersama, mis. `src/session/local-view.ts`:

- providers/models/context: `loadConfig` + `resolveContextWindow` +
  `effortOptionsForModel` (sama seperti `workspace.meta`).
- `lang`: `loadLang()`.
- `files`: pindahkan `listWorkspaceFiles` dari `cli/commands/daemon-interactive.ts`
  ke `src/session/workspace-files.ts` agar Desktop tidak mengimpor `cli/`.
- `tasks`: `TaskStore(rootCwd).listTasks(sid)` (read-only).
- `skills`: `[]` + `metaPartial: true`.
- `live`: `null`.

## 6. Modul baru

`src/session/peek.ts` (non-UI, boleh diimpor Desktop dan CLI):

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
  turns: Array<{ ordinal: number; turnId: number; prompt: string; ts: number; eventSeq: number }>
  usageSummary: { inputTokens: number; outputTokens: number; totalTokens: number; cost: number | null; ... }
  owner?: { source: "daemon" | "cli"; pid: number; alive: boolean; running: boolean; runId?: string | null }
}

export function peekSession(opts: { cwd: string; sid: string }): PeekedSession | null
export function peekLatestSession(opts: { cwd: string }): PeekedSession | null
```

- Tidak mengimpor tipe Desktop (`desktop/src/shared`) dan tidak menulis DB.
- `loadSession` memakai `withReadOnlyDb`/`open(..., {readonly})` yang sudah ada.
- Jangan panggil `acquireSessionWriter` sama sekali.

## 7. Alur boot baru

1. Resolve cwd (native picker/state) seperti sekarang.
2. Baca lokal: recent workspaces, prompt history, ui prefs, session list
   (`readWorkspaceSessionsSnapshotReadOnly` + merge cross-project).
3. Pilih target:
   - `lastSessionByCwd` dari `desktop-state.json` (field baru) bila ada;
   - else sesi stored terbaru non-archived yang punya turn;
   - else draft baru (`draft: true`).
4. Bila target punya owner hidup / RUNNING → jalur attach/watch lama.
5. Bila tidak → `peekSession` dan kembalikan `phase: "peek"` + `metaPartial`.
6. Renderer render transkrip dari `messages`/`turns` (hydrate yang sudah ada).

Target: bootstrap lokal < ~120 ms (list 16 + load 25 + turns 9 + meta/files
≤ 60) tanpa spawn; angka ini target, bukan klaim.

## 8. Alur pindah sesi

- Klik sesi stored idle → `peekSession`; tidak spawn; `#activeSid` diganti.
- Klik sesi yang `hosted`/`running` → attach atau watch.
- Bila daemon proyek sudah hidup karena sesi lain, tetap boleh peek sesi idle
  agar tidak menambah kernel mount; attach hanya saat run/aksi kernel.
- `latest-wins` (`#openSeq`) tetap dipertahankan; peek sinkron tidak butuh lock
  op panjang.

## 9. Alur prompt pertama (spawn trigger utama)

`submitPrompt` di host:

1. Bila `phase === "live"` → jalur lama.
2. Bila `phase === "peek"`:
   - `#ensureClient(cwd)` (spawn/attach);
   - `session.open({ sid, ...pendingOverrides })`, atau
     `createNew: true` untuk draft;
   - cek `live.sid`; set `#activeSid`; `subscribe(sid, 0)`;
   - hydrate state otoritatif (transkrip diganti, bukan digabung);
   - baru `submitTurn`.
3. Mount gagal karena lease hidup → kembalikan `readOnlyWatch`, jangan hapus
   draft/prompt user.
4. Optimistic user bubble tetap seperti sekarang; indikator "starting" menutupi
   mount (~0,6–0,9 dtk).

Prefetch opsional (di belakang flag): saat composer berisi teks > 300 ms,
panggil attach di latar. Default **off** agar daemon benar-benar hanya hidup
saat run.

## 10. Aksi lain & kapan mount

| Aksi | Perilaku |
|---|---|
| ganti mode/model | simpan sebagai override tertunda; apply saat mount. Bila user minta persist sekarang, tulis `saveSession*` tanpa mount |
| lampiran/gambar | pilih file lokal dulu; staging ke `.minicode/attachments/<sid>` setelah mount |
| rewind | mount lalu jalur lama |
| approval/ask | hanya ada di `LIVE`; peek mengembalikan kosong |
| pin/archive/delete | jalur lokal read-only yang sudah ada; tidak perlu mount |
| interrupt | peek: no-op `{ok:false, reason:"not-running"}` |
| workspace roots | mount |
| daemon stop/start manual | tetap tersedia; tidak memaksa peek |

## 11. Sesi baru (draft)

Rekomendasi: **draft di host**, bukan membuat baris DB kosong.

- `sid = "draft-<uuid>"`, `draft: true`, tanpa baris SQLite.
- Aksi yang butuh sid nyata (staging lampiran, todo, task) ditunda sampai mount.
- Saat prompt pertama: `session.open({ createNew: true })` → sid nyata; host
  mengirim state baru, renderer mengganti `pendingSid`.
- Bila user pindah sebelum kirim, draft dibuang tanpa residu.
- Alternatif (baris DB kosong di awal) ditolak karena menambah cleanup dan
  membuat "sesi hantu" di sidebar/CLI.

## 12. Watcher saat peek

Tanpa daemon, tidak ada event stream. Agar tidak buta terhadap CLI/proses lain:

- Poll ringan 3–5 dtk hanya saat `phase === "peek"` dan window visible.
- Stamp: `sessions.db`, `sessions.db-wal`, `daemon-lease.json`, authority rows.
- Bila stamp berubah:
  - refresh `peekSession` (transkrip/usage) tanpa spawn;
  - bila muncul owner hidup/RUNNING → attach atau `WATCH`.
- Pause saat window hidden; hentikan saat `LIVE`.
- Jangan pakai `fs.watch` sebagai satu-satunya mekanisme (semantik beda di
  Windows/jaringan); interval + stamp lebih deterministik.

## 13. Rekonsiliasi saat mount

- `hydrateFromSessionState` sudah mengganti transkrip dari snapshot otoritatif;
  pertahankan perilaku itu.
- Buang `phase: "peek"` dan `metaPartial` setelah mount; kirim meta penuh
  (skills/live).
- Feedback scroll: jika sid sama, pertahankan posisi; jika beda, bottom-pin
  seperti sekarang.
- `state_changed` hanya berlaku setelah subscribe; jangan menebak live dari DB.

## 14. Lease, keamanan, dan kegagalan

- Peek tidak pernah menulis `session_authority`, `sessions`, atau `.minicode`.
- Owner hidup: jangan tampilkan snapshot sebagai "milik kita"; tampilkan watch
  banner dan tombol attach/stop (existing).
- Dead PID: peek boleh; mount memicu takeover yang sudah ada.
- DB busy/rusak: `withReadOnlyDb` fallback kosong; tampilkan error jujur, jangan
  membuat DB baru.
- Cache peek tidak global jangka panjang; minimal stamp-based seperti
  `readWorkspaceSessionsSnapshotReadOnly`.

## 15. Target performa

- Boot tanpa daemon: < ~120 ms baca lokal + render (target).
- Pindah antar sesi peek: < ~50 ms + render; tanpa spawn.
- Prompt pertama: sama seperti P1 sekarang (~0,87 dtk mount di repo ini) +
  warm; tidak menambah biaya bila sudah `LIVE`.
- Idle RAM: 0 MB daemon (vs 51,7 MB kosong / ~172 MB residual).
- Tidak ada regresi `session.open` untuk jalur live.

## 16. Test yang harus ada

1. `test/session-peek.test.ts`: peek mengembalikan messages/turns/usage/mode;
   tidak membuat `.minicode`, tidak menulis authority/DB.
2. `desktop/test/daemon-manager.test.ts`:
   - `bootstrap` tanpa daemon → `phase:"peek"`, `ensureDaemonRunning` tidak
     dipanggil;
   - pindah sesi peek A→B tidak spawn;
   - `submitPrompt` dari peek spawn tepat sekali lalu `session.open` + submit;
   - mount gagal lease → `readOnlyWatch`, prompt tidak hilang;
   - sesi `hosted`/running → attach/watch, bukan peek buta.
3. `test/local-workspace-meta.test.ts`: meta lokal (providers/lang/files/tasks)
   sama dengan `workspace.meta` untuk field yang tersedia; `skills=[]` dan
   `live=null` ditandai `metaPartial`.
4. Watcher: perubahan stamp memicu refresh; owner muncul memicu attach; interval
   berhenti saat live/close.
5. Regresi lifecycle daemon-manager yang ada (spawn/reap/pool) tetap lulus.

## 17. Rollout

- Flag `MINICODE_DESKTOP_PEEK=1` (default off) untuk rilis pertama.
- Tahap 1: peek untuk sesi stored; sesi baru masih jalur lama.
- Tahap 2: boot tanpa spawn + draft session.
- Tahap 3: watcher + attach otomatis untuk owner eksternal.
- Instrumentasi: `boot_ms`, `peek_ms`, `spawn_reason`, `phase_transition`,
  `first_token_ms` setelah mount.
- Gate/commit hanya atas aba-aba pemilik.

## 18. Risiko & mitigasi

| Risiko | Mitigasi |
|---|---|
| Transkrip peek basi saat CLI menulis | watcher stamp + attach/watch |
| Draft hilang saat pindah | draft hanya di memori; konfirmasi bila ada teks |
| Mode/model berubah tapi kernel belum ada | override tertunda + apply saat mount |
| Lampiranbutuh sid nyata | staging setelah mount; sebelum itu simpan path lokal |
| Meta lokal beda dengan daemon | satu modul bersama + test parity |
| Scheduler/background job tidak jalan tanpa daemon | keputusan produk: otonomi butuh daemon/OS service; tampilkan status |
| Race latest-wins | pertahankan `#openSeq`; peek sinkron, attach ber-seq |

## 19. Pertanyaan untuk pemilik

1. Sesi baru: draft di host (rekomendasi) atau buat baris DB kosong?
2. Saat sesi dipegang CLI hidup: tampilkan snapshot peek (bisa basi) atau
   langsung watch/attach (rekomendasi)?
3. Ganti mode/model sebelum run: simpan langsung ke DB atau tunda sampai mount?
4. Otonomi/scheduler: apakah daemon boleh tetap autostart oleh OS/service saat
   Desktop tertutup, atau sepenuhnya manual?
5. Perlu RPC `session.peek` untuk CLI, atau cukup fungsi host Desktop?

## 20. Ukuran pekerjaan

M–L: 1 modul baru `src/session/peek.ts` + pemindahan `listWorkspaceFiles`,
perubahan `DaemonManager` (boot/switch/submit/watcher), DTO `phase/draft/metaPartial`,
dan 4–5 file test. Tidak menyentuh geometri/UI; memerlukan review pemilik karena
mengubah alur boot dan kontrak state.
