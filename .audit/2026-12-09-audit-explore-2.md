# Audit Explore 2 — 2026-12-09 (temuan baru, non-duplikat)

Status: audit, belum diperbaiki. Putaran kedua, fokus area yang belum tergali. Semua temuan di bawah **tidak** ada di `2026-12-09-audit-mendalam.md`, `-total.md`, `-ui-ux-desktop.md`, `-ui-ux-cli.md`, atau `-performa-arsitektur.md`.
Metode: 4 klaster eksplorasi + verifikasi baris kode langsung. Verdict: CONFIRMED / NUANCED / SUSPECTED.

## Koreksi audit sebelumnya
- **C5 "onController dead" partially wrong.** `onController` ternyata di-wire di `cli/setup.ts:2155-2157`, dan `noteTurnCompleted()` dipanggil di `cli/setup.ts:3071`. Yang benar-benar dead hanya re-enable thrash 3-turn (`compaction.ts:701-712`) — hook-nya hidup. Perbaiki kesimpulan di audit mendalam.

---

## 1. Desktop — security / updater / WebView

### D1 — cwd dari renderer melewati model tiket host — CONFIRMED (medium)
- `desktop/src/bun/index.ts:218-219` (`bootstrap: cwd: params?.cwd ?? daemon.cwd`) dan `:273-285` (`openWorkspace: cwd: params.cwd`) memakai path apa pun dari view; `daemon-manager.ts:1775` langsung mem-root sesi daemon di sana.
- Ironi: root *tambahan* dijaga tiket native-picker sekali-pakai (`index.ts:225-244`, `workspace-grants.ts`), attachment dijaga tiket terikat sesi — tetapi `cwd` utama justru satu-satunya input path tanpa otorisasi host.
- Caller sekarang mengirim nilai recent-list/state (`mainview/index.ts:1616, 3663, 4249`), tetapi tak ada penegakan host-side. Dampak: renderer yang terkompromi/XRSS bisa membuka workspace arbitrary, termasuk path dengan data sensitif.

### D2 — Teardown update tanpa rollback — CONFIRMED mekanisme (medium)
- `desktop/src/bun/index.ts:130` await `daemon.prepareForAppUpdate()` sebelum `Updater.applyUpdate()`.
- Helper `daemon-manager.ts:2716-2771` memutus koneksi, mengirim `daemon.shutdown` ke cwd sekarang + semua cwd tersentuh + semua recent workspace (`2729-2731`), lalu force-kill sisanya.
- Jika `applyUpdate()` throw, catch memanggil `cancelAppUpdatePreparation()` (`2707-2710`) yang hanya membalik flag; tak ada restart daemon, tak ada resubscribe, turn yang berjalan di semua proyek hilang, sementara UI meng-arm tombol lagi sebagai "available" (`index.ts:140-147`).
- Dampak: update gagal = kehilangan sesi/turn di banyak workspace sekaligus.

### D3 — Windows pre-swap kill tidak graceful & filter path terlalu lebar — CONFIRMED mekanisme, dampak suspected
- `win-update-locks.ts:144-154` kill via `process.kill(pid, "SIGTERM")`; di Windows itu TerminateProcess — tanpa handler, tanpa flush SQLite/journal, tanpa cleanup turn-marker.
- Filter hanya memastikan image path di dalam `<app>` (`:120-127`), sehingga daemon Desktop window/workspace lain, atau proses user lain yang kebetulan tinggal di folder app, bisa terkena.
- Dampak: update bisa membunuh pekerjaan yang sedang menulis state; potensi korupsi/kehilangan turn.

### D4 — CSP longgar: `worker-src`/`form-action` tidak dibatasi — CONFIRMED (medium)
- `desktop/src/mainview/index.html:8`: `default-src 'self' data: blob:` tanpa `worker-src`/`frame-src`/`form-action`.
- Karena `worker-src` fallback ke `default-src` (bukan `script-src`), Worker dari `blob:`/`data:` tetap bisa dibuat walau `script-src 'self'`; form bisa POST ke origin mana pun.
- Dampak: batas CSP yang diiklankan lebih lemah dari yang terlihat; jalur eksekusi/kebocoran tambahan bila ada HTML injection.

### D5 — WebView `sandbox:false` + tanpa navigation guard — CONFIRMED (medium)
- `desktop/src/bun/index.ts:365` membuat window `sandbox: false`; hanya handler resize/move/close (`415-420`), tidak ada `will-navigate`/`setWindowOpenHandler`.
- CSP tidak punya `navigate-to`/`frame-ancestors`.
- Dampak: `<a href>`, `location.href`, atau URL yang di-drop bisa mengganti view tepercaya di window yang sama; tidak ada lapisan kedua.

### D6 — Link eksternal menerima http/private host tanpa konfirmasi — CONFIRMED (low)
- `daemon-manager.ts:618-625` `isAllowedExternalUrl` menerima `http:` ke host mana pun, termasuk localhost/private IP.
- Markdown membuka link sekali klik tanpa konfirmasi (`markdown.ts:233` → `index.ts:4812`).
- Dampak: link buatan model bisa menggerakkan browser user ke URL admin lokal/plaintext.

### D7 — Notice kegagalan update hilang sebelum renderer ada — CONFIRMED (low)
- `desktop/src/bun/index.ts:33-39` menyimpan transaction id "reported" sebelum renderer ada/ack; quit/crash sebelum `getUpdateStatus` pertama menghapus notice permanen.

---

## 2. Context / Budget / Telemetry

### K1 — Drift akuntansi biaya kompaksi — CONFIRMED
- `src/policy/usage.ts:528-530` menambahkan snapshot penuh sekali; tetapi attempt gagal dan ringkasan gagal validasi tidak pernah di-emit.
- Satu panggilan kompaksi bisa memakai sampai ~6 attempt × 180 dtk token berbayar, yang tercatat hanya attempt terakhir yang sukses.
- Dampak: budget/cost undercount; `--budget` bisa terlambat berhenti.

### K2 — Proyeksi bisa basi namun tetap divalidasi CURRENT — CONFIRMED mekanisme, dampak suspected
- `src/session/persistence.ts:4069-4133` (`shrinkThreadHistory`) menomori ulang seq 0..N-1 dan hanya menghapus `history_projections`, bukan `history_summaries`.
- Produsen memakai `coveredSeq` lama tanpa membuktikan baris ke-0 masih sama; `buildProjectionInTxn` (`3912-3920`) mengambil anchor dari baris batas saat ini.
- Dampak: ringkasan lama bisa dipasang ke rentang baris berbeda dan tetap lolos sebagai CURRENT, bukan STALE — konteks salah tanpa alarm.

### K3 — Tangga eskalasi bisa melompat di atas total — CONFIRMED aritmetika
- `src/app/session.ts:1946` memakai `fixedTokens` dari error fixpoint; `loop.ts:218` mengisinya dengan total token, bukan fixed context token (lihat audit mendalam C7).
- `nextLadderStep` (`context-escalation.ts:28`) memilih rung di atas nilai itu; tidak ada de-eskalasi selain `clampContextWindow` saat provider menolak; tidak ada batas laju per sesi.
- Dampak: jendela bisa naik terlalu tinggi (biaya/kompaksi) atau berosilasi; bergantung inflasi kalibrasi.

### K4 — Guard identity menerima frontier terbalik — CONFIRMED
- `src/session/context-identity.ts:277-292` `isContextIdentity` hanya memvalidasi angka ≥0; tidak memeriksa `baseSeq <= headSeq`.
- `createContextIdentity` memang melempar untuk inversi (`172-173`), tetapi data JSON/durable yang lolos guard bisa dibandingkan sebagai EQUAL secara struktural mustahil.
- Dampak: rekonsiliasi/proyeksi bisa menerima identitas yang tidak pernah sah.

### K5 — Instrumentasi perf off-by-default, latch import, exit-only, tanpa agregasi — CONFIRMED
- `src/lib/perf-debug.ts:6` `ENABLED` dibaca sekali saat import dari `MINICODE_DEBUG_PERF=1`; `perfCount` no-op O(1) saat off (`28-47`).
- `perfSnapshot` (`57-63`) hanya count/total/max/lastN — p50/p95 dihitung terpisah dan tak masuk snapshot; laporan hanya saat exit eksplisit.
- Dampak: audit performa produksi buta kecuali env disetel sebelum start; tidak ada telemetry berkelanjutan.

### K6 — Probe kapasitas endpoint tanpa pemanggil produksi — CONFIRMED
- `src/policy/context-escalation.ts:138` berisi unit `context-capacity-probe`; grep `src/` tak menemukan pemanggil produksi.
- Dampak: klaim "eskalasi hanya dari bukti kapasitas" tidak berlaku runtime; eskalasi praktis dari error overflow.

---

## 3. CLI / ACP

### L1 — `sessions purge` bisa diam-diam memurge DB global — CONFIRMED (medium)
- `cli/commands/sessions.ts:171-181`: `localPath = <cwd>/.minicode/sessions.db`; jika tidak ada, jatuh ke `<home>/.minicode/sessions.db` dan `mkdirSync` global.
- Tidak ada peringatan bahwa scope berpindah; user di repo tanpa `.minicode` mengira memurge sesi lokal, ternyata global.
- Dampak: penghapusan sesi di luar niat, plus efek samping membuat direktori global.

### L2 — ACP mewarisi WorkMode dari env proses — CONFIRMED (medium/security-shaped)
- `cli/commands/acp.ts:142-145`: `p.workMode === undefined` → `resolveWorkModeFlag(() => undefined).workMode`; getter selalu undefined, jadi `resolveWorkModeFlag` membaca `process.env.MINICODE_WORK_MODE` (`cli/args.ts:293`).
- Dampak: klien ACP yang tidak mengirim `workMode` bisa mendapat BUILD karena env server, bukan default DISCUSS yang aman. Perilaku bergantung lingkungan, bukan protokol.

---

## 4. Task / Scheduler

### T1 — Capacity "live" + continuity HOLD bisa memblokir sesi permanen — CONFIRMED mekanisme, dampak perlu repro
- Predikat kapasitas `store.ts:649-657`: task lain dihitung live bila `execution_owner='scheduler'`, `status='IN_PROGRESS'`, `exec_generation>0`, dan `attempt_generation IS NULL OR attempt_generation < exec_generation`.
- `classifyContinuity` (`continuity.ts:132-154`) mengembalikan HOLD untuk `resume-missing:*` atau REQUIRES_VERIFIER untuk retry-safety tak terbukti; record durable tidak disentuh.
- Jika task crash meninggalkan IN_PROGRESS dengan attempt_generation belum maju dan continuity HOLD, ia tetap "live" dan memenuhi capacity predicate; task PENDING berikutnya tak bisa diklaim (`claimTask` exclusive) sampai ada rekonsiliasi yang berhasil.
- Dampak: sesi bisa macet permanen pada satu task yang tak bisa direkonsiliasi; bukan sekadar satu task gagal.

### T2 — Lease renewal: error SQLite transien = kehilangan otoritas permanen — CONFIRMED
- `src/task/scheduler.ts:383-399`: interval renew; `catch { this.loseAuthority() }` untuk SQLITE_BUSY/IOERR.
- `loseAuthority` (`417-423`) menandai authorityLost, cancel active, disposeSelf.
- Dampak: satu DB busy transien mematikan scheduler sampai start ulang; bukan retry.

### T3 — Trigger drain cap 2 bisa menahan badai trigger — CONFIRMED (low)
- `src/task/trigger.ts:89` max drain default 2; `drain` (`195-219`) membatasi siklus per pemicu, sisanya `COALESCED`/pending.
- Dampak: burst event saat scheduler lambat bisa tertahan/dikoalesensi; bukan bug fatal, tapi throughput.

### T4 — Bump incarnation non-atomik — CONFIRMED
- `store.ts:895-901`: `next = getSessionIncarnation()+1`, lalu upsert. Dua proses bersamaan bisa membaca nilai sama dan menulis nilai sama.
- Dampak: fence durable 6Q melemah pada deletion/recreate konkuren; eksekusi basi bisa lolos dari guard incarnation.

### T5 — Adopsi mewarisi completion marker lintas sesi — SUSPECTED
- `src/session/cross-session-adoption.ts:148-231` memindahkan otoritas task dari sesi sumber ke target; tidak ada pembersihan eksplisit marker attempt/completion saat transfer (payload transfer di `transferTaskAuthority`).
- Dampak: task yang diadopsi bisa membawa marker "attempt sudah selesai" dari sesi lama, sehingga target menganggapnya sudah diverifikasi/tertahan. Perlu repro.

### T6 — Evidence truncation writer/reader tidak konsisten — SUSPECTED (low)
- `store.ts:432` `patchTask` memotong evidence `slice(0, MAX_EVIDENCE)` (menyimpan yang tertua), `completeTaskVerification` menyimpan terbaru `slice(-(MAX_EVIDENCE-1))` (`505`), sedangkan CLI membaca `slice(-10)` (`cli/commands/openwork.ts:619`) — writer menyimpan tertua, reader mengasumsikan terbaru.
- Dampak: evidence terbaru bisa hilang dari tampilan setelah truncation.

---

## Ringkasan prioritas putaran 2
1. Desktop updater/security: D2 (teardown tanpa rollback), D3 (kill Windows), D5 (navigation), D1 (cwd bypass).
2. Task starvation/lease: T1, T2, T4.
3. Context correctness: K1, K2, K3, K4.
4. CLI scope/env: L1, L2.
5. Sisanya: D4/D6/D7, K5/K6, T3/T5/T6.
