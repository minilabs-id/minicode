# Audit Putaran 6 — Security / Data-loss / Updater (2026-12-09)

Cakupan: `cli/setup.ts`, `cli/commands/daemon.ts`, `cli/auto-update.ts`,
`src/policy/update-check.ts`, `src/lib/keystore.ts`, `src/lib/trash.ts`,
`src/policy/jail.ts`, `src/policy/scrub.ts`, `src/hooks/run.ts`,
`src/daemon/{approvals,store,capability,protocol,server}.ts`,
`desktop/src/bun/{daemon-manager,attachment-selections,workspace-grants,win-update-locks}.ts`,
`desktop/electrobun.config.ts`.
Titik mulai: F1 putaran 4 (pemulihan `allow-all` saat resume).

Baseline: `bun x tsc --noEmit` bersih (dijalankan putaran 5, kode tidak berubah);
test terkait daemon/desktop 85 pass dari putaran 5. Tidak ada gate penuh.

## Temuan baru

### T1 — Resume memulihkan profil `allow-all` tanpa flag (sedang–tinggi, CONFIRMED)
Dua jalur, keduanya kini menyelesaikan F1 secara konkret:

1. CLI: `cli/setup.ts:1317-1337`. `loadSessionPermissionMode` mengembalikan
   `allow-all`/`allowlist`/`readonly`/`plan` apa adanya, lalu
   `permissionMode = allowAll ? "allow-all" : ask ? "ask" : (restored ?? "auto")`.
   `allow-all` hanya kalah oleh flag `--allow-all`/`--ask`, jadi
   `minicode --resume <id>` tanpa flag mengaktifkan `allow-all` lagi.
2. Daemon/Desktop: `cli/commands/daemon.ts:620-628` menurunkan
   `askFlag = reqPerm === undefined ? true : reqPerm === "ask"`. Sesi tersimpan
   `allow-all` → `askFlag=false`; lalu `:973-982`
   `permissionMode: restoredPerm ?? "auto"` meneruskan nilai tersimpan ke
   `createCliSession` yang memulihkannya lagi. Jadi membuka sesi lama dari
   Desktop menghidupkan kembali akses privileged tanpa interaksi operator.

Persistensinya nyata: `saveSession` menyimpan `permission_mode` dari mode live
(`cli/setup.ts:4218-4223`); hanya `unrestricted` yang dipetakan ke `undefined`.

Asimetri yang memperburuk: `restrictBash` (dari `--allowlist` atau fallback
sandbox Windows) **tidak** dipersistenkan. Sesi `--allowlist` yang di-resume
mendapat mode tersimpan `auto` + `restrictBash=false` → shell kembali ke
allowlist developer yang jauh lebih luas, padahal operator pernah memilih yang
sempit. Privileged ikut pulih, pembatas tidak.

Kontrak yang dilanggar: `docs/cli.md:47-49` memperlakukan `--allow-all` /
`--allowlist` sebagai profil invokasi; `src/policy/permission.ts:71-75`
menegaskan hanya `unrestricted` yang "per-sesi, tak pernah persist".
Rekomendasi: batasi pemulihan ke `auto`/`ask` saja (dua sumbu yang menghadap
UI), dan turunkan `readonly`/`plan`/`allow-all`/`allowlist` dari flag.
Catatan: perubahan ini kecil tetapi mengubah perilaku izin — **perlu
persetujuan pemilik** sebelum dikerjakan.

### T2 — Lampiran dipromosikan ke dalam workspace dan menetap (rendah–sedang, CONFIRMED)
`desktop/src/bun/daemon-manager.ts:722, 2129-2135, 2152-2159`: berkas lampiran
disalin ke `<workspace>/.minicode/attachments/<sid>/` dan di-`promote()` ke
salinan itu (sesi memakai path salinan, bukan aslinya).

Risiko:
- `.minicode/` hanya **diasumsikan** gitignored. Bukti bahwa itu asumsi, bukan
  jaminan: `src/lib/trash.ts:7` ("otomatis gitignored") vs
  `src/session/checkpoint.ts:297` ("gitignore .minicode tidak selalu kuning").
  Di repo tanpa entri `.minicode/` pada `.gitignore`, `git add -A`/`git_commit`
  agen bisa **memasukkan lampiran user** (screenshot, log, berkas yang mungkin
  memuat rahasia) ke commit.
- Pembersihan hanya menyentuh file sementara & staging (`#cleanupAttachmentSelection`,
  `:2309-2325`); setelah `promote`, `stagedPath` dihapus sehingga salinan
  permanen. Tidak ada yang menghapus `.minicode/attachments/<sid>/` saat sesi
  dihapus/diarsipkan → salinan berkas user menumpuk dan tetap terbaca agen
  (`.minicode/` writable sejak keputusan owner 2026-11-23).
Saran: pastikan `.minicode/` di-ignore saat staging (tulis entri di
`.git/info/exclude` bila belum ada), dan hapus direktori lampiran saat sesi
dihapus; pertimbangkan TTL.

### T3 — Batas kepercayaan updater Desktop (informational, bukan bug terbukti)
`desktop/electrobun.config.ts:5-9` memakai
`https://github.com/minilabs-id/minicode/releases/latest/download/` (pointer
"latest" yang mutable) dan dapat dialihkan lewat `MINICODE_RELEASE_BASE_URL`
saat build. `desktop/src/bun/index.ts:103-155` hanya memanggil
`Updater.checkForUpdate/downloadUpdate/applyUpdate` tanpa verifikasi tanda
tangan/hash milik aplikasi sendiri; keaslian update sepenuhnya bergantung pada
Electrobun + keamanan akun rilis. Jalur CLI terpisah (`update-check.ts`)
memakai registry npm HTTPS + validasi semver + rollback, jadi bukan jalur yang
sama. Tidak ada eksploit yang ditunjukkan di sini; dicatat sebagai batas
kepercayaan untuk keputusan pemilik (mis. pin kunci publik rilis).

## Dampak keamanan dari temuan putaran sebelumnya

- F2 (persistensi ditelan) bukan hanya kosmetik: bila operator mempersempit ke
  `ask`/`readonly` lalu penyimpanan gagal (`catch {}` di `cli/setup.ts:2364-2369`),
  resume memulihkan mode **lebih lebar** yang tersimpan sebelumnya. Itu jalur
  downgrade izin tanpa sinyal.

## Diperiksa dan bersih (bukan temuan)

- Keystore: DPAPI dipaksa saat tersedia (gagal DPAPI tidak turun diam-diam ke
  plaintext), lock lintas-proses dengan payload host/ns, `chmod 600`, tulis
  atomik, store korup = menolak tulis (`src/lib/keystore.ts:555-568, 660-693`).
- Update CLI: `cwd: tmpdir()` agar `bunfig.toml` repo tidak terbaca,
  `--ignore-scripts`, validasi semver ≤128 char, stderr diredaksi
  (`src/policy/update-check.ts:424-458, 584-618, 464-507`).
- Kunci tulis `.minicode/hooks/**` utuh: cek string + realpath di
  `permission.ts:674,1555`, `bash-guard.ts:928-1099`, `safe-open.ts:326`,
  termasuk bentuk ADS `hooks::$INDEX_ALLOCATION` (test hardening 2026-11-24).
- Daftar sensitif menutup `.env*`, `.git/{config,credentials,hooks}`,
  `.git-credentials`, `.npmrc*`, `.netrc*`, `.ssh`, `.aws`, `.kube`,
  `docker/config.json`, `id_rsa|ecdsa|ed25519`, `credentials.json`,
  `.minicode/{auth,daemon-endpoint,daemon-lease,mcp-schema-pins}.json`,
  `*.pem|key|p12|pfx|jks|keystore`, hive SAM, `ntds.dit` (`jail.ts:10-11`).
- Hooks lokal hanya jalan dengan `--allow-local-config` + `MINICODE_HOOKS=1` +
  WorkMode EXECUTE + mode non-readonly (`src/hooks/run.ts:38-74`); jadi
  "agen menulis hook sendiri" bukan eskalasi yang bisa dipicu dalam sesi biasa.
- Trash `.minicode/.trash` sekarang menolak symlink/junction (`src/lib/trash.ts:17-41`).
- Capability daemon: scope sempit (`subscribe/read:session/control:session/approve/admin`),
  TTL, terikat incarnation, verifikasi ulang TTL/revocation per operasi;
  `mode.set` butuh `control:session` (`src/daemon/interactive.ts:105-110`).
- Approval: baris durable + binding hash argumen/call-id, transisi
  `IMMEDIATE` sehingga dua klien tidak bisa sama-sama menang.

## Penilaian konvergensi

Temuan high baru: 0. Temuan sedang baru: 1 (T1, sudah tercatat sebagai F1 dan
kini terverifikasi di jalur daemon + asimetri `restrictBash`) + 1 rendah–sedang
(T2). Area keamanan lain yang disentuh putaran ini sudah dikeraskan dan tidak
memunculkan jalur baru. Putaran 7 (sweep konvergensi) masih perlu untuk
menutup file berisiko yang belum disentuh putaran 2–6.
