# Audit Composer MiniCode — Temuan, Verifikasi, dan Evaluasi Riset

Tanggal: 2026-12-03
Basis: commit `19ac77b` + working tree (55 file belum di-commit; `src/ui/tui/app.ts`
punya diff fitur retry/outage & teardown +71 baris)
Sifat: identifikasi + evaluasi; **tidak ada kode yang diubah**.
Pemicu: laporan pemilik — "saat mengetik prompt, chat history selalu turun;
scroll ke atas lalu mengetik lagi langsung turun lagi".

> Catatan akurasi anchor: `app.ts` bergeser ±27 baris selama audit karena diff
> fitur yang belum di-commit. Anchor di bawah diverifikasi ulang pada
> 2026-12-03; bila berbeda, cari lewat nama fungsi/komentar, bukan nomor baris.
> Nomor baris tes berasal dari verifikasi sub-agent — cek ulang saat mengubah tes.

---

## 0. Ringkasan eksekutif

12 perilaku diperiksa. Verdict final:

- **P1 (perbaiki):** T1 (edit menggeser transkrip), T3+T4 (draft bisa hilang
  permanen karena tidak ada undo).
- **P2 (perbaiki setelah P1):** T5 (`Ctrl+U` hapus seluruh draft; operasi
  destruktif abaikan seleksi), T6 (Home/End = dokumen, bukan baris), T8 (Tab
  memutar WorkMode saat menulis), T7 (tidak ada seleksi keyboard).
- **By-design / perlu amandemen (jangan "diperbaiki" diam-diam):** T2 & T9
  (invarian Emacs: jendela memuat kursor), T10 (ringkasan paste ≥2 baris/160
  char), T11 (dropdown mati saat busy), T12 (kontrak memuat dua kalimat
  bertentangan soal `viewH`).

Tema tunggal: **state draft, jendela composer, dan viewport transkrip
bercampur** — edit draft mengubah posisi baca transkrip, dan scroll jendela
dapat mengubah posisi kursor.

Verifikasi: 1 sub-agent read-only memetakan kontrak & tes pengunci (verdict
A–D per temuan); riset eksternal dilakukan terhadap Readline, Emacs, xterm,
Claude Code, opencode, dan artikel bracketed paste (URL di §7).

---

## 1. Metode & verdict

Verdict yang dipakai:
- **A — ditetapkan kontrak**: ada kalimat eksplisit di `docs/TERMINAL_CONTRACT.md`.
- **B — dikunci tes**: tidak tertulis di kontrak, tetapi ada tes yang mengunci.
- **C — drift**: kode bertentangan dengan kontrak.
- **D — tak terdokumentasi**: tidak di kontrak maupun tes.

| # | Verdict | Severity final | Anchor utama (verifikasi ulang) | Tes pengunci |
|---|---|---|---|---|
| T1 | B | P1 | `applyEngine` → komentar "Ketikan baru = kembali ke ekor (I18)" + `this.followTail()` (`app.ts:1607-1611`); `followTail()` (`:2274`) | `tui-app.test.ts:808`, `:1467`; `chat-column.test.ts:243` |
| T2 | A (yang diatur: wheel menggeser jendela) | P3 by-design | `scrollComposerWheel` (`app.ts:2638`); kursor ikut hanya bila keluar jendela | `composer-box-and-paste.test.ts` (dilaporkan sub-agent) |
| T3 | B | P1 | blok Esc menghapus draft (`app.ts:1309-1322`, komentar "kontrak I13…" di `:1317`) | `audit-fix-retry-visibility.test.ts:395`, `audit-fix-deep-control-tui.test.ts:90`, `tui-app.test.ts:1532` |
| T4 | A (hapus draft) + D (undo) | P1 | `Ctrl+C` → `createState()` + toast quitHint (`app.ts:1229-1264`); tidak ada `Ctrl+Z` | `tui-app.test.ts:1362` |
| T5 | D | P2 | `Ctrl+K` (`prompt-engine.ts:347`), `Ctrl+U` (`:355`); `applyEngine` membuang `composerSelection` (`app.ts:1530`) | — |
| T6 | B | P2 | `home`/`end` (`prompt-engine.ts:295`, `:299`) | `prompt-engine.test.ts:305`, `tui-app.test.ts:1511`, `composer-box-and-paste.test.ts:199` |
| T7 | D | P2 | `PromptKey` hanya `shift-tab` (`prompt-engine.ts:74`) | — |
| T8 | B | P2 | `Tab` tanpa menu → `cycleWorkMode(1)` (`app.ts:1373`) | `tui-app.test.ts:1678`, `:1754` |
| T9 | D | P3 | `composerScrollOffset = null` di `applyEngine` (`app.ts:1531`) + 11 situs lain (`:1253,1313,1481,1510,1676,2186,2621,2846,3060,3257,3476`) | — |
| T10 | A | By-design | kontrak `:369` ("≥ 2 baris atau ≥ 160 karakter"); `composer-wrap.ts:18-19,253-258` | `composer-box-and-paste.test.ts:311,340,360` |
| T11 | B | P3 | `hints = busy ? []` (`app.ts:1536`); menu dipaksa tutup saat busy | `tui-app.test.ts:2790` |
| T12 | C (kontrak ambigu) | P3 | kontrak `:340` `viewH = height - 5` vs "1–2 baris dinamis"; kode `viewportHeight()` (`app.ts:2555`) memakai `inputH` dinamis | `tui-app.test.ts:1994`, `composer-box-and-paste.test.ts:224` |

---

## 2. Temuan detail

### T1 — Edit composer mem-pin transkrip ke ekor (P1)
**Bukti.** `applyEngine` memanggil `followTail()` untuk `char`/`backspace`/`delete`
(`app.ts:1607-1611`). `followTail()` menyetel `scrollBack = wrapped - viewH` dan
`pinnedToTail = true` (`:2274-2280`). Jalur edit lain melakukan hal sama:
hapus seleksi (`:1440`), Backspace/Delete pada token paste (`:1487`), `Ctrl+W`
pada token paste (`:1516`), recall histori & `Ctrl+R` lewat `setLine` (`:2171`),
completion mention (`:2851`).
**Dampak.** Satu ketukan membuang posisi baca; efek sampingnya `pinnedToTail`
jadi `true` sehingga stream berikutnya ikut menarik layar ke bawah.
**Kontrak/tes.** Tidak ada kalimat kontrak "ketikan → ekor". Kontrak hanya
menyebut "reset pada `turn:started`, prompt baru, `/clear`, navigasi manual,
resize" (`:212`). Perilaku dikunci dua tes (`tui-app.test.ts:808`, `:1467`).
**Preseden.** Claude Code: `Up/Down` menggerakkan kursor dulu, histori baru
setelah baris pertama/terakhir; antrean tidak memaksa lompat. Pola umum chat UI:
autoscroll hanya bila user sudah di dasar.
**Ideal.** Edit tidak pernah menggeser transkrip. Pin ekor hanya pada submit,
`/clear`, resume, dan navigasi eksplisit (`End`/`PgDn` sampai dasar).

### T2 — Wheel composer "memindahkan kursor" (P3, by-design)
**Rumusan akurat.** Wheel menggeser jendela 2 baris; kursor dipindah **hanya
bila ia akan keluar jendela** (`scrollComposerWheel`, mulai `app.ts:2638`).
**Preseden.** Manual Emacs (Scrolling): "The portion of a buffer displayed in a
window always contains point"; perintah scroll "attempts to leave point
unchanged", dan point hanya ikut bila akan keluar layar. Jadi ini invarian yang
principled, bukan bug.
**Koreksi audit awal.** Klaim "wheel memindahkan kursor ke baris batas" benar
secara mekanis, tetapi bukan pelanggaran; efeknya terasa karena jendela hanya
2 baris. **Turunkan ke P3.**

### T3 — `Esc` tunggal menghapus seluruh draft (P1)
**Bukti.** `Esc` saat draft berisi (tanpa seleksi/menu/search) → `state =
createState()`, `pastedBlocks.clear()` (`app.ts:1309-1322`).
**Kontrak.** Hanya menjamin kasus seleksi: "`Esc` membatalkan seleksi **tanpa
menghapus draft**" (`:358-360`). Kontrak juga mengizinkan `Esc` membersihkan
peta paste aktif (`:373`), jadi penghapusan draft tidak eksplisit dilarang.
**Tes pengunci.** `audit-fix-retry-visibility.test.ts:395` ("Esc saat idle
menghapus draft"), `audit-fix-deep-control-tui.test.ts:90`, `tui-app.test.ts:1532`.
**Inkonsistensi internal.** Jalur non-TUI `askLine` justru **tidak** membuang
draft (`src/ui/input/input.ts:682-689`, komentar: draft "tidak boleh hilang
karena salah tekan").
**Preseden.** Claude Code: `Esc Esc` menghapus draft **dan menyimpannya ke
riwayat** ("saves the draft to history so Up recalls it"); `Esc` tunggal =
interrupt/close dialog. opencode: `prompt.clear = ctrl+c` (bukan Esc).
**Ideal.** `Esc` = tutup menu → batalkan seleksi → (draft utuh) no-op. Hapus
draft lewat `Esc Esc` (dengan simpan ke riwayat) atau `Ctrl+U`, selalu dengan undo.

### T4 — Tidak ada undo draft (P1)
**Bukti.** `Ctrl+C` saat idle + draft berisi menghapus draft seketika lalu
menampilkan toast hint (`app.ts:1229-1264`, penanda toast di `:1262`). `Ctrl+Z` tidak dipetakan
(`PromptKey`, `prompt-engine.ts:36-75`); tidak ada kill-ring.
**Kontrak.** Menetapkan `Ctrl+C` berantai "salin selection → abort saat busy →
**bersihkan draft** → toast hint keluar" (`:386-388`). Jadi penghapusan draft
bukan drift; yang hilang adalah pemulihan.
**Preseden.** Readline: `undo (C-_ atau C-x C-u)` — "Incremental undo,
separately remembered for each line"; `revert-line (M-r)`. Claude Code:
`Ctrl+_`/`Ctrl+Shift+-` = "Undo last input edit. Restores the previous input
text and cursor position"; ada "Bring back a cleared draft". opencode:
`input.undo`/`input.redo`. Kill-ring: `Ctrl+Y` yank, `Alt+Y` cycle (Claude Code).
**Ideal.** Undo satu langkah (teks + posisi kursor) untuk semua operasi
destruktif; draft yang dibersihkan masuk riwayat agar `↑` bisa memanggilnya.

### T5 — `Ctrl+U`/`Ctrl+K`/`Ctrl+W` mengabaikan seleksi; `Ctrl+U` menghapus semua (P2)
**Bukti.** `applyEngine` membuang `composerSelection` sebelum engine
(`app.ts:1530`), sehingga hanya `char`/paste/`Backspace`/`Delete` yang menimpa
seleksi (`:1440`, `:1451`, `:1463`). `Ctrl+K` memotong dari kursor ke ujung baris
logis (`prompt-engine.ts:347-354`); `Ctrl+U` me-reset seluruh state (`:355-357`).
**Preseden.** Readline `unix-line-discard (C-u)`: "Kill backward from the cursor
to the beginning of the current line" — bukan seluruh baris. `kill-line (C-k)`:
"from point to the end of the current line". `kill-region`/`copy-region-as-kill`
ada (default unbound). Claude Code: `Ctrl+U` "Delete from cursor to line start…
Repeat to clear across lines"; `Ctrl+K` menyimpan teks yang dihapus; `Ctrl+Y`
mem-paste-nya.
**Ideal.** `Ctrl+U` = hapus ke awal baris; semua operasi destruktif menghormati
seleksi; opsional kill-ring (`Ctrl+Y`).

### T6 — `Home`/`End` = awal/akhir dokumen, bukan baris (P2)
**Bukti.** `home` → `cursor: 0`; `end` → `pointLength(line)`
(`prompt-engine.ts:295-303`).
**Preseden.** Readline: `beginning-of-line (C-a)` = "start of the current line";
`end-of-line (C-e)`; ada pula `previous/next-screen-line` untuk baris fisik.
Claude Code: `Ctrl+A`/`Ctrl+E` — "In multiline input, moves to the start/end of
the **current logical line**".
**Ideal.** `Home`/`End` = baris logis; `Ctrl+Home`/`Ctrl+End` = awal/akhir draft.
Panah atas/bawah tetap per baris **visual** (sudah begitu: `moveCursorVertical`).

### T7 — Tidak ada seleksi keyboard (P2)
**Bukti.** `composerSelection` hanya diset `Ctrl+A` (`app.ts:1208`, selector di `:1213`)
dan drag mouse (`:3065`). `PromptKey` tidak memuat `shift+left/right/home/end`.
**Preseden.** opencode: `input.select.word.forward = alt+shift+f, alt+shift+right`
dan pasangan backward. Claude Code menyediakan mode vim dengan visual mode.
Decoder MiniCode sudah mengenali `ESC[1;3D`/`1;5D`; varian Shift (`1;2D`)
belum, dan `CSI-u`/modifyOtherKeys baru sebagian (`prompt-engine.ts:~1190-1210`).
**Ideal.** Minimal `Shift+←/→`; sebaiknya `Shift+Home/End` dan
`Shift+Ctrl+←/→` (per kata), dengan fallback bila terminal tidak melaporkan
modifier.

### T8 — `Tab` memutar WorkMode saat draft berisi (P2)
**Bukti.** Bila menu tertutup, `Tab` memanggil `host.cycleWorkMode(1)`
(`app.ts:1373`); tidak ada guard draft kosong.
**Kontrak/tes.** Tidak di kontrak; dikunci `tui-app.test.ts:1678`, `:1754`.
Komentar antarmuka `TuiHost`: "Putar WorkMode DISCUSS→PLAN→BUILD (Tab)".
**Preseden.** Claude Code: `Tab` hanya "Accept an autocomplete suggestion";
mode = `Shift+Tab`. opencode: `prompt.autocomplete.complete = tab`,
`agent.cycle = shift+tab`.
**Ideal.** `Tab` = completion atau no-op saat draft berisi; mode tetap `Shift+Tab`
(atau `Tab` hanya saat composer kosong).

### T9 — Edit membuang jendela composer manual (P3)
**Bukti.** `composerScrollOffset = null` di `applyEngine` untuk setiap key
(`app.ts:1531`), plus 11 situs lain (lihat tabel §1).
**Preseden.** Tidak ada standar; Emacs menjaga point tetap di jendela dan
menyediakan `scroll-preserve-screen-position`. Claude Code/opencode menyediakan
stash/pop draft (stashing posisi).
**Ideal.** Offset manual dipertahankan; jendela hanya digeser bila kursor keluar
(logika minimal-scroll sudah ada di blok paint window, `app.ts:3472`).

### T10 — Paste ≥2 baris/160 char jadi placeholder (by-design)
**Bukti.** `PASTE_COLLAPSE_MIN_LINES = 2`, `PASTE_COLLAPSE_MIN_CHARS = 160`
(`composer-wrap.ts:18-19`); `shouldCollapsePaste` (`:253-258`).
**Kontrak.** Eksplisit: "payload bracketed paste … **≥ 2 baris atau ≥ 160
karakter** diringkas" (`:368-370`), `Esc`/`Ctrl+U` membersihkan peta paste
(`:373`), ekspansi penuh saat submit (`:374-377`).
**Preseden.** bracketed paste (Conrad Irwin): tujuannya membedakan tempelan dari
ketikan agar newline tidak dieksekusi; "the content will be wrapped by
`\e[200~` and `\e[201~`" — tidak ada anjuran meringkas. opencode punya
`app.toggle.paste_summary` → ringkasan paste dikenal sebagai **fitur opsional**.
**Kesimpulan.** Bukan bug. Bila diubah, harus lewat amandemen (mis. toggle
"tampilkan paste" atau ambang lebih tinggi).

### T11 — Dropdown `/` dan `@` mati saat turn berjalan (P3)
**Bukti.** `hints = busy ? [] : activeSuggestions(...)` (`app.ts:1536`); menu
dipaksa tutup saat busy (`:1528`, `computeMenuState` di `:1062`).
**Kontrak.** Tidak mengatur dropdown×busy. Yang diatur: saat busy,
`Tab`/`Shift+Tab`/`Ctrl+R` ditahan (komentar blok busy, `app.ts:1332` dst.).
**Preseden.** Claude Code justru mendukung antrean pesan **dan** autocomplete
saat bekerja (`Queue messages while Claude works`, `Tab` tetap berfungsi).
**Ideal.** Izinkan dropdown saat busy (read-only) + `Tab`/`Enter` untuk melengkapi
antrean; atau tampilkan indikator "completion nonaktif sementara".

### T12 — Tinggi composer dinamis menggeser transkrip 1 baris (kontrak ambigu)
**Bukti.** `composerHeight()` 1–2 baris (`app.ts:2402-2405`); `viewportHeight()`
= `rows - 3 - inputH` (`:2555-2564`). Saat draft mulai wrap, `viewH` berkurang
1 baris sehingga baris transkrip bergeser.
**Kontrak.** `:340` menulis "`viewH = height - 5`" (mengandaikan composer 2 baris
tetap) sekaligus mengizinkan composer "1–2 baris dinamis" (§12). Kode & tes
memilih dinamis (`tui-app.test.ts:1994`).
**Kesimpulan.** Bukan bug pengguna; ini kontradiksi internal kontrak. Keputusan
pemilik: tetap dinamis (dan terima pergeseran 1 baris) atau kunci 2 baris.

---

## 3. Yang sudah benar (jangan diubah)

- Draft dipulihkan saat keluar dari histori (`historyNav`, `app.ts:2103-2122`).
- `Esc` saat pencarian histori mengembalikan draft pra-pencarian.
- `Ctrl+A` memilih seluruh teks composer saat draft berisi.
- Ketik/paste/Backspace/Delete menimpa seleksi.
- Token placeholder paste atomik (panah, klik, `Ctrl+W`, seleksi).
- Streaming tidak menarik pembaca yang sudah scroll ke atas
  (`pinnedToTail && !selection`).
- Jendela composer mengikuti kursor seminimal mungkin.
- Pesan antrean saat busy tetap digema ke transkrip (`cli/tui.ts` `enqueue`).
- `Up/Down`: kursor dulu per baris visual, histori baru di batas — sama dengan
  Claude Code.

---

## 4. Koreksi terhadap audit awal

1. **T2** bukan "wheel memindahkan kursor", melainkan "kursor ikut hanya bila
   akan keluar jendela" → invarian Emacs. Severity P3.
2. **T3** bukan drift kontrak penuh: kontrak hanya melindungi kasus seleksi;
   Esc tunggal = keputusan tes. Kontradiksi sesungguhnya ada di `askLine`.
3. **T4** hapus-draft oleh `Ctrl+C` sah & lazim; temuan nyata = tidak ada undo
   dan tidak ada pemulihan draft yang sudah dibersihkan.
4. **T5** dipecah dua: semantik `Ctrl+U` (hapus semua vs ke awal baris) dan
   pengabaian seleksi. Preseden readline/Claude mendukung keduanya diperbaiki.
5. **T10** by-design (kontrak §12), bukan bug. Hanya bisa diubah via amandemen.
6. **T12** kontrak memuat dua kalimat bertentangan; kode mengikuti yang dinamis.
7. **Kontradiksi internal kontrak** yang ditemukan: §12 `:349-350` menyatakan
   prefix composer kosong, tetapi §12 `:363` masih menyebut "menjaga prefix
   `minicode ›`". Perlu dirapikan saat amandemen.

---

## 5. Prioritas & rencana batch

| Batch | Item | Perubahan | Risiko | Tes terdampak |
|---|---|---|---|---|
| A | T1 | helper `repinIfAtTail()`; ganti `followTail()` di 6 jalur edit (`:1444,1487,1516,1610,2171,2851`); sisakan pada submit (`:1695,1710,1737`), resume (`:887`), `/clear` (`:2289`) | Rendah | `tui-app.test.ts:808,1467`; `chat-column.test.ts:243` |
| B | T3+T4 | `Esc` tunggal tidak menghapus draft; `Esc Esc` hapus + simpan ke riwayat; undo satu langkah (`Ctrl+Z`/`Ctrl+_`) untuk semua operasi destruktif | Sedang | `audit-fix-retry-visibility.test.ts:395`, `audit-fix-deep-control-tui.test.ts:90`, `tui-app.test.ts:1532`; tes baru `composer-undo.test.ts` |
| C | T6+T5 | `Home`/`End` per baris + `Ctrl+Home/End`; `Ctrl+U` ke awal baris; operasi destruktif menghormati seleksi; opsional kill-ring | Sedang | `prompt-engine.test.ts:305`, `tui-app.test.ts:1511`, `composer-box-and-paste.test.ts:199` |
| D | T8+T7 | `Tab` non-mode saat draft berisi; `Shift+←/→` (+`Shift+Home/End`) | Sedang | `tui-app.test.ts:1678,1754`; tes baru seleksi keyboard |
| E | T9, T2, T10, T11, T12 | Hanya bila diputuskan: jangan reset offset manual; dropdown saat busy; toggle ringkasan paste; tinggi composer | Rendah–sedang | `composer-box-and-paste.test.ts`, `tui-app.test.ts:1994` |

Urutan: **A → B → C → D → E**.

Catatan implementasi:
- Tidak ada writer baru, tidak ada perubahan I1/geometri frame.
- Batch B/D menambah jenis key (`ctrl+z`, `shift+left/...`) di decoder; pastikan
  `test/writer-inventory.test.ts` dan `test/ui-boundary.test.ts` tetap hijau.
- `gate:fast` hanya atas aba-aba pemilik.

---

## 6. Pagar & keputusan yang diminta

- Semua batch menyentuh perilaku terlihat → butuh persetujuan + amandemen
  `docs/TERMINAL_CONTRACT.md` §13 (dan catatan I18).
- Keputusan terbuka:
  1. Batch mana dulu: A, A+B, atau A–C?
  2. `Esc`: `Esc Esc` gaya Claude Code (hapus + simpan ke riwayat) atau `Esc`
     tunggal berhenti menghapus draft saja?
  3. Undo: cakup satu langkah (`Ctrl+Z`) atau lengkap dengan kill-ring
     (`Ctrl+Y`/`Alt+Y`)?
  4. `Tab` saat draft berisi: diabaikan total atau tetap memutar mode?
  5. Tinggi composer: tetap dinamis (terima geser 1 baris) atau kunci 2 baris?

---

## 7. Sumber riset

Readline / Bash:
- https://www.gnu.org/software/bash/manual/html_node/Commands-For-Killing.html
- https://www.gnu.org/software/bash/manual/html_node/Commands-For-Moving.html
- https://www.gnu.org/software/bash/manual/html_node/Miscellaneous-Commands.html

Emacs:
- https://www.gnu.org/software/emacs/manual/html_node/emacs/Scrolling.html

Terminal:
- https://invisible-island.net/xterm/ctlseqs/ctlseqs.html
- https://cirw.in/blog/bracketed-paste

CLI agen:
- https://code.claude.com/docs/en/interactive-mode
- https://opencode.ai/docs/cli/keybinds/

Catatan: dua sub-agent riset web tidak memiliki tool web; seluruh kutipan
eksternal di dokumen ini diambil langsung oleh agen utama dari URL di atas.
