# AGENTS.md

## Standar kerja pemilik (ditetapkan 2026-11-23)

- **Respons ringkas.** Jangan pakai tabel besar atau rangkasan panjang sebagai
  jawaban default. Sampaikan intinya, lalu berhenti. Yang panjang ditaruh di
  artefak `.audit/` bila memang perlu, bukan di balasan.
- **Perubahan = tuning / perbaikan kecil.** Skop pengembangan ke depan dijaga
  sempit. Kalau suatu perbaikan **berdampak besar ke UI** (geometri, composer,
  caret, ratchet, rekap, layout, warna, writer, I1), **wajib konfirmasi dulu**
  kepada pemilik — jangan langsung kerjakan.
- **Gate/rilis hanya atas aba-aba pemilik.** Jangan menjalankan `gate:fast`
  berulang sebagai kebiasaan. Verifikasi lokal cukup `tsc` + test terarah
  sampai pemilik memberi perintah gate/rilis.

## Standar desain UI Desktop (ditetapkan pemilik, 2026-12)

Mengikat untuk renderer Desktop (`desktop/src/mainview/**`). CLI/TUI punya kontrak sendiri
di [docs/TERMINAL_CONTRACT.md](docs/TERMINAL_CONTRACT.md); jangan mencampur keduanya.
Rincian audit & rencana yang masih diarsipkan: `.audit/README.md`.

- **Flat, minimalis, tanpa bingkai.** Tidak ada border, garis pemisah, outline, ring fokus,
  atau shadow dekoratif pada komponen interaktif. Reset `outline: none` di `styles.css`
  adalah **keputusan desain, bukan bug** — jangan "memperbaikinya" dengan menambah ring.
- **Tombol = teks/ikon.** Semua tombol (`.btn`, `.seg-btn`, `.side-btn`, `.provider-action`,
  tombol ikon) berlatar transparan, tanpa border, tanpa padding berbingkai. Varian dibedakan
  **hanya** oleh warna dan bobot: default `--text`, `.primary` `--info`, `.danger` `--err`,
  aktif/terpilih `--accent` + `font-weight: 600`. Hover/pressed/focus menguatkan warna ke
  `--text-strong`; jangan menambah latar atau bingkai saat hover, dan jangan menghapus warna
  semantik (mis. `.danger` jadi putih) tepat saat hover.
- **Satu-satunya pengecualian: wadah, bukan kontrol.** Latar isi (`--surface`,
  `--bg-elevated`, `--surface-inset`) hanya untuk container yang memang harus terpisah dari
  latar aplikasi (modal, backdrop, popover/dropdown, `input-box`, kartu status). Wadah baru
  wajib memakai token yang sudah ada, dan **satu layar tidak boleh mencampur** wadah
  berbingkai visual dengan yang tanpa bingkai — samakan ke pola yang berlaku.
- **Konfirmasi destruktif = inline, bukan modal.** Hapus, hentikan daemon/ambil alih,
  undo, bersihkan log, pasang pembaruan: konfirmasi muncul di tempat aksi berada (baris/aksi
  berubah menjadi pasangan "Ya/Batal"), bukan dialog baru. Fokus awal di **Batal**, Esc =
  batal, Enter hanya mengonfirmasi bila fokus memang ada di tombol konfirmasi (fail-closed).
  Alasan: konfirmasi tetap dalam konteks, data yang sedang diperiksa tidak tertutup.
  Implementasi acuan: `inlineConfirm()` di `desktop/src/mainview/index.ts` (sekali pakai,
  memulihkan pemicu, mengembalikan fokus, dan mendukung item menu konteks lewat field
  `confirm`). Jangan membangun ulang dialog konfirmasi baru.
- **Tanpa tema/zoom tambahan.** Palet tunggal (`:root`) dan tanpa kontrol tema/ukuran font
  adalah keputusan pemilik; jangan menambah toggle tema atau zoom.
- **Penyimpangan wajib dilaporkan, bukan ditiru.** Bila menemukan komponen yang melanggar
  pola di atas, samakan ke pola ini dan sebutkan penyimpangan itu di ringkasan kerja.
- **Perubahan desain wajib lewat pemilik.** Geometri, warna, kepadatan, atau pola interaksi
  baru masuk kategori "berdampak besar ke UI" pada *Standar kerja pemilik* di atas:
  konfirmasi dulu, jangan dikerjakan diam-diam.

Petunjuk untuk agent yang bekerja di repo ini. Peta struktur hidup:
[docs/architecture.md](docs/architecture.md).
Kontrak terminal FROZEN: [docs/TERMINAL_CONTRACT.md](docs/TERMINAL_CONTRACT.md) —
baca sebelum menyentuh output/rendering apa pun; perubahan perilaku wajib
update dokumen + test peta proteksinya. "FROZEN" bukan berarti tak pernah
berubah: kontrak diperbarui di v0.33, lalu v0.34/v0.35/v0.36/v0.43. **ARSIP v0.33:**
sidebar kanan sudah dihapus di v0.34; I36/I37 = jendela output command &
recovery/approval, bukan invariant sidebar. Ikuti bagian status/presedensi dan
pointer terbaru di dokumen; nomor versi yang disebut di sini hanya sejarah.

## Otoritas roadmap

Roadmap arsitektur adalah milik pemilik repo. `ROADMAP.md` (dan `PLAN.md` legacy yang sudah dihapus) tidak tersedia di checkout ini, jadi status Big Phase maupun next action belum dapat dinyatakan. Jangan merekonstruksi status dari changelog, kode, atau artefak histori. Jangan menulis ulang master roadmap sebagai agent. Label Big Phase (`P1`–`P14`), sub-milestone (`P2.x`), Quality Remediation (`Stage 1`–`10`), dan hotfix (`P0/UX-001`) adalah namespace berbeda.

## Status checkout

Manifest kandidat pada checkout ini mencatat versi **0.92.1** di `package.json`, `desktop/package.json`, dan `desktop/electrobun.config.ts`. Ini metadata versi, bukan klaim gate hijau atau release-ready. Periksa `git status` dan hasil gate pada kandidat yang sama sebelum menyatakan keadaan efektif. Kontrak terminal aktif: [docs/TERMINAL_CONTRACT.md](docs/TERMINAL_CONTRACT.md); working tree memuat catatan outcome `minicode stats` bertanggal 2026-12-07. Arsip lama dipindah ke `.audit/TERMINAL_CONTRACT_ARCHIVE.md`. `ROADMAP.md`, `PLAN.md`, `docs/ARCHITECTURE.html`, dan `docs/audit/` tidak ada; status roadmap belum tersedia. Catatan bertanggal di `.audit/` adalah bukti/snapshot, bukan status rilis atau roadmap saat ini.

Peta dokumentasi aktif: [docs/README.md](docs/README.md), navigasi:
[`docs/SUMMARY.md`](docs/SUMMARY.md), arsitektur: [docs/architecture.md](docs/architecture.md),
kontrak terminal: [docs/TERMINAL_CONTRACT.md](docs/TERMINAL_CONTRACT.md).

## Gate (hanya atas aba-aba pemilik)

```bash
bun x tsc --noEmit && bun run lint && bun test && bun run gate:coverage && bun run gate:pack
```

Lima perintah di atas adalah **minimum lokal** bila verifikasi diminta. Set canonical untuk seluruh gate adalah `bun run gate:fast` (`tsc`, `lint`, `test`, `coverage`, `pack`, `bash`, `bench:smoke`, `audit:harness`, dan `gate:telemetry`). Jangan jalankan set penuh tanpa aba-aba pemilik; semua gate akhir pada kandidat yang sama hanya menjadi syarat penutupan track/rilis ketika pemilik meminta gate/rilis.

Catatan hasil historis: `.audit/FINAL-STATE.md` menyimpan catatan gate historis beberapa kandidat lama (`v0.34`/`v0.36`/`v0.40.0`, 2026-11) dan **bukan** status checkout saat ini. Jalankan ulang gate jika ada perubahan setelah kandidat tersebut.

Gejala flake Windows yang tercatat pada suite penuh lama (lulus saat dijalankan terpisah; verifikasi ulang sebelum menganggapnya masih berlaku):
- timeout batas 5–7,5 dtk pada `test/supply-chain.test.ts`, `test/work-mode-cli.test.ts`, `test/writer-inventory.test.ts`, `test/exit-codes.test.ts`, `test/extreme.test.ts`, `test/phase1-tools.test.ts`
- `test/concurrency-cross-process.test.ts` (§32 dua proses tulis sesi)

**Ruang lingkup klaim hasil:**
- Laporan stage-scoped hanya boleh mengklaim perintah, lingkup tree, dan angka pass/fail/skip/error yang benar-benar dijalankan.
- Menutup track penuh atau mengumumkan release-readiness mensyaratkan seluruh gate akhir (`gate:fast`, `audit:harness`, smoke package, CI) lulus pada satu kandidat final yang sama.
- Jangan menurunkan ambang coverage di `scripts/coverage-gate.ts` atau menaikkan budget di `scripts/pack-budget.ts` tanpa bukti baru dan persetujuan pemilik.

## Batas lapisan (dijaga `test/ui-boundary.test.ts`)

- `cli/` boleh impor `src/ui/` dan `src/`; `src/` non-ui DILARANG impor
  `src/ui/`; `src/ui/` DILARANG impor `cli/`, `src/` non-ui, `#minicore`.
- Lintas-lapisan via DI dari composition root (`cli/index.ts`, `cli/setup.ts`):
  `ask`, `setupWhenEmpty`, `setSubAgentSessionFactory`. Tanpa injeksi default
  selalu deny / fail-closed. `providers → config` satu arah (provisioning di
  `src/providers/provision.ts`, `src/config.ts` murni IO).
- Layar `src/ui/screens/` = view murni (props + callback), controller di `cli/`.
- Modul aktif: `src/ui/render/{chat-column,tool-label,width,agent-progress}.ts`
  dan `src/ui/tui/{app,transcript}.ts`, serta `src/policy/{shell-tokenize,subagent-budget}.ts`
  (tokenizer shell sadar platform & anggaran sub-agent). Patuhi batas lapisan
  yang sama saat mengubahnya. **ARSIP v0.33:** `sidebar.ts`, `sidebar-layout.ts`,
  `sidebar-model.ts`, `activity-format.ts` dihapus di v0.34; penggantinya
  `chat-column.ts`. `src/ui/screens/window.ts` bukan lagi view sidebar.
- Jalur non-interaktif shell-first (append-only ke scrollback); sesi
  interaktif SELALU TUI alternate-screen (invariant terminal #1, tanpa opsi linear).
-   Sejak v0.34 sesi interaktif memakai **kolom chat ter-centre**: bila `cols ≥
  120 && rows ≥ 20`, `chatCols` tetap **120** di 120 kolom lalu menyempit
  bertahap ke **100** (50%) di 200 kolom; setelah itu `floor(cols/2)` melebar
  lagi. Lebar penuh di bawah ambang. Padding kiri/kanan, footer & composer ikut ter-centre, popup
  tetap full-screen. (Diamandemen 2026-12-10: bukan lagi tebing 50% di 120.)
  Sejak v0.36 composer maks 2 baris, dropdown `/` overlay dalam frame yang sama.
  Sejak v0.37 `composerWidth()`/`chatWidth()` satu sumber di `chat-column.ts`
  dengan cap progresif, bracketed paste aktif, Ctrl+A = select-all transkrip bila
  composer kosong, dan resize stabilizer. Rincian di `docs/TERMINAL_CONTRACT.md`
  entri v0.34–v0.37; peta proteksi `test/chat-column.test.ts`, `test/tui-app.test.ts`.
  **ARSIP v0.33 (dicabut v0.34):** sidebar kanan, Live|Log split, `test/sidebar-*.test.ts`.
- Ubah struktur/dependensi antarlapisan → wajib update `docs/architecture.md`.

## Kontrak fitur lintas permukaan

- Runtime prompt dirakit di `src/policy/context.ts` lalu dilengkapi hint live di `src/app/session.ts`. CLI/one-shot, TUI, daemon/Desktop, sub-agent, dan sesi autonomous memakai composition root sesi yang sama; schema tool membawa kontrak tindakan, sedangkan reasoning effort tetap parameter provider. Jangan biarkan instruksi mode atau grant lama tertinggal di cache prompt.
- Hasil tool membawa `ToolOutcome` (`success`, `empty`, `failure`, `cancelled`, `timeout_unknown`); `timeout_unknown` berarti efek samping belum dapat dipastikan. Jangan menyimpulkan kategori dari teks baru bila field tersedia. Ikuti [arsitektur](docs/architecture.md), [event model](docs/OUTPUT_EVENT_MODEL.md), dan [protocol](docs/OUTPUT_PROTOCOL_SPEC.md).
- Provider dapat memakai `reasoningEfforts[model]`; nilai lama `reasoningEffort` adalah fallback. Default mewarisi fallback provider bila ada; jika tidak, parameter thinking dihilangkan. Ikuti [config/provider](docs/config.md).
- `todo_write` menerima daftar penuh untuk inisialisasi/penataan ulang atau delta `updates` + `add`; `TaskStore` kanonik, JSON todo hanya proyeksi. Ikuti [tools](docs/tools.md) dan [arsitektur task](docs/architecture.md).
- Workspace tambahan bersifat alias opsional per sesi. Dalam `ASK`/`AUTO` + BUILD (`EXECUTE`), tool file/search/LSP/Git dapat menjangkau repo/folder mana pun melalui path absolut atau relatif `..`; root tambahan tidak diperlukan dan tidak menonaktifkan `bash`. LSP tetap memakai root server workspace utama, jadi konfigurasi proyek luar mungkin tak terbaca. File sensitif/hook tetap diblokir oleh tool file dan `code_run` tetap membutuhkan sandbox. Ikuti [policy-sandbox](docs/policy-sandbox.md).
- Desktop adalah klien Electrobun tersendiri: `desktop/src/bun` memiliki otoritas native/daemon; `desktop/src/shared/rpc.ts` adalah batas typed RPC; `desktop/src/mainview` adalah renderer WebView. Aksi file/grant harus berawal dari native picker dan validasi host, bukan otoritas path dari renderer. Detail dan peta test ada di [arsitektur Desktop](docs/architecture.md#desktop-client).

## Jebakan (semua pernah jadi bug nyata)

- `c`/`glyphs` di `src/ui/render/theme.ts` adalah **getter** runtime — jangan
  simpan ke `const` di module scope (nilai membeku saat import).
- Lebar terminal = **kolom**, bukan karakter: pakai `displayWidth` dkk. dari
  `src/ui/render/width.ts` (CJK/emoji = 2 kolom).
- Teks model/tool/berkas = input tak terpercaya: lewatkan `sanitizeAnsi`
  (`src/ui/render/sanitize.ts`) sebelum tampil — termasuk label picker &
  daftar manager (nama model/provider dari jaringan/config lokal repo), dan
  gema dialognya. Sanitasi adalah satu-satunya gerbangnya: modul geometri
  (`width.ts`) SENGAJA mempertahankan sekuens utuh karena footer memakai CHA
  non-SGR untuk merapatkan konteks.
- `cwd` tool file **wajib** dari `ToolContext.cwd`, bukan `process.cwd()`.
- Lebar prompt = **kolom**, bukan karakter: `composerWidth(contentCols)` dari `src/ui/render/chat-column.ts` (`min(w, 100 + floor(max(0, w - 100) / 4))` atas `contentCols = chatCols - 6`) dipakai konsisten oleh wrap, cache, kursor vertikal, klik mouse, dan frame.
- Wheel selalu menggulir chat; `Home/End` ke top/ekor chat. **ARSIP v0.33
  (dihapus v0.34):** wheel per-pane, `Alt/Ctrl+PgUp/PgDn`, `Ctrl+O`.
- Retry micro-toast TTL 4 dtk **ditimpa** tiap event: repaint satu baris footer,
  jangan menumpuk satu baris per percobaan.
- `vendor/minicore/**` **HOST-EDITABLE** sejak v0.16.0 (keputusan pemilik
  2026-11-10; lihat `vendor/minicore/VENDOR.md`). Tetap utamakan seam aditif
  dan jangan menurunkan kontrak lapisan yang dijaga test.
- Komentar Indonesia, jelaskan **mengapa**. Encoding UTF-8 tanpa BOM.
- Jangan commit kecuali diminta; jangan pernah commit rahasia.
