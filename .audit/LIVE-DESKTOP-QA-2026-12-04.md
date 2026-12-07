# Laporan Uji Coba Langsung MiniCode Desktop + Binary & API Global (2026-12-04)

Lingkup uji:
- Binary global terpasang: `C:\Users\zo\.bun\bin\minicode.exe` (**v0.53.4**).
- Desktop & backend checkout saat ini: **v0.54.0** + perbaikan UI lokal terbaru (belum di-commit/build ulang ke installer).
- Provider API global nyata (disalin read-only dari `C:\Users\zo\.minicode\config.json` ke `MINICODE_HOME` sementara agar state desktop & sesi asli host tidak terkontaminasi; tanpa mencetak rahasia):
  1. `developer-amd-com-cn-rad` (16 model; default aktif `Hy4-flash`)
  2. `ciprouter-com` (32 model; diuji `auto`)
  3. `api-aqualibrya-my-id` (5 model; diuji `deepseek-v4.1-flash`)
- Catatan cakupan: uji Webview berjalan pada modul TS nyata (`store.ts`, `format.ts`, `markdown.ts`, `DaemonManager`, proses daemon nyata), belum termasuk pengukuran frame GPU di dalam jendela native WebView2 interaktif.

---

## 1. Uji Fitur End-to-End (API Nyata)

- **CLI Global (`minicode.exe` v0.53.4):**
  - `minicode doctor --json`: lulus (**326.5 ms**); 3 provider, 53 model, hardening aktif (`bashGuard`, `jail`, `scrub`, `perms`), namun `pricing.models = 0` (`stale: true`), `sandboxOs = "none"`, `lsp.configured = 0`.
  - `minicode exec --json --work-mode DISCUSS "Balas tepat satu kata: READY"`: lulus (`exit 0`, **7.94 s**, `27/27` baris JSON valid; percobaan kedua **9.72 s**, `77/77` JSON valid).
  - Catatan ergonomi CLI: flag setelah argumen prompt (mis. `minicode exec "prompt" --json`) diabaikan dengan peringatan eksplisit agar flag diletakkan sebelum prompt.
- **Bootstrap & Metadata Desktop (`S1`):** lulus (**774–824 ms** cold spawn daemon + bootstrap; `3` provider, `53` model terbaca di `meta.providers`).
- **Mode `DISCUSS` read-only & ketangkasan investigasi (`S2`):** lulus (**14.20 s** – **20.42 s** pada `Hy4-flash`), memanggil 1–2 tool baca (`read_file`/`glob`), akurat mengidentifikasi bug di `src/calc.ts`, dan tidak memodifikasi berkas apa pun.
- **Mode `BUILD` + `permissionMode: auto` + edit & `bash` (`S3`):** lulus (**17.30 s** – **82.99 s** tergantung antrean API `Hy4-flash`), mengedit `src/calc.ts` menjadi `a + b`, menjalankan `bun test`, dan verifikasi `bun test` independen keluar `0`.
- **Approval `permissionMode: ask` (`deny` & `accept`, model `ciprouter-com::auto`):** lulus penuh (`settledCount: 2`).
  - `deny`: **8.85 s** — model menerima penolakan dengan bersih dan menjawab `DITOLAK`.
  - `accept`: **8.96 s** — `bash:completed`, output `approval-accept-ok` tampil bersih.
- **Subagent `delegate_task` + `childActivities` + 1-baris Cluster (`ciprouter-com::auto`):** lulus penuh (**26.22 s**); `delegate_task:completed` memicu 2 child tool (`read_file:completed` × 2) dan `buildTurnDisplayBlocks()` menyatukan `thinking` + `1 subagent · 2 child tool` pada 1 cluster baris tunggal. *(Pada `Hy4-flash`, subagent juga selesai menjalankan child `read_file` dan `delegate_task`, namun rangkuman akhir induk melebihi batas tunggu 75 s.)*
- **Steer & Mid-Stream Interrupt + Recovery (`P3`):** lulus penuh.
  - `steerTurn`: diterima (`steered: true`).
  - `interruptRun`: memutus turn streaming dalam **22.35 ms** (`outcome: cancelled`).
  - Turn pemulihan langsung sesudahnya (`RECOVERED`): lulus normal tanpa sesi rusak.
- **Ganti Model lintas Provider (`P5`):** RPC `setModel` cepat (**14.1–14.7 ms**).
  - `ciprouter-com::auto`: lulus (**3.74 s**, TTFD **3.70 s**, jawaban `OK`).
  - `developer-amd-com-cn-rad::DeepSeek-V4.1-Flash`: timeout `> 35 s` pada endpoint saat uji.
  - `api-aqualibrya-my-id::deepseek-v4.1-flash`: selesai **1.31 s** tanpa delta/jawaban (`ok: false`, `ttfd: -1`).
- **Rewind, Manajemen Sesi, & Pindah Repositori (`P6`):**
  - `rewindTurn`: lulus (**202.6 ms**; membentuk cabang sesi hasil rewind).
  - `manageSession` (`pin`, `unpin`, `archive`, `unarchive`, `delete`): seluruhnya lulus (`4` operasi pin/unpin/archive/unarchive total **80.6 ms**).
  - Buat sesi baru (`createNew`): **44.8 ms**; `resumeId`: **72.3 ms**.
  - Pindah repositori: `wsA → wsB` (spawn daemon baru) **775.0 ms**; balik `wsB → wsA` (daemon hangat) **297.1 ms**.

---

## 2. Kestabilan, Reconnect & Memori

- **Background daemon survival:** setelah `mgr.disconnect()`, `probeDaemon` tetap `alive: true`.
- **Reconnect + replay (`mgr2`):** **95.9 ms**, `32` event di-replay, segmen `thinking` + `tools` + `text` tetap utuh terhidrasi, dan `stopBackgroundDaemon()` mematikan bersih dalam **66.9 ms**.
- **Memori proses daemon (`WorkingSet64` Windows):**
  - Uji loopback sebelumnya (sesi ringan): **144.68 MB**.
  - Setelah rangkaian multi-turn API nyata + subagent + switch model + rewind: **200.09 MB**.
- **Performa hot-path Webview (pengukuran lokal modul utama):**
  - `applyLiveDeltaToStore`: **p50 0.001 ms** (`p95 0.006 ms`).
  - `buildTurnDisplayBlocks` + `summarizeToolGroup` (35 tool + 40 child): **p50 0.013 ms** (`p95 0.024 ms`).
  - `renderMarkdownHtml` dingin (~6 KB tabel+kode): **p50 0.42 ms**; LRU cache hangat: **p50 0 ms**.
  - `groupSidebarSessions` (500 sesi): **p50 0.031 ms** (pencarian `'audit'` **p50 0.084 ms**).

---

## 3. Temuan Nyata & Catatan Kenyamanan (Prioritas Perbaikan)

1. **Ketidakcocokan binary global `0.53.4` vs Desktop `0.54.0` (`P1`):**
   Daemon yang dijalankan dari binary global `minicode.exe` (`0.53.4`) langsung memutus socket (`koneksi ditutup: socket tertutup`) saat dihubungi `DaemonManager` `0.54.0`, karena protokol RPC interaktif Desktop (`cli/commands/daemon-interactive.ts`, `src/daemon/interactive.ts`, `src/daemon/ask.ts`) baru hadir di `0.54.0`. Standalone Desktop sudah mem-bundle `minicode-core`, tetapi bila user menjalankan `minicode daemon` dari CLI global `0.53.4` di folder yang sama, Desktop akan gagal konek sampai binary global diperbarui ke `0.54.0` (atau Desktop mendeteksi versi daemon lama dengan pesan yang jelas).
2. **Jendela race lock ~312–324 ms pasca `turn.completed` (disimpan untuk perbaikan nanti):**
   Terjadi konsisten 4 kali pada uji live (`312.7 ms`, `320.3 ms`, `323.2 ms`, `324.0 ms`) setelah turn selesai: `listSessions().hosted.runStatus` sudah keluar dari `"RUNNING"` dan tombol Stop UI kembali ke Play, tetapi `cli/commands/daemon.ts` masih menahan `activeRunCtl` selama `finalizeTurnCheckpoint()` + `persistCurrent()`, sehingga kirim prompt/arsip/ganti sesi instan ditolak dengan `"Sesi masih berjalan"`.
3. **Kualitas respons sangat dipengaruhi pilihan provider/model default:**
   `developer-amd-com-cn-rad::Hy4-flash` sering memakan 14–83 detik per turn dan sempat timeout pada ringkasan pasca-subagent, sedangkan `ciprouter-com::auto` merespons 3.7–9 detik termasuk approval dan 26 detik untuk subagent penuh; `api-aqualibrya-my-id::deepseek-v4.1-flash` mengembalikan respons kosong.
4. **Higiene direktori global `~/.minicode`:**
   Ditemukan **7.188 berkas `repomap-*.json`** (`0.78 MB`) menumpuk di `C:\Users\zo\.minicode` (sebagian besar sisa repo sementara/test), dan `minicode doctor` melaporkan `pricing.models = 0` (`stale: true`) sehingga estimasi biaya tidak tampil sampai sinkronisasi pricing berjalan.
5. **Kenyamanan UI Desktop terkini:**
   Seluruh perbaikan UI terakhir (switcher repo inline dropdown panah bawah, tombol `+` & `search` sejajar `HARI INI`, resizer putih tipis redup, 1-baris `> thinking > tool > subagent` dengan panel expand stabil anti-jitter, composer terpusat vertikal dengan ikon minimalis `+`/`play`/`stop`, serta sidebar sesi/Settings polos dengan spinner di slot kanan) sudah lulus 28/28 unit test (`479 expect()`) dan bersih pada data turn API nyata, namun **belum di-build ulang ke `desktop/build/stable-win-x64`**.
