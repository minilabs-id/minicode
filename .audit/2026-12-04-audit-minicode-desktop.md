# Audit Menyeluruh: MiniCode Desktop (Electrobun + Daemon Interaktif)

Tanggal: 2026-12-04
Status: Audit saja (belum ada perubahan kode; menunggu konfirmasi pemilik).
Scope:
- `desktop/` (`electrobun.config.ts`, `package.json`, `src/shared/{rpc,errors}.ts`, `src/bun/{index,daemon-manager}.ts`, `src/mainview/{index.html,styles.css,index.ts,store.ts,markdown.ts,format.ts,devicons.ts}`, `test/{daemon-manager,desktop-store}.test.ts`)
- Integrasi daemon/CLI (`cli/commands/daemon.ts`, `cli/commands/daemon-interactive.ts`, `cli/setup.ts`, `src/daemon/{protocol,client,server,host,approvals,ask,feed,discovery}.ts`, `src/session/{persistence,rewind,title,db/schema}.ts`, `src/tools/{ask_user,read_image,context}.ts`)

---

## Ringkasan Verifikasi Awal (Read-Only)

- `desktop`: `bun x tsc --noEmit` lulus (exit 0); `bun test test` lulus (`25 pass, 0 fail, 401 expect()` pada 2 berkas).
- Root repo: `bun x tsc --noEmit` lulus (exit 0); `bun test test/p13-daemon-lifecycle.test.ts test/daemon-interactive.test.ts test/ui-boundary.test.ts` lulus (`25 pass, 0 fail, 143 expect()` pada 3 berkas).
- Lint: `biome.json` hanya meng-include `src/**/*`, `cli/**/*`, `test/**/*`, `bench/**/*`, `scripts/**/*`; `bun x biome check desktop/src desktop/test` menolak memproses `desktop/` (diabaikan konfigurasi root).

---

## Temuan Kritis & Tinggi (Fungsionalitas Rusak / Bug Nyata)

### 1. Lampiran gambar (`Ctrl+V` dan file picker) selalu ditolak Path Jail oleh `read_image`
- **Lokasi:** `desktop/src/bun/daemon-manager.ts:362-381, 909-914`, `desktop/src/bun/index.ts:66-75`, `src/tools/read_image.ts:167`, `src/tools/context.ts:47-53`, `src/lib/safe-open.ts:88-103`.
- **Akar masalah:**
  - `stageClipboardImage()` menulis gambar `Ctrl+V` ke `join(tmpdir(), "minicode-desktop-paste", ...)`, dan `pickImages()` mengizinkan memilih berkas gambar dari folder mana saja (mis. `Pictures/` atau `Downloads/`).
  - `submitPrompt()` menyisipkan teks `[Attached image: ${p} — inspect via read_image if needed]`.
  - Saat model memanggil `read_image`, `openSafeToolReadHandle()` memanggil `safeOpenRead(abs, root, relaxed)`. Karena Desktop hanya mendukung `permissionMode` `auto | ask | readonly | plan` (bukan `unrestricted`), `relaxed` selalu `false`, sehingga `isPathOutsideRoot(preReal, realRoot)` melempar galat `symlink points outside workspace` untuk **semua** screenshot clipboard dan gambar di luar `cwd`.
  - Selain itu, berkas sementara di `tmpdir()/minicode-desktop-paste` tidak pernah dihapus setelah dikirim, dibatalkan di composer, atau saat aplikasi keluar.

### 2. Replay & event stream pindah sesi / `/new` / `/undo` / ganti workspace terbuang oleh filter `sid` dan race `hydrate`
- **Lokasi:** `desktop/src/bun/daemon-manager.ts:836`, `desktop/src/mainview/index.ts:276-323`, `desktop/src/mainview/store.ts:725-757`.
- **Akar masalah:**
  - `DaemonManager.#openWorkspaceAndSessionImpl()` memanggil `client.subscribe(live.sid, 0)` **sebelum** mengembalikan DTO `openSession`/`openWorkspace`/`rewindTurn`. Daemon langsung mengirim `streamReset` + replay `domainEvent` + `streamPhase("live")` lewat IPC sebelum Webview menerima respons RPC yang memperbarui `state.live`.
  - Di `desktop/src/mainview/index.ts:277, 282`: `streamReset` dan `domainEvent` langsung `return` jika `state.live && p.sid !== state.live.sid`. Akibatnya saat pengguna sudah punya sesi A aktif lalu membuka sesi B, membuat `/new`, mengganti workspace, atau melakukan `/undo`/`/redo` (yang menghasilkan `branchId` baru), seluruh `streamReset` dan `domainEvent` replay untuk sesi baru **dibuang diam-diam**.
  - Sementara itu `streamPhase` (`index.ts:313`) tidak memeriksa `p.sid`, sehingga tetap memicu `setStreamPhase(state, "live")` pada state sesi lama.
  - Bahkan bila `streamReset` sempat masuk sebelum `hydrateFromSessionState`, `store.ts:728` mengecek `prevSid === dto.live.sid` (`state.live.sid` lama vs baru). Karena berbeda, `hydrateFromSessionState` menimpa ulang `state.turns` dengan `buildTurnsFromMessages(dto.messages)` dan menghapus `seenEventSeqs`, menghilangkan `durationMs`, `receiptPaths`, `tool.denied`/`cancelled`, `errorText`, dan `provenance` replay.

### 3. First-run tanpa provider macet (`NoProviderError`) dan `saveConfig` tidak me-reload `router` sesi aktif
- **Lokasi:** `src/app/provider-layer.ts:24-41, 129-131`, `cli/commands/daemon-interactive.ts:528-537, 647-705`, `cli/setup.ts:1320-1330`, `desktop/src/mainview/index.ts:2127-2135, 2341, 2350-2379, 3399-3418`.
- **Akar masalah:**
  - **Fresh install tanpa provider:** `bootstrap()` memanggil `session.open` -> `createProviderLayer()` melempar `NoProviderError` -> `bootstrap()` gagal sebelum mengisi `state.daemon`, `state.live`, `recentWorkspaces`, maupun `cachedMeta`. Karena tombol `+ Sesi Baru` mengecek `if (!state.daemon?.cwd) return`, tombol tidak merespons. Setelah pengguna menambahkan provider di Settings -> Model & Provider, `saveConfig("provider.save")` **tidak** memanggil `openSession` dan `state.live` tetap `null` (`"Sesi workspace belum siap"`).
  - **Mutasi provider saat sesi berjalan:** `cli/commands/daemon-interactive.ts` saat menangani `config.save` (`provider.save` / `provider.remove`) hanya menulis `config.json` di disk dan **tidak pernah memanggil `reloadProviders()`** (`src/app/provider-layer.ts:24`) ke `router` yang sudah hidup di memori daemon. Karena menu Stop/Restart daemon di Settings juga sudah dihapus, pengguna tidak bisa memakai provider baru atau API key yang baru diedit tanpa mematikan proses daemon dari CLI.
  - **Ubah bahasa:** `config.save` (`action: "lang"`) hanya memanggil `saveLang(lang)` tanpa memperbarui locale aktif daemon (`setConfigLocale`), dan di Webview tidak memanggil `renderFooter()`/`renderSidebarSessionsList()` setelah bahasa diganti.
  - **Validasi `model.set`:** `daemon-interactive.ts:535` memanggil `persistModelChoice(model, current.modelRef)` tanpa memvalidasi bahwa provider/model tersedia di `router` aktif.

### 4. Modal `Approval` / `Ask User` dapat menggantung permanen saat TTL habis, turn di-abort, atau diselesaikan pihak lain
- **Lokasi:** `src/policy/permission.ts:1578`, `src/tools/ask_user.ts:86`, `src/daemon/approvals.ts:127, 182-184`, `src/daemon/ask.ts:58, 89`, `desktop/src/mainview/store.ts:960-1029`, `desktop/src/mainview/index.ts:1904-1919`.
- **Akar masalah:**
  - `ApprovalBroker` menerbitkan ID `apr_<uuid>` dan `AskBroker` menerbitkan `ask_<uuid>`, sedangkan event presentasi `approval.settled` dari `permission.ts` memakai `ap_<counter>` dan dari `ask_user.ts` memakai `ap_<uuid>`. Akibatnya handler `approval.settled` di `store.ts:1023-1029` **tidak pernah cocok** dengan item di `state.pendingApprovals` maupun `state.pendingAsks`.
  - Ketika `ask` atau `approval` kedaluwarsa (TTL 120 dtk), atau turn dihentikan (`Esc` -> `turn.cancelled`/`turn.failed`/`turn.completed`), broker menyelesaikan promise di daemon tanpa mengirim notifikasi penutupan ke Webview, dan `store.ts` tidak membersihkan `pendingApprovals`/`pendingAsks`. Modal blocking tetap tertinggal di atas seluruh UI hingga diklik lalu gagal `NOT_FOUND`.

---

## Temuan Menengah (Keandalan, Edge Case, & Packaging)

### 5. Koneksi & masa berlaku capability 12 jam pada sesi Desktop berumur panjang
- **Lokasi:** `desktop/src/bun/daemon-manager.ts:48, 604, 636-660`, `src/daemon/server.ts:395-408`, `src/daemon/client.ts:137-140`.
- **Detail:**
  - `CAPABILITY_TTL_MS` diset `12 jam`. Setelah 12 jam idle, request berikutnya ke `DaemonServer` ditolak oleh `#ensureCapAlive()` dengan `error` + `#teardown()`, membuat aksi pengguna gagal mendadak (`koneksi ditutup`) alih-alih memperbarui token atau menyambung ulang transparan.
  - Saat socket tertutup dari sisi server/OS (`sock.on("close")` / `"error"`), `DaemonClient` (`src/daemon/client.ts:137-140`) memancarkan event `"closed"` tetapi **tidak** mengeset `this.#closed = true` maupun membersihkan `this.#phases`.
  - `DaemonManager.#ensureClient` baris `604` memakai `targetCwd === this.#cwd` (case-sensitive) padahal baris `609`/`619` memakai `sameWorkspacePath()` (case-insensitive di Windows).
  - Bila daemon berhenti/crash saat turn berjalan, `daemonStatus` tidak menghentikan status `RUNNING` atau memberi indikator putus di footer/banner Webview (spinner terus berputar), dan tidak ada auto-reconnect latar.
  - `manageSession`, `submitPrompt`, `rewindTurn`, serta celah antara `stopBackgroundDaemon()` dan `openWorkspaceAndSession()` di `daemonAction("restart")` tidak seluruhnya terlindungi `#withOpLock`.

### 6. Duplikasi segmen narasi pada `mergeHydratedSegmentsIntoTurns`
- **Lokasi:** `desktop/src/mainview/store.ts:657-722, 744-750`.
- **Detail:** Ketika `alreadyReplayedSameSid` bernilai `true` pada sesi yang baru menerima event live (di mana segmen `text` sebelum `tools` sudah terbentuk dari `liveDelta`) lalu respons `hydrateFromSessionState` tiba, `mergeHydratedSegmentsIntoTurns()` langsung menyisipkan `prefixByTool` di depan segmen `tools` tanpa memeriksa apakah `replayed.segments` sudah memiliki segmen `text`/`thinking` sebelum `tools` tersebut, sehingga narasi langkah dapat terduplikasi. Selain itu handler `reasoning.completed` (`store.ts:857-864`) membaca `ev.text`, padahal `src/presentation/adapter.ts:611` hanya mengirim `truncated` dan `expandRef`.

### 7. Bug token paste ganda & pembatasan Markdown (`autolink` & list campuran)
- **Lokasi:** `desktop/src/mainview/index.ts:1563-1569, 3114`, `desktop/src/mainview/markdown.ts:239-259, 296-369`.
- **Detail:**
  - **Paste token tabrakan:** Paste teks >=2 baris atau >=160 karakter selalu menghasilkan token `{paste text N lines}` tanpa indeks unik (`index.ts:3114`). Menempelkan dua cuplikan berbeda dengan jumlah baris sama membuat `expandPasteTokens()` mengganti kedua placeholder dengan isi paste pertama.
  - **Markdown autolink URL:** Karena `escapeHtml()` berjalan sebelum `renderInline()`, teks seperti `"https://example.com"` atau `<https://example.com>` berubah menjadi `&quot;https://example.com&quot;` / `&lt;https://example.com&gt;`. Regex autolink (`/https?:\/\/[^\s<>"'`]+/g`) ikut menangkap `&quot;` / `&gt;` dan hanya memangkas `;`, menghasilkan URL rusak `https://example.com&quot` pada `data-external-url`.
  - **Markdown list campuran:** Di `parseListBlock()` (`markdown.ts:330-369`), jika bullet list (`- a`) langsung diikuti ordered list (`1. b`) pada indentasi sama (atau indent turun di bawah item pertama), `renderLevel()` berhenti lebih awal di `1. b` sementara `nextIndex: i` melompati seluruh blok -> item `1. b` dan seterusnya **hilang dari output**.

### 8. Penanganan Promise/Error Webview & sinkronisasi state UI
- **Lokasi:** `desktop/src/mainview/index.ts:1662-1880, 1853, 2187, 2341, 2350, 2499, 2783, 2789, 2823-2843, 3363-3369`.
- **Detail:**
  - Banyak pemanggilan RPC (`doRewind`, `toggleWorkMode`, `togglePermissionMode`, `executeSlashLine`, `applyModelChoice`, `saveConfig` di Settings, `interruptRun`, `pickImages`, `steerTurn`) serta `navigator.clipboard.writeText(...)` tidak memiliki `try/catch` atau `.catch()`, berpotensi menjadi unhandled promise rejection tanpa toast saat IPC/clipboard gagal.
  - Saat mengirim `steerTurn` ketika turn berjalan (`index.ts:1772-1777`), `attachedImages` dibersihkan dan dibuang diam-diam.
  - `switchWorkspaceCwd` tidak mengosongkan `cachedMeta` / `cachedSessions` sebelum `refreshWorkspaceMeta()` selesai jika `dto.meta` absen, sehingga `@file` atau daftar task workspace lama bisa tampil sesaat. `todo_write` juga tidak masuk `MUTATING_TOOLS` (`index.ts:372`) sehingga tab Tasks di Settings tidak otomatis segar saat agent memperbarui todo.
  - `state.logs` di `store.ts` tumbuh tanpa batas (tidak dibatasi jumlah entri dan tidak di-reset saat pindah workspace/sesi).

### 9. Packaging & Distribusi Desktop (`electrobun.config.ts` & Windows shim)
- **Lokasi:** `desktop/electrobun.config.ts`, `desktop/src/bun/daemon-manager.ts:301-337`, `package.json`, `biome.json`.
- **Detail:**
  - `electrobun.config.ts` tidak membundel `cli/`, `src/`, maupun `vendor/`. Dalam mode dev di dalam repo, `resolveDaemonCommand()` menemukan `cli/index.ts` dengan naik direktori; pada build distribusi mandiri (`build:stable`) di luar checkout repo, aplikasi bergantung pada `minicode` di `PATH` (`Bun.which("minicode")`). Di Windows, bila `minicode` terpasang sebagai wrapper `.cmd`/`.bat`, `spawn(cmd, ...)` tanpa `shell: true` atau resolusi `bun` + entrypoint JS berisiko gagal `EINVAL`/`ENOENT`.
  - `desktop/` tidak tercakup oleh `tsc`, `biome check`, maupun `bun test` di root `package.json`, sehingga perubahan di `src/daemon/` atau `cli/commands/daemon-interactive.ts` dapat mematahkan kontrak desktop tanpa terdeteksi gate root.

---

## Temuan Minor / Kualitas UX & Keamanan Pertahanan Berlapis

- **Paritas i18n (`id` vs `en`):** `index.html`, `format.ts` (nama grup sidebar & status fallback), serta `index.ts` (`SLASH_COMMANDS`, label status tool `mengalami kegagalan`/`ditolak`/`Selesai`/`Gagal`, menu konteks, toast, dan banyak string Settings) masih mayoritas hardcoded bahasa Indonesia meski `Bahasa Agen: en` dipilih.
- **Performa streaming Markdown:** Saat turn panjang aktif streaming, setiap frame `liveDelta` mem-parse ulang seluruh `seg.text` lewat `renderMarkdownHtml(seg.text)` (`index.ts:1352-1354`) dan menulis ulang seluruh `article.innerHTML`.
- **Shortcut & Fokus WebView:**
  - `Ctrl+R` hanya dicegat saat fokus di `elComposer` (`index.ts:3194`); jika fokus di luar composer, `Ctrl+R` me-reload halaman WebView dan menghapus state UI lokal (`expandedActs`, lampiran, draft).
  - Saat membuka Settings (`openSettings`), fokus tidak dipindahkan ke dalam modal sehingga pengetikan langsung masih masuk ke `elComposer` di belakang backdrop.
  - `index.html` belum memasang `<meta http-equiv="Content-Security-Policy" ...>`, dan `BrowserWindow` belum membatasi `navigationRules` / event `dragover`/`drop` untuk mencegah navigasi WebView2 tak disengaja bila file diseret ke jendela.
- **Test minor:** `test/daemon-interactive.test.ts:483` memanggil `client.control("daemon.stop", ...)` pada blok `finally` padahal nama op kanonik di `CONTROL_OPS` adalah `"daemon.shutdown"` (berakhir jatuh ke fallback `child.kill()`).

---

## Prioritas Tindak Lanjut yang Disarankan

1. **P0 (Fungsionalitas inti rusak):**
   - Beri akses aman `read_image` untuk gambar lampiran desktop (mis. stage di bawah folder sesi `.minicode/` yang aman atau whitelist jalur terverifikasi + pembersihan file temp) agar `Ctrl+V` dan file picker benar-benar terbaca model.
   - Perbaiki race `streamReset` / `domainEvent` / `hydrateFromSessionState` saat ganti sesi, `/new`, `/undo`, dan ganti workspace (perbarui target `sid` aktif saat `openSession`/`streamReset` dimulai, tambahkan cek `p.sid` di `streamPhase`, dan cegah duplikasi segmen di `mergeHydratedSegmentsIntoTurns`).
   - Perbaiki alur first-run tanpa provider & mutasi provider live: izinkan daemon membuka shell sesi atau tawarkan onboarding provider bersih saat `NoProviderError`, panggil `reloadProviders()` + `setConfigLocale()` di `config.save`, dan auto-open sesi setelah provider pertama disimpan.
2. **P1 (Stabilitas runtime & input):**
   - Sinkronkan settlement/pembatalan modal `approval` & `ask` (kirim event settle berdasar `approvalId`/`askId` broker saat timeout/abort, dan bersihkan di `turn.completed`/`turn.failed`/`turn.cancelled`).
   - Beri token paste unik (`{paste #1 · N lines}`), perbaiki autolink HTML entity & list campuran di `markdown.ts`, serta perbaiki `DaemonClient.#closed`, `sameWorkspacePath`, dan auto-reconnect / status daemon putus.
3. **P2 (Hardening, packaging, i18n, & test):**
   - Bungkus RPC/clipboard Webview dengan error handling konsisten, batasi `state.logs`, tambahkan CSP + cegah drop navigation di WebView2, serta putuskan strategi bundling daemon untuk `build:stable`.
