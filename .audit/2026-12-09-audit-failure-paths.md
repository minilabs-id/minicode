# Audit Putaran 4 — Failure Paths & Swallowed Errors (2026-12-09)

Cakupan: `cli/setup.ts`, `cli/tui.ts`, `cli/daemon-tui-session.ts`,
`cli/commands/daemon-interactive.ts`, `src/app/session.ts`,
`src/session/persistence.ts`, `src/tools/task.ts`, `src/task/autonomous-context.ts`,
`desktop/src/mainview/index.ts` — difokuskan pada diff belum ter-commit
(pemisahan sumbu WorkMode/PermissionMode) dan jalur kegagalan di sekitarnya.

Baseline yang dijalankan: `bun x tsc --noEmit` (bersih), `test/resume-permission.test.ts`
+ `test/work-mode-subagent.test.ts` (12 pass), `test/work-mode-runtime.test.ts` +
`desktop/test/desktop-store.test.ts` (65 pass), `test/daemon-interactive.test.ts` +
`test/daemon-tui-session.test.ts` (20 pass). Tidak ada gate penuh (menunggu aba-aba).

## Temuan baru

### F1 — Resume memulihkan profil akses privileged tanpa flag (sedang→tinggi)
`cli/setup.ts:1322-1337` memulihkan `allow-all` dan `allowlist` dari DB.
Jalur konkret: sesi dibuat dengan `--allow-all` → `permissionMode = "allow-all"`
→ `saveSession` menulis `permission_mode = "allow-all"` (`cli/setup.ts:4218-4223`)
→ `minicode --resume <id>` tanpa flag apa pun memulihkan `allow-all`.
`allowlist` pun begitu, padahal flag itu kini hanya mengisi `restrictBash`
(tidak ikut dipulihkan) → mode mengaku `allowlist` sementara shell berjalan
seperti `auto` di dalam jail.

Docs (`docs/cli.md:47-49`, `docs/policy-sandbox.md:13`) memperlakukan keduanya
sebagai profil dari flag invokasi; `unrestricted` punya janji eksplisit "tak
pernah persist" (`src/policy/permission.ts:74`). Jadi pemulihan `allow-all`
adalah eskalasi lintas-invokasi yang tidak dijanjikan UI.
Saran: batasi pemulihan ke `auto`/`ask` (+ `readonly`/`plan` bila pemilik setuju,
karena keduanya hanya mempersempit); profil privileged tetap diturunkan dari flag.
Keputusan pemilik diperlukan sebelum diubah.

### F2 — Kegagalan simpan PermissionMode ditelan (sedang)
`cli/setup.ts:2364-2369`: `saveSessionPermissionMode(...)` dibungkus `catch {}`.
Sejak F1, resume *bergantung* pada tulis ini: bila SQLite sibuk/retry gagal,
footer/daemon sudah menampilkan mode baru tetapi resume jatuh ke `auto` tanpa
satu pun sinyal. Pola sama dipakai `saveSessionWorkMode` (pre-existing), tetapi
sekarang dampaknya bertambah karena mode izin ikut dipulihkan.
Saran: minimal `stderr` warn sekali, atau tandai state "mode tidak tersimpan".

### F3 — Rollback optimistis `mode.set` bisa menimpa nilai lebih baru (sedang)
`cli/daemon-tui-session.ts:1420-1475`: `liveWorkMode/livePermMode` di-set
optimistis, lalu dikembalikan ke `prev` pada penolakan/gagal. Dua toggle cepat
(atau `applyLiveSummary` dari respons lama) dapat memulihkan nilai basi dan
membuat footer ≠ state daemon. Belum ada pengujian urutan; kandidat utama untuk
putaran 5 (concurrency/race).

### F4 — Popup `/mode` menampilkan izin salah (rendah)
`cli/tui.ts:1538`: `livePermissionMode() === "ask" ? "Ask" : "Auto"` — pada mode
`readonly`/`plan`/`allowlist`/`allow-all` popup menampilkan "Auto" walau footer
menampilkan label asli. Ambil label dari mode aktual (atau tampilkan baris
"current: X" non-pilihan) agar pengguna tidak menutup popup dengan kesan salah.

### F5 — Field balasan `modelOverrideIgnored` tanpa konsumen (rendah)
`cli/commands/daemon-interactive.ts:804-818` mengembalikan flag ini, tetapi
TUI/Desktop tidak membacanya → override model yang diabaikan tetap senyap di UI.
Pakai (toast) atau hapus.

### F6 — Nama fungsi menyesatkan setelah perubahan (rendah)
`applyRequestedOverridesIfIdle` tidak lagi kembali lebih awal saat RUNNING; hanya
model yang di-gate. Nama menyiratkan semua override butuh idle.

### F7 — Perubahan perilaku belum masuk dokumen (rendah, wajib per AGENTS)
"Resume memulihkan PermissionMode (kecuali `unrestricted`)" hanya tercatat di
komentar test (`test/resume-permission.test.ts:1-10`). `docs/cli.md`/`docs/repl.md`
belum menyebutnya, padahal AGENTS mewajibkan update dokumen untuk perubahan
perilaku.

## Tidak dihitung sebagai temuan (duplikat/sudah tercatat)

- `loadSessionPermissionMode`/`loadSessionWorkMode` membuka DB tanpa `catch` di
  jalur start: setara dengan `loadSessionWorkMode` yang sudah ada (paritas risiko).
- `catch {}` massal di `daemon-tui-session.ts` (21) dan `desktop/src/mainview/index.ts`
  (15) sebagian besar pada repaint/telemetri — tidak berdampak state.

## Penilaian

Diff pemisahan sumbu konsisten: tidak ada lagi tempat PermissionMode menulis
WorkMode (test desktop-store mengunci itu), `/unrestric` tak lagi menyentuh BUILD,
sub-agent fail-closed DISCUSS, dan `mode.set` daemon kini memvalidasi sebelum
menerapkan (tidak ada partial update). Temuan yang perlu tindakan nyata: F1
(keputusan pemilik) dan F2 (observability persistensi); F3 diserahkan ke putaran 5.
