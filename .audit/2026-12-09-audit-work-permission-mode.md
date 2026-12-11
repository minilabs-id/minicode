# Audit WorkMode vs PermissionMode — 2026-12-09

Status: SELESAI DIPERBAIKI — semua temuan H/M/L di bawah sudah ditangani di working tree. File ini tetap sebagai jejak audit.
Konteks: perbaikan sebelumnya (perubahan permission tidak lagi mengembalikan WorkMode; `/unrestric off` mempertahankan BUILD) sudah masuk lebih dulu; audit ini menemukan sisa bug, lalu instruksi "perbaiki semua" diterapkan.

Perbaikan yang diterapkan:
- H1/H2: `unrestricted` tidak lagi disimpan/dipulihkan; resume CLI kini memulihkan PermissionMode tersimpan (selain unrestricted). `test/resume-permission.test.ts` R3 ditambahkan.
- H3/H5: `mode.set` validasi-dulu-baru-apply; override mode `session.open` diterapkan walau run aktif (model override tetap ditunda).
- H4: TUI daemon rollback + toast bila `mode.set` ditolak/gagal.
- H6/M6: `mode`/`modeBeforeUnrestricted` di-reset saat pindah sesi; popup dan `/unrestric` membaca live permission.
- M1/M2/M3/L3: hint BUILD tidak lagi kontradiktif dengan readonly/plan; transisi mode tidak menulis klaim palsu; anak autonomous/subagent default DISCUSS (fail-closed); teks DISCUSS tidak menjanjikan interaksi.
- M4/M5/L1: label permission Desktop lengkap; Shift+Tab hanya AUTO↔ASK (keluar unrestricted→ask); Unrestricted tidak lagi memaksa BUILD.
- L2: tool context untuk handler terinjeksi mengikuti `opts.permissionMode` (fallback readonly).

Verifikasi basis:
- `bun x tsc --noEmit` — bersih.
- `bun test test/work-mode-runtime.test.ts` — 24/24 pass.
- `bun test desktop/test/desktop-store.test.ts` — 41/41 pass.

Ringkasan: 6 high, 6 medium, 3 low/perlu-keputusan.

---

## High

### H1 — `unrestricted` dipersistenkan dan direstorasi daemon, padahal kontraknya "tak pernah persist"
Bukti:
- `src/policy/permission.ts:71-75` menyatakan `unrestricted` aktif eksplisit per-sesi, "tak pernah persist".
- `cli/setup.ts:2343-2351` memanggil `saveSessionPermissionMode` untuk SETIAP `setMode`, termasuk `unrestricted` dari `/unrestric`.
- `cli/setup.ts:4198-4203` juga menulis `permissionMode` live ke `saveSession` tiap turn.
- `cli/commands/daemon.ts:971-979` membaca kembali via `loadSessionPermissionMode`, lalu `:676-686` menerapkannya.

Dampak: sesi yang di-restart/di-takeover bisa kembali hidup sebagai `unrestricted` tanpa operator menyetujui ulang. Test restart penuh hanya menguji `ask` (`test/daemon-interactive.test.ts:1289-1300`), bukan `unrestricted`.

Keputusan: H1 butuh keputusan pemilik — bila memang boleh persist, kontrak/doc harus diubah; bila tidak, jangan simpan/pulihkan `unrestricted`.

### H2 — Resume interaktif CLI mengabaikan permission mode tersimpan, lalu menimpanya
Bukti:
- `cli/setup.ts:1318` menurunkan permission dari flag invokasi: `allowAll ? "allow-all" : ask ? "ask" : "auto"`.
- `cli/setup.ts` hanya mengimpor `loadSessionWorkMode`, bukan `loadSessionPermissionMode`.
- `src/session/persistence.ts:1637-1682` (`loadSession`) tidak mengembalikan `permission_mode`.
- `cli/setup.ts:4198-4203` menimpa baris tersimpan dengan mode live baru.

Dampak: sesi terakhir `readonly`/`plan`/`ask` bisa resume sebagai default flag (auto/ask) — lebih permisif — dan nilai lama ikut tertimpa di DB. Kontraknya bertentangan dengan daemon yang justru memulihkan permission (`cli/commands/daemon.ts:971-979`). Test `test/resume-permission.test.ts:142-210` hanya menguji WorkMode, bukan PermissionMode.

### H3 — `mode.set` menerapkan WorkMode sebelum memvalidasi PermissionMode (partial update)
Bukti: `cli/commands/daemon-interactive.ts:1151-1181` — `workMode` diterapkan dulu (1159), `permissionMode` baru divalidasi setelahnya (1163-1176).

Dampak: `mode.set {workMode:"BUILD", permissionMode:"bogus"}` mengembalikan error, tetapi sesi sudah pindah ke BUILD. Klien mengira tidak ada perubahan, backend berubah; tidak ada broadcast.

### H4 — TUI daemon mengubah state lokal secara optimistis dan menelan kegagalan
Bukti: `cli/daemon-tui-session.ts:1418-1457` — `liveWorkMode`/`livePermMode` ditulis sebelum RPC; `.then` hanya menangani `ok === true`, `.catch(() => {})`.

Dampak: pada sesi terpolicy (daemon menolak `SCOPE_DENIED`), footer/status tetap menampilkan BUILD/Unrestricted walau backend menolak. Ini kelas bug yang sama dengan yang baru saja diperbaiki, tetapi masih hidup di shim TUI-daemon.

### H5 — `session.open` menjatuhkan override mode secara diam-diam saat run aktif
Bukti: `cli/commands/daemon-interactive.ts:744-803` — `applyRequestedOverridesIfIdle` return lebih awal bila `isRunning`/`runState === RUNNING`; handler tetap menjawab `ok(liveSessionSummary(already))` dengan mode lama, tanpa penanda `ignored`/`applied`.

Dampak: klien/Desktop yang meminta `workMode:"BUILD"` saat turn berjalan mendapat respons sukses bermode lama. Tidak ada error/antrean.

### H6 — Cross-session permission bleed di TUI
Bukti:
- `cli/tui.ts:1019` `mode` adalah variabel lokal per-TUI, bukan per-sesi.
- `cli/tui.ts:1028` `modeBeforeUnrestricted` disimpan saat `/unrestric on`.
- `cli/tui.ts:2208` dipakai saat `/unrestric off`.
- `cli/tui.ts:3030` `onSessionSwitched` hanya mengubah `activeSessionId`, tidak me-reset `mode`/`modeBeforeUnrestricted`.

Dampak: sesi A unrestricted → pindah ke sesi B → `/unrestric off` dapat menulis permission mode A ke sesi B. `mode` basi juga membuat popup/pintasan salah menilai apakah sedang unrestricted.

---

## Medium

### M1 — Prompt kontradiktif untuk BUILD × readonly/plan + catatan transisi palsu
Bukti:
- `src/app/session.ts:416-428` `workModeHint("EXECUTE")` selalu menulis "Full implementation and execution tools are active".
- `src/app/session.ts:436-465` `permissionModeHint` untuk `readonly`/`plan` menulis read-only.
- `src/app/session.ts:1113-1117` menggabungkan keduanya tanpa syarat.
- `src/app/session.ts:483-509` `buildModeTransitionNote` mengklaim "write/edit/bash tools NOW ENABLED" tanpa melihat PM, dan untuk transisi ke `readonly`/`plan` jatuh ke `else` "autonomous workspace execution active" — pernyataan salah.

Dampak: model diberi dua instruksi bertentangan, lalu mencatat klaim akses yang salah. Ini pemicu loop/percobaan tool yang ditolak, dan relevan untuk keluhan performa.

### M2 — Autonomous worker read-only lahir dengan WorkMode default EXECUTE
Bukti:
- `src/task/autonomous-context.ts:354-392` `baseSpec` tidak mengisi `workMode`.
- `src/app/session.ts:757` default `workMode` adalah `"EXECUTE"`.
- Handler anak `permissionMode:"readonly"` + injected → `liveWorkModeForSystem` = EXECUTE.

Dampak: worker latar read-only mendapat system prompt "BUILD MODE ... implement using write/edit/bash" bersamaan "READONLY". `systemExtra`-nya sendiri justru berkata read-only — kontradiksi dua lapis.

### M3 — `subAgentWorkMode` fallback fail-open, bukan fail-closed
Bukti: `src/tools/task.ts:644-652` — komentar menyatakan "error di callback fail-closed ke DISCUSS", tetapi `v === undefined ? "EXECUTE"`.

Dampak: embedder/library yang memakai `createMinicodeSession` langsung (tanpa `setSubAgentWorkMode` dari `cli/setup.ts:2281`) melahirkan anak EXECUTE dari induk DISCUSS × auto.

### M4 — Desktop salah menampilkan readonly/plan/allowlist sebagai "Unrestricted"
Bukti:
- `desktop/src/mainview/index.ts:1425` `pmLabel = auto ? Auto : ask ? Ask : "Unrestricted"`.
- `desktop/src/mainview/index.ts:3575-3585` settings hanya menawarkan auto/ask/unrestricted; bila `pm` readonly/plan, tidak ada tombol aktif.

Dampak: user melihat "Unrestricted" padahal backend read-only. Persis kondisi yang membuat "Build tidak berfungsi" terasa misterius.

### M5 — Shift+Tab dari readonly/plan menaikkan izin ke ask
Bukti:
- `desktop/src/mainview/index.ts:3325-3334` `next = current === "ask" ? "auto" : "ask"`.
- `cli/tui.ts:1503-1507` sama.
- Help/footer mengiklankan Shift+Tab sebagai AUTO↔ASK.

Dampak: sesi yang di-resume daemon dengan `readonly`/`plan` (M4 menampilkannya sebagai Unrestricted) bisa dinaikkan ke `ask` hanya lewat satu Shift+Tab, tanpa niat operator menaikkan otoritas.

### M6 — Popup `/mode` TUI memakai `mode` basi, bukan live permission
Bukti:
- `cli/tui.ts:1019` `mode` dibaca sekali saat boot.
- `cli/tui.ts:1528` popup memakai `mode === "ask"`.
- `cli/tui.ts:1560` perbandingan pilihan memakai nilai basi itu.

Dampak: setelah perubahan permission dari daemon/peer/sesi lain, popup menampilkan pilihan lama; memilih nilai yang sebenarnya aktif bisa jadi no-op.

---

## Low / perlu keputusan

### L1 — One-click Unrestricted memaksa BUILD
`desktop/src/mainview/index.ts` `applyUnrestrictedMode` dan `cli/tui.ts:2191-2196` tetap mengirim `workMode: BUILD` saat Unrestricted diaktifkan. Ini sengaja "full access 1 klik", tetapi melanggar independensi sumbu: user di DISCUSS + Unrestricted yang mengklik tombol Unrestricted akan ikut di-BUILD.

### L2 — Tool context handler terinjeksi selalu `permissionMode: "readonly"`
`src/app/session.ts:1086` + `:1619-1620` memaksa `ToolContext.permissionMode = "readonly"` untuk semua handler terinjeksi, meski handler itu sebenarnya mengizinkan lebih (mis. autonomous BUILD). Untuk autonomous yang memang workspace-jailed ini aman, tetapi embedder/library dengan policy kustom bisa mendapat jail/read-only yang salah.

### L3 — Prompt DISCUSS menyuruh berdiskusi, tapi `ask_user` disembunyikan
`src/app/session.ts:419-423` berkata "discuss findings, options, and trade-offs with the user", sementara `ask_user` tidak termasuk READONLY/PLAN_EXTRA dan disembunyikan di DISCUSS. Kosmetik, tetapi membingungkan model.

---

## Saran urutan penanganan (bila pemilik setuju)
1. H1/H2 — samakan kontrak persistensi permission antara CLI dan daemon; tambah test restart untuk `unrestricted`.
2. H3/H4/H5/H6 — benahi state sync: validasi sebelum apply, rollback/revert optimistik, penanda ignored, reset state per sesi.
3. M1/M2/M3 — benahi prompt/transition note dan default WorkMode anak/autonomous.
4. M4/M5/M6 — benahi label/perilaku toggle Desktop + TUI.
