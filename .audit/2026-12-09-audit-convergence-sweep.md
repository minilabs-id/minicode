# Audit Putaran 7 — Sweep Konvergensi (2026-12-09)

Tujuan: sapuan file paling berisiko yang BELUM disentuh putaran 1–6, hanya
temuan baru. Aturan konvergen (ledger): 0 temuan baru high/medium terkonfirmasi
dalam satu sapuan penuh.

Baseline: tidak ada perubahan kode sejak putaran 6; `tsc` bersih dan 85 test
daemon/desktop/work-mode dari putaran 5 masih berlaku (tidak dijalankan ulang).

## File yang disapu

- `src/runtime/dispatch.ts` (620) — dedupe/redelivery dispatch.
- `src/runtime/execution-backend.ts` (658) — host adapter, cancel/kill.
- `src/runtime/execution-journal.ts` (903) — buka/tutup journal, mode fsync.
- `src/session/journal.ts` (2281) — rekonsiliasi intent/terminal, hash target.
- `src/session/verification.ts` (bukti kanonik, idempotency).
- `src/policy/context-escalation.ts` (140) — tangga & anggaran probe.
- `src/policy/verifier.ts` (365) — self-heal, baseline, diagnosa LSP.
- `src/daemon/feed.ts` (113) — snapshot/replay feed.
- `src/policy/allowlist.ts` + `saveAlways` — persistensi "Always".

## Temuan baru

### C1 — Ledger recovery kanonik hidup di direktori yang boleh ditulis agen (sedang, CONFIRMED)
`src/session/journal.ts:25` menetapkan
`SESSION_JOURNAL_AUTHORITY = "canonical_recovery_ledger"`; berkasnya
`.minicode/journal-<sid>.jsonl` (`journalPath`, `:536-538`). State recovery lain
(`sessions.db`, checkpoint/rewind, `.trash`) juga di `.minicode/`.

Sejak keputusan owner 2026-11-23, `.minicode/` **boleh ditulis agen** lewat file
tool maupun shell; satu-satunya kunci yang tersisa adalah `.minicode/hooks/**`
(`src/policy/permission.ts:1527-1554`, `jail.ts:44-52`,
`bash-guard.ts:928-1099`). Tidak ada padanan kunci untuk journal/DB sesi —
komentar di `permission.ts:1530` hanya mengingatkan model ("jangan menimpa
sessions.db/config"), bukan menegakkan apa pun.

Integritas ledger juga tidak terikat kriptografis: SHA-256 yang ada
(`hashArgs` `journal.ts:228`, `targetHashesFor` `:360-384`) mengikat *argumen*
dan *isi target*, bukan rantai record. Tidak ada HMAC/tanda tangan per baris,
dan file berada di root workspace yang sama dengan file kerja.

Konsekuensi: instruksi jahat yang masuk lewat konten repo/web (prompt
injection) di mode BUILD/AUTO dapat menghapus atau memalsukan baris
intent/terminal — mis. menulis `committed` untuk mutasi yang tidak terjadi,
atau menghapus `unknown` — sehingga jalur "verify-first" saat resume
(`reconcileWorkspaceMutationIntent`, `journal.ts:410-526`) menyimpulkan status
yang salah. Dalam kasus terburuk recovery mengulang/menghindari efek nyata.
Risiko sejenis: `sessions.db` bisa dirusak sehingga seluruh riwayat sesi hilang
(data-loss), terlepas dari prompt injection (mis. perintah `rm` yang tampak
tidak berbahaya).

Rekomendasi (butuh keputusan pemilik karena menyentuh keputusan 2026-11-23):
- Kembalikan kunci tulis untuk state kritis saja (bukan seluruh `.minicode/`):
  `journal-*.jsonl`, `sessions.db*`, manifest checkpoint/rewind, `.trash` —
  dengan pola kunci ganda string+realpath seperti hooks.
- Atau tambahkan HMAC per baris jurnal dengan kunci di luar workspace
  (`~/.minicode/`), sehingga baris palsu terdeteksi sebagai `unreadable` dan
  recovery fail-closed (`verification.ts:731-739` sudah memperlakukan jurnal
  tak terbaca sebagai `pending`).

### C2 — "Always" ditulis ke allowlist repo secara default tetapi hanya dibaca saat opt-in (rendah, CONFIRMED)
`src/policy/permission.ts:1246-1250`: `saveAlways` mempersist grant non-gated ke
`.minicode/allowlist.json` **repo-lokal** kecuali `allowLocalConfig === false`.
`src/policy/allowlist.ts:45-52`: allowlist lokal hanya dibaca bila
`allowLocal: true`.

Jadi pada sesi default (tanpa `--allow-local-config`), jawaban "Always" untuk
bash ditulis ke repo tetapi tidak pernah dihormati pada sesi berikutnya —
operator melihat grant tersimpan, namun diminta lagi. Sebaliknya pada repo yang
memang di-opt-in, berkas yang bisa ditulis agen itu ikut dipercaya (grant
persisten yang ditanam model). Dampak keamanan rendah karena repo opt-in sudah
tepercaya; ini terutama inkonsistensi perilaku + permukaan tulis tambahan.
Saran: tulis ke global saat lokal tidak akan dibaca, atau baca lokal bila ada.

## Diperiksa dan bersih (bukan temuan)

- `dispatch.ts`: dedupe stabil sebelum validasi mahal, redelivery tanpa memori
  lokal jatuh ke evidence durable / `UNCERTAIN_DUPLICATE` (bukan admit buta),
  history ring buffer 32 dan eviksi entri terminal (hanya non-terminal yang
  bertahan — jumlahnya kecil secara operasional).
- `execution-backend.ts`: kill tree Windows/POSIX berlapis, settle waiter
  idempoten, dispose tetap `unknown` bila kill gagal (tidak mengklaim bersih).
- `execution-journal.ts`: `FULL+fsync` untuk barrier durability, finalize
  statement sebelum `close()` (Windows lock), handle ditutup saat open gagal.
- `verification.ts`: journal tak terbaca = `pending` (bukan "proceed"),
  `receipt` non-durable dilaporkan eksplisit ke pemanggil.
- `context-escalation.ts`: probe hanya dari error overflow terverifikasi,
  anggaran per-model/per-proses + backoff + kill-switch, padding sintetis
  (tidak mengirim riwayat asli).
- `verifier.ts`: self-heal maks 3 siklus, abort dihormati antar-fase, output
  di-scrub + dibungkus guard anti-injection.
- `daemon/feed.ts`: kontrak non-atomik dinyatakan jujur, feed non-hosted
  sengaja tanpa live.

## Status konvergensi

Belum konvergen: sapuan ini menemukan **1 temuan sedang** (C1) + 1 rendah (C2).
Karena C1 adalah konsekuensi langsung keputusan owner 2026-11-23, ia tidak
dapat ditutup tanpa keputusan itu. File berisiko yang belum disapu penuh:
`src/policy/no-progress.ts`, `src/repo/repomap.ts`, `src/ui/tui/transcript.ts`
(perf sudah tercatat 2026-11-26), `src/skills/loader.ts`, `src/memory/vector.ts`
(keduanya sudah disinggung putaran 1–2). Putaran lanjutan cukup sempit pada
sisanya; bila nihil high/medium, ledger dapat dinyatakan konvergen.
