# Audit Putaran 8 — Sapu Sisa & Penutupan Konvergensi (2026-12-09)

Tujuan: menuntaskan sapuan file yang belum disentuh putaran 1–7
(`no-progress`, `repomap`, `skills/loader`, `memory/files`, `memory/vector`)
dan memutuskan konvergensi loop. Aturan ledger: konvergen bila satu sapuan
penuh tidak menghasilkan high/medium baru.

Tidak ada kode yang diubah pada putaran ini.

## File yang disapu

- `src/policy/no-progress.ts` (1080) — dibaca penuh pada jalur inti
  (fingerprint, gate-denial window, blokir persisten, oscillation tracker,
  justifikasi retry, `beforeToolEffectCheck`/`completePostMutation`).
- `src/repo/repomap.ts` (782) — discovery, signature isi, memo, cache disk,
  `lookupDependentImporters`, `loadRepoMap`.
- `src/skills/loader.ts` (247) — frontmatter, rekursi berbatas, guard symlink,
  aset, cache, render.
- `src/memory/files.ts` (268) — hierarki MEMORY/CLAUDE/rules, lock per berkas,
  symlink/hardlink guard, truncate, parse, delete.
- `src/memory/vector.ts` (1977) — `addMemory` transaksional, supersession,
  promote/reject lesson, `revokeByProvenance`, MMR/dedup, FTS, DDL/fault seam.

## Temuan baru

### S1 — Memo repo-map bisa basi untuk berkas yang tak tersampel (rendah, CONFIRMED)
`src/repo/repomap.ts:645-663`: `quickStamp` hanya meng-stat cwd, `.git/index`,
dan **24 berkas** yang diambil merata dari daftar (`Math.floor(i*files.length/24)`).
Komentarnya mengklaim "edit pada `src/` atau `cli/` tetap membatalkan cache instan",
padahal hanya berkas pada indeks sampel itu yang terlihat. `repomapMemo`
(`:640`) tidak punya TTL, dan `write_file`/`edit`/`apply_patch` tidak memanggil
`invalidateRepoGraphCache` (hanya `move_file`/`delete_file`). Jadi dalam satu
proses, edit pada berkas non-sampel tidak menyegarkan peta sampai berkas
sampel / `.git/index` berubah. Dampak: `/map` dan compact map di prompt bisa
menampilkan simbol lama. Rendah — panduan prompt, bukan keselamatan; model
masih bisa membaca berkas langsung. Saran: TTL memo pendek, atau invalidasi
dari tool tulis (sama seperti move/delete), atau sampel berbasis hash isi.

### S2 — `lookupDependentImporters` melewati cek kesegaran memo (rendah, CONFIRMED)
`src/repo/repomap.ts:698-716`: bila memo ada, importer dikembalikan langsung
tanpa `quickStamp`, berbeda dari `loadDependencyGraph` yang memeriksa stamp.
Akibatnya peringatan "importer patah" sebelum `move_file`/`delete_file` bisa
melewatkan importer yang baru ditambahkan setelah memo dibuat. Rendah: hanya
peringatan best-effort ≤150 ms, bukan pencegahan.

## Diperiksa dan bersih (bukan temuan)

- `no-progress`: blokir `REPEATED_ACTION_ERROR` persisten sampai bukti baru,
  jendela denial gate per-turn (`noteAssistantResponse`), bukti baca unik
  `(tool+args+hash isi)`, osilasi butuh siklus revert nyata, tracker FIFO
  berbatas 512, error `LOOP_GUARD` sendiri tidak dihitung, hash gagal baca
  tidak dianggap bukti.
- `repomap`: cache disk di `~/.minicode` berkunci hash realpath (bukan repo,
  menutup cache poisoning), signature berbasis isi (bukan mtime), symlink
  escape ditolak di `git ls-files` dan walk, pembacaan lewat
  `createSafeScanReader`, `git` via executable tepercaya + env di-hardening.
- `skills/loader`: realpath guard per entri & anti-siklus + batas kedalaman 4,
  folder `scripts|references` tidak dimuat sebagai skill, `manualOnly`
  dikecualikan dari katalog auto-pick, skill lokal hanya dengan
  `--allow-local-config` + peringatan untrusted, `renderSkill` memakai replacer
  fungsi (literal `$&`), cache berkunci cwd+allowLocal.
- `memory/files`: hierarki global→lokal→root→CLAUDE→rules, aturan repo hanya
  dengan opt-in, jalur global dihitung per panggil (hormat `MINICODE_HOME`),
  guard symlink/hardlink sebelum baca/tulis, lock in-process per berkas untuk
  append/delete/reconcile, scrub rahasia + ratakan newline, truncate di batas
  entri.
- `memory/vector`: insert + tombstone dalam satu transaksi `IMMEDIATE`,
  supersession dua arah dengan validasi kepala, `revokeByProvenance` memakai
  placeholder + `escapeLike` dan menghapus per kepala entri, tag
  `session:/turn:/source:` memang ditulis oleh `src/tools/memory.ts:216-221`
  (jalur file revocation tidak kosong), retrieval default menyembunyikan
  `provisional`/`rejected`/`superseded`.

## Status konvergensi

**Sapuan konvergen: 0 temuan high/medium baru** di putaran 8 (hanya 2 rendah).
Dengan putaran 7 (1 sedang C1, 1 rendah C2), total loop berhenti di sini:
tidak ada lagi berkas berisiko yang belum disapu.

Catatan penting: konvergensi sapuan ≠ track selesai. **C1 (ledger recovery di
`.minicode/` yang dapat ditulis agen) masih terbuka dan butuh keputusan owner**
karena menyentuh keputusan 2026-11-23. C2, S1, S2 berstatus rendah dan bisa
dikerjakan kapan pun tanpa mengubah perilaku keamanan.

Verifikasi: tidak ada perubahan kode pada putaran 7–8, jadi `tsc`/test putaran 6
(tidak berubah) tetap menjadi bukti terakhir; tidak ada gate yang dijalankan.
