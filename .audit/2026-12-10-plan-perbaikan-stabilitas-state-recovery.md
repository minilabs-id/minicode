# Plan eksekusi perbaikan stabilitas state & recovery Desktop — 2026-12-10

Dasar: [audit stabilitas state & recovery Desktop](2026-12-07-audit-stabilitas-state-recovery-desktop.md).
Status evaluasi: keempat temuan masih valid pada kode terkini (line diverifikasi ulang sebelum plan).

## Evaluasi temuan

1. **P1 Prompt hilang saat daemon putus** — valid. `recoverPromptAfterTerminalTurn` hanya dipicu event terminal; jalur `daemonStatus`/`markDaemonDisconnectedInStore` tidak memulihkan prompt recovery yang belum `restored`.
2. **P2 Submit ambigu tanpa idempotency** — valid. `turn.submit` tidak punya key; daemon hanya punya guard `submittingSids` (mencegah race in-flight, bukan duplikasi lintas-retry).
3. **P2 Stop tertunda hilang** — valid. `pendingStopAfterSubmitSid` dibersihkan saat submit sukses tanpa cek ulang bila run belum `RUNNING`.
4. **P2 Reconnect mentok** — valid. Batas keras `#reconnectAttempts < 2`, tanpa backoff, tanpa umpan balik saat menyerah.

## Keputusan desain

- **Idempotency (fix 2)**: key opsional `idempotencyKey` pada `turn.submit` dan RPC `submitPrompt`. Daemon menyimpan map `key → hasil` (TTL 10 menit, cap 64 entri) dan mengembalikan `deduplicated:true` tanpa memulai turn kedua. Renderer membuat key unik per logical submit, tetapi **memakai ulang key yang sama untuk retry submit yang ambigu** (catch jaringan) dengan sid+prompt identik dalam TTL. Skenario "daemon sudah accept tapi respons hilang" → retry di-dedup; skenario "user kirim prompt sama setelah turn selesai" → key baru, tidak salah dedup.
- **Pemulihan prompt (fix 1)**: fungsi baru `recoverPromptsAfterDaemonLoss()` dipanggil di handler `daemonStatus` saat transisi `RUNNING → disconnected`. Logika pemulihan disamakan dengan jalur terminal (restore prompt+steer+attachments, banner retry, hapus turn tanpa visible work), dengan guard `restored` agar tidak dobel saat replay reconnect. Interaksi bagus dengan dedup: bila putusnya keliru (turn sebenarnya jalan), retry submit di-dedup daemon.
- **Stop tertunda (fix 3)**: ganti konsumsi sekali-tembak dengan penjadwalan ulang (poll 400 ms, TTL 15 s): begitu run terlihat `RUNNING` → kirim stop; bila TTL habis tanpa run muncul → toast peringatan agar user tahu stop tidak terkirim.
- **Reconnect (fix 4)**: batas dinaikkan jadi 5 dengan backoff eksponensial (250 ms ×2, cap 10 s) dan reset hitungan setelah jeda >10 menit. Saat menyerah, flag `reconnectExhausted` dikirim lewat `daemonStatus` dan renderer menampilkan toast dengan instruksi pemulihan manual.

## Urutan eksekusi

1. Daemon: idempotency `turn.submit` (`cli/commands/daemon-interactive.ts`) + test.
2. RPC/daemon-manager: teruskan `idempotencyKey` (`desktop/src/shared/rpc.ts`, `desktop/src/bun/daemon-manager.ts`), tambah `reconnectExhausted` di `DesktopDaemonInfo` + backoff reconnect.
3. Renderer: key submit + reuse ambigu (`desktop/src/mainview/index.ts`), `recoverPromptsAfterDaemonLoss`, stop tertunda berjadwal, toast reconnect-exhausted.
4. Verifikasi: test terarah daemon, typecheck Desktop, test Desktop yang ada.

## Pagar verifikasi

- Test daemon: submit key sama → `deduplicated:true`, tidak ada turn kedua; submit key berbeda setelah selesai → diterima.
- `desktop`: `bun x tsc --noEmit` + `bun test` suite yang ada tetap lulus.
- Tidak ada perubahan pada berkas yang sudah dimodifikasi sesi lain di luar blok yang disentuh fix ini.

## Hasil eksekusi (2026-12-10)

Keempat perbaikan terpasang:

1. **Idempotency** — `turn.submit` menerima `idempotencyKey` opsional (`cli/commands/daemon-interactive.ts`: map TTL 10 menit, cap 64, dedup sebelum cek running). RPC `submitPrompt` meneruskan key (`desktop/src/shared/rpc.ts`, `desktop/src/bun/daemon-manager.ts`); submit ter-dedup tidak menduplikasi histori prompt lokal. Renderer (`desktop/src/mainview/index.ts`) membuat key per logical submit dan memakai ulang key untuk retry submit ambigu (catch jaringan) dengan sid+prompt identik dalam TTL, di `submitComposer` maupun `submitDirectPromptText`.
2. **Pemulihan prompt saat daemon putus** — `recoverPromptsAfterDaemonLoss()` dipanggil dari handler `daemonStatus` pada transisi `RUNNING → disconnected`: mengembalikan prompt+steer+attachments ke composer, banner retry, menghapus turn tanpa visible work; guard `restored` mencegah dobel saat replay reconnect. Interaksi dengan dedup: retry setelah putusnya keliru tidak menduplikasi turn.
3. **Stop tertunda** — `schedulePendingStopFlush()` mem-pol run tiap 400 ms hingga 15 s: kirim stop saat run terlihat `RUNNING`, diam saat run berakhir cepat, toast peringatan bila TTL habis tanpa run.
4. **Reconnect** — batas 5 percobaan dengan backoff eksponensial (250 ms ×2, cap 10 s), reset hitungan setelah jeda >10 menit; saat menyerah, `reconnectExhausted` dikirim via `daemonStatus` dan renderer menampilkan toast dengan instruksi pemulihan manual.

Verifikasi:

- `bun test test/daemon-interactive.test.ts -t idempotencyKey`: 1 pass (10 assertion) — dedup key sama tanpa turn kedua, key baru diterima, tanpa key tetap kompatibel.
- `bun test test/daemon-interactive.test.ts`: 13 pass, 0 fail.
- `desktop`: `bun x tsc --noEmit` lulus; `bun test test`: 69 pass, 0 fail, 1070 assertion.
- Root `bun x tsc --noEmit`: lulus.

Batas: `recoverPromptsAfterDaemonLoss`, `schedulePendingStopFlush`, dan toast reconnect-exhausted berada di renderer yang belum punya harness WebView end-to-end; perubahan tervalidasi lewat typecheck dan suite store/daemon-manager, bukan interaksi UI live. Skenario reconnect-exhausted (5 putus beruntun) belum punya test fault-injection.
