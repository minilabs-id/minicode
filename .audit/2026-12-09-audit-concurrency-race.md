# Audit Putaran 5 — Concurrency / Race / Cancellation (2026-12-09)

Cakupan: `cli/daemon-tui-session.ts`, `cli/commands/daemon-interactive.ts`,
`cli/tui.ts`, `desktop/src/mainview/index.ts`, `src/daemon/approvals.ts`,
`src/daemon/store.ts`, `src/task/scheduler.ts`.
Titik mulai: F3 putaran 4 (rollback `mode.set`).

Baseline: `bun x tsc --noEmit` bersih; `test/daemon-interactive.test.ts` +
`test/daemon-tui-session.test.ts` (20 pass), `test/work-mode-runtime.test.ts` +
`desktop/test/desktop-store.test.ts` (65 pass). Tidak ada gate penuh.

## Temuan baru

### W1 — Broadcast `session_state` non-RUNNING menyelesaikan turn yang masih berjalan (sedang)
`cli/daemon-tui-session.ts:1013-1034` menyelesaikan turn bila
`(prevStatus === "RUNNING" || activeTurnWaiter !== null) && liveRunState.status !== "RUNNING"`.
Kondisi kedua memakai **keberadaan waiter**, bukan kecocokan `runId`.
`liveRunState` ditimpa `applyLiveSummary` dari `live.runState` (`:762-767`).

Urutan yang merusak:
1. TUI mengirim `turn.submit` (waiter dipasang lebih dulu, `:1562-1573`).
2. Sebelum daemon menandai RUNNING (`turn.started`), klien lain yang menempel
   memicu broadcast `session_state` — `mode.set`, `model.set`,
   `setWorkspaceRoots`, `openSession` semuanya memanggil `broadcastSessionState`
   (`cli/commands/daemon-interactive.ts:791, 1088-1092, 1204, 1258, 1295`).
   Ringkasan saat itu masih `runState` non-RUNNING.
3. TUI melihat waiter ≠ null + status non-RUNNING → `settleTurnLifecycle`
   (`:556-581`) me-resolve turn sebagai **COMPLETED** padahal daemon baru mulai.

Akibat: composer terbuka dan transkrip menandai turn selesai; submit berikutnya
ditolak daemon dengan `RUN_TERMINAL` (`daemon-interactive.ts:1112-1119`), jadi
user melihat "selesai lalu tiba-tiba sibuk". Jendela sempit tetapi nyata pada
daemon remote/slow. Di TUI tunggal Shift+Tab ditahan saat busy
(`src/ui/tui/app.ts:1489, 1541`), jadi pemicunya klien kedua atau `/mode`
sebelum turn benar-benar start.
Saran: simpan `runId` turn yang di-submit dan settle hanya bila broadcast
terminal membawa `runId` yang sama (atau abaikan broadcast selama belum ada
`turn.started`). Belum ada test untuk urutan ini.

### W2 — Rollback `mode.set` menimpa nilai otoritatif yang lebih baru (sedang)
`cli/daemon-tui-session.ts:1420-1475`: nilai optimistis lalu `= prev` pada
penolakan **atau** kegagalan transport. Tiga bentuk kerusakan:
1. T1 `auto→ask` (prev `auto`) masih in-flight; broadcast klien lain membawa
   `unrestricted`; T1 gagal → rollback menulis `auto`, menimpa kebenaran yang
   lebih baru. Tak ada broadcast susulan untuk memperbaikinya sampai event
   berikutnya.
2. Transport gagal setelah daemon **sudah** menerapkan: UI kembali ke `prev`
   selamanya (sampai resync) sementara daemon memakai mode baru.
3. `client.closed` (`:1455-1458`) mengembalikan `prev` tanpa toast — user
   menekan Shift+Tab dan tak melihat apa pun terjadi.
Saran: jangan rollback buta; pada kegagalan, minta ulang ringkasan live
(`session.open`) atau bawa `epoch`/nomor urut per sumbu dan tolak rollback basi.
Test `desktop/test/desktop-store.test.ts` mengunci pemisahan sumbu, bukan
urutan ini.

### W3 — Jawaban approval/ask yang gagal terkirim hilang diam-diam (sedang-rendah)
`cli/daemon-tui-session.ts:688-706` dan `:723-734`: `approval.decide` /
`approval.allowAlways` / `ask.answer` di-`await` dengan `.catch(() => {})`,
lalu modal dihapus dari `openApprovalModals`. Bila pengiriman gagal (klien
menutup, refusal), tidak ada modal maupun toast; baris broker tetap `pending`
sampai TTL 60 dtk (`src/daemon/approvals.ts:38, DEFAULT_TTL_MS`) sehingga tool
tertahan sampai kedaluwarsa. Saran: pada kegagalan, tampilkan notice dan
biarkan baris approval terlihat (jangan hapus dari map sebelum ack).

### W4 — `steer` melaporkan sukses walau teks hilang (rendah)
`cli/daemon-tui-session.ts:1493-1502`: `steer` mengembalikan `true` bila
RUNNING, lalu `client.interactive("turn.steer", …).catch(() => {})`. Refusal
daemon atau putus koneksi = teks user hilang tanpa tanda, dan sengaja tidak
di-echo. Bandingkan `runPromptWithVerify` yang menampilkan refusal.

### W5 — `mode.set` tidak memakai kunci sesi yang sama dengan siklus buka/tutup (rendah)
`openSession`/`releaseSession` memakai `withSessionLock`
(`daemon-interactive.ts:737, 913`), `mode.set` tidak (`:1160-1205`). Mode bisa
diterapkan dan di-broadcast untuk sesi yang sedang dilepas/evict; efeknya
kebanyakan kosmetik (broadcast sesi yang segera hilang), tetapi memperbesar
peluang W1 pada klien lain.

## Diperiksa dan bersih (bukan temuan)

- `transitionApproval` memakai transaksi `IMMEDIATE` baca-cek-tulis
  (`src/daemon/store.ts:218-241`): dua klien accept/deny bersamaan tidak bisa
  sama-sama menang; yang kalah menerima `APPROVAL_INVALID_STATE`. Broker juga
  fail-closed pada abort/expiry/record gagal (`src/daemon/approvals.ts`).
- Renewal lease scheduler sudah dibungkus `try/catch` (`src/task/scheduler.ts:383-402`)
  — P0-8 audit 2026-11-26 sudah tertutup; `stop()`/`disposeSelf()` melepas
  otoritas dengan urutan cancel-sebelum-release.
- Siklus klaim scheduler serial per instance (`cycle()` menunggu cycle aktif)
  dan `claimTask(exclusive: true)` atomik.
- Guard epoch di `openSessionFromSidebar`/`openWorkspaceProject`/`startNewSession`
  (`desktop/src/mainview/index.ts:1611, 2134, 3247`) konsisten: hasil switch
  yang sudah superseded tidak diterapkan.

## Catatan konsistensi dengan putaran sebelumnya

W2 memperluas F3 putaran 4; W1/W3/W4/W5 baru. Race TUI lama (enqueue prompt,
re-entrant `runTurn`, background job tertahan modal) sudah tercatat di
`2026-11-26-audit-stabilitas-performa-hang.md` P1-14 dan tidak dihitung ulang.

## Prioritas tindak lanjut

1. W1 — test regresi urutan `turn.submit` + `session_state` non-RUNNING, lalu
   kunci settle pada `runId`.
2. W2 — ganti rollback dengan resync ringkasan live.
3. W3/W4 — jangan telan kegagalan ack approval/steer; beri notice.
