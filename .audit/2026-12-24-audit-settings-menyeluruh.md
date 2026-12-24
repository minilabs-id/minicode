# Audit Menyeluruh Menu Settings Desktop

Tanggal: 2026-12-24  
Cakupan: `desktop/src/mainview/settings-{tabs,shell,state,parts,models,providers,shortcuts}.ts`, bagian Settings di `desktop/src/mainview/index.ts` (baris 6865–9140, 10500–10530), `desktop/src/mainview/styles.css` (baris 3660–4950, 5330–5370), dan test terkait.  
Metode: audit statis source + hasil test terarah yang sudah dijalankan.

---

## Ringkasan Status

- **Fungsi inti yang stabil:**
  - Shell 4 tab (`General`, `Models`, `Providers`, `Shortcuts`), `Alt+1..4`, navigasi panah sidebar.
  - Search Models & Providers: struktur, ukuran (`50%` lebar area header), klik luar, `Esc`, penjaga `isEditingProviderForm`, dan animasi GPU `clip-path` + `transform`/`opacity`.
  - Validasi URL/API key provider, `provider.save`/`clearKey` dengan konfirmasi inline, status key hanya boolean (tidak menampilkan secret).
  - Kontrak flat tanpa border/outline/shadow dekoratif pada sebagian besar komponen.
- **Test saat audit:**
  - `settings-parts.test.ts`, `css-cascade.test.ts`, `motion-contract.test.ts`, `motion-tokens.test.ts`: **43 pass, 0 fail**.
  - `desktop-store.test.ts`: **58 pass, 5 fail** (assertion lama pra-refactor).
  - `tsc --noEmit -p desktop/tsconfig.json`: **0 error di `desktop/src/mainview/**`**, error di luar scope (`src/daemon/server.ts:906`, `desktop/src/bun/daemon-manager.ts`, dan `node:fs` pada file test).

---

## Temuan Prioritas

### P0 — Stabilitas & Race Condition

1. **`preferredSettingsTab()` masih mengizinkan tab orphan `"sessions"` / `"status"`**
   - Lokasi: `desktop/src/mainview/settings-tabs.ts:13`
   - Bukti: `VALID_TABS` memuat `"sessions"` dan `"status"`, sedangkan `buildSettingsTabs()` hanya menampilkan 4 tab (`workspace`, `models`, `providers`, `help`).
   - Dampak: jika `localStorage` masih menyimpan tab lama, `Ctrl+,` / tombol Settings membuka pane tanpa tab aktif yang tersorot di sidebar.
   - Saran: batasi `VALID_TABS` ke `["workspace", "models", "providers", "help"]` dan fallback ke `"workspace"`.

2. **Operasi `provider.deleting` tidak memblokir tutup modal / pindah tab**
   - Lokasi: `desktop/src/mainview/index.ts:6900-6940`
   - Bukti: `closeSettingsModal()` dan `openSettings()` menjaga `settingsRuntime.provider.saving`, tetapi tidak menjaga `settingsRuntime.provider.deleting`.
   - Dampak: user bisa menutup modal / pindah tab saat penghapusan provider sedang berjalan.
   - Saran: terapkan guard & toast serupa `saving` saat `deleting` aktif (atau disable sidebar/close selama request delete).

3. **Race `provider.testing` saat tekan `Back` / ubah field**
   - Lokasi: `desktop/src/mainview/index.ts:7629-7660`, `8518-8565`
   - Bukti: saat `provider.testing === true`, hanya `#p-save`, `#p-test`, dan `#p-clear-key` yang di-disable; `#p-cancel-edit`, `#p-url`, `#p-key`, `#p-key-eye` tetap aktif.
   - Dampak: user bisa mengedit URL/API key atau keluar dari form sementara respons `provider.test` lama masih menunggu lalu menimpa `settingsRuntime.provider.error` dengan hasil basi.
   - Saran: disable input/Back saat `testing`, atau simpan epoch/token request agar respons usang diabaikan.

4. **`morph` direset langsung setelah `openSettings("providers")` selesai simpan**
   - Lokasi: `desktop/src/mainview/index.ts:8464`
   - Bukti: `settingsRuntime.provider.morph = "enter"` lalu `await openSettings("providers")` diikuti `settingsRuntime.provider.morph = null` langsung (sebelum animasi 200ms selesai).
   - Saran: biarkan timer morph yang membersihkan flag (atau simpan handle timer agar bisa dibatalkan saat morph baru dimulai).

5. **`applyModelChoice()` tidak menyinkronkan `lastSettingsPaneSig("models")`**
   - Lokasi: `desktop/src/mainview/index.ts:7716-7721`
   - Dampak: minor — bila ada event `skipIfSame` tepat setelah memilih model & menutup search, sig bisa berbeda dan memicu repaint ulang.
   - Saran: panggil `syncSettingsPaneSig("models")` setelah menutup search di `applyModelChoice()`.

---

### P1 — Inkonsistensi UX, Bahasa, Aksesibilitas & Standar Desain

6. **Label tombol tab Providers belum dwibahasa**
   - Lokasi: `desktop/src/mainview/index.ts:7634-7637`
   - Bukti: `"Add"`, `"Sync"`, `"Syncing…"` hardcoded bahasa Inggris meski `state.lang === "id"`, sementara tombol lain (`Back`/`Kembali`, `Save`/`Simpan`, `Test connection`/`Tes koneksi`) sudah dwibahasa.

7. **Warna ikon mata password menyimpang dari token (`#fff`)**
   - Lokasi: `desktop/src/mainview/styles.css:4748-4758`
   - Bukti: `.provider-key-eye` memakai `color: #fff` (termasuk `:hover`/`:focus-visible`), tidak mengikuti token `--muted` → `--text-strong` sesuai *Standar desain UI Desktop*.

8. **`settingsFocusKey()` tidak mengenali tombol daftar Models/Providers**
   - Lokasi: `desktop/src/mainview/index.ts:7310`
   - Bukti: atribut `data-toggle-model-search`, `data-toggle-provider-search`, `data-edit-prov`, `data-rm-prov`, `data-delete-cancel`, `data-delete-confirm`, `data-pick-model` tidak masuk daftar kunci pemulihan fokus.
   - Dampak: saat repaint pane terjadi (mis. selesai sync/save reasoning), fokus jatuh ke `body`.

9. **Tidak ada focus trap di dalam modal Settings (`aria-modal="true"`)**
   - Lokasi: `desktop/src/mainview/index.ts:9120-9138`
   - Dampak: menekan `Tab` berulang kali dari kontrol terakhir memindahkan fokus ke elemen di belakang backdrop.

10. **Konfirmasi hapus baris provider tidak batal saat klik di luar baris**
    - Lokasi: `desktop/src/mainview/index.ts:8190-8230`
    - Catatan: hanya `Esc`, tombol `Batal`, atau memicu hapus pada baris lain yang membatalkan state `provider-row-confirming` (berbeda dari `inlineConfirm()` yang otomatis batal saat klik luar).

11. **Potensi layout header Providers pada layar sempit (`<= 680px`)**
    - Lokasi: `desktop/src/mainview/styles.css:3840-3854`, `4245-4255`, `5330-5365`
    - Bukti: `.settings-page-head` mewarisi `flex-wrap: wrap`; saat search tertutup di layar sangat sempit, tombol `Add`/`Sync` bisa turun ke baris ke-2, dan `.model-search-bar` memakai `top: var(--settings-head-pad-y); bottom: 4px;` relatif terhadap seluruh tinggi header sehingga posisi vertikal bar mengikuti tinggi 2 baris.

---

### P2 — Kebersihan Kode & Test

12. **Dead code tab `"sessions"` & `"status"`**
    - Lokasi: `desktop/src/mainview/index.ts` (~600 baris: `syncStatusPaneLive`, cabang `else if (tab === "sessions")`, `else if (tab === "status")`).
    - Dampak: `settingsPaneSig` juga masih menyertakan `cachedSessions` pada `sessions`, dan memperbesar ukuran bundle & permukaan pemeliharaan.

13. **Timer `morph` 600ms tanpa cleanup**
    - Lokasi: `desktop/src/mainview/index.ts:7552-7556`
    - Saran: simpan `morphTimerId` dan `clearTimeout` sebelum memasang timer baru.

14. **`desktop/test/desktop-store.test.ts` (5/63 fail)**
    - Seluruh 5 kegagalan adalah assertion lama pra-refactor (`Alt+1..4`, `{ id: "workspace"`, `elTbSettings.onclick`, `a.provider.localeCompare`, `pane.onpointerdown`), bukan regresi perubahan search.

15. **Hardening minor:** `closeSettingsModal()` dapat ikut mengatur `closeSettingsSearchOnExternalClick = null` agar referensi DOM lama segera dilepas setelah modal ditutup.
