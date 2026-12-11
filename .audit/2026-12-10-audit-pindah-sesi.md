# Audit: pindah sesi berat / terasa hang (Desktop)

Tanggal: 2026-12-10
Konteks: keluhan "setiap pindah-pindah sesi berat dan kayak hang dulu".
Metode: Desktop dev + CDP viewport 1280x900, 19 sesi / 6 proyek, profiler CPU 200 µs,
pengukuran server-side langsung ke daemon. Tidak ada perubahan kode produk.

## Ringkasan

Ada dua jalur dengan biaya berbeda:

| Jalur | Waktu klik -> sesi tampil | Long task |
| --- | --- | --- |
| Lintas proyek, daemon dingin (ditinggal >3 dtk) | **1.646-2.550 ms** | 0 ms |
| Lintas proyek, daemon masih hangat | **73-309 ms** | 0-122 ms |
| Dalam proyek sama, sesi pendek | 21-337 ms | 0 ms |
| Dalam proyek sama, sesi panjang (14 turn, 24.501 px) | **737-816 ms** | 119-122 ms |

Kesimpulan: yang terasa "hang" bukan render, melainkan **menunggu daemon proyek tujuan
dibangun ulang**. Saat lintas proyek dingin, main thread renderer tidak sibuk sama sekali
(0 long task); UI hanya menampilkan transkrip lama dengan opacity baris sidebar 0,65.

> **Revisi fase 2 (lihat bagian "Pendalaman fase 2" di bawah):** atribusi "daemon
dibangun ulang" benar, tetapi biaya dominannya bukan spawn (0,18 dtk) atau histori
(0,05-0,14 dtk), melainkan **mount pertama sesi** (1,6-2,0 dtk). Di dalamnya,
**repo map (dependency graph) dibangun ulang ~0,78-0,85 dtk**. Angka "request
interaktif pertama ~665 ms" di atas hanya sebagian dari biaya mount.

## Bukti pengukuran

### 1. Pindah lintas proyek dengan jeda 6 dtk (memaksa reap)

Ping-pong dua proyek, 3 siklus:

- 1.694 ms, 2.550 ms, 1.646 ms, 2.274 ms, 1.720 ms
- long task: 0 ms pada semua switch
- daftar sesi & transkrip baru muncul sekaligus setelah jeda tersebut

### 2. Pindah lintas proyek saat daemon masih hangat (jeda <3 dtk)

- 73 ms, 103 ms, 309 ms, 56 ms, 77 ms, 125 ms
- Ini membuktikan biaya besar ada di lifecycle daemon, bukan di render transkrip.

### 3. Biaya komponen yang diukur terpisah

- Spawn daemon kosong (`ensureDaemonRunning`): **181-209 ms**
- Request interaktif pertama pada daemon dingin (proyek nyata): **~665 ms**
- `readWorkspaceSessionsSnapshotReadOnly` untuk 6 proyek recent: **58,4 ms total**
  (DB `D:\Github\minicode\.minicode\sessions.db` = 133 MB, satu proyek 12,8 ms)
- Profil switch ke sesi 14 turn (24.501 px):
  - `(program)` 165,8 ms, `get scrollHeight` 87,6 ms, GC 22,8 ms,
    `syncTurnDerived` 22,8 ms, sanitize/redact ~31 ms, `renderTranscript` 12,8 ms
  - total kerja renderer ~350 ms; sisa waktu menunggu IPC/daemon
- Histori sesi panjang: **1.900 pesan, 2,37 MB teks** (session `b1b92e06`);
  sesi lain 700 pesan / 1,42 MB. `session.history` mengirim **semua** pesan,
  padahal UI hanya merender 14 turn terakhir.

## Akar masalah

1. **Daemon proyek lama dimatikan 3 detik setelah ditinggalkan.**
   `POOLED_IDLE_REAP_MS = 3_000` (desktop/src/bun/daemon-manager.ts:87), lalu
   `#reapPooledDaemonIfIdle` mengirim `daemon.shutdown` (sekitar baris 1047).
   Akibatnya balik ke proyek = spawn (~0,2 dtk) + inisialisasi request pertama
   (~0,65 dtk) + mount/build sesi + kirim histori + render. Total 1,6-2,5 dtk.
   Saat masih hangat, sesi masih ter-mount dan jalur yang sama hanya 0,07-0,3 dtk.

2. **Histori dikirim penuh setiap switch.**
   `sessionHistory` memanggil `loadSession` dan mengembalikan seluruh `messages`
   (cli/commands/daemon-interactive.ts:1031-1060). Renderer lalu
   `buildTurnsFromMessages(dto.messages)` untuk semua pesan
   (desktop/src/mainview/store.ts:963+), tetapi hanya merender
   `TRANSCRIPT_INITIAL_WINDOW = 14` turn (desktop/src/mainview/index.ts:180).
   Biaya tumbuh linear terhadap umur sesi, bukan terhadap yang terlihat.

3. **Render 14 turn + pembacaan layout berulang.**
   `renderTranscript` membangun ulang `innerHTML` per turn yang berubah dan
   beberapa kali membaca `scrollHeight` (desktop/src/mainview/index.ts:2763+,
   `snapTranscriptToBottomNow`). Pada sesi 14 turn ini ~350 ms kerja + satu long
   task 119-122 ms; di mesin lebih lambat bisa >0,5 dtk.

4. **Tidak ada umpan balik "sedang memuat" di transkrip.**
   `setSidebarLoadingTarget` hanya menambah class `.loading` dengan
   `opacity: 0.65; cursor: progress` (desktop/src/mainview/styles.css:808-812).
   Transkrip lama tetap terlihat sampai snapshot baru siap, sehingga jeda
   1,6-2,5 dtk terasa seperti hang, bukan seperti loading.

5. **Risiko tambahan (belum terbukti di pengukuran):**
   `#withOpLock` menyerialkan `openWorkspaceAndSession`. `openSeq` hanya
   membatalkan klik yang masih antre; spawn/`session.open` yang sudah berjalan
   tidak bisa dibatalkan. Klik cepat beruntun bisa menumpuk satu spawn penuh.
   Pada uji klik cepat, klik pertama sempat di-skip (latest-wins bekerja untuk
   yang antre), jadi ini bukan penyebab utama yang terukur.

## Yang bukan penyebab utama

- **Renderer saat lintas proyek dingin**: 0 long task; main thread idle.
- **Spawn proses daemon**: hanya ~0,2 dtk dari 1,6-2,5 dtk.
- **Snapshot sesi lintas proyek**: 58 ms untuk 6 proyek (bukan 1,5 dtk).
- **Jumlah sesi sidebar (19)**: render daftar penuh tetap <20 ms.

## Opsi perbaikan (urut risiko)

### A. Jangan matikan daemon saat pindah (tuning kecil, tanpa UI)

Ganti `POOLED_IDLE_REAP_MS` 3_000 -> 12_000-20_000, atau hapus pengiriman
`daemon.shutdown` dan biarkan daemon mati sendiri lewat `--idle-timeout-ms`
(default 20 dtk). Sesi yang masih ter-mount membuat switch balik menjadi jalur
hangat.

- Dampak terukur yang diharapkan: 1,6-2,5 dtk -> 0,07-0,3 dtk untuk switch
  dalam jendela hangat.
- Batas: setelah jendela habis tetap dingin; jumlah daemon dibatasi
  `MAX_POOLED_CLIENTS = 4`.
- Perlu diukur ulang setelah patch (klik dingin vs hangat, long task, RAM).

### B. Umpan balik loading di transkrip (perubahan UI, perlu persetujuan)

Tampilkan status "Memuat sesi..." / skeleton di area transkrip dan
`aria-busy` pada panel saat switch berlangsung, lalu diganti snapshot baru.
Tidak menghilangkan 1,8 dtk, tetapi mengubah persepsi dari hang menjadi loading.
Catatan aturan repo: perubahan UI berdampak besar wajib konfirmasi pemilik.

### C. Windowing histori (perubahan protokol, dampak terbesar untuk sesi panjang)

Tambahkan parameter `limitTurns`/`tailMessages` pada `session.history` untuk
switch Desktop: kirim hanya pesan yang dibutuhkan window awal (mis. 14 turn),
sisanya saat "Tampilkan pesan sebelumnya". Ini memotong payload 1.900 pesan /
2,4 MB dan `buildTurnsFromMessages` per switch.

### D. Kurangi biaya render switch (UI, perlu persetujuan)

Opsi: render window awal lebih kecil (8 turn) lalu muat saat scroll, atau
pertahankan DOM turn yang tidak berubah antar-sesi. Target: long task
119-122 ms dan ~350 ms kerja renderer turun.

### E. Snapshot lintas proyek (prioritas rendah)

Pindahkan `#mergeCrossProjectSessions` ke Worker/async atau perbesar TTL cache.
Saat ini 58 ms; baru terasa bila proyek recent bertambah atau disk lambat.

## Rekomendasi

1. Kerjakan **A** lebih dulu (satu konstanta, tanpa UI) lalu ukur ulang dengan
   skrip `.audit/switch-audit-crossproject.mjs`. Target: switch balik dalam
   jendela hangat <300 ms.
2. Jika masih terasa "hang" pada switch dingin, kerjakan **B** agar ada
   feedback; ini perlu persetujuan karena menyentuh UI transkrip.
3. Untuk sesi panjang (histori ribuan pesan), **C** adalah perbaikan struktural
   yang paling berdampak; **D** sebagai pelengkap setelah C.

## Artefak

- `.audit/switch-audit-measure.mjs` + `.audit/switch-audit-result.json`
- `.audit/switch-audit-crossproject.mjs` + `.audit/switch-audit-crossproject.json`
- `.audit/switch-audit-profile-target.mjs` + `.audit/switch-audit-profile-target.json`
- `.audit/switch-audit-snapshot-cost.mjs`
- `.audit/switch-audit-daemon-timing.mjs`
- `.audit/switch-audit-history-cost.mjs`
- `.audit/switch-audit-dom.mjs`, `.audit/switch-audit-empty-cwd.mjs`,
  `.audit/switch-audit-rapid*.mjs`
- Log dev: `.audit/switch-audit-dev.log`

## Pendalaman fase 2 (2026-12-10, server-side)

Desktop dev dimatikan; pengukuran langsung ke daemon (`DaemonClient`) dan ke fungsi
session/repomap. Tujuannya memecah "1,6-2,5 dtk" menjadi fase yang bisa ditindak.
Semua angka di bawah dari kandidat yang sama, mesin yang sama.

### 2.1 Fase satu switch dingin (proyek `D:\Github\minicode`)

| Fase | Waktu | Catatan |
| --- | --- | --- |
| `probeDaemon` (endpoint basi) | 0,6-11,6 ms | gagal cepat, bukan biang |
| spawn + handshake daemon | **177-198 ms** | hanya ~10% dari total |
| connect | 3,4 ms | |
| `session.listAll` dingin | 16,7 ms | 2 KB |
| `workspace.meta {fast}` dingin | 61 ms | `git ls-files`, cache kosong |
| `session.history` panjang dingin | 144 ms | 1.151 KB, 1.900 pesan |
| `session.history` panjang hangat | 49 ms | halaman DB panas |
| **`session.open` pertama (mount)** | **1.953 ms** | sesi 1.900 pesan |
| `session.open` pertama (sesi 35 pesan) | **1.715-1.999 ms** | hampir sama: init, bukan histori |
| `session.history` setelah mount | 43,7 ms | |
| `workspace.meta` hangat | 4,3 ms | cache 15 dtk |
| `session.history` sesi pendek | 7,1 ms | 43 KB |

Kesimpulan: urutan biaya switch lintas proyek dingin = **mount pertama 1,7-2,0 dtk**
+ spawn 0,18 dtk + history/meta ~0,1-0,2 dtk + render. Histori sesi panjang hanya
0,14 dtk dari total; memperkecil payload histori tidak menyembuhkan "hang" lintas proyek.

### 2.2 Isi mount pertama: `[startup]` per fase

Dijalankan dengan `MINICODE_DEBUG_STARTUP=1`; fase dibaca dari `startupNotices`.

| Panggilan | Total | `kernel-session` | Fase lain |
| --- | --- | --- | --- |
| open pertama sesi 35 pesan | 1.715 ms | **1.134 ms** | ~23 ms |
| open kedua (setelah release) | 249 ms | 9 ms | ~10 ms |
| open pertama (run lain) | 1.636 ms | 973 ms | ~22 ms |
| open setelah idle 31 dtk (daemon tetap hidup) | **968 ms** | **778 ms** | ~9 ms |
| open lagi sesudahnya | 295 ms | 7 ms | ~7 ms |

`provider-layer`, `rag-layer`, `resume-*`, dan `tool-layer` semuanya 0-7 ms. Jadi
init satu kali daemon terpusat di `kernel-session` (1,1 dtk), dan **~0,78-0,85 dtk
dari `kernel-session` adalah repo map** (lihat 2.3). Sisa ~0,25 dtk per mount berada
di luar fase (bookkeeping mount/lease/jurnal); helper yang diukur terpisah semua kecil
(`loadJournal` 5 ms, `decideRecovery` 3 ms, `loadSessionMeta` 7,5 ms, `listUserTurns`
8,8 ms, `loadConfig` 2,3 ms, authority 6,7 ms).

### 2.3 Repo map: biang utama init & cliff 30 detik

| Operasi | Dingin | Hangat (proses sama) |
| --- | --- | --- |
| `buildSystemPrompt` | **823 ms** | 7,6 ms |
| `loadCompactRepoMap` | **845-848 ms** | 9,2 ms |
| `loadMemoryFiles` | 9,8 ms | - |
| `buildSystemPrompt` setelah repo map panas | 12,8 ms | - |

`buildSystemPrompt` memakai `loadCompactRepoMap` -> `loadDependencyGraph`, yang hanya
punya **memo in-process TTL 30 dtk** (`REPOMAP_MEMO_TTL_MS = 30_000`). Tidak ada cache
disk untuk jalur compact ini (berbeda dari `loadRepoMap` yang punya cache disk, tetapi
tidak dipakai jalur prompt). Konsekuensinya:

- daemon baru = graph dibangun ulang dari ±4.000 berkas -> ~0,85 dtk;
- daemon hidup pun, **remount setelah >30 dtk** membayar lagi: 968 ms vs 253 ms
  (kernel 778 ms vs 7 ms) pada sesi yang sama.

Catatan: bila sesi masih ter-mount, `session.open` tidak membangun ulang apa pun
(4,5-11 ms). Uji langsung setelah 31 dtk idle: sesi yang masih ter-mount dibuka
**6,6 ms**, sedangkan sesi yang di-release lalu dibuka ulang **1.039,9 ms**.
Jadi cliff 30 dtk hanya kena jalur remount; selama daemon hidup dan sesi tetap
ter-mount, switch balik tetap instan berapa pun lama ditinggal.

### 2.4 Mount vs sudah ter-mount

| Jalur | Waktu |
| --- | --- |
| `session.open` saat sesi masih ter-mount | **4,5-11 ms** |
| `session.open` setelah `release` (sesi 35 pesan, memo panas) | 249-295 ms |
| remount sesi 700 pesan | 378 ms |
| remount sesi 1.900 pesan | 498-556 ms |
| mount pertama sesi apa pun di daemon baru | 1.636-1.999 ms |

Artinya bahkan tanpa spawn, me-mount ulang sesi panjang tetap ~0,5 dtk; tetapi
angka itu jauh di bawah 1,6-2,0 dtk jalur dingin. Prioritas tetap menghindari
kehilangan proses (reap), bukan mengecilkan mount 0,25-0,55 dtk.

### 2.5 Biaya histori & hydrate (sesi 1.900 pesan)

| Operasi | Waktu / ukuran |
| --- | --- |
| `loadSession` (decode 1.900 pesan) | 24,8 ms |
| `listUserTurns` (78 turn) | 8,7 ms |
| `usageSummary` | 1,6 ms |
| `JSON.stringify` pesan mentah | 8,2 ms / 2.804 KB |
| `JSON.parse` pesan mentah | 5 ms |
| `session.history` payload (sanitized) | 1.151 KB |
| `hydrateFromSessionState` semua pesan | 41,5 ms (28 turn) |
| hydrate hanya 14 turn terakhir | **2,6 ms** (603 pesan / 913 KB) |

Hydrate penuh 41,5 ms bukan penyebab "hang" 1,6-2,5 dtk, tetapi jelas memboroskan:
UI hanya merender 14 turn, sementara store membangun 28 turn dari 1.900 pesan.

### 2.6 Resource & timer daemon

- RSS daemon: 50,9 MB setelah spawn; **175,7 MB setelah mount sesi pertama**;
  197,9 MB setelah sesi 1.900 pesan.
- Idle self-shutdown mengikuti `--idle-timeout-ms`: dengan 4.000 ms terukur mati
  pada 4.036 ms.
- Desktop men-spawn dengan `idleTimeoutMs = DEFAULT_AUTO_DAEMON_IDLE_MS = 20_000`
  dan tetap mengirim `daemon.shutdown` sendiri setelah `POOLED_IDLE_REAP_MS = 3_000`.
- `isDaemonIdle()` hanya melihat koneksi aktif, run berjalan, scheduler, dan
  background job; **sesi yang ter-mount tapi idle tidak menahan shutdown**.

Jadi ada **dua** timer yang membuat proyek kembali dingin: reap Desktop 3 dtk dan
idle daemon 20 dtk. Memperpanjang salah satu saja tidak cukup.

### 2.7 Akar masalah (revisi)

1. **Mount pertama di daemon baru = 1,6-2,0 dtk**, didominasi repo map 0,78-0,85 dtk
   dan sisa init kernel ~0,3 dtk. Ini yang terasa "hang", bukan render atau spawn.
2. **Reap 3 dtk + idle daemon 20 dtk** membuat mount pertama itu dibayar ulang
   hampir setiap pindah proyek. Sesi yang masih ter-mount hanya 4,5-11 ms.
3. **Memo repo map 30 dtk** menambah cliff kedua: remount pada daemon hidup setelah
   31 dtk kembali ~0,97 dtk.
4. **Remount sesi panjang** 0,5 dtk dan **render 14 turn** ~0,35 dtk tetap ada,
   tetapi keduanya lebih kecil dari biaya init di atas.
5. Histori penuh (1.900 pesan) memperbesar payload (1,15 MB), hydrate (41,5 ms), dan
   render; windowing memotong ini, bukan biaya mount/init.

### 2.8 Opsi perbaikan (revisi)

**A. Perpanjang jendela hangat (tanpa UI) - perlu keputusan anggaran memori.**
Tiga knob harus dilihat bersama:

- `POOLED_IDLE_REAP_MS` 3.000 -> 30.000-60.000 (atau hapus `daemon.shutdown` paksa);
- `idleTimeoutMs` yang dioper `#spawnDetachedDaemon` ke `ensureDaemonRunning`
  **tidak perlu dinaikkan** untuk daemon yang ditahan di pool: koneksi klien menahan
  idle shutdown (lihat 3.1.4). Timer ini hanya relevan saat tidak ada klien.
- repo map: perpanjang TTL memo atau tambah cache disk untuk jalur compact, supaya
  remount setelah 30 dtk tidak kembali 0,97 dtk.

Biaya: ~176-198 MB per daemon; `MAX_POOLED_CLIENTS = 4` berarti potensi ~0,8 GB bila
empat proyek ditahan. Ini keputusan pemilik, bukan default agent.

**A2. Buat repo map tidak berada di jalur kritis mount.** Opsi: cache disk
`loadCompactRepoMap` (dengan invalidasi aman), bangun di background setelah sesi
terbuka, atau lewati repo map saat resume dan sisipkan pada turn pertama. Ini
menurunkan mount pertama dari 1,6-2,0 dtk menjadi ~0,8 dtk tanpa menahan daemon lebih lama.

**B. Loading state transkrip (UI, perlu izin).** Tetap relevan untuk sisa 0,5-0,9 dtk
setelah A/A2; sebelumnya UI hanya opacity 0,65 pada baris sidebar.

**C. Windowing `session.history`.** Terukur: hydrate 41,5 -> 2,6 ms, pesan 1.900 -> 603,
payload mentah 2,8 -> 0,9 MB. Ini perbaikan untuk sesi panjang, bukan untuk cold switch.

**D. Render 14 turn (~350 ms pada sesi panjang).** Windowing awal 8 turn / cache DOM;
perlu izin karena menyentuh UI transkrip.

**E. `#mergeCrossProjectSessions` 58 ms.** Prioritas rendah.

### 2.9 Artefak fase 2

- `.audit/switch-audit-deep.mjs` + `.log` (fase RPC & hydrate)
- `.audit/switch-audit-open-phases.mjs` + `.log` (mount per ukuran histori)
- `.audit/switch-audit-startup-phases.mjs` + `.log` (`[startup]` pertama vs kedua)
- `.audit/switch-audit-repomap-ttl.mjs` + `.log` (cliff 31 dtk)
- `.audit/switch-audit-open-mounted.mjs` + `.log` (mounted vs remount)
- `.audit/switch-audit-mounted-ttl.mjs` + `.log` (mounted vs remount setelah 31 dtk)
- `.audit/switch-audit-prompt-cost.mjs` + 3 log (repo map / prompt)
- `.audit/switch-audit-mount-parts.mjs` + `.log` (helper mount)
- `.audit/switch-audit-daemon-lifecycle.mjs` + `.log` (RSS & idle shutdown)

## 3. Riset opsi: daemon lazy vs daemon ringan (2026-12-10)

### 3.1 Fakta baru (terukur)

1. **Daemon hidup saat boot, bukan saat run.** `boot()` di
   `desktop/src/mainview/index.ts` langsung memanggil `rpc.request.bootstrap` →
   `openWorkspaceAndSession` → `#ensureClient` → `#spawnDetachedDaemon`. Jadi premis
   "daemon baru aktif saat ada run" memang belum berlaku hari ini.
2. **Profil RSS satu proses daemon** (Windows, tasklist): spawn **51,7 MB**; setelah
   sesi 35 pesan **153,4 MB**; setelah sesi 1.900 pesan **216,7 MB**; setelah kedua
   sesi di-`session.release` **171,9 MB** (tidak kembali); reopen sesi pendek **372,3 ms**.
3. **`session.release` bukan alat hemat RAM.** RPC-nya 2,3–4,6 ms, tetapi RSS hanya
   turun 216,7 → 171,9 MB dan berhenti di situ. Yang benar-benar mengembalikan ~120 MB
   adalah mematikan proses daemon.
4. **Koneksi klien menahan idle shutdown.** Daemon dengan `--idle-timeout-ms 3000`
   tetap hidup >6 dtk selama satu klien terhubung; setelah koneksi ditutup, mati
   3,0 dtk kemudian. Artinya untuk daemon yang ditahan di `#clientPool`, hanya
   `POOLED_IDLE_REAP_MS` yang menentukan; `DEFAULT_AUTO_DAEMON_IDLE_MS` tidak akan
   mematikannya selama koneksi pool terbuka. **Koreksi untuk 2.8:** tidak perlu
   menaikkan dua timer untuk daemon yang di-pool; timer idle hanya relevan saat
   tidak ada klien (app ditutup/crash).
5. Sesi yang masih ter-mount dibuka 4,5–11 ms; remount setelah release 249–556 ms
   (memo hangat) dan 1.039 ms setelah TTL 31 dtk.

### 3.2 Evaluasi usulan "daemon jangan aktif sampai ada run"

- **Untuk boot:** setuju secara prinsip. Hemat ~52 MB dan 177–198 ms spawn.
- **Untuk pindah sesi:** tidak menolong. Untuk menampilkan sesi, Desktop memanggil
  `session.open` yang membangun kernel + system prompt. Tanpa daemon, membuka sesi
  justru = spawn + mount (1,6–2,0 dtk), lebih lambat daripada sekarang.
- Usulan ini baru bekerja bila ada **jalur baca tanpa kernel** (`session.peek`:
  `loadSession`, `listUserTurns`, usage, meta dari disk) dan mount ditunda ke run
  pertama. Itu opsi P3 di bawah.
- Efek samping: tidak ada penerima event/approval/background job saat idle. Konsisten
  dengan "belum ada run", tetapi harus jadi keputusan produk, bukan default agent.

### 3.3 "Daemon ringan" yang realistis

- Daemon kosong (belum pernah mount) **51,7 MB** adalah satu-satunya bentuk ringan
  yang terukur.
- Setelah pernah mount, RSS bertahan ~172 MB walau sesi dilepas. Jadi "daemon ringan"
  harus berarti **belum pernah mount** atau **proses dimatikan**, bukan "sesi di-unmount".
- Bentuk arsitekturnya: pisahkan control-plane (list/meta/history/peek dari disk) dari
  kernel (mount saat run). Belum ada di kode; butuh RPC + jalur state Desktop.

### 3.4 Opsi perbaikan lain, urut dampak/biaya

**P0. Warm window terbatas (tuning kecil, tanpa UI).**
- `POOLED_IDLE_REAP_MS` 3.000 → 120.000 untuk satu proyek sebelumnya;
  `MAX_POOLED_CLIENTS` 4 → 2 (atau hitung hanya daemon yang pernah mount).
- Tidak perlu menaikkan `DEFAULT_AUTO_DAEMON_IDLE_MS` untuk daemon yang di-pool
  (bukti 3.1.4); biarkan 20 dtk untuk daemon tanpa klien.
- `REPOMAP_MEMO_TTL_MS` 30 dtk → 120 dtk; `quickStamp` tetap membatalkan saat ada
  perubahan file.
- Efek: A→B→A dalam 2 menit = 4,5–11 ms + histori/render, dari 1,65–2,55 dtk.
  Biaya: ~172–216 MB per daemon yang ditahan; dua daemon ~350–430 MB.

**P1. Lazy prompt + warm background (tanpa UI, risiko sedang).**
- `createMinicodeSession` sekarang `await buildSystemPrompt`
  (`src/app/session.ts:808`). Tunda build ke turn pertama; setelah `session.open`,
  jalankan warm di background.
- Estimasi: mount 1,6–2,0 dtk → ~0,8 dtk terlihat (menghilangkan 823–848 ms repo map;
  sisa ~0,8 dtk berasal dari init proses/modul — angka turunan, bukan pengukuran
  langsung). Bila warm selesai sebelum user mengirim, first token tidak terpengaruh.
- Perlu test context/compaction yang membaca prompt sebelum turn pertama.

**P2. Cache disk compact repo map (tanpa UI).**
- `loadDependencyGraph` hanya punya memo in-process; cache disk `repomap-*.json` hanya
  dipakai `loadRepoMap` penuh, bukan jalur compact.
- Validasi cache butuh sidik isi = membaca file; yang bisa dihemat terutama build graph
  + format simbol, bukan I/O baca. Ukur dulu; jangan klaim 845 ms hilang seluruhnya.
- Alternatif: cache ekstraksi simbol per file (hash file) agar file tak berubah tidak
  di-parse ulang. Perlu invalidasi yang aman.

**P3. `session.peek` + daemon on-demand (usulan owner, versi lengkap).**
- Boot tanpa daemon; sidebar/transkrip dari disk; spawn + mount saat prompt pertama
  (atau prefetch setelah beberapa detik idle).
- Efek: boot tanpa 52 MB + spawn; buka untuk baca ~`loadSession` 25 ms + hydrate/render.
  Run pertama tetap membayar mount 1,6–2,0 dtk kecuali prefetch.
- Biaya: RPC baru, jalur state Desktop, semantik live/approval/lease saat belum mount.
  Pekerjaan menengah-besar; perlu izin karena mengubah alur boot.

**P4. Satu daemon lintas workspace / kernel in-process.**
- Tidak disarankan sekarang: discovery/lease/config/LSP per-cwd, dan in-process
  memutus model ownership CLI↔Desktop. Ini bukan tuning.

### 3.5 Rekomendasi

- Mulai **P0 (bounded) lalu P1**. Itu menjawab keluhan pindah sesi tanpa membongkar
  protokol dan tanpa menyentuh UI.
- Kalau target utamanya "tidak ada daemon saat idle" (RAM/baterai), **P3** adalah
  jawaban yang benar; tetapi efeknya pada latensi run pertama baru hilang bila P1/P2 ikut.
- Urutan ukur: P0 saja → ukur ulang `.audit/switch-audit-crossproject.mjs`; lalu P1 →
  ukur mount; baru putuskan P3. Jangan mulai dari P4.

### 3.6 Artefak

- `.audit/switch-audit-release-rss.mjs` + `.log` (RSS sebelum/sesudah `session.release`)
- `.audit/switch-audit-idle-connection.mjs` + `.log` (koneksi klien vs idle shutdown)

## 4. Implementasi P0/P1 (2026-12-10)

### 4.1 Perubahan

- `desktop/src/bun/daemon-manager.ts`: `POOLED_IDLE_REAP_MS` 3.000 → 120.000;
  `MAX_POOLED_CLIENTS` 4 → 2. Timer idle daemon tidak diubah karena koneksi pool
  sudah menahannya (3.1.4).
- `src/repo/repomap.ts`: `REPOMAP_MEMO_TTL_MS` 30.000 → 120.000. `quickStamp` tetap
  membatalkan memo saat berkas sampel atau `.git/index` berubah.
- `src/policy/context.ts`: opsi `includeRepoMap: false` untuk build cepat; cache
  section dipisah agar warm penuh tidak memakai hasil cepat.
- `src/app/session.ts`: mount memakai build cepat tanpa repo map; `warmSystemPrompt()`
  jalan di latar; `run()` menunggu warm sebelum admission/turn pertama; cache hint
  live dibuang setelah prompt penuh siap. Abort saat warm dicatat lewat `abortSeq`
  agar tombol stop tidak kalah race dan turn tidak tetap jalan.
- Test: `test/context-audit.test.ts` (fast vs full) dan
  `test/lazy-system-prompt.test.ts` (system wire turn pertama memuat repo map;
  abort saat warm tidak menghasilkan request).

### 4.2 Hasil ukur

- Mount pertama sesi 35 pesan: **1.783,2 → 867,1 ms** (run yang sama,
  `.audit/switch-audit-open-phases-p1.log`).
- Remount setelah 31 dtk: **1.039,9 → 130,6 ms**
  (`.audit/switch-audit-mounted-ttl-p0.log`).
- Test membuktikan prompt penuh tetap sampai ke wire pada turn pertama, jadi
  penundaan hanya memindahkan biaya, bukan menghilangkan repo map.

### 4.3 Verifikasi

- `bun x tsc --noEmit`: bersih.
- `bun test test/repomap.test.ts desktop/test/daemon-manager.test.ts`: 20 pass.
- `bun test test/context-audit.test.ts test/dep-graph.test.ts test/instruction-trust.test.ts`: 42 pass.
- `bun test test/lazy-system-prompt.test.ts test/work-mode-prompt.test.ts`: 9 pass.
- `bun test test/agent-contract.test.ts test/context-guard-graceful.test.ts test/harness-capacity-prompt.test.ts test/runtime-bounds.test.ts`: 39 pass.
- Belum ada gate/commit; tidak ada perubahan UI.

### 4.4 Catatan

- Kalau user mengirim turn saat warm belum selesai, turn pertama menunggu sisa
  warm (maks ~0,8 dtk di repo ini). Ini disengaja agar prompt pertama tetap penuh.
- Pool maks 2 berarti proyek aktif + satu sebelumnya; proyek ketiga memicu evict
  dan daemon lama keluar lewat idle timeout bila tidak ada kerja aktif.
- P2 (cache disk compact) sudah dikerjakan; P3 (`session.peek`) belum.

## 5. Implementasi P2: cache disk compact repo map (2026-12-10)

### 5.1 Pecahan biaya cold

`.audit/switch-audit-repomap-breakdown.mjs` pada repo ini:

- `git ls-files`: 53,3 ms (995 berkas)
- baca isi 986 berkas: 127,4 ms
- `buildDependencyGraphFromContents`: **663,0 ms**
- format compact: 1,8 ms
- stat semua berkas (validasi cache): 8,2 ms

Biang biayanya build graph, bukan baca file. Karena itu cache yang tepat adalah
**peta compact jadi** yang divalidasi murah, bukan cache isi berkas.

### 5.2 Desain

- `src/repo/repomap.ts`: `loadCompactRepoMap` mencoba memo in-process dulu, lalu
  cache disk `~/.minicode/repomap-compact-<hash(cwd)>.json`.
- Validasi memakai stat semua berkas sumber (`path`, `size`, `mtimeMs`, `ctimeMs`);
  tidak membaca isi. TTL cache 30 menit. Prefix `repomap-` ikut dipangkas
  `pruneRepomapCache`.
- Cache menyimpan peta cap penuh; permintaan cap lebih kecil dipotong di batas
  baris (`clampCompactMap`) tanpa membangun ulang graph.
- Cache tidak ditulis untuk folder temporer (aturan `shouldPersistDiskCache` yang
  sudah ada).

### 5.3 Hasil ukur

`.audit/switch-audit-compact-cache.mjs` dengan memo in-process dibuang:

- cold build: **898,2 ms**
- hit cache disk: **73,0 ms** (12,3× lebih murah)
- hit cache dengan cap 1.200: **76,7 ms**, peta sama untuk cap penuh.

### 5.4 Verifikasi

- `bun x tsc --noEmit`: bersih.
- `bun test test/repomap.test.ts test/context-audit.test.ts test/dep-graph.test.ts test/lazy-system-prompt.test.ts`: 38 pass.
- Test baru membuktikan cache dipakai lintas memo (stamp `at` tidak berubah) dan
  invalid saat isi berkas berubah (`ALPHA_SYMBOL` → `BETA_SYMBOL`).

### 5.5 Batasan

- Validasi berbasis stat tidak mendeteksi perubahan isi adversarial yang
  mempertahankan size/mtime/ctime; peta tetap ditandai untrusted DATA dan TTL
  30 menit membatasi usia. Cache berada di home operator, bukan di repo.
- Warm masih menjalankan `git ls-files` (±53 ms); itu bagian terkecil dan tetap
  perlu untuk daftar berkas.

## Batasan

- Diukur di satu mesin (Windows, disk D:) dengan 19 sesi / 6 proyek.
- Viewport diemulasikan via CDP 1280x900, bukan resize jendela native.
- Belum ada patch produk; belum ada gate/commit.
