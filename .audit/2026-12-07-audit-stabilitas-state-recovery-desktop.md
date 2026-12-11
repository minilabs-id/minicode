# Audit stabilitas state & recovery Desktop — 2026-12-07

Tanggal: 2026-12-07
Lingkup: `desktop/src` (renderer `mainview/`, host `bun/`), store/recovery prompt, dan test terkait. Melengkapi [audit stabilitas UI/UX Desktop](2026-12-07-audit-stabilitas-ui-ux-desktop.md) dengan fokus jalur state macet, duplikasi efek, dan pemulihan setelah gangguan. Audit ini statis: tidak ada aplikasi, daemon, atau test yang dijalankan.

## Ringkasan

Jalur submit/stop dan streaming utama terbukti cukup tangguh (guard di-reset di `finally`, eskalasi stop dengan rekonsiliasi, reducer replay terurut). Namun audit menemukan empat celah pemulihan yang terkonfirmasi dari kode: prompt user hilang saat daemon mati di tengah turn, submit ambigu tanpa idempotency key berisiko duplikat turn, stop yang diminta saat submit in-flight bisa hilang tanpa umpan balik, dan reconnect otomatis daemon berhenti permanen setelah dua percobaan.

## Temuan

### P1 — Prompt user hilang saat daemon mati di tengah turn

**Bukti.** Pemulihan prompt (`recoverPromptAfterTerminalTurn`, [index.ts:3077](../desktop/src/mainview/index.ts#L3077)) hanya dipicu event domain terminal `turn.completed|failed|cancelled` ([index.ts:697–703](../desktop/src/mainview/index.ts#L697)). Saat daemon mati mendadak, tidak ada event terminal yang datang: `markDaemonDisconnectedInStore` ([store.ts:1632–1657](../desktop/src/mainview/store.ts#L1632)) hanya mengubah run jadi `INTERRUPTED` dan turn `running` jadi `cancelled` di store, tapi tidak memanggil pemulihan prompt. Handler `daemonStatus` di renderer ([index.ts:661–677](../desktop/src/mainview/index.ts#L661)) hanya re-render dan menampilkan toast bila `alive:false`. Bandingkan dengan submit yang gagal/reject: prompt dikembalikan ke composer dan banner retry tersedia ([index.ts:3293–3310](../desktop/src/mainview/index.ts#L3293)).

**Dampak.** Prompt yang sedang berjalan (beserta steer/attachments yang tercatat di `promptRecoveries`, WeakMap di [index.ts:165](../desktop/src/mainview/index.ts#L165)) tidak pernah kembali ke composer dan tidak ada banner "Coba lagi". User harus mengetik ulang prompt; turn cancellled juga tetap menempel di transkrip karena `removeTurnById` hanya ada di jalur pemulihan event.

**Tindak lanjut.** Saat transisi `RUNNING → disconnected` terdeteksi di `daemonStatus` handler, panggil pemulihan untuk turn optimistik yang `recovery.restored === false` (restore prompt + banner, tanpa syarat `turnHasVisibleWork` yang tidak relevan pasca-putus). Tambah test store/renderer yang mensimulasikan `daemonStatus` dengan turn running + prompt recovery belum dipulihkan.

### P2 — Submit ambigu: tanpa idempotency key, retry dapat menduplikasi turn

**Bukti.** `turn.submit` dikirim sebagai `client.interactive("turn.submit", { sid, prompt })` ([daemon-manager.ts:2549](../desktop/src/bun/daemon-manager.ts#L2549)); tidak ada request/idempotency key di payload maupun di [rpc.ts](../desktop/src/shared/rpc.ts). Socket putus setelah daemon menerima prompt membuat pemanggil melihat throw/reject; UI memulihkan prompt dan menampilkan banner "Coba lagi" ([index.ts:3221–3310](../desktop/src/mainview/index.ts#L3221)), lalu retry mengirim prompt yang sama sebagai turn kedua. Pesan error duplicate-idempotency sudah difriendly di [errors.ts:458](../desktop/src/shared/errors.ts#L458) — indikasi mekanisme semacam itu sudah dikenal di tempat lain.

**Dampak.** Satu klik bisa menghasilkan dua turn/dua kali efek (biaya, iterasi tool) bila koneksi putus di momen ambigu. Jarang terjadi tetapi paling mahal saat terjadi.

**Tindak lanjut.** Tambahkan idempotency key per submit (mis. clientId yang dibangkitkan renderer, dipertahankan lintas retry) dan deduplikasi di daemon per sesi; sertakan test daemon untuk submit ganda dengan key sama. Alternatif minimum: sebelum menampilkan banner retry, rekonsiliasi dengan `session.history`/run state seperti yang sudah dilakukan jalur stop ([daemon-manager.ts:2818–2850](../desktop/src/bun/daemon-manager.ts#L2818)) — tapi ini belum terbukti ada untuk submit.

### P2 — Stop yang diminta saat submit in-flight bisa hilang tanpa umpan balik

**Bukti.** Saat submit in-flight dan run belum `RUNNING`, permintaan stop disimpan ke `pendingStopAfterSubmitSid` dan hanya ditampilkan toast 1,8 dtk ([index.ts:1056–1059](../desktop/src/mainview/index.ts#L1056)). Setelah submit sukses, stop diteruskan hanya bila run sudah `RUNNING` saat itu juga ([index.ts:3313–3319](../desktop/src/mainview/index.ts#L3313)); bila belum, nilai dihapus diam-diam tanpa stop tertunda, tanpa toast sukses, dan tanpa tombol stop yang jelas. Jalur sukses submit pun tidak men-tampilkan konfirmasi apa pun selain mentionNotes.

**Dampak.** User menekan "Stop" tepat setelah kirim, merasa sudah membatalkan, padahal turn berjalan penuh (dan biayanya tetap keluar). Tidak ada state visual yang menunjukkan stop "diantrikan" atau gagal.

**Tindak lanjut.** Simpan stop tertunda sampai run terlihat `RUNNING` di snapshot/stream (dengan TTL), atau eksekusi stop langsung bila run sudah ada; beri umpan balik final (toast/banner) bila stop tidak sempat terkirim. Tambah tes untuk urutan submit-slow → stop → submit-ok.

### P2 — Reconnect otomatis berhenti permanen setelah dua percobaan

**Bukti.** Putus tak disengaja dengan daemon masih `alive` memicu maksimal dua percobaan reconnect ([daemon-manager.ts:1537–1552](../desktop/src/bun/daemon-manager.ts#L1537), `#reconnectAttempts < 2`); counter hanya di-reset pada koneksi sukses ([daemon-manager.ts:1442, 1594](../desktop/src/bun/daemon-manager.ts#L1442)). Setelah dua kegagalan beruntun (mis. daemon crash-loop sesaat) tidak ada upaya baru, timer, atau tombol "Sambung ulang" yang ditemukan di UI; pemulihan hanya lewat aksi manual (Settings→Workspace atau buka ulang sesi).

**Dampak.** Sesi tampak "mati" walau daemon pulih beberapa detik kemudian; user tidak diberi tahu bahwa recovery otomatis sudah menyerah.

**Tindak lanjut.** Naikkan batas dengan backoff (atau reset counter setelah jendela waktu), dan tampilkan affordance eksplisit "Coba sambungkan lagi" saat status putus permanen. Tambah test untuk urutan ≥3 putus beruntun.

## Poin yang diperiksa dan dinyatakan sehat

- **Submit/stop bersamaan**: guard `submitPending`/`submitInFlightSid`/`stopRequestInFlight` di-reset di `finally`; eskalasi interrupt→forceStop dengan rekonsiliasi `RUN_TERMINAL` dan stale-runId dua arah.
- **Ordering/replay TUI**: publisher terurut + drop (bukan fabrikasi) event saat append durable gagal; rebuild jurnal mengurutkan seq dan memulihkan turn/approval menggantung jadi interrupted — sudah tercakup di audit sebelumnya dan test hermetik.
- **Streaming budget**: flush per rAF dan turn reuse sudah dibatasi; belum ada benchmark full-render (lihat audit UI/UX sebelumnya).

## Batas verifikasi

- Analisis statis + dua penelusuran paralel (Desktop dan TUI/presentation); setiap temuan di atas diverifikasi ulang dengan baca langsung ke kode sebelum dicatat.
- Tidak ada klaim runtime: skenario crash-loop, socket putus ambigu, dan urutan stop-in-flight belum direproduksi; butuh test/fault-injection untuk konfirmasi empiris.
- Temuan TUI dari penelusuran paralel (order/resize/recovery state) tidak membawa bukti lengkap dan sengaja tidak dicatat sebagai bug; hanya poin sehat yang dirangkum.
