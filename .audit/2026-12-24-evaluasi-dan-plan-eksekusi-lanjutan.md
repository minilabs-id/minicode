# Evaluasi Hasil Eksekusi + Plan Eksekusi Sisa — 2026-12-24

Melanjutkan `2026-12-24-plan-perbaikan-efisiensi-putaran-3.md`.

## 1. Evaluasi hasil yang sudah dikerjakan

Verifikasi sesi ini:
- `bun x tsc --noEmit`: bersih.
- `bun run lint`: hanya 3 temuan yang berasal dari perubahan proses lain
  (`test/token-dual.test.ts`, `cli/commands/daemon-interactive.ts`,
  `src/providers/detect.ts`); semua berkas sesi ini bersih.
- Test terarah: 105 pass / 2 skip (7 berkas awal), 202 pass / 2 skip
  (13 berkas), 204 pass / 0 fail (14 berkas), 138 pass / 0 fail
  (kernel/compaction), 149 pass / 0 fail (17 berkas provider/daemon/mcp),
  sandbox 27 expect pass.
- `bun run bench:backend`: save 10.5–10.9 ms, append 10.7–11.3 ms,
  begin 5.0–6.6 ms, settle 7.7–8.7 ms (110/410/810 pesan) — stabil, sedikit
  lebih baik dari baseline 11–13 ms.
- Test `desktop-store` + `css-cascade`: 74 pass / 5 fail. Kelima kegagalan
  adalah refactor `settings-*.ts` yang sedang berjalan (string dipindah dari
  `index.ts`): `"Alt+1..4"` (:625), `{ id: "workspace"` (:1114),
  `elTbSettings.onclick` (:1325), `a.provider.localeCompare` (:2828),
  `pane.onpointerdown` (:2867).

### Status per perubahan

| Perubahan | Bukti | Catatan risiko |
|---|---|---|
| `await isGitRepo` (verification:1919) | tamper/verification tests pass | Tidak ada |
| Helper `readText` EOL (18 test Desktop) | desktop tests stabil di LF/CRLF | Tambah 1 file test (`desktop/test/eol.ts`) |
| Argumen SSE chunk (`pushToolArgumentChunk`) | provider tests pass | Batas byte identik; `appendToolArgument` lama dipertahankan |
| Memo `realRoot` jail | jail/safe-open tests pass | Cache 256 entri; root symlink berubah jarang (ada `resetJailRootCache`) |
| Git async verification/checkpoint | verification/checkpoint tests pass | `spawnGitResultAsync` membedakan exit≠0 vs error |
| MCP journal skip read-only + scan mundur | mcp tests pass | Dedup lintas-restart untuk read-only kini hanya via in-flight/cache proses (by design) |
| Cache mask sandbox (stamp+TTL 2 dtk) | sandbox tests pass | Perubahan `.env` jauh di subdir terdeteksi ≤2 dtk |
| Broadcast encode sekali | daemon tests pass | `approval`/`ask` tetap per-koneksi (consumerId) |
| Prompt history async + `flushSharedPromptHistory` | prompt-history + daemon-manager tests pass | Test sync diubah ke await flush |
| Batas Map/Set (children 500, supervisor 512, ownedExecutions prune) | dispatch/kernel tests pass | Riwayat anak >500 dibuang (cukup untuk UI) |
| `client.next()` lepas listener | daemon tests pass | — |
| `journal.hasIntent()` | execution-journal tests pass | Pakai UNIQUE index `intent_id` |
| Index `runs(status,started_at)` | schema tests pass | Migrasi aditif IF NOT EXISTS |
| Prepared statement cache + TTL `statSync` DB daemon | daemon tests pass | Cek ino maks 1 detik sekali |
| Boundary selector berindeks | context-selector tests pass | `boundaryIsSafe` tetap ada untuk pemanggil lain |
| Heartbeat rewind serial | rewind tests pass | — |
| Kernel snapshot request per-step + invalidasi compact | compaction/kernel tests pass | Provider yang memutasi request antar retry akan melihat objek sama |
| `ContextStore` tanpa spread argumen | history tests pass | — |
| Parser SSE openai-compat indeks-based | provider tests pass | — |
| Buffer stdio MCP berbasis array | mcp tests pass | — |
| Cache alias dep-graph | dep-graph tests pass | Stamp mtime 3 file config, cap 64 |
| Memo regex paste/error, `charWidth`, cache hook dir, cache skill lokal, pricing lowercase, throttle verifier, provision paralel | test terkait pass | Skill lokal TTL 10 dtk + stamp dir |

## 2. Pendalaman item yang belum dikerjakan

### A. Renderer Desktop (`desktop/src/mainview/*`)

Konteks: proses lain sedang memecah `index.ts` (settings) ke modul
`settings-tabs.ts`, `settings-shortcuts.ts`, `settings-models.ts`,
`settings-parts.ts`, `settings-shell.ts`, `settings-state.ts`,
`settings-providers.ts`. Pekerjaan ini sudah tenang ±50 menit (mtime terakhir
17:27) tetapi test belum disesuaikan. Sebaiknya tunggu/lakukan setelah
perubahan itu ter-commit atau konfirmasi pemilik.

1. **`store.ts:486-500` `syncTurnDerived`** — join ulang semua `segments` tiap
   delta token (O(n²) + `revision++` membatalkan patch DOM).
   Desain: tambah kolom `textCache`/`thinkCache` per segmen? Lebih sederhana:
   simpan `assistantText` inkremental di pemanggil (saat append delta ke segmen
   terakhir, tambahkan ke `turn.assistantText`), dan hitung ulang penuh hanya
   saat segmen diubah/dihapus (promosi optimistik, replay, edit). `revision`
   hanya naik bila string berubah.
   Uji: `store-delta-guard`, `desktop-store`, `streaming-md`, `continuation-store`.
2. **`streaming-md.ts:53-77,181-215`** — `split("\n")` + loop regex per delta
   atas seluruh `seg.text`; hanya prefix selesai yang di-cache.
   Desain: cache hasil `findUnclosedMarkdownFence`/`splitCompletedMarkdownPrefix`
   per `(seg, raw.length)` dengan asumsi teks hanya bertambah (append-only);
   parse ulang hanya bagian ekor setelah offset cache terakhir. Bila `raw`
   bukan prefix lama (edit/regenerate), fallback parse penuh.
   Uji: `streaming-md.test.ts` + tambah test append incremental.
3. **`index.ts:5568-5586`** — signature `openPanelsSig/openDetailsSig/openFiltersSig`
   dibangun dengan iterasi seluruh Map + `.filter(k.startsWith(...))` per turn
   tiap frame.
   Desain: index per-turn `Map<turnKey, Set<key>>` yang di-update saat
   expand/collapse (satu titik), atau filter sekali per render transcript
   (bukan per turn).
4. **`index.ts:1421-1445` + `:2208` `currentRealWork`** — Set + filter seluruh
   daftar sesi tiap `renderFooter`.
   Desain: memo dengan kunci `(curSid, state.live.runState.status,
   cachedSessions.rev, readOnlyWatch)`; `cachedSessions` sudah punya pembaruan
   terpusat.
5. **Typewriter `index.ts:4894-4932`** — `setTimeout(...,10)` + `queue.shift()`.
   Desain: indeks head, timer adaptif (mis. 16 ms), batasi antrean (koalesens
   bila > N unit — langsung tampil semua).
6. **`renderSidebarSessionsList` `index.ts:3046+`** — dipanggil tiap event turn
   dan delta judul.
   Desain: panggil hanya saat data sesi berubah (`cachedSessions` rev/title
   berubah), throttle rAF untuk delta judul.
7. **Test source-string setelah split settings** — 5 assertion merah.
   Desain: tambahkan helper di test untuk mencari string di seluruh modul
   `desktop/src/mainview/*.ts` (gabung isi), atau arahkan assertion ke modul
   baru (`settings-tabs.ts`, `settings-shell.ts`, `settings-models.ts`).
   Sebaiknya gabung isi (robust terhadap pemindahan berikutnya).

### B. Perilaku kernel/provider (butuh keputusan pemilik)

8. **Default idle timeout provider** (`vendor/minicore/core/session.ts:438`,
   `idleTimeoutMs` opsional): `fetch` tanpa timeout per-request
   (`openai-compat.ts:641`). Opsi: default 60–90 dtk atau teruskan timeout
   per-request dari host. Risiko: turn tool/lama yang tidak streaming bisa
   terpotong; butuh test provider hang.
9. **`session.state` deep-copy per akses** (`session.ts:274-276`): sudah
   kontrak defensif. Opsi aman: sediakan `get stateSummary()` terpisah untuk
   UI/host yang hanya butuh turnCount/stepCount, biarkan `state` seperti
   sekarang. Tidak mengubah kontrak.
10. **`loadConfig` tanpa cache** (`src/config.ts:371-405`): cache per
    `(globalConfigPath, local?.path)` dengan stamp mtime+size, invalidasi
    eksplisit di `saveConfig`. Risiko: test yang menulis config lalu memanggil
    `loadConfig` harus melewati invalidation (write lewat helper yang sama).
11. **Telemetry append per event** (`src/telemetry/trace.ts:363,378`): buffer
    array + flush saat turn selesai/`flush` eksplisit. Telemetry opt-in; hemat
    I/O kecil. Perlu test agar file tetap tertulis saat proses keluar normal.

### C. Sisa kecil policy/runtime

12. **`runtime/execution-registry.ts:190-217`** — eviksi O(n) per observe
    melewati batas. Desain: pilih korban lewat queue timestamp / dua antrean
    (terminal, live) atau pindai hanya saat ambang terlampaui dengan cache
    `nextVictim`.
13. **MCP HTTP DNS `noCache`** (`http-transport.ts:161-168`): cache hasil
    `isPrivateHostWithDns` per host TTL pendek (mis. 30 dtk) atau per sesi
    transport. Keputusan keamanan: perlu persetujuan pemilik.
14. **MCP stdin server** (`mcp/server.ts:474-495`): string concat + slice per
    chunk; sudah satu slice per chunk dan ada cap 8 MiB — prioritas rendah.
15. **Executor registry `registry.list().find`** — jumlah tool kecil (~30),
    dampak terukur kecil; tunda.

## 3. Plan eksekusi

### Batch A — Renderer Desktop (setelah refactor settings stabil)

Langkah:
1. Tambah helper test `readMainviewText()` (gabung semua `desktop/src/mainview/*.ts`)
   atau arahkan 5 assertion ke modul baru; pastikan `desktop-store` hijau.
2. `store.ts` `syncTurnDerived` inkremental + test regresi delta (store-delta-guard).
3. `streaming-md.ts` cache fence/split per `raw.length` + test append.
4. `index.ts`: signature panel indeks, memo `currentRealWork`, batasi typewriter
   (indeks head + koalesens), guard render sidebar per perubahan data.
Kriteria terima: `tsc`, lint berkas terkait, `desktop/test/{desktop-store,
store-delta-guard,streaming-md,continuation-store,real-work,sidebar-live}.test.ts`
hijau; tidak ada perubahan visual/geometri.

### Batch B — Keputusan perilaku (konfirmasi pemilik dulu)

5. Default idle timeout provider (atau teruskan timeout per-request) + test
   provider hang/timeout.
6. `get stateSummary()` untuk host/UI di samping `state` yang tetap defensif.
7. Cache `loadConfig` dengan stamp mtime + invalidasi saat save; test
   config/provider reload.

### Batch C — Telemetry & registry (nilai kecil, risiko rendah)

8. Buffer telemetry per turn + flush di akhir turn/exit; test file tetap
   lengkap.
9. Eviksi execution-registry memakai antrean timestamp; test eviction sudah ada.

### Batch D — Opsional/keamanan

10. Cache DNS MCP HTTP (TTL pendek) — hanya bila pemilik setuju; ukur latensi
    pemanggilan tool MCP HTTP.
11. Mikro-opt lain (executor find, stdin MCP) dilewati kecuali benchmark
    menunjukkan dampak.

## 4. Kriteria selesai keseluruhan

- `bun x tsc --noEmit` bersih.
- `bun run lint` bersih untuk berkas yang disentuh (3 temuan lama
  `token-dual.test.ts`, `commands/daemon-interactive.ts`, `providers/detect.ts`
  ditangani sesuai keputusan pemilik file).
- Test terkait hijau; `bench:backend` tidak lebih lambat dari baseline
  (save/append ±10–13 ms).
- Tidak ada perubahan kontrak terminal/presentasi/keamanan.

## 5. Status eksekusi lanjutan (setelah izin pemilik)

Selesai:
- Batch A: `readMainviewSource()` di `desktop/test/eol.ts` + assertion test
  diarahkan ke gabungan modul; 5 assertion basi pasca-split settings
  diperbarui ke kontrak baru (`settingsRuntime.*`, `preferredSettingsTab`,
  `providerSurfaceMorph`, CSS `.model-search-control`). `store.ts`
  `syncTurnDerived` kini fast-path append untuk segmen terakhir.
  `streaming-md.ts` memakai cache scan fence inkremental + cache split per
  segmen (recompute saat ekor >512). `index.ts`: signature panel/detail/filter
  diindeks sekali per render; `currentRealWork` di-memo; typewriter pakai
  indeks head + koalesens antrean >240 unit.
- Batch B: kernel `DEFAULT_IDLE_TIMEOUT_MS = 90_000` saat `idleTimeoutMs`
  tidak diisi (nilai ≤0 tetap menonaktifkan); getter `session.stateSummary`
  (O(1), tanpa history) di kernel + wrapper `src/app/session.ts`; cache
  `loadConfig` berbasis stamp mtime+size file global/lokal (cap 64).
- Batch C: eviksi `execution-registry` memakai antrean kandidat (tanpa scan
  seluruh store; rebuild bila antrean membengkak).

Tidak dikerjakan (keputusan teknis):
- Cache DNS MCP HTTP: ditolak — `noCache` adalah kontrol keamanan F-21
  (DNS rebinding); TTL cache akan melemahkan proteksi.
- Batching telemetry: ditunda — telemetry opt-in dan test membaca file segera
  setelah tulis; nilai kecil.
- Mikro-opt `executor.list().find` dan buffer stdin MCP: dampak terukur kecil.

Verifikasi: `tsc` bersih; `lint` bersih untuk berkas tersentuh (3 temuan lama
proses lain tetap); desktop test 395 pass; provider/kernel/compaction/config/
registry 187 pass.
